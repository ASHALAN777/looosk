import type {
  DetailedSyncState,
  SyncConflictUiRecord,
  WorkspaceBackupSnapshot,
  WorkspaceSyncUiState,
} from '../types/crm';
import type { LocalSqliteOutboxOp, SqliteWorkspaceStore } from './sqliteWorkspaceStore.ts';

export interface SyncStatusApiResponse {
  ok: boolean;
  postgresAvailable: boolean;
  workspaceId: string;
  state: {
    workspaceId: string;
    lastAcceptedSeqNo: number;
    lastAcceptedChangeAt: string | null;
    archiveDueAt: string | null;
    archivalStatus: 'idle' | 'archiving' | 'verifying' | 'error' | 'auth_expired';
    lastVerifiedArchiveId: string | null;
    lastVerifiedManifestVersion: number;
    lastVerifiedSeqWatermark: number;
    lastVerifiedDriveProvider: 'google-drive' | null;
    lastVerifiedAt: string | null;
    lastError: string | null;
  };
  pendingTemporaryOpsCount: number;
  openConflictCount: number;
  msUntilArchival: number | null;
  drivePersistenceIdleMinutes?: number;
  openConflicts: SyncConflictUiRecord[];
}

export interface RestoreApiResponse {
  ok: boolean;
  mode: 'incremental_delta' | 'full_reconcile';
  workspaceId: string;
  state: SyncStatusApiResponse['state'];
  manifest: {
    archiveId: string;
    watermarkSeq: number;
    snapshotSha256: string;
    verifiedAt: string;
    provider: 'google-drive';
  } | null;
  snapshot: WorkspaceBackupSnapshot | null;
  pendingOperations: Array<{
    operationId: string;
    seqNo: number;
    module: string;
    recordId: string;
    opType: string;
    resultingRevision: number;
    payload: Record<string, unknown>;
  }>;
  openConflicts: SyncConflictUiRecord[];
  cloudError: { code: string; message: string } | null;
}

export function isPermanentSyncErrorStatus(status: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 422;
}

export function isTransientSyncErrorStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export function deriveDetailedSyncState(params: {
  restoring: boolean;
  isOnline: boolean;
  postgresAvailable: boolean;
  pendingOutboxCount: number;
  archivalStatus: 'idle' | 'archiving' | 'verifying' | 'error' | 'auth_expired';
  openConflictsCount: number;
  lastAcceptedSeqNo: number;
  lastVerifiedSeqWatermark: number;
  pendingTemporaryOpsCount: number;
  sseConnected: boolean;
  storageProvider: string;
}): DetailedSyncState {
  if (params.restoring) return 'restoring';
  if (params.openConflictsCount > 0) return 'conflict';
  if (params.archivalStatus === 'auth_expired') return 'drive-needs-reconnect';
  if (params.archivalStatus === 'archiving') return 'archiving';
  if (params.archivalStatus === 'verifying') return 'verifying-backup';
  if (!params.isOnline || params.pendingOutboxCount > 0) {
    return params.postgresAvailable ? 'saved-device' : 'pg-unavailable';
  }
  if (!params.postgresAvailable) return 'pg-unavailable';
  if (
    params.lastVerifiedSeqWatermark > 0 &&
    params.lastAcceptedSeqNo <= params.lastVerifiedSeqWatermark &&
    params.pendingTemporaryOpsCount === 0
  ) {
    return 'backed-up';
  }
  if (
    params.pendingTemporaryOpsCount > 0 ||
    params.lastAcceptedSeqNo > params.lastVerifiedSeqWatermark
  ) {
    if (params.storageProvider === 'google-drive') {
      return 'waiting-archive';
    }
    return params.sseConnected ? 'shared-team' : 'saved-device';
  }
  if (params.sseConnected) return 'shared-team';
  return 'saved-device';
}

export interface WorkspaceSyncControllerOptions {
  workspaceId: string;
  workspaceKey: string;
  storageProvider: string;
  sqliteStore: SqliteWorkspaceStore;
  getAuthHeaders: () => Promise<Record<string, string>>;
  onRemoteStateApplied: (snapshot: WorkspaceBackupSnapshot) => void;
  onSyncUiStateChange: (uiState: WorkspaceSyncUiState) => void;
  fetchImpl?: typeof fetch;
}

export class WorkspaceSyncController {
  private readonly opts: WorkspaceSyncControllerOptions;
  private readonly fetchImpl: typeof fetch;
  private destroyed = false;
  private flushing = false;
  private eventSource: EventSource | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSeenSeqNo = 0;
  private restoring = false;
  private sseConnected = false;
  private postgresAvailable = true;
  private archivalStatus: WorkspaceSyncUiState['archivalStatus'] = 'idle';
  private archivalError: string | null = null;
  private lastAcceptedSeqNo = 0;
  private lastVerifiedSeqWatermark = 0;
  private lastVerifiedBackupAt: string | null = null;
  private lastVerifiedProvider: 'google-drive' | null = null;
  private archiveDueAt: string | null = null;
  private msUntilArchival: number | null = null;
  private drivePersistenceIdleMinutes: number | undefined = undefined;
  private pendingTemporaryOpsCount = 0;
  private openConflicts: SyncConflictUiRecord[] = [];
  private processedOpIds = new Set<string>();
  private sseConnecting = false;
  private sseRetryAttempt = 0;
  private readonly maxSseRetries = 6;
  private sseExhausted = false;
  private ssePausedForAuth = false;
  private syncPausedForPermanentError = false;
  private permanentErrorCode: number | null = null;
  private restoreRetryAttempt = 0;
  private restoreRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly maxRestoreRetries = 6;
  private restoreExhausted = false;

  constructor(opts: WorkspaceSyncControllerOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? fetch.bind(globalThis);
  }

  computeBackoffDelayWithJitter(attempt: number, baseMs = 2000, maxMs = 60000): number {
    const exponential = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
    const jitterFactor = 0.75 + Math.random() * 0.5;
    return Math.floor(exponential * jitterFactor);
  }

  getWorkspaceId(): string {
    return this.opts.workspaceId;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isSseConnecting(): boolean {
    return this.sseConnecting;
  }

  isSseExhausted(): boolean {
    return this.sseExhausted;
  }

  isRestoreExhausted(): boolean {
    return this.restoreExhausted;
  }

  isPausedForPermanentError(): boolean {
    return this.syncPausedForPermanentError;
  }

  getPermanentErrorCode(): number | null {
    return this.permanentErrorCode;
  }

  getSseRetryAttempt(): number {
    return this.sseRetryAttempt;
  }

  getRestoreRetryAttempt(): number {
    return this.restoreRetryAttempt;
  }

  getState(): {
    pausedForPermanentError: boolean;
    permanentErrorCode: number | null;
    pendingCount: number;
  } {
    return {
      pausedForPermanentError: this.syncPausedForPermanentError,
      permanentErrorCode: this.permanentErrorCode,
      pendingCount: this.pendingTemporaryOpsCount,
    };
  }

  retryConnection(): void {
    if (this.destroyed) return;
    this.sseRetryAttempt = 0;
    this.sseExhausted = false;
    this.restoreRetryAttempt = 0;
    this.restoreExhausted = false;
    this.syncPausedForPermanentError = false;
    this.permanentErrorCode = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.restoreRetryTimer) {
      clearTimeout(this.restoreRetryTimer);
      this.restoreRetryTimer = null;
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    void this.refreshStatus();
    void this.initializeAndRestore();
  }

  private emitUiState(pendingOutboxCount = 0): void {
    if (this.destroyed) return;
    const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    const detailedState = deriveDetailedSyncState({
      restoring: this.restoring,
      isOnline,
      postgresAvailable: this.postgresAvailable,
      pendingOutboxCount,
      archivalStatus: this.archivalStatus,
      openConflictsCount: this.openConflicts.length,
      lastAcceptedSeqNo: this.lastAcceptedSeqNo,
      lastVerifiedSeqWatermark: this.lastVerifiedSeqWatermark,
      pendingTemporaryOpsCount: this.pendingTemporaryOpsCount,
      sseConnected: this.sseConnected,
      storageProvider: this.opts.storageProvider,
    });

    this.opts.onSyncUiStateChange({
      detailedState,
      storageEngine: this.opts.sqliteStore.getEngineKind(),
      pendingOutboxCount,
      lastAcceptedSeqNo: this.lastAcceptedSeqNo,
      lastVerifiedSeqWatermark: this.lastVerifiedSeqWatermark,
      lastVerifiedBackupAt: this.lastVerifiedBackupAt,
      lastVerifiedProvider: this.lastVerifiedProvider,
      archiveDueAt: this.archiveDueAt,
      msUntilArchival: this.msUntilArchival,
      drivePersistenceIdleMinutes: this.drivePersistenceIdleMinutes,
      archivalStatus: this.archivalStatus,
      archivalError: this.archivalError,
      postgresAvailable: this.postgresAvailable,
      sseConnected: this.sseConnected,
      openConflicts: this.openConflicts,
    });
  }

  async initializeAndRestore(): Promise<void> {
    if (
      this.destroyed ||
      this.syncPausedForPermanentError ||
      this.restoreExhausted ||
      this.restoring
    ) {
      return;
    }
    this.restoring = true;
    if (this.restoreRetryTimer) {
      clearTimeout(this.restoreRetryTimer);
      this.restoreRetryTimer = null;
    }
    const pendingBefore = await this.opts.sqliteStore
      .getPendingOutboxOperations(this.opts.workspaceKey)
      .catch(() => []);
    this.emitUiState(pendingBefore.length);

    let restoreSucceeded = false;
    try {
      await this.opts.sqliteStore.migrateFromIndexedDbIfNeeded(this.opts.workspaceKey);
      const meta = await this.opts.sqliteStore.getMeta(this.opts.workspaceKey);
      this.lastSeenSeqNo = meta.lastAcceptedSeqNo;

      const headers = await this.opts.getAuthHeaders();
      if (!headers.Authorization || this.destroyed) {
        this.restoring = false;
        this.emitUiState(pendingBefore.length);
        return;
      }

      const qs = new URLSearchParams();
      if (meta.lastVerifiedWatermark > 0) {
        qs.set('localVerifiedWatermark', String(meta.lastVerifiedWatermark));
      }
      if (meta.lastVerifiedManifestSha256) {
        qs.set('localManifestSha256', meta.lastVerifiedManifestSha256);
      }
      if (meta.lastAcceptedSeqNo > 0) {
        qs.set('localLastSeqNo', String(meta.lastAcceptedSeqNo));
      }

      const resp = await this.fetchImpl(
        `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/restore?${qs.toString()}`,
        { headers }
      );

      if (isPermanentSyncErrorStatus(resp.status)) {
        this.syncPausedForPermanentError = true;
        this.permanentErrorCode = resp.status;
        this.restoring = false;
        this.emitUiState(pendingBefore.length);
        return;
      }

      if (isTransientSyncErrorStatus(resp.status)) {
        this.postgresAvailable = false;
        this.restoring = false;
        this.emitUiState(pendingBefore.length);
        this.scheduleRestoreRetry();
        return;
      }

      if (resp.ok) {
        restoreSucceeded = true;
        this.postgresAvailable = true;
        this.restoreRetryAttempt = 0;
        this.restoreExhausted = false;
        this.syncPausedForPermanentError = false;
        this.permanentErrorCode = null;
        const data = (await resp.json()) as RestoreApiResponse;
        this.applyStatusStateFromServer(data.state, data.openConflicts || []);

        if (data.mode === 'full_reconcile' && data.snapshot) {
          await this.opts.sqliteStore.seedBaselineSnapshot(this.opts.workspaceKey, data.snapshot, {
            lastAcceptedSeqNo: data.state.lastAcceptedSeqNo,
            lastVerifiedWatermark: data.manifest?.watermarkSeq ?? data.state.lastVerifiedSeqWatermark,
            lastVerifiedManifestSha256: data.manifest?.snapshotSha256 ?? null,
            lastVerifiedAt: data.manifest?.verifiedAt ?? data.state.lastVerifiedAt,
          });
          const mergedLocal = await this.opts.sqliteStore.loadWorkspaceSnapshotFromSqlite(
            this.opts.workspaceKey
          );
          if (mergedLocal && !this.destroyed) {
            this.opts.onRemoteStateApplied(mergedLocal);
          }
        } else if (Array.isArray(data.pendingOperations) && data.pendingOperations.length > 0) {
          let appliedAny = false;
          for (const op of data.pendingOperations) {
            this.lastSeenSeqNo = Math.max(this.lastSeenSeqNo, op.seqNo);
            const ok = await this.opts.sqliteStore.applyRemoteOperation({
              workspaceKey: this.opts.workspaceKey,
              module: op.module,
              recordId: op.recordId,
              opType: op.opType,
              resultingRevision: op.resultingRevision,
              seqNo: op.seqNo,
              payload: op.payload,
            });
            if (ok) appliedAny = true;
          }
          if (appliedAny) {
            const updatedLocal = await this.opts.sqliteStore.loadWorkspaceSnapshotFromSqlite(
              this.opts.workspaceKey
            );
            if (updatedLocal && !this.destroyed) {
              this.opts.onRemoteStateApplied(updatedLocal);
            }
          }
        }
      }
    } catch {
      this.postgresAvailable = false;
      this.scheduleRestoreRetry();
    } finally {
      this.restoring = false;
    }

    if (!restoreSucceeded || this.destroyed || this.syncPausedForPermanentError) return;

    await this.flushOutbox();
    await this.connectSseStream();
  }

  private scheduleRestoreRetry(): void {
    if (
      this.destroyed ||
      this.restoreRetryTimer ||
      this.syncPausedForPermanentError ||
      this.restoreExhausted
    ) {
      return;
    }
    if (this.restoreRetryAttempt >= this.maxRestoreRetries) {
      this.restoreExhausted = true;
      return;
    }
    this.restoreRetryAttempt += 1;
    const delayMs = this.computeBackoffDelayWithJitter(this.restoreRetryAttempt);
    this.restoreRetryTimer = setTimeout(() => {
      this.restoreRetryTimer = null;
      void this.initializeAndRestore();
    }, delayMs);
  }

  private applyStatusStateFromServer(
    state: SyncStatusApiResponse['state'],
    conflicts: SyncConflictUiRecord[]
  ): void {
    this.archivalStatus = state.archivalStatus;
    this.archivalError = state.lastError;
    this.lastAcceptedSeqNo = state.lastAcceptedSeqNo;
    this.lastVerifiedSeqWatermark = state.lastVerifiedSeqWatermark;
    this.lastVerifiedBackupAt = state.lastVerifiedAt;
    this.lastVerifiedProvider = state.lastVerifiedDriveProvider;
    this.archiveDueAt = state.archiveDueAt;
    this.openConflicts = conflicts;
    this.lastSeenSeqNo = Math.max(this.lastSeenSeqNo, state.lastAcceptedSeqNo);
  }

  async refreshStatus(): Promise<void> {
    if (this.destroyed || this.syncPausedForPermanentError) return;
    try {
      const headers = await this.opts.getAuthHeaders();
      if (!headers.Authorization) return;
      const resp = await this.fetchImpl(
        `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/status`,
        { headers }
      );
      const pending = await this.opts.sqliteStore.getPendingOutboxOperations(
        this.opts.workspaceKey
      );
      if (isPermanentSyncErrorStatus(resp.status)) {
        this.syncPausedForPermanentError = true;
        this.permanentErrorCode = resp.status;
        if (resp.status === 401 || resp.status === 403) {
          this.ssePausedForAuth = true;
        }
        this.emitUiState(pending.length);
        return;
      }
      if (isTransientSyncErrorStatus(resp.status)) {
        this.postgresAvailable = false;
        this.emitUiState(pending.length);
        return;
      }
      if (resp.ok) {
        const data = (await resp.json()) as SyncStatusApiResponse;
        this.postgresAvailable = data.postgresAvailable;
        if (data.postgresAvailable) {
          this.sseRetryAttempt = 0;
          this.sseExhausted = false;
          this.ssePausedForAuth = false;
          this.syncPausedForPermanentError = false;
          this.permanentErrorCode = null;
        }
        this.pendingTemporaryOpsCount = data.pendingTemporaryOpsCount;
        this.msUntilArchival = data.msUntilArchival;
        if (typeof data.drivePersistenceIdleMinutes === 'number' && data.drivePersistenceIdleMinutes > 0) {
          this.drivePersistenceIdleMinutes = data.drivePersistenceIdleMinutes;
        }
        this.applyStatusStateFromServer(data.state, data.openConflicts || []);
        this.emitUiState(pending.length);
      }
    } catch {
      // Leave state unchanged on transient network failure
    }
  }

  scheduleFlush(delayMs = 150): void {
    if (this.destroyed || this.syncPausedForPermanentError) return;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      void this.flushOutbox();
    }, delayMs);
  }

  async flushOutbox(): Promise<void> {
    if (this.destroyed || this.flushing || this.syncPausedForPermanentError) return;
    this.flushing = true;
    try {
      const pending = await this.opts.sqliteStore.getPendingOutboxOperations(
        this.opts.workspaceKey
      );
      this.emitUiState(pending.length);
      if (pending.length === 0) return;

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        this.emitUiState(pending.length);
        return;
      }

      const headers = await this.opts.getAuthHeaders();
      if (!headers.Authorization) return;

      for (const op of pending) {
        if (this.destroyed || this.syncPausedForPermanentError) return;
        const sent = await this.sendSingleOutboxOp(op, headers);
        if (!sent) {
          // Stop flushing further ops if PostgreSQL/network unavailable; ops remain preserved in SQLite
          break;
        }
      }

      const remaining = await this.opts.sqliteStore.getPendingOutboxOperations(
        this.opts.workspaceKey
      );
      this.emitUiState(remaining.length);
    } finally {
      this.flushing = false;
    }
  }

  private async sendSingleOutboxOp(
    op: LocalSqliteOutboxOp,
    headers: Record<string, string>
  ): Promise<boolean> {
    try {
      const resp = await this.fetchImpl(
        `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/operations`,
        {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            operationId: op.operationId,
            idempotencyKey: op.operationId,
            module: op.module,
            recordId: op.recordId,
            opType: op.opType,
            baseRevision: op.baseRevision,
            payload: op.payload,
            changedFields: op.changedFields,
            baseSnapshot: op.baseSnapshot,
            clientCreatedAt: op.clientCreatedAt,
          }),
        }
      );

      if (isPermanentSyncErrorStatus(resp.status)) {
        this.syncPausedForPermanentError = true;
        this.permanentErrorCode = resp.status;
        await this.opts.sqliteStore.markOutboxOperationFailed({
          workspaceKey: this.opts.workspaceKey,
          operationId: op.operationId,
          errorMessage: `Permanent sync error (${resp.status}). Sync paused.`,
        });
        return false;
      }

      if (isTransientSyncErrorStatus(resp.status)) {
        this.postgresAvailable = false;
        await this.opts.sqliteStore.markOutboxOperationFailed({
          workspaceKey: this.opts.workspaceKey,
          operationId: op.operationId,
          errorMessage:
            resp.status === 503
              ? 'PostgreSQL temporary sync unavailable.'
              : `PostgreSQL temporary sync error (${resp.status}).`,
        });
        return false;
      }

      if (resp.status === 409) {
        this.postgresAvailable = true;
        const body = (await resp.json()) as {
          conflict?: SyncConflictUiRecord;
          state?: SyncStatusApiResponse['state'];
        };
        if (body.conflict) {
          await this.opts.sqliteStore.recordConflictFromServer({
            workspaceKey: this.opts.workspaceKey,
            operationId: op.operationId,
            conflict: body.conflict,
          });
          this.openConflicts = [
            body.conflict,
            ...this.openConflicts.filter((c) => c.conflictId !== body.conflict!.conflictId),
          ];
        }
        if (body.state) {
          this.applyStatusStateFromServer(body.state, this.openConflicts);
        }
        return true;
      }

      if (!resp.ok) {
        const errBody = (await resp.json().catch(() => ({}))) as { error?: string };
        await this.opts.sqliteStore.markOutboxOperationFailed({
          workspaceKey: this.opts.workspaceKey,
          operationId: op.operationId,
          errorMessage: errBody.error || `Sync failed (${resp.status}).`,
        });
        return false;
      }

      this.postgresAvailable = true;
      const ack = (await resp.json()) as {
        operation: { seqNo: number; resultingRevision: number; payload: Record<string, unknown> };
        record?: { data?: Record<string, unknown>; currentRevision?: number };
        state?: SyncStatusApiResponse['state'];
      };
      this.processedOpIds.add(op.operationId);
      this.lastSeenSeqNo = Math.max(this.lastSeenSeqNo, ack.operation.seqNo);
      this.pendingTemporaryOpsCount += 1;

      await this.opts.sqliteStore.markOutboxOperationAcked({
        workspaceKey: this.opts.workspaceKey,
        operationId: op.operationId,
        module: op.module,
        recordId: op.recordId,
        resultingRevision: ack.record?.currentRevision ?? ack.operation.resultingRevision,
        seqNo: ack.operation.seqNo,
        mergedData: ack.record?.data,
      });

      if (ack.state) {
        this.applyStatusStateFromServer(ack.state, this.openConflicts);
      }
      return true;
    } catch {
      this.postgresAvailable = false;
      await this.opts.sqliteStore.markOutboxOperationFailed({
        workspaceKey: this.opts.workspaceKey,
        operationId: op.operationId,
        errorMessage: 'Network error while synchronizing operation.',
      });
      return false;
    }
  }

  async resolveConflict(params: {
    conflictId: string;
    strategy: 'keep_local' | 'keep_remote' | 'custom_merge' | 'restore_deleted';
    mergedData?: Record<string, unknown>;
  }): Promise<boolean> {
    const headers = await this.opts.getAuthHeaders();
    if (!headers.Authorization) return false;
    const resp = await this.fetchImpl(
      `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/conflicts/${encodeURIComponent(
        params.conflictId
      )}/resolve`,
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          strategy: params.strategy,
          ...(params.mergedData ? { mergedData: params.mergedData } : {}),
        }),
      }
    );
    if (!resp.ok) return false;
    const body = (await resp.json()) as {
      operation: {
        operationId: string;
        seqNo: number;
        module: string;
        recordId: string;
        opType: string;
        resultingRevision: number;
        payload: Record<string, unknown>;
      };
      state?: SyncStatusApiResponse['state'];
    };
    await this.opts.sqliteStore.removeConflict(this.opts.workspaceKey, params.conflictId);
    await this.opts.sqliteStore.applyRemoteOperation({
      workspaceKey: this.opts.workspaceKey,
      module: body.operation.module,
      recordId: body.operation.recordId,
      opType: body.operation.opType,
      resultingRevision: body.operation.resultingRevision,
      seqNo: body.operation.seqNo,
      payload: body.operation.payload,
    });
    this.openConflicts = this.openConflicts.filter((c) => c.conflictId !== params.conflictId);
    const snap = await this.opts.sqliteStore.loadWorkspaceSnapshotFromSqlite(this.opts.workspaceKey);
    if (snap) {
      this.opts.onRemoteStateApplied(snap);
    }
    const pending = await this.opts.sqliteStore.getPendingOutboxOperations(this.opts.workspaceKey);
    this.emitUiState(pending.length);
    return true;
  }

  async triggerArchiveNow(): Promise<{ ok: boolean; message?: string }> {
    const headers = await this.opts.getAuthHeaders();
    if (!headers.Authorization) {
      return { ok: false, message: 'Sign in required.' };
    }
    this.archivalStatus = 'archiving';
    const pendingBefore = await this.opts.sqliteStore.getPendingOutboxOperations(
      this.opts.workspaceKey
    );
    this.emitUiState(pendingBefore.length);

    try {
      const resp = await this.fetchImpl(
        `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/archive-now`,
        {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: '{}',
        }
      );
      const data = (await resp.json().catch(() => ({}))) as {
        archived?: boolean;
        errorMessage?: string;
        error?: string;
        reason?: string;
      };
      await this.refreshStatus();
      if (!resp.ok || !data.archived) {
        return {
          ok: false,
          message:
            data.errorMessage ||
            data.error ||
            (data.reason === 'nothing_to_archive'
              ? 'All workspace data is already backed up.'
              : 'Unable to complete backup archive right now.'),
        };
      }
      return { ok: true };
    } catch {
      await this.refreshStatus();
      return { ok: false, message: 'Network error while requesting cloud archive.' };
    }
  }

  async connectSseStream(): Promise<void> {
    if (
      this.destroyed ||
      this.sseConnecting ||
      this.ssePausedForAuth ||
      this.syncPausedForPermanentError ||
      this.sseExhausted ||
      typeof EventSource === 'undefined'
    ) {
      return;
    }
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }

    this.sseConnecting = true;
    try {
      const headers = await this.opts.getAuthHeaders();
      if (!headers.Authorization || this.destroyed) return;

      const ticketResp = await this.fetchImpl(
        `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/sse-ticket`,
        {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: '{}',
        }
      );
      if (!ticketResp.ok || this.destroyed) {
        if (this.destroyed) return;
        this.sseConnected = false;
        if (isPermanentSyncErrorStatus(ticketResp.status)) {
          this.syncPausedForPermanentError = true;
          this.permanentErrorCode = ticketResp.status;
          if (ticketResp.status === 401 || ticketResp.status === 403) {
            this.ssePausedForAuth = true;
          }
          const pending = await this.opts.sqliteStore
            .getPendingOutboxOperations(this.opts.workspaceKey)
            .catch(() => []);
          this.emitUiState(pending.length);
          return;
        }
        if (isTransientSyncErrorStatus(ticketResp.status)) {
          this.postgresAvailable = false;
          const pending = await this.opts.sqliteStore
            .getPendingOutboxOperations(this.opts.workspaceKey)
            .catch(() => []);
          this.emitUiState(pending.length);
          this.scheduleSseReconnect();
          return;
        }
        this.scheduleSseReconnect();
        return;
      }

      const ticketJson = (await ticketResp.json()) as { ticket?: string };
      if (!ticketJson.ticket || this.destroyed) return;

      const url = `/api/workspaces/${encodeURIComponent(
        this.opts.workspaceId
      )}/sync/events?ticket=${encodeURIComponent(ticketJson.ticket)}&cursor=${this.lastSeenSeqNo}`;

      const es = new EventSource(url);
      this.eventSource = es;

      es.addEventListener('sync.ready', async () => {
        this.sseConnected = true;
        this.postgresAvailable = true;
        this.sseRetryAttempt = 0;
        this.sseExhausted = false;
        this.ssePausedForAuth = false;
        this.syncPausedForPermanentError = false;
        this.permanentErrorCode = null;
        const pending = await this.opts.sqliteStore.getPendingOutboxOperations(
          this.opts.workspaceKey
        );
        this.emitUiState(pending.length);
        void this.flushOutbox();
      });

      es.addEventListener('sync.operation', async (event) => {
        try {
          const op = JSON.parse((event as MessageEvent).data) as {
            operationId: string;
            seqNo: number;
            module: string;
            recordId: string;
            opType: string;
            resultingRevision: number;
            payload: Record<string, unknown>;
          };
          if (op.seqNo <= this.lastSeenSeqNo || this.processedOpIds.has(op.operationId)) {
            return;
          }
          this.processedOpIds.add(op.operationId);
          this.lastSeenSeqNo = Math.max(this.lastSeenSeqNo, op.seqNo);
          this.lastAcceptedSeqNo = Math.max(this.lastAcceptedSeqNo, op.seqNo);
          const applied = await this.opts.sqliteStore.applyRemoteOperation({
            workspaceKey: this.opts.workspaceKey,
            module: op.module,
            recordId: op.recordId,
            opType: op.opType,
            resultingRevision: op.resultingRevision,
            seqNo: op.seqNo,
            payload: op.payload,
          });
          if (applied) {
            const snap = await this.opts.sqliteStore.loadWorkspaceSnapshotFromSqlite(
              this.opts.workspaceKey
            );
            if (snap && !this.destroyed) {
              this.opts.onRemoteStateApplied(snap);
            }
          }
          const pending = await this.opts.sqliteStore.getPendingOutboxOperations(
            this.opts.workspaceKey
          );
          this.emitUiState(pending.length);
        } catch {
          // Ignore malformed SSE frame
        }
      });

      es.addEventListener('sync.conflict', async (event) => {
        try {
          const conflict = JSON.parse((event as MessageEvent).data) as SyncConflictUiRecord;
          await this.opts.sqliteStore.recordConflictFromServer({
            workspaceKey: this.opts.workspaceKey,
            conflict,
          });
          this.openConflicts = [
            conflict,
            ...this.openConflicts.filter((c) => c.conflictId !== conflict.conflictId),
          ];
          const pending = await this.opts.sqliteStore.getPendingOutboxOperations(
            this.opts.workspaceKey
          );
          this.emitUiState(pending.length);
        } catch {
          // ignore
        }
      });

      es.addEventListener('sync.conflict_resolved', async (event) => {
        try {
          const payload = JSON.parse((event as MessageEvent).data) as {
            conflict?: SyncConflictUiRecord;
          };
          if (payload.conflict) {
            await this.opts.sqliteStore.removeConflict(
              this.opts.workspaceKey,
              payload.conflict.conflictId
            );
            this.openConflicts = this.openConflicts.filter(
              (c) => c.conflictId !== payload.conflict!.conflictId
            );
          }
          const pending = await this.opts.sqliteStore.getPendingOutboxOperations(
            this.opts.workspaceKey
          );
          this.emitUiState(pending.length);
        } catch {
          // ignore
        }
      });

      es.addEventListener('sync.archival_status', async (event) => {
        try {
          const st = JSON.parse((event as MessageEvent).data) as SyncStatusApiResponse['state'];
          this.applyStatusStateFromServer(st, this.openConflicts);
          if (st.archivalStatus === 'idle' && st.lastVerifiedAt) {
            this.pendingTemporaryOpsCount = 0;
          }
          const pending = await this.opts.sqliteStore.getPendingOutboxOperations(
            this.opts.workspaceKey
          );
          this.emitUiState(pending.length);
        } catch {
          // ignore
        }
      });

      es.onerror = () => {
        this.sseConnected = false;
        es.close();
        this.eventSource = null;
        this.scheduleSseReconnect();
      };
    } catch {
      this.sseConnected = false;
      this.scheduleSseReconnect();
    } finally {
      this.sseConnecting = false;
    }
  }

  private scheduleSseReconnect(overrideDelayMs?: number): void {
    if (
      this.destroyed ||
      this.reconnectTimer ||
      this.ssePausedForAuth ||
      this.syncPausedForPermanentError ||
      this.sseExhausted
    ) {
      return;
    }
    if (this.sseRetryAttempt >= this.maxSseRetries) {
      this.sseExhausted = true;
      return;
    }
    this.sseRetryAttempt += 1;
    const delayMs =
      overrideDelayMs ?? this.computeBackoffDelayWithJitter(this.sseRetryAttempt);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectSseStream();
    }, delayMs);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.restoreRetryTimer) clearTimeout(this.restoreRetryTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }
}
