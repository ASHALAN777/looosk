import crypto from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type {
  CompanyCustomRole,
  TeamNotificationItem,
  TeamSettingsDoc,
  WorkspaceBackupSnapshot,
} from '../types/crm';
import {
  ByosTransportError,
  loadPartitionedWorkspace,
  PARTITIONED_COLLECTIONS,
  type ByosFileTransport,
  type PartitionedCollectionName,
} from './byosPartitionEngine.ts';
import type { PostgresExecutor } from './postgresPool.ts';
import {
  SYNC_SCHEMA_VERSION,
  type PostgresSyncHub,
  type SyncConflictItem,
  type SyncOperationRecord,
  type SyncRecordHead,
  type WorkspaceSyncStateRow,
} from './postgresSyncHub.ts';
import {
  filterSnapshotForCallerVisibility,
  type CloudByosProviderId,
} from './serverByosBroker.ts';
import {
  sanitizeOperationPayloadForCaller,
  type SyncSseBroker,
} from './syncSseBroker.ts';
import { globalSyncTimingRecorder } from './syncTimingTelemetry.ts';

export const ARCHIVE_MODULES: readonly string[] = [
  ...PARTITIONED_COLLECTIONS,
  'customRoles',
];

export interface CompleteWorkspaceArchiveDocument {
  schemaVersion: 2;
  archiveId: string;
  workspaceId: string;
  manifestVersion: number;
  watermarkSeq: number;
  createdAt: string;
  snapshot: WorkspaceBackupSnapshot;
  customRoles: CompanyCustomRole[];
  tombstones: Array<{
    module: string;
    recordId: string;
    deletedAt: string;
    revision: number;
    seqNo: number;
  }>;
}

export interface ArchiveFileChecksumEntry {
  path: string;
  gzipSha256: string;
  uncompressedSha256: string;
  compressedBytes: number;
  uncompressedBytes: number;
  recordCount: number;
}

export interface ArchiveChecksumsFile {
  schemaVersion: 2;
  archiveId: string;
  workspaceId: string;
  watermarkSeq: number;
  createdAt: string;
  files: Record<string, ArchiveFileChecksumEntry>;
}

export interface CloudArchiveManifest {
  schemaVersion: 2;
  app: 'Veylo CRM';
  archiveId: string;
  workspaceId: string;
  provider: CloudByosProviderId;
  manifestVersion: number;
  watermarkSeq: number;
  snapshotPath: string;
  checksumsPath: string;
  schemaPath: string;
  modulePaths: Record<string, string>;
  counts: {
    totalActiveRecords: number;
    tombstones: number;
    modules: Record<string, number>;
    attachmentRefs: number;
  };
  snapshotSha256: string;
  checksumsSha256: string;
  createdAt: string;
  verifiedAt: string;
  manifestChecksum: string;
}

export interface CloudArchiveConnectionBroker {
  resolveActiveCloudConnection(
    workspaceId: string
  ): Promise<{ provider: CloudByosProviderId; transport: ByosFileTransport } | null>;
  uploadBinaryBuffer(
    transport: ByosFileTransport,
    relativePath: string,
    bytes: Uint8Array,
    mimeType?: string
  ): Promise<unknown>;
  downloadBinaryBuffer(
    transport: ByosFileTransport,
    relativePath: string
  ): Promise<Uint8Array | null>;
}

export interface CloudArchiveResult {
  archived: boolean;
  reason?: string;
  archiveId?: string;
  provider?: CloudByosProviderId;
  manifestVersion?: number;
  watermarkSeq?: number;
  deletedOpsCount?: number;
  deletedRecordsCount?: number;
  verifiedAt?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface RestoreWorkspaceResult {
  mode: 'incremental_delta' | 'full_reconcile';
  workspaceId: string;
  state: WorkspaceSyncStateRow;
  manifest: CloudArchiveManifest | null;
  snapshot: WorkspaceBackupSnapshot | null;
  customRoles: CompanyCustomRole[];
  tombstones: CompleteWorkspaceArchiveDocument['tombstones'];
  pendingOperations: SyncOperationRecord[];
  pendingRecords: SyncRecordHead[];
  openConflicts: SyncConflictItem[];
  cloudError: { code: string; message: string } | null;
}

const ARCHIVE_MANIFEST_PATH = 'archive/manifest.json';
const ARCHIVE_SCHEMA_PATH = 'archive/metadata/schema-version.json';
const ARCHIVE_CHECKSUMS_PATH = 'archive/metadata/checksums.json';

function sha256Buffer(buf: Uint8Array | Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createEmptyWorkspaceSnapshot(workspaceId: string, nowIso: string): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 2,
    exportedAt: nowIso,
    workspace: {
      id: workspaceId,
      name: 'Veylo Workspace',
      industry: 'Technology',
      currency: 'USD',
      monthlyGoal: 0,
      interfaceMode: 'complete',
      customStages: [],
      pipelines: [],
      customFields: [],
      serviceCatalog: [],
      savedViews: [],
      fileLinks: [],
      dashboardLayout: [],
    },
    companies: [],
    contacts: [],
    deals: [],
    activities: [],
    campaigns: [],
    quotes: [],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
    outboundWebhooks: [],
    auditLogs: [],
    teamActivity: [],
    crmHistory: [],
  };
}

function upsertRecordInArray(
  arr: Array<Record<string, unknown>>,
  recordId: string,
  nextData: Record<string, unknown>,
  isDeleted: boolean
): Array<Record<string, unknown>> {
  const idx = arr.findIndex((item) => String(item?.id || '') === recordId);
  if (isDeleted) {
    if (idx === -1) return arr;
    return arr.filter((_, i) => i !== idx);
  }
  const merged = { ...nextData, id: nextData.id ?? recordId };
  if (idx === -1) {
    return [...arr, merged];
  }
  const copy = [...arr];
  copy[idx] = { ...copy[idx], ...merged };
  return copy;
}

export function applySyncRecordsOntoSnapshot(params: {
  workspaceId: string;
  baselineSnapshot: WorkspaceBackupSnapshot | null;
  baselineCustomRoles?: CompanyCustomRole[];
  baselineTombstones?: CompleteWorkspaceArchiveDocument['tombstones'];
  records: SyncRecordHead[];
  nowIso: string;
}): {
  snapshot: WorkspaceBackupSnapshot;
  customRoles: CompanyCustomRole[];
  tombstones: CompleteWorkspaceArchiveDocument['tombstones'];
} {
  const snap: WorkspaceBackupSnapshot = params.baselineSnapshot
    ? structuredClone(params.baselineSnapshot)
    : createEmptyWorkspaceSnapshot(params.workspaceId, params.nowIso);

  snap.schemaVersion = 2;
  snap.exportedAt = params.nowIso;
  if (!snap.workspace) {
    snap.workspace = createEmptyWorkspaceSnapshot(params.workspaceId, params.nowIso).workspace;
  }
  snap.workspace.id = params.workspaceId;

  let customRoles: CompanyCustomRole[] = structuredClone(params.baselineCustomRoles || []);
  const tombstoneMap = new Map<
    string,
    { module: string; recordId: string; deletedAt: string; revision: number; seqNo: number }
  >();
  for (const t of params.baselineTombstones || []) {
    tombstoneMap.set(`${t.module}:${t.recordId}`, { ...t });
  }

  for (const rec of params.records) {
    const key = `${rec.module}:${rec.recordId}`;
    if (rec.isDeleted) {
      tombstoneMap.set(key, {
        module: rec.module,
        recordId: rec.recordId,
        deletedAt: rec.deletedAt || rec.updatedAt || params.nowIso,
        revision: rec.currentRevision,
        seqNo: rec.lastSeqNo,
      });
    } else {
      tombstoneMap.delete(key);
    }

    if (rec.module === 'workspace') {
      snap.workspace = {
        ...snap.workspace,
        ...(rec.data as Partial<WorkspaceBackupSnapshot['workspace']>),
        id: params.workspaceId,
      };
      continue;
    }

    if (rec.module === 'teamSettings') {
      snap.teamSettings = {
        ...(snap.teamSettings || ({} as TeamSettingsDoc)),
        ...(rec.data as unknown as Partial<TeamSettingsDoc>),
      } as TeamSettingsDoc;
      continue;
    }

    if (rec.module === 'teamNotifications') {
      const current = (snap.teamNotifications || []) as unknown as Array<Record<string, unknown>>;
      snap.teamNotifications = upsertRecordInArray(
        current,
        rec.recordId,
        rec.data,
        rec.isDeleted
      ) as unknown as TeamNotificationItem[];
      continue;
    }

    if (rec.module === 'customRoles') {
      customRoles = upsertRecordInArray(
        customRoles as unknown as Array<Record<string, unknown>>,
        rec.recordId,
        rec.data,
        rec.isDeleted
      ) as unknown as CompanyCustomRole[];
      continue;
    }

    if ((PARTITIONED_COLLECTIONS as readonly string[]).includes(rec.module)) {
      const col = rec.module as PartitionedCollectionName;
      const existingArr = ((snap[col] as unknown as Array<Record<string, unknown>>) || []).slice();
      (snap as unknown as Record<string, unknown>)[col] = upsertRecordInArray(
        existingArr,
        rec.recordId,
        rec.data,
        rec.isDeleted
      );
    }
  }

  return {
    snapshot: snap,
    customRoles,
    tombstones: Array.from(tombstoneMap.values()),
  };
}

function classifyCloudArchiveError(err: unknown): {
  code: string;
  message: string;
  isAuthExpired: boolean;
  retryDelayMs: number;
} {
  if (err instanceof ByosTransportError) {
    if (err.code === 'auth_expired') {
      return {
        code: 'auth_expired',
        message: err.message || 'Cloud storage authorization expired. Reconnect storage in Workspace Settings.',
        isAuthExpired: true,
        retryDelayMs: 0,
      };
    }
    if (err.code === 'rate_limited') {
      return {
        code: 'rate_limited',
        message: err.message || 'Cloud storage API rate-limited. Automatic retry scheduled.',
        isAuthExpired: false,
        retryDelayMs: err.retryAfterMs ?? 60_000,
      };
    }
    if (err.code === 'quota_exceeded') {
      return {
        code: 'quota_exceeded',
        message: err.message || 'Cloud storage quota exceeded. Free space and retry.',
        isAuthExpired: false,
        retryDelayMs: 15 * 60_000,
      };
    }
    return {
      code: err.code,
      message: err.message,
      isAuthExpired: false,
      retryDelayMs: 120_000,
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/401|unauthorized|expired|invalid_grant/i.test(msg)) {
    return {
      code: 'auth_expired',
      message: msg,
      isAuthExpired: true,
      retryDelayMs: 0,
    };
  }
  if (/429|rate.?limit/i.test(msg)) {
    return {
      code: 'rate_limited',
      message: msg,
      isAuthExpired: false,
      retryDelayMs: 60_000,
    };
  }
  if (/507|quota|insufficient.?storage/i.test(msg)) {
    return {
      code: 'quota_exceeded',
      message: msg,
      isAuthExpired: false,
      retryDelayMs: 15 * 60_000,
    };
  }
  return {
    code: 'cloud_archive_failed',
    message: msg,
    isAuthExpired: false,
    retryDelayMs: 60_000,
  };
}

export interface CloudArchiveEngineOptions {
  executor: PostgresExecutor;
  syncHub: PostgresSyncHub;
  cloudBroker: CloudArchiveConnectionBroker;
  sseBroker?: SyncSseBroker;
  nowMs?: () => number;
  pollIntervalMs?: number;
  redisLock?: {
    withLock<T>(key: string, fn: () => Promise<T>, ttlMs?: number): Promise<{ acquired: boolean; result?: T }>;
  };
}

export function createCloudArchiveEngine(options: CloudArchiveEngineOptions) {
  const nowMs = options.nowMs ?? (() => Date.now());
  const pollIntervalMs = Math.max(1_000, options.pollIntervalMs ?? 60_000);
  let pollerTimer: ReturnType<typeof setInterval> | null = null;
  let runningCycle = false;

  const readVerifiedCloudManifest = async (
    transport: ByosFileTransport,
    workspaceId: string
  ): Promise<CloudArchiveManifest | null> => {
    const manifestRead = await transport.readFile(ARCHIVE_MANIFEST_PATH);
    if (!manifestRead) return null;
    let parsed: CloudArchiveManifest;
    try {
      parsed = JSON.parse(manifestRead.content) as CloudArchiveManifest;
    } catch {
      throw new ByosTransportError('corrupted', 'Cloud archive manifest.json is corrupted JSON.');
    }
    if (!parsed || parsed.workspaceId !== workspaceId || parsed.schemaVersion !== 2) {
      throw new ByosTransportError(
        'workspace_mismatch',
        'Cloud archive manifest workspace or schema mismatch.'
      );
    }
    const { manifestChecksum, ...withoutChecksum } = parsed;
    if (!manifestChecksum || sha256Buffer(JSON.stringify(withoutChecksum)) !== manifestChecksum) {
      throw new ByosTransportError('corrupted', 'Cloud archive manifest checksum verification failed.');
    }
    return parsed;
  };

  const downloadAndVerifySnapshotGz = async (
    transport: ByosFileTransport,
    workspaceId: string,
    manifest: CloudArchiveManifest
  ): Promise<CompleteWorkspaceArchiveDocument> => {
    const rawBytes = await options.cloudBroker.downloadBinaryBuffer(transport, manifest.snapshotPath);
    if (!rawBytes) {
      throw new ByosTransportError(
        'corrupted',
        `Missing cloud archive snapshot at ${manifest.snapshotPath}.`
      );
    }
    const gzHash = sha256Buffer(rawBytes);
    if (gzHash !== manifest.snapshotSha256) {
      throw new ByosTransportError(
        'corrupted',
        `Cloud snapshot gzip checksum mismatch at ${manifest.snapshotPath}.`
      );
    }
    let jsonText: string;
    try {
      jsonText = gunzipSync(rawBytes).toString('utf8');
    } catch {
      throw new ByosTransportError('corrupted', 'Unable to decompress gzipped cloud snapshot.');
    }
    let doc: CompleteWorkspaceArchiveDocument;
    try {
      doc = JSON.parse(jsonText) as CompleteWorkspaceArchiveDocument;
    } catch {
      throw new ByosTransportError('corrupted', 'Decompressed cloud snapshot is not valid JSON.');
    }
    if (
      doc.workspaceId !== workspaceId ||
      doc.schemaVersion !== 2 ||
      doc.archiveId !== manifest.archiveId
    ) {
      throw new ByosTransportError('corrupted', 'Cloud snapshot metadata does not match manifest.');
    }
    return doc;
  };

  const runWithArchiveLock = async <T>(
    workspaceId: string,
    fn: () => Promise<T>
  ): Promise<{ acquired: boolean; result?: T }> => {
    if (options.redisLock) {
      const redisRes = await options.redisLock.withLock(
        `veylo:sync:archive:${workspaceId}`,
        () => options.executor.withAdvisoryLock(`sync_archive:${workspaceId}`, fn),
        120_000
      );
      if (!redisRes.acquired) return { acquired: false };
      return redisRes.result ?? { acquired: false };
    }
    return options.executor.withAdvisoryLock(`sync_archive:${workspaceId}`, fn);
  };

  const executeWorkspaceArchival = async (
    workspaceId: string,
    forceManual: boolean
  ): Promise<CloudArchiveResult> => {
    const lockRes = await runWithArchiveLock(workspaceId, async () => {
      const conn = await options.cloudBroker.resolveActiveCloudConnection(workspaceId);
      if (!conn || conn.provider !== 'google-drive') {
        return {
          archived: false,
          reason: 'cloud_storage_not_connected',
          errorCode: 'cloud_disconnected',
          errorMessage:
            'Company Admin Google Drive storage must be connected to archive CRM data.',
        } satisfies CloudArchiveResult;
      }

      const attempt = await options.syncHub.beginArchivalAttempt({
        workspaceId,
        provider: conn.provider,
        forceManual,
      });
      if (!attempt.proceed) {
        return {
          archived: false,
          reason: attempt.reason,
        } satisfies CloudArchiveResult;
      }

      options.sseBroker?.publishArchivalStatus(attempt.state);

      const { archiveId, manifestVersion, watermarkSeq } = attempt;
      const nowIso = new Date(nowMs()).toISOString();

      try {
        // 1. Load baseline from existing verified cloud archive OR existing legacy partitioned workspace
        let baselineSnapshot: WorkspaceBackupSnapshot | null = null;
        let baselineCustomRoles: CompanyCustomRole[] = [];
        let baselineTombstones: CompleteWorkspaceArchiveDocument['tombstones'] = [];

        const existingArchiveManifest = await readVerifiedCloudManifest(conn.transport, workspaceId);
        if (existingArchiveManifest) {
          const prevDoc = await downloadAndVerifySnapshotGz(
            conn.transport,
            workspaceId,
            existingArchiveManifest
          );
          baselineSnapshot = prevDoc.snapshot;
          baselineCustomRoles = prevDoc.customRoles || [];
          baselineTombstones = prevDoc.tombstones || [];
        } else {
          // Safe initial migration bridge from partitioned v2 BYOS workspace if present
          const legacyPartitioned = await loadPartitionedWorkspace(
            conn.transport,
            workspaceId
          ).catch(() => null);
          if (legacyPartitioned) {
            baselineSnapshot = legacyPartitioned.snapshot;
          }
        }

        // 2. Apply all PostgreSQL temporary records up to watermarkSeq onto baseline
        const pgRecords = await options.syncHub.listAllTemporaryRecordsUpToWatermark(
          workspaceId,
          watermarkSeq
        );
        const opsUpToWatermark = await options.syncHub.listOperationsSince(workspaceId, 0, 2000);
        const opCount = opsUpToWatermark.filter((o) => o.seqNo <= watermarkSeq).length;

        const merged = applySyncRecordsOntoSnapshot({
          workspaceId,
          baselineSnapshot,
          baselineCustomRoles,
          baselineTombstones,
          records: pgRecords,
          nowIso,
        });

        // 3. Build COMPLETE canonical compressed artifacts
        const versionTag = String(manifestVersion).padStart(3, '0');
        const snapshotPath = `archive/snapshots/snapshot-v${versionTag}.json.gz`;

        const fullArchiveDoc: CompleteWorkspaceArchiveDocument = {
          schemaVersion: 2,
          archiveId,
          workspaceId,
          manifestVersion,
          watermarkSeq,
          createdAt: nowIso,
          snapshot: merged.snapshot,
          customRoles: merged.customRoles,
          tombstones: merged.tombstones,
        };
        const fullJson = JSON.stringify(fullArchiveDoc);
        const fullGz = new Uint8Array(gzipSync(Buffer.from(fullJson, 'utf8')));

        const artifactsToUploadAndVerify: Array<{
          path: string;
          rawString: string;
          gzBytes?: Uint8Array;
          contentType: string;
          recordCount: number;
          isBinary: boolean;
        }> = [];

        const checksumEntries: Record<string, ArchiveFileChecksumEntry> = {};

        artifactsToUploadAndVerify.push({
          path: snapshotPath,
          rawString: fullJson,
          gzBytes: fullGz,
          contentType: 'application/gzip',
          recordCount: 1,
          isBinary: true,
        });
        checksumEntries[snapshotPath] = {
          path: snapshotPath,
          gzipSha256: sha256Buffer(fullGz),
          uncompressedSha256: sha256Buffer(Buffer.from(fullJson, 'utf8')),
          compressedBytes: fullGz.byteLength,
          uncompressedBytes: Buffer.byteLength(fullJson, 'utf8'),
          recordCount: 1,
        };

        const modulePaths: Record<string, string> = {};
        const moduleCounts: Record<string, number> = {};
        let totalActiveRecords = 0;

        for (const col of PARTITIONED_COLLECTIONS) {
          const items = ((merged.snapshot[col] as unknown as Array<Record<string, unknown>>) || []);
          moduleCounts[col] = items.length;
          totalActiveRecords += items.length;
          const modPath = `archive/modules/${col}.jsonl.gz`;
          modulePaths[col] = modPath;
          const jsonl = items.map((item) => JSON.stringify(item)).join('\n');
          const gz = new Uint8Array(gzipSync(Buffer.from(jsonl, 'utf8')));
          artifactsToUploadAndVerify.push({
            path: modPath,
            rawString: jsonl,
            gzBytes: gz,
            contentType: 'application/gzip',
            recordCount: items.length,
            isBinary: true,
          });
          checksumEntries[modPath] = {
            path: modPath,
            gzipSha256: sha256Buffer(gz),
            uncompressedSha256: sha256Buffer(Buffer.from(jsonl, 'utf8')),
            compressedBytes: gz.byteLength,
            uncompressedBytes: Buffer.byteLength(jsonl, 'utf8'),
            recordCount: items.length,
          };
        }

        // Custom Roles JSONL
        moduleCounts.customRoles = merged.customRoles.length;
        totalActiveRecords += merged.customRoles.length;
        const rolesPath = 'archive/modules/customRoles.jsonl.gz';
        modulePaths.customRoles = rolesPath;
        const rolesJsonl = merged.customRoles.map((r) => JSON.stringify(r)).join('\n');
        const rolesGz = new Uint8Array(gzipSync(Buffer.from(rolesJsonl, 'utf8')));
        artifactsToUploadAndVerify.push({
          path: rolesPath,
          rawString: rolesJsonl,
          gzBytes: rolesGz,
          contentType: 'application/gzip',
          recordCount: merged.customRoles.length,
          isBinary: true,
        });
        checksumEntries[rolesPath] = {
          path: rolesPath,
          gzipSha256: sha256Buffer(rolesGz),
          uncompressedSha256: sha256Buffer(Buffer.from(rolesJsonl, 'utf8')),
          compressedBytes: rolesGz.byteLength,
          uncompressedBytes: Buffer.byteLength(rolesJsonl, 'utf8'),
          recordCount: merged.customRoles.length,
        };

        // Schema Version metadata
        const schemaDoc = JSON.stringify({
          schemaVersion: SYNC_SCHEMA_VERSION,
          app: 'Veylo CRM',
          archiveId,
          workspaceId,
          modules: ARCHIVE_MODULES,
          createdAt: nowIso,
        });
        artifactsToUploadAndVerify.push({
          path: ARCHIVE_SCHEMA_PATH,
          rawString: schemaDoc,
          contentType: 'application/json',
          recordCount: 1,
          isBinary: false,
        });

        // Checksums metadata
        const checksumsDocObj: ArchiveChecksumsFile = {
          schemaVersion: 2,
          archiveId,
          workspaceId,
          watermarkSeq,
          createdAt: nowIso,
          files: checksumEntries,
        };
        const checksumsDoc = JSON.stringify(checksumsDocObj);
        artifactsToUploadAndVerify.push({
          path: ARCHIVE_CHECKSUMS_PATH,
          rawString: checksumsDoc,
          contentType: 'application/json',
          recordCount: Object.keys(checksumEntries).length,
          isBinary: false,
        });

        // 4. Upload all data + metadata artifacts
        for (const art of artifactsToUploadAndVerify) {
          if (art.isBinary && art.gzBytes) {
            await options.cloudBroker.uploadBinaryBuffer(
              conn.transport,
              art.path,
              art.gzBytes,
              art.contentType
            );
          } else {
            await conn.transport.writeFileConditional(art.path, art.rawString);
          }
        }

        // 5. Transition PostgreSQL state to VERIFYING and read-back EVERY uploaded file
        const verifyingState = await options.syncHub.setArchivalStage({
          workspaceId,
          archiveId,
          archivalStatus: 'verifying',
          archiveStatus: 'verifying',
        });
        options.sseBroker?.publishArchivalStatus(verifyingState);

        for (const art of artifactsToUploadAndVerify) {
          if (art.isBinary && art.gzBytes) {
            const readBackGz = await options.cloudBroker.downloadBinaryBuffer(
              conn.transport,
              art.path
            );
            if (!readBackGz) {
              throw new ByosTransportError(
                'corrupted',
                `Read-back verification failed: missing ${art.path} on ${conn.provider}.`
              );
            }
            const expectedEntry = checksumEntries[art.path]!;
            const actualGzHash = sha256Buffer(readBackGz);
            if (actualGzHash !== expectedEntry.gzipSha256) {
              throw new ByosTransportError(
                'corrupted',
                `Read-back gzip checksum mismatch for ${art.path}.`
              );
            }
            let gunzipped: Buffer;
            try {
              gunzipped = gunzipSync(readBackGz);
            } catch {
              throw new ByosTransportError(
                'corrupted',
                `Read-back decompression failed for ${art.path}.`
              );
            }
            if (sha256Buffer(gunzipped) !== expectedEntry.uncompressedSha256) {
              throw new ByosTransportError(
                'corrupted',
                `Read-back uncompressed SHA-256 mismatch for ${art.path}.`
              );
            }
            const text = gunzipped.toString('utf8');
            if (art.path === snapshotPath) {
              const parsedSnap = JSON.parse(text) as CompleteWorkspaceArchiveDocument;
              if (
                parsedSnap.workspaceId !== workspaceId ||
                parsedSnap.archiveId !== archiveId ||
                parsedSnap.schemaVersion !== 2
              ) {
                throw new ByosTransportError(
                  'corrupted',
                  'Read-back snapshot failed schema/workspace validation.'
                );
              }
            } else if (art.path.endsWith('.jsonl.gz')) {
              const lines = text ? text.split('\n').filter(Boolean) : [];
              if (lines.length !== art.recordCount) {
                throw new ByosTransportError(
                  'corrupted',
                  `Read-back line count mismatch for ${art.path} (expected ${art.recordCount}, got ${lines.length}).`
                );
              }
            }
          } else {
            const readBackJson = await conn.transport.readFile(art.path);
            if (!readBackJson) {
              throw new ByosTransportError(
                'corrupted',
                `Read-back verification failed: missing ${art.path}.`
              );
            }
            if (
              sha256Buffer(Buffer.from(readBackJson.content, 'utf8')) !==
              sha256Buffer(Buffer.from(art.rawString, 'utf8'))
            ) {
              throw new ByosTransportError(
                'corrupted',
                `Read-back metadata checksum mismatch for ${art.path}.`
              );
            }
          }
        }

        // 6. Publish manifest.json ONLY AFTER full artifact read-back passes, then read-back manifest.json
        const verifiedIso = new Date(nowMs()).toISOString();
        const manifestWithoutChecksum = {
          schemaVersion: 2 as const,
          app: 'Veylo CRM' as const,
          archiveId,
          workspaceId,
          provider: conn.provider,
          manifestVersion,
          watermarkSeq,
          snapshotPath,
          checksumsPath: ARCHIVE_CHECKSUMS_PATH,
          schemaPath: ARCHIVE_SCHEMA_PATH,
          modulePaths,
          counts: {
            totalActiveRecords,
            tombstones: merged.tombstones.length,
            modules: moduleCounts,
            attachmentRefs: Array.isArray(merged.snapshot.workspace?.fileLinks)
              ? merged.snapshot.workspace.fileLinks.length
              : 0,
          },
          snapshotSha256: checksumEntries[snapshotPath]!.gzipSha256,
          checksumsSha256: sha256Buffer(Buffer.from(checksumsDoc, 'utf8')),
          createdAt: nowIso,
          verifiedAt: verifiedIso,
        };
        const manifestChecksum = sha256Buffer(JSON.stringify(manifestWithoutChecksum));
        const finalManifest: CloudArchiveManifest = {
          ...manifestWithoutChecksum,
          manifestChecksum,
        };
        const finalManifestJson = JSON.stringify(finalManifest);

        await conn.transport.writeFileConditional(ARCHIVE_MANIFEST_PATH, finalManifestJson);
        const manifestReadBack = await readVerifiedCloudManifest(conn.transport, workspaceId);
        if (
          !manifestReadBack ||
          manifestReadBack.archiveId !== archiveId ||
          manifestReadBack.manifestChecksum !== manifestChecksum ||
          manifestReadBack.watermarkSeq !== watermarkSeq
        ) {
          throw new ByosTransportError(
            'corrupted',
            'Manifest read-back confirmation failed after publish.'
          );
        }

        // 7. ONLY AFTER manifest read-back confirmation -> clean temporary PostgreSQL rows <= W
        const driveFiles = artifactsToUploadAndVerify.map((a) => a.path).concat(ARCHIVE_MANIFEST_PATH);
        const checksumMapForPg: Record<string, string> = {};
        for (const [p, entry] of Object.entries(checksumEntries)) {
          checksumMapForPg[p] = entry.gzipSha256;
        }
        const cleaned = await options.syncHub.markArchiveVerifiedAndCleanup({
          workspaceId,
          archiveId,
          provider: conn.provider,
          manifestVersion,
          watermarkSeq,
          manifestPath: ARCHIVE_MANIFEST_PATH,
          manifestSha256: manifestChecksum,
          checksums: checksumMapForPg,
          driveFiles,
          opCount,
          recordCount: totalActiveRecords,
          tombstoneCount: merged.tombstones.length,
        });
        options.sseBroker?.publishArchivalStatus(cleaned.workspaceState);

        globalSyncTimingRecorder.record({
          requestId: archiveId,
          workspaceId,
          stage: 'first_drive_persistence',
          durationMs: Math.max(0, nowMs() - Date.parse(nowIso)),
          outcome: 'ok',
          errorCode: null,
        });
        return {
          archived: true,
          archiveId,
          provider: conn.provider,
          manifestVersion,
          watermarkSeq,
          deletedOpsCount: cleaned.deletedOpsCount,
          deletedRecordsCount: cleaned.deletedRecordsCount,
          verifiedAt: verifiedIso,
        } satisfies CloudArchiveResult;
      } catch (err) {
        const classified = classifyCloudArchiveError(err);
        const errState = await options.syncHub.setArchivalStage({
          workspaceId,
          archiveId,
          archivalStatus: classified.isAuthExpired ? 'auth_expired' : 'error',
          archiveStatus: 'failed',
          errorMessage: classified.message,
          retryDelayMs: classified.isAuthExpired ? 0 : classified.retryDelayMs,
        });
        options.sseBroker?.publishArchivalStatus(errState);
        return {
          archived: false,
          reason: classified.code,
          archiveId,
          errorCode: classified.code,
          errorMessage: classified.message,
        } satisfies CloudArchiveResult;
      }
    });

    if (!lockRes.acquired) {
      return {
        archived: false,
        reason: 'archive_lock_busy',
      };
    }
    return lockRes.result!;
  };

  return {
    async archiveWorkspaceNow(workspaceId: string): Promise<CloudArchiveResult> {
      return executeWorkspaceArchival(workspaceId, true);
    },

    async runDueArchivalCycle(): Promise<Array<{ workspaceId: string; result: CloudArchiveResult }>> {
      if (runningCycle) return [];
      runningCycle = true;
      try {
        const dueIds = await options.syncHub.listWorkspacesDueForArchival(25);
        const results: Array<{ workspaceId: string; result: CloudArchiveResult }> = [];
        for (const wsId of dueIds) {
          const result = await executeWorkspaceArchival(wsId, false);
          results.push({ workspaceId: wsId, result });
        }
        return results;
      } finally {
        runningCycle = false;
      }
    },

    startBackgroundScheduler(): void {
      if (pollerTimer) return;
      pollerTimer = setInterval(() => {
        void this.runDueArchivalCycle().catch(() => undefined);
      }, pollIntervalMs);
      pollerTimer.unref?.();
    },

    stopBackgroundScheduler(): void {
      if (pollerTimer) {
        clearInterval(pollerTimer);
        pollerTimer = null;
      }
    },

    async restoreWorkspaceForCaller(params: {
      workspaceId: string;
      caller: { uid: string; role: string; isMaster?: boolean };
      localVerifiedWatermark?: number;
      localManifestSha256?: string;
      localLastSeqNo?: number;
      forceFullSnapshot?: boolean;
    }): Promise<RestoreWorkspaceResult> {
      const summary = await options.syncHub.getWorkspaceStatusSummary(params.workspaceId);
      const openConflicts = await options.syncHub.listOpenConflicts(params.workspaceId);
      const state = summary.state;

      let manifest: CloudArchiveManifest | null = null;
      let verifiedDoc: CompleteWorkspaceArchiveDocument | null = null;
      let cloudError: { code: string; message: string } | null = null;

      const conn = await options.cloudBroker
        .resolveActiveCloudConnection(params.workspaceId)
        .catch(() => null);

      const canAttemptIncrementalOnly =
        !params.forceFullSnapshot &&
        typeof params.localVerifiedWatermark === 'number' &&
        params.localVerifiedWatermark >= state.lastVerifiedSeqWatermark &&
        (!state.lastVerifiedManifestSha256 ||
          params.localManifestSha256 === state.lastVerifiedManifestSha256);

      if (canAttemptIncrementalOnly) {
        const afterSeq = Math.max(
          params.localLastSeqNo ?? 0,
          params.localVerifiedWatermark ?? 0
        );
        const ops = await options.syncHub.listOperationsSince(params.workspaceId, afterSeq, 2000);
        const recs = await options.syncHub.listRecordsSince(params.workspaceId, afterSeq);
        const callerRoleCtx = {
          workspaceId: params.workspaceId,
          uid: params.caller.uid,
          role: params.caller.role,
          isMaster: Boolean(params.caller.isMaster),
        };
        const visibleOps = ops
          .map((op) => sanitizeOperationPayloadForCaller(op, callerRoleCtx))
          .filter((op): op is SyncOperationRecord => op !== null);

        return {
          mode: 'incremental_delta',
          workspaceId: params.workspaceId,
          state,
          manifest: null,
          snapshot: null,
          customRoles: [],
          tombstones: [],
          pendingOperations: visibleOps,
          pendingRecords: recs,
          openConflicts,
          cloudError: null,
        };
      }

      const timingReqId = globalSyncTimingRecorder.newRequestId();
      let legacySnapshot: WorkspaceBackupSnapshot | null = null;
      if (conn) {
        try {
          manifest = await globalSyncTimingRecorder.measure(
            {
              requestId: timingReqId,
              workspaceId: params.workspaceId,
              stage: 'drive_snapshot_discovery',
              classifyOutcome: (m) => ({ outcome: m ? 'ok' : 'empty' }),
            },
            () => readVerifiedCloudManifest(conn.transport, params.workspaceId)
          );
          if (manifest) {
            verifiedDoc = await globalSyncTimingRecorder.measure(
              {
                requestId: timingReqId,
                workspaceId: params.workspaceId,
                stage: 'snapshot_download',
              },
              () =>
                downloadAndVerifySnapshotGz(
                  conn.transport,
                  params.workspaceId,
                  manifest!
                )
            );
            globalSyncTimingRecorder.record({
              requestId: timingReqId,
              workspaceId: params.workspaceId,
              stage: 'snapshot_validation',
              durationMs: 0,
              outcome: verifiedDoc ? 'ok' : 'empty',
              errorCode: null,
            });
          } else {
            const legacy = await loadPartitionedWorkspace(
              conn.transport,
              params.workspaceId
            ).catch(() => null);
            legacySnapshot = legacy?.snapshot ?? null;
          }
        } catch (err) {
          const classified = classifyCloudArchiveError(err);
          cloudError = { code: classified.code, message: classified.message };
          globalSyncTimingRecorder.record({
            requestId: timingReqId,
            workspaceId: params.workspaceId,
            stage: 'snapshot_validation',
            durationMs: 0,
            outcome: 'error',
            errorCode: classified.code,
          });
        }
      }

      const watermarkFloor = Math.max(
        manifest?.watermarkSeq ?? 0,
        state.lastVerifiedSeqWatermark
      );
      const pendingOperations = await options.syncHub.listOperationsSince(
        params.workspaceId,
        0,
        2000
      );
      const pendingRecords = await options.syncHub.listRecordsSince(
        params.workspaceId,
        0
      );

      const nowIso = new Date(nowMs()).toISOString();
      const baseSnap = verifiedDoc?.snapshot ?? legacySnapshot;
      const merged = applySyncRecordsOntoSnapshot({
        workspaceId: params.workspaceId,
        baselineSnapshot: baseSnap,
        baselineCustomRoles: verifiedDoc?.customRoles ?? [],
        baselineTombstones: verifiedDoc?.tombstones ?? [],
        records: pendingRecords.filter((r) => r.lastSeqNo >= watermarkFloor || !baseSnap),
        nowIso,
      });

      const filteredSnapshot = filterSnapshotForCallerVisibility(
        merged.snapshot,
        params.caller
      );
      const staffVisibilityMode = merged.snapshot.workspace?.staffVisibilityMode || 'all';
      const visibleOps = pendingOperations
        .map((op) =>
          sanitizeOperationPayloadForCaller(op, {
            workspaceId: params.workspaceId,
            uid: params.caller.uid,
            role: params.caller.role,
            isMaster: Boolean(params.caller.isMaster),
            staffVisibilityMode,
          })
        )
        .filter((op): op is SyncOperationRecord => op !== null);

      return {
        mode: 'full_reconcile',
        workspaceId: params.workspaceId,
        state,
        manifest,
        snapshot: filteredSnapshot,
        customRoles: merged.customRoles,
        tombstones: merged.tombstones,
        pendingOperations: visibleOps,
        pendingRecords: pendingRecords.filter((r) => r.lastSeqNo >= watermarkFloor || !baseSnap),
        openConflicts,
        cloudError,
      };
    },
  };
}

export type CloudArchiveEngine = ReturnType<typeof createCloudArchiveEngine>;
