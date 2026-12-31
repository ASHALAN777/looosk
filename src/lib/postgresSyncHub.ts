import crypto from 'node:crypto';
import type { PostgresExecutor, PostgresQueryable } from './postgresPool.ts';
import {
  detectAndMergeSyncConflict,
  type SyncConflictType,
} from './syncConflictEngine.ts';

import { DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES } from './drivePersistenceConfig.ts';

export const DEFAULT_ARCHIVE_INACTIVITY_MS = DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES * 60 * 1000;
export const DEFAULT_MAX_DIRTY_AGE_MS = 30 * 60 * 1000;
export const SYNC_SCHEMA_VERSION = 2;

export type ArchivalStatus =
  | 'idle'
  | 'archiving'
  | 'verifying'
  | 'error'
  | 'auth_expired';

export interface WorkspaceSyncStateRow {
  workspaceId: string;
  nextSeqNo: number;
  lastAcceptedSeqNo: number;
  lastAcceptedChangeAt: string | null;
  archiveDueAt: string | null;
  archivalStatus: ArchivalStatus;
  activeArchiveId: string | null;
  activeArchiveWatermark: number | null;
  lastVerifiedArchiveId: string | null;
  lastVerifiedManifestVersion: number;
  lastVerifiedSeqWatermark: number;
  lastVerifiedDriveProvider: string | null;
  lastVerifiedDrivePath: string | null;
  lastVerifiedManifestSha256: string | null;
  lastVerifiedAt: string | null;
  schemaVersion: number;
  lastError: string | null;
  dirtySinceAt: string | null;
  verifiedSyncCount: number;
  lastFullSnapshotVersion: number;
  lastFullSnapshotAt: string | null;
  lastModuleChecksums: Record<string, string>;
  currentSyncStage: string | null;
  currentSyncOpId: string | null;
  updatedAt: string;
}

export interface SyncOperationRecord {
  workspaceId: string;
  operationId: string;
  seqNo: number;
  actorUid: string;
  actorName: string;
  module: string;
  recordId: string;
  opType: 'create' | 'update' | 'delete' | 'restore' | 'settings_update' | 'conflict_resolve';
  baseRevision: number;
  resultingRevision: number;
  payload: Record<string, unknown>;
  changedFields: string[];
  schemaVersion: number;
  clientCreatedAt: string;
  serverReceivedAt: string;
  idempotencyKey: string;
  status: string;
}

export interface SyncRecordHead {
  workspaceId: string;
  module: string;
  recordId: string;
  currentRevision: number;
  ownerUid: string | null;
  data: Record<string, unknown>;
  fieldRevisions: Record<string, number>;
  isDeleted: boolean;
  deletedAt: string | null;
  lastSeqNo: number;
  lastOperationId: string;
  updatedAt: string;
}

export interface SyncConflictItem {
  conflictId: string;
  workspaceId: string;
  module: string;
  recordId: string;
  conflictType: SyncConflictType;
  baseData: Record<string, unknown>;
  localData: Record<string, unknown>;
  remoteData: Record<string, unknown>;
  conflictingFields: string[];
  localOpId: string;
  remoteOpId: string;
  localActorUid: string;
  remoteActorUid: string;
  status: 'open' | 'resolved';
  resolutionData: Record<string, unknown> | null;
  resolvedByUid: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface CommitSyncOperationInput {
  workspaceId: string;
  operationId: string;
  idempotencyKey?: string;
  actorUid: string;
  actorName?: string;
  module: string;
  recordId: string;
  opType: 'create' | 'update' | 'delete' | 'restore' | 'settings_update';
  baseRevision: number;
  payload: Record<string, unknown>;
  changedFields?: string[];
  baseSnapshot?: Record<string, unknown>;
  clientCreatedAt?: string;
  schemaVersion?: number;
}

export interface CommitOperationTimings {
  stateLockMs: number;
  idempotencyLookupMs: number;
  existingRecordLockMs: number;
  opInsertMs: number;
  recordUpsertMs: number;
  conflictInsertMs: number;
  stateUpdateMs: number;
  totalMs: number;
}

export type CommitSyncOperationResult =
  | {
      status: 'accepted';
      operation: SyncOperationRecord;
      record: SyncRecordHead;
      workspaceState: WorkspaceSyncStateRow;
      autoMergedFields: string[];
      queryCount?: number;
      timings?: CommitOperationTimings;
    }
  | {
      status: 'duplicate';
      operation: SyncOperationRecord;
      record: SyncRecordHead | null;
      workspaceState: WorkspaceSyncStateRow;
      queryCount?: number;
      timings?: CommitOperationTimings;
    }
  | {
      status: 'conflict';
      conflict: SyncConflictItem;
      currentRecord: SyncRecordHead;
      workspaceState: WorkspaceSyncStateRow;
      queryCount?: number;
      timings?: CommitOperationTimings;
    };

export interface CommitBatchTimings {
  stateLockMs: number;
  idempotencyLookupMs: number;
  existingRecordsLookupMs: number;
  opsInsertMs: number;
  recordsUpsertMs: number;
  conflictsInsertMs: number;
  stateUpdateMs: number;
  totalMs: number;
}

export interface CommitSyncOperationsBatchResult {
  results: CommitSyncOperationResult[];
  workspaceState: WorkspaceSyncStateRow;
  queryCount: number;
  timings: CommitBatchTimings;
}

export interface WorkspaceSyncStatusSummary {
  workspaceId: string;
  state: WorkspaceSyncStateRow;
  pendingTemporaryOpsCount: number;
  pendingTemporaryRecordsCount: number;
  openConflictCount: number;
  inactivityThresholdMs: number;
  maxDirtyAgeMs?: number;
  drivePersistenceIdleMinutes?: number;
  msUntilArchival: number | null;
}

export interface IssuedSseTicket {
  ticket: string;
  expiresAt: string;
  workspaceId: string;
}

export interface VerifiedSseTicket {
  workspaceId: string;
  userUid: string;
  role: string;
  isMaster: boolean;
}

export interface PostgresSyncHubOptions {
  nowMs?: () => number;
  archiveInactivityMs?: number;
  maxDirtyAgeMs?: number;
}

function toIsoStringOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const str = String(val).trim();
  if (!str) return null;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : str;
}

function toJsonObject(val: unknown): Record<string, unknown> {
  if (!val) return {};
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return {};
}

function toFieldRevisions(val: unknown): Record<string, number> {
  const obj = toJsonObject(val);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj)) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) out[k] = n;
  }
  return out;
}

function toStringArray(val: unknown): string[] {
  if (!val) return [];
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  if (Array.isArray(val)) return val.map(String);
  return [];
}

function mapWorkspaceStateRow(row: Record<string, unknown>): WorkspaceSyncStateRow {
  return {
    workspaceId: String(row.workspace_id),
    nextSeqNo: Number(row.next_seq_no ?? 1),
    lastAcceptedSeqNo: Number(row.last_accepted_seq_no ?? 0),
    lastAcceptedChangeAt: toIsoStringOrNull(row.last_accepted_change_at),
    archiveDueAt: toIsoStringOrNull(row.archive_due_at),
    archivalStatus: (String(row.archival_status || 'idle') as ArchivalStatus) || 'idle',
    activeArchiveId: row.active_archive_id ? String(row.active_archive_id) : null,
    activeArchiveWatermark:
      row.active_archive_watermark !== null && row.active_archive_watermark !== undefined
        ? Number(row.active_archive_watermark)
        : null,
    lastVerifiedArchiveId: row.last_verified_archive_id ? String(row.last_verified_archive_id) : null,
    lastVerifiedManifestVersion: Number(row.last_verified_manifest_version ?? 0),
    lastVerifiedSeqWatermark: Number(row.last_verified_seq_watermark ?? 0),
    lastVerifiedDriveProvider: row.last_verified_drive_provider
      ? String(row.last_verified_drive_provider)
      : null,
    lastVerifiedDrivePath: row.last_verified_drive_path ? String(row.last_verified_drive_path) : null,
    lastVerifiedManifestSha256: row.last_verified_manifest_sha256
      ? String(row.last_verified_manifest_sha256)
      : null,
    lastVerifiedAt: toIsoStringOrNull(row.last_verified_at),
    schemaVersion: Number(row.schema_version ?? SYNC_SCHEMA_VERSION),
    lastError: row.last_error ? String(row.last_error) : null,
    dirtySinceAt: toIsoStringOrNull(row.dirty_since_at),
    verifiedSyncCount: Number(row.verified_sync_count ?? 0),
    lastFullSnapshotVersion: Number(row.last_full_snapshot_version ?? 0),
    lastFullSnapshotAt: toIsoStringOrNull(row.last_full_snapshot_at),
    lastModuleChecksums: (() => {
      const raw = toJsonObject(row.last_module_checksums_json);
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string' && v) out[k] = v;
      }
      return out;
    })(),
    currentSyncStage: row.current_sync_stage ? String(row.current_sync_stage) : null,
    currentSyncOpId: row.current_sync_op_id ? String(row.current_sync_op_id) : null,
    updatedAt: toIsoStringOrNull(row.updated_at) || new Date().toISOString(),
  };
}

function mapOperationRow(row: Record<string, unknown>): SyncOperationRecord {
  return {
    workspaceId: String(row.workspace_id),
    operationId: String(row.operation_id),
    seqNo: Number(row.seq_no),
    actorUid: String(row.actor_uid),
    actorName: String(row.actor_name || ''),
    module: String(row.module),
    recordId: String(row.record_id),
    opType: String(row.op_type) as SyncOperationRecord['opType'],
    baseRevision: Number(row.base_revision ?? 0),
    resultingRevision: Number(row.resulting_revision ?? 1),
    payload: toJsonObject(row.payload_json),
    changedFields: toStringArray(row.changed_fields_json),
    schemaVersion: Number(row.schema_version ?? SYNC_SCHEMA_VERSION),
    clientCreatedAt: toIsoStringOrNull(row.client_created_at) || new Date().toISOString(),
    serverReceivedAt: toIsoStringOrNull(row.server_received_at) || new Date().toISOString(),
    idempotencyKey: String(row.idempotency_key),
    status: String(row.status || 'accepted'),
  };
}

function mapRecordRow(row: Record<string, unknown>): SyncRecordHead {
  return {
    workspaceId: String(row.workspace_id),
    module: String(row.module),
    recordId: String(row.record_id),
    currentRevision: Number(row.current_revision ?? 1),
    ownerUid: row.owner_uid ? String(row.owner_uid) : null,
    data: toJsonObject(row.data_json),
    fieldRevisions: toFieldRevisions(row.field_revisions_json),
    isDeleted: Boolean(row.is_deleted),
    deletedAt: toIsoStringOrNull(row.deleted_at),
    lastSeqNo: Number(row.last_seq_no ?? 0),
    lastOperationId: String(row.last_operation_id || ''),
    updatedAt: toIsoStringOrNull(row.updated_at) || new Date().toISOString(),
  };
}

function mapConflictRow(row: Record<string, unknown>): SyncConflictItem {
  return {
    conflictId: String(row.conflict_id),
    workspaceId: String(row.workspace_id),
    module: String(row.module),
    recordId: String(row.record_id),
    conflictType: String(row.conflict_type) as SyncConflictType,
    baseData: toJsonObject(row.base_json),
    localData: toJsonObject(row.local_json),
    remoteData: toJsonObject(row.remote_json),
    conflictingFields: toStringArray(row.conflicting_fields_json),
    localOpId: String(row.local_op_id),
    remoteOpId: String(row.remote_op_id),
    localActorUid: String(row.local_actor_uid),
    remoteActorUid: String(row.remote_actor_uid),
    status: (String(row.status || 'open') as 'open' | 'resolved') || 'open',
    resolutionData: row.resolution_json ? toJsonObject(row.resolution_json) : null,
    resolvedByUid: row.resolved_by_uid ? String(row.resolved_by_uid) : null,
    resolvedAt: toIsoStringOrNull(row.resolved_at),
    createdAt: toIsoStringOrNull(row.created_at) || new Date().toISOString(),
  };
}

function extractOwnerUid(
  payload: Record<string, unknown>,
  fallbackOwnerUid: string | null,
  actorUid: string
): string | null {
  if (typeof payload.ownerId === 'string' && payload.ownerId.trim()) {
    return payload.ownerId.trim();
  }
  if (typeof payload.ownerUid === 'string' && payload.ownerUid.trim()) {
    return payload.ownerUid.trim();
  }
  return fallbackOwnerUid || actorUid || null;
}

export function createPostgresSyncHub(
  executor: PostgresExecutor,
  options: PostgresSyncHubOptions = {}
) {
  const nowMs = options.nowMs ?? (() => Date.now());
  const archiveInactivityMs =
    typeof options.archiveInactivityMs === 'number' && options.archiveInactivityMs > 0
      ? options.archiveInactivityMs
      : DEFAULT_ARCHIVE_INACTIVITY_MS;
  const maxDirtyAgeMs =
    typeof options.maxDirtyAgeMs === 'number' && options.maxDirtyAgeMs > 0
      ? options.maxDirtyAgeMs
      : DEFAULT_MAX_DIRTY_AGE_MS;

  const computeCappedArchiveDueIso = (dirtySinceAt: string | null, nowEpoch: number): string => {
    const idleDueMs = nowEpoch + archiveInactivityMs;
    const parsedDirtyMs = dirtySinceAt ? Date.parse(dirtySinceAt) : nowEpoch;
    const effectiveDirtySinceMs = Number.isFinite(parsedDirtyMs)
      ? Math.min(parsedDirtyMs, nowEpoch)
      : nowEpoch;
    const maxDirtyDueMs = effectiveDirtySinceMs + maxDirtyAgeMs;
    return new Date(Math.min(idleDueMs, maxDirtyDueMs)).toISOString();
  };

  const ensureWorkspaceStateWithCountTx = async (
    tx: PostgresQueryable,
    workspaceId: string,
    lockForUpdate: boolean
  ): Promise<{ state: WorkspaceSyncStateRow; queryCount: number }> => {
    const selectSql = `SELECT * FROM sync_workspace_state WHERE workspace_id = $1${lockForUpdate ? ' FOR UPDATE' : ''}`;
    const existingRes = await tx.query<Record<string, unknown>>(selectSql, [workspaceId]);
    if (existingRes.rows.length > 0) {
      return { state: mapWorkspaceStateRow(existingRes.rows[0]!), queryCount: 1 };
    }
    const nowIso = new Date(nowMs()).toISOString();
    await tx.query(
      `INSERT INTO sync_workspace_state (workspace_id, schema_version, updated_at)
       VALUES ($1, $2, $3::timestamptz)
       ON CONFLICT (workspace_id) DO NOTHING`,
      [workspaceId, SYNC_SCHEMA_VERSION, nowIso]
    );
    const res = await tx.query<Record<string, unknown>>(selectSql, [workspaceId]);
    return { state: mapWorkspaceStateRow(res.rows[0]!), queryCount: 3 };
  };

  const ensureWorkspaceStateTx = async (
    tx: PostgresQueryable,
    workspaceId: string,
    lockForUpdate: boolean
  ): Promise<WorkspaceSyncStateRow> => {
    return (await ensureWorkspaceStateWithCountTx(tx, workspaceId, lockForUpdate)).state;
  };

  return {
    getInactivityThresholdMs(): number {
      return archiveInactivityMs;
    },

    getInactivityMinutes(): number {
      return Math.max(1, Math.round(archiveInactivityMs / 60_000));
    },

    getMaxDirtyAgeMs(): number {
      return maxDirtyAgeMs;
    },

    async getWorkspaceState(workspaceId: string): Promise<WorkspaceSyncStateRow> {
      return executor.transaction(async (tx) => ensureWorkspaceStateTx(tx, workspaceId, false));
    },

    async commitOperation(
      input: CommitSyncOperationInput
    ): Promise<CommitSyncOperationResult> {
      const idempotencyKey = (input.idempotencyKey || input.operationId).trim();
      const nowEpoch = nowMs();
      const nowIso = new Date(nowEpoch).toISOString();
      const clientCreatedIso = input.clientCreatedAt || nowIso;

      return executor.transaction(async (tx) => {
        const txStartedAt = performance.now();
        const timings: CommitOperationTimings = {
          stateLockMs: 0,
          idempotencyLookupMs: 0,
          existingRecordLockMs: 0,
          opInsertMs: 0,
          recordUpsertMs: 0,
          conflictInsertMs: 0,
          stateUpdateMs: 0,
          totalMs: 0,
        };
        let queryCount = 0;

        const tStateLock = performance.now();
        const ensured = await ensureWorkspaceStateWithCountTx(tx, input.workspaceId, true);
        const wsState = ensured.state;
        queryCount += ensured.queryCount;
        timings.stateLockMs = performance.now() - tStateLock;

        // Idempotency / duplicate operation protection
        const tIdem = performance.now();
        const dupRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM sync_operations
           WHERE workspace_id = $1 AND (operation_id = $2 OR idempotency_key = $3)
           LIMIT 1`,
          [input.workspaceId, input.operationId, idempotencyKey]
        );
        queryCount += 1;
        timings.idempotencyLookupMs = performance.now() - tIdem;
        if (dupRes.rows.length > 0) {
          const existingOp = mapOperationRow(dupRes.rows[0]!);
          const recRes = await tx.query<Record<string, unknown>>(
            `SELECT * FROM sync_records
             WHERE workspace_id = $1 AND module = $2 AND record_id = $3`,
            [input.workspaceId, existingOp.module, existingOp.recordId]
          );
          queryCount += 1;
          timings.totalMs = performance.now() - txStartedAt;
          return {
            status: 'duplicate',
            operation: existingOp,
            record: recRes.rows[0] ? mapRecordRow(recRes.rows[0]) : null,
            workspaceState: wsState,
            queryCount,
            timings,
          };
        }

        const tRecLock = performance.now();
        const existingRecRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM sync_records
           WHERE workspace_id = $1 AND module = $2 AND record_id = $3
           FOR UPDATE`,
          [input.workspaceId, input.module, input.recordId]
        );
        queryCount += 1;
        timings.existingRecordLockMs = performance.now() - tRecLock;
        const existingRec = existingRecRes.rows[0]
          ? mapRecordRow(existingRecRes.rows[0])
          : null;

        const detection = detectAndMergeSyncConflict({
          module: input.module,
          recordId: input.recordId,
          opType: input.opType,
          baseRevision: input.baseRevision,
          currentRevision: existingRec?.currentRevision ?? 0,
          currentIsDeleted: existingRec?.isDeleted ?? false,
          currentData: existingRec?.data ?? {},
          fieldRevisions: existingRec?.fieldRevisions ?? {},
          incomingData: input.payload,
          changedFields: input.changedFields,
          baseSnapshot: input.baseSnapshot,
          lastOperationId: existingRec?.lastOperationId ?? '',
          lastActorUid: existingRec?.ownerUid ?? undefined,
        });

        if (detection.hasConflict && existingRec) {
          const tConf = performance.now();
          const conflictId = `conf_${crypto.randomBytes(10).toString('hex')}`;
          const existingOpenRes = await tx.query<Record<string, unknown>>(
            `SELECT * FROM sync_conflicts
             WHERE workspace_id = $1 AND module = $2 AND record_id = $3
               AND status = 'open' AND local_op_id = $4
             LIMIT 1`,
            [input.workspaceId, input.module, input.recordId, input.operationId]
          );
          queryCount += 1;
          if (existingOpenRes.rows.length > 0) {
            timings.conflictInsertMs = performance.now() - tConf;
            timings.totalMs = performance.now() - txStartedAt;
            return {
              status: 'conflict',
              conflict: mapConflictRow(existingOpenRes.rows[0]!),
              currentRecord: existingRec,
              workspaceState: wsState,
              queryCount,
              timings,
            };
          }
          const insertedConflict = await tx.query<Record<string, unknown>>(
            `INSERT INTO sync_conflicts (
               conflict_id, workspace_id, module, record_id, conflict_type,
               base_json, local_json, remote_json, conflicting_fields_json,
               local_op_id, remote_op_id, local_actor_uid, remote_actor_uid,
               status, created_at
             ) VALUES (
               $1, $2, $3, $4, $5,
               $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb,
               $10, $11, $12, $13,
               'open', $14::timestamptz
             ) RETURNING *`,
            [
              conflictId,
              input.workspaceId,
              input.module,
              input.recordId,
              detection.conflictType || 'same_field',
              JSON.stringify(detection.baseData),
              JSON.stringify(detection.localData),
              JSON.stringify(detection.remoteData),
              JSON.stringify(detection.conflictingFields),
              input.operationId,
              existingRec.lastOperationId || 'remote',
              input.actorUid,
              existingRec.ownerUid || '',
              nowIso,
            ]
          );
          queryCount += 1;
          timings.conflictInsertMs = performance.now() - tConf;
          timings.totalMs = performance.now() - txStartedAt;
          return {
            status: 'conflict',
            conflict: mapConflictRow(insertedConflict.rows[0]!),
            currentRecord: existingRec,
            workspaceState: wsState,
            queryCount,
            timings,
          };
        }

        const seqNo = wsState.nextSeqNo;
        const resultingRevision = (existingRec?.currentRevision ?? 0) + 1;
        const isDeleted =
          input.opType === 'delete'
            ? true
            : input.opType === 'restore'
              ? false
              : existingRec?.isDeleted ?? false;
        const deletedAt =
          input.opType === 'delete'
            ? (typeof detection.autoMergedData.deletedAt === 'string'
                ? detection.autoMergedData.deletedAt
                : nowIso)
            : input.opType === 'restore'
              ? null
              : existingRec?.deletedAt ?? null;

        const cleanData: Record<string, unknown> = {
          ...detection.autoMergedData,
          id: detection.autoMergedData.id ?? input.recordId,
        };
        if (isDeleted && deletedAt) {
          cleanData.deletedAt = deletedAt;
        } else if (input.opType === 'restore') {
          delete cleanData.deletedAt;
        }

        const ownerUid = extractOwnerUid(cleanData, existingRec?.ownerUid ?? null, input.actorUid);

        const tOpInsert = performance.now();
        const opInsert = await tx.query<Record<string, unknown>>(
          `INSERT INTO sync_operations (
             workspace_id, operation_id, seq_no, actor_uid, actor_name,
             module, record_id, op_type, base_revision, resulting_revision,
             payload_json, changed_fields_json, schema_version,
             client_created_at, server_received_at, idempotency_key, status
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, $9, $10,
             $11::jsonb, $12::jsonb, $13,
             $14::timestamptz, $15::timestamptz, $16, 'accepted'
           ) RETURNING *`,
          [
            input.workspaceId,
            input.operationId,
            seqNo,
            input.actorUid,
            input.actorName || '',
            input.module,
            input.recordId,
            input.opType,
            input.baseRevision,
            resultingRevision,
            JSON.stringify(cleanData),
            JSON.stringify(detection.autoMergedFields),
            input.schemaVersion ?? SYNC_SCHEMA_VERSION,
            clientCreatedIso,
            nowIso,
            idempotencyKey,
          ]
        );
        queryCount += 1;
        timings.opInsertMs = performance.now() - tOpInsert;

        const tRecUpsert = performance.now();
        const recUpsert = await tx.query<Record<string, unknown>>(
          `INSERT INTO sync_records (
             workspace_id, module, record_id, current_revision, owner_uid,
             data_json, field_revisions_json, is_deleted, deleted_at,
             last_seq_no, last_operation_id, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6::jsonb, $7::jsonb, $8, $9::timestamptz,
             $10, $11, $12::timestamptz
           )
           ON CONFLICT (workspace_id, module, record_id)
           DO UPDATE SET
             current_revision = EXCLUDED.current_revision,
             owner_uid = EXCLUDED.owner_uid,
             data_json = EXCLUDED.data_json,
             field_revisions_json = EXCLUDED.field_revisions_json,
             is_deleted = EXCLUDED.is_deleted,
             deleted_at = EXCLUDED.deleted_at,
             last_seq_no = EXCLUDED.last_seq_no,
             last_operation_id = EXCLUDED.last_operation_id,
             updated_at = EXCLUDED.updated_at
           RETURNING *`,
          [
            input.workspaceId,
            input.module,
            input.recordId,
            resultingRevision,
            ownerUid,
            JSON.stringify(cleanData),
            JSON.stringify(detection.updatedFieldRevisions),
            isDeleted,
            deletedAt,
            seqNo,
            input.operationId,
            nowIso,
          ]
        );
        queryCount += 1;
        timings.recordUpsertMs = performance.now() - tRecUpsert;

        const tStateUpdate = performance.now();
        const cappedArchiveDueIso = computeCappedArchiveDueIso(wsState.dirtySinceAt, nowEpoch);
        const wsUpdate = await tx.query<Record<string, unknown>>(
          `UPDATE sync_workspace_state
           SET next_seq_no = $2,
               last_accepted_seq_no = $3,
               last_accepted_change_at = $4::timestamptz,
               dirty_since_at = COALESCE(dirty_since_at, $4::timestamptz),
               archive_due_at = $5::timestamptz,
               drive_sync_status = CASE
                 WHEN drive_sync_status IN ('syncing', 'needs_reconnect') THEN drive_sync_status
                 ELSE 'pending'
               END,
               updated_at = $4::timestamptz
           WHERE workspace_id = $1
           RETURNING *`,
          [input.workspaceId, seqNo + 1, seqNo, nowIso, cappedArchiveDueIso]
        );
        queryCount += 1;
        timings.stateUpdateMs = performance.now() - tStateUpdate;
        timings.totalMs = performance.now() - txStartedAt;

        return {
          status: 'accepted',
          operation: mapOperationRow(opInsert.rows[0]!),
          record: mapRecordRow(recUpsert.rows[0]!),
          workspaceState: mapWorkspaceStateRow(wsUpdate.rows[0]!),
          autoMergedFields: detection.autoMergedFields,
          queryCount,
          timings,
        };
      });
    },

    async commitOperationsBatch(
      inputs: ReadonlyArray<CommitSyncOperationInput>
    ): Promise<CommitSyncOperationsBatchResult> {
      if (inputs.length === 0) {
        throw new Error('commitOperationsBatch requires at least one operation.');
      }
      const workspaceId = inputs[0]!.workspaceId;
      for (const item of inputs) {
        if (item.workspaceId !== workspaceId) {
          throw new Error('All operations in a batch must belong to the same workspace.');
        }
      }

      const batchStartedAt = performance.now();
      const nowEpoch = nowMs();
      const nowIso = new Date(nowEpoch).toISOString();
      let queryCount = 0;

      const timings: CommitBatchTimings = {
        stateLockMs: 0,
        idempotencyLookupMs: 0,
        existingRecordsLookupMs: 0,
        opsInsertMs: 0,
        recordsUpsertMs: 0,
        conflictsInsertMs: 0,
        stateUpdateMs: 0,
        totalMs: 0,
      };

      return executor.transaction(async (tx) => {
        const tLock = performance.now();
        const wsState = await ensureWorkspaceStateTx(tx, workspaceId, true);
        queryCount += 2; // INSERT ON CONFLICT DO NOTHING + SELECT FOR UPDATE
        timings.stateLockMs = performance.now() - tLock;

        // 1. Bulk idempotency / duplicate operation lookup
        const opIds: string[] = [];
        const idemKeys: string[] = [];
        for (const inp of inputs) {
          opIds.push(inp.operationId);
          idemKeys.push((inp.idempotencyKey || inp.operationId).trim());
        }
        const tIdem = performance.now();
        const dupRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM sync_operations
           WHERE workspace_id = $1
             AND (operation_id = ANY($2::text[]) OR idempotency_key = ANY($3::text[]))`,
          [workspaceId, Array.from(new Set(opIds)), Array.from(new Set(idemKeys))]
        );
        queryCount += 1;
        timings.idempotencyLookupMs = performance.now() - tIdem;

        const existingOpByOpId = new Map<string, SyncOperationRecord>();
        const existingOpByIdem = new Map<string, SyncOperationRecord>();
        const recordKeysToFetch = new Map<string, { module: string; recordId: string }>();
        for (const inp of inputs) {
          recordKeysToFetch.set(`${inp.module}::${inp.recordId}`, {
            module: inp.module,
            recordId: inp.recordId,
          });
        }
        for (const row of dupRes.rows) {
          const op = mapOperationRow(row);
          existingOpByOpId.set(op.operationId, op);
          existingOpByIdem.set(op.idempotencyKey, op);
          recordKeysToFetch.set(`${op.module}::${op.recordId}`, {
            module: op.module,
            recordId: op.recordId,
          });
        }

        // 2. Bulk existing records lookup with row-level FOR UPDATE lock
        const fetchModules: string[] = [];
        const fetchRecordIds: string[] = [];
        for (const key of recordKeysToFetch.values()) {
          fetchModules.push(key.module);
          fetchRecordIds.push(key.recordId);
        }
        const existingRecByKey = new Map<string, SyncRecordHead>();
        const tRecLookup = performance.now();
        if (fetchModules.length > 0) {
          const existingRecsRes = await tx.query<Record<string, unknown>>(
            `SELECT r.*
             FROM sync_records r
             INNER JOIN unnest($2::text[], $3::text[]) AS k(module, record_id)
               ON r.module = k.module AND r.record_id = k.record_id
             WHERE r.workspace_id = $1
             FOR UPDATE`,
            [workspaceId, fetchModules, fetchRecordIds]
          );
          queryCount += 1;
          for (const row of existingRecsRes.rows) {
            const rec = mapRecordRow(row);
            existingRecByKey.set(`${rec.module}::${rec.recordId}`, rec);
          }
        }
        timings.existingRecordsLookupMs = performance.now() - tRecLookup;

        // 3. Evaluate all ops in memory while maintaining sequential seqNo & in-batch state
        let nextSeqNo = wsState.nextSeqNo;
        let lastAcceptedSeqNo = wsState.lastAcceptedSeqNo;

        const resultSlots: Array<CommitSyncOperationResult | null> = new Array(inputs.length).fill(null);
        const acceptedOpMeta: Array<{
          slotIndex: number;
          input: CommitSyncOperationInput;
          seqNo: number;
          resultingRevision: number;
          ownerUid: string | null;
          cleanData: Record<string, unknown>;
          changedFields: string[];
          updatedFieldRevisions: Record<string, number>;
          isDeleted: boolean;
          deletedAt: string | null;
          clientCreatedIso: string;
          idempotencyKey: string;
        }> = [];
        const pendingConflicts: Array<{
          slotIndex: number;
          conflictId: string;
          input: CommitSyncOperationInput;
          conflictType: string;
          baseData: Record<string, unknown>;
          localData: Record<string, unknown>;
          remoteData: Record<string, unknown>;
          conflictingFields: string[];
          existingRec: SyncRecordHead;
        }> = [];

        for (let i = 0; i < inputs.length; i++) {
          const inp = inputs[i]!;
          const idemKey = (inp.idempotencyKey || inp.operationId).trim();

          // Check DB and earlier in-batch idempotency
          const existingOp =
            existingOpByOpId.get(inp.operationId) ?? existingOpByIdem.get(idemKey);
          if (existingOp) {
            resultSlots[i] = {
              status: 'duplicate',
              operation: existingOp,
              record: existingRecByKey.get(`${existingOp.module}::${existingOp.recordId}`) ?? null,
              workspaceState: wsState,
            };
            continue;
          }

          const recKey = `${inp.module}::${inp.recordId}`;
          const existingRec = existingRecByKey.get(recKey) ?? null;

          const detection = detectAndMergeSyncConflict({
            module: inp.module,
            recordId: inp.recordId,
            opType: inp.opType,
            baseRevision: inp.baseRevision,
            currentRevision: existingRec?.currentRevision ?? 0,
            currentIsDeleted: existingRec?.isDeleted ?? false,
            currentData: existingRec?.data ?? {},
            fieldRevisions: existingRec?.fieldRevisions ?? {},
            incomingData: inp.payload,
            changedFields: inp.changedFields,
            baseSnapshot: inp.baseSnapshot,
            lastOperationId: existingRec?.lastOperationId ?? '',
            lastActorUid: existingRec?.ownerUid ?? undefined,
          });

          if (detection.hasConflict && existingRec) {
            pendingConflicts.push({
              slotIndex: i,
              conflictId: `conf_${crypto.randomBytes(10).toString('hex')}`,
              input: inp,
              conflictType: detection.conflictType || 'same_field',
              baseData: detection.baseData,
              localData: detection.localData,
              remoteData: detection.remoteData,
              conflictingFields: detection.conflictingFields,
              existingRec,
            });
            continue;
          }

          const seqNo = nextSeqNo++;
          lastAcceptedSeqNo = seqNo;
          const resultingRevision = (existingRec?.currentRevision ?? 0) + 1;
          const isDeleted =
            inp.opType === 'delete'
              ? true
              : inp.opType === 'restore'
                ? false
                : existingRec?.isDeleted ?? false;
          const deletedAt =
            inp.opType === 'delete'
              ? typeof detection.autoMergedData.deletedAt === 'string'
                ? detection.autoMergedData.deletedAt
                : nowIso
              : inp.opType === 'restore'
                ? null
                : existingRec?.deletedAt ?? null;

          const cleanData: Record<string, unknown> = {
            ...detection.autoMergedData,
            id: detection.autoMergedData.id ?? inp.recordId,
          };
          if (isDeleted && deletedAt) {
            cleanData.deletedAt = deletedAt;
          } else if (inp.opType === 'restore') {
            delete cleanData.deletedAt;
          }

          const ownerUid = extractOwnerUid(cleanData, existingRec?.ownerUid ?? null, inp.actorUid);
          const clientCreatedIso = inp.clientCreatedAt || nowIso;

          acceptedOpMeta.push({
            slotIndex: i,
            input: inp,
            seqNo,
            resultingRevision,
            ownerUid,
            cleanData,
            changedFields: detection.autoMergedFields,
            updatedFieldRevisions: detection.updatedFieldRevisions,
            isDeleted,
            deletedAt,
            clientCreatedIso,
            idempotencyKey: idemKey,
          });

          // Update in-batch views so subsequent operations in the same batch see latest state
          const syntheticOp: SyncOperationRecord = {
            workspaceId,
            operationId: inp.operationId,
            seqNo,
            actorUid: inp.actorUid,
            actorName: inp.actorName || '',
            module: inp.module,
            recordId: inp.recordId,
            opType: inp.opType,
            baseRevision: inp.baseRevision,
            resultingRevision,
            payload: cleanData,
            changedFields: detection.autoMergedFields,
            schemaVersion: inp.schemaVersion ?? SYNC_SCHEMA_VERSION,
            clientCreatedAt: clientCreatedIso,
            serverReceivedAt: nowIso,
            idempotencyKey: idemKey,
            status: 'accepted',
          };
          existingOpByOpId.set(inp.operationId, syntheticOp);
          existingOpByIdem.set(idemKey, syntheticOp);
          existingRecByKey.set(recKey, {
            workspaceId,
            module: inp.module,
            recordId: inp.recordId,
            currentRevision: resultingRevision,
            ownerUid,
            data: cleanData,
            fieldRevisions: detection.updatedFieldRevisions,
            isDeleted,
            deletedAt,
            lastSeqNo: seqNo,
            lastOperationId: inp.operationId,
            updatedAt: nowIso,
          });
        }

        // 4. Bulk insert accepted sync_operations in ONE parameterized statement
        const mappedOpsBySlot = new Map<number, SyncOperationRecord>();
        if (acceptedOpMeta.length > 0) {
          const tOps = performance.now();
          const opValues: unknown[] = [];
          const opTuples: string[] = [];
          for (const item of acceptedOpMeta) {
            const b = opValues.length;
            opTuples.push(
              `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9}, $${b + 10}, $${b + 11}::jsonb, $${b + 12}::jsonb, $${b + 13}, $${b + 14}::timestamptz, $${b + 15}::timestamptz, $${b + 16}, 'accepted')`
            );
            opValues.push(
              workspaceId,
              item.input.operationId,
              item.seqNo,
              item.input.actorUid,
              item.input.actorName || '',
              item.input.module,
              item.input.recordId,
              item.input.opType,
              item.input.baseRevision,
              item.resultingRevision,
              JSON.stringify(item.cleanData),
              JSON.stringify(item.changedFields),
              item.input.schemaVersion ?? SYNC_SCHEMA_VERSION,
              item.clientCreatedIso,
              nowIso,
              item.idempotencyKey
            );
          }
          const opInsertRes = await tx.query<Record<string, unknown>>(
            `INSERT INTO sync_operations (
               workspace_id, operation_id, seq_no, actor_uid, actor_name,
               module, record_id, op_type, base_revision, resulting_revision,
               payload_json, changed_fields_json, schema_version,
               client_created_at, server_received_at, idempotency_key, status
             ) VALUES ${opTuples.join(', ')}
             RETURNING *`,
            opValues
          );
          queryCount += 1;
          timings.opsInsertMs = performance.now() - tOps;
          const byOpId = new Map<string, SyncOperationRecord>();
          for (const row of opInsertRes.rows) {
            const mapped = mapOperationRow(row);
            byOpId.set(mapped.operationId, mapped);
          }
          for (const item of acceptedOpMeta) {
            const mapped = byOpId.get(item.input.operationId);
            if (mapped) mappedOpsBySlot.set(item.slotIndex, mapped);
          }

          // 5. Bulk upsert sync_records (dedupe by PK keeping latest mutation in batch)
          const latestMetaByRecKey = new Map<string, (typeof acceptedOpMeta)[number]>();
          for (const item of acceptedOpMeta) {
            latestMetaByRecKey.set(`${item.input.module}::${item.input.recordId}`, item);
          }
          const tRecUpsert = performance.now();
          const recValues: unknown[] = [];
          const recTuples: string[] = [];
          for (const item of latestMetaByRecKey.values()) {
            const b = recValues.length;
            recTuples.push(
              `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}::jsonb, $${b + 7}::jsonb, $${b + 8}, $${b + 9}::timestamptz, $${b + 10}, $${b + 11}, $${b + 12}::timestamptz)`
            );
            recValues.push(
              workspaceId,
              item.input.module,
              item.input.recordId,
              item.resultingRevision,
              item.ownerUid,
              JSON.stringify(item.cleanData),
              JSON.stringify(item.updatedFieldRevisions),
              item.isDeleted,
              item.deletedAt,
              item.seqNo,
              item.input.operationId,
              nowIso
            );
          }
          const recUpsertRes = await tx.query<Record<string, unknown>>(
            `INSERT INTO sync_records (
               workspace_id, module, record_id, current_revision, owner_uid,
               data_json, field_revisions_json, is_deleted, deleted_at,
               last_seq_no, last_operation_id, updated_at
             ) VALUES ${recTuples.join(', ')}
             ON CONFLICT (workspace_id, module, record_id)
             DO UPDATE SET
               current_revision = EXCLUDED.current_revision,
               owner_uid = EXCLUDED.owner_uid,
               data_json = EXCLUDED.data_json,
               field_revisions_json = EXCLUDED.field_revisions_json,
               is_deleted = EXCLUDED.is_deleted,
               deleted_at = EXCLUDED.deleted_at,
               last_seq_no = EXCLUDED.last_seq_no,
               last_operation_id = EXCLUDED.last_operation_id,
               updated_at = EXCLUDED.updated_at
             RETURNING *`,
            recValues
          );
          queryCount += 1;
          timings.recordsUpsertMs = performance.now() - tRecUpsert;
          const upsertedByKey = new Map<string, SyncRecordHead>();
          for (const row of recUpsertRes.rows) {
            const mapped = mapRecordRow(row);
            upsertedByKey.set(`${mapped.module}::${mapped.recordId}`, mapped);
          }
          for (const item of acceptedOpMeta) {
            const recKey = `${item.input.module}::${item.input.recordId}`;
            const mappedRec =
              upsertedByKey.get(recKey)?.lastSeqNo === item.seqNo
                ? upsertedByKey.get(recKey)!
                : existingRecByKey.get(recKey)!;
            resultSlots[item.slotIndex] = {
              status: 'accepted',
              operation: mappedOpsBySlot.get(item.slotIndex)!,
              record: mappedRec,
              workspaceState: wsState,
              autoMergedFields: item.changedFields,
            };
          }
        }

        // 6. Bulk insert conflicts if any (deduping existing open conflicts by local_op_id)
        if (pendingConflicts.length > 0) {
          const tConf = performance.now();
          const opIdsToCheck = Array.from(new Set(pendingConflicts.map((c) => c.input.operationId)));
          const existingConfRes = await tx.query<Record<string, unknown>>(
            `SELECT * FROM sync_conflicts
             WHERE workspace_id = $1 AND status = 'open' AND local_op_id = ANY($2::text[])`,
            [workspaceId, opIdsToCheck]
          );
          queryCount += 1;
          const existingConfByKey = new Map<string, SyncConflictItem>();
          for (const row of existingConfRes.rows) {
            const mapped = mapConflictRow(row);
            existingConfByKey.set(`${mapped.module}::${mapped.recordId}::${mapped.localOpId}`, mapped);
          }

          const toInsert = pendingConflicts.filter(
            (c) => !existingConfByKey.has(`${c.input.module}::${c.input.recordId}::${c.input.operationId}`)
          );
          const confById = new Map<string, SyncConflictItem>();
          if (toInsert.length > 0) {
            const cValues: unknown[] = [];
            const cTuples: string[] = [];
            for (const c of toInsert) {
              const b = cValues.length;
              cTuples.push(
                `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}::jsonb, $${b + 7}::jsonb, $${b + 8}::jsonb, $${b + 9}::jsonb, $${b + 10}, $${b + 11}, $${b + 12}, $${b + 13}, 'open', $${b + 14}::timestamptz)`
              );
              cValues.push(
                c.conflictId,
                workspaceId,
                c.input.module,
                c.input.recordId,
                c.conflictType,
                JSON.stringify(c.baseData),
                JSON.stringify(c.localData),
                JSON.stringify(c.remoteData),
                JSON.stringify(c.conflictingFields),
                c.input.operationId,
                c.existingRec.lastOperationId || 'remote',
                c.input.actorUid,
                c.existingRec.ownerUid || '',
                nowIso
              );
            }
            const confRes = await tx.query<Record<string, unknown>>(
              `INSERT INTO sync_conflicts (
                 conflict_id, workspace_id, module, record_id, conflict_type,
                 base_json, local_json, remote_json, conflicting_fields_json,
                 local_op_id, remote_op_id, local_actor_uid, remote_actor_uid,
                 status, created_at
               ) VALUES ${cTuples.join(', ')}
               RETURNING *`,
              cValues
            );
            queryCount += 1;
            for (const row of confRes.rows) {
              const mapped = mapConflictRow(row);
              confById.set(mapped.conflictId, mapped);
            }
          }
          timings.conflictsInsertMs = performance.now() - tConf;
          for (const c of pendingConflicts) {
            const reused = existingConfByKey.get(
              `${c.input.module}::${c.input.recordId}::${c.input.operationId}`
            );
            resultSlots[c.slotIndex] = {
              status: 'conflict',
              conflict: reused ?? confById.get(c.conflictId)!,
              currentRecord: c.existingRec,
              workspaceState: wsState,
            };
          }
        }

        // 7. Single workspace state update advancing next_seq_no once for the entire batch
        let finalState = wsState;
        if (acceptedOpMeta.length > 0) {
          const tState = performance.now();
          const cappedArchiveDueIso = computeCappedArchiveDueIso(wsState.dirtySinceAt, nowEpoch);
          const wsUpdate = await tx.query<Record<string, unknown>>(
            `UPDATE sync_workspace_state
             SET next_seq_no = $2,
                 last_accepted_seq_no = $3,
                 last_accepted_change_at = $4::timestamptz,
                 dirty_since_at = COALESCE(dirty_since_at, $4::timestamptz),
                 archive_due_at = $5::timestamptz,
                 drive_sync_status = CASE
                   WHEN drive_sync_status IN ('syncing', 'needs_reconnect') THEN drive_sync_status
                   ELSE 'pending'
                 END,
                 updated_at = $4::timestamptz
             WHERE workspace_id = $1
             RETURNING *`,
            [workspaceId, nextSeqNo, lastAcceptedSeqNo, nowIso, cappedArchiveDueIso]
          );
          queryCount += 1;
          timings.stateUpdateMs = performance.now() - tState;
          finalState = mapWorkspaceStateRow(wsUpdate.rows[0]!);
        }

        const finalResults = resultSlots.map((slot) => ({
          ...slot!,
          workspaceState: finalState,
        }));
        timings.totalMs = performance.now() - batchStartedAt;
        return {
          results: finalResults,
          workspaceState: finalState,
          queryCount,
          timings,
        };
      });
    },

    async resolveConflict(params: {
      workspaceId: string;
      conflictId: string;
      resolvedByUid: string;
      resolvedByName?: string;
      strategy: 'keep_local' | 'keep_remote' | 'custom_merge' | 'restore_deleted';
      mergedData?: Record<string, unknown>;
    }): Promise<{
      conflict: SyncConflictItem;
      operation: SyncOperationRecord;
      record: SyncRecordHead;
      workspaceState: WorkspaceSyncStateRow;
    } | null> {
      const nowEpoch = nowMs();
      const nowIso = new Date(nowEpoch).toISOString();
      const archiveDueIso = new Date(nowEpoch + archiveInactivityMs).toISOString();

      return executor.transaction(async (tx) => {
        const wsState = await ensureWorkspaceStateTx(tx, params.workspaceId, true);
        const confRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM sync_conflicts
           WHERE workspace_id = $1 AND conflict_id = $2
           FOR UPDATE`,
          [params.workspaceId, params.conflictId]
        );
        if (confRes.rows.length === 0) return null;
        const conflict = mapConflictRow(confRes.rows[0]!);
        if (conflict.status === 'resolved') {
          const curRecRes = await tx.query<Record<string, unknown>>(
            `SELECT * FROM sync_records WHERE workspace_id = $1 AND module = $2 AND record_id = $3`,
            [params.workspaceId, conflict.module, conflict.recordId]
          );
          const curOpRes = await tx.query<Record<string, unknown>>(
            `SELECT * FROM sync_operations WHERE workspace_id = $1 AND operation_id = $2`,
            [params.workspaceId, curRecRes.rows[0]?.last_operation_id || '']
          );
          if (curRecRes.rows[0] && curOpRes.rows[0]) {
            return {
              conflict,
              operation: mapOperationRow(curOpRes.rows[0]),
              record: mapRecordRow(curRecRes.rows[0]),
              workspaceState: wsState,
            };
          }
        }

        const recRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM sync_records
           WHERE workspace_id = $1 AND module = $2 AND record_id = $3
           FOR UPDATE`,
          [params.workspaceId, conflict.module, conflict.recordId]
        );
        const existingRec = recRes.rows[0] ? mapRecordRow(recRes.rows[0]) : null;

        let finalData: Record<string, unknown>;
        let isDeleted = existingRec?.isDeleted ?? false;
        let deletedAt = existingRec?.deletedAt ?? null;

        if (params.strategy === 'keep_local') {
          finalData = { ...conflict.remoteData, ...conflict.localData };
          if (conflict.conflictType === 'delete_vs_edit' && conflict.localData.deletedAt) {
            isDeleted = true;
            deletedAt = String(conflict.localData.deletedAt);
          } else {
            isDeleted = false;
            deletedAt = null;
            delete finalData.deletedAt;
          }
        } else if (params.strategy === 'keep_remote') {
          finalData = { ...(existingRec?.data ?? conflict.remoteData) };
        } else if (params.strategy === 'restore_deleted') {
          finalData = {
            ...(existingRec?.data ?? conflict.remoteData),
            ...conflict.localData,
            ...(params.mergedData || {}),
          };
          delete finalData.deletedAt;
          isDeleted = false;
          deletedAt = null;
        } else {
          finalData = {
            ...(existingRec?.data ?? conflict.remoteData),
            ...(params.mergedData || {}),
          };
          if (!finalData.deletedAt && isDeleted && params.mergedData) {
            isDeleted = false;
            deletedAt = null;
          }
        }

        finalData.id = finalData.id ?? conflict.recordId;
        finalData.updatedAt = nowIso;

        const seqNo = wsState.nextSeqNo;
        const resultingRevision = (existingRec?.currentRevision ?? 1) + 1;
        const resolveOpId = `resolve_${conflict.conflictId}_${seqNo}`;
        const nextFieldRevs: Record<string, number> = { ...(existingRec?.fieldRevisions ?? {}) };
        for (const field of conflict.conflictingFields) {
          nextFieldRevs[field] = resultingRevision;
        }
        const ownerUid = extractOwnerUid(
          finalData,
          existingRec?.ownerUid ?? null,
          params.resolvedByUid
        );

        const opInsert = await tx.query<Record<string, unknown>>(
          `INSERT INTO sync_operations (
             workspace_id, operation_id, seq_no, actor_uid, actor_name,
             module, record_id, op_type, base_revision, resulting_revision,
             payload_json, changed_fields_json, schema_version,
             client_created_at, server_received_at, idempotency_key, status
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, 'conflict_resolve', $8, $9,
             $10::jsonb, $11::jsonb, $12,
             $13::timestamptz, $13::timestamptz, $2, 'accepted'
           ) RETURNING *`,
          [
            params.workspaceId,
            resolveOpId,
            seqNo,
            params.resolvedByUid,
            params.resolvedByName || '',
            conflict.module,
            conflict.recordId,
            existingRec?.currentRevision ?? 1,
            resultingRevision,
            JSON.stringify(finalData),
            JSON.stringify(conflict.conflictingFields),
            SYNC_SCHEMA_VERSION,
            nowIso,
          ]
        );

        const recUpsert = await tx.query<Record<string, unknown>>(
          `INSERT INTO sync_records (
             workspace_id, module, record_id, current_revision, owner_uid,
             data_json, field_revisions_json, is_deleted, deleted_at,
             last_seq_no, last_operation_id, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6::jsonb, $7::jsonb, $8, $9::timestamptz,
             $10, $11, $12::timestamptz
           )
           ON CONFLICT (workspace_id, module, record_id)
           DO UPDATE SET
             current_revision = EXCLUDED.current_revision,
             owner_uid = EXCLUDED.owner_uid,
             data_json = EXCLUDED.data_json,
             field_revisions_json = EXCLUDED.field_revisions_json,
             is_deleted = EXCLUDED.is_deleted,
             deleted_at = EXCLUDED.deleted_at,
             last_seq_no = EXCLUDED.last_seq_no,
             last_operation_id = EXCLUDED.last_operation_id,
             updated_at = EXCLUDED.updated_at
           RETURNING *`,
          [
            params.workspaceId,
            conflict.module,
            conflict.recordId,
            resultingRevision,
            ownerUid,
            JSON.stringify(finalData),
            JSON.stringify(nextFieldRevs),
            isDeleted,
            deletedAt,
            seqNo,
            resolveOpId,
            nowIso,
          ]
        );

        const confUpdate = await tx.query<Record<string, unknown>>(
          `UPDATE sync_conflicts
           SET status = 'resolved',
               resolution_json = $3::jsonb,
               resolved_by_uid = $4,
               resolved_at = $5::timestamptz
           WHERE workspace_id = $1 AND conflict_id = $2
           RETURNING *`,
          [
            params.workspaceId,
            params.conflictId,
            JSON.stringify({ strategy: params.strategy, data: finalData }),
            params.resolvedByUid,
            nowIso,
          ]
        );

        const cappedArchiveDueIso = computeCappedArchiveDueIso(wsState.dirtySinceAt, nowEpoch);
        const wsUpdate = await tx.query<Record<string, unknown>>(
          `UPDATE sync_workspace_state
           SET next_seq_no = $2,
               last_accepted_seq_no = $3,
               last_accepted_change_at = $4::timestamptz,
               dirty_since_at = COALESCE(dirty_since_at, $4::timestamptz),
               archive_due_at = $5::timestamptz,
               drive_sync_status = CASE
                 WHEN drive_sync_status IN ('syncing', 'needs_reconnect') THEN drive_sync_status
                 ELSE 'pending'
               END,
               updated_at = $4::timestamptz
           WHERE workspace_id = $1
           RETURNING *`,
          [params.workspaceId, seqNo + 1, seqNo, nowIso, cappedArchiveDueIso]
        );

        return {
          conflict: mapConflictRow(confUpdate.rows[0]!),
          operation: mapOperationRow(opInsert.rows[0]!),
          record: mapRecordRow(recUpsert.rows[0]!),
          workspaceState: mapWorkspaceStateRow(wsUpdate.rows[0]!),
        };
      });
    },

    async listOperationsSince(
      workspaceId: string,
      afterSeq: number,
      limit = 500
    ): Promise<SyncOperationRecord[]> {
      const bounded = Math.max(1, Math.min(2000, Math.round(limit)));
      const res = await executor.query<Record<string, unknown>>(
        `SELECT * FROM sync_operations
         WHERE workspace_id = $1 AND seq_no > $2
         ORDER BY seq_no ASC
         LIMIT $3`,
        [workspaceId, Math.max(0, Math.floor(afterSeq)), bounded]
      );
      return res.rows.map(mapOperationRow);
    },

    async listRecordsSince(
      workspaceId: string,
      afterSeq: number
    ): Promise<SyncRecordHead[]> {
      const res = await executor.query<Record<string, unknown>>(
        `SELECT * FROM sync_records
         WHERE workspace_id = $1 AND last_seq_no > $2
         ORDER BY last_seq_no ASC`,
        [workspaceId, Math.max(0, Math.floor(afterSeq))]
      );
      return res.rows.map(mapRecordRow);
    },

    async getRecordByKey(
      workspaceId: string,
      module: string,
      recordId: string
    ): Promise<SyncRecordHead | null> {
      const res = await executor.query<Record<string, unknown>>(
        `SELECT * FROM sync_records
         WHERE workspace_id = $1 AND module = $2 AND record_id = $3
         LIMIT 1`,
        [workspaceId, module, recordId]
      );
      return res.rows[0] ? mapRecordRow(res.rows[0]) : null;
    },

    async getRecordsByKeys(
      workspaceId: string,
      keys: ReadonlyArray<{ module: string; recordId: string }>
    ): Promise<SyncRecordHead[]> {
      if (keys.length === 0) return [];
      const seen = new Set<string>();
      const modules: string[] = [];
      const recordIds: string[] = [];
      for (const k of keys) {
        const sig = `${k.module}::${k.recordId}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        modules.push(k.module);
        recordIds.push(k.recordId);
      }
      const res = await executor.query<Record<string, unknown>>(
        `SELECT r.*
         FROM sync_records r
         INNER JOIN unnest($2::text[], $3::text[]) AS k(module, record_id)
           ON r.module = k.module AND r.record_id = k.record_id
         WHERE r.workspace_id = $1`,
        [workspaceId, modules, recordIds]
      );
      return res.rows.map(mapRecordRow);
    },

    async getLatestWorkspaceSettingsRecord(
      workspaceId: string
    ): Promise<SyncRecordHead | null> {
      const res = await executor.query<Record<string, unknown>>(
        `SELECT * FROM sync_records
         WHERE workspace_id = $1 AND module = 'workspace' AND is_deleted = FALSE
         ORDER BY last_seq_no DESC
         LIMIT 1`,
        [workspaceId]
      );
      return res.rows[0] ? mapRecordRow(res.rows[0]) : null;
    },

    async findCompaniesByNormalizedNames(
      workspaceId: string,
      normalizedNames: ReadonlyArray<string>
    ): Promise<SyncRecordHead[]> {
      const unique = Array.from(
        new Set(normalizedNames.map((n) => n.trim().replace(/\s+/g, ' ').toLowerCase()).filter(Boolean))
      );
      if (unique.length === 0) return [];
      const res = await executor.query<Record<string, unknown>>(
        `SELECT * FROM sync_records
         WHERE workspace_id = $1
           AND module = 'companies'
           AND is_deleted = FALSE
           AND LOWER(TRIM(regexp_replace(COALESCE(data_json->>'name', ''), '\\s+', ' ', 'g'))) = ANY($2::text[])`,
        [workspaceId, unique]
      );
      return res.rows.map(mapRecordRow);
    },

    async findContactsByEmailsAndPhones(
      workspaceId: string,
      normalizedEmails: ReadonlyArray<string>,
      phoneKeys: ReadonlyArray<string>
    ): Promise<SyncRecordHead[]> {
      const emails = Array.from(
        new Set(normalizedEmails.map((e) => e.trim().toLowerCase()).filter(Boolean))
      );
      const phones = Array.from(new Set(phoneKeys.map((p) => p.replace(/\D/g, '')).filter((p) => p.length >= 8)));
      if (emails.length === 0 && phones.length === 0) return [];
      const res = await executor.query<Record<string, unknown>>(
        `SELECT * FROM sync_records
         WHERE workspace_id = $1
           AND module = 'contacts'
           AND is_deleted = FALSE
           AND (
             (array_length($2::text[], 1) IS NOT NULL AND LOWER(TRIM(COALESCE(data_json->>'email', ''))) = ANY($2::text[]))
             OR
             (array_length($3::text[], 1) IS NOT NULL AND LENGTH(regexp_replace(COALESCE(data_json->>'phone', ''), '\\D', '', 'g')) >= 8 AND RIGHT(regexp_replace(COALESCE(data_json->>'phone', ''), '\\D', '', 'g'), 8) = ANY($3::text[]))
           )`,
        [workspaceId, emails, phones]
      );
      return res.rows.map(mapRecordRow);
    },

    async listAllTemporaryRecordsUpToWatermark(
      workspaceId: string,
      watermarkSeq: number
    ): Promise<SyncRecordHead[]> {
      const res = await executor.query<Record<string, unknown>>(
        `SELECT * FROM sync_records
         WHERE workspace_id = $1 AND last_seq_no <= $2
         ORDER BY last_seq_no ASC`,
        [workspaceId, watermarkSeq]
      );
      return res.rows.map(mapRecordRow);
    },

    async listOpenConflicts(workspaceId: string): Promise<SyncConflictItem[]> {
      const res = await executor.query<Record<string, unknown>>(
        `SELECT * FROM sync_conflicts
         WHERE workspace_id = $1 AND status = 'open'
         ORDER BY created_at DESC`,
        [workspaceId]
      );
      return res.rows.map(mapConflictRow);
    },

    async getConflictById(
      workspaceId: string,
      conflictId: string
    ): Promise<SyncConflictItem | null> {
      const res = await executor.query<Record<string, unknown>>(
        `SELECT * FROM sync_conflicts
         WHERE workspace_id = $1 AND conflict_id = $2
         LIMIT 1`,
        [workspaceId, conflictId]
      );
      return res.rows[0] ? mapConflictRow(res.rows[0]) : null;
    },

    async getWorkspaceStatusSummary(workspaceId: string): Promise<WorkspaceSyncStatusSummary> {
      const [state, opsCountRes, recsCountRes, confCountRes] = await Promise.all([
        this.getWorkspaceState(workspaceId),
        executor.query<{ cnt: string | number }>(
          'SELECT COUNT(*) AS cnt FROM sync_operations WHERE workspace_id = $1',
          [workspaceId]
        ),
        executor.query<{ cnt: string | number }>(
          'SELECT COUNT(*) AS cnt FROM sync_records WHERE workspace_id = $1',
          [workspaceId]
        ),
        executor.query<{ cnt: string | number }>(
          "SELECT COUNT(*) AS cnt FROM sync_conflicts WHERE workspace_id = $1 AND status = 'open'",
          [workspaceId]
        ),
      ]);

      const now = nowMs();
      const dueMs = state.archiveDueAt ? Date.parse(state.archiveDueAt) : NaN;
      const msUntilArchival = Number.isFinite(dueMs) ? Math.max(0, dueMs - now) : null;

      return {
        workspaceId,
        state,
        pendingTemporaryOpsCount: Number(opsCountRes.rows[0]?.cnt ?? 0),
        pendingTemporaryRecordsCount: Number(recsCountRes.rows[0]?.cnt ?? 0),
        openConflictCount: Number(confCountRes.rows[0]?.cnt ?? 0),
        inactivityThresholdMs: archiveInactivityMs,
        maxDirtyAgeMs,
        drivePersistenceIdleMinutes: Math.max(1, Math.round(archiveInactivityMs / 60_000)),
        msUntilArchival,
      };
    },

    async isStage2Workspace(workspaceId: string): Promise<boolean> {
      const res = await executor.query<{ is_s2: boolean }>(
        `SELECT (
           EXISTS (
             SELECT 1 FROM workspace_drive_connections c
             WHERE c.workspace_id = $1
               AND (
                 c.connection_status IN ('ready', 'connected', 'provisioning', 'needs_reconnect', 'provisioning_failed')
                 OR c.workspace_root_folder_id IS NOT NULL
               )
           )
           OR EXISTS (
             SELECT 1 FROM workspace_drive_collection_sync s
             WHERE s.workspace_id = $1
           )
         ) AS is_s2`,
        [workspaceId]
      );
      return Boolean(res.rows[0]?.is_s2);
    },

    async getLatestVerifiedArchiveSummary(workspaceId: string): Promise<{
      archiveId: string;
      manifestVersion: number;
      watermarkSeq: number;
      opCount: number;
      recordCount: number;
      tombstoneCount: number;
      manifestSha256: string | null;
      provider: string;
      status: string;
      verifiedAt: string | null;
      cleanedAt: string | null;
    } | null> {
      const res = await executor.query<Record<string, unknown>>(
        `SELECT archive_id, manifest_version, watermark_seq, op_count, record_count,
                tombstone_count, manifest_sha256, provider, status, verified_at, cleaned_at
         FROM sync_archives
         WHERE workspace_id = $1 AND status = 'verified'
         ORDER BY manifest_version DESC, watermark_seq DESC
         LIMIT 1`,
        [workspaceId]
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        archiveId: String(row.archive_id),
        manifestVersion: Number(row.manifest_version ?? 0),
        watermarkSeq: Number(row.watermark_seq ?? 0),
        opCount: Number(row.op_count ?? 0),
        recordCount: Number(row.record_count ?? 0),
        tombstoneCount: Number(row.tombstone_count ?? 0),
        manifestSha256: row.manifest_sha256 ? String(row.manifest_sha256) : null,
        provider: String(row.provider || 'google-drive'),
        status: String(row.status || 'verified'),
        verifiedAt: toIsoStringOrNull(row.verified_at),
        cleanedAt: toIsoStringOrNull(row.cleaned_at),
      };
    },

    async restoreMissingRecordFromDrive(params: {
      workspaceId: string;
      module: string;
      recordId: string;
      ownerUid: string;
      revision: number;
      data: Record<string, unknown>;
      actorUid: string;
      actorName?: string;
      updatedAtIso?: string;
      isDeleted?: boolean;
      deletedAtIso?: string | null;
      driveSyncStatus?: 'pending' | 'synced';
    }): Promise<{ restored: boolean; seqNo?: number }> {
      const nowIso = new Date(nowMs()).toISOString();
      const targetRev = Math.max(1, Math.floor(Number(params.revision) || 1));
      const opId = `drive_restore_${params.workspaceId}_${params.module}_${params.recordId}_r${targetRev}`;
      const updatedIso = params.updatedAtIso || nowIso;
      const actorLabel = params.actorName || 'Google Drive Pull';
      const driveSyncStatus: 'pending' | 'synced' =
        params.driveSyncStatus === 'pending' ? 'pending' : 'synced';
      const driveVerifiedAt: string | null = driveSyncStatus === 'synced' ? nowIso : null;
      const payloadData: Record<string, unknown> = { ...(params.data || {}) };
      if (!('id' in payloadData) || !payloadData.id) {
        payloadData.id = params.recordId;
      }
      const isDel = Boolean(params.isDeleted);
      const delIso = isDel ? (params.deletedAtIso ?? updatedIso) : null;
      if (isDel && !('deletedAt' in payloadData)) {
        payloadData.deletedAt = delIso;
      } else if (!isDel && payloadData.deletedAt === null) {
        delete payloadData.deletedAt;
      }

      return executor.transaction(async (tx) => {
        const wsState = await ensureWorkspaceStateTx(tx, params.workspaceId, true);
        const existing = await tx.query<{ record_id: string }>(
          `SELECT record_id FROM sync_records
           WHERE workspace_id = $1 AND module = $2 AND record_id = $3
           LIMIT 1`,
          [params.workspaceId, params.module, params.recordId]
        );
        if (existing.rows.length > 0) {
          return { restored: false };
        }

        const seqNo = wsState.nextSeqNo;
        const fieldRevisions: Record<string, number> = {};
        for (const k of Object.keys(payloadData)) {
          fieldRevisions[k] = targetRev;
        }

        await tx.query(
          `INSERT INTO sync_operations (
             workspace_id, operation_id, seq_no, actor_uid, actor_name,
             module, record_id, op_type, base_revision, resulting_revision,
             payload_json, changed_fields_json, schema_version,
             client_created_at, server_received_at, idempotency_key, status,
             drive_sync_status, drive_verified_at
           ) VALUES (
             $1, $2, $3, $4, $15,
             $5, $6, $7, $8, $9,
             $10::jsonb, $11::jsonb, $12,
             $13::timestamptz, $14::timestamptz, $2, 'accepted',
             $16, $17::timestamptz
           ) ON CONFLICT (workspace_id, operation_id) DO NOTHING`,
          [
            params.workspaceId,
            opId,
            seqNo,
            params.actorUid,
            params.module,
            params.recordId,
            isDel ? 'delete' : 'create',
            Math.max(0, targetRev - 1),
            targetRev,
            JSON.stringify(payloadData),
            JSON.stringify(Object.keys(payloadData)),
            SYNC_SCHEMA_VERSION,
            updatedIso,
            nowIso,
            actorLabel,
            driveSyncStatus,
            driveVerifiedAt,
          ]
        );

        await tx.query(
          `INSERT INTO sync_records (
             workspace_id, module, record_id, current_revision, owner_uid,
             data_json, field_revisions_json, is_deleted, deleted_at,
             last_seq_no, last_operation_id, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6::jsonb, $7::jsonb, $8, $9::timestamptz,
             $10, $11, $12::timestamptz
           ) ON CONFLICT (workspace_id, module, record_id) DO NOTHING`,
          [
            params.workspaceId,
            params.module,
            params.recordId,
            targetRev,
            params.ownerUid || null,
            JSON.stringify(payloadData),
            JSON.stringify(fieldRevisions),
            isDel,
            delIso,
            seqNo,
            opId,
            updatedIso,
          ]
        );

        if (driveSyncStatus === 'pending') {
          await tx.query(
            `UPDATE sync_workspace_state
             SET next_seq_no = GREATEST(next_seq_no, $2 + 1),
                 last_accepted_seq_no = GREATEST(last_accepted_seq_no, $2),
                 drive_sync_status = CASE
                   WHEN drive_sync_status IN ('syncing', 'needs_reconnect') THEN drive_sync_status
                   ELSE 'pending'
                 END,
                 updated_at = $3::timestamptz
             WHERE workspace_id = $1`,
            [params.workspaceId, seqNo, nowIso]
          );
        } else {
          await tx.query(
            `UPDATE sync_workspace_state
             SET next_seq_no = GREATEST(next_seq_no, $2 + 1),
                 last_accepted_seq_no = GREATEST(last_accepted_seq_no, $2),
                 updated_at = $3::timestamptz
             WHERE workspace_id = $1`,
            [params.workspaceId, seqNo, nowIso]
          );
        }

        return { restored: true, seqNo };
      });
    },

    async recordDrivePullConflict(params: {
      workspaceId: string;
      module: string;
      recordId: string;
      driveRevision: number;
      driveData: Record<string, unknown>;
      driveOwnerUid: string;
      pgData: Record<string, unknown>;
      pgOpId: string;
      pgOwnerUid: string;
      isDeleteConflict?: boolean;
      conflictingFields?: string[];
    }): Promise<{ created: boolean; conflict: SyncConflictItem }> {
      const nowIso = new Date(nowMs()).toISOString();
      const driveOpId = `drive_pull_${params.workspaceId}_${params.module}_${params.recordId}_r${Math.max(1, params.driveRevision)}`;
      const conflictType: SyncConflictType = params.isDeleteConflict ? 'delete_vs_edit' : 'same_field';

      const computedFields =
        params.conflictingFields && params.conflictingFields.length > 0
          ? params.conflictingFields
          : Array.from(
              new Set([
                ...Object.keys(params.driveData || {}),
                ...Object.keys(params.pgData || {}),
              ])
            ).filter(
              (k) =>
                JSON.stringify(params.driveData?.[k] ?? null) !==
                JSON.stringify(params.pgData?.[k] ?? null)
            );

      return executor.transaction(async (tx) => {
        const existingRes = await tx.query<Record<string, unknown>>(
          `SELECT * FROM sync_conflicts
           WHERE workspace_id = $1
             AND module = $2
             AND record_id = $3
             AND local_op_id = $4
             AND status = 'open'
           LIMIT 1`,
          [params.workspaceId, params.module, params.recordId, driveOpId]
        );
        if (existingRes.rows.length > 0) {
          return { created: false, conflict: mapConflictRow(existingRes.rows[0]!) };
        }

        const conflictId = `conf_dp_${crypto.randomBytes(8).toString('hex')}`;
        const inserted = await tx.query<Record<string, unknown>>(
          `INSERT INTO sync_conflicts (
             conflict_id, workspace_id, module, record_id, conflict_type,
             base_json, local_json, remote_json, conflicting_fields_json,
             local_op_id, remote_op_id, local_actor_uid, remote_actor_uid,
             status, created_at
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb,
             $10, $11, $12, $13,
             'open', $14::timestamptz
           ) RETURNING *`,
          [
            conflictId,
            params.workspaceId,
            params.module,
            params.recordId,
            conflictType,
            JSON.stringify({}),
            JSON.stringify(params.driveData || {}),
            JSON.stringify(params.pgData || {}),
            JSON.stringify(computedFields),
            driveOpId,
            params.pgOpId || 'pg_current',
            params.driveOwnerUid || '',
            params.pgOwnerUid || '',
            nowIso,
          ]
        );
        return { created: true, conflict: mapConflictRow(inserted.rows[0]!) };
      });
    },

    async recordDrivePullAuditStart(params: {
      pullId: string;
      workspaceId: string;
      actorUid: string;
      actorRole: string;
      applyMode: string;
    }): Promise<void> {
      const nowIso = new Date(nowMs()).toISOString();
      await executor.query(
        `INSERT INTO drive_pull_audits (
           pull_id, workspace_id, actor_uid, actor_role, apply_mode, status, started_at
         ) VALUES ($1, $2, $3, $4, $5, 'running', $6::timestamptz)
         ON CONFLICT (pull_id) DO NOTHING`,
        [params.pullId, params.workspaceId, params.actorUid, params.actorRole, params.applyMode, nowIso]
      );
    },

    async completeDrivePullAudit(params: {
      pullId: string;
      status: 'completed' | 'completed_with_errors' | 'failed';
      collectionsChecked: number;
      restoredCount: number;
      skippedIdenticalCount: number;
      preservedPgCount: number;
      conflictCount: number;
      tombstonesPreservedCount: number;
      errorCount: number;
      stage1FallbackUsed: boolean;
      details: Record<string, unknown>;
      errorMessage?: string | null;
    }): Promise<void> {
      const nowIso = new Date(nowMs()).toISOString();
      await executor.query(
        `UPDATE drive_pull_audits
         SET status = $2,
             collections_checked = $3,
             restored_count = $4,
             skipped_identical_count = $5,
             preserved_pg_count = $6,
             conflict_count = $7,
             tombstones_preserved_count = $8,
             error_count = $9,
             stage1_fallback_used = $10,
             details_json = $11::jsonb,
             error_message = $12,
             completed_at = $13::timestamptz
         WHERE pull_id = $1`,
        [
          params.pullId,
          params.status,
          params.collectionsChecked,
          params.restoredCount,
          params.skippedIdenticalCount,
          params.preservedPgCount,
          params.conflictCount,
          params.tombstonesPreservedCount,
          params.errorCount,
          params.stage1FallbackUsed,
          JSON.stringify(params.details || {}),
          params.errorMessage ?? null,
          nowIso,
        ]
      );
    },

    async listWorkspacesDueForArchival(limit = 25): Promise<string[]> {
      const nowEpoch = nowMs();
      const nowIso = new Date(nowEpoch).toISOString();
      const dirtyCutoffIso = new Date(nowEpoch - maxDirtyAgeMs).toISOString();
      const res = await executor.query<{ workspace_id: string }>(
        `SELECT s.workspace_id FROM sync_workspace_state s
         WHERE (
           (s.archive_due_at IS NOT NULL AND s.archive_due_at <= $1::timestamptz)
           OR (s.dirty_since_at IS NOT NULL AND s.dirty_since_at <= $2::timestamptz)
         )
         AND s.archival_status NOT IN ('archiving', 'verifying')
         AND NOT EXISTS (
           SELECT 1 FROM workspace_drive_connections c
           WHERE c.workspace_id = s.workspace_id
             AND (
               c.connection_status IN ('ready', 'connected', 'provisioning', 'needs_reconnect', 'provisioning_failed')
               OR c.workspace_root_folder_id IS NOT NULL
             )
         )
         AND NOT EXISTS (
           SELECT 1 FROM workspace_drive_collection_sync cs
           WHERE cs.workspace_id = s.workspace_id
         )
         ORDER BY COALESCE(s.archive_due_at, s.dirty_since_at) ASC
         LIMIT $3`,
        [nowIso, dirtyCutoffIso, Math.max(1, Math.min(100, limit))]
      );
      return res.rows.map((r) => String(r.workspace_id));
    },

    async beginArchivalAttempt(params: {
      workspaceId: string;
      provider: string;
      forceManual?: boolean;
    }): Promise<
      | {
          proceed: true;
          archiveId: string;
          manifestVersion: number;
          watermarkSeq: number;
          state: WorkspaceSyncStateRow;
        }
      | {
          proceed: false;
          reason: 'activity_resumed' | 'already_archiving' | 'nothing_to_archive';
          state: WorkspaceSyncStateRow;
        }
    > {
      const nowEpoch = nowMs();
      const nowIso = new Date(nowEpoch).toISOString();

      return executor.transaction(async (tx) => {
        const wsState = await ensureWorkspaceStateTx(tx, params.workspaceId, true);
        if (wsState.archivalStatus === 'archiving' || wsState.archivalStatus === 'verifying') {
          return { proceed: false, reason: 'already_archiving', state: wsState };
        }
        if (!params.forceManual) {
          const dirtyMs = wsState.dirtySinceAt ? Date.parse(wsState.dirtySinceAt) : NaN;
          const exceededMaxDirtyAge =
            Number.isFinite(dirtyMs) && nowEpoch - dirtyMs >= maxDirtyAgeMs;
          if (!exceededMaxDirtyAge) {
            if (!wsState.archiveDueAt) {
              return { proceed: false, reason: 'nothing_to_archive', state: wsState };
            }
            const dueMs = Date.parse(wsState.archiveDueAt);
            if (Number.isFinite(dueMs) && nowEpoch < dueMs) {
              return { proceed: false, reason: 'activity_resumed', state: wsState };
            }
          }
        }

        const watermarkSeq = wsState.lastAcceptedSeqNo;
        const opsCheck = await tx.query<{ cnt: string | number }>(
          'SELECT COUNT(*) AS cnt FROM sync_operations WHERE workspace_id = $1 AND seq_no <= $2',
          [params.workspaceId, watermarkSeq]
        );
        const recsCheck = await tx.query<{ cnt: string | number }>(
          'SELECT COUNT(*) AS cnt FROM sync_records WHERE workspace_id = $1 AND last_seq_no <= $2',
          [params.workspaceId, watermarkSeq]
        );
        const hasPendingTemp =
          Number(opsCheck.rows[0]?.cnt ?? 0) > 0 || Number(recsCheck.rows[0]?.cnt ?? 0) > 0;
        const hasUnarchivedSeq = watermarkSeq > wsState.lastVerifiedSeqWatermark;

        if (!hasPendingTemp && !hasUnarchivedSeq && !params.forceManual) {
          return { proceed: false, reason: 'nothing_to_archive', state: wsState };
        }

        const manifestVersion = wsState.lastVerifiedManifestVersion + 1;
        // Reuse existing non-verified archive record for idempotent retry at the same version/watermark
        const reusableRes = await tx.query<Record<string, unknown>>(
          `SELECT archive_id, attempt_count FROM sync_archives
           WHERE workspace_id = $1
             AND manifest_version = $2
             AND watermark_seq = $3
             AND status IN ('building', 'uploaded', 'failed')
           ORDER BY created_at DESC
           LIMIT 1`,
          [params.workspaceId, manifestVersion, watermarkSeq]
        );

        let archiveId: string;
        if (reusableRes.rows.length > 0) {
          archiveId = String(reusableRes.rows[0]!.archive_id);
          await tx.query(
            `UPDATE sync_archives
             SET provider = $2,
                 status = 'building',
                 attempt_count = attempt_count + 1,
                 last_error = NULL,
                 updated_at = $3::timestamptz
             WHERE archive_id = $1`,
            [archiveId, params.provider, nowIso]
          );
        } else {
          archiveId = `arch_v${manifestVersion}_${watermarkSeq}_${crypto.randomBytes(6).toString('hex')}`;
          await tx.query(
            `INSERT INTO sync_archives (
               archive_id, workspace_id, provider, manifest_version, watermark_seq,
               schema_version, status, attempt_count, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5,
               $6, 'building', 1, $7::timestamptz, $7::timestamptz
             )`,
            [
              archiveId,
              params.workspaceId,
              params.provider,
              manifestVersion,
              watermarkSeq,
              SYNC_SCHEMA_VERSION,
              nowIso,
            ]
          );
        }

        const updatedStateRes = await tx.query<Record<string, unknown>>(
          `UPDATE sync_workspace_state
           SET archival_status = 'archiving',
               active_archive_id = $2,
               active_archive_watermark = $3,
               current_sync_stage = 'preparing',
               current_sync_op_id = $2,
               last_error = NULL,
               updated_at = $4::timestamptz
           WHERE workspace_id = $1
           RETURNING *`,
          [params.workspaceId, archiveId, watermarkSeq, nowIso]
        );

        return {
          proceed: true,
          archiveId,
          manifestVersion,
          watermarkSeq,
          state: mapWorkspaceStateRow(updatedStateRes.rows[0]!),
        };
      });
    },

    async setArchivalStage(params: {
      workspaceId: string;
      archiveId: string;
      archivalStatus: ArchivalStatus;
      archiveStatus?: 'building' | 'uploaded' | 'verifying' | 'failed';
      syncStage?: string | null;
      errorMessage?: string | null;
      retryDelayMs?: number;
    }): Promise<WorkspaceSyncStateRow> {
      const nowEpoch = nowMs();
      const nowIso = new Date(nowEpoch).toISOString();
      const retryDueIso =
        typeof params.retryDelayMs === 'number' && params.retryDelayMs > 0
          ? new Date(nowEpoch + params.retryDelayMs).toISOString()
          : null;

      return executor.transaction(async (tx) => {
        if (params.archiveStatus) {
          await tx.query(
            `UPDATE sync_archives
             SET status = $2,
                 last_error = $3,
                 updated_at = $4::timestamptz
             WHERE archive_id = $1`,
            [params.archiveId, params.archiveStatus, params.errorMessage ?? null, nowIso]
          );
        }
        const wsRes = await tx.query<Record<string, unknown>>(
          `UPDATE sync_workspace_state
           SET archival_status = $2,
               last_error = $3,
               active_archive_id = CASE WHEN $2 IN ('error', 'auth_expired', 'idle') THEN NULL ELSE active_archive_id END,
               active_archive_watermark = CASE WHEN $2 IN ('error', 'auth_expired', 'idle') THEN NULL ELSE active_archive_watermark END,
               current_sync_stage = CASE
                 WHEN $2 IN ('error', 'auth_expired', 'idle') THEN NULL
                 WHEN $6::text IS NOT NULL THEN $6::text
                 ELSE current_sync_stage
               END,
               current_sync_op_id = CASE WHEN $2 IN ('error', 'auth_expired', 'idle') THEN NULL ELSE current_sync_op_id END,
               archive_due_at = CASE
                 WHEN $5::timestamptz IS NOT NULL AND (archive_due_at IS NULL OR archive_due_at < $5::timestamptz)
                   THEN $5::timestamptz
                 ELSE archive_due_at
               END,
               updated_at = $4::timestamptz
           WHERE workspace_id = $1
           RETURNING *`,
          [
            params.workspaceId,
            params.archivalStatus,
            params.errorMessage ?? null,
            nowIso,
            retryDueIso,
            params.syncStage ?? null,
          ]
        );
        return mapWorkspaceStateRow(wsRes.rows[0]!);
      });
    },

    async markArchiveVerifiedAndCleanup(params: {
      workspaceId: string;
      archiveId: string;
      provider: string;
      manifestVersion: number;
      watermarkSeq: number;
      manifestPath: string;
      manifestSha256: string;
      checksums: Record<string, string>;
      driveFiles: string[];
      opCount: number;
      recordCount: number;
      tombstoneCount: number;
      isFullSnapshot?: boolean;
      moduleChecksums?: Record<string, string>;
    }): Promise<{
      deletedOpsCount: number;
      deletedRecordsCount: number;
      workspaceState: WorkspaceSyncStateRow;
    }> {
      const nowIso = new Date(nowMs()).toISOString();

      return executor.transaction(async (tx) => {
        const s2Guard = await tx.query<{ is_s2: boolean }>(
          `SELECT (
             EXISTS (
               SELECT 1 FROM workspace_drive_connections c
               WHERE c.workspace_id = $1
                 AND (
                   c.connection_status IN ('ready', 'connected', 'provisioning', 'needs_reconnect', 'provisioning_failed')
                   OR c.workspace_root_folder_id IS NOT NULL
                 )
             )
             OR EXISTS (
               SELECT 1 FROM workspace_drive_collection_sync s
               WHERE s.workspace_id = $1
             )
           ) AS is_s2`,
          [params.workspaceId]
        );
        if (s2Guard.rows[0]?.is_s2) {
          throw new Error(
            'STAGE2_WORKSPACE_PROTECTED: Stage 1 archival cannot delete sync_records or sync_operations for a Stage 2 workspace.'
          );
        }

        const wsState = await ensureWorkspaceStateTx(tx, params.workspaceId, true);

        await tx.query(
          `UPDATE sync_archives
           SET status = 'verified',
               manifest_sha256 = $2,
               checksums_json = $3::jsonb,
               drive_files_json = $4::jsonb,
               op_count = $5,
               record_count = $6,
               tombstone_count = $7,
               last_error = NULL,
               verified_at = $8::timestamptz,
               cleaned_at = $8::timestamptz,
               updated_at = $8::timestamptz
           WHERE archive_id = $1`,
          [
            params.archiveId,
            params.manifestSha256,
            JSON.stringify(params.checksums),
            JSON.stringify(params.driveFiles),
            params.opCount,
            params.recordCount,
            params.tombstoneCount,
            nowIso,
          ]
        );

        // Delete ONLY temporary operations safely captured inside watermarkSeq
        const delOps = await tx.query(
          `DELETE FROM sync_operations
           WHERE workspace_id = $1 AND seq_no <= $2`,
          [params.workspaceId, params.watermarkSeq]
        );

        // Delete ONLY temporary records untouched after watermarkSeq AND not referenced by open conflicts
        const delRecs = await tx.query(
          `DELETE FROM sync_records r
           WHERE r.workspace_id = $1
             AND r.last_seq_no <= $2
             AND NOT EXISTS (
               SELECT 1 FROM sync_conflicts c
               WHERE c.workspace_id = r.workspace_id
                 AND c.module = r.module
                 AND c.record_id = r.record_id
                 AND c.status = 'open'
             )`,
          [params.workspaceId, params.watermarkSeq]
        );

        // Preserve archive_due_at and dirty_since_at if new writes arrived while archival was running
        const hasNewerWrites = wsState.lastAcceptedSeqNo > params.watermarkSeq;
        const nextModuleChecksums = params.moduleChecksums
          ? { ...wsState.lastModuleChecksums, ...params.moduleChecksums }
          : wsState.lastModuleChecksums;
        const isFull = Boolean(params.isFullSnapshot);

        const wsUpdate = await tx.query<Record<string, unknown>>(
          `UPDATE sync_workspace_state
           SET archival_status = 'idle',
               active_archive_id = NULL,
               active_archive_watermark = NULL,
               current_sync_stage = NULL,
               current_sync_op_id = NULL,
               last_verified_archive_id = $2,
               last_verified_manifest_version = $3,
               last_verified_seq_watermark = $4,
               last_verified_drive_provider = $5,
               last_verified_drive_path = $6,
               last_verified_manifest_sha256 = $7,
               last_verified_at = $8::timestamptz,
               verified_sync_count = verified_sync_count + 1,
               last_full_snapshot_version = CASE WHEN $10 THEN $3 ELSE last_full_snapshot_version END,
               last_full_snapshot_at = CASE WHEN $10 THEN $8::timestamptz ELSE last_full_snapshot_at END,
               last_module_checksums_json = $11::jsonb,
               last_error = NULL,
               archive_due_at = CASE WHEN $9 THEN archive_due_at ELSE NULL END,
               dirty_since_at = CASE WHEN $9 THEN COALESCE(dirty_since_at, $8::timestamptz) ELSE NULL END,
               updated_at = $8::timestamptz
           WHERE workspace_id = $1
           RETURNING *`,
          [
            params.workspaceId,
            params.archiveId,
            params.manifestVersion,
            params.watermarkSeq,
            params.provider,
            params.manifestPath,
            params.manifestSha256,
            nowIso,
            hasNewerWrites,
            isFull,
            JSON.stringify(nextModuleChecksums),
          ]
        );

        return {
          deletedOpsCount: delOps.rowCount,
          deletedRecordsCount: delRecs.rowCount,
          workspaceState: mapWorkspaceStateRow(wsUpdate.rows[0]!),
        };
      });
    },

    async updateConsumerCursor(params: {
      workspaceId: string;
      consumerId: string;
      userUid: string;
      lastAckedSeq: number;
    }): Promise<void> {
      const nowIso = new Date(nowMs()).toISOString();
      await executor.query(
        `INSERT INTO sync_consumer_cursors (workspace_id, consumer_id, user_uid, last_acked_seq, last_seen_at)
         VALUES ($1, $2, $3, $4, $5::timestamptz)
         ON CONFLICT (workspace_id, consumer_id)
         DO UPDATE SET
           last_acked_seq = GREATEST(sync_consumer_cursors.last_acked_seq, EXCLUDED.last_acked_seq),
           last_seen_at = EXCLUDED.last_seen_at`,
        [params.workspaceId, params.consumerId, params.userUid, Math.max(0, params.lastAckedSeq), nowIso]
      );
    },

    async issueSseTicket(params: {
      workspaceId: string;
      userUid: string;
      role: string;
      isMaster: boolean;
      ttlMs?: number;
    }): Promise<IssuedSseTicket> {
      const ticket = `vsse_${crypto.randomBytes(24).toString('base64url')}`;
      const ticketHash = crypto.createHash('sha256').update(ticket).digest('hex');
      const nowEpoch = nowMs();
      const nowIso = new Date(nowEpoch).toISOString();
      const ttl = Math.max(10_000, Math.min(300_000, params.ttlMs ?? 60_000));
      const expiresIso = new Date(nowEpoch + ttl).toISOString();

      await executor.query(
        `DELETE FROM sync_sse_tickets WHERE expires_at < $1::timestamptz`,
        [nowIso]
      );
      await executor.query(
        `INSERT INTO sync_sse_tickets (ticket_hash, workspace_id, user_uid, role, is_master, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz)`,
        [ticketHash, params.workspaceId, params.userUid, params.role, params.isMaster, expiresIso, nowIso]
      );

      return {
        ticket,
        expiresAt: expiresIso,
        workspaceId: params.workspaceId,
      };
    },

    async consumeSseTicket(params: {
      workspaceId: string;
      ticket: string;
    }): Promise<VerifiedSseTicket | null> {
      const raw = params.ticket.trim();
      if (!raw) return null;
      const ticketHash = crypto.createHash('sha256').update(raw).digest('hex');
      const nowIso = new Date(nowMs()).toISOString();

      return executor.transaction(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `UPDATE sync_sse_tickets
           SET consumed_at = $3::timestamptz
           WHERE ticket_hash = $1
             AND workspace_id = $2
             AND consumed_at IS NULL
             AND expires_at > $3::timestamptz
           RETURNING workspace_id, user_uid, role, is_master`,
          [ticketHash, params.workspaceId, nowIso]
        );
        if (res.rows.length === 0) return null;
        const row = res.rows[0]!;
        return {
          workspaceId: String(row.workspace_id),
          userUid: String(row.user_uid),
          role: String(row.role),
          isMaster: Boolean(row.is_master),
        };
      });
    },

    async revokeSseTicketsForUser(workspaceId: string, userUid: string): Promise<number> {
      const nowIso = new Date(nowMs()).toISOString();
      const res = await executor.query(
        `UPDATE sync_sse_tickets
         SET consumed_at = $3::timestamptz
         WHERE workspace_id = $1
           AND user_uid = $2
           AND consumed_at IS NULL`,
        [workspaceId, userUid, nowIso]
      );
      return res.rowCount;
    },
  };
}

export type PostgresSyncHub = ReturnType<typeof createPostgresSyncHub>;
