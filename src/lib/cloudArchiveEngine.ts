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
  Stage1TransportResolutionError,
  type CloudByosProviderId,
  type LegacyStage1TransportResult,
} from './serverByosBroker.ts';
import {
  sanitizeConflictForCaller,
  sanitizeOperationPayloadForCaller,
  STAFF_ASSIGNED_RESTRICTED_MODULES,
  STAFF_PRIVILEGED_ADMIN_ONLY_MODULES,
  type SyncSseBroker,
} from './syncSseBroker.ts';
import { globalSyncTimingRecorder } from './syncTimingTelemetry.ts';
import { runWithBoundedConcurrency } from './boundedConcurrency.ts';

export const DEFAULT_UPLOAD_CONCURRENCY = 4;
export const FULL_SNAPSHOT_CADENCE = 10;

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
  resolveLegacyStage1Transport?(
    workspaceId: string
  ): Promise<
    | ({ provider: CloudByosProviderId; transport: ByosFileTransport } & Partial<
        Omit<LegacyStage1TransportResult, 'provider' | 'transport'>
      >)
    | null
  >;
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
  syncMode?: 'full' | 'incremental';
  concurrencyUsed?: number;
  uploadedFiles?: string[];
  skippedUnchangedFiles?: string[];
  failedFiles?: Array<{ path: string; error: string }>;
  peakInFlightUploads?: number;
  peakInFlightVerifies?: number;
  joinedInFlight?: boolean;
  durationMs?: number;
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

// Canonical flat two-level filenames stored directly inside <ADMIN_UID> / <STAFF_UID>.
// NO nested archive/, snapshots/, modules/, or metadata/ subfolders are ever created.
export const ARCHIVE_MANIFEST_PATH = 'crm_manifest.json';
export const ARCHIVE_SCHEMA_PATH = 'crm_schema_version.json';
export const ARCHIVE_CHECKSUMS_PATH = 'crm_checksums.json';
// Strictly read-only fallback path for legacy nested archives during discovery/recovery.
export const LEGACY_ARCHIVE_MANIFEST_PATH = 'archive/manifest.json';

export interface Stage1ChecksumFailure {
  path: string;
  expected?: string;
  actual?: string;
  reason: string;
}

export class Stage1RecoveryError extends Error {
  readonly code: string;
  readonly category: 'folder_identity' | 'missing_files' | 'checksum_failure' | 'corrupted';
  readonly missingFiles: string[];
  readonly checksumFailures: Stage1ChecksumFailure[];
  readonly folderIdentityErrors: string[];

  constructor(
    code: string,
    category: 'folder_identity' | 'missing_files' | 'checksum_failure' | 'corrupted',
    message: string,
    details?: {
      missingFiles?: string[];
      checksumFailures?: Stage1ChecksumFailure[];
      folderIdentityErrors?: string[];
    }
  ) {
    super(message);
    this.name = 'Stage1RecoveryError';
    this.code = code;
    this.category = category;
    this.missingFiles = details?.missingFiles ? [...details.missingFiles] : [];
    this.checksumFailures = details?.checksumFailures ? [...details.checksumFailures] : [];
    this.folderIdentityErrors = details?.folderIdentityErrors
      ? [...details.folderIdentityErrors]
      : [];
  }
}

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
  isDeleted: boolean,
  idField = 'id'
): Array<Record<string, unknown>> {
  const idx = arr.findIndex(
    (item) => String(item?.[idField] ?? item?.id ?? '') === recordId
  );
  if (isDeleted) {
    if (idx === -1) return arr;
    return arr.filter((_, i) => i !== idx);
  }
  const merged: Record<string, unknown> = {
    ...nextData,
    [idField]: nextData[idField] ?? recordId,
    id: nextData.id ?? recordId,
  };
  const clearedDeletedAt = !('deletedAt' in nextData) || nextData.deletedAt === null;
  if (merged.deletedAt === null) {
    delete merged.deletedAt;
  }
  if (idx === -1) {
    return [...arr, merged];
  }
  const copy = [...arr];
  const prev = { ...copy[idx] };
  if (clearedDeletedAt) {
    delete prev.deletedAt;
  }
  copy[idx] = { ...prev, ...merged };
  return copy;
}

const PRIVATE_RECORD_NOTE_FIELDS = ['privateWorkspaceNotes', 'internalOwnerOnlyNotes'] as const;

const HISTORY_ALLOWED_ENTITY_KINDS = new Set([
  'company',
  'contact',
  'deal',
  'activity',
  'quote',
]);

function buildVisibleRecordIdsByKind(
  snapshot: WorkspaceBackupSnapshot
): Record<string, Set<string>> {
  return {
    company: new Set((snapshot.companies || []).map((r) => String(r.id))),
    contact: new Set((snapshot.contacts || []).map((r) => String(r.id))),
    deal: new Set((snapshot.deals || []).map((r) => String(r.id))),
    activity: new Set((snapshot.activities || []).map((r) => String(r.id))),
    quote: new Set((snapshot.quotes || []).map((r) => String(r.id))),
  };
}

export function filterSyncRecordsForCallerVisibility(
  records: SyncRecordHead[],
  caller: { uid: string; role: string; isMaster?: boolean },
  staffVisibilityMode: 'all' | 'assigned',
  visibleFileLinkIds?: Set<string>,
  visibleRecordIdsByKind?: Record<string, Set<string>>
): SyncRecordHead[] {
  if (
    caller.isMaster ||
    caller.role === 'master_admin' ||
    caller.role === 'company_admin'
  ) {
    return records;
  }

  const out: SyncRecordHead[] = [];
  for (const rec of records) {
    // Privileged admin-only modules (auditLogs, customRoles, teamSettings) are denied in raw deltas for Staff
    if (STAFF_PRIVILEGED_ADMIN_ONLY_MODULES.has(rec.module)) {
      continue;
    }

    const data = rec.data && typeof rec.data === 'object' ? { ...rec.data } : {};

    if (STAFF_ASSIGNED_RESTRICTED_MODULES.has(rec.module) && staffVisibilityMode === 'assigned') {
      const ownerId =
        typeof data.ownerId === 'string'
          ? data.ownerId
          : typeof rec.ownerUid === 'string'
            ? rec.ownerUid
            : '';
      const assignedToUid = typeof data.assignedToUid === 'string' ? data.assignedToUid : '';
      const sharedWithUids = Array.isArray(data.sharedWithUids)
        ? data.sharedWithUids.map(String)
        : [];
      const canSee =
        ownerId === caller.uid ||
        assignedToUid === caller.uid ||
        sharedWithUids.includes(caller.uid);
      if (!canSee) {
        continue;
      }
    }

    // Fail-closed filtering for crmHistory on Staff callers
    if (rec.module === 'crmHistory') {
      const entityKind = typeof data.entityKind === 'string' ? data.entityKind : '';
      const entityId = typeof data.entityId === 'string' ? data.entityId : '';
      if (!HISTORY_ALLOWED_ENTITY_KINDS.has(entityKind) || !entityId) {
        continue;
      }
      if (staffVisibilityMode === 'assigned') {
        const allowedSet = visibleRecordIdsByKind?.[entityKind];
        if (!allowedSet || !allowedSet.has(entityId)) {
          continue;
        }
      }
    }

    // Hide notifications addressed to a different user
    if (rec.module === 'teamNotifications') {
      const recipient =
        typeof data.recipientUid === 'string' && data.recipientUid.trim()
          ? data.recipientUid.trim()
          : typeof data.ownerUid === 'string' && data.ownerUid.trim()
            ? data.ownerUid.trim()
            : '';
      if (recipient && recipient !== caller.uid) {
        continue;
      }
    }

    for (const field of PRIVATE_RECORD_NOTE_FIELDS) {
      if (field in data) {
        delete data[field];
      }
    }

    if (rec.module === 'workspace' && Array.isArray(data.fileLinks) && visibleFileLinkIds) {
      data.fileLinks = data.fileLinks.filter((link) => {
        const lid = link && typeof link === 'object' ? String((link as Record<string, unknown>).id || '') : '';
        return lid ? visibleFileLinkIds.has(lid) : false;
      });
    }

    out.push({
      ...rec,
      data,
    });
  }
  return out;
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
        rec.isDeleted,
        col === 'crmHistory' ? 'eventKey' : 'id'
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
  uploadConcurrency?: number;
  fullSnapshotCadence?: number;
  redisLock?: {
    withLock<T>(
      key: string,
      fn: () => Promise<T>,
      ttlMs?: number
    ): Promise<{
      acquired: boolean;
      result?: T;
      unavailable?: boolean;
      errorReason?: 'busy' | 'connection_failed' | 'timeout' | 'unavailable';
      errorMessage?: string;
    }>;
  };
}

export function createCloudArchiveEngine(options: CloudArchiveEngineOptions) {
  const nowMs = options.nowMs ?? (() => Date.now());
  const pollIntervalMs = Math.max(1_000, options.pollIntervalMs ?? 60_000);
  const uploadConcurrency = Math.max(
    1,
    Math.min(DEFAULT_UPLOAD_CONCURRENCY, Math.floor(options.uploadConcurrency ?? DEFAULT_UPLOAD_CONCURRENCY))
  );
  const fullSnapshotCadence = Math.max(
    1,
    Math.floor(options.fullSnapshotCadence ?? FULL_SNAPSHOT_CADENCE)
  );
  let pollerTimer: ReturnType<typeof setInterval> | null = null;
  let runningCycle = false;
  const inFlightManualSyncs = new Map<string, Promise<CloudArchiveResult>>();

  const readVerifiedCloudManifest = async (
    transport: ByosFileTransport,
    workspaceId: string
  ): Promise<CloudArchiveManifest | null> => {
    let manifestRead = await transport.readFile(ARCHIVE_MANIFEST_PATH);
    let sourceLabel = ARCHIVE_MANIFEST_PATH;
    // Read-only fallback to pre-existing legacy nested manifest (never moved/renamed/deleted).
    if (!manifestRead) {
      manifestRead = await transport.readFile(LEGACY_ARCHIVE_MANIFEST_PATH);
      sourceLabel = LEGACY_ARCHIVE_MANIFEST_PATH;
    }
    if (!manifestRead) return null;
    let parsed: CloudArchiveManifest;
    try {
      parsed = JSON.parse(manifestRead.content) as CloudArchiveManifest;
    } catch {
      throw new ByosTransportError('corrupted', `Cloud archive ${sourceLabel} is corrupted JSON.`);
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
    const pgKey = `sync_archive:${workspaceId}`;
    if (options.redisLock) {
      let redisRes: {
        acquired: boolean;
        result?: { acquired: boolean; result?: T };
        unavailable?: boolean;
        errorReason?: 'busy' | 'connection_failed' | 'timeout' | 'unavailable';
      };
      try {
        redisRes = await options.redisLock.withLock(
          `veylo:sync:archive:${workspaceId}`,
          () => options.executor.withAdvisoryLock(pgKey, fn),
          120_000
        );
      } catch {
        // Redis threw directly: safely fall back to PostgreSQL advisory lock
        return options.executor.withAdvisoryLock(pgKey, fn);
      }
      if (!redisRes.acquired) {
        if (redisRes.unavailable) {
          return options.executor.withAdvisoryLock(pgKey, fn);
        }
        return { acquired: false };
      }
      return redisRes.result ?? { acquired: false };
    }
    return options.executor.withAdvisoryLock(pgKey, fn);
  };

  const executeWorkspaceArchival = async (
    workspaceId: string,
    forceManual: boolean,
    opts?: { forceFullSnapshot?: boolean }
  ): Promise<CloudArchiveResult> => {
    const startedMs = nowMs();
    const lockRes = await runWithArchiveLock(workspaceId, async () => {
      // Defensive Stage 2 protection: NEVER archive/compact/delete Stage 2 workspaces via Stage 1.
      const isStage2 = await options.syncHub.isStage2Workspace(workspaceId);
      if (isStage2) {
        return {
          archived: false,
          reason: 'stage2_workspace_protected',
          errorCode: 'stage2_workspace_protected',
          errorMessage:
            'This workspace uses Stage 2 Google Drive BYOS sync. Stage 1 archival and cleanup are disabled to protect operational records.',
        } satisfies CloudArchiveResult;
      }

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
      const uploadedFiles: string[] = [];
      const skippedUnchangedFiles: string[] = [];
      const failedFiles: Array<{ path: string; error: string }> = [];

      try {
        // 1. Load baseline from existing verified cloud archive (flat or legacy read-only) OR partitioned workspace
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
          // Safe initial read-only migration bridge from partitioned v2 BYOS workspace if present
          const legacyPartitioned = await loadPartitionedWorkspace(
            conn.transport,
            workspaceId
          ).catch(() => null);
          if (legacyPartitioned) {
            baselineSnapshot = legacyPartitioned.snapshot;
          }
        }

        // Determine full vs incremental cycle: full on first sync, every 10th verified sync,
        // missing baseline checksums, or explicit forceFullSnapshot.
        const priorModuleChecksums: Record<string, string> = {
          ...(attempt.state.lastModuleChecksums || {}),
        };
        const isPeriodicFullSync =
          attempt.state.verifiedSyncCount === 0 ||
          attempt.state.verifiedSyncCount % fullSnapshotCadence === 0;
        const isFullSnapshot = Boolean(
          opts?.forceFullSnapshot ||
            !existingArchiveManifest ||
            isPeriodicFullSync ||
            Object.keys(priorModuleChecksums).length === 0
        );
        const syncMode: 'full' | 'incremental' = isFullSnapshot ? 'full' : 'incremental';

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

        // 3. Build flat deterministic artifacts (ZERO nested subfolders beneath UID folder)
        const versionTag = String(manifestVersion).padStart(3, '0');
        const snapshotPath = `crm_snapshot_v${versionTag}.json.gz`;

        const artifactsToUploadAndVerify: Array<{
          path: string;
          rawString: string;
          gzBytes?: Uint8Array;
          contentType: string;
          recordCount: number;
          isBinary: boolean;
        }> = [];

        const checksumEntries: Record<string, ArchiveFileChecksumEntry> = {};
        const nextModuleChecksums: Record<string, string> = { ...priorModuleChecksums };
        const modulePaths: Record<string, string> = {};
        const moduleCounts: Record<string, number> = {};
        let totalActiveRecords = 0;
        let changedModuleCount = 0;

        for (const col of PARTITIONED_COLLECTIONS) {
          const items = ((merged.snapshot[col] as unknown as Array<Record<string, unknown>>) || []);
          moduleCounts[col] = items.length;
          totalActiveRecords += items.length;
          const modPath = `${col}_data.jsonl.gz`;
          modulePaths[col] = modPath;
          const jsonl = items.map((item) => JSON.stringify(item)).join('\n');
          const gz = new Uint8Array(gzipSync(Buffer.from(jsonl, 'utf8')));
          const gzSha = sha256Buffer(gz);
          const rawSha = sha256Buffer(Buffer.from(jsonl, 'utf8'));
          checksumEntries[modPath] = {
            path: modPath,
            gzipSha256: gzSha,
            uncompressedSha256: rawSha,
            compressedBytes: gz.byteLength,
            uncompressedBytes: Buffer.byteLength(jsonl, 'utf8'),
            recordCount: items.length,
          };
          const unchanged =
            !isFullSnapshot && priorModuleChecksums[modPath] === gzSha;
          if (unchanged) {
            skippedUnchangedFiles.push(modPath);
          } else {
            changedModuleCount += 1;
            nextModuleChecksums[modPath] = gzSha;
            artifactsToUploadAndVerify.push({
              path: modPath,
              rawString: jsonl,
              gzBytes: gz,
              contentType: 'application/gzip',
              recordCount: items.length,
              isBinary: true,
            });
          }
        }

        // Custom Roles JSONL (flat filename)
        moduleCounts.customRoles = merged.customRoles.length;
        totalActiveRecords += merged.customRoles.length;
        const rolesPath = 'customRoles_data.jsonl.gz';
        modulePaths.customRoles = rolesPath;
        const rolesJsonl = merged.customRoles.map((r) => JSON.stringify(r)).join('\n');
        const rolesGz = new Uint8Array(gzipSync(Buffer.from(rolesJsonl, 'utf8')));
        const rolesGzSha = sha256Buffer(rolesGz);
        checksumEntries[rolesPath] = {
          path: rolesPath,
          gzipSha256: rolesGzSha,
          uncompressedSha256: sha256Buffer(Buffer.from(rolesJsonl, 'utf8')),
          compressedBytes: rolesGz.byteLength,
          uncompressedBytes: Buffer.byteLength(rolesJsonl, 'utf8'),
          recordCount: merged.customRoles.length,
        };
        if (!isFullSnapshot && priorModuleChecksums[rolesPath] === rolesGzSha) {
          skippedUnchangedFiles.push(rolesPath);
        } else {
          changedModuleCount += 1;
          nextModuleChecksums[rolesPath] = rolesGzSha;
          artifactsToUploadAndVerify.push({
            path: rolesPath,
            rawString: rolesJsonl,
            gzBytes: rolesGz,
            contentType: 'application/gzip',
            recordCount: merged.customRoles.length,
            isBinary: true,
          });
        }

        // Decide whether to write a new snapshot file or reuse existing verified baseline
        let effectiveSnapshotPath = snapshotPath;
        let effectiveSnapshotSha256 = '';
        const shouldUploadSnapshot =
          isFullSnapshot ||
          changedModuleCount > 0 ||
          pgRecords.length > 0 ||
          !existingArchiveManifest;

        if (shouldUploadSnapshot) {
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
          effectiveSnapshotSha256 = sha256Buffer(fullGz);
          artifactsToUploadAndVerify.unshift({
            path: snapshotPath,
            rawString: fullJson,
            gzBytes: fullGz,
            contentType: 'application/gzip',
            recordCount: 1,
            isBinary: true,
          });
          checksumEntries[snapshotPath] = {
            path: snapshotPath,
            gzipSha256: effectiveSnapshotSha256,
            uncompressedSha256: sha256Buffer(Buffer.from(fullJson, 'utf8')),
            compressedBytes: fullGz.byteLength,
            uncompressedBytes: Buffer.byteLength(fullJson, 'utf8'),
            recordCount: 1,
          };
        } else {
          effectiveSnapshotPath = existingArchiveManifest!.snapshotPath;
          effectiveSnapshotSha256 = existingArchiveManifest!.snapshotSha256;
          skippedUnchangedFiles.push(effectiveSnapshotPath);
        }

        // Schema Version metadata (flat filename; skip if full=false and unchanged)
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

        // Checksums metadata (flat filename)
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

        // 4. Upload eligible artifacts with bounded concurrency (max 4 workers)
        const uploadingState = await options.syncHub.setArchivalStage({
          workspaceId,
          archiveId,
          archivalStatus: 'archiving',
          archiveStatus: 'building',
          syncStage: 'uploading',
        });
        options.sseBroker?.publishArchivalStatus(uploadingState);

        const uploadBatch = await runWithBoundedConcurrency(
          artifactsToUploadAndVerify,
          uploadConcurrency,
          async (art) => {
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
            return art.path;
          }
        );

        for (let i = 0; i < uploadBatch.outcomes.length; i++) {
          const outcome = uploadBatch.outcomes[i]!;
          const art = artifactsToUploadAndVerify[i]!;
          if (outcome.ok) {
            uploadedFiles.push(art.path);
          } else {
            const msg = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
            failedFiles.push({ path: art.path, error: msg });
          }
        }

        if (uploadBatch.failedCount > 0) {
          const firstErr = uploadBatch.outcomes.find((o) => !o.ok)?.error;
          throw firstErr ?? new Error(`Failed to upload ${uploadBatch.failedCount} Drive file(s).`);
        }

        // 5. Transition PostgreSQL state to VERIFYING and read-back EVERY uploaded artifact (bounded max 4)
        const verifyingState = await options.syncHub.setArchivalStage({
          workspaceId,
          archiveId,
          archivalStatus: 'verifying',
          archiveStatus: 'verifying',
          syncStage: 'verifying',
        });
        options.sseBroker?.publishArchivalStatus(verifyingState);

        const verifyBatch = await runWithBoundedConcurrency(
          artifactsToUploadAndVerify,
          uploadConcurrency,
          async (art) => {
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
              if (art.path === effectiveSnapshotPath) {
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
            return art.path;
          }
        );

        if (verifyBatch.failedCount > 0) {
          for (let i = 0; i < verifyBatch.outcomes.length; i++) {
            const outcome = verifyBatch.outcomes[i]!;
            if (!outcome.ok) {
              const msg = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
              failedFiles.push({ path: artifactsToUploadAndVerify[i]!.path, error: msg });
            }
          }
          const firstErr = verifyBatch.outcomes.find((o) => !o.ok)?.error;
          throw firstErr ?? new Error(`Read-back verification failed for ${verifyBatch.failedCount} file(s).`);
        }

        // 6. Publish flat crm_manifest.json ONLY AFTER full artifact read-back passes, then verify manifest
        const verifiedIso = new Date(nowMs()).toISOString();
        const manifestWithoutChecksum = {
          schemaVersion: 2 as const,
          app: 'Veylo CRM' as const,
          archiveId,
          workspaceId,
          provider: conn.provider,
          manifestVersion,
          watermarkSeq,
          snapshotPath: effectiveSnapshotPath,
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
          snapshotSha256: effectiveSnapshotSha256,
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
        uploadedFiles.push(ARCHIVE_MANIFEST_PATH);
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
        const driveFiles = Array.from(
          new Set(artifactsToUploadAndVerify.map((a) => a.path).concat(ARCHIVE_MANIFEST_PATH))
        );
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
          isFullSnapshot,
          moduleChecksums: nextModuleChecksums,
        });
        options.sseBroker?.publishArchivalStatus(cleaned.workspaceState);

        const durationMs = Math.max(0, nowMs() - startedMs);
        globalSyncTimingRecorder.record({
          requestId: archiveId,
          workspaceId,
          stage: 'first_drive_persistence',
          durationMs,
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
          syncMode,
          concurrencyUsed: uploadConcurrency,
          uploadedFiles,
          skippedUnchangedFiles,
          failedFiles: [],
          peakInFlightUploads: uploadBatch.peakInFlight,
          peakInFlightVerifies: verifyBatch.peakInFlight,
          durationMs,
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
          uploadedFiles,
          skippedUnchangedFiles,
          failedFiles: failedFiles.length > 0 ? failedFiles : [{ path: ARCHIVE_MANIFEST_PATH, error: classified.message }],
          durationMs: Math.max(0, nowMs() - startedMs),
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
    async archiveWorkspaceNow(
      workspaceId: string,
      opts?: { forceFullSnapshot?: boolean }
    ): Promise<CloudArchiveResult> {
      const existing = inFlightManualSyncs.get(workspaceId);
      if (existing) {
        const shared = await existing;
        return { ...shared, joinedInFlight: true };
      }
      const run = executeWorkspaceArchival(workspaceId, true, opts).finally(() => {
        inFlightManualSyncs.delete(workspaceId);
      });
      inFlightManualSyncs.set(workspaceId, run);
      return run;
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
      const [summary, openConflicts, conn] = await Promise.all([
        options.syncHub.getWorkspaceStatusSummary(params.workspaceId),
        options.syncHub.listOpenConflicts(params.workspaceId),
        options.cloudBroker
          .resolveActiveCloudConnection(params.workspaceId)
          .catch(() => null),
      ]);
      const state = summary.state;

      let manifest: CloudArchiveManifest | null = null;
      let verifiedDoc: CompleteWorkspaceArchiveDocument | null = null;
      let cloudError: { code: string; message: string } | null = null;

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
        const isAdminCaller =
          Boolean(params.caller.isMaster) || params.caller.role === 'company_admin';
        const [ops, recs, allWsRecs] = await Promise.all([
          options.syncHub.listOperationsSince(params.workspaceId, afterSeq, 2000),
          options.syncHub.listRecordsSince(params.workspaceId, afterSeq),
          isAdminCaller
            ? Promise.resolve([] as SyncRecordHead[])
            : options.syncHub.listRecordsSince(params.workspaceId, 0),
        ]);
        if (isAdminCaller) {
          return {
            mode: 'incremental_delta',
            workspaceId: params.workspaceId,
            state,
            manifest: null,
            snapshot: null,
            customRoles: [],
            tombstones: [],
            pendingOperations: ops,
            pendingRecords: recs,
            openConflicts,
            cloudError: null,
          };
        }
        const wsHead = allWsRecs
          .filter((r) => r.module === 'workspace' && !r.isDeleted)
          .reduce<SyncRecordHead | null>(
            (acc, cur) => (!acc || cur.lastSeqNo >= acc.lastSeqNo ? cur : acc),
            null
          );
        const incStaffVisibilityMode: 'all' | 'assigned' =
          wsHead?.data?.staffVisibilityMode === 'assigned' ? 'assigned' : 'all';
        const incSnapshotForLinks = applySyncRecordsOntoSnapshot({
          workspaceId: params.workspaceId,
          baselineSnapshot: null,
          records: allWsRecs,
          nowIso: new Date(nowMs()).toISOString(),
        }).snapshot;
        const incFilteredSnap = filterSnapshotForCallerVisibility(
          incSnapshotForLinks,
          params.caller
        );
        const incVisibleRecordIdsByKind = buildVisibleRecordIdsByKind(incFilteredSnap);
        const callerRoleCtx = {
          workspaceId: params.workspaceId,
          uid: params.caller.uid,
          role: params.caller.role,
          isMaster: Boolean(params.caller.isMaster),
          staffVisibilityMode: incStaffVisibilityMode,
          visibleRecordIdsByKind: incVisibleRecordIdsByKind,
        };
        const visibleOps = ops
          .map((op) => sanitizeOperationPayloadForCaller(op, callerRoleCtx))
          .filter((op): op is SyncOperationRecord => op !== null);
        const incVisibleFileLinkIds = new Set(
          (incFilteredSnap.workspace?.fileLinks || []).map((l) => String(l.id))
        );
        const visiblePendingRecords = filterSyncRecordsForCallerVisibility(
          recs,
          params.caller,
          incStaffVisibilityMode,
          incVisibleFileLinkIds,
          incVisibleRecordIdsByKind
        );

        const incRecordMap = new Map(allWsRecs.map((r) => [`${r.module}::${r.recordId}`, r]));
        const visibleIncConflicts = openConflicts
          .map((c) =>
            sanitizeConflictForCaller(
              c,
              callerRoleCtx,
              incRecordMap.get(`${c.module}::${c.recordId}`) ?? null
            )
          )
          .filter((c): c is SyncConflictItem => c !== null);

        return {
          mode: 'incremental_delta',
          workspaceId: params.workspaceId,
          state,
          manifest: null,
          snapshot: null,
          customRoles: [],
          tombstones: [],
          pendingOperations: visibleOps,
          pendingRecords: visiblePendingRecords,
          openConflicts: visibleIncConflicts,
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
      const staffVisibilityMode: 'all' | 'assigned' =
        merged.snapshot.workspace?.staffVisibilityMode === 'assigned' ? 'assigned' : 'all';
      const visibleRecordIdsByKind = buildVisibleRecordIdsByKind(filteredSnapshot);
      const visibleOps = pendingOperations
        .map((op) =>
          sanitizeOperationPayloadForCaller(op, {
            workspaceId: params.workspaceId,
            uid: params.caller.uid,
            role: params.caller.role,
            isMaster: Boolean(params.caller.isMaster),
            staffVisibilityMode,
            visibleRecordIdsByKind,
          })
        )
        .filter((op): op is SyncOperationRecord => op !== null);
      const visibleFileLinkIds = new Set(
        (filteredSnapshot.workspace?.fileLinks || []).map((l) => String(l.id))
      );
      const visiblePendingRecords = filterSyncRecordsForCallerVisibility(
        pendingRecords.filter((r) => r.lastSeqNo >= watermarkFloor || !baseSnap),
        params.caller,
        staffVisibilityMode,
        visibleFileLinkIds,
        visibleRecordIdsByKind
      );

      const fullCallerCtx = {
        workspaceId: params.workspaceId,
        uid: params.caller.uid,
        role: params.caller.role,
        isMaster: Boolean(params.caller.isMaster),
        staffVisibilityMode,
        visibleRecordIdsByKind,
      };
      const fullRecordMap = new Map(pendingRecords.map((r) => [`${r.module}::${r.recordId}`, r]));
      const visibleFullConflicts = openConflicts
        .map((c) =>
          sanitizeConflictForCaller(
            c,
            fullCallerCtx,
            fullRecordMap.get(`${c.module}::${c.recordId}`) ?? null
          )
        )
        .filter((c): c is SyncConflictItem => c !== null);

      const callerIsAdmin =
        Boolean(params.caller.isMaster) ||
        params.caller.role === 'master_admin' ||
        params.caller.role === 'company_admin';

      return {
        mode: 'full_reconcile',
        workspaceId: params.workspaceId,
        state,
        manifest,
        snapshot: filteredSnapshot,
        customRoles: callerIsAdmin ? merged.customRoles : [],
        tombstones: merged.tombstones,
        pendingOperations: visibleOps,
        pendingRecords: visiblePendingRecords,
        openConflicts: visibleFullConflicts,
        cloudError,
      };
    },

    async loadVerifiedStage1RecoverySnapshot(workspaceId: string): Promise<{
      source: 'stage1_archive' | 'stage1_archive_collections' | 'stage1_partitioned';
      manifestVersion: number;
      watermarkSeq: number;
      snapshot: WorkspaceBackupSnapshot;
      customRoles: CompanyCustomRole[];
      tombstones: CompleteWorkspaceArchiveDocument['tombstones'];
      archiveId?: string;
      manifestChecksum?: string;
      manifestSha256MatchedPg?: boolean | null;
      collectionFallbackUsed?: boolean;
      verifiedFilesCount?: number;
      layoutMode?: 'two_level' | 'legacy_three_level';
      identitySource?: 'firestore' | 'folder_registry' | 'postgres_connection';
    } | null> {
      const pgArchive = (await options.syncHub.getLatestVerifiedArchiveSummary?.(workspaceId)) ?? null;
      const hasPgVerifiedArchive = Boolean(pgArchive && pgArchive.recordCount > 0);

      let legacyConn:
        | ({ provider: CloudByosProviderId; transport: ByosFileTransport } & Partial<
            Omit<LegacyStage1TransportResult, 'provider' | 'transport'>
          >)
        | null = null;

      if (typeof options.cloudBroker.resolveLegacyStage1Transport === 'function') {
        try {
          legacyConn = await options.cloudBroker.resolveLegacyStage1Transport(workspaceId);
        } catch (err) {
          if (err instanceof Stage1RecoveryError) throw err;
          if (err instanceof Stage1TransportResolutionError) {
            const cat =
              err.category === 'missing_files' ? 'missing_files' : 'folder_identity';
            throw new Stage1RecoveryError(err.code, cat, err.message, {
              folderIdentityErrors: cat === 'folder_identity' ? [err.message] : [],
              missingFiles:
                cat === 'missing_files' ? [String(err.details?.missingPath || 'Stage 1 folder')] : [],
            });
          }
          const msg = err instanceof Error ? err.message : String(err);
          throw new Stage1RecoveryError(
            'STAGE1_ROOT_RESOLUTION_FAILED',
            'folder_identity',
            msg,
            { folderIdentityErrors: [msg] }
          );
        }
      } else {
        // Legacy fallback ONLY when resolveLegacyStage1Transport is unavailable AND workspace is not Stage 2.
        const isStage2 = await options.syncHub.isStage2Workspace(workspaceId);
        if (!isStage2) {
          legacyConn = await options.cloudBroker.resolveActiveCloudConnection(workspaceId);
        }
      }

      if (!legacyConn || legacyConn.provider !== 'google-drive') {
        if (hasPgVerifiedArchive) {
          const msg = `PostgreSQL records verified historical archive ${pgArchive!.archiveId} (${pgArchive!.recordCount} records, watermark seq ${pgArchive!.watermarkSeq}), but the Stage 1 Google Drive root folder could not be resolved.`;
          throw new Stage1RecoveryError('STAGE1_ROOT_UNRESOLVED', 'folder_identity', msg, {
            folderIdentityErrors: [msg],
          });
        }
        return null;
      }

      let manifest: CloudArchiveManifest | null = null;
      try {
        manifest = await readVerifiedCloudManifest(legacyConn.transport, workspaceId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Stage1RecoveryError(
          'STAGE1_MANIFEST_INVALID',
          'checksum_failure',
          msg,
          { checksumFailures: [{ path: ARCHIVE_MANIFEST_PATH, reason: msg }] }
        );
      }

      if (!manifest) {
        if (hasPgVerifiedArchive) {
          const msg = `PostgreSQL records verified historical archive ${pgArchive!.archiveId} (${pgArchive!.recordCount} records, watermark seq ${pgArchive!.watermarkSeq}), but ${ARCHIVE_MANIFEST_PATH} was not found in the resolved Stage 1 Google Drive folder.`;
          throw new Stage1RecoveryError('STAGE1_ARCHIVE_NOT_FOUND', 'missing_files', msg, {
            missingFiles: [ARCHIVE_MANIFEST_PATH],
          });
        }
        const partitioned = await loadPartitionedWorkspace(legacyConn.transport, workspaceId).catch(
          () => null
        );
        if (!partitioned) return null;
        return {
          source: 'stage1_partitioned',
          manifestVersion: 0,
          watermarkSeq: 0,
          snapshot: partitioned.snapshot,
          customRoles: [],
          tombstones: [],
          layoutMode: legacyConn.layoutMode,
          identitySource: legacyConn.identitySource,
        };
      }

      const missingFiles: string[] = [];
      const checksumFailures: Stage1ChecksumFailure[] = [];
      let verifiedFilesCount = 1; // crm_manifest.json verified

      // Cross-check PostgreSQL sync_archives.manifest_sha256 when matching archiveId or manifestVersion
      let manifestSha256MatchedPg: boolean | null = null;
      if (
        pgArchive &&
        pgArchive.manifestSha256 &&
        (pgArchive.archiveId === manifest.archiveId ||
          pgArchive.manifestVersion === manifest.manifestVersion)
      ) {
        if (pgArchive.manifestSha256 === manifest.manifestChecksum) {
          manifestSha256MatchedPg = true;
        } else {
          manifestSha256MatchedPg = false;
          checksumFailures.push({
            path: ARCHIVE_MANIFEST_PATH,
            expected: pgArchive.manifestSha256,
            actual: manifest.manifestChecksum,
            reason: `Manifest checksum does not match PostgreSQL sync_archives.manifest_sha256 for ${pgArchive.archiveId}.`,
          });
        }
      }

      // 1. Validate required crm_schema_version.json
      const schemaPath = manifest.schemaPath || ARCHIVE_SCHEMA_PATH;
      try {
        const schemaRead = await legacyConn.transport.readFile(schemaPath);
        if (!schemaRead) {
          missingFiles.push(schemaPath);
        } else {
          const parsedSchema = JSON.parse(schemaRead.content) as Record<string, unknown>;
          if (
            !parsedSchema ||
            parsedSchema.workspaceId !== workspaceId ||
            Number(parsedSchema.schemaVersion || 0) !== Number(manifest.schemaVersion)
          ) {
            checksumFailures.push({
              path: schemaPath,
              expected: `workspaceId=${workspaceId}, schemaVersion=${manifest.schemaVersion}`,
              actual: `workspaceId=${String(parsedSchema?.workspaceId ?? '')}, schemaVersion=${String(parsedSchema?.schemaVersion ?? '')}`,
              reason: 'Schema version metadata workspaceId or schemaVersion mismatch.',
            });
          } else {
            verifiedFilesCount += 1;
          }
        }
      } catch (err) {
        checksumFailures.push({
          path: schemaPath,
          reason: err instanceof Error ? err.message : 'Unable to parse schema metadata JSON.',
        });
      }

      // 2. Validate required crm_checksums.json
      const checksumsPath = manifest.checksumsPath || ARCHIVE_CHECKSUMS_PATH;
      let checksumsDoc: ArchiveChecksumsFile | null = null;
      try {
        const checksumsRead = await legacyConn.transport.readFile(checksumsPath);
        if (!checksumsRead) {
          missingFiles.push(checksumsPath);
        } else {
          const actualChecksumsSha = sha256Buffer(Buffer.from(checksumsRead.content, 'utf8'));
          if (manifest.checksumsSha256 && actualChecksumsSha !== manifest.checksumsSha256) {
            checksumFailures.push({
              path: checksumsPath,
              expected: manifest.checksumsSha256,
              actual: actualChecksumsSha,
              reason: 'crm_checksums.json SHA-256 does not match manifest.checksumsSha256.',
            });
          } else {
            const parsedChecksums = JSON.parse(checksumsRead.content) as ArchiveChecksumsFile;
            if (
              !parsedChecksums ||
              parsedChecksums.workspaceId !== workspaceId ||
              parsedChecksums.archiveId !== manifest.archiveId ||
              !parsedChecksums.files ||
              typeof parsedChecksums.files !== 'object'
            ) {
              checksumFailures.push({
                path: checksumsPath,
                expected: `workspaceId=${workspaceId}, archiveId=${manifest.archiveId}`,
                actual: `workspaceId=${String(parsedChecksums?.workspaceId ?? '')}, archiveId=${String(parsedChecksums?.archiveId ?? '')}`,
                reason: 'Checksums metadata does not match manifest workspaceId or archiveId.',
              });
            } else {
              checksumsDoc = parsedChecksums;
              verifiedFilesCount += 1;
            }
          }
        }
      } catch (err) {
        checksumFailures.push({
          path: checksumsPath,
          reason: err instanceof Error ? err.message : 'Unable to parse checksums JSON.',
        });
      }

      // 3. Validate ALL 14 *_data.jsonl.gz collection files
      const reconstructedCollections = new Map<string, Array<Record<string, unknown>>>();
      let reconstructedTotalRecords = 0;

      for (const modName of ARCHIVE_MODULES) {
        const modPath = manifest.modulePaths?.[modName] || `${modName}_data.jsonl.gz`;
        const entry = checksumsDoc?.files?.[modPath];
        if (checksumsDoc && !entry) {
          checksumFailures.push({
            path: modPath,
            reason: `Missing checksum entry for collection ${modName} in ${checksumsPath}.`,
          });
          continue;
        }
        let gzBytes: Uint8Array | null = null;
        try {
          gzBytes = await options.cloudBroker.downloadBinaryBuffer(legacyConn.transport, modPath);
        } catch (err) {
          checksumFailures.push({
            path: modPath,
            reason: err instanceof Error ? err.message : `Failed to download ${modPath}.`,
          });
          continue;
        }
        if (!gzBytes) {
          missingFiles.push(modPath);
          continue;
        }

        const actualGzSha = sha256Buffer(gzBytes);
        if (entry) {
          if (actualGzSha !== entry.gzipSha256) {
            checksumFailures.push({
              path: modPath,
              expected: entry.gzipSha256,
              actual: actualGzSha,
              reason: 'Compressed gzip SHA-256 checksum mismatch.',
            });
            continue;
          }
          if (
            typeof entry.compressedBytes === 'number' &&
            gzBytes.byteLength !== entry.compressedBytes
          ) {
            checksumFailures.push({
              path: modPath,
              expected: String(entry.compressedBytes),
              actual: String(gzBytes.byteLength),
              reason: 'Compressed byte size mismatch.',
            });
            continue;
          }
        }

        let gunzipped: Buffer;
        try {
          gunzipped = gunzipSync(gzBytes);
        } catch {
          checksumFailures.push({
            path: modPath,
            reason: `Unable to decompress gzipped collection file ${modPath}.`,
          });
          continue;
        }

        if (entry) {
          const actualRawSha = sha256Buffer(gunzipped);
          if (actualRawSha !== entry.uncompressedSha256) {
            checksumFailures.push({
              path: modPath,
              expected: entry.uncompressedSha256,
              actual: actualRawSha,
              reason: 'Uncompressed SHA-256 checksum mismatch.',
            });
            continue;
          }
          if (
            typeof entry.uncompressedBytes === 'number' &&
            gunzipped.byteLength !== entry.uncompressedBytes
          ) {
            checksumFailures.push({
              path: modPath,
              expected: String(entry.uncompressedBytes),
              actual: String(gunzipped.byteLength),
              reason: 'Uncompressed byte size mismatch.',
            });
            continue;
          }
        }

        const text = gunzipped.toString('utf8');
        const items: Array<Record<string, unknown>> = [];
        let parseFailed = false;
        if (text.length > 0) {
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i]!.trim();
            if (!trimmed) continue;
            try {
              const parsed = JSON.parse(trimmed);
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error('Expected JSON object per line.');
              }
              items.push(parsed as Record<string, unknown>);
            } catch (err) {
              parseFailed = true;
              checksumFailures.push({
                path: modPath,
                reason: `Invalid JSONL record at line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
              });
              break;
            }
          }
        }
        if (parseFailed) continue;

        if (entry && typeof entry.recordCount === 'number' && items.length !== entry.recordCount) {
          checksumFailures.push({
            path: modPath,
            expected: String(entry.recordCount),
            actual: String(items.length),
            reason: `Record count mismatch vs ${checksumsPath}.`,
          });
          continue;
        }
        const manifestModCount = manifest.counts?.modules?.[modName];
        if (typeof manifestModCount === 'number' && items.length !== manifestModCount) {
          checksumFailures.push({
            path: modPath,
            expected: String(manifestModCount),
            actual: String(items.length),
            reason: 'Record count mismatch vs manifest.counts.modules.',
          });
          continue;
        }

        reconstructedCollections.set(modName, items);
        reconstructedTotalRecords += items.length;
        verifiedFilesCount += 1;
      }

      // 4. Validate snapshot file (crm_snapshot_vNNN.json.gz)
      const snapshotPath = manifest.snapshotPath;
      let verifiedDoc: CompleteWorkspaceArchiveDocument | null = null;
      let snapshotErrorReason: string | null = null;
      let snapshotMissing = false;

      try {
        const snapBytes = await options.cloudBroker.downloadBinaryBuffer(
          legacyConn.transport,
          snapshotPath
        );
        if (!snapBytes) {
          snapshotMissing = true;
          snapshotErrorReason = `Missing cloud archive snapshot at ${snapshotPath}.`;
        } else {
          const gzHash = sha256Buffer(snapBytes);
          const snapEntry = checksumsDoc?.files?.[snapshotPath];
          if (gzHash !== manifest.snapshotSha256) {
            snapshotErrorReason = `Cloud snapshot gzip checksum mismatch at ${snapshotPath}.`;
          } else if (snapEntry && gzHash !== snapEntry.gzipSha256) {
            snapshotErrorReason = `Cloud snapshot gzip checksum mismatch vs ${checksumsPath}.`;
          } else {
            let jsonText: string;
            try {
              const rawBuf = gunzipSync(snapBytes);
              if (snapEntry && sha256Buffer(rawBuf) !== snapEntry.uncompressedSha256) {
                throw new Error('Snapshot uncompressed SHA-256 mismatch.');
              }
              jsonText = rawBuf.toString('utf8');
            } catch (err) {
              throw new Error(
                err instanceof Error ? err.message : 'Unable to decompress gzipped cloud snapshot.'
              );
            }
            const parsedDoc = JSON.parse(jsonText) as CompleteWorkspaceArchiveDocument;
            if (
              !parsedDoc ||
              parsedDoc.workspaceId !== workspaceId ||
              parsedDoc.schemaVersion !== 2 ||
              parsedDoc.archiveId !== manifest.archiveId
            ) {
              snapshotErrorReason = 'Cloud snapshot metadata does not match manifest.';
            } else {
              verifiedDoc = parsedDoc;
              verifiedFilesCount += 1;
            }
          }
        }
      } catch (err) {
        snapshotErrorReason = err instanceof Error ? err.message : String(err);
      }

      // Fail closed if ANY metadata or collection file failed validation
      if (missingFiles.length > 0 || checksumFailures.length > 0) {
        if (snapshotMissing) missingFiles.push(snapshotPath);
        else if (snapshotErrorReason) {
          checksumFailures.push({ path: snapshotPath, reason: snapshotErrorReason });
        }
        const summaryParts: string[] = [];
        if (missingFiles.length > 0) {
          summaryParts.push(`Missing files (${missingFiles.length}): ${missingFiles.join(', ')}`);
        }
        if (checksumFailures.length > 0) {
          summaryParts.push(
            `Checksum/integrity failures (${checksumFailures.length}): ${checksumFailures
              .map((f) => `${f.path} (${f.reason})`)
              .join('; ')}`
          );
        }
        throw new Stage1RecoveryError(
          missingFiles.length > 0 && checksumFailures.length === 0
            ? 'STAGE1_FILES_MISSING'
            : 'STAGE1_CHECKSUM_FAILED',
          missingFiles.length > 0 && checksumFailures.length === 0
            ? 'missing_files'
            : 'checksum_failure',
          `Stage 1 archive verification failed for ${manifest.archiveId}. ${summaryParts.join(' | ')}`,
          { missingFiles, checksumFailures }
        );
      }

      // Full happy path: snapshot + schema + checksums + all 14 collections verified
      if (verifiedDoc) {
        return {
          source: 'stage1_archive',
          manifestVersion: manifest.manifestVersion,
          watermarkSeq: manifest.watermarkSeq,
          snapshot: verifiedDoc.snapshot,
          customRoles: verifiedDoc.customRoles || [],
          tombstones: verifiedDoc.tombstones || [],
          archiveId: manifest.archiveId,
          manifestChecksum: manifest.manifestChecksum,
          manifestSha256MatchedPg,
          collectionFallbackUsed: false,
          verifiedFilesCount,
          layoutMode: legacyConn.layoutMode,
          identitySource: legacyConn.identitySource,
        };
      }

      // Safe collection-file recovery fallback: ONLY snapshot is missing/corrupt,
      // while manifest, schema, checksums, and ALL 14 *_data.jsonl.gz files passed 100% validation.
      const expectedTotal = manifest.counts?.totalActiveRecords;
      if (typeof expectedTotal === 'number' && reconstructedTotalRecords !== expectedTotal) {
        const snapFail: Stage1ChecksumFailure[] = [];
        const missList: string[] = [];
        if (snapshotMissing) missList.push(snapshotPath);
        else if (snapshotErrorReason) {
          snapFail.push({ path: snapshotPath, reason: snapshotErrorReason });
        }
        snapFail.push({
          path: ARCHIVE_MANIFEST_PATH,
          expected: String(expectedTotal),
          actual: String(reconstructedTotalRecords),
          reason: 'Reconstructed collection record count does not match manifest.counts.totalActiveRecords.',
        });
        throw new Stage1RecoveryError(
          'STAGE1_COLLECTION_FALLBACK_COUNT_MISMATCH',
          'checksum_failure',
          `Stage 1 snapshot failed (${snapshotErrorReason}) and collection fallback total mismatch (${reconstructedTotalRecords} vs ${expectedTotal}).`,
          { missingFiles: missList, checksumFailures: snapFail }
        );
      }

      const fallbackSnap = createEmptyWorkspaceSnapshot(workspaceId, manifest.createdAt || new Date(nowMs()).toISOString());
      for (const col of PARTITIONED_COLLECTIONS) {
        const rows = reconstructedCollections.get(col) ?? [];
        (fallbackSnap as unknown as Record<string, unknown>)[col] = rows;
      }
      const fallbackCustomRoles = (reconstructedCollections.get('customRoles') ?? []) as unknown as CompanyCustomRole[];

      return {
        source: 'stage1_archive_collections',
        manifestVersion: manifest.manifestVersion,
        watermarkSeq: manifest.watermarkSeq,
        snapshot: fallbackSnap,
        customRoles: fallbackCustomRoles,
        tombstones: [],
        archiveId: manifest.archiveId,
        manifestChecksum: manifest.manifestChecksum,
        manifestSha256MatchedPg,
        collectionFallbackUsed: true,
        verifiedFilesCount,
        layoutMode: legacyConn.layoutMode,
        identitySource: legacyConn.identitySource,
      };
    },
  };
}

export type CloudArchiveEngine = ReturnType<typeof createCloudArchiveEngine>;
