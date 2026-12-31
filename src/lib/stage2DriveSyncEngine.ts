import crypto from 'node:crypto';
import {
  DRIVE_FOLDER_MIME,
  DriveFolderRepairError,
} from './driveFolderRegistry.ts';
import {
  DriveIdentityError,
  type DriveIdentityRegistry,
} from './driveIdentityRegistry.ts';
import {
  type ParquetCodecName,
  type ParquetColumnSchema,
  type ParquetRow,
  readParquetTable,
  resolveDefaultParquetCodec,
  writeParquetTable,
} from './parquetCodec.ts';
import type { PostgresExecutor } from './postgresPool.ts';
import type { PostgresSyncHub, SyncConflictItem } from './postgresSyncHub.ts';
import { redactSecretsForLog } from './sanitization.ts';
import { Stage1RecoveryError } from './cloudArchiveEngine.ts';
import { Stage1TransportResolutionError } from './serverByosBroker.ts';
import {
  type PreviousSnapshotRef,
  type WorkspaceDriveCollectionSyncRecord,
  type WorkspaceDriveConnectionStatus,
  WorkspaceDriveRepository,
} from './workspaceDriveRepository.ts';

export const STAGE2_SYNC_SCHEMA_VERSION = 1;
export const STAGE2_MAX_PREVIOUS_SNAPSHOTS = 10;
export const DEFAULT_STAGE2_SYNC_LEASE_MS = 3 * 60_000;
export const DEFAULT_STAGE2_MAX_RETRY_ATTEMPTS = 8;

const WORKSPACE_SINGLETON_MODULES = new Set([
  'workspace',
  'teamSettings',
  'customRoles',
]);

export const STAGE2_COLLECTION_FOLDER_MAP: Readonly<Record<string, string>> = Object.freeze({
  contacts: 'Contacts',
  deals: 'Deals',
  companies: 'Companies',
  activities: 'Activities',
  tasks: 'Tasks',
});

export interface CollectionSchemaSpec {
  collection: string;
  folderName: string;
  isOtherCollection: boolean;
  schemaVersion: number;
  columns: ParquetColumnSchema[];
}

const BASE_COLUMNS: ParquetColumnSchema[] = [
  { name: 'record_id', type: 'UTF8', nullable: false },
  { name: 'workspace_id', type: 'UTF8', nullable: false },
  { name: 'owner_uid', type: 'UTF8', nullable: true },
  { name: 'module', type: 'UTF8', nullable: false },
  { name: 'revision', type: 'INT64', nullable: false },
  { name: 'last_seq_no', type: 'INT64', nullable: false },
  { name: 'is_deleted', type: 'BOOLEAN', nullable: false },
  { name: 'created_at', type: 'UTF8', nullable: true },
  { name: 'updated_at', type: 'UTF8', nullable: false },
  { name: 'deleted_at', type: 'UTF8', nullable: true },
];

const MODULE_TYPED_COLUMNS: Readonly<Record<string, ParquetColumnSchema[]>> = {
  contacts: [
    { name: 'first_name', type: 'UTF8', nullable: true },
    { name: 'last_name', type: 'UTF8', nullable: true },
    { name: 'email', type: 'UTF8', nullable: true },
    { name: 'phone', type: 'UTF8', nullable: true },
    { name: 'company_id', type: 'UTF8', nullable: true },
    { name: 'lifecycle_stage', type: 'UTF8', nullable: true },
    { name: 'lead_status', type: 'UTF8', nullable: true },
    { name: 'lead_score', type: 'DOUBLE', nullable: true },
  ],
  deals: [
    { name: 'title', type: 'UTF8', nullable: true },
    { name: 'stage', type: 'UTF8', nullable: true },
    { name: 'status', type: 'UTF8', nullable: true },
    { name: 'amount', type: 'DOUBLE', nullable: true },
    { name: 'currency', type: 'UTF8', nullable: true },
    { name: 'company_id', type: 'UTF8', nullable: true },
    { name: 'contact_id', type: 'UTF8', nullable: true },
    { name: 'close_date', type: 'UTF8', nullable: true },
  ],
  companies: [
    { name: 'name', type: 'UTF8', nullable: true },
    { name: 'domain', type: 'UTF8', nullable: true },
    { name: 'industry', type: 'UTF8', nullable: true },
    { name: 'website', type: 'UTF8', nullable: true },
    { name: 'phone', type: 'UTF8', nullable: true },
    { name: 'city', type: 'UTF8', nullable: true },
  ],
  activities: [
    { name: 'type', type: 'UTF8', nullable: true },
    { name: 'subject', type: 'UTF8', nullable: true },
    { name: 'status', type: 'UTF8', nullable: true },
    { name: 'due_date', type: 'UTF8', nullable: true },
    { name: 'contact_id', type: 'UTF8', nullable: true },
    { name: 'deal_id', type: 'UTF8', nullable: true },
    { name: 'company_id', type: 'UTF8', nullable: true },
  ],
  tasks: [
    { name: 'title', type: 'UTF8', nullable: true },
    { name: 'status', type: 'UTF8', nullable: true },
    { name: 'priority', type: 'UTF8', nullable: true },
    { name: 'due_date', type: 'UTF8', nullable: true },
  ],
};

export function getCollectionSchemaSpec(moduleName: string): CollectionSchemaSpec {
  const clean = moduleName.trim();
  const knownFolder = STAGE2_COLLECTION_FOLDER_MAP[clean];
  const typedCols = MODULE_TYPED_COLUMNS[clean] ?? [];
  return {
    collection: clean,
    folderName: knownFolder || clean,
    isOtherCollection: !knownFolder,
    schemaVersion: STAGE2_SYNC_SCHEMA_VERSION,
    columns: [
      ...BASE_COLUMNS,
      ...typedCols,
      // Lossless JSON column ensures full fidelity for custom/nested fields on restore
      { name: 'data_json', type: 'UTF8', nullable: false },
    ],
  };
}

function asNullableString(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return null;
}

function asNullableDouble(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function recordToParquetRow(params: {
  workspaceId: string;
  module: string;
  recordId: string;
  ownerUid: string | null;
  currentRevision: number;
  lastSeqNo: number;
  isDeleted: boolean;
  deletedAt: string | null;
  updatedAt: string;
  data: Record<string, unknown>;
}): ParquetRow {
  const d = params.data || {};
  const row: ParquetRow = {
    record_id: params.recordId,
    workspace_id: params.workspaceId,
    owner_uid: params.ownerUid,
    module: params.module,
    revision: params.currentRevision,
    last_seq_no: params.lastSeqNo,
    is_deleted: params.isDeleted,
    created_at: asNullableString(d.createdAt),
    updated_at: params.updatedAt,
    deleted_at: params.deletedAt,
    data_json: JSON.stringify(d),
  };

  if (params.module === 'contacts') {
    row.first_name = asNullableString(d.firstName);
    row.last_name = asNullableString(d.lastName);
    row.email = asNullableString(d.email);
    row.phone = asNullableString(d.phone);
    row.company_id = asNullableString(d.companyId);
    row.lifecycle_stage = asNullableString(d.lifecycleStage);
    row.lead_status = asNullableString(d.leadStatus);
    row.lead_score = asNullableDouble(d.leadScore);
  } else if (params.module === 'deals') {
    row.title = asNullableString(d.title ?? d.name);
    row.stage = asNullableString(d.stage);
    row.status = asNullableString(d.status);
    row.amount = asNullableDouble(d.value ?? d.amount);
    row.currency = asNullableString(d.currency);
    row.company_id = asNullableString(d.companyId);
    row.contact_id = asNullableString(d.contactId);
    row.close_date = asNullableString(d.expectedCloseDate ?? d.closeDate);
  } else if (params.module === 'companies') {
    row.name = asNullableString(d.name);
    row.domain = asNullableString(d.domain);
    row.industry = asNullableString(d.industry);
    row.website = asNullableString(d.website);
    row.phone = asNullableString(d.phone);
    row.city = asNullableString(d.city);
  } else if (params.module === 'activities') {
    row.type = asNullableString(d.type);
    row.subject = asNullableString(d.subject ?? d.title);
    row.status = asNullableString(d.status);
    row.due_date = asNullableString(d.dueDate);
    row.contact_id = asNullableString(d.contactId);
    row.deal_id = asNullableString(d.dealId);
    row.company_id = asNullableString(d.companyId);
  } else if (params.module === 'tasks') {
    row.title = asNullableString(d.title ?? d.subject);
    row.status = asNullableString(d.status);
    row.priority = asNullableString(d.priority);
    row.due_date = asNullableString(d.dueDate);
  }

  return row;
}

export interface Stage2CollectionManifest {
  manifestVersion: 2;
  app: 'Veylo CRM';
  workspaceId: string;
  ownerUid: string;
  collection: string;
  schemaVersion: number;
  format: 'parquet';
  compressionCodec: ParquetCodecName;
  schemaFile: {
    driveFileId: string;
    filename: 'schema.json';
    sha256Checksum: string;
  };
  latestSnapshot: {
    version: number;
    filename: string;
    driveFileId: string;
    sha256Checksum: string;
    sizeBytes: number;
    recordCount: number;
    watermarkSeq: number;
    codec: ParquetCodecName;
    verifiedAt: string;
  };
  previousSnapshots: PreviousSnapshotRef[];
  journal: {
    filename: 'changes.jsonl';
    driveFileId: string;
    sha256Checksum: string;
    entryCount: number;
    lastSeqNo: number;
  };
  updatedAt: string;
  manifestChecksum: string;
}

export interface Stage2DriveSyncStatus {
  workspaceId: string;
  postgresStatus: 'available' | 'unavailable';
  driveConnectionStatus: WorkspaceDriveConnectionStatus | 'not_provisioned';
  driveSyncStatus: 'idle' | 'pending' | 'syncing' | 'synced' | 'failed' | 'needs_reconnect';
  driveReconnectRequired: boolean;
  lastAcceptedSeqNo: number;
  lastSyncedSeqNo: number;
  pendingOpsCount: number;
  failedOpsCount: number;
  syncedOpsCount: number;
  lastVerifiedDriveSaveAt: string | null;
  nextRetryAt: string | null;
  lastError: string | null;
  parquetCodec: ParquetCodecName;
  collections: WorkspaceDriveCollectionSyncRecord[];
}

export interface Stage2DriveSyncResult {
  synced: boolean;
  workspaceId: string;
  syncedOpsCount: number;
  collectionsUpdated: string[];
  filesUploaded: Array<{ collection: string; path: string; driveFileId: string; sha256: string }>;
  failedCollections: Array<{ ownerUid: string; collection: string; error: string }>;
  lastSyncedSeqNo: number;
  verifiedAt: string | null;
  reconnectRequired?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

export interface Stage2ReconcileDiff {
  workspaceId: string;
  applyMode: 'preview' | 'fill_missing';
  checkedAt: string;
  collectionsChecked: number;
  onlyInDrive: Array<{ module: string; recordId: string; ownerUid: string; driveRevision: number }>;
  onlyInPostgres: Array<{ module: string; recordId: string; ownerUid: string; pgRevision: number }>;
  newerInDrive: Array<{
    module: string;
    recordId: string;
    ownerUid: string;
    driveRevision: number;
    pgRevision: number;
  }>;
  newerInPostgres: Array<{
    module: string;
    recordId: string;
    ownerUid: string;
    driveRevision: number;
    pgRevision: number;
  }>;
  matchedCount: number;
  restoredCount: number;
  errors: Array<{ ownerUid: string; collection: string; error: string }>;
}

export interface Stage2DrivePullCollectionReport {
  ownerUid: string;
  collection: string;
  source:
    | 'stage2_parquet_jsonl'
    | 'stage2_shared'
    | 'stage1_archive'
    | 'stage1_archive_collections'
    | 'stage1_partitioned';
  manifestFileId?: string | null;
  checkedCount: number;
  restoredCount: number;
  skippedIdenticalCount: number;
  preservedPostgresCount: number;
  conflictCount: number;
  tombstonesPreservedCount: number;
  error?: string;
}

export interface Stage2DrivePullResult {
  pullId: string;
  workspaceId: string;
  actorUid: string;
  actorRole: 'company_admin' | 'company_staff';
  scope: 'workspace' | 'member_and_shared';
  applyMode: 'preview' | 'apply';
  checkedAt: string;
  upToDate: boolean;
  collectionsChecked: number;
  restoredCount: number;
  skippedIdenticalCount: number;
  preservedPostgresCount: number;
  conflictCount: number;
  tombstonesPreservedCount: number;
  stage1FallbackUsed: boolean;
  collections: Stage2DrivePullCollectionReport[];
  onlyInDrive: Array<{ module: string; recordId: string; ownerUid: string; driveRevision: number }>;
  onlyInPostgres: Array<{ module: string; recordId: string; ownerUid: string; pgRevision: number }>;
  newerInDrive: Array<{
    module: string;
    recordId: string;
    ownerUid: string;
    driveRevision: number;
    pgRevision: number;
  }>;
  newerInPostgres: Array<{
    module: string;
    recordId: string;
    ownerUid: string;
    driveRevision: number;
    pgRevision: number;
  }>;
  conflictsCreated: SyncConflictItem[];
  errors: Array<{ ownerUid: string; collection: string; error: string }>;
  missingFiles: string[];
  checksumFailures: Array<{
    path: string;
    expected?: string;
    actual?: string;
    reason: string;
  }>;
  folderIdentityErrors: string[];
  verifiedArchiveExists: boolean;
  stage1ArchiveId?: string | null;
  stage1CollectionFallbackUsed?: boolean;
  stage1ScheduledForStage2Count: number;
  stage1VerifiedFilesCount?: number;
  reconnectRequired?: boolean;
  errorCode?: string;
  errorMessage?: string;
}

interface DriveApiNode {
  id: string;
  name?: string;
  mimeType?: string;
  trashed?: boolean;
  parents?: string[];
  appProperties?: Record<string, string>;
  size?: string;
}

class Stage2DriveAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Stage2DriveAuthError';
  }
}

export interface Stage2DriveSyncEngineOptions {
  executor: PostgresExecutor;
  repository: WorkspaceDriveRepository;
  syncHub: PostgresSyncHub;
  getAccessToken: (workspaceId: string) => Promise<{ accessToken: string; email: string | null }>;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  codec?: ParquetCodecName;
  pollIntervalMs?: number;
  syncLeaseMs?: number;
  maxRetryAttempts?: number;
  workerId?: string;
  withDistributedLock?: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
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
  /** Optional Firestore-authoritative Drive identity registry (enforces mismatch checks & registers canonical driveFileIds). */
  identityRegistry?: DriveIdentityRegistry;
  /** Optional read-only Stage 1 verified archive loader for pre-Stage-2 historical recovery (Admin only). */
  loadStage1ArchiveSnapshot?: (workspaceId: string) => Promise<{
    source: 'stage1_archive' | 'stage1_archive_collections' | 'stage1_partitioned';
    manifestVersion: number;
    watermarkSeq: number;
    snapshot: object;
    customRoles?: Array<object>;
    tombstones?: Array<{
      module: string;
      recordId: string;
      deletedAt?: string;
      revision?: number;
      seqNo?: number;
    }>;
    archiveId?: string;
    manifestChecksum?: string;
    manifestSha256MatchedPg?: boolean | null;
    collectionFallbackUsed?: boolean;
    verifiedFilesCount?: number;
    layoutMode?: 'two_level' | 'legacy_three_level';
    identitySource?: 'firestore' | 'folder_registry' | 'postgres_connection';
  } | null>;
}

class Stage2CorruptJournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Stage2CorruptJournalError';
  }
}

function classifyStage2DriveError(err: unknown): {
  message: string;
  isAuth: boolean;
  isPermanent: boolean;
} {
  const message = redactSecretsForLog(err instanceof Error ? err.message : String(err));
  const isAuth = err instanceof Stage2DriveAuthError || /\b401\b|invalid_grant|revoked|token expired/i.test(message);
  if (isAuth) {
    return { message, isAuth: true, isPermanent: false };
  }
  const isPermanent =
    err instanceof DriveFolderRepairError ||
    err instanceof Stage2CorruptJournalError ||
    /DRIVE_FOLDER_REPAIR_REQUIRED|DUPLICATE_DRIVE_FOLDERS_DETECTED|appProperties check|corrupt|invalid jsonl/i.test(message) ||
    /\((400|403|404)\)/.test(message);
  return { message, isAuth: false, isPermanent };
}

function sha256Hex(buf: Uint8Array | Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function stableNormalizeValue(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(stableNormalizeValue);
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      const child = (val as Record<string, unknown>)[k];
      if (child !== undefined) {
        out[k] = stableNormalizeValue(child);
      }
    }
    return out;
  }
  return val;
}

function canonicalDataHash(data: Record<string, unknown>): string {
  return sha256Hex(JSON.stringify(stableNormalizeValue(data || {})));
}

function safeParseJsonObject(val: unknown): Record<string, unknown> {
  if (!val) return {};
  if (typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

interface ReconstructedDriveRecord {
  recordId: string;
  ownerUid: string;
  revision: number;
  seqNo: number;
  isDeleted: boolean;
  deletedAt: string | null;
  updatedAt: string;
  data: Record<string, unknown>;
}

const STAGE1_ARRAY_MODULES = [
  'companies',
  'contacts',
  'deals',
  'activities',
  'campaigns',
  'quotes',
  'automations',
  'bookingLinks',
  'teamMembers',
  'outboundWebhooks',
  'auditLogs',
  'teamActivity',
  'teamNotifications',
  'crmHistory',
] as const;

const ADMIN_ONLY_PULL_MODULES = new Set([
  'customRoles',
  'auditLogs',
  'teamSettings',
  'outboundWebhooks',
]);

function escapeQueryVal(v: string): string {
  return String(v).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function computeRetryDelayMs(attempts: number): number {
  const exp = Math.min(15 * 60_000, 15_000 * Math.pow(2, Math.max(0, attempts - 1)));
  return Math.round(exp);
}

function parseJsonlEntries(raw: string, sourceLabel = 'changes.jsonl'): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Stage2CorruptJournalError(
          `Corrupt JSONL entry in ${sourceLabel} at line ${i + 1}: expected JSON object.`
        );
      }
      out.push(parsed as Record<string, unknown>);
    } catch (err) {
      if (err instanceof Stage2CorruptJournalError) throw err;
      throw new Stage2CorruptJournalError(
        `Corrupt JSONL entry in ${sourceLabel} at line ${i + 1}: invalid JSON.`
      );
    }
  }
  return out;
}

export function createStage2DriveSyncEngine(options: Stage2DriveSyncEngineOptions) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const codec: ParquetCodecName = options.codec ?? resolveDefaultParquetCodec();
  const pollIntervalMs = Math.max(2_000, options.pollIntervalMs ?? 30_000);
  const syncLeaseMs = Math.max(5_000, options.syncLeaseMs ?? DEFAULT_STAGE2_SYNC_LEASE_MS);
  const maxRetryAttempts = Math.max(1, options.maxRetryAttempts ?? DEFAULT_STAGE2_MAX_RETRY_ATTEMPTS);
  const workerId =
    options.workerId ||
    `s2_${process.pid}_${crypto.randomBytes(6).toString('hex')}`;
  const localLocks = new Map<string, Promise<unknown>>();
  let pollerTimer: ReturnType<typeof setInterval> | null = null;
  let runningCycle = false;

  const withWorkspaceLock = async <T>(
    workspaceId: string,
    fn: () => Promise<T>
  ): Promise<{ acquired: boolean; result?: T; lockMode?: 'redis+pg' | 'pg_advisory' | 'custom' }> => {
    const redisKey = `veylo:stage2_sync:${workspaceId}`;
    const pgKey = `stage2_sync:${workspaceId}`;
    const execLocal = async (): Promise<T> => {
      const prior = localLocks.get(redisKey) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const tail = prior.then(() => gate);
      localLocks.set(redisKey, tail);
      await prior.catch(() => undefined);
      try {
        return await fn();
      } finally {
        release();
        if (localLocks.get(redisKey) === tail) {
          localLocks.delete(redisKey);
        }
      }
    };

    const runWithPgAdvisory = async (): Promise<{ acquired: boolean; result?: T; lockMode: 'pg_advisory' }> => {
      const pgOutcome = await options.executor.withAdvisoryLock(pgKey, execLocal);
      return { acquired: pgOutcome.acquired, result: pgOutcome.result, lockMode: 'pg_advisory' };
    };

    if (options.redisLock) {
      let redisRes: {
        acquired: boolean;
        result?: { acquired: boolean; result?: T };
        unavailable?: boolean;
        errorReason?: 'busy' | 'connection_failed' | 'timeout' | 'unavailable';
        errorMessage?: string;
      };
      try {
        redisRes = await options.redisLock.withLock(
          redisKey,
          () => options.executor.withAdvisoryLock(pgKey, execLocal),
          120_000
        );
      } catch (err) {
        const safeMsg = redactSecretsForLog(err instanceof Error ? err.message : String(err));
        console.warn(`[stage2-sync] Redis lock error (${safeMsg}); falling back to PostgreSQL advisory lock.`);
        return runWithPgAdvisory();
      }

      if (!redisRes.acquired) {
        // Distinguish Redis outage/timeout/connection error from genuine lock contention
        if (redisRes.unavailable) {
          console.warn(
            `[stage2-sync] Redis lock unavailable (${redisRes.errorReason || 'unavailable'}); falling back to PostgreSQL advisory lock.`
          );
          return runWithPgAdvisory();
        }
        return { acquired: false };
      }

      if (!redisRes.result) {
        return { acquired: false };
      }
      return {
        acquired: redisRes.result.acquired,
        result: redisRes.result.result,
        lockMode: 'redis+pg',
      };
    }

    if (options.withDistributedLock) {
      const result = await options.withDistributedLock(redisKey, execLocal);
      return { acquired: true, result, lockMode: 'custom' };
    }

    // No Redis configured: use PostgreSQL advisory lock so multi-replica deployments stay safe
    return runWithPgAdvisory();
  };

  // ---------- Low-level canonical Google Drive helpers ----------

  const driveGetMeta = async (accessToken: string, fileId: string): Promise<DriveApiNode | null> => {
    const fields = encodeURIComponent('id,name,mimeType,trashed,parents,appProperties,size');
    const resp = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=${fields}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (resp.status === 404) return null;
    if (resp.status === 401) {
      throw new Stage2DriveAuthError(
        'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
      );
    }
    if (!resp.ok) {
      throw new Error(`Google Drive metadata lookup failed (${resp.status}).`);
    }
    return (await resp.json()) as DriveApiNode;
  };

  const driveFindFolderByAppProps = async (params: {
    accessToken: string;
    parentId: string;
    appProps: Record<string, string>;
  }): Promise<DriveApiNode | null> => {
    const clauses = [
      `mimeType = '${DRIVE_FOLDER_MIME}'`,
      'trashed = false',
      `'${escapeQueryVal(params.parentId)}' in parents`,
    ];
    for (const [k, v] of Object.entries(params.appProps)) {
      clauses.push(
        `appProperties has { key='${escapeQueryVal(k)}' and value='${escapeQueryVal(v)}' }`
      );
    }
    const q = encodeURIComponent(clauses.join(' and '));
    const fields = encodeURIComponent('files(id,name,mimeType,trashed,parents,appProperties)');
    const resp = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=10&fields=${fields}`,
      { headers: { Authorization: `Bearer ${params.accessToken}` } }
    );
    if (resp.status === 401) {
      throw new Stage2DriveAuthError(
        'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
      );
    }
    if (!resp.ok) {
      throw new Error(`Google Drive folder recovery lookup failed (${resp.status}).`);
    }
    const data = (await resp.json().catch(() => ({}))) as { files?: DriveApiNode[] };
    const matches = (data.files || []).filter(
      (f) => f && f.id && f.mimeType === DRIVE_FOLDER_MIME && !f.trashed
    );
    if (matches.length === 0) return null;
    if (matches.length > 1) {
      throw new DriveFolderRepairError(
        'DUPLICATE_DRIVE_FOLDERS_DETECTED',
        'Multiple folders matched canonical collection metadata. Manual repair required.',
        { duplicateFolderIds: matches.map((m) => m.id) }
      );
    }
    return matches[0]!;
  };

  const driveCreateFolder = async (params: {
    accessToken: string;
    name: string;
    parentId: string;
    appProps: Record<string, string>;
  }): Promise<DriveApiNode> => {
    const fields = encodeURIComponent('id,name,mimeType,trashed,parents,appProperties');
    const resp = await fetchImpl(`https://www.googleapis.com/drive/v3/files?fields=${fields}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: params.name,
        mimeType: DRIVE_FOLDER_MIME,
        parents: [params.parentId],
        appProperties: params.appProps,
      }),
    });
    if (resp.status === 401) {
      throw new Stage2DriveAuthError(
        'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
      );
    }
    if (!resp.ok) {
      throw new Error(`Google Drive folder creation failed (${resp.status}).`);
    }
    const created = (await resp.json()) as DriveApiNode;
    if (!created?.id) {
      throw new Error('Google Drive did not return a canonical folder ID.');
    }
    return created;
  };

  const ensureCanonicalSubfolder = async (params: {
    accessToken: string;
    storedFolderId?: string | null;
    name: string;
    parentId: string;
    appProps: Record<string, string>;
    nodeLabel: string;
  }): Promise<string> => {
    if (params.storedFolderId) {
      const existing = await driveGetMeta(params.accessToken, params.storedFolderId);
      if (!existing || existing.trashed || existing.mimeType !== DRIVE_FOLDER_MIME) {
        throw new DriveFolderRepairError(
          'DRIVE_FOLDER_REPAIR_REQUIRED',
          `Stored canonical folder for ${params.nodeLabel} is missing, trashed, or invalid.`,
          { folderId: params.storedFolderId }
        );
      }
      if (
        !Array.isArray(existing.parents) ||
        !existing.parents.includes(params.parentId)
      ) {
        throw new DriveFolderRepairError(
          'DRIVE_FOLDER_REPAIR_REQUIRED',
          `Stored canonical folder for ${params.nodeLabel} is no longer inside its expected parent.`,
          { folderId: params.storedFolderId }
        );
      }
      const actualProps = existing.appProperties || {};
      for (const [k, v] of Object.entries(params.appProps)) {
        if (actualProps[k] !== v) {
          throw new DriveFolderRepairError(
            'DRIVE_FOLDER_REPAIR_REQUIRED',
            `Stored canonical folder for ${params.nodeLabel} failed appProperties check (${k}).`,
            { folderId: params.storedFolderId }
          );
        }
      }
      return existing.id;
    }

    const recovered = await driveFindFolderByAppProps({
      accessToken: params.accessToken,
      parentId: params.parentId,
      appProps: params.appProps,
    });
    if (recovered) return recovered.id;

    const created = await driveCreateFolder({
      accessToken: params.accessToken,
      name: params.name,
      parentId: params.parentId,
      appProps: params.appProps,
    });
    return created.id;
  };

  const driveFindFileByAppProps = async (params: {
    accessToken: string;
    parentId: string;
    appProps: Record<string, string>;
  }): Promise<DriveApiNode | null> => {
    const clauses = [
      `mimeType != '${DRIVE_FOLDER_MIME}'`,
      'trashed = false',
      `'${escapeQueryVal(params.parentId)}' in parents`,
    ];
    for (const [k, v] of Object.entries(params.appProps)) {
      clauses.push(
        `appProperties has { key='${escapeQueryVal(k)}' and value='${escapeQueryVal(v)}' }`
      );
    }
    const q = encodeURIComponent(clauses.join(' and '));
    const fields = encodeURIComponent('files(id,name,mimeType,trashed,parents,appProperties,size)');
    const resp = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=5&fields=${fields}`,
      { headers: { Authorization: `Bearer ${params.accessToken}` } }
    );
    if (resp.status === 401) {
      throw new Stage2DriveAuthError(
        'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
      );
    }
    if (!resp.ok) {
      throw new Error(`Google Drive file recovery lookup failed (${resp.status}).`);
    }
    const data = (await resp.json().catch(() => ({}))) as { files?: DriveApiNode[] };
    const matches = (data.files || []).filter((f) => f && f.id && !f.trashed);
    return matches[0] ?? null;
  };

  const driveUploadFile = async (params: {
    accessToken: string;
    existingFileId?: string | null;
    parentId: string;
    filename: string;
    contentType: string;
    bytes: Buffer;
    appProps: Record<string, string>;
  }): Promise<string> => {
    let targetId = params.existingFileId ?? null;
    if (targetId) {
      const meta = await driveGetMeta(params.accessToken, targetId);
      if (!meta || meta.trashed) {
        targetId = null;
      }
    }
    if (!targetId) {
      const recovered = await driveFindFileByAppProps({
        accessToken: params.accessToken,
        parentId: params.parentId,
        appProps: params.appProps,
      });
      if (recovered?.id) {
        targetId = recovered.id;
      }
    }

    if (targetId) {
      const resp = await fetchImpl(
        `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(targetId)}?uploadType=media&fields=id`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            'Content-Type': params.contentType,
          },
          body: new Uint8Array(params.bytes),
        }
      );
      if (resp.status === 401) {
        throw new Stage2DriveAuthError(
          'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
        );
      }
      if (!resp.ok) {
        throw new Error(`Google Drive update failed for ${params.filename} (${resp.status}).`);
      }
      const data = (await resp.json().catch(() => ({}))) as { id?: string };
      return data.id || targetId;
    }

    const boundary = `veylo_s2_${crypto.randomBytes(10).toString('hex')}`;
    const metadata = JSON.stringify({
      name: params.filename,
      parents: [params.parentId],
      mimeType: params.contentType,
      appProperties: params.appProps,
    });
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: ${params.contentType}\r\n\r\n`,
        'utf8'
      ),
      params.bytes,
      Buffer.from(`\r\n--${boundary}--`, 'utf8'),
    ]);
    const resp = await fetchImpl(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: new Uint8Array(body),
      }
    );
    if (resp.status === 401) {
      throw new Stage2DriveAuthError(
        'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
      );
    }
    if (!resp.ok) {
      throw new Error(`Google Drive upload failed for ${params.filename} (${resp.status}).`);
    }
    const created = (await resp.json()) as { id?: string };
    if (!created?.id) {
      throw new Error(`Google Drive did not return a file ID for ${params.filename}.`);
    }
    return created.id;
  };

  const driveDownloadBytes = async (accessToken: string, fileId: string): Promise<Buffer | null> => {
    const resp = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    if (resp.status === 404) return null;
    if (resp.status === 401) {
      throw new Stage2DriveAuthError(
        'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
      );
    }
    if (!resp.ok) {
      throw new Error(`Google Drive read-back failed (${resp.status}).`);
    }
    return Buffer.from(await resp.arrayBuffer());
  };

  // ---------- Collection sync implementation ----------

  const claimOperationsForSync = async (params: {
    workspaceId: string;
    opIds: string[];
    force?: boolean;
  }): Promise<string[]> => {
    if (params.opIds.length === 0) return [];
    const nowEpoch = nowMs();
    const nowIso = new Date(nowEpoch).toISOString();
    const leaseExpiresIso = new Date(nowEpoch + syncLeaseMs).toISOString();
    const res = await options.executor.query<{ operation_id: string }>(
      params.force
        ? `UPDATE sync_operations
           SET drive_sync_status = 'syncing',
               drive_sync_started_at = $3::timestamptz,
               drive_sync_lease_expires_at = $4::timestamptz,
               drive_sync_lease_owner = $5
           WHERE workspace_id = $1
             AND operation_id = ANY($2::text[])
             AND COALESCE(drive_sync_status, 'pending') <> 'synced'
             AND (
               COALESCE(drive_sync_status, 'pending') IN ('pending', 'failed')
               OR drive_sync_lease_expires_at IS NULL
               OR drive_sync_lease_expires_at <= $3::timestamptz
               OR drive_sync_lease_owner = $5
             )
           RETURNING operation_id`
        : `UPDATE sync_operations
           SET drive_sync_status = 'syncing',
               drive_sync_started_at = $3::timestamptz,
               drive_sync_lease_expires_at = $4::timestamptz,
               drive_sync_lease_owner = $5
           WHERE workspace_id = $1
             AND operation_id = ANY($2::text[])
             AND (
               COALESCE(drive_sync_status, 'pending') IN ('pending', 'failed')
               OR (
                 drive_sync_status = 'syncing'
                 AND (drive_sync_lease_expires_at IS NULL OR drive_sync_lease_expires_at <= $3::timestamptz)
               )
             )
           RETURNING operation_id`,
      [params.workspaceId, params.opIds, nowIso, leaseExpiresIso, workerId]
    );
    return res.rows.map((r) => String(r.operation_id));
  };

  const markOperationsStatus = async (params: {
    workspaceId: string;
    opIds: string[];
    status: 'pending' | 'syncing' | 'synced' | 'failed';
    errorMessage?: string | null;
    nextRetryAt?: Date | null;
    forcePermanentAttemptCap?: boolean;
  }) => {
    if (params.opIds.length === 0) return;
    const nowIso = new Date(nowMs()).toISOString();
    if (params.status === 'synced') {
      await options.executor.query(
        `UPDATE sync_operations
         SET drive_sync_status = 'synced',
             drive_verified_at = $3::timestamptz,
             drive_last_error = NULL,
             drive_next_retry_at = NULL,
             drive_sync_started_at = NULL,
             drive_sync_lease_expires_at = NULL,
             drive_sync_lease_owner = NULL
         WHERE workspace_id = $1
           AND operation_id = ANY($2::text[])
           AND (drive_sync_lease_owner = $4 OR drive_sync_lease_owner IS NULL)`,
        [params.workspaceId, params.opIds, nowIso, workerId]
      );
    } else if (params.status === 'failed') {
      await options.executor.query(
        `UPDATE sync_operations
         SET drive_sync_status = 'failed',
             drive_sync_attempts = CASE
               WHEN $5::boolean THEN GREATEST(drive_sync_attempts + 1, $6::integer)
               ELSE drive_sync_attempts + 1
             END,
             drive_last_error = $3,
             drive_next_retry_at = $4::timestamptz,
             drive_sync_started_at = NULL,
             drive_sync_lease_expires_at = NULL,
             drive_sync_lease_owner = NULL
         WHERE workspace_id = $1
           AND operation_id = ANY($2::text[])
           AND (drive_sync_lease_owner = $7 OR drive_sync_lease_owner IS NULL)`,
        [
          params.workspaceId,
          params.opIds,
          (params.errorMessage || 'Drive sync failed.').slice(0, 500),
          params.nextRetryAt ? params.nextRetryAt.toISOString() : null,
          Boolean(params.forcePermanentAttemptCap),
          maxRetryAttempts,
          workerId,
        ]
      );
    } else {
      await options.executor.query(
        `UPDATE sync_operations
         SET drive_sync_status = $3,
             drive_last_error = $4,
             drive_next_retry_at = $5::timestamptz,
             drive_sync_started_at = NULL,
             drive_sync_lease_expires_at = NULL,
             drive_sync_lease_owner = NULL
         WHERE workspace_id = $1 AND operation_id = ANY($2::text[])`,
        [
          params.workspaceId,
          params.opIds,
          params.status,
          params.errorMessage ? params.errorMessage.slice(0, 500) : null,
          params.nextRetryAt ? params.nextRetryAt.toISOString() : null,
        ]
      );
    }
  };

  const getStatusInternal = async (
    workspaceId: string,
    opts?: { scopeToOwnerUid?: string }
  ): Promise<Stage2DriveSyncStatus> => {
    const scopeUid = opts?.scopeToOwnerUid?.trim() || null;
    const [conn, wsStateRes, opsCountsRes, collections, nextRetryRes] = await Promise.all([
      options.repository.getConnection(workspaceId),
      options.executor.query<Record<string, unknown>>(
        `SELECT last_accepted_seq_no, drive_sync_status, drive_last_synced_seq,
                drive_next_retry_at, drive_last_error, last_verified_at
         FROM sync_workspace_state
         WHERE workspace_id = $1`,
        [workspaceId]
      ),
      scopeUid
        ? options.executor.query<{ status: string; cnt: string | number }>(
            `SELECT COALESCE(o.drive_sync_status, 'pending') AS status, COUNT(*) AS cnt
             FROM sync_operations o
             LEFT JOIN sync_records r
               ON r.workspace_id = o.workspace_id
              AND r.module = o.module
              AND r.record_id = o.record_id
             WHERE o.workspace_id = $1
               AND COALESCE(NULLIF(r.owner_uid, ''), o.actor_uid) = $2
             GROUP BY COALESCE(o.drive_sync_status, 'pending')`,
            [workspaceId, scopeUid]
          )
        : options.executor.query<{ status: string; cnt: string | number }>(
            `SELECT COALESCE(drive_sync_status, 'pending') AS status, COUNT(*) AS cnt
             FROM sync_operations
             WHERE workspace_id = $1
             GROUP BY COALESCE(drive_sync_status, 'pending')`,
            [workspaceId]
          ),
      scopeUid
        ? options.repository.listCollectionSyncsForWorkspace(workspaceId, scopeUid)
        : options.repository.listCollectionSyncsForWorkspace(workspaceId),
      scopeUid
        ? options.executor.query<{ min_retry: string | Date | null }>(
            `SELECT MIN(o.drive_next_retry_at) AS min_retry
             FROM sync_operations o
             LEFT JOIN sync_records r
               ON r.workspace_id = o.workspace_id
              AND r.module = o.module
              AND r.record_id = o.record_id
             WHERE o.workspace_id = $1
               AND COALESCE(NULLIF(r.owner_uid, ''), o.actor_uid) = $2
               AND o.drive_sync_status = 'failed'
               AND o.drive_sync_attempts < $3
               AND o.drive_next_retry_at IS NOT NULL`,
            [workspaceId, scopeUid, maxRetryAttempts]
          )
        : options.executor.query<{ min_retry: string | Date | null }>(
            `SELECT MIN(drive_next_retry_at) AS min_retry
             FROM sync_operations
             WHERE workspace_id = $1
               AND drive_sync_status = 'failed'
               AND drive_sync_attempts < $2
               AND drive_next_retry_at IS NOT NULL`,
            [workspaceId, maxRetryAttempts]
          ),
    ]);

    const counts = { pending: 0, syncing: 0, synced: 0, failed: 0 };
    for (const row of opsCountsRes.rows) {
      const k = String(row.status);
      const n = Number(row.cnt || 0);
      if (k === 'synced') counts.synced += n;
      else if (k === 'failed') counts.failed += n;
      else if (k === 'syncing') counts.syncing += n;
      else counts.pending += n;
    }

    const wsRow = wsStateRes.rows[0];
    const lastAcceptedSeqNo = scopeUid
      ? collections.reduce((m, c) => Math.max(m, c.lastSyncedSeq), 0)
      : Number(wsRow?.last_accepted_seq_no ?? 0);
    const lastSyncedSeqNo = scopeUid
      ? collections.reduce((m, c) => Math.max(m, c.lastSyncedSeq), 0)
      : Number(wsRow?.drive_last_synced_seq ?? 0);
    const connStatus: Stage2DriveSyncStatus['driveConnectionStatus'] =
      conn?.connectionStatus ?? 'not_provisioned';
    const reconnectRequired = connStatus === 'needs_reconnect';

    let driveSyncStatus: Stage2DriveSyncStatus['driveSyncStatus'] = 'idle';
    if (reconnectRequired) {
      driveSyncStatus = 'needs_reconnect';
    } else if (counts.syncing > 0) {
      driveSyncStatus = 'syncing';
    } else if (counts.failed > 0) {
      driveSyncStatus = 'failed';
    } else if (counts.pending > 0 || (!scopeUid && lastAcceptedSeqNo > lastSyncedSeqNo)) {
      driveSyncStatus = 'pending';
    } else if (lastSyncedSeqNo > 0 || collections.some((c) => c.syncStatus === 'synced')) {
      driveSyncStatus = 'synced';
    }

    const latestVerified =
      collections
        .map((c) => c.lastVerifiedAt)
        .filter((v): v is string => Boolean(v))
        .sort()
        .pop() ??
      (!scopeUid && wsRow?.last_verified_at
        ? new Date(String(wsRow.last_verified_at)).toISOString()
        : null);

    const minRetryRaw = nextRetryRes.rows[0]?.min_retry;
    const derivedNextRetry = minRetryRaw
      ? minRetryRaw instanceof Date
        ? minRetryRaw.toISOString()
        : new Date(String(minRetryRaw)).toISOString()
      : !scopeUid && wsRow?.drive_next_retry_at
        ? new Date(String(wsRow.drive_next_retry_at)).toISOString()
        : null;

    const scopedLastError = scopeUid
      ? collections.find((c) => c.lastError)?.lastError ?? (reconnectRequired ? conn?.lastError ?? null : null)
      : (wsRow?.drive_last_error as string | null) ?? conn?.lastError ?? null;

    return {
      workspaceId,
      postgresStatus: 'available',
      driveConnectionStatus: connStatus,
      driveSyncStatus,
      driveReconnectRequired: reconnectRequired,
      lastAcceptedSeqNo,
      lastSyncedSeqNo,
      pendingOpsCount: counts.pending + counts.syncing,
      failedOpsCount: counts.failed,
      syncedOpsCount: counts.synced,
      lastVerifiedDriveSaveAt: latestVerified,
      nextRetryAt: derivedNextRetry,
      lastError: scopedLastError,
      parquetCodec: codec,
      collections,
    };
  };

  return {
    getParquetCodec(): ParquetCodecName {
      return codec;
    },

    async getDriveSyncStatus(
      workspaceId: string,
      opts?: { scopeToOwnerUid?: string }
    ): Promise<Stage2DriveSyncStatus> {
      return getStatusInternal(workspaceId, opts);
    },

    async listWorkspacesWithPendingDriveSync(limit = 25): Promise<string[]> {
      const nowIso = new Date(nowMs()).toISOString();
      const res = await options.executor.query<{ workspace_id: string }>(
        `SELECT DISTINCT o.workspace_id
         FROM sync_operations o
         INNER JOIN workspace_drive_connections c ON c.workspace_id = o.workspace_id
         WHERE c.connection_status IN ('ready', 'connected')
           AND (
             COALESCE(o.drive_sync_status, 'pending') = 'pending'
             OR (
               o.drive_sync_status = 'failed'
               AND o.drive_sync_attempts < $3::integer
               AND (o.drive_next_retry_at IS NULL OR o.drive_next_retry_at <= $1::timestamptz)
             )
             OR (
               o.drive_sync_status = 'syncing'
               AND (o.drive_sync_lease_expires_at IS NULL OR o.drive_sync_lease_expires_at <= $1::timestamptz)
             )
           )
         ORDER BY o.workspace_id ASC
         LIMIT $2`,
        [nowIso, Math.max(1, Math.min(100, limit)), maxRetryAttempts]
      );
      return res.rows.map((r) => String(r.workspace_id));
    },

    async syncWorkspaceNow(params: {
      workspaceId: string;
      force?: boolean;
      restrictToOwnerUid?: string;
    }): Promise<Stage2DriveSyncResult> {
      const { workspaceId } = params;
      const lockOutcome = await withWorkspaceLock(workspaceId, async () => {
        const conn = await options.repository.getConnection(workspaceId);
        if (!conn || (conn.connectionStatus !== 'ready' && conn.connectionStatus !== 'connected')) {
          return {
            synced: false,
            workspaceId,
            syncedOpsCount: 0,
            collectionsUpdated: [],
            filesUploaded: [],
            failedCollections: [],
            lastSyncedSeqNo: 0,
            verifiedAt: null,
            reconnectRequired: conn?.connectionStatus === 'needs_reconnect',
            errorCode: conn?.connectionStatus === 'needs_reconnect'
              ? 'DRIVE_RECONNECT_REQUIRED'
              : 'DRIVE_CONNECTION_NOT_READY',
            errorMessage:
              conn?.connectionStatus === 'needs_reconnect'
                ? 'Google Drive authorization expired or was revoked. Reconnect Google Drive to resume sync.'
                : 'Google Drive is not connected or provisioned yet. Changes remain safely saved in PostgreSQL.',
          };
        }

        if (options.identityRegistry) {
          try {
            await options.identityRegistry.assertPostgresMatchesFirestore({
              workspaceId,
              pgRootFolderId: conn.rootFolderId,
              pgWorkspaceFolderId: conn.workspaceRootFolderId,
              pgMembersFolderId: conn.membersFolderId,
            });
          } catch (idErr) {
            const msg = idErr instanceof Error ? idErr.message : String(idErr);
            const code = idErr instanceof DriveIdentityError ? idErr.code : 'DRIVE_IDENTITY_MISMATCH';
            return {
              synced: false,
              workspaceId,
              syncedOpsCount: 0,
              collectionsUpdated: [],
              filesUploaded: [],
              failedCollections: [],
              lastSyncedSeqNo: 0,
              verifiedAt: null,
              errorCode: code,
              errorMessage: msg,
            };
          }
        }

        let accessToken: string;
        try {
          const tok = await options.getAccessToken(workspaceId);
          accessToken = tok.accessToken;
        } catch (tokErr) {
          const msg = tokErr instanceof Error ? tokErr.message : String(tokErr);
          const isAuth = /401|expired|revoked|invalid_grant|reconnect/i.test(msg);
          if (isAuth) {
            await options.repository
              .markConnectionStatus(workspaceId, 'needs_reconnect', { lastError: msg.slice(0, 500) })
              .catch(() => undefined);
            await options.executor
              .query(
                `UPDATE sync_workspace_state
                 SET drive_sync_status = 'needs_reconnect',
                     archival_status = 'auth_expired',
                     drive_last_error = $2,
                     updated_at = NOW()
                 WHERE workspace_id = $1`,
                [workspaceId, msg.slice(0, 500)]
              )
              .catch(() => undefined);
          }
          return {
            synced: false,
            workspaceId,
            syncedOpsCount: 0,
            collectionsUpdated: [],
            filesUploaded: [],
            failedCollections: [],
            lastSyncedSeqNo: 0,
            verifiedAt: null,
            reconnectRequired: isAuth,
            errorCode: isAuth ? 'DRIVE_RECONNECT_REQUIRED' : 'DRIVE_TOKEN_UNAVAILABLE',
            errorMessage: msg,
          };
        }

        const nowIso = new Date(nowMs()).toISOString();
        const opFilter = params.force
          ? `COALESCE(drive_sync_status, 'pending') IN ('pending', 'failed', 'syncing')
             AND (
               COALESCE(drive_sync_status, 'pending') <> 'syncing'
               OR drive_sync_lease_expires_at IS NULL
               OR drive_sync_lease_expires_at <= $2::timestamptz
               OR drive_sync_lease_owner = $3
             )`
          : `(
               COALESCE(drive_sync_status, 'pending') = 'pending'
               OR (
                 drive_sync_status = 'failed'
                 AND drive_sync_attempts < $3::integer
                 AND (drive_next_retry_at IS NULL OR drive_next_retry_at <= $2::timestamptz)
               )
               OR (
                 drive_sync_status = 'syncing'
                 AND (drive_sync_lease_expires_at IS NULL OR drive_sync_lease_expires_at <= $2::timestamptz)
               )
             )`;
        const opArgs: unknown[] = params.force
          ? [workspaceId, nowIso, workerId]
          : [workspaceId, nowIso, maxRetryAttempts];
        const pendingRes = await options.executor.query<Record<string, unknown>>(
          `SELECT * FROM sync_operations
           WHERE workspace_id = $1 AND ${opFilter}
           ORDER BY seq_no ASC
           LIMIT 500`,
          opArgs
        );

        const memberFolders = await options.repository.listMemberFolders(workspaceId, {
          includeRevoked: false,
        });
        const memberByUid = new Map(memberFolders.map((m) => [m.userId, m]));
        const fallbackAdminMember =
          (conn.connectedByUserId ? memberByUid.get(conn.connectedByUserId) : undefined) ??
          memberFolders.find((m) => m.memberRole === 'company_admin' && m.crmFolderId) ??
          null;

        // Collect baseline groups if a manual force sync runs with zero pending sync_operations
        // (e.g., pre-Stage-2 records that exist in PostgreSQL sync_records without a verified Drive snapshot).
        const baselineGroups = new Map<
          string,
          { ownerUid: string; module: string; baselineWatermarkSeq: number }
        >();
        if (pendingRes.rows.length === 0 && params.force) {
          const recAggRes = await options.executor.query<{
            owner_uid: string | null;
            module: string;
            max_seq: string | number | null;
          }>(
            `SELECT owner_uid, module, MAX(last_seq_no) AS max_seq
             FROM sync_records
             WHERE workspace_id = $1
             GROUP BY owner_uid, module`,
            [workspaceId]
          );
          for (const row of recAggRes.rows) {
            const mod = String(row.module || 'other');
            const rawOwner = row.owner_uid ? String(row.owner_uid).trim() : '';
            const resolvedOwnerUid =
              rawOwner || (WORKSPACE_SINGLETON_MODULES.has(mod) ? fallbackAdminMember?.userId || '' : '');
            if (!resolvedOwnerUid) continue;
            if (params.restrictToOwnerUid && resolvedOwnerUid !== params.restrictToOwnerUid) continue;
            const targetMember = memberByUid.get(resolvedOwnerUid);
            if (!targetMember?.crmFolderId) continue;
            const maxSeq = Number(row.max_seq || 0);
            const existingCol = await options.repository.getCollectionSync(
              workspaceId,
              targetMember.userId,
              mod
            );
            const needsBaseline =
              !existingCol ||
              existingCol.syncStatus !== 'synced' ||
              !existingCol.manifestFileId ||
              !existingCol.latestSnapshotFileId ||
              maxSeq > existingCol.lastSyncedSeq;
            if (needsBaseline) {
              baselineGroups.set(`${targetMember.userId}::${mod}`, {
                ownerUid: targetMember.userId,
                module: mod,
                baselineWatermarkSeq: maxSeq,
              });
            }
          }
        }

        // If no pending ops AND no unverified baseline collections, return current honest status
        if (pendingRes.rows.length === 0 && baselineGroups.size === 0) {
          const st = await getStatusInternal(workspaceId);
          return {
            synced: st.failedOpsCount === 0 && st.pendingOpsCount === 0,
            workspaceId,
            syncedOpsCount: 0,
            collectionsUpdated: [],
            filesUploaded: [],
            failedCollections: [],
            lastSyncedSeqNo: st.lastSyncedSeqNo,
            verifiedAt: st.lastVerifiedDriveSaveAt,
          };
        }

        // Load canonical server-side ownership from sync_records (NEVER trust payload ownerId/ownerUid)
        const canonicalOwnerRes = await options.executor.query<{
          module: string;
          record_id: string;
          owner_uid: string | null;
        }>(
          `SELECT module, record_id, owner_uid FROM sync_records
           WHERE workspace_id = $1`,
          [workspaceId]
        );
        const canonicalOwnerMap = new Map<string, string>();
        for (const rec of canonicalOwnerRes.rows) {
          const uid = rec.owner_uid ? String(rec.owner_uid).trim() : '';
          if (uid) {
            canonicalOwnerMap.set(`${String(rec.module)}::${String(rec.record_id)}`, uid);
          }
        }

        // Group pending operations by (canonical ownerUid, module)
        interface PendingOpRow {
          operationId: string;
          seqNo: number;
          actorUid: string;
          module: string;
          recordId: string;
          opType: string;
          baseRevision: number;
          resultingRevision: number;
          payload: Record<string, unknown>;
          changedFields: string[];
          clientCreatedAt: string;
          serverReceivedAt: string;
          schemaVersion: number;
        }
        const groups = new Map<
          string,
          { ownerUid: string; module: string; ops: PendingOpRow[]; baselineWatermarkSeq?: number }
        >();
        for (const [k, bg] of baselineGroups.entries()) {
          groups.set(k, {
            ownerUid: bg.ownerUid,
            module: bg.module,
            ops: [],
            baselineWatermarkSeq: bg.baselineWatermarkSeq,
          });
        }
        const unprovisionedByOwner = new Map<string, { ownerUid: string; module: string; opIds: string[] }>();

        for (const r of pendingRes.rows) {
          let payloadObj: Record<string, unknown> = {};
          if (r.payload_json && typeof r.payload_json === 'object') {
            payloadObj = r.payload_json as Record<string, unknown>;
          } else if (typeof r.payload_json === 'string') {
            try {
              payloadObj = JSON.parse(r.payload_json) as Record<string, unknown>;
            } catch {
              payloadObj = {};
            }
          }
          const actorUid = String(r.actor_uid || '').trim();
          const mod = String(r.module || 'other');
          const recId = String(r.record_id);
          const canonicalOwner = canonicalOwnerMap.get(`${mod}::${recId}`) || '';

          // Strict trusted ownership: canonical sync_records.owner_uid -> authenticated actor_uid.
          // Workspace singleton configs with no owner go to Admin; Staff/unprovisioned records NEVER fall back to Admin.
          const resolvedOwnerUid =
            canonicalOwner ||
            actorUid ||
            (WORKSPACE_SINGLETON_MODULES.has(mod) ? fallbackAdminMember?.userId || '' : '');

          if (!resolvedOwnerUid) {
            continue;
          }
          if (params.restrictToOwnerUid && resolvedOwnerUid !== params.restrictToOwnerUid) {
            continue;
          }

          const targetMember = memberByUid.get(resolvedOwnerUid);
          if (!targetMember?.crmFolderId) {
            // NEVER silently route an unprovisioned member's records into Admin's private folder!
            const uKey = `${resolvedOwnerUid}::${mod}`;
            let uEntry = unprovisionedByOwner.get(uKey);
            if (!uEntry) {
              uEntry = { ownerUid: resolvedOwnerUid, module: mod, opIds: [] };
              unprovisionedByOwner.set(uKey, uEntry);
            }
            uEntry.opIds.push(String(r.operation_id));
            continue;
          }

          const key = `${targetMember.userId}::${mod}`;
          let g = groups.get(key);
          if (!g) {
            g = { ownerUid: targetMember.userId, module: mod, ops: [] };
            groups.set(key, g);
          }
          let changedFields: string[] = [];
          if (Array.isArray(r.changed_fields_json)) {
            changedFields = r.changed_fields_json.map(String);
          } else if (typeof r.changed_fields_json === 'string') {
            try {
              const parsed = JSON.parse(r.changed_fields_json);
              if (Array.isArray(parsed)) changedFields = parsed.map(String);
            } catch {
              changedFields = [];
            }
          }
          g.ops.push({
            operationId: String(r.operation_id),
            seqNo: Number(r.seq_no),
            actorUid,
            module: mod,
            recordId: recId,
            opType: String(r.op_type),
            baseRevision: Number(r.base_revision || 0),
            resultingRevision: Number(r.resulting_revision || 1),
            payload: payloadObj,
            changedFields,
            clientCreatedAt:
              r.client_created_at instanceof Date
                ? r.client_created_at.toISOString()
                : String(r.client_created_at || nowIso),
            serverReceivedAt:
              r.server_received_at instanceof Date
                ? r.server_received_at.toISOString()
                : String(r.server_received_at || nowIso),
            schemaVersion: Number(r.schema_version || 2),
          });
        }

        const failedCollections: Stage2DriveSyncResult['failedCollections'] = [];
        for (const u of unprovisionedByOwner.values()) {
          const msg = `Member folder for ${u.ownerUid} is not provisioned yet. Changes remain safely saved in PostgreSQL and will NOT be routed into another member's folder.`;
          await markOperationsStatus({
            workspaceId,
            opIds: u.opIds,
            status: 'pending',
            errorMessage: msg,
            nextRetryAt: new Date(nowMs() + 5 * 60_000),
          }).catch(() => undefined);
          failedCollections.push({
            ownerUid: u.ownerUid,
            collection: u.module,
            error: msg,
          });
        }

        if (groups.size === 0) {
          const st = await getStatusInternal(workspaceId);
          if (unprovisionedByOwner.size === 0) {
            return {
              synced: true,
              workspaceId,
              syncedOpsCount: 0,
              collectionsUpdated: [],
              filesUploaded: [],
              failedCollections: [],
              lastSyncedSeqNo: st.lastSyncedSeqNo,
              verifiedAt: st.lastVerifiedDriveSaveAt,
            };
          }
          return {
            synced: false,
            workspaceId,
            syncedOpsCount: 0,
            collectionsUpdated: [],
            filesUploaded: [],
            failedCollections,
            lastSyncedSeqNo: st.lastSyncedSeqNo,
            verifiedAt: st.lastVerifiedDriveSaveAt,
            errorCode: 'MEMBER_FOLDER_NOT_PROVISIONED',
            errorMessage:
              failedCollections[0]?.error ||
              'No authorized member CRM folder is ready for the pending operations.',
          };
        }

        await options.executor.query(
          `UPDATE sync_workspace_state
           SET drive_sync_status = 'syncing',
               updated_at = NOW()
           WHERE workspace_id = $1`,
          [workspaceId]
        );

        let syncedOpsCount = 0;
        const collectionsUpdated: string[] = [];
        const filesUploaded: Stage2DriveSyncResult['filesUploaded'] = [];
        let reconnectRequired = false;

        for (const group of groups.values()) {
          const member = memberByUid.get(group.ownerUid)!;
          const spec = getCollectionSchemaSpec(group.module);
          const isBaselineGroup = group.ops.length === 0 && group.baselineWatermarkSeq !== undefined;
          let claimedOps: PendingOpRow[] = [];
          let opIds: string[] = [];
          let groupWatermarkSeq = group.baselineWatermarkSeq ?? 0;

          if (!isBaselineGroup) {
            const candidateOpIds = group.ops.map((o) => o.operationId);

            // Atomically claim lease so two concurrent workers cannot process the same operation
            const claimedOpIds = await claimOperationsForSync({
              workspaceId,
              opIds: candidateOpIds,
              force: params.force,
            });
            if (claimedOpIds.length === 0) {
              continue;
            }
            const claimedSet = new Set(claimedOpIds);
            claimedOps = group.ops.filter((o) => claimedSet.has(o.operationId));
            opIds = claimedOps.map((o) => o.operationId);
            groupWatermarkSeq = claimedOps.reduce((m, o) => Math.max(m, o.seqNo), 0);
          }

          const existingCol = await options.repository.getCollectionSync(
            workspaceId,
            group.ownerUid,
            group.module
          );

          // Only skip ops when every single op is VERIFIED present in Drive's journal (never blind seq skip)
          if (
            !isBaselineGroup &&
            existingCol &&
            groupWatermarkSeq <= existingCol.lastSyncedSeq &&
            existingCol.journalFileId
          ) {
            try {
              const priorJournalBuf = await driveDownloadBytes(accessToken, existingCol.journalFileId);
              if (priorJournalBuf) {
                const priorEntries = parseJsonlEntries(priorJournalBuf.toString('utf8'), `${spec.folderName}/journal/changes.jsonl`);
                const journalOpIds = new Set(
                  priorEntries
                    .map((e) => (typeof e.operationId === 'string' ? e.operationId : ''))
                    .filter(Boolean)
                );
                if (opIds.every((id) => journalOpIds.has(id))) {
                  await markOperationsStatus({ workspaceId, opIds, status: 'synced' });
                  syncedOpsCount += opIds.length;
                  continue;
                }
              }
            } catch {
              // Fall through to full verified sync if journal check cannot prove presence
            }
          }

          try {
            // 1. Resolve lazy canonical collection folder hierarchy inside member's CRM/
            let collectionParentId = member.crmFolderId!;
            if (spec.isOtherCollection) {
              const otherParent = await ensureCanonicalSubfolder({
                accessToken,
                storedFolderId: member.otherCollectionsFolderId,
                name: 'OtherCollections',
                parentId: member.crmFolderId!,
                appProps: {
                  veyloWorkspaceId: workspaceId,
                  veyloUserId: group.ownerUid,
                  veyloNodeKey: `member:${group.ownerUid}:crm:OtherCollections`,
                },
                nodeLabel: `${group.ownerUid}/CRM/OtherCollections`,
              });
              if (otherParent !== member.otherCollectionsFolderId) {
                await options.repository.setMemberOtherCollectionsFolderId(
                  workspaceId,
                  group.ownerUid,
                  otherParent
                );
                member.otherCollectionsFolderId = otherParent;
              }
              collectionParentId = otherParent;
            }

            const colFolderId = await ensureCanonicalSubfolder({
              accessToken,
              storedFolderId: existingCol?.collectionFolderId,
              name: spec.folderName,
              parentId: collectionParentId,
              appProps: {
                veyloWorkspaceId: workspaceId,
                veyloUserId: group.ownerUid,
                veyloNodeKey: `member:${group.ownerUid}:crm:${group.module}`,
              },
              nodeLabel: `${group.ownerUid}/CRM/${spec.folderName}`,
            });

            const snapshotsFolderId = await ensureCanonicalSubfolder({
              accessToken,
              storedFolderId: existingCol?.snapshotsFolderId,
              name: 'snapshots',
              parentId: colFolderId,
              appProps: {
                veyloWorkspaceId: workspaceId,
                veyloUserId: group.ownerUid,
                veyloNodeKey: `member:${group.ownerUid}:crm:${group.module}:snapshots`,
              },
              nodeLabel: `${group.ownerUid}/CRM/${spec.folderName}/snapshots`,
            });

            const journalFolderId = await ensureCanonicalSubfolder({
              accessToken,
              storedFolderId: existingCol?.journalFolderId,
              name: 'journal',
              parentId: colFolderId,
              appProps: {
                veyloWorkspaceId: workspaceId,
                veyloUserId: group.ownerUid,
                veyloNodeKey: `member:${group.ownerUid}:crm:${group.module}:journal`,
              },
              nodeLabel: `${group.ownerUid}/CRM/${spec.folderName}/journal`,
            });

            // 2. Read current PostgreSQL records strictly owned by this member (no cross-member sweep)
            const isAdminSingletonOwner =
              WORKSPACE_SINGLETON_MODULES.has(group.module) &&
              Boolean(fallbackAdminMember && group.ownerUid === fallbackAdminMember.userId);
            const recRes = await options.executor.query<Record<string, unknown>>(
              isAdminSingletonOwner
                ? `SELECT * FROM sync_records
                   WHERE workspace_id = $1 AND module = $2
                     AND (owner_uid = $3 OR owner_uid IS NULL OR owner_uid = '')
                   ORDER BY last_seq_no ASC`
                : `SELECT * FROM sync_records
                   WHERE workspace_id = $1 AND module = $2
                     AND owner_uid = $3
                   ORDER BY last_seq_no ASC`,
              [workspaceId, group.module, group.ownerUid]
            );
            const activeOwnedRows = recRes.rows;

            const parquetRows: ParquetRow[] = activeOwnedRows.map((r) => {
              let dataObj: Record<string, unknown> = {};
              if (r.data_json && typeof r.data_json === 'object') {
                dataObj = r.data_json as Record<string, unknown>;
              } else if (typeof r.data_json === 'string') {
                try {
                  dataObj = JSON.parse(r.data_json) as Record<string, unknown>;
                } catch {
                  dataObj = {};
                }
              }
              return recordToParquetRow({
                workspaceId,
                module: group.module,
                recordId: String(r.record_id),
                ownerUid: r.owner_uid ? String(r.owner_uid) : null,
                currentRevision: Number(r.current_revision || 1),
                lastSeqNo: Number(r.last_seq_no || 0),
                isDeleted: Boolean(r.is_deleted),
                deletedAt: r.deleted_at instanceof Date
                  ? r.deleted_at.toISOString()
                  : r.deleted_at ? String(r.deleted_at) : null,
                updatedAt: r.updated_at instanceof Date
                  ? r.updated_at.toISOString()
                  : String(r.updated_at || nowIso),
                data: dataObj,
              });
            });

            // 3. Build & upload schema.json
            const schemaObj = {
              schemaVersion: spec.schemaVersion,
              collection: group.module,
              format: 'parquet',
              compressionCodec: codec,
              columns: spec.columns,
              updatedAt: nowIso,
            };
            const schemaBytes = Buffer.from(JSON.stringify(schemaObj, null, 2), 'utf8');
            const schemaSha = sha256Hex(schemaBytes);
            const schemaFileId = await driveUploadFile({
              accessToken,
              existingFileId: existingCol?.schemaFileId,
              parentId: colFolderId,
              filename: 'schema.json',
              contentType: 'application/json',
              bytes: schemaBytes,
              appProps: {
                veyloWorkspaceId: workspaceId,
                veyloOwnerUid: group.ownerUid,
                veyloArtifact: `schema:${group.module}`,
              },
            });
            // Strict read-back SHA-256 verification for schema.json
            const readBackSchema = await driveDownloadBytes(accessToken, schemaFileId);
            if (!readBackSchema) {
              throw new Error(`Read-back verification failed: missing schema.json for ${group.module}.`);
            }
            if (sha256Hex(readBackSchema) !== schemaSha) {
              throw new Error(`Read-back SHA-256 mismatch for schema.json (${group.module}).`);
            }
            await options.repository.registerDriveFile({
              workspaceId,
              ownerUid: group.ownerUid,
              memberFolderId: member.memberRootFolderId,
              parentFolderId: colFolderId,
              subfolderKind: 'crm',
              driveFileId: schemaFileId,
              originalFilename: 'schema.json',
              contentType: 'application/json',
              sizeBytes: schemaBytes.byteLength,
              sha256Checksum: schemaSha,
              revision: spec.schemaVersion,
              sourceCategory: `crm_schema_${group.module}`,
              isShared: false,
            });
            filesUploaded.push({
              collection: group.module,
              path: `${spec.folderName}/schema.json`,
              driveFileId: schemaFileId,
              sha256: schemaSha,
            });

            // 4. Build, upload & READ-BACK VERIFY new versioned Parquet snapshot (never clobbers prior snapshot!)
            const nextVersion = (existingCol?.latestSnapshotVersion ?? 0) + 1;
            const partName = `${group.module}_part_${String(nextVersion).padStart(4, '0')}.parquet`;
            const pq = writeParquetTable({
              schema: spec.columns,
              rows: parquetRows,
              codec,
              keyValueMetadata: {
                veylo_workspace_id: workspaceId,
                veylo_owner_uid: group.ownerUid,
                veylo_collection: group.module,
                veylo_schema_version: String(spec.schemaVersion),
                veylo_snapshot_version: String(nextVersion),
                veylo_watermark_seq: String(groupWatermarkSeq),
              },
            });
            const snapshotFileId = await driveUploadFile({
              accessToken,
              existingFileId: null, // ALWAYS create new immutable versioned file before updating manifest!
              parentId: snapshotsFolderId,
              filename: partName,
              contentType: 'application/vnd.apache.parquet',
              bytes: pq.bytes,
              appProps: {
                veyloWorkspaceId: workspaceId,
                veyloOwnerUid: group.ownerUid,
                veyloArtifact: `snapshot:${group.module}:v${nextVersion}`,
              },
            });

            // Strict read-back integrity verification (SHA-256 + full Parquet decode + row count)
            const readBackParquet = await driveDownloadBytes(accessToken, snapshotFileId);
            if (!readBackParquet) {
              throw new Error(`Read-back verification failed: missing Parquet snapshot ${partName}.`);
            }
            const readBackSha = sha256Hex(readBackParquet);
            if (readBackSha !== pq.sha256) {
              throw new Error(`Read-back SHA-256 mismatch for Parquet snapshot ${partName}.`);
            }
            const decodedVerify = readParquetTable(readBackParquet);
            if (decodedVerify.rows.length !== parquetRows.length) {
              throw new Error(
                `Read-back Parquet row count mismatch for ${partName} (expected ${parquetRows.length}, got ${decodedVerify.rows.length}).`
              );
            }

            await options.repository.registerDriveFile({
              workspaceId,
              ownerUid: group.ownerUid,
              memberFolderId: member.memberRootFolderId,
              parentFolderId: snapshotsFolderId,
              subfolderKind: 'crm',
              driveFileId: snapshotFileId,
              originalFilename: partName,
              contentType: 'application/vnd.apache.parquet',
              sizeBytes: pq.sizeBytes,
              sha256Checksum: pq.sha256,
              revision: nextVersion,
              sourceCategory: `crm_parquet_${group.module}`,
              isShared: false,
            });
            filesUploaded.push({
              collection: group.module,
              path: `${spec.folderName}/snapshots/${partName}`,
              driveFileId: snapshotFileId,
              sha256: pq.sha256,
            });

            // 5. Merge & upload idempotent JSONL change journal (deduplicated by operationId)
            let existingEntries: Array<Record<string, unknown>> = [];
            if (existingCol?.journalFileId) {
              const priorJournalBuf = await driveDownloadBytes(accessToken, existingCol.journalFileId);
              if (priorJournalBuf) {
                existingEntries = parseJsonlEntries(
                  priorJournalBuf.toString('utf8'),
                  `${spec.folderName}/journal/changes.jsonl`
                );
              }
            }
            const byOpId = new Map<string, Record<string, unknown>>();
            for (const e of existingEntries) {
              const id = typeof e.operationId === 'string' ? e.operationId : '';
              if (id) byOpId.set(id, e);
            }
            for (const op of claimedOps) {
              byOpId.set(op.operationId, {
                operationId: op.operationId,
                seqNo: op.seqNo,
                opType: op.opType,
                recordId: op.recordId,
                baseRevision: op.baseRevision,
                resultingRevision: op.resultingRevision,
                actorUid: op.actorUid,
                changedFields: op.changedFields,
                timestamp: op.serverReceivedAt,
                schemaVersion: op.schemaVersion,
                payload: op.payload,
              });
            }
            const mergedEntries = Array.from(byOpId.values()).sort(
              (a, b) => Number(a.seqNo || 0) - Number(b.seqNo || 0)
            );
            const journalText = mergedEntries.map((e) => JSON.stringify(e)).join('\n');
            const journalBytes = Buffer.from(journalText ? `${journalText}\n` : '', 'utf8');
            const journalSha = sha256Hex(journalBytes);
            const journalFileId = await driveUploadFile({
              accessToken,
              existingFileId: existingCol?.journalFileId,
              parentId: journalFolderId,
              filename: 'changes.jsonl',
              contentType: 'application/x-ndjson',
              bytes: journalBytes,
              appProps: {
                veyloWorkspaceId: workspaceId,
                veyloOwnerUid: group.ownerUid,
                veyloArtifact: `journal:${group.module}`,
              },
            });
            // Strict read-back SHA-256 verification for changes.jsonl
            const readBackJournal = await driveDownloadBytes(accessToken, journalFileId);
            if (!readBackJournal) {
              throw new Error(`Read-back verification failed: missing changes.jsonl for ${group.module}.`);
            }
            if (sha256Hex(readBackJournal) !== journalSha) {
              throw new Error(`Read-back SHA-256 mismatch for changes.jsonl (${group.module}).`);
            }
            await options.repository.registerDriveFile({
              workspaceId,
              ownerUid: group.ownerUid,
              memberFolderId: member.memberRootFolderId,
              parentFolderId: journalFolderId,
              subfolderKind: 'crm',
              driveFileId: journalFileId,
              originalFilename: 'changes.jsonl',
              contentType: 'application/x-ndjson',
              sizeBytes: journalBytes.byteLength,
              sha256Checksum: journalSha,
              revision: nextVersion,
              sourceCategory: `crm_journal_${group.module}`,
              isShared: false,
            });
            filesUploaded.push({
              collection: group.module,
              path: `${spec.folderName}/journal/changes.jsonl`,
              driveFileId: journalFileId,
              sha256: journalSha,
            });

            // 6. Build, upload & READ-BACK VERIFY collection manifest.json ONLY AFTER snapshot + journal succeed
            const previousSnapshots: PreviousSnapshotRef[] = [
              ...(existingCol?.latestSnapshotFileId &&
              existingCol.latestSnapshotFilename &&
              existingCol.latestSnapshotSha256
                ? [
                    {
                      version: existingCol.latestSnapshotVersion,
                      filename: existingCol.latestSnapshotFilename,
                      driveFileId: existingCol.latestSnapshotFileId,
                      sha256Checksum: existingCol.latestSnapshotSha256,
                      watermarkSeq: existingCol.lastSyncedSeq,
                      recordCount: existingCol.latestRecordCount,
                      verifiedAt: existingCol.lastVerifiedAt || nowIso,
                    },
                  ]
                : []),
              ...(existingCol?.previousSnapshots || []),
            ].slice(0, STAGE2_MAX_PREVIOUS_SNAPSHOTS);

            const verifiedAt = new Date(nowMs()).toISOString();
            const manifestBody = {
              manifestVersion: 2 as const,
              app: 'Veylo CRM' as const,
              workspaceId,
              ownerUid: group.ownerUid,
              collection: group.module,
              schemaVersion: spec.schemaVersion,
              format: 'parquet' as const,
              compressionCodec: codec,
              schemaFile: {
                driveFileId: schemaFileId,
                filename: 'schema.json' as const,
                sha256Checksum: schemaSha,
              },
              latestSnapshot: {
                version: nextVersion,
                filename: partName,
                driveFileId: snapshotFileId,
                sha256Checksum: pq.sha256,
                sizeBytes: pq.sizeBytes,
                recordCount: parquetRows.length,
                watermarkSeq: groupWatermarkSeq,
                codec,
                verifiedAt,
              },
              previousSnapshots,
              journal: {
                filename: 'changes.jsonl' as const,
                driveFileId: journalFileId,
                sha256Checksum: journalSha,
                entryCount: mergedEntries.length,
                lastSeqNo: groupWatermarkSeq,
              },
              updatedAt: verifiedAt,
            };
            const manifestChecksum = sha256Hex(JSON.stringify(manifestBody));
            const fullManifest: Stage2CollectionManifest = {
              ...manifestBody,
              manifestChecksum,
            };
            const manifestBytes = Buffer.from(JSON.stringify(fullManifest, null, 2), 'utf8');
            const manifestFileId = await driveUploadFile({
              accessToken,
              existingFileId: existingCol?.manifestFileId,
              parentId: colFolderId,
              filename: 'manifest.json',
              contentType: 'application/json',
              bytes: manifestBytes,
              appProps: {
                veyloWorkspaceId: workspaceId,
                veyloOwnerUid: group.ownerUid,
                veyloArtifact: `manifest:${group.module}`,
              },
            });

            const readBackManifestBuf = await driveDownloadBytes(accessToken, manifestFileId);
            if (!readBackManifestBuf) {
              throw new Error(`Read-back verification failed: missing manifest.json for ${group.module}.`);
            }
            const parsedManifest = JSON.parse(readBackManifestBuf.toString('utf8')) as Stage2CollectionManifest;
            if (parsedManifest.manifestChecksum !== manifestChecksum) {
              throw new Error(`Read-back manifest checksum mismatch for ${group.module}.`);
            }

            await options.repository.registerDriveFile({
              workspaceId,
              ownerUid: group.ownerUid,
              memberFolderId: member.memberRootFolderId,
              parentFolderId: colFolderId,
              subfolderKind: 'crm',
              driveFileId: manifestFileId,
              originalFilename: 'manifest.json',
              contentType: 'application/json',
              sizeBytes: manifestBytes.byteLength,
              sha256Checksum: sha256Hex(manifestBytes),
              revision: nextVersion,
              sourceCategory: `crm_manifest_${group.module}`,
              isShared: false,
            });
            filesUploaded.push({
              collection: group.module,
              path: `${spec.folderName}/manifest.json`,
              driveFileId: manifestFileId,
              sha256: sha256Hex(manifestBytes),
            });

            if (options.identityRegistry) {
              // Register all four SHA-256-verified artifacts strictly by actual Google Drive fileId
              // BEFORE marking sync_operations as synced in PostgreSQL.
              await Promise.all([
                options.identityRegistry.registerCanonicalDriveFile({
                  driveFileId: schemaFileId,
                  workspaceId,
                  ownerUid: group.ownerUid,
                  parentFolderId: colFolderId,
                  subfolderKind: 'crm',
                  sourceCategory: `crm_schema_${group.module}`,
                  collection: group.module,
                  contentType: 'application/json',
                  sizeBytes: schemaBytes.byteLength,
                  sha256Checksum: schemaSha,
                  version: spec.schemaVersion,
                  revision: spec.schemaVersion,
                  originalFilename: 'schema.json',
                  isShared: false,
                  syncStatus: 'synced',
                  status: 'active',
                  appProperties: {
                    veyloWorkspaceId: workspaceId,
                    veyloOwnerUid: group.ownerUid,
                    veyloArtifact: `schema:${group.module}`,
                  },
                }),
                options.identityRegistry.registerCanonicalDriveFile({
                  driveFileId: snapshotFileId,
                  workspaceId,
                  ownerUid: group.ownerUid,
                  parentFolderId: snapshotsFolderId,
                  subfolderKind: 'crm',
                  sourceCategory: `crm_parquet_${group.module}`,
                  collection: group.module,
                  contentType: 'application/vnd.apache.parquet',
                  sizeBytes: pq.sizeBytes,
                  sha256Checksum: pq.sha256,
                  version: nextVersion,
                  revision: nextVersion,
                  originalFilename: partName,
                  isShared: false,
                  syncStatus: 'synced',
                  status: 'active',
                  appProperties: {
                    veyloWorkspaceId: workspaceId,
                    veyloOwnerUid: group.ownerUid,
                    veyloArtifact: `snapshot:${group.module}:v${nextVersion}`,
                  },
                }),
                options.identityRegistry.registerCanonicalDriveFile({
                  driveFileId: journalFileId,
                  workspaceId,
                  ownerUid: group.ownerUid,
                  parentFolderId: journalFolderId,
                  subfolderKind: 'crm',
                  sourceCategory: `crm_journal_${group.module}`,
                  collection: group.module,
                  contentType: 'application/x-ndjson',
                  sizeBytes: journalBytes.byteLength,
                  sha256Checksum: journalSha,
                  version: nextVersion,
                  revision: nextVersion,
                  originalFilename: 'changes.jsonl',
                  isShared: false,
                  syncStatus: 'synced',
                  status: 'active',
                  appProperties: {
                    veyloWorkspaceId: workspaceId,
                    veyloOwnerUid: group.ownerUid,
                    veyloArtifact: `journal:${group.module}`,
                  },
                }),
                options.identityRegistry.registerCanonicalDriveFile({
                  driveFileId: manifestFileId,
                  workspaceId,
                  ownerUid: group.ownerUid,
                  parentFolderId: colFolderId,
                  subfolderKind: 'crm',
                  sourceCategory: `crm_manifest_${group.module}`,
                  collection: group.module,
                  contentType: 'application/json',
                  sizeBytes: manifestBytes.byteLength,
                  sha256Checksum: sha256Hex(manifestBytes),
                  version: nextVersion,
                  revision: nextVersion,
                  originalFilename: 'manifest.json',
                  isShared: false,
                  syncStatus: 'synced',
                  status: 'active',
                  appProperties: {
                    veyloWorkspaceId: workspaceId,
                    veyloOwnerUid: group.ownerUid,
                    veyloArtifact: `manifest:${group.module}`,
                  },
                }),
              ]);
            }

            // 7. Commit canonical metadata + mark exact operations as synced (PostgreSQL records preserved!)
            await options.repository.upsertCollectionSync({
              workspaceId,
              ownerUid: group.ownerUid,
              collectionName: group.module,
              collectionFolderId: colFolderId,
              snapshotsFolderId,
              journalFolderId,
              manifestFileId,
              schemaFileId,
              latestSnapshotFileId: snapshotFileId,
              latestSnapshotFilename: partName,
              latestSnapshotVersion: nextVersion,
              latestSnapshotSha256: pq.sha256,
              latestSnapshotCodec: codec,
              latestRecordCount: parquetRows.length,
              previousSnapshots,
              journalFileId,
              lastSyncedSeq: groupWatermarkSeq,
              schemaVersion: spec.schemaVersion,
              syncStatus: 'synced',
              attemptCount: 0,
              nextRetryAt: null,
              lastError: null,
              lastVerifiedAt: verifiedAt,
            });

            await markOperationsStatus({
              workspaceId,
              opIds,
              status: 'synced',
            });

            syncedOpsCount += opIds.length;
            collectionsUpdated.push(`${group.ownerUid}:${group.module}`);
          } catch (err) {
            const classified = classifyStage2DriveError(err);
            const safeMsg = classified.message;
            const nextAttempts = classified.isPermanent
              ? Math.max((existingCol?.attemptCount ?? 0) + 1, maxRetryAttempts)
              : (existingCol?.attemptCount ?? 0) + 1;
            const exhausted = classified.isPermanent || nextAttempts >= maxRetryAttempts;
            const retryAt =
              classified.isAuth || exhausted
                ? null
                : new Date(nowMs() + computeRetryDelayMs(nextAttempts));

            await markOperationsStatus({
              workspaceId,
              opIds,
              status: 'failed',
              errorMessage: safeMsg,
              nextRetryAt: retryAt,
              forcePermanentAttemptCap: classified.isPermanent,
            }).catch(() => undefined);

            await options.repository
              .upsertCollectionSync({
                workspaceId,
                ownerUid: group.ownerUid,
                collectionName: group.module,
                syncStatus: 'failed',
                attemptCount: nextAttempts,
                nextRetryAt: retryAt,
                lastError: safeMsg.slice(0, 500),
              })
              .catch(() => undefined);

            failedCollections.push({
              ownerUid: group.ownerUid,
              collection: group.module,
              error: safeMsg,
            });

            if (classified.isAuth) {
              reconnectRequired = true;
              await options.repository
                .markConnectionStatus(workspaceId, 'needs_reconnect', { lastError: safeMsg.slice(0, 500) })
                .catch(() => undefined);
              break;
            }
          }
        }

        // 8. Compute CONTIGUOUS watermark & next retry ETA, then update sync_workspace_state
        //    (without deleting any PostgreSQL CRM data!)
        const [remainingRes, watermarkRes, nextRetryRes] = await Promise.all([
          options.executor.query<{ cnt: string | number }>(
            `SELECT COUNT(*) AS cnt FROM sync_operations
             WHERE workspace_id = $1 AND COALESCE(drive_sync_status, 'pending') IN ('pending', 'failed', 'syncing')`,
            [workspaceId]
          ),
          options.executor.query<{
            min_unsynced_seq: string | number | null;
            max_synced_seq: string | number | null;
          }>(
            `SELECT
               MIN(CASE WHEN COALESCE(drive_sync_status, 'pending') <> 'synced' THEN seq_no END) AS min_unsynced_seq,
               MAX(CASE WHEN drive_sync_status = 'synced' THEN seq_no END) AS max_synced_seq
             FROM sync_operations
             WHERE workspace_id = $1`,
            [workspaceId]
          ),
          options.executor.query<{ min_retry: string | Date | null }>(
            `SELECT MIN(drive_next_retry_at) AS min_retry
             FROM sync_operations
             WHERE workspace_id = $1
               AND drive_sync_status = 'failed'
               AND drive_sync_attempts < $2::integer
               AND drive_next_retry_at IS NOT NULL`,
            [workspaceId, maxRetryAttempts]
          ),
        ]);

        const remainingCount = Number(remainingRes.rows[0]?.cnt ?? 0);
        const minUnsyncedRaw = watermarkRes.rows[0]?.min_unsynced_seq;
        const maxSyncedRaw = watermarkRes.rows[0]?.max_synced_seq;
        const minUnsyncedSeq =
          minUnsyncedRaw !== null && minUnsyncedRaw !== undefined ? Number(minUnsyncedRaw) : null;
        const maxSyncedInDb =
          maxSyncedRaw !== null && maxSyncedRaw !== undefined ? Number(maxSyncedRaw) : 0;

        // Strictly contiguous watermark: NEVER advance past the lowest unsynced/failed sequence number!
        const contiguousWatermark =
          minUnsyncedSeq !== null ? Math.max(0, minUnsyncedSeq - 1) : maxSyncedInDb;

        const minRetryRaw = nextRetryRes.rows[0]?.min_retry;
        const nextRetryIso = minRetryRaw
          ? minRetryRaw instanceof Date
            ? minRetryRaw.toISOString()
            : new Date(String(minRetryRaw)).toISOString()
          : null;

        const verifiedWorkDone = syncedOpsCount > 0 || collectionsUpdated.length > 0;
        const verifiedAt = failedCollections.length === 0 && verifiedWorkDone
          ? new Date(nowMs()).toISOString()
          : null;

        const nextWsStatus = reconnectRequired
          ? 'needs_reconnect'
          : failedCollections.length > 0
            ? 'failed'
            : remainingCount > 0
              ? 'pending'
              : 'synced';
        const firstErr = failedCollections[0]?.error ?? null;
        const clearStage1Timers = remainingCount === 0 && failedCollections.length === 0;

        const wsUpdateRes = await options.executor.query<{
          drive_last_synced_seq: string | number;
        }>(
          `UPDATE sync_workspace_state
           SET drive_sync_status = $2,
               drive_last_synced_seq = GREATEST(drive_last_synced_seq, $3),
               drive_sync_attempts = CASE WHEN $2 = 'synced' THEN 0 ELSE drive_sync_attempts + 1 END,
               drive_next_retry_at = $6::timestamptz,
               drive_last_error = $4,
               last_verified_seq_watermark = GREATEST(last_verified_seq_watermark, $3),
               last_verified_drive_provider = CASE WHEN $3 > 0 THEN 'google-drive' ELSE last_verified_drive_provider END,
               last_verified_at = COALESCE($5::timestamptz, last_verified_at),
               archive_due_at = CASE WHEN $7::boolean THEN NULL ELSE archive_due_at END,
               dirty_since_at = CASE WHEN $7::boolean THEN NULL ELSE dirty_since_at END,
               archival_status = CASE
                 WHEN $2 = 'needs_reconnect' THEN 'auth_expired'
                 WHEN $2 = 'failed' THEN 'error'
                 ELSE 'idle'
               END,
               updated_at = NOW()
           WHERE workspace_id = $1
           RETURNING drive_last_synced_seq`,
          [workspaceId, nextWsStatus, contiguousWatermark, firstErr, verifiedAt, nextRetryIso, clearStage1Timers]
        );
        const effectiveWatermark = Number(
          wsUpdateRes.rows[0]?.drive_last_synced_seq ?? contiguousWatermark
        );

        return {
          synced: failedCollections.length === 0 && verifiedWorkDone,
          workspaceId,
          syncedOpsCount,
          collectionsUpdated,
          filesUploaded,
          failedCollections,
          lastSyncedSeqNo: effectiveWatermark,
          verifiedAt,
          ...(reconnectRequired ? { reconnectRequired: true, errorCode: 'DRIVE_RECONNECT_REQUIRED' } : {}),
          ...(firstErr ? { errorMessage: firstErr } : {}),
        };
      });
      if (!lockOutcome.acquired || !lockOutcome.result) {
        return {
          synced: false,
          workspaceId,
          syncedOpsCount: 0,
          collectionsUpdated: [],
          filesUploaded: [],
          failedCollections: [],
          lastSyncedSeqNo: 0,
          verifiedAt: null,
          errorCode: 'SYNC_IN_PROGRESS',
          errorMessage: 'Another Google Drive sync is already running for this workspace.',
        };
      }
      return lockOutcome.result;
    },

    async pullFromGoogleDrive(params: {
      workspaceId: string;
      actorUid: string;
      actorRole?: string;
      isMaster?: boolean;
      applyMode?: 'preview' | 'apply' | 'fill_missing';
      includeLegacyStage1?: boolean;
    }): Promise<Stage2DrivePullResult> {
      const workspaceId = params.workspaceId;
      const isAdmin =
        Boolean(params.isMaster) ||
        params.actorRole === 'master_admin' ||
        params.actorRole === 'company_admin';
      const normalizedActorRole: 'company_admin' | 'company_staff' = isAdmin
        ? 'company_admin'
        : 'company_staff';
      const applyMode: 'preview' | 'apply' =
        params.applyMode === 'preview' ? 'preview' : 'apply';
      const checkedAt = new Date(nowMs()).toISOString();
      const pullId = `dpull_${workspaceId}_${crypto.randomBytes(6).toString('hex')}`;

      const emptyResult = (extra?: {
        reconnectRequired?: boolean;
        errorCode?: string;
        errorMessage?: string;
      }): Stage2DrivePullResult => ({
        pullId,
        workspaceId,
        actorUid: params.actorUid,
        actorRole: normalizedActorRole,
        scope: isAdmin ? 'workspace' : 'member_and_shared',
        applyMode,
        checkedAt,
        upToDate: !extra?.errorCode,
        collectionsChecked: 0,
        restoredCount: 0,
        skippedIdenticalCount: 0,
        preservedPostgresCount: 0,
        conflictCount: 0,
        tombstonesPreservedCount: 0,
        stage1FallbackUsed: false,
        collections: [],
        onlyInDrive: [],
        onlyInPostgres: [],
        newerInDrive: [],
        newerInPostgres: [],
        conflictsCreated: [],
        errors: extra?.errorMessage
          ? [{ ownerUid: params.actorUid, collection: '_workspace', error: extra.errorMessage }]
          : [],
        missingFiles: [],
        checksumFailures: [],
        folderIdentityErrors: [],
        verifiedArchiveExists: false,
        stage1ArchiveId: null,
        stage1CollectionFallbackUsed: false,
        stage1ScheduledForStage2Count: 0,
        stage1VerifiedFilesCount: 0,
        ...(extra?.reconnectRequired ? { reconnectRequired: true } : {}),
        ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
        ...(extra?.errorMessage ? { errorMessage: extra.errorMessage } : {}),
      });

      const lockOutcome = await withWorkspaceLock(workspaceId, async () => {
        const result = emptyResult();
        result.upToDate = false;

        let auditStarted = false;
        if (applyMode === 'apply') {
          await options.syncHub
            .recordDrivePullAuditStart({
              pullId,
              workspaceId,
              actorUid: params.actorUid,
              actorRole: normalizedActorRole,
              applyMode,
            })
            .then(() => {
              auditStarted = true;
            })
            .catch(() => undefined);
        }

        const finalizeAudit = async (
          status: 'completed' | 'completed_with_errors' | 'failed',
          errorMsg?: string | null
        ) => {
          if (!auditStarted) return;
          await options.syncHub
            .completeDrivePullAudit({
              pullId,
              status,
              collectionsChecked: result.collectionsChecked,
              restoredCount: result.restoredCount,
              skippedIdenticalCount: result.skippedIdenticalCount,
              preservedPgCount: result.preservedPostgresCount,
              conflictCount: result.conflictCount,
              tombstonesPreservedCount: result.tombstonesPreservedCount,
              errorCount: result.errors.length,
              stage1FallbackUsed: result.stage1FallbackUsed,
              details: {
                scope: result.scope,
                collections: result.collections,
                onlyInDriveCount: result.onlyInDrive.length,
                onlyInPostgresCount: result.onlyInPostgres.length,
                newerInDriveCount: result.newerInDrive.length,
                newerInPostgresCount: result.newerInPostgres.length,
                missingFiles: result.missingFiles,
                checksumFailures: result.checksumFailures,
                folderIdentityErrors: result.folderIdentityErrors,
                verifiedArchiveExists: result.verifiedArchiveExists,
                stage1ArchiveId: result.stage1ArchiveId ?? null,
                stage1CollectionFallbackUsed: Boolean(result.stage1CollectionFallbackUsed),
                stage1ScheduledForStage2Count: result.stage1ScheduledForStage2Count,
                stage1VerifiedFilesCount: result.stage1VerifiedFilesCount ?? 0,
              },
              errorMessage: errorMsg ?? null,
            })
            .catch(() => undefined);
        };

        const conn = await options.repository.getConnection(workspaceId);
        const verifiedArchive = isAdmin
          ? ((await options.syncHub.getLatestVerifiedArchiveSummary?.(workspaceId).catch(() => null)) ??
            null)
          : null;
        result.verifiedArchiveExists = Boolean(verifiedArchive && verifiedArchive.recordCount > 0);
        const canTryLegacyWithoutStage2 =
          isAdmin &&
          params.includeLegacyStage1 !== false &&
          Boolean(options.loadStage1ArchiveSnapshot);

        if (
          (!conn || (conn.connectionStatus !== 'ready' && conn.connectionStatus !== 'connected')) &&
          !canTryLegacyWithoutStage2
        ) {
          const isReconnect = conn?.connectionStatus === 'needs_reconnect';
          const msg = isReconnect
            ? 'Google Drive authorization expired or was revoked. Reconnect Google Drive before pulling.'
            : 'Google Drive is not connected or provisioned yet for this workspace.';
          result.reconnectRequired = isReconnect;
          result.errorCode = isReconnect ? 'DRIVE_RECONNECT_REQUIRED' : 'DRIVE_CONNECTION_NOT_READY';
          result.errorMessage = msg;
          result.errors.push({ ownerUid: params.actorUid, collection: '_workspace', error: msg });
          await finalizeAudit('failed', msg);
          return result;
        }

        if (options.identityRegistry && conn) {
          try {
            const sharedFolders = await options.repository.getSharedFolders(workspaceId).catch(() => null);
            await options.identityRegistry.assertPostgresMatchesFirestore({
              workspaceId,
              pgRootFolderId: conn.rootFolderId,
              pgWorkspaceFolderId: conn.workspaceRootFolderId,
              pgMembersFolderId: conn.membersFolderId,
              pgSharedFolderId: sharedFolders?.sharedRootFolderId ?? undefined,
              firebaseUid: isAdmin ? undefined : params.actorUid,
              pgUserDriveFolderId: isAdmin
                ? undefined
                : (await options.repository.getMemberFolder(workspaceId, params.actorUid))?.memberRootFolderId ??
                  null,
            });
          } catch (idErr) {
            const msg = idErr instanceof Error ? idErr.message : String(idErr);
            const code = idErr instanceof DriveIdentityError ? idErr.code : 'DRIVE_IDENTITY_MISMATCH';
            result.errorCode = code;
            result.errorMessage = msg;
            result.errors.push({ ownerUid: params.actorUid, collection: '_workspace', error: msg });
            await finalizeAudit('failed', msg);
            return result;
          }
        }

        let accessToken: string | null = null;
        try {
          const tok = await options.getAccessToken(workspaceId);
          accessToken = tok.accessToken;
        } catch (tokErr) {
          const msg = tokErr instanceof Error ? tokErr.message : String(tokErr);
          const isAuth = /401|expired|revoked|invalid_grant|reconnect/i.test(msg);
          if (isAuth) {
            await options.repository
              .markConnectionStatus(workspaceId, 'needs_reconnect', { lastError: msg.slice(0, 500) })
              .catch(() => undefined);
          }
          result.reconnectRequired = isAuth;
          result.errorCode = isAuth ? 'DRIVE_RECONNECT_REQUIRED' : 'DRIVE_TOKEN_UNAVAILABLE';
          result.errorMessage = msg;
          result.errors.push({ ownerUid: params.actorUid, collection: '_workspace', error: msg });
          await finalizeAudit('failed', msg);
          return result;
        }

        const verifyDriveFileAndDownload = async (p: {
          fileId: string;
          ownerUid: string;
          expectedParentFolderId?: string | null;
          expectedSha256?: string | null;
          isShared?: boolean;
          label: string;
        }): Promise<Buffer> => {
          if (options.identityRegistry) {
            const canonical = await options.identityRegistry.getCanonicalFile(p.fileId);
            if (canonical) {
              if (canonical.workspaceId !== workspaceId) {
                throw new Error(
                  `${p.label} belongs to a different workspace (${canonical.workspaceId}).`
                );
              }
              if (canonical.status === 'deleted') {
                throw new Error(`${p.label} is marked deleted in canonical Firestore registry.`);
              }
              if (!p.isShared && !canonical.isShared && canonical.ownerUid !== p.ownerUid) {
                throw new Error(
                  `${p.label} owner mismatch in Firestore registry (expected ${p.ownerUid}).`
                );
              }
              if (
                p.expectedParentFolderId &&
                canonical.parentFolderId &&
                canonical.parentFolderId !== p.expectedParentFolderId
              ) {
                throw new Error(
                  `${p.label} parent folder mismatch in Firestore registry.`
                );
              }
              if (
                p.expectedSha256 &&
                canonical.sha256Checksum &&
                canonical.sha256Checksum !== p.expectedSha256
              ) {
                throw new Error(`${p.label} checksum differs from canonical Firestore metadata.`);
              }
            }
          }

          const meta = await driveGetMeta(accessToken!, p.fileId);
          if (!meta || meta.trashed) {
            throw new Error(`${p.label} is missing or trashed on Google Drive.`);
          }
          if (
            p.expectedParentFolderId &&
            Array.isArray(meta.parents) &&
            meta.parents.length > 0 &&
            !meta.parents.includes(p.expectedParentFolderId)
          ) {
            throw new Error(`${p.label} is not located inside its authorized parent folder.`);
          }
          if (meta.appProperties?.veyloWorkspaceId && meta.appProperties.veyloWorkspaceId !== workspaceId) {
            throw new Error(`${p.label} Drive metadata workspace mismatch.`);
          }
          if (!p.isShared && meta.appProperties?.veyloOwnerUid && meta.appProperties.veyloOwnerUid !== p.ownerUid) {
            throw new Error(`${p.label} Drive metadata owner mismatch.`);
          }

          const buf = await driveDownloadBytes(accessToken!, p.fileId);
          if (!buf) {
            throw new Error(`${p.label} content could not be downloaded from Google Drive.`);
          }
          if (p.expectedSha256 && sha256Hex(buf) !== p.expectedSha256) {
            throw new Error(`${p.label} SHA-256 verification failed.`);
          }
          return buf;
        };

        const reconcileRecordMap = async (p: {
          collectionName: string;
          fallbackOwnerUid: string;
          driveRecords: Map<string, ReconstructedDriveRecord>;
          isSingletonCollection?: boolean;
          sourceKind: Stage2DrivePullCollectionReport['source'];
          manifestFileId?: string | null;
        }): Promise<Stage2DrivePullCollectionReport> => {
          const report: Stage2DrivePullCollectionReport = {
            ownerUid: p.fallbackOwnerUid,
            collection: p.collectionName,
            source: p.sourceKind,
            manifestFileId: p.manifestFileId ?? null,
            checkedCount: p.driveRecords.size,
            restoredCount: 0,
            skippedIdenticalCount: 0,
            preservedPostgresCount: 0,
            conflictCount: 0,
            tombstonesPreservedCount: 0,
          };

          const pgRes = await options.executor.query<Record<string, unknown>>(
            `SELECT record_id, current_revision, owner_uid, data_json, is_deleted, deleted_at, last_operation_id
             FROM sync_records
             WHERE workspace_id = $1 AND module = $2`,
            [workspaceId, p.collectionName]
          );
          const pgMap = new Map<
            string,
            {
              revision: number;
              ownerUid: string;
              data: Record<string, unknown>;
              isDeleted: boolean;
              deletedAt: string | null;
              lastOpId: string;
              hash: string;
            }
          >();
          for (const r of pgRes.rows) {
            const data = safeParseJsonObject(r.data_json);
            const recOwner = r.owner_uid ? String(r.owner_uid) : p.fallbackOwnerUid;
            pgMap.set(String(r.record_id), {
              revision: Number(r.current_revision || 1),
              ownerUid: recOwner,
              data,
              isDeleted: Boolean(r.is_deleted),
              deletedAt: r.deleted_at instanceof Date
                ? r.deleted_at.toISOString()
                : r.deleted_at ? String(r.deleted_at) : null,
              lastOpId: String(r.last_operation_id || 'pg'),
              hash: canonicalDataHash(data),
            });
          }

          const seenIds = new Set<string>();
          for (const driveRec of p.driveRecords.values()) {
            const recId = driveRec.recordId;
            if (!recId) continue;
            seenIds.add(recId);
            const pg = pgMap.get(recId);

            const isStage1Source = p.sourceKind.startsWith('stage1_');
            const restoreDriveSyncStatus: 'pending' | 'synced' = isStage1Source ? 'pending' : 'synced';

            if (!pg) {
              if (driveRec.isDeleted) {
                // Deleted tombstone preservation: record tombstone in PostgreSQL as is_deleted=true, NEVER resurrect active!
                if (applyMode === 'apply') {
                  await options.syncHub.restoreMissingRecordFromDrive({
                    workspaceId,
                    module: p.collectionName,
                    recordId: recId,
                    ownerUid: driveRec.ownerUid,
                    revision: driveRec.revision,
                    data: driveRec.data,
                    actorUid: params.actorUid,
                    actorName: isStage1Source ? 'Stage 1 Archive Recovery' : 'Google Drive Pull',
                    updatedAtIso: driveRec.updatedAt,
                    isDeleted: true,
                    deletedAtIso: driveRec.deletedAt || driveRec.updatedAt,
                    driveSyncStatus: restoreDriveSyncStatus,
                  });
                }
                report.tombstonesPreservedCount += 1;
                result.tombstonesPreservedCount += 1;
                continue;
              }

              result.onlyInDrive.push({
                module: p.collectionName,
                recordId: recId,
                ownerUid: driveRec.ownerUid,
                driveRevision: driveRec.revision,
              });
              if (applyMode === 'apply') {
                const restoreRes = await options.syncHub.restoreMissingRecordFromDrive({
                  workspaceId,
                  module: p.collectionName,
                  recordId: recId,
                  ownerUid: driveRec.ownerUid,
                  revision: driveRec.revision,
                  data: driveRec.data,
                  actorUid: params.actorUid,
                  actorName: isStage1Source ? 'Stage 1 Archive Recovery' : 'Google Drive Pull',
                  updatedAtIso: driveRec.updatedAt,
                  isDeleted: false,
                  deletedAtIso: null,
                  driveSyncStatus: restoreDriveSyncStatus,
                });
                if (restoreRes.restored) {
                  report.restoredCount += 1;
                  result.restoredCount += 1;
                  if (isStage1Source) {
                    result.stage1ScheduledForStage2Count += 1;
                  }
                } else {
                  report.skippedIdenticalCount += 1;
                  result.skippedIdenticalCount += 1;
                }
              }
              continue;
            }

            // Record exists in PostgreSQL
            const driveHash = canonicalDataHash(driveRec.data);

            // Protect PostgreSQL soft-deleted tombstones from accidental resurrection
            if (pg.isDeleted) {
              if (driveRec.isDeleted) {
                report.tombstonesPreservedCount += 1;
                result.tombstonesPreservedCount += 1;
                report.skippedIdenticalCount += 1;
                result.skippedIdenticalCount += 1;
              } else if (driveRec.revision > pg.revision) {
                result.newerInDrive.push({
                  module: p.collectionName,
                  recordId: recId,
                  ownerUid: pg.ownerUid,
                  driveRevision: driveRec.revision,
                  pgRevision: pg.revision,
                });
                report.conflictCount += 1;
                result.conflictCount += 1;
                report.tombstonesPreservedCount += 1;
                result.tombstonesPreservedCount += 1;
                if (applyMode === 'apply') {
                  const confRes = await options.syncHub.recordDrivePullConflict({
                    workspaceId,
                    module: p.collectionName,
                    recordId: recId,
                    driveRevision: driveRec.revision,
                    driveData: driveRec.data,
                    driveOwnerUid: driveRec.ownerUid,
                    pgData: pg.data,
                    pgOpId: pg.lastOpId,
                    pgOwnerUid: pg.ownerUid,
                    isDeleteConflict: true,
                  });
                  result.conflictsCreated.push(confRes.conflict);
                }
              } else {
                report.tombstonesPreservedCount += 1;
                result.tombstonesPreservedCount += 1;
                report.preservedPostgresCount += 1;
                result.preservedPostgresCount += 1;
                if (pg.revision > driveRec.revision) {
                  result.newerInPostgres.push({
                    module: p.collectionName,
                    recordId: recId,
                    ownerUid: pg.ownerUid,
                    driveRevision: driveRec.revision,
                    pgRevision: pg.revision,
                  });
                }
              }
              continue;
            }

            if (!pg.isDeleted && driveRec.isDeleted) {
              // Drive has a deletion tombstone while PG still has an active record
              if (driveRec.revision > pg.revision) {
                result.newerInDrive.push({
                  module: p.collectionName,
                  recordId: recId,
                  ownerUid: pg.ownerUid,
                  driveRevision: driveRec.revision,
                  pgRevision: pg.revision,
                });
                report.conflictCount += 1;
                result.conflictCount += 1;
                if (applyMode === 'apply') {
                  const confRes = await options.syncHub.recordDrivePullConflict({
                    workspaceId,
                    module: p.collectionName,
                    recordId: recId,
                    driveRevision: driveRec.revision,
                    driveData: { ...driveRec.data, deletedAt: driveRec.deletedAt || driveRec.updatedAt },
                    driveOwnerUid: driveRec.ownerUid,
                    pgData: pg.data,
                    pgOpId: pg.lastOpId,
                    pgOwnerUid: pg.ownerUid,
                    isDeleteConflict: true,
                  });
                  result.conflictsCreated.push(confRes.conflict);
                }
              } else {
                report.preservedPostgresCount += 1;
                result.preservedPostgresCount += 1;
                result.newerInPostgres.push({
                  module: p.collectionName,
                  recordId: recId,
                  ownerUid: pg.ownerUid,
                  driveRevision: driveRec.revision,
                  pgRevision: pg.revision,
                });
              }
              continue;
            }

            // Both active
            if (pg.revision > driveRec.revision) {
              result.newerInPostgres.push({
                module: p.collectionName,
                recordId: recId,
                ownerUid: pg.ownerUid,
                driveRevision: driveRec.revision,
                pgRevision: pg.revision,
              });
              report.preservedPostgresCount += 1;
              result.preservedPostgresCount += 1;
            } else if (driveRec.revision === pg.revision && driveHash === pg.hash) {
              report.skippedIdenticalCount += 1;
              result.skippedIdenticalCount += 1;
            } else {
              // Drive has newer revision OR equal revision with diverging payload -> preserve PG & flag conflict!
              result.newerInDrive.push({
                module: p.collectionName,
                recordId: recId,
                ownerUid: pg.ownerUid,
                driveRevision: driveRec.revision,
                pgRevision: pg.revision,
              });
              report.conflictCount += 1;
              result.conflictCount += 1;
              if (applyMode === 'apply') {
                const confRes = await options.syncHub.recordDrivePullConflict({
                  workspaceId,
                  module: p.collectionName,
                  recordId: recId,
                  driveRevision: driveRec.revision,
                  driveData: driveRec.data,
                  driveOwnerUid: driveRec.ownerUid,
                  pgData: pg.data,
                  pgOpId: pg.lastOpId,
                  pgOwnerUid: pg.ownerUid,
                  isDeleteConflict: false,
                });
                result.conflictsCreated.push(confRes.conflict);
              }
            }
          }

          for (const [recId, pg] of pgMap.entries()) {
            if (!seenIds.has(recId) && (p.isSingletonCollection || pg.ownerUid === p.fallbackOwnerUid)) {
              result.onlyInPostgres.push({
                module: p.collectionName,
                recordId: recId,
                ownerUid: pg.ownerUid,
                pgRevision: pg.revision,
              });
            }
          }

          return report;
        };

        // 1. Discover Stage 2 collection targets within authorized caller scope
        type PullCollectionTarget = {
          ownerUid: string;
          collectionName: string;
          manifestFileId: string;
          collectionFolderId?: string | null;
          snapshotsFolderId?: string | null;
          journalFolderId?: string | null;
          isShared: boolean;
        };

        const targets: PullCollectionTarget[] = [];
        const seenTargetKeys = new Set<string>();
        const coveredStage2RecordKeys = new Set<string>();

        const allCols = await options.repository.listCollectionSyncsForWorkspace(
          workspaceId,
          isAdmin ? undefined : params.actorUid
        );
        for (const col of allCols) {
          if (!col.manifestFileId) continue;
          if (!isAdmin && ADMIN_ONLY_PULL_MODULES.has(col.collectionName)) continue;
          const k = `${col.ownerUid}::${col.collectionName}`;
          if (seenTargetKeys.has(k)) continue;
          seenTargetKeys.add(k);
          targets.push({
            ownerUid: col.ownerUid,
            collectionName: col.collectionName,
            manifestFileId: col.manifestFileId,
            collectionFolderId: col.collectionFolderId,
            snapshotsFolderId: col.snapshotsFolderId,
            journalFolderId: col.journalFolderId,
            isShared: false,
          });
        }

        // Discover canonical registered manifest files in PG workspace_drive_files (incl. shared collections or rebuilt DBs)
        const registeredFiles = isAdmin
          ? await options.repository.listDriveFilesForWorkspace(workspaceId, 'crm').catch(() => [])
          : await options.repository.listDriveFilesForMember(workspaceId, params.actorUid, 'crm').catch(() => []);
        const sharedFiles = await options.repository
          .listDriveFilesForWorkspace(workspaceId, 'shared_files')
          .catch(() => []);

        for (const rf of [...registeredFiles, ...sharedFiles]) {
          if (!rf.sourceCategory.startsWith('crm_manifest_')) continue;
          const collectionName = rf.sourceCategory.slice('crm_manifest_'.length);
          if (!collectionName) continue;
          if (!isAdmin && !rf.isShared && rf.ownerUid !== params.actorUid) continue;
          if (!isAdmin && ADMIN_ONLY_PULL_MODULES.has(collectionName)) continue;
          const k = `${rf.ownerUid}::${collectionName}`;
          if (seenTargetKeys.has(k)) continue;
          seenTargetKeys.add(k);
          targets.push({
            ownerUid: rf.ownerUid,
            collectionName,
            manifestFileId: rf.driveFileId,
            collectionFolderId: rf.parentFolderId,
            isShared: Boolean(rf.isShared),
          });
        }

        // Canonical ID-based subfolder traversal when a member's CRM folder has collections not yet in PG collection_sync
        if (accessToken && conn && (conn.connectionStatus === 'ready' || conn.connectionStatus === 'connected')) {
          const scopeMembers = isAdmin
            ? await options.repository.listMemberFolders(workspaceId, { includeRevoked: false })
            : await options.repository
                .getMemberFolder(workspaceId, params.actorUid)
                .then((m) => (m ? [m] : []));

          const discoverCollectionSubfolders = async (
            parentFolderId: string,
            memberUid: string
          ): Promise<void> => {
            const q = encodeURIComponent(
              `mimeType = '${DRIVE_FOLDER_MIME}' and trashed = false and '${escapeQueryVal(parentFolderId)}' in parents and appProperties has { key='veyloWorkspaceId' and value='${escapeQueryVal(workspaceId)}' }`
            );
            const fields = encodeURIComponent('files(id,name,mimeType,trashed,parents,appProperties)');
            const resp = await fetchImpl(
              `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=100&fields=${fields}`,
              { headers: { Authorization: `Bearer ${accessToken}` } }
            );
            if (!resp.ok) return;
            const json = (await resp.json().catch(() => ({}))) as { files?: DriveApiNode[] };
            for (const sub of json.files || []) {
              if (!sub.id || sub.trashed) continue;
              const nodeKey = sub.appProperties?.veyloNodeKey || '';
              if (sub.appProperties?.veyloUserId && sub.appProperties.veyloUserId !== memberUid) continue;
              if (nodeKey === `member:${memberUid}:crm:OtherCollections`) {
                await discoverCollectionSubfolders(sub.id, memberUid);
                continue;
              }
              const prefix = `member:${memberUid}:crm:`;
              if (!nodeKey.startsWith(prefix)) continue;
              const collectionName = nodeKey.slice(prefix.length);
              if (!collectionName || (!isAdmin && ADMIN_ONLY_PULL_MODULES.has(collectionName))) continue;
              const k = `${memberUid}::${collectionName}`;
              if (seenTargetKeys.has(k)) continue;
              const manifestNode = await driveFindFileByAppProps({
                accessToken: accessToken!,
                parentId: sub.id,
                appProps: {
                  veyloWorkspaceId: workspaceId,
                  veyloOwnerUid: memberUid,
                  veyloArtifact: `manifest:${collectionName}`,
                },
              }).catch(() => null);
              if (manifestNode?.id) {
                seenTargetKeys.add(k);
                targets.push({
                  ownerUid: memberUid,
                  collectionName,
                  manifestFileId: manifestNode.id,
                  collectionFolderId: sub.id,
                  isShared: false,
                });
              }
            }
          };

          for (const member of scopeMembers) {
            if (!isAdmin && member.userId !== params.actorUid) continue;
            if (!member.crmFolderId) continue;
            await discoverCollectionSubfolders(member.crmFolderId, member.userId).catch(() => undefined);
          }
        }

        // 2. Process all discovered Stage 2 collections (Parquet + JSONL replay)
        for (const target of targets) {
          result.collectionsChecked += 1;
          try {
            const manifestBuf = await verifyDriveFileAndDownload({
              fileId: target.manifestFileId,
              ownerUid: target.ownerUid,
              expectedParentFolderId: target.collectionFolderId,
              isShared: target.isShared,
              label: `${target.collectionName} manifest`,
            });
            let manifest: Stage2CollectionManifest;
            try {
              manifest = JSON.parse(manifestBuf.toString('utf8')) as Stage2CollectionManifest;
            } catch {
              throw new Error('Manifest file is not valid JSON.');
            }
            const { manifestChecksum, ...manifestBody } = manifest;
            const computedChecksum = sha256Hex(JSON.stringify(manifestBody));
            if (!manifestChecksum || computedChecksum !== manifestChecksum) {
              throw new Error('Manifest checksum verification failed — refusing to trust metadata.');
            }
            if (
              manifest.workspaceId !== workspaceId ||
              manifest.ownerUid !== target.ownerUid ||
              manifest.collection !== target.collectionName
            ) {
              throw new Error('Manifest workspace, owner, or collection identity mismatch.');
            }

            if (manifest.schemaFile?.driveFileId) {
              const schemaBuf = await verifyDriveFileAndDownload({
                fileId: manifest.schemaFile.driveFileId,
                ownerUid: target.ownerUid,
                expectedParentFolderId: target.collectionFolderId,
                expectedSha256: manifest.schemaFile.sha256Checksum,
                isShared: target.isShared,
                label: `${target.collectionName} schema.json`,
              });
              const parsedSchema = JSON.parse(schemaBuf.toString('utf8')) as {
                collection?: string;
                schemaVersion?: number;
              };
              if (
                parsedSchema.collection !== target.collectionName ||
                Number(parsedSchema.schemaVersion || 0) !== Number(manifest.schemaVersion || 0)
              ) {
                throw new Error(`schema.json version or collection mismatch for ${target.collectionName}.`);
              }
            }

            const snapBuf = await verifyDriveFileAndDownload({
              fileId: manifest.latestSnapshot.driveFileId,
              ownerUid: target.ownerUid,
              expectedParentFolderId: target.snapshotsFolderId,
              expectedSha256: manifest.latestSnapshot.sha256Checksum,
              isShared: target.isShared,
              label: `${target.collectionName} Parquet snapshot`,
            });
            const decoded = readParquetTable(snapBuf);

            // Reconstruct records from Parquet snapshot
            const driveRecords = new Map<string, ReconstructedDriveRecord>();
            for (const row of decoded.rows) {
              const recId = String(row.record_id || '').trim();
              if (!recId) continue;
              if (row.workspace_id && String(row.workspace_id) !== workspaceId) {
                throw new Error(
                  `Parquet row ${recId} belongs to wrong workspace (${String(row.workspace_id)}).`
                );
              }
              if (row.module && String(row.module) !== target.collectionName) {
                throw new Error(
                  `Parquet row ${recId} belongs to wrong collection (${String(row.module)}).`
                );
              }
              const rowOwner =
                typeof row.owner_uid === 'string' && row.owner_uid.trim()
                  ? row.owner_uid.trim()
                  : target.ownerUid;
              const parsedData = safeParseJsonObject(row.data_json);
              driveRecords.set(recId, {
                recordId: recId,
                ownerUid: rowOwner,
                revision: Math.max(1, Number(row.revision || 1)),
                seqNo: Math.max(0, Number(row.last_seq_no || 0)),
                isDeleted: Boolean(row.is_deleted),
                deletedAt: typeof row.deleted_at === 'string' && row.deleted_at ? row.deleted_at : null,
                updatedAt:
                  typeof row.updated_at === 'string' && row.updated_at ? row.updated_at : checkedAt,
                data: parsedData,
              });
              coveredStage2RecordKeys.add(`${target.collectionName}::${recId}`);
            }

            // Replay changes.jsonl incremental journal on top of Parquet snapshot!
            if (manifest.journal?.driveFileId) {
              const journalBuf = await verifyDriveFileAndDownload({
                fileId: manifest.journal.driveFileId,
                ownerUid: target.ownerUid,
                expectedParentFolderId: target.journalFolderId,
                expectedSha256: manifest.journal.sha256Checksum,
                isShared: target.isShared,
                label: `${target.collectionName} journal/changes.jsonl`,
              });
              const entries = parseJsonlEntries(
                journalBuf.toString('utf8'),
                `${target.collectionName}/journal/changes.jsonl`
              ).sort((a, b) => Number(a.seqNo || 0) - Number(b.seqNo || 0));

              for (const entry of entries) {
                const recId = typeof entry.recordId === 'string' ? entry.recordId.trim() : '';
                if (!recId) continue;
                const seqNo = Math.max(0, Number(entry.seqNo || 0));
                const resultingRev = Math.max(1, Number(entry.resultingRevision || 1));
                const existing = driveRecords.get(recId);
                if (existing && seqNo <= existing.seqNo && resultingRev <= existing.revision) {
                  continue;
                }
                const payload = safeParseJsonObject(entry.payload);
                const opType = typeof entry.opType === 'string' ? entry.opType : 'update';
                const timestamp =
                  typeof entry.timestamp === 'string' && entry.timestamp ? entry.timestamp : checkedAt;
                const actorUid =
                  typeof entry.actorUid === 'string' && entry.actorUid.trim()
                    ? entry.actorUid.trim()
                    : existing?.ownerUid || target.ownerUid;

                let nextData: Record<string, unknown>;
                let isDeleted = existing?.isDeleted ?? false;
                let deletedAt = existing?.deletedAt ?? null;

                if (opType === 'delete') {
                  nextData = { ...(existing?.data || {}), ...payload, id: recId };
                  deletedAt =
                    typeof payload.deletedAt === 'string' && payload.deletedAt
                      ? payload.deletedAt
                      : timestamp;
                  nextData.deletedAt = deletedAt;
                  isDeleted = true;
                } else if (opType === 'restore') {
                  nextData = { ...(existing?.data || {}), ...payload, id: recId };
                  delete nextData.deletedAt;
                  isDeleted = false;
                  deletedAt = null;
                } else if (opType === 'create') {
                  nextData = { ...payload, id: recId };
                  isDeleted = Boolean(payload.deletedAt);
                  deletedAt = typeof payload.deletedAt === 'string' ? payload.deletedAt : null;
                } else {
                  nextData = { ...(existing?.data || {}), ...payload, id: recId };
                  if (payload.deletedAt && typeof payload.deletedAt === 'string') {
                    isDeleted = true;
                    deletedAt = payload.deletedAt;
                  } else if (isDeleted && !('deletedAt' in payload)) {
                    isDeleted = false;
                    deletedAt = null;
                  }
                }

                driveRecords.set(recId, {
                  recordId: recId,
                  ownerUid:
                    (typeof payload.ownerId === 'string' && payload.ownerId.trim()) ||
                    existing?.ownerUid ||
                    actorUid,
                  revision: existing ? Math.max(existing.revision, resultingRev) : resultingRev,
                  seqNo: existing ? Math.max(existing.seqNo, seqNo) : seqNo,
                  isDeleted,
                  deletedAt,
                  updatedAt: timestamp,
                  data: nextData,
                });
                coveredStage2RecordKeys.add(`${target.collectionName}::${recId}`);
              }
            }

            const report = await reconcileRecordMap({
              collectionName: target.collectionName,
              fallbackOwnerUid: target.ownerUid,
              driveRecords,
              isSingletonCollection: WORKSPACE_SINGLETON_MODULES.has(target.collectionName),
              sourceKind: target.isShared ? 'stage2_shared' : 'stage2_parquet_jsonl',
              manifestFileId: target.manifestFileId,
            });
            result.collections.push(report);
          } catch (err) {
            const safeMsg = redactSecretsForLog(err instanceof Error ? err.message : String(err));
            if (err instanceof Stage2DriveAuthError || /\b401\b|expired|revoked/i.test(safeMsg)) {
              result.reconnectRequired = true;
              result.errorCode = 'DRIVE_RECONNECT_REQUIRED';
            }
            result.errors.push({
              ownerUid: target.ownerUid,
              collection: target.collectionName,
              error: safeMsg,
            });
            result.collections.push({
              ownerUid: target.ownerUid,
              collection: target.collectionName,
              source: target.isShared ? 'stage2_shared' : 'stage2_parquet_jsonl',
              manifestFileId: target.manifestFileId,
              checkedCount: 0,
              restoredCount: 0,
              skippedIdenticalCount: 0,
              preservedPostgresCount: 0,
              conflictCount: 0,
              tombstonesPreservedCount: 0,
              error: safeMsg,
            });
          }
        }

        // 3. Optional Stage 1 Legacy Drive Archive Fallback Recovery (Admin only)
        if (canTryLegacyWithoutStage2 && options.loadStage1ArchiveSnapshot && !result.reconnectRequired) {
          try {
            const stage1 = await options.loadStage1ArchiveSnapshot(workspaceId);
            if (stage1 && stage1.snapshot) {
              result.stage1FallbackUsed = true;
              result.stage1ArchiveId = stage1.archiveId ?? verifiedArchive?.archiveId ?? null;
              result.stage1CollectionFallbackUsed = Boolean(stage1.collectionFallbackUsed);
              result.stage1VerifiedFilesCount = stage1.verifiedFilesCount ?? 0;
              const snap = stage1.snapshot as Record<string, unknown>;
              const tombstoneByKey = new Map<
                string,
                { deletedAt: string; revision: number; seqNo: number }
              >();
              for (const t of stage1.tombstones || []) {
                tombstoneByKey.set(`${t.module}::${t.recordId}`, {
                  deletedAt: t.deletedAt || checkedAt,
                  revision: Math.max(1, Number(t.revision || 1)),
                  seqNo: Math.max(0, Number(t.seqNo || 0)),
                });
              }

              const stage1Modules = new Map<string, Map<string, ReconstructedDriveRecord>>();
              const pushStage1Item = (
                moduleName: string,
                recordId: string,
                itemData: Record<string, unknown>,
                isDeleted = false,
                deletedAt: string | null = null,
                revision = 1
              ) => {
                if (!recordId || coveredStage2RecordKeys.has(`${moduleName}::${recordId}`)) {
                  return;
                }
                let modMap = stage1Modules.get(moduleName);
                if (!modMap) {
                  modMap = new Map();
                  stage1Modules.set(moduleName, modMap);
                }
                const ownerUid =
                  (typeof itemData.ownerId === 'string' && itemData.ownerId.trim()) ||
                  (typeof itemData.ownerUid === 'string' && itemData.ownerUid.trim()) ||
                  params.actorUid;
                const tomb = tombstoneByKey.get(`${moduleName}::${recordId}`);
                const effectiveDeleted = isDeleted || Boolean(tomb);
                const effectiveDeletedAt = deletedAt || tomb?.deletedAt || null;
                const effectiveRev = Math.max(
                  1,
                  revision,
                  Number(itemData.revision || 1),
                  tomb?.revision || 1
                );
                modMap.set(recordId, {
                  recordId,
                  ownerUid,
                  revision: effectiveRev,
                  seqNo: stage1.watermarkSeq || 0,
                  isDeleted: effectiveDeleted,
                  deletedAt: effectiveDeletedAt,
                  updatedAt:
                    typeof itemData.updatedAt === 'string' && itemData.updatedAt
                      ? itemData.updatedAt
                      : checkedAt,
                  data: itemData,
                });
              };

              if (snap.workspace && typeof snap.workspace === 'object') {
                pushStage1Item(
                  'workspace',
                  workspaceId,
                  snap.workspace as Record<string, unknown>
                );
              }
              if (snap.teamSettings && typeof snap.teamSettings === 'object') {
                pushStage1Item(
                  'teamSettings',
                  workspaceId,
                  snap.teamSettings as Record<string, unknown>
                );
              }
              for (const roleRaw of stage1.customRoles || []) {
                const roleItem = roleRaw as Record<string, unknown>;
                const rid = typeof roleItem.id === 'string' ? roleItem.id : '';
                if (rid) pushStage1Item('customRoles', rid, roleItem);
              }
              for (const modName of STAGE1_ARRAY_MODULES) {
                const list = Array.isArray(snap[modName])
                  ? (snap[modName] as Array<Record<string, unknown>>)
                  : [];
                for (const item of list) {
                  const rawId =
                    typeof item?.id === 'string' && item.id.trim()
                      ? item.id.trim()
                      : modName === 'crmHistory' &&
                          typeof item?.eventKey === 'string' &&
                          item.eventKey.trim()
                        ? item.eventKey.trim()
                        : '';
                  if (!rawId) continue;
                  const delAt = typeof item.deletedAt === 'string' ? item.deletedAt : null;
                  pushStage1Item(modName, rawId, item, Boolean(delAt), delAt);
                }
              }
              // Pure deleted tombstones that were removed from active arrays in Stage 1 snapshot
              for (const t of stage1.tombstones || []) {
                if (coveredStage2RecordKeys.has(`${t.module}::${t.recordId}`)) continue;
                const modMap = stage1Modules.get(t.module);
                if (!modMap || !modMap.has(t.recordId)) {
                  pushStage1Item(
                    t.module,
                    t.recordId,
                    { id: t.recordId, deletedAt: t.deletedAt || checkedAt },
                    true,
                    t.deletedAt || checkedAt,
                    t.revision || 1
                  );
                }
              }

              for (const [modName, driveRecords] of stage1Modules.entries()) {
                result.collectionsChecked += 1;
                const report = await reconcileRecordMap({
                  collectionName: modName,
                  fallbackOwnerUid: params.actorUid,
                  driveRecords,
                  isSingletonCollection: true,
                  sourceKind: stage1.source,
                });
                result.collections.push(report);
              }
            }
          } catch (s1Err) {
            const safeMsg = redactSecretsForLog(s1Err instanceof Error ? s1Err.message : String(s1Err));
            if (s1Err instanceof Stage1RecoveryError) {
              result.missingFiles.push(...s1Err.missingFiles);
              result.checksumFailures.push(...s1Err.checksumFailures);
              result.folderIdentityErrors.push(...s1Err.folderIdentityErrors);
              if (result.restoredCount === 0 && !result.errorCode) {
                result.errorCode = s1Err.code;
                result.errorMessage = safeMsg;
              }
            } else if (s1Err instanceof Stage1TransportResolutionError) {
              if (s1Err.category === 'missing_files') {
                result.missingFiles.push(String(s1Err.details?.missingPath || safeMsg));
              } else {
                result.folderIdentityErrors.push(safeMsg);
              }
              if (result.restoredCount === 0 && !result.errorCode) {
                result.errorCode = s1Err.code;
                result.errorMessage = safeMsg;
              }
            } else if (s1Err instanceof DriveIdentityError) {
              result.folderIdentityErrors.push(safeMsg);
              if (result.restoredCount === 0 && !result.errorCode) {
                result.errorCode = s1Err.code;
                result.errorMessage = safeMsg;
              }
            } else if (result.restoredCount === 0 && !result.errorCode) {
              result.errorCode = 'STAGE1_RECOVERY_FAILED';
              result.errorMessage = safeMsg;
            }
            result.errors.push({
              ownerUid: params.actorUid,
              collection: '_stage1_archive',
              error: safeMsg,
            });
          }
        }

        const missingExpectedStage1Archive =
          isAdmin &&
          params.includeLegacyStage1 !== false &&
          result.verifiedArchiveExists &&
          !result.stage1FallbackUsed &&
          result.errors.length === 0;
        if (missingExpectedStage1Archive) {
          const msg = `PostgreSQL records a verified historical Stage 1 archive (${verifiedArchive!.archiveId}, ${verifiedArchive!.recordCount} records), but it was not recovered from Google Drive.`;
          result.folderIdentityErrors.push(msg);
          result.errors.push({
            ownerUid: params.actorUid,
            collection: '_stage1_archive',
            error: msg,
          });
          if (result.restoredCount === 0 && !result.errorCode) {
            result.errorCode = 'STAGE1_ARCHIVE_UNRECOVERED';
            result.errorMessage = msg;
          }
        }

        result.upToDate =
          result.restoredCount === 0 &&
          result.conflictCount === 0 &&
          result.errors.length === 0 &&
          result.missingFiles.length === 0 &&
          result.checksumFailures.length === 0 &&
          result.folderIdentityErrors.length === 0 &&
          !(
            result.verifiedArchiveExists &&
            !result.stage1FallbackUsed &&
            params.includeLegacyStage1 !== false
          );

        await finalizeAudit(
          result.errors.length > 0 ? 'completed_with_errors' : 'completed',
          result.errors[0]?.error ?? null
        );
        return result;
      });

      if (!lockOutcome.acquired || !lockOutcome.result) {
        return emptyResult({
          errorCode: 'PULL_IN_PROGRESS',
          errorMessage: 'Another Google Drive operation is already running for this workspace. Please retry in a moment.',
        });
      }
      return lockOutcome.result;
    },

    async reconcileFromDrive(params: {
      workspaceId: string;
      applyMode?: 'preview' | 'fill_missing';
      actorUid: string;
    }): Promise<Stage2ReconcileDiff> {
      const pull = await this.pullFromGoogleDrive({
        workspaceId: params.workspaceId,
        actorUid: params.actorUid,
        actorRole: 'company_admin',
        isMaster: false,
        applyMode: params.applyMode === 'fill_missing' ? 'apply' : 'preview',
      });
      if (pull.errorCode && pull.errors.length > 0 && pull.collectionsChecked === 0) {
        throw new Error(pull.errorMessage || pull.errors[0]!.error);
      }
      return {
        workspaceId: pull.workspaceId,
        applyMode: params.applyMode ?? 'preview',
        checkedAt: pull.checkedAt,
        collectionsChecked: pull.collectionsChecked,
        onlyInDrive: pull.onlyInDrive,
        onlyInPostgres: pull.onlyInPostgres,
        newerInDrive: pull.newerInDrive,
        newerInPostgres: pull.newerInPostgres,
        matchedCount: pull.skippedIdenticalCount,
        restoredCount: pull.restoredCount,
        errors: pull.errors,
      };
    },

    async runPendingSyncCycle(): Promise<Stage2DriveSyncResult[]> {
      if (runningCycle) return [];
      runningCycle = true;
      try {
        const wsIds = await this.listWorkspacesWithPendingDriveSync(20);
        const results: Stage2DriveSyncResult[] = [];
        for (const wsId of wsIds) {
          results.push(await this.syncWorkspaceNow({ workspaceId: wsId }));
        }
        return results;
      } finally {
        runningCycle = false;
      }
    },

    startBackgroundScheduler(): void {
      if (pollerTimer) return;
      pollerTimer = setInterval(() => {
        void this.runPendingSyncCycle().catch(() => undefined);
      }, pollIntervalMs);
      pollerTimer.unref?.();
    },

    stopBackgroundScheduler(): void {
      if (pollerTimer) {
        clearInterval(pollerTimer);
        pollerTimer = null;
      }
    },
  };
}

export type Stage2DriveSyncEngine = ReturnType<typeof createStage2DriveSyncEngine>;
