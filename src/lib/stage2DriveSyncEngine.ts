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
import type { PostgresSyncHub } from './postgresSyncHub.ts';
import { redactSecretsForLog } from './sanitization.ts';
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

    async reconcileFromDrive(params: {
      workspaceId: string;
      applyMode?: 'preview' | 'fill_missing';
      actorUid: string;
    }): Promise<Stage2ReconcileDiff> {
      const applyMode = params.applyMode ?? 'preview';
      const checkedAt = new Date(nowMs()).toISOString();
      const diff: Stage2ReconcileDiff = {
        workspaceId: params.workspaceId,
        applyMode,
        checkedAt,
        collectionsChecked: 0,
        onlyInDrive: [],
        onlyInPostgres: [],
        newerInDrive: [],
        newerInPostgres: [],
        matchedCount: 0,
        restoredCount: 0,
        errors: [],
      };

      const { accessToken } = await options.getAccessToken(params.workspaceId);
      const collections = await options.repository.listCollectionSyncsForWorkspace(params.workspaceId);

      for (const col of collections) {
        if (!col.manifestFileId) continue;
        diff.collectionsChecked += 1;
        try {
          const manifestBuf = await driveDownloadBytes(accessToken, col.manifestFileId);
          if (!manifestBuf) {
            diff.errors.push({
              ownerUid: col.ownerUid,
              collection: col.collectionName,
              error: 'Manifest file missing on Google Drive.',
            });
            continue;
          }
          const manifest = JSON.parse(manifestBuf.toString('utf8')) as Stage2CollectionManifest;
          const { manifestChecksum, ...manifestBody } = manifest;
          const computedChecksum = sha256Hex(JSON.stringify(manifestBody));
          if (!manifestChecksum || computedChecksum !== manifestChecksum) {
            diff.errors.push({
              ownerUid: col.ownerUid,
              collection: col.collectionName,
              error: 'Manifest checksum verification failed — refusing to trust metadata.',
            });
            continue;
          }
          if (
            manifest.workspaceId !== params.workspaceId ||
            manifest.ownerUid !== col.ownerUid ||
            manifest.collection !== col.collectionName
          ) {
            diff.errors.push({
              ownerUid: col.ownerUid,
              collection: col.collectionName,
              error: 'Manifest workspace, owner, or collection identity mismatch.',
            });
            continue;
          }
          const snapBuf = await driveDownloadBytes(accessToken, manifest.latestSnapshot.driveFileId);
          if (!snapBuf) {
            diff.errors.push({
              ownerUid: col.ownerUid,
              collection: col.collectionName,
              error: 'Latest Parquet snapshot missing on Google Drive.',
            });
            continue;
          }
          if (sha256Hex(snapBuf) !== manifest.latestSnapshot.sha256Checksum) {
            diff.errors.push({
              ownerUid: col.ownerUid,
              collection: col.collectionName,
              error: 'Parquet snapshot SHA-256 verification failed.',
            });
            continue;
          }
          const decoded = readParquetTable(snapBuf);
          const pgRes = await options.executor.query<Record<string, unknown>>(
            `SELECT record_id, current_revision, owner_uid FROM sync_records
             WHERE workspace_id = $1 AND module = $2`,
            [params.workspaceId, col.collectionName]
          );
          const pgMap = new Map<string, { revision: number; ownerUid: string }>();
          for (const r of pgRes.rows) {
            pgMap.set(String(r.record_id), {
              revision: Number(r.current_revision || 1),
              ownerUid: r.owner_uid ? String(r.owner_uid) : col.ownerUid,
            });
          }

          const seenIds = new Set<string>();
          for (const row of decoded.rows) {
            const recId = String(row.record_id || '');
            if (!recId) continue;
            seenIds.add(recId);
            const driveRev = Number(row.revision || 1);
            const originalOwnerUid =
              typeof row.owner_uid === 'string' && row.owner_uid.trim()
                ? row.owner_uid.trim()
                : col.ownerUid;
            const pg = pgMap.get(recId);
            if (!pg) {
              diff.onlyInDrive.push({
                module: col.collectionName,
                recordId: recId,
                ownerUid: originalOwnerUid,
                driveRevision: driveRev,
              });
              if (applyMode === 'fill_missing' && !row.is_deleted) {
                let parsedData: Record<string, unknown> = {};
                if (typeof row.data_json === 'string') {
                  parsedData = JSON.parse(row.data_json) as Record<string, unknown>;
                }
                const restoreRes = await options.syncHub.restoreMissingRecordFromDrive({
                  workspaceId: params.workspaceId,
                  module: col.collectionName,
                  recordId: recId,
                  ownerUid: originalOwnerUid,
                  revision: driveRev,
                  data: parsedData,
                  actorUid: params.actorUid,
                  updatedAtIso: typeof row.updated_at === 'string' ? row.updated_at : undefined,
                  isDeleted: Boolean(row.is_deleted),
                  deletedAtIso: typeof row.deleted_at === 'string' ? row.deleted_at : null,
                });
                if (restoreRes.restored) {
                  diff.restoredCount += 1;
                }
              }
            } else if (driveRev > pg.revision) {
              diff.newerInDrive.push({
                module: col.collectionName,
                recordId: recId,
                ownerUid: pg.ownerUid,
                driveRevision: driveRev,
                pgRevision: pg.revision,
              });
            } else if (pg.revision > driveRev) {
              diff.newerInPostgres.push({
                module: col.collectionName,
                recordId: recId,
                ownerUid: pg.ownerUid,
                driveRevision: driveRev,
                pgRevision: pg.revision,
              });
            } else {
              diff.matchedCount += 1;
            }
          }

          for (const [recId, pg] of pgMap.entries()) {
            if (!seenIds.has(recId) && pg.ownerUid === col.ownerUid) {
              diff.onlyInPostgres.push({
                module: col.collectionName,
                recordId: recId,
                ownerUid: pg.ownerUid,
                pgRevision: pg.revision,
              });
            }
          }
        } catch (err) {
          diff.errors.push({
            ownerUid: col.ownerUid,
            collection: col.collectionName,
            error: redactSecretsForLog(err instanceof Error ? err.message : String(err)),
          });
        }
      }

      return diff;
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
