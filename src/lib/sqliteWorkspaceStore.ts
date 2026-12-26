import type {
  CompanyCustomRole,
  SyncConflictUiRecord,
  TeamNotificationItem,
  TeamSettingsDoc,
  WorkspaceBackupSnapshot,
} from '../types/crm';
import {
  getPendingSyncOperations,
  loadCachedWorkspace,
  removeSyncOperation,
  saveCachedWorkspace,
} from './indexedDbStore.ts';
import {
  PARTITIONED_COLLECTIONS,
  type PartitionedCollectionName,
} from './byosPartitionEngine.ts';
import { stableValueEquals } from './syncConflictEngine.ts';

export type SqliteStorageEngineKind =
  | 'sqlite-opfs'
  | 'sqlite-memory-idb'
  | 'indexeddb-fallback';

export interface LocalSqliteOutboxOp {
  operationId: string;
  workspaceKey: string;
  module: string;
  recordId: string;
  opType: 'create' | 'update' | 'delete' | 'restore' | 'settings_update';
  baseRevision: number;
  payload: Record<string, unknown>;
  changedFields: string[];
  baseSnapshot?: Record<string, unknown>;
  clientCreatedAt: string;
  retryCount: number;
  status: 'pending' | 'syncing' | 'failed' | 'conflict';
  lastError?: string | null;
  nextAttemptAt?: string | null;
}

export interface LocalWorkspaceMeta {
  workspaceKey: string;
  workspaceId: string;
  schemaVersion: number;
  lastAcceptedSeqNo: number;
  lastVerifiedWatermark: number;
  lastVerifiedManifestSha256: string | null;
  lastVerifiedAt: string | null;
  indexedDbMigrated: boolean;
  updatedAt: string;
}

interface SqliteOo1Database {
  exec(opts: {
    sql: string;
    bind?: unknown[];
    rowMode?: 'object' | 'array';
    returnValue?: 'resultRows' | 'this';
  }): unknown;
  transaction<T>(fn: (db: SqliteOo1Database) => T): T;
  close(): void;
}

interface Sqlite3ModuleLike {
  oo1: {
    DB: new (filename?: string) => SqliteOo1Database;
    OpfsDb?: new (filename: string) => SqliteOo1Database;
  };
  opfs?: unknown;
}

const SQLITE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS local_workspace_meta (
    workspace_key TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    schema_version INTEGER NOT NULL DEFAULT 2,
    last_accepted_seq_no INTEGER NOT NULL DEFAULT 0,
    last_verified_watermark INTEGER NOT NULL DEFAULT 0,
    last_verified_manifest_sha256 TEXT,
    last_verified_at TEXT,
    indexeddb_migrated INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS local_crm_records (
    workspace_key TEXT NOT NULL,
    module TEXT NOT NULL,
    record_id TEXT NOT NULL,
    data_json TEXT NOT NULL,
    base_revision INTEGER NOT NULL DEFAULT 0,
    is_deleted INTEGER NOT NULL DEFAULT 0,
    dirty INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_key, module, record_id)
  );

  CREATE TABLE IF NOT EXISTS local_workspace_settings (
    workspace_key TEXT PRIMARY KEY,
    settings_json TEXT NOT NULL,
    team_settings_json TEXT,
    team_notifications_json TEXT,
    custom_roles_json TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS local_sync_outbox (
    operation_id TEXT PRIMARY KEY,
    workspace_key TEXT NOT NULL,
    module TEXT NOT NULL,
    record_id TEXT NOT NULL,
    op_type TEXT NOT NULL,
    base_revision INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL,
    changed_fields_json TEXT NOT NULL DEFAULT '[]',
    base_snapshot_json TEXT,
    client_created_at TEXT NOT NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending',
    last_error TEXT,
    next_attempt_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_local_outbox_ws_status
    ON local_sync_outbox (workspace_key, status, client_created_at ASC);

  CREATE TABLE IF NOT EXISTS local_conflicts (
    conflict_id TEXT PRIMARY KEY,
    workspace_key TEXT NOT NULL,
    module TEXT NOT NULL,
    record_id TEXT NOT NULL,
    conflict_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL
  );
`;

function extractWorkspaceId(workspaceKey: string): string {
  const idx = workspaceKey.indexOf('::');
  return idx >= 0 ? workspaceKey.slice(idx + 2) : workspaceKey;
}

function makeOperationId(prefix = 'op'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeOutboxOpType(rawOp: string): LocalSqliteOutboxOp['opType'] {
  if (rawOp === 'create' || rawOp === 'delete' || rawOp === 'restore') return rawOp;
  return 'update';
}

export class SqliteWorkspaceStore {
  private db: SqliteOo1Database | null = null;
  private engineKind: SqliteStorageEngineKind = 'indexeddb-fallback';
  private initPromise: Promise<void> | null = null;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private customDbFactory: (() => Promise<{ db: SqliteOo1Database; engine: SqliteStorageEngineKind }>) | null;

  // Lightweight fallback maps ONLY if WASM initialization itself fails (e.g. CSP/older runtime)
  private fallbackRecords = new Map<string, Map<string, { data: Record<string, unknown>; baseRevision: number; isDeleted: boolean; dirty: boolean; updatedAt: string }>>();
  private fallbackSettings = new Map<string, { workspace: WorkspaceBackupSnapshot['workspace']; teamSettings?: TeamSettingsDoc; teamNotifications?: TeamNotificationItem[]; customRoles?: CompanyCustomRole[]; updatedAt: string }>();
  private fallbackOutbox = new Map<string, LocalSqliteOutboxOp[]>();
  private fallbackMeta = new Map<string, LocalWorkspaceMeta>();
  private fallbackConflicts = new Map<string, SyncConflictUiRecord[]>();

  constructor(options?: {
    customDbFactory?: () => Promise<{ db: SqliteOo1Database; engine: SqliteStorageEngineKind }>;
  }) {
    this.customDbFactory = options?.customDbFactory ?? null;
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeQueue;
    const next = prev.catch(() => undefined).then(fn);
    this.writeQueue = next;
    return next;
  }

  async init(): Promise<SqliteStorageEngineKind> {
    if (this.initPromise) {
      await this.initPromise;
      return this.engineKind;
    }
    this.initPromise = this.performInit();
    await this.initPromise;
    return this.engineKind;
  }

  private async performInit(): Promise<void> {
    try {
      if (this.customDbFactory) {
        const res = await this.customDbFactory();
        this.db = res.db;
        this.engineKind = res.engine;
      } else {
        const mod = await import('@sqlite.org/sqlite-wasm');
        const initFn = (mod.default ?? mod) as unknown as (
          cfg?: Record<string, unknown>
        ) => Promise<Sqlite3ModuleLike>;
        const sqlite3 = await initFn({
          print: () => undefined,
          printErr: () => undefined,
        });

        const hasBrowserOpfs =
          typeof window !== 'undefined' &&
          typeof navigator !== 'undefined' &&
          Boolean(navigator.storage?.getDirectory) &&
          Boolean(sqlite3.oo1?.OpfsDb) &&
          Boolean(sqlite3.opfs);

        if (hasBrowserOpfs && sqlite3.oo1.OpfsDb) {
          try {
            this.db = new sqlite3.oo1.OpfsDb('/veylo_crm_local_v1.sqlite3');
            this.engineKind = 'sqlite-opfs';
          } catch {
            this.db = new sqlite3.oo1.DB(':memory:');
            this.engineKind = 'sqlite-memory-idb';
          }
        } else {
          this.db = new sqlite3.oo1.DB(':memory:');
          this.engineKind = 'sqlite-memory-idb';
        }
      }

      this.db.exec({ sql: SQLITE_SCHEMA_SQL });
    } catch (err) {
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[sqlite-wasm] Falling back to IndexedDB cache:', msg);
      }
      this.db = null;
      this.engineKind = 'indexeddb-fallback';
    }
  }

  getEngineKind(): SqliteStorageEngineKind {
    return this.engineKind;
  }

  private queryRows(sql: string, bind: unknown[] = []): Array<Record<string, unknown>> {
    if (!this.db) return [];
    const rows = this.db.exec({
      sql,
      bind,
      rowMode: 'object',
      returnValue: 'resultRows',
    });
    return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
  }

  private ensureMetaRow(workspaceKey: string, nowIso: string): LocalWorkspaceMeta {
    const wsId = extractWorkspaceId(workspaceKey);
    if (!this.db) {
      const existing = this.fallbackMeta.get(workspaceKey);
      if (existing) return existing;
      const created: LocalWorkspaceMeta = {
        workspaceKey,
        workspaceId: wsId,
        schemaVersion: 2,
        lastAcceptedSeqNo: 0,
        lastVerifiedWatermark: 0,
        lastVerifiedManifestSha256: null,
        lastVerifiedAt: null,
        indexedDbMigrated: false,
        updatedAt: nowIso,
      };
      this.fallbackMeta.set(workspaceKey, created);
      return created;
    }

    this.db.exec({
      sql: `INSERT OR IGNORE INTO local_workspace_meta (
              workspace_key, workspace_id, schema_version, updated_at
            ) VALUES (?, ?, 2, ?)`,
      bind: [workspaceKey, wsId, nowIso],
    });
    const rows = this.queryRows(
      'SELECT * FROM local_workspace_meta WHERE workspace_key = ?',
      [workspaceKey]
    );
    const r = rows[0]!;
    return {
      workspaceKey: String(r.workspace_key),
      workspaceId: String(r.workspace_id),
      schemaVersion: Number(r.schema_version ?? 2),
      lastAcceptedSeqNo: Number(r.last_accepted_seq_no ?? 0),
      lastVerifiedWatermark: Number(r.last_verified_watermark ?? 0),
      lastVerifiedManifestSha256: r.last_verified_manifest_sha256
        ? String(r.last_verified_manifest_sha256)
        : null,
      lastVerifiedAt: r.last_verified_at ? String(r.last_verified_at) : null,
      indexedDbMigrated: Number(r.indexeddb_migrated ?? 0) === 1,
      updatedAt: String(r.updated_at || nowIso),
    };
  }

  async getMeta(workspaceKey: string): Promise<LocalWorkspaceMeta> {
    await this.init();
    return this.serialized(async () => this.ensureMetaRow(workspaceKey, new Date().toISOString()));
  }

  async migrateFromIndexedDbIfNeeded(workspaceKey: string): Promise<{
    migrated: boolean;
    importedRecords: number;
    importedOutboxOps: number;
  }> {
    await this.init();
    return this.serialized(async () => {
      const nowIso = new Date().toISOString();
      const meta = this.ensureMetaRow(workspaceKey, nowIso);
      if (meta.indexedDbMigrated) {
        return { migrated: false, importedRecords: 0, importedOutboxOps: 0 };
      }

      const cached = await loadCachedWorkspace(workspaceKey).catch(() => null);
      const pendingOps = await getPendingSyncOperations(workspaceKey).catch(() => []);

      let importedRecords = 0;
      let importedOutboxOps = 0;

      if (cached?.snapshot) {
        await this.writeSnapshotRecordsInternal(workspaceKey, cached.snapshot, 0, false, nowIso);
        for (const col of PARTITIONED_COLLECTIONS) {
          const items = (cached.snapshot[col] as unknown as Array<Record<string, unknown>>) || [];
          importedRecords += items.length;
        }
      }

      for (const op of pendingOps) {
        const mod =
          op.entityType === 'company'
            ? 'companies'
            : op.entityType === 'contact'
              ? 'contacts'
              : op.entityType === 'deal'
                ? 'deals'
                : op.entityType === 'activity'
                  ? 'activities'
                  : op.entityType === 'quote'
                    ? 'quotes'
                    : op.entityType === 'campaign'
                      ? 'campaigns'
                      : op.entityType === 'automation'
                        ? 'automations'
                        : op.entityType === 'bookingLink'
                          ? 'bookingLinks'
                          : op.entityType === 'teamMember'
                            ? 'teamMembers'
                            : 'workspace';
        const outboxOp: LocalSqliteOutboxOp = {
          operationId: op.id,
          workspaceKey,
          module: mod,
          recordId: op.recordId || 'workspace',
          opType: normalizeOutboxOpType(op.operation),
          baseRevision: 0,
          payload: op.payload || {},
          changedFields: [],
          clientCreatedAt: op.createdAt || nowIso,
          retryCount: op.retryCount || 0,
          status: 'pending',
          lastError: op.lastError || null,
          nextAttemptAt: op.nextAttemptAt || null,
        };
        this.insertOutboxOpSync(outboxOp);
        importedOutboxOps += 1;
      }

      if (this.db) {
        this.db.exec({
          sql: 'UPDATE local_workspace_meta SET indexeddb_migrated = 1, updated_at = ? WHERE workspace_key = ?',
          bind: [nowIso, workspaceKey],
        });
      } else {
        meta.indexedDbMigrated = true;
        meta.updatedAt = nowIso;
      }

      return { migrated: true, importedRecords, importedOutboxOps };
    });
  }

  private insertOutboxOpSync(op: LocalSqliteOutboxOp): void {
    if (!this.db) {
      const list = this.fallbackOutbox.get(op.workspaceKey) || [];
      if (!list.some((x) => x.operationId === op.operationId)) {
        list.push(op);
        this.fallbackOutbox.set(op.workspaceKey, list);
      }
      return;
    }
    this.db.exec({
      sql: `INSERT OR IGNORE INTO local_sync_outbox (
              operation_id, workspace_key, module, record_id, op_type,
              base_revision, payload_json, changed_fields_json, base_snapshot_json,
              client_created_at, retry_count, status, last_error, next_attempt_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      bind: [
        op.operationId,
        op.workspaceKey,
        op.module,
        op.recordId,
        op.opType,
        op.baseRevision,
        JSON.stringify(op.payload),
        JSON.stringify(op.changedFields),
        op.baseSnapshot ? JSON.stringify(op.baseSnapshot) : null,
        op.clientCreatedAt,
        op.retryCount,
        op.status,
        op.lastError ?? null,
        op.nextAttemptAt ?? null,
      ],
    });
  }

  private writeSnapshotRecordsInternal(
    workspaceKey: string,
    snapshot: WorkspaceBackupSnapshot,
    baseRevisionFallback: number,
    markDirty: boolean,
    nowIso: string
  ): void {
    const dirtyFlag = markDirty ? 1 : 0;
    const execWrite = () => {
      if (!this.db) {
        let recMap = this.fallbackRecords.get(workspaceKey);
        if (!recMap) {
          recMap = new Map();
          this.fallbackRecords.set(workspaceKey, recMap);
        }
        for (const col of PARTITIONED_COLLECTIONS) {
          const items = (snapshot[col] as unknown as Array<Record<string, unknown>>) || [];
          for (const item of items) {
            const id = String(item?.id || '');
            if (!id) continue;
            const prev = recMap.get(`${col}:${id}`);
            recMap.set(`${col}:${id}`, {
              data: item,
              baseRevision: prev?.baseRevision ?? baseRevisionFallback,
              isDeleted: Boolean(item.deletedAt),
              dirty: markDirty,
              updatedAt: nowIso,
            });
          }
        }
        this.fallbackSettings.set(workspaceKey, {
          workspace: snapshot.workspace,
          teamSettings: snapshot.teamSettings,
          teamNotifications: snapshot.teamNotifications,
          updatedAt: nowIso,
        });
        return;
      }

      this.db.exec({
        sql: `INSERT INTO local_workspace_settings (
                workspace_key, settings_json, team_settings_json, team_notifications_json, updated_at
              ) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(workspace_key) DO UPDATE SET
                settings_json = excluded.settings_json,
                team_settings_json = excluded.team_settings_json,
                team_notifications_json = excluded.team_notifications_json,
                updated_at = excluded.updated_at`,
        bind: [
          workspaceKey,
          JSON.stringify(snapshot.workspace || {}),
          snapshot.teamSettings ? JSON.stringify(snapshot.teamSettings) : null,
          snapshot.teamNotifications ? JSON.stringify(snapshot.teamNotifications) : null,
          nowIso,
        ],
      });

      for (const col of PARTITIONED_COLLECTIONS) {
        const items = (snapshot[col] as unknown as Array<Record<string, unknown>>) || [];
        for (const item of items) {
          const id = String(item?.id || '');
          if (!id) continue;
          const isDel = item.deletedAt ? 1 : 0;
          this.db.exec({
            sql: `INSERT INTO local_crm_records (
                    workspace_key, module, record_id, data_json, base_revision, is_deleted, dirty, updated_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(workspace_key, module, record_id) DO UPDATE SET
                    data_json = excluded.data_json,
                    is_deleted = excluded.is_deleted,
                    dirty = excluded.dirty,
                    updated_at = excluded.updated_at`,
            bind: [
              workspaceKey,
              col,
              id,
              JSON.stringify(item),
              baseRevisionFallback,
              isDel,
              dirtyFlag,
              nowIso,
            ],
          });
        }
      }
    };

    if (this.db) {
      this.db.transaction(() => execWrite());
    } else {
      execWrite();
    }
  }

  private getStoredRecordsMap(workspaceKey: string): Map<
    string,
    {
      module: string;
      recordId: string;
      data: Record<string, unknown>;
      baseRevision: number;
      isDeleted: boolean;
      dirty: boolean;
    }
  > {
    const out = new Map<
      string,
      {
        module: string;
        recordId: string;
        data: Record<string, unknown>;
        baseRevision: number;
        isDeleted: boolean;
        dirty: boolean;
      }
    >();
    if (!this.db) {
      const m = this.fallbackRecords.get(workspaceKey);
      if (m) {
        for (const [k, v] of m.entries()) {
          const [mod, ...rest] = k.split(':');
          out.set(k, {
            module: mod!,
            recordId: rest.join(':'),
            data: v.data,
            baseRevision: v.baseRevision,
            isDeleted: v.isDeleted,
            dirty: v.dirty,
          });
        }
      }
      return out;
    }

    const rows = this.queryRows(
      'SELECT module, record_id, data_json, base_revision, is_deleted, dirty FROM local_crm_records WHERE workspace_key = ?',
      [workspaceKey]
    );
    for (const r of rows) {
      const mod = String(r.module);
      const id = String(r.record_id);
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(String(r.data_json || '{}')) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      out.set(`${mod}:${id}`, {
        module: mod,
        recordId: id,
        data: parsed,
        baseRevision: Number(r.base_revision ?? 0),
        isDeleted: Number(r.is_deleted ?? 0) === 1,
        dirty: Number(r.dirty ?? 0) === 1,
      });
    }
    return out;
  }

  /**
   * Atomically updates local SQLite records + inserts durable outbox operations
   * in a single local transaction whenever CRM state changes.
   */
  async commitLocalSnapshotDiff(params: {
    workspaceKey: string;
    snapshot: WorkspaceBackupSnapshot;
    activeProviderId: WorkspaceBackupSnapshot['workspace']['storageProvider'];
    queueOutboxOps?: boolean;
  }): Promise<{
    enqueuedOps: LocalSqliteOutboxOp[];
  }> {
    await this.init();
    return this.serialized(async () => {
      const nowIso = new Date().toISOString();
      const normalizedSnapshot = JSON.parse(
        JSON.stringify(params.snapshot)
      ) as WorkspaceBackupSnapshot;
      this.ensureMetaRow(params.workspaceKey, nowIso);
      const existingRecords = this.getStoredRecordsMap(params.workspaceKey);
      const existingSettingsRow = this.db
        ? this.queryRows(
            'SELECT settings_json FROM local_workspace_settings WHERE workspace_key = ?',
            [params.workspaceKey]
          )[0]
        : null;
      let prevWorkspaceSettings: Record<string, unknown> | null = null;
      if (existingSettingsRow?.settings_json) {
        try {
          prevWorkspaceSettings = JSON.parse(String(existingSettingsRow.settings_json));
        } catch {
          prevWorkspaceSettings = null;
        }
      } else if (!this.db) {
        prevWorkspaceSettings =
          (this.fallbackSettings.get(params.workspaceKey)?.workspace as unknown as Record<string, unknown>) ||
          null;
      }

      const enqueuedOps: LocalSqliteOutboxOp[] = [];
      const shouldQueue = params.queueOutboxOps !== false;

      const applyTx = () => {
        // 1. Settings diff
        const nextWs = (normalizedSnapshot.workspace || {}) as unknown as Record<string, unknown>;
        if (shouldQueue && prevWorkspaceSettings && !stableValueEquals(prevWorkspaceSettings, nextWs)) {
          const op: LocalSqliteOutboxOp = {
            operationId: makeOperationId('ws'),
            workspaceKey: params.workspaceKey,
            module: 'workspace',
            recordId: 'settings',
            opType: 'settings_update',
            baseRevision: existingRecords.get('workspace:settings')?.baseRevision ?? 0,
            payload: nextWs,
            changedFields: Object.keys(nextWs).filter(
              (k) => !stableValueEquals(prevWorkspaceSettings![k], nextWs[k])
            ),
            baseSnapshot: prevWorkspaceSettings,
            clientCreatedAt: nowIso,
            retryCount: 0,
            status: 'pending',
          };
          if (op.changedFields.length > 0) {
            this.insertOutboxOpSync(op);
            enqueuedOps.push(op);
          }
        }

        // 2. Module record diffs
        for (const col of PARTITIONED_COLLECTIONS) {
          const nextItems =
            (normalizedSnapshot[col] as unknown as Array<Record<string, unknown>>) || [];
          const seenIds = new Set<string>();

          for (const nextItem of nextItems) {
            const id = String(nextItem?.id || '');
            if (!id) continue;
            seenIds.add(id);
            const key = `${col}:${id}`;
            const prevEntry = existingRecords.get(key);

            if (!prevEntry) {
              if (shouldQueue) {
                const op: LocalSqliteOutboxOp = {
                  operationId: makeOperationId('crt'),
                  workspaceKey: params.workspaceKey,
                  module: col,
                  recordId: id,
                  opType: 'create',
                  baseRevision: 0,
                  payload: nextItem,
                  changedFields: Object.keys(nextItem),
                  clientCreatedAt: nowIso,
                  retryCount: 0,
                  status: 'pending',
                };
                this.insertOutboxOpSync(op);
                enqueuedOps.push(op);
              }
              this.upsertLocalRecordSync(params.workspaceKey, col, id, nextItem, 0, Boolean(nextItem.deletedAt), shouldQueue, nowIso);
            } else if (!stableValueEquals(prevEntry.data, nextItem)) {
              const isRestoring = prevEntry.isDeleted && !nextItem.deletedAt;
              const isSoftDelete = !prevEntry.isDeleted && Boolean(nextItem.deletedAt);
              if (shouldQueue) {
                const changedFields = Array.from(
                  new Set([...Object.keys(prevEntry.data), ...Object.keys(nextItem)])
                ).filter((k) => !stableValueEquals(prevEntry.data[k], nextItem[k]));
                const op: LocalSqliteOutboxOp = {
                  operationId: makeOperationId(isSoftDelete ? 'del' : isRestoring ? 'rst' : 'upd'),
                  workspaceKey: params.workspaceKey,
                  module: col,
                  recordId: id,
                  opType: isSoftDelete ? 'delete' : isRestoring ? 'restore' : 'update',
                  baseRevision: prevEntry.baseRevision,
                  payload: nextItem,
                  changedFields,
                  baseSnapshot: prevEntry.data,
                  clientCreatedAt: nowIso,
                  retryCount: 0,
                  status: 'pending',
                };
                this.insertOutboxOpSync(op);
                enqueuedOps.push(op);
              }
              this.upsertLocalRecordSync(
                params.workspaceKey,
                col,
                id,
                nextItem,
                prevEntry.baseRevision,
                Boolean(nextItem.deletedAt),
                shouldQueue,
                nowIso
              );
            }
          }

          // Check deletions (records present before, absent from snapshot array now)
          for (const [, prevEntry] of existingRecords.entries()) {
            if (prevEntry.module !== col || prevEntry.isDeleted) continue;
            if (!seenIds.has(prevEntry.recordId)) {
              const deletedPayload = { ...prevEntry.data, deletedAt: nowIso };
              if (shouldQueue) {
                const op: LocalSqliteOutboxOp = {
                  operationId: makeOperationId('del'),
                  workspaceKey: params.workspaceKey,
                  module: col,
                  recordId: prevEntry.recordId,
                  opType: 'delete',
                  baseRevision: prevEntry.baseRevision,
                  payload: deletedPayload,
                  changedFields: ['deletedAt'],
                  baseSnapshot: prevEntry.data,
                  clientCreatedAt: nowIso,
                  retryCount: 0,
                  status: 'pending',
                };
                this.insertOutboxOpSync(op);
                enqueuedOps.push(op);
              }
              this.upsertLocalRecordSync(
                params.workspaceKey,
                col,
                prevEntry.recordId,
                deletedPayload,
                prevEntry.baseRevision,
                true,
                shouldQueue,
                nowIso
              );
            }
          }
        }

        // 3. Persist settings
        if (this.db) {
          this.db.exec({
            sql: `INSERT INTO local_workspace_settings (
                    workspace_key, settings_json, team_settings_json, team_notifications_json, updated_at
                  ) VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT(workspace_key) DO UPDATE SET
                    settings_json = excluded.settings_json,
                    team_settings_json = excluded.team_settings_json,
                    team_notifications_json = excluded.team_notifications_json,
                    updated_at = excluded.updated_at`,
            bind: [
              params.workspaceKey,
              JSON.stringify(normalizedSnapshot.workspace || {}),
              normalizedSnapshot.teamSettings ? JSON.stringify(normalizedSnapshot.teamSettings) : null,
              normalizedSnapshot.teamNotifications
                ? JSON.stringify(normalizedSnapshot.teamNotifications)
                : null,
              nowIso,
            ],
          });
        } else {
          this.fallbackSettings.set(params.workspaceKey, {
            workspace: normalizedSnapshot.workspace,
            teamSettings: normalizedSnapshot.teamSettings,
            teamNotifications: normalizedSnapshot.teamNotifications,
            updatedAt: nowIso,
          });
        }
      };

      if (this.db) {
        this.db.transaction(() => applyTx());
      } else {
        applyTx();
      }

      // Mirror cleanly into IndexedDB cache when OPFS is unavailable (and update local cache mirror)
      await saveCachedWorkspace({
        workspaceKey: params.workspaceKey,
        snapshot: normalizedSnapshot,
        localRevision: Date.now(),
        syncedRevision: 0,
        activeProviderId: params.activeProviderId || 'none',
        dirty: enqueuedOps.length > 0,
        updatedAt: nowIso,
      }).catch(() => undefined);

      return { enqueuedOps };
    });
  }

  private upsertLocalRecordSync(
    workspaceKey: string,
    module: string,
    recordId: string,
    data: Record<string, unknown>,
    baseRevision: number,
    isDeleted: boolean,
    dirty: boolean,
    nowIso: string
  ): void {
    if (!this.db) {
      let recMap = this.fallbackRecords.get(workspaceKey);
      if (!recMap) {
        recMap = new Map();
        this.fallbackRecords.set(workspaceKey, recMap);
      }
      recMap.set(`${module}:${recordId}`, {
        data,
        baseRevision,
        isDeleted,
        dirty,
        updatedAt: nowIso,
      });
      return;
    }

    this.db.exec({
      sql: `INSERT INTO local_crm_records (
              workspace_key, module, record_id, data_json, base_revision, is_deleted, dirty, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(workspace_key, module, record_id) DO UPDATE SET
              data_json = excluded.data_json,
              base_revision = excluded.base_revision,
              is_deleted = excluded.is_deleted,
              dirty = excluded.dirty,
              updated_at = excluded.updated_at`,
      bind: [
        workspaceKey,
        module,
        recordId,
        JSON.stringify(data),
        baseRevision,
        isDeleted ? 1 : 0,
        dirty ? 1 : 0,
        nowIso,
      ],
    });
  }

  async seedBaselineSnapshot(
    workspaceKey: string,
    snapshot: WorkspaceBackupSnapshot,
    metaPatch?: Partial<{
      lastAcceptedSeqNo: number;
      lastVerifiedWatermark: number;
      lastVerifiedManifestSha256: string | null;
      lastVerifiedAt: string | null;
    }>
  ): Promise<void> {
    await this.init();
    await this.serialized(async () => {
      const nowIso = new Date().toISOString();
      this.ensureMetaRow(workspaceKey, nowIso);
      // Do NOT overwrite any records that currently have pending outbox ops!
      const pendingOps = this.getPendingOutboxSync(workspaceKey);
      const pendingKeys = new Set(pendingOps.map((o) => `${o.module}:${o.recordId}`));

      const run = () => {
        for (const col of PARTITIONED_COLLECTIONS) {
          const items = (snapshot[col] as unknown as Array<Record<string, unknown>>) || [];
          for (const item of items) {
            const id = String(item?.id || '');
            if (!id || pendingKeys.has(`${col}:${id}`)) continue;
            this.upsertLocalRecordSync(
              workspaceKey,
              col,
              id,
              item,
              metaPatch?.lastAcceptedSeqNo ?? 0,
              Boolean(item.deletedAt),
              false,
              nowIso
            );
          }
        }
        if (this.db) {
          this.db.exec({
            sql: `INSERT INTO local_workspace_settings (
                    workspace_key, settings_json, team_settings_json, team_notifications_json, updated_at
                  ) VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT(workspace_key) DO UPDATE SET
                    settings_json = excluded.settings_json,
                    team_settings_json = excluded.team_settings_json,
                    team_notifications_json = excluded.team_notifications_json,
                    updated_at = excluded.updated_at`,
            bind: [
              workspaceKey,
              JSON.stringify(snapshot.workspace || {}),
              snapshot.teamSettings ? JSON.stringify(snapshot.teamSettings) : null,
              snapshot.teamNotifications ? JSON.stringify(snapshot.teamNotifications) : null,
              nowIso,
            ],
          });
          if (metaPatch) {
            this.db.exec({
              sql: `UPDATE local_workspace_meta
                    SET last_accepted_seq_no = COALESCE(?, last_accepted_seq_no),
                        last_verified_watermark = COALESCE(?, last_verified_watermark),
                        last_verified_manifest_sha256 = COALESCE(?, last_verified_manifest_sha256),
                        last_verified_at = COALESCE(?, last_verified_at),
                        updated_at = ?
                    WHERE workspace_key = ?`,
              bind: [
                metaPatch.lastAcceptedSeqNo ?? null,
                metaPatch.lastVerifiedWatermark ?? null,
                metaPatch.lastVerifiedManifestSha256 ?? null,
                metaPatch.lastVerifiedAt ?? null,
                nowIso,
                workspaceKey,
              ],
            });
          }
        } else {
          this.fallbackSettings.set(workspaceKey, {
            workspace: snapshot.workspace,
            teamSettings: snapshot.teamSettings,
            teamNotifications: snapshot.teamNotifications,
            updatedAt: nowIso,
          });
        }
      };

      if (this.db) {
        this.db.transaction(() => run());
      } else {
        run();
      }
    });
  }

  private getPendingOutboxSync(workspaceKey: string): LocalSqliteOutboxOp[] {
    if (!this.db) {
      return (this.fallbackOutbox.get(workspaceKey) || []).filter((o) => o.status !== 'conflict');
    }
    const rows = this.queryRows(
      `SELECT * FROM local_sync_outbox
       WHERE workspace_key = ? AND status IN ('pending', 'syncing', 'failed')
       ORDER BY client_created_at ASC`,
      [workspaceKey]
    );
    return rows.map((r) => ({
      operationId: String(r.operation_id),
      workspaceKey: String(r.workspace_key),
      module: String(r.module),
      recordId: String(r.record_id),
      opType: String(r.op_type) as LocalSqliteOutboxOp['opType'],
      baseRevision: Number(r.base_revision ?? 0),
      payload: JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>,
      changedFields: JSON.parse(String(r.changed_fields_json || '[]')) as string[],
      baseSnapshot: r.base_snapshot_json
        ? (JSON.parse(String(r.base_snapshot_json)) as Record<string, unknown>)
        : undefined,
      clientCreatedAt: String(r.client_created_at),
      retryCount: Number(r.retry_count ?? 0),
      status: String(r.status || 'pending') as LocalSqliteOutboxOp['status'],
      lastError: r.last_error ? String(r.last_error) : null,
      nextAttemptAt: r.next_attempt_at ? String(r.next_attempt_at) : null,
    }));
  }

  async getPendingOutboxOperations(workspaceKey: string): Promise<LocalSqliteOutboxOp[]> {
    await this.init();
    return this.getPendingOutboxSync(workspaceKey);
  }

  async markOutboxOperationAcked(params: {
    workspaceKey: string;
    operationId: string;
    module: string;
    recordId: string;
    resultingRevision: number;
    seqNo: number;
    mergedData?: Record<string, unknown>;
  }): Promise<void> {
    await this.init();
    await this.serialized(async () => {
      const nowIso = new Date().toISOString();
      if (!this.db) {
        const list = this.fallbackOutbox.get(params.workspaceKey) || [];
        this.fallbackOutbox.set(
          params.workspaceKey,
          list.filter((o) => o.operationId !== params.operationId)
        );
        const recMap = this.fallbackRecords.get(params.workspaceKey);
        const rec = recMap?.get(`${params.module}:${params.recordId}`);
        if (rec) {
          rec.baseRevision = params.resultingRevision;
          rec.dirty = false;
          if (params.mergedData) rec.data = params.mergedData;
        }
        const meta = this.ensureMetaRow(params.workspaceKey, nowIso);
        meta.lastAcceptedSeqNo = Math.max(meta.lastAcceptedSeqNo, params.seqNo);
        return;
      }

      this.db.transaction(() => {
        this.db!.exec({
          sql: 'DELETE FROM local_sync_outbox WHERE operation_id = ?',
          bind: [params.operationId],
        });
        if (params.mergedData) {
          this.db!.exec({
            sql: `UPDATE local_crm_records
                  SET base_revision = ?, data_json = ?, dirty = 0, updated_at = ?
                  WHERE workspace_key = ? AND module = ? AND record_id = ?`,
            bind: [
              params.resultingRevision,
              JSON.stringify(params.mergedData),
              nowIso,
              params.workspaceKey,
              params.module,
              params.recordId,
            ],
          });
        } else {
          this.db!.exec({
            sql: `UPDATE local_crm_records
                  SET base_revision = ?, dirty = 0, updated_at = ?
                  WHERE workspace_key = ? AND module = ? AND record_id = ?`,
            bind: [
              params.resultingRevision,
              nowIso,
              params.workspaceKey,
              params.module,
              params.recordId,
            ],
          });
        }
        this.db!.exec({
          sql: `UPDATE local_workspace_meta
                SET last_accepted_seq_no = MAX(last_accepted_seq_no, ?), updated_at = ?
                WHERE workspace_key = ?`,
          bind: [params.seqNo, nowIso, params.workspaceKey],
        });
      });

      await removeSyncOperation(params.operationId).catch(() => undefined);
    });
  }

  async markOutboxOperationFailed(params: {
    workspaceKey: string;
    operationId: string;
    errorMessage: string;
    nextAttemptAt?: string;
  }): Promise<void> {
    await this.init();
    await this.serialized(async () => {
      if (!this.db) {
        const op = (this.fallbackOutbox.get(params.workspaceKey) || []).find(
          (o) => o.operationId === params.operationId
        );
        if (op) {
          op.retryCount += 1;
          op.status = 'failed';
          op.lastError = params.errorMessage;
          op.nextAttemptAt = params.nextAttemptAt ?? null;
        }
        return;
      }
      this.db.exec({
        sql: `UPDATE local_sync_outbox
              SET retry_count = retry_count + 1,
                  status = 'failed',
                  last_error = ?,
                  next_attempt_at = ?
              WHERE operation_id = ?`,
        bind: [params.errorMessage, params.nextAttemptAt ?? null, params.operationId],
      });
    });
  }

  async recordConflictFromServer(params: {
    workspaceKey: string;
    operationId?: string;
    conflict: SyncConflictUiRecord;
  }): Promise<void> {
    await this.init();
    await this.serialized(async () => {
      if (!this.db) {
        if (params.operationId) {
          const list = this.fallbackOutbox.get(params.workspaceKey) || [];
          this.fallbackOutbox.set(
            params.workspaceKey,
            list.filter((o) => o.operationId !== params.operationId)
          );
        }
        const cl = this.fallbackConflicts.get(params.workspaceKey) || [];
        this.fallbackConflicts.set(params.workspaceKey, [
          params.conflict,
          ...cl.filter((c) => c.conflictId !== params.conflict.conflictId),
        ]);
        return;
      }
      this.db.transaction(() => {
        if (params.operationId) {
          this.db!.exec({
            sql: 'DELETE FROM local_sync_outbox WHERE operation_id = ?',
            bind: [params.operationId],
          });
        }
        this.db!.exec({
          sql: `INSERT OR REPLACE INTO local_conflicts (
                  conflict_id, workspace_key, module, record_id, conflict_json, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          bind: [
            params.conflict.conflictId,
            params.workspaceKey,
            params.conflict.module,
            params.conflict.recordId,
            JSON.stringify(params.conflict),
            params.conflict.status,
            params.conflict.createdAt,
          ],
        });
      });
    });
  }

  async removeConflict(workspaceKey: string, conflictId: string): Promise<void> {
    await this.init();
    await this.serialized(async () => {
      if (!this.db) {
        const cl = this.fallbackConflicts.get(workspaceKey) || [];
        this.fallbackConflicts.set(
          workspaceKey,
          cl.filter((c) => c.conflictId !== conflictId)
        );
        return;
      }
      this.db.exec({
        sql: 'DELETE FROM local_conflicts WHERE workspace_key = ? AND conflict_id = ?',
        bind: [workspaceKey, conflictId],
      });
    });
  }

  async applyRemoteOperation(params: {
    workspaceKey: string;
    module: string;
    recordId: string;
    opType: string;
    resultingRevision: number;
    seqNo: number;
    payload: Record<string, unknown>;
  }): Promise<boolean> {
    await this.init();
    return this.serialized(async () => {
      const nowIso = new Date().toISOString();
      this.ensureMetaRow(params.workspaceKey, nowIso);
      const pendingOps = this.getPendingOutboxSync(params.workspaceKey);
      const hasPendingSameRecord = pendingOps.some(
        (o) => o.module === params.module && o.recordId === params.recordId
      );
      if (hasPendingSameRecord) {
        // Do not overwrite un-synced local offline edit on the same record!
        return false;
      }

      if (params.module === 'workspace') {
        if (this.db) {
          this.db.exec({
            sql: `UPDATE local_workspace_settings
                  SET settings_json = ?, updated_at = ?
                  WHERE workspace_key = ?`,
            bind: [JSON.stringify(params.payload), nowIso, params.workspaceKey],
          });
        }
      } else {
        const isDeleted = params.opType === 'delete' || Boolean(params.payload.deletedAt);
        this.upsertLocalRecordSync(
          params.workspaceKey,
          params.module,
          params.recordId,
          params.payload,
          params.resultingRevision,
          isDeleted,
          false,
          nowIso
        );
      }

      if (this.db) {
        this.db.exec({
          sql: `UPDATE local_workspace_meta
                SET last_accepted_seq_no = MAX(last_accepted_seq_no, ?), updated_at = ?
                WHERE workspace_key = ?`,
          bind: [params.seqNo, nowIso, params.workspaceKey],
        });
      }
      return true;
    });
  }

  async loadWorkspaceSnapshotFromSqlite(
    workspaceKey: string
  ): Promise<WorkspaceBackupSnapshot | null> {
    await this.init();
    const settingsRow = this.db
      ? this.queryRows(
          'SELECT settings_json, team_settings_json, team_notifications_json FROM local_workspace_settings WHERE workspace_key = ?',
          [workspaceKey]
        )[0]
      : null;

    if (!settingsRow && !this.fallbackSettings.has(workspaceKey)) {
      return null;
    }

    const wsSettings = settingsRow
      ? (JSON.parse(String(settingsRow.settings_json || '{}')) as WorkspaceBackupSnapshot['workspace'])
      : this.fallbackSettings.get(workspaceKey)!.workspace;

    const snapshot: WorkspaceBackupSnapshot = {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      workspace: wsSettings,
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

    const recMap = this.getStoredRecordsMap(workspaceKey);
    for (const entry of recMap.values()) {
      if (entry.isDeleted) continue;
      if ((PARTITIONED_COLLECTIONS as readonly string[]).includes(entry.module)) {
        const arr = (snapshot[entry.module as PartitionedCollectionName] as unknown as Array<
          Record<string, unknown>
        >);
        arr.push(entry.data);
      }
    }

    return snapshot;
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.initPromise = null;
  }
}

let sharedSqliteStore: SqliteWorkspaceStore | null = null;

export function getSharedSqliteWorkspaceStore(): SqliteWorkspaceStore {
  if (!sharedSqliteStore) {
    sharedSqliteStore = new SqliteWorkspaceStore();
  }
  return sharedSqliteStore;
}
