import type {
  AuditLogEntry,
  TeamActivityItem,
  TeamNotificationItem,
  TeamSettingsDoc,
  WorkspaceBackupSnapshot,
} from '../types/crm';

export const PARTITION_MAX_RECORDS = 500;
export const PARTITION_MAX_BYTES = 512 * 1024; // 512 KB UTF-8

export const PARTITIONED_COLLECTIONS = [
  'companies',
  'contacts',
  'deals',
  'activities',
  'quotes',
  'campaigns',
  'bookingLinks',
  'automations',
  'outboundWebhooks',
  'teamMembers',
  'auditLogs',
  'teamActivity',
  'crmHistory',
] as const;

export type PartitionedCollectionName = (typeof PARTITIONED_COLLECTIONS)[number];

export type ByosTransportErrorCode =
  | 'conflict'
  | 'auth_expired'
  | 'read_only'
  | 'quota_exceeded'
  | 'rate_limited'
  | 'not_found'
  | 'workspace_mismatch'
  | 'account_mismatch'
  | 'corrupted';

export class ByosTransportError extends Error {
  readonly code: ByosTransportErrorCode;
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(
    code: ByosTransportErrorCode,
    message: string,
    options: { status?: number; retryAfterMs?: number } = {}
  ) {
    super(message);
    this.name = 'ByosTransportError';
    this.code = code;
    this.status =
      options.status ??
      (code === 'conflict'
        ? 412
        : code === 'auth_expired'
          ? 401
          : code === 'read_only'
            ? 403
            : code === 'quota_exceeded'
              ? 507
              : code === 'rate_limited'
                ? 429
                : code === 'not_found'
                  ? 404
                  : 409);
    this.retryAfterMs = options.retryAfterMs;
  }
}

export interface ByosTransportFileEntry {
  path: string;
  sizeBytes?: number;
  versionToken?: string;
  modifiedAt?: string;
}

export interface ByosReadResult {
  content: string;
  versionToken?: string;
  modifiedAt?: string;
}

export interface ByosWriteResult {
  versionToken?: string;
  modifiedAt?: string;
}

/**
 * Abstract file transport implemented cleanly by Google Drive, Local Folder, and memory tests.
 * Paths are always relative to the workspace root folder: e.g., `manifest.json`, `contacts.meta.json`,
 * `contacts-001.json`, `oversized/<record-id>.json`, `indexes/contacts-index.json`, `_journal/<opId>.json`.
 */
export interface ByosFileTransport {
  readonly providerId: string;
  listFiles(prefix?: string): Promise<ByosTransportFileEntry[]>;
  readFile(relativePath: string): Promise<ByosReadResult | null>;
  writeFileConditional(
    relativePath: string,
    content: string,
    expectedVersionToken?: string | null
  ): Promise<ByosWriteResult>;
  deleteFile(relativePath: string): Promise<void>;
}

export interface PartitionDescriptor {
  file: string;
  index: number;
  recordCount: number;
  byteSize: number;
  sha256: string;
}

export interface OversizedRecordDescriptor {
  id: string;
  file: string;
  byteSize: number;
  sha256: string;
}

export interface CollectionMetaFile {
  collection: PartitionedCollectionName;
  schemaVersion: 2;
  totalRecords: number;
  contentSha256: string;
  partitions: PartitionDescriptor[];
  oversizedRecords: OversizedRecordDescriptor[];
  updatedAt: string;
}

export interface PartitionFilePayload<T = Record<string, unknown>> {
  collection: PartitionedCollectionName;
  schemaVersion: 2;
  partitionIndex: number;
  recordCount: number;
  sha256: string;
  records: T[];
  updatedAt: string;
}

export interface CollectionIndexEntry {
  id: string;
  label: string;
  secondary?: string;
  file: string;
  updatedAt?: string;
}

export interface CollectionIndexFile {
  collection: PartitionedCollectionName;
  schemaVersion: 2;
  generatedAt: string;
  entries: CollectionIndexEntry[];
}

export interface WorkspaceManifestFile {
  schemaVersion: 2;
  workspaceId: string;
  accountId?: string;
  collections: Partial<
    Record<
      PartitionedCollectionName,
      {
        totalRecords: number;
        partitionCount: number;
        oversizedCount: number;
        metaFile: string;
        metaSha256: string;
        contentSha256: string;
      }
    >
  >;
  settingsSha256: string;
  teamSettingsSha256: string;
  teamNotificationsSha256: string;
  checksum: string;
  legacyMigrationCheckpoint?: {
    sourceFile: string;
    completedCollections: PartitionedCollectionName[];
    completedAt?: string;
  } | null;
  updatedAt: string;
}

export interface SyncJournalEntry {
  opId: string;
  workspaceId: string;
  status: 'staged' | 'committed';
  writtenPaths: string[];
  obsoletePaths: string[];
  manifestChecksum: string;
  startedAt: string;
  completedAt?: string;
}

export interface FolderDiscoveryResult {
  mode: 'empty' | 'partitioned' | 'legacy-detected';
  workspaceIdMatch: boolean;
  accountIdMatch: boolean;
  existingWorkspaceId?: string;
  existingAccountId?: string;
  legacyFileName?: string;
  legacySnapshot?: WorkspaceBackupSnapshot;
  manifest?: WorkspaceManifestFile;
  manifestVersionToken?: string;
}

export interface PartitionedSaveResult {
  manifest: WorkspaceManifestFile;
  manifestVersionToken?: string;
  writtenFiles: string[];
  skippedCollections: PartitionedCollectionName[];
  deletedOrphans: string[];
  opId: string;
}

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(str: string): number {
  return utf8Encoder.encode(str).byteLength;
}

// Pure TypeScript SHA-256 fallback for environments without WebCrypto subtle
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256SyncFallback(input: string): string {
  const bytes = utf8Encoder.encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const W = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K256[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  return Array.from(H)
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

export async function sha256Hex(input: string): Promise<string> {
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
    try {
      const digest = await globalThis.crypto.subtle.digest('SHA-256', utf8Encoder.encode(input));
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      return sha256SyncFallback(input);
    }
  }
  return sha256SyncFallback(input);
}

function formatPartitionFileName(collection: PartitionedCollectionName, indexOneBased: number): string {
  return `${collection}-${String(indexOneBased).padStart(3, '0')}.json`;
}

function sanitizeRecordId(id: unknown, fallbackIdx: number): string {
  const raw = String(id || `rec_${fallbackIdx}`).trim();
  const safe = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 96);
  return safe || `rec_${fallbackIdx}`;
}

export function getDefaultTeamSettings(nowIso = new Date().toISOString()): TeamSettingsDoc {
  return {
    roundRobinEnabled: false,
    requireSharePreviewBeforeAccept: true,
    notifyOnInvite: true,
    notifyOnShare: true,
    notifyOnTransfer: true,
    attributionRule: 'Closed-Won Deal Value',
    updatedAt: nowIso,
  };
}

function extractIndexEntry(
  collection: PartitionedCollectionName,
  record: Record<string, unknown>,
  file: string,
  fallbackIdx: number
): CollectionIndexEntry {
  const id = String(record.id || `rec_${fallbackIdx}`);
  const label = String(
    record.title ||
      record.name ||
      record.subject ||
      ([record.firstName, record.lastName].filter(Boolean).join(' ').trim()) ||
      record.email ||
      record.action ||
      id
  ).slice(0, 120);
  const secondary =
    typeof record.email === 'string'
      ? record.email
      : typeof record.stage === 'string'
        ? record.stage
        : typeof record.status === 'string'
          ? record.status
          : undefined;
  const updatedAt =
    typeof record.updatedAt === 'string'
      ? record.updatedAt
      : typeof record.createdAt === 'string'
        ? record.createdAt
        : undefined;
  return {
    id,
    label,
    ...(secondary ? { secondary } : {}),
    file,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export interface PartitionCollectionBuildResult {
  meta: CollectionMetaFile;
  partitionFiles: Array<{ path: string; content: string }>;
  oversizedFiles: Array<{ path: string; content: string }>;
  indexFile: { path: string; content: string };
}

export async function partitionCollectionRecords(
  collection: PartitionedCollectionName,
  records: Array<Record<string, unknown>>,
  options: {
    maxRecordsPerPartition?: number;
    maxBytesPerPartition?: number;
    nowIso?: string;
  } = {}
): Promise<PartitionCollectionBuildResult> {
  const maxRecords = Math.max(1, options.maxRecordsPerPartition ?? PARTITION_MAX_RECORDS);
  const maxBytes = Math.max(4096, options.maxBytesPerPartition ?? PARTITION_MAX_BYTES);
  const nowIso = options.nowIso ?? new Date().toISOString();

  const serializedRecords = records.map((rec, idx) => ({
    record: rec,
    json: JSON.stringify(rec),
    id: sanitizeRecordId(rec.id, idx),
  }));

  const normalRecords: Array<{ record: Record<string, unknown>; json: string; id: string; idx: number }> = [];
  const oversizedFiles: Array<{ path: string; content: string }> = [];
  const oversizedDescriptors: OversizedRecordDescriptor[] = [];
  const indexEntries: CollectionIndexEntry[] = [];

  for (let i = 0; i < serializedRecords.length; i += 1) {
    const item = serializedRecords[i];
    const recBytes = utf8ByteLength(item.json);
    // Reserve ~512 bytes for partition envelope overhead when checking single-record threshold
    if (recBytes > maxBytes - 512) {
      const relPath = `oversized/${collection}_${item.id}.json`;
      const payload = JSON.stringify({
        collection,
        schemaVersion: 2,
        recordId: item.id,
        record: item.record,
        updatedAt: nowIso,
      });
      const digest = await sha256Hex(payload);
      oversizedFiles.push({ path: relPath, content: payload });
      oversizedDescriptors.push({
        id: item.id,
        file: relPath,
        byteSize: utf8ByteLength(payload),
        sha256: digest,
      });
      indexEntries.push(extractIndexEntry(collection, item.record, relPath, i));
    } else {
      normalRecords.push({ ...item, idx: i });
    }
  }

  const partitionDescriptors: PartitionDescriptor[] = [];
  const partitionFiles: Array<{ path: string; content: string }> = [];

  let chunk: Array<{ record: Record<string, unknown>; json: string; idx: number }> = [];
  let chunkBytes = 256; // envelope overhead reserve
  let partNum = 1;

  const flushChunk = async () => {
    if (chunk.length === 0) return;
    const file = formatPartitionFileName(collection, partNum);
    const recordsArr = chunk.map((c) => c.record);
    const recordsJson = JSON.stringify(recordsArr);
    const contentSha = await sha256Hex(recordsJson);
    const payloadObj: PartitionFilePayload = {
      collection,
      schemaVersion: 2,
      partitionIndex: partNum,
      recordCount: recordsArr.length,
      sha256: contentSha,
      records: recordsArr,
      updatedAt: nowIso,
    };
    const content = JSON.stringify(payloadObj);
    const fileSha = await sha256Hex(content);
    partitionFiles.push({ path: file, content });
    partitionDescriptors.push({
      file,
      index: partNum,
      recordCount: recordsArr.length,
      byteSize: utf8ByteLength(content),
      sha256: fileSha,
    });
    for (const c of chunk) {
      indexEntries.push(extractIndexEntry(collection, c.record, file, c.idx));
    }
    partNum += 1;
    chunk = [];
    chunkBytes = 256;
  };

  for (const item of normalRecords) {
    const itemBytes = utf8ByteLength(item.json) + 2;
    const wouldExceedCount = chunk.length >= maxRecords;
    const wouldExceedBytes = chunk.length > 0 && chunkBytes + itemBytes > maxBytes;
    if (wouldExceedCount || wouldExceedBytes) {
      await flushChunk();
    }
    chunk.push(item);
    chunkBytes += itemBytes;
  }
  await flushChunk();

  const contentSha256 = await sha256Hex(JSON.stringify(serializedRecords.map((r) => r.record)));
  const meta: CollectionMetaFile = {
    collection,
    schemaVersion: 2,
    totalRecords: records.length,
    contentSha256,
    partitions: partitionDescriptors,
    oversizedRecords: oversizedDescriptors,
    updatedAt: nowIso,
  };

  const indexObj: CollectionIndexFile = {
    collection,
    schemaVersion: 2,
    generatedAt: nowIso,
    entries: indexEntries,
  };

  return {
    meta,
    partitionFiles,
    oversizedFiles,
    indexFile: {
      path: `indexes/${collection}-index.json`,
      content: JSON.stringify(indexObj),
    },
  };
}

function getSnapshotCollectionArray(
  snapshot: WorkspaceBackupSnapshot,
  collection: PartitionedCollectionName
): Array<Record<string, unknown>> {
  const raw = (snapshot as unknown as Record<string, unknown>)[collection];
  if (!Array.isArray(raw)) return [];
  return raw as Array<Record<string, unknown>>;
}

export async function discoverStorageFolder(
  transport: ByosFileTransport,
  expectedWorkspaceId: string,
  expectedAccountId?: string
): Promise<FolderDiscoveryResult> {
  const manifestRes = await transport.readFile('manifest.json');
  if (manifestRes) {
    let parsed: WorkspaceManifestFile;
    try {
      parsed = JSON.parse(manifestRes.content) as WorkspaceManifestFile;
    } catch {
      throw new ByosTransportError('corrupted', 'Remote manifest.json is malformed JSON.');
    }
    const wsMatch = !parsed.workspaceId || parsed.workspaceId === expectedWorkspaceId;
    const acctMatch =
      !expectedAccountId || !parsed.accountId || parsed.accountId === expectedAccountId;
    return {
      mode: 'partitioned',
      workspaceIdMatch: wsMatch,
      accountIdMatch: acctMatch,
      existingWorkspaceId: parsed.workspaceId,
      existingAccountId: parsed.accountId,
      manifest: parsed,
      manifestVersionToken: manifestRes.versionToken,
    };
  }

  for (const legacyName of ['veylo-crm-data.json', 'veylo_workspace.json']) {
    const legacyRes = await transport.readFile(legacyName);
    if (!legacyRes) continue;
    let parsed: WorkspaceBackupSnapshot;
    try {
      parsed = JSON.parse(legacyRes.content) as WorkspaceBackupSnapshot;
    } catch {
      throw new ByosTransportError('corrupted', `Legacy ${legacyName} is malformed JSON.`);
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.workspace) {
      continue;
    }
    const snapshotWsId = parsed.workspace?.id;
    const wsMatch = !snapshotWsId || snapshotWsId === expectedWorkspaceId;
    return {
      mode: 'legacy-detected',
      workspaceIdMatch: wsMatch,
      accountIdMatch: true,
      existingWorkspaceId: snapshotWsId,
      legacyFileName: legacyName,
      legacySnapshot: parsed,
    };
  }

  return {
    mode: 'empty',
    workspaceIdMatch: true,
    accountIdMatch: true,
  };
}

export async function savePartitionedWorkspace(
  transport: ByosFileTransport,
  snapshot: WorkspaceBackupSnapshot,
  options: {
    workspaceId: string;
    accountId?: string;
    expectedManifestVersionToken?: string | null;
    maxRecordsPerPartition?: number;
    maxBytesPerPartition?: number;
    legacyMigrationCheckpoint?: WorkspaceManifestFile['legacyMigrationCheckpoint'];
  }
): Promise<PartitionedSaveResult> {
  const nowIso = new Date().toISOString();
  const opId = `op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  // 1. Validate existing manifest ownership / concurrency token before staging writes
  const existingManifestRes = await transport.readFile('manifest.json');
  let prevManifest: WorkspaceManifestFile | null = null;
  if (existingManifestRes) {
    try {
      prevManifest = JSON.parse(existingManifestRes.content) as WorkspaceManifestFile;
    } catch {
      prevManifest = null;
    }
    if (prevManifest?.workspaceId && prevManifest.workspaceId !== options.workspaceId) {
      throw new ByosTransportError(
        'workspace_mismatch',
        `Folder belongs to workspace "${prevManifest.workspaceId}", expected "${options.workspaceId}".`
      );
    }
    if (
      options.accountId &&
      prevManifest?.accountId &&
      prevManifest.accountId !== options.accountId
    ) {
      throw new ByosTransportError(
        'account_mismatch',
        `Folder belongs to account "${prevManifest.accountId}", expected "${options.accountId}".`
      );
    }
    if (
      options.expectedManifestVersionToken &&
      existingManifestRes.versionToken &&
      options.expectedManifestVersionToken !== existingManifestRes.versionToken
    ) {
      throw new ByosTransportError(
        'conflict',
        'Remote BYOS manifest changed concurrently in another session.'
      );
    }
  }

  const expectedToken =
    options.expectedManifestVersionToken ?? existingManifestRes?.versionToken ?? null;

  const workspaceSettingsJson = JSON.stringify({
    schemaVersion: 2,
    workspace: { ...snapshot.workspace, id: options.workspaceId },
    updatedAt: nowIso,
  });
  const teamSettingsDoc: TeamSettingsDoc = snapshot.teamSettings ?? getDefaultTeamSettings(nowIso);
  const teamSettingsJson = JSON.stringify(teamSettingsDoc);
  const teamNotificationsArr: TeamNotificationItem[] = snapshot.teamNotifications ?? [];
  const teamNotificationsJson = JSON.stringify(teamNotificationsArr);

  const [settingsSha256, teamSettingsSha256, teamNotificationsSha256] = await Promise.all([
    sha256Hex(workspaceSettingsJson),
    sha256Hex(teamSettingsJson),
    sha256Hex(teamNotificationsJson),
  ]);

  const writtenFiles: string[] = [];
  const skippedCollections: PartitionedCollectionName[] = [];
  const obsoletePaths: string[] = [];
  const nextCollectionsMeta: WorkspaceManifestFile['collections'] = {};
  const stagedFiles: Array<{ path: string; content: string }> = [];

  for (const col of PARTITIONED_COLLECTIONS) {
    const records = getSnapshotCollectionArray(snapshot, col);
    const contentSha = await sha256Hex(JSON.stringify(records));
    const prevColSummary = prevManifest?.collections?.[col];
    if (
      prevColSummary &&
      prevColSummary.contentSha256 === contentSha &&
      prevColSummary.totalRecords === records.length
    ) {
      // Unchanged collection — skip rewriting its partitions and metadata
      nextCollectionsMeta[col] = prevColSummary;
      skippedCollections.push(col);
      continue;
    }

    const prevMetaRes = prevColSummary ? await transport.readFile(`${col}.meta.json`) : null;
    let prevMeta: CollectionMetaFile | null = null;
    if (prevMetaRes) {
      try {
        prevMeta = JSON.parse(prevMetaRes.content) as CollectionMetaFile;
      } catch {
        prevMeta = null;
      }
    }

    const built = await partitionCollectionRecords(col, records, {
      maxRecordsPerPartition: options.maxRecordsPerPartition,
      maxBytesPerPartition: options.maxBytesPerPartition,
      nowIso,
    });

    const newPaths = new Set([
      ...built.partitionFiles.map((f) => f.path),
      ...built.oversizedFiles.map((f) => f.path),
    ]);
    if (prevMeta) {
      for (const oldPart of prevMeta.partitions) {
        if (!newPaths.has(oldPart.file)) obsoletePaths.push(oldPart.file);
      }
      for (const oldOver of prevMeta.oversizedRecords) {
        if (!newPaths.has(oldOver.file)) obsoletePaths.push(oldOver.file);
      }
    }

    const metaContent = JSON.stringify(built.meta);
    const metaSha = await sha256Hex(metaContent);
    for (const pf of built.partitionFiles) stagedFiles.push(pf);
    for (const ofile of built.oversizedFiles) stagedFiles.push(ofile);
    stagedFiles.push(built.indexFile);
    stagedFiles.push({ path: `${col}.meta.json`, content: metaContent });

    nextCollectionsMeta[col] = {
      totalRecords: built.meta.totalRecords,
      partitionCount: built.meta.partitions.length,
      oversizedCount: built.meta.oversizedRecords.length,
      metaFile: `${col}.meta.json`,
      metaSha256: metaSha,
      contentSha256: built.meta.contentSha256,
    };
  }

  if (!prevManifest || prevManifest.settingsSha256 !== settingsSha256) {
    stagedFiles.push({ path: 'workspace-settings.json', content: workspaceSettingsJson });
  }
  if (!prevManifest || prevManifest.teamSettingsSha256 !== teamSettingsSha256) {
    stagedFiles.push({ path: 'team-settings.json', content: teamSettingsJson });
  }
  if (!prevManifest || prevManifest.teamNotificationsSha256 !== teamNotificationsSha256) {
    stagedFiles.push({ path: 'team-notifications.json', content: teamNotificationsJson });
  }

  const manifestBodyWithoutChecksum = {
    schemaVersion: 2 as const,
    workspaceId: options.workspaceId,
    ...(options.accountId ? { accountId: options.accountId } : {}),
    collections: nextCollectionsMeta,
    settingsSha256,
    teamSettingsSha256,
    teamNotificationsSha256,
    legacyMigrationCheckpoint:
      options.legacyMigrationCheckpoint !== undefined
        ? options.legacyMigrationCheckpoint
        : (prevManifest?.legacyMigrationCheckpoint ?? null),
    updatedAt: nowIso,
  };
  const manifestChecksum = await sha256Hex(JSON.stringify(manifestBodyWithoutChecksum));
  const nextManifest: WorkspaceManifestFile = {
    ...manifestBodyWithoutChecksum,
    checksum: manifestChecksum,
  };

  // 2. Write crash-recovery journal entry FIRST
  const journalPath = `_journal/${opId}.json`;
  const journalEntry: SyncJournalEntry = {
    opId,
    workspaceId: options.workspaceId,
    status: 'staged',
    writtenPaths: stagedFiles.map((f) => f.path),
    obsoletePaths,
    manifestChecksum,
    startedAt: nowIso,
  };
  await transport.writeFileConditional(journalPath, JSON.stringify(journalEntry), null);

  // 3. Stage all changed partition/meta/index/settings files
  for (const file of stagedFiles) {
    await transport.writeFileConditional(file.path, file.content);
    writtenFiles.push(file.path);
  }

  // 4. Conditional commit of manifest.json (fails cleanly with 412 conflict if remote changed)
  const manifestRes = await transport.writeFileConditional(
    'manifest.json',
    JSON.stringify(nextManifest),
    expectedToken
  );

  // 5. Cleanup obsolete partitions ONLY AFTER manifest commit succeeds
  const deletedOrphans: string[] = [];
  for (const obsolete of obsoletePaths) {
    try {
      await transport.deleteFile(obsolete);
      deletedOrphans.push(obsolete);
    } catch {
      // Best-effort cleanup; recoverAndRepairWorkspace also sweeps orphans safely
    }
  }

  // 6. Clean up completed journal entry
  try {
    await transport.deleteFile(journalPath);
  } catch {
    // Non-fatal
  }

  return {
    manifest: nextManifest,
    manifestVersionToken: manifestRes.versionToken,
    writtenFiles,
    skippedCollections,
    deletedOrphans,
    opId,
  };
}

export async function loadPartitionedWorkspace(
  transport: ByosFileTransport,
  workspaceId: string
): Promise<{
  snapshot: WorkspaceBackupSnapshot;
  manifest: WorkspaceManifestFile;
  manifestVersionToken?: string;
} | null> {
  const manifestRes = await transport.readFile('manifest.json');
  if (!manifestRes) return null;

  let manifest: WorkspaceManifestFile;
  try {
    manifest = JSON.parse(manifestRes.content) as WorkspaceManifestFile;
  } catch {
    throw new ByosTransportError('corrupted', 'Partitioned manifest.json is malformed.');
  }
  if (manifest.workspaceId && manifest.workspaceId !== workspaceId) {
    throw new ByosTransportError(
      'workspace_mismatch',
      `Remote folder belongs to workspace "${manifest.workspaceId}", expected "${workspaceId}".`
    );
  }

  const settingsRes = await transport.readFile('workspace-settings.json');
  if (!settingsRes) {
    throw new ByosTransportError('corrupted', 'Missing workspace-settings.json in partitioned workspace.');
  }
  const settingsObj = JSON.parse(settingsRes.content) as {
    workspace: WorkspaceBackupSnapshot['workspace'];
  };

  let teamSettings: TeamSettingsDoc | undefined;
  const teamSettingsRes = await transport.readFile('team-settings.json');
  if (teamSettingsRes) {
    teamSettings = JSON.parse(teamSettingsRes.content) as TeamSettingsDoc;
  }

  let teamNotifications: TeamNotificationItem[] | undefined;
  const teamNotifRes = await transport.readFile('team-notifications.json');
  if (teamNotifRes) {
    teamNotifications = JSON.parse(teamNotifRes.content) as TeamNotificationItem[];
  }

  const snapshot: WorkspaceBackupSnapshot = {
    schemaVersion: 2,
    exportedAt: manifest.updatedAt,
    workspace: settingsObj.workspace,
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
    ...(teamSettings ? { teamSettings } : {}),
    ...(teamNotifications ? { teamNotifications } : {}),
  };

  for (const col of PARTITIONED_COLLECTIONS) {
    const colSummary = manifest.collections?.[col];
    if (!colSummary) continue;
    const metaRes = await transport.readFile(colSummary.metaFile);
    if (!metaRes) {
      throw new ByosTransportError('corrupted', `Missing metadata file ${colSummary.metaFile}.`);
    }
    const meta = JSON.parse(metaRes.content) as CollectionMetaFile;
    const loadedRecords: Array<Record<string, unknown>> = [];

    for (const part of meta.partitions) {
      const partRes = await transport.readFile(part.file);
      if (!partRes) {
        throw new ByosTransportError('corrupted', `Missing partition file ${part.file}.`);
      }
      const actualSha = await sha256Hex(partRes.content);
      if (actualSha !== part.sha256) {
        throw new ByosTransportError(
          'corrupted',
          `SHA-256 checksum mismatch in ${part.file} (expected ${part.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)}).`
        );
      }
      const partObj = JSON.parse(partRes.content) as PartitionFilePayload;
      if (Array.isArray(partObj.records)) {
        loadedRecords.push(...partObj.records);
      }
    }

    for (const over of meta.oversizedRecords) {
      const overRes = await transport.readFile(over.file);
      if (!overRes) {
        throw new ByosTransportError('corrupted', `Missing oversized record file ${over.file}.`);
      }
      const actualSha = await sha256Hex(overRes.content);
      if (actualSha !== over.sha256) {
        throw new ByosTransportError('corrupted', `SHA-256 mismatch in ${over.file}.`);
      }
      const overObj = JSON.parse(overRes.content) as { record?: Record<string, unknown> };
      if (overObj.record) {
        loadedRecords.push(overObj.record);
      }
    }

    (snapshot as unknown as Record<string, unknown>)[col] = loadedRecords;
  }

  return {
    snapshot,
    manifest,
    manifestVersionToken: manifestRes.versionToken,
  };
}

export interface RecoveryReport {
  recoveredJournals: number;
  rebuiltIndexes: PartitionedCollectionName[];
  cleanedOrphans: string[];
}

export async function recoverAndRepairWorkspace(
  transport: ByosFileTransport,
  workspaceId: string
): Promise<RecoveryReport> {
  const report: RecoveryReport = {
    recoveredJournals: 0,
    rebuiltIndexes: [],
    cleanedOrphans: [],
  };

  const allFiles = await transport.listFiles();
  const journalFiles = allFiles.filter((f) => f.path.startsWith('_journal/'));
  const manifestRes = await transport.readFile('manifest.json');
  const manifest: WorkspaceManifestFile | null = manifestRes
    ? (JSON.parse(manifestRes.content) as WorkspaceManifestFile)
    : null;

  if (manifest && manifest.workspaceId && manifest.workspaceId !== workspaceId) {
    throw new ByosTransportError('workspace_mismatch', 'Manifest belongs to another workspace.');
  }

  // Collect all active referenced paths from manifest + meta files
  const activePaths = new Set<string>([
    'manifest.json',
    'workspace-settings.json',
    'team-settings.json',
    'team-notifications.json',
    'veylo-crm-data.json',
    'veylo_workspace.json',
  ]);

  if (manifest) {
    for (const col of PARTITIONED_COLLECTIONS) {
      const colSummary = manifest.collections?.[col];
      if (!colSummary) continue;
      activePaths.add(colSummary.metaFile);
      activePaths.add(`indexes/${col}-index.json`);
      const metaRes = await transport.readFile(colSummary.metaFile);
      if (!metaRes) continue;
      const meta = JSON.parse(metaRes.content) as CollectionMetaFile;
      const entries: CollectionIndexEntry[] = [];
      for (const p of meta.partitions) {
        activePaths.add(p.file);
      }
      for (const o of meta.oversizedRecords) {
        activePaths.add(o.file);
      }

      // Verify or rebuild index file if missing/corrupt
      const idxPath = `indexes/${col}-index.json`;
      const idxRes = await transport.readFile(idxPath);
      let indexValid = false;
      if (idxRes) {
        try {
          const idxParsed = JSON.parse(idxRes.content) as CollectionIndexFile;
          indexValid = Array.isArray(idxParsed.entries) && idxParsed.entries.length === meta.totalRecords;
        } catch {
          indexValid = false;
        }
      }
      if (!indexValid) {
        let recIdx = 0;
        for (const p of meta.partitions) {
          const pRes = await transport.readFile(p.file);
          if (!pRes) continue;
          const pObj = JSON.parse(pRes.content) as PartitionFilePayload;
          for (const rec of pObj.records || []) {
            entries.push(extractIndexEntry(col, rec, p.file, recIdx++));
          }
        }
        for (const o of meta.oversizedRecords) {
          const oRes = await transport.readFile(o.file);
          if (!oRes) continue;
          const oObj = JSON.parse(oRes.content) as { record?: Record<string, unknown> };
          if (oObj.record) {
            entries.push(extractIndexEntry(col, oObj.record, o.file, recIdx++));
          }
        }
        const rebuilt: CollectionIndexFile = {
          collection: col,
          schemaVersion: 2,
          generatedAt: new Date().toISOString(),
          entries,
        };
        await transport.writeFileConditional(idxPath, JSON.stringify(rebuilt));
        report.rebuiltIndexes.push(col);
      }
    }
  }

  // Clean up interrupted journal entries and any unreferenced orphan partition files
  for (const jf of journalFiles) {
    const jRes = await transport.readFile(jf.path);
    if (jRes) {
      report.recoveredJournals += 1;
      try {
        const jData = JSON.parse(jRes.content) as SyncJournalEntry;
        if (manifest && jData.manifestChecksum === manifest.checksum) {
          for (const obs of jData.obsoletePaths) {
            if (!activePaths.has(obs)) {
              await transport.deleteFile(obs).catch(() => undefined);
              report.cleanedOrphans.push(obs);
            }
          }
        } else {
          // Staged write never committed manifest: remove dangling unreferenced staged files
          for (const written of jData.writtenPaths) {
            if (!activePaths.has(written)) {
              await transport.deleteFile(written).catch(() => undefined);
              report.cleanedOrphans.push(written);
            }
          }
        }
      } catch {
        // Delete corrupted journal entry
      }
    }
    await transport.deleteFile(jf.path).catch(() => undefined);
  }

  // Sweep any remaining orphan partition/meta/oversized files not referenced in activePaths
  for (const entry of allFiles) {
    if (
      !entry.path.startsWith('attachments/') &&
      !entry.path.startsWith('attachment_') &&
      !entry.path.startsWith('_journal/') &&
      !activePaths.has(entry.path) &&
      (entry.path.endsWith('.json'))
    ) {
      await transport.deleteFile(entry.path).catch(() => undefined);
      report.cleanedOrphans.push(entry.path);
    }
  }

  return report;
}

export async function migrateLegacySnapshotToPartitioned(
  transport: ByosFileTransport,
  legacySnapshot: WorkspaceBackupSnapshot,
  options: {
    workspaceId: string;
    accountId?: string;
    legacyFileName?: string;
    maxRecordsPerPartition?: number;
    maxBytesPerPartition?: number;
  }
): Promise<PartitionedSaveResult> {
  // Never delete original legacy veylo-crm-data.json file; preserve it untouched alongside schema v2 layout!
  const result = await savePartitionedWorkspace(transport, legacySnapshot, {
    workspaceId: options.workspaceId,
    accountId: options.accountId,
    maxRecordsPerPartition: options.maxRecordsPerPartition,
    maxBytesPerPartition: options.maxBytesPerPartition,
    legacyMigrationCheckpoint: {
      sourceFile: options.legacyFileName || 'veylo-crm-data.json',
      completedCollections: [...PARTITIONED_COLLECTIONS],
      completedAt: new Date().toISOString(),
    },
  });
  return result;
}

export async function restoreWorkspaceAndVerify(
  transport: ByosFileTransport,
  backup: WorkspaceBackupSnapshot,
  options: {
    workspaceId: string;
    accountId?: string;
    maxRecordsPerPartition?: number;
    maxBytesPerPartition?: number;
  }
): Promise<{
  saved: PartitionedSaveResult;
  verifiedCounts: Record<PartitionedCollectionName, number>;
}> {
  const saved = await savePartitionedWorkspace(transport, backup, {
    workspaceId: options.workspaceId,
    accountId: options.accountId,
    maxRecordsPerPartition: options.maxRecordsPerPartition,
    maxBytesPerPartition: options.maxBytesPerPartition,
  });
  const loaded = await loadPartitionedWorkspace(transport, options.workspaceId);
  if (!loaded) {
    throw new ByosTransportError('corrupted', 'Restore verification failed: manifest not readable.');
  }
  const verifiedCounts = {} as Record<PartitionedCollectionName, number>;
  for (const col of PARTITIONED_COLLECTIONS) {
    const expected = getSnapshotCollectionArray(backup, col).length;
    const actual = getSnapshotCollectionArray(loaded.snapshot, col).length;
    if (expected !== actual) {
      throw new ByosTransportError(
        'corrupted',
        `Restore verification count mismatch for ${col}: expected ${expected}, got ${actual}.`
      );
    }
    verifiedCounts[col] = actual;
  }
  return { saved, verifiedCounts };
}

/**
 * In-memory deterministic ByosFileTransport implementing conditional writes (`expectedVersionToken`)
 * for unit tests, benchmarks, and offline-simulator verification.
 */
export function createMemoryByosTransport(
  options: { readOnly?: boolean; quotaLimitBytes?: number; providerId?: string } = {}
): ByosFileTransport & {
  files: Map<string, { content: string; versionToken: string; modifiedAt: string }>;
  setReadOnly: (val: boolean) => void;
} {
  const files = new Map<string, { content: string; versionToken: string; modifiedAt: string }>();
  let readOnly = Boolean(options.readOnly);
  let seq = 1;

  const totalBytesUsed = () => {
    let sum = 0;
    for (const f of files.values()) sum += utf8ByteLength(f.content);
    return sum;
  };

  return {
    providerId: options.providerId || 'memory',
    files,
    setReadOnly(val: boolean) {
      readOnly = val;
    },
    async listFiles(prefix?: string) {
      const out: ByosTransportFileEntry[] = [];
      for (const [p, entry] of files.entries()) {
        if (!prefix || p.startsWith(prefix)) {
          out.push({
            path: p,
            sizeBytes: utf8ByteLength(entry.content),
            versionToken: entry.versionToken,
            modifiedAt: entry.modifiedAt,
          });
        }
      }
      return out.sort((a, b) => a.path.localeCompare(b.path));
    },
    async readFile(relativePath: string) {
      const entry = files.get(relativePath);
      if (!entry) return null;
      return {
        content: entry.content,
        versionToken: entry.versionToken,
        modifiedAt: entry.modifiedAt,
      };
    },
    async writeFileConditional(
      relativePath: string,
      content: string,
      expectedVersionToken?: string | null
    ) {
      if (readOnly) {
        throw new ByosTransportError('read_only', 'Storage destination is read-only.');
      }
      const existing = files.get(relativePath);
      if (expectedVersionToken !== undefined) {
        if (expectedVersionToken === null && existing) {
          throw new ByosTransportError('conflict', `File ${relativePath} already exists.`);
        }
        if (
          typeof expectedVersionToken === 'string' &&
          existing &&
          existing.versionToken !== expectedVersionToken
        ) {
          throw new ByosTransportError(
            'conflict',
            `ETag conflict on ${relativePath}: expected ${expectedVersionToken}, found ${existing.versionToken}.`
          );
        }
      }
      if (options.quotaLimitBytes !== undefined) {
        const current = existing ? utf8ByteLength(existing.content) : 0;
        const projected = totalBytesUsed() - current + utf8ByteLength(content);
        if (projected > options.quotaLimitBytes) {
          throw new ByosTransportError('quota_exceeded', 'Storage quota exceeded.');
        }
      }
      const nextToken = `v_${seq++}`;
      const modifiedAt = new Date().toISOString();
      files.set(relativePath, { content, versionToken: nextToken, modifiedAt });
      return { versionToken: nextToken, modifiedAt };
    },
    async deleteFile(relativePath: string) {
      if (readOnly) {
        throw new ByosTransportError('read_only', 'Storage destination is read-only.');
      }
      files.delete(relativePath);
    },
  };
}

export function canonicalizeForSha256(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForSha256(item));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const val = obj[key];
      if (val !== undefined) {
        sorted[key] = canonicalizeForSha256(val);
      }
    }
    return sorted;
  }
  return value;
}

export async function computeRecordSha256(record: unknown): Promise<string> {
  return sha256Hex(JSON.stringify(canonicalizeForSha256(record)));
}

export interface MigrationRecordDigest {
  id: string;
  recordSha256: string;
  updatedAt?: string;
}

export async function computePartitionChainSha256(
  recordDigests: MigrationRecordDigest[]
): Promise<string> {
  const ordered = [...recordDigests]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => `${r.id}:${r.recordSha256}`);
  return sha256Hex(JSON.stringify(ordered));
}

export async function computeCollectionMetaChainSha256(
  partitionSha256List: string[]
): Promise<string> {
  return sha256Hex(JSON.stringify([...partitionSha256List].sort()));
}

export async function computeWorkspaceRootChainSha256(
  collectionMetaDigests: Array<{ collection: string; metaSha256: string }>,
  settingsSha256 = ''
): Promise<string> {
  const ordered = [...collectionMetaDigests]
    .sort((a, b) => a.collection.localeCompare(b.collection))
    .map((c) => `${c.collection}:${c.metaSha256}`);
  return sha256Hex(JSON.stringify({ collections: ordered, settingsSha256 }));
}

export interface MigrationFkViolation {
  collection: string;
  recordId: string;
  field: string;
  targetCollection: string;
  targetId: string;
}

export interface MigrationFkIntegrityResult {
  valid: boolean;
  danglingReferences: MigrationFkViolation[];
}

export function validateMigrationFkIntegrity(
  collections: Record<string, Array<Record<string, unknown>>>
): MigrationFkIntegrityResult {
  const idSets: Record<string, Set<string>> = {};
  for (const [col, docs] of Object.entries(collections)) {
    idSets[col] = new Set(
      (docs || [])
        .map((d) => (typeof d.id === 'string' ? d.id.trim() : ''))
        .filter(Boolean)
    );
  }

  const rules: Array<{
    collection: string;
    field: string;
    targetCollection: string;
  }> = [
    { collection: 'contacts', field: 'companyId', targetCollection: 'companies' },
    { collection: 'deals', field: 'companyId', targetCollection: 'companies' },
    { collection: 'deals', field: 'contactId', targetCollection: 'contacts' },
    { collection: 'activities', field: 'dealId', targetCollection: 'deals' },
    { collection: 'activities', field: 'contactId', targetCollection: 'contacts' },
    { collection: 'quotes', field: 'dealId', targetCollection: 'deals' },
  ];

  const danglingReferences: MigrationFkViolation[] = [];
  for (const rule of rules) {
    const docs = collections[rule.collection] || [];
    const targetIds = idSets[rule.targetCollection];
    if (!targetIds || targetIds.size === 0) continue;
    for (const doc of docs) {
      const recordId = typeof doc.id === 'string' ? doc.id : '';
      const targetId = typeof doc[rule.field] === 'string' ? String(doc[rule.field]).trim() : '';
      if (targetId && !targetIds.has(targetId)) {
        danglingReferences.push({
          collection: rule.collection,
          recordId,
          field: rule.field,
          targetCollection: rule.targetCollection,
          targetId,
        });
      }
    }
  }

  return {
    valid: danglingReferences.length === 0,
    danglingReferences,
  };
}

export type { AuditLogEntry, TeamActivityItem };

