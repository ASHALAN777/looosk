import type {
  DetailedSyncState,
  DrivePullResult,
  SyncConflictUiRecord,
  SyncQueueOperation,
  WorkspaceBackupSnapshot,
  WorkspaceSyncUiState,
} from '../types/crm';
import type { LocalSqliteOutboxOp, SqliteWorkspaceStore } from './sqliteWorkspaceStore.ts';
import {
  createOnlineSaveCoordinator,
  generateIdempotencyKey,
  type OnlineSaveCoordinatorSnapshot,
  type PendingMemoryDraft,
} from './onlineSaveCoordinator.ts';
import {
  applyConfirmedRecordToSnapshot,
  buildRevisionMapFromRestore,
  createEmptyWorkspaceSnapshot,
  mapEntityTypeToSyncModule,
  normalizeSyncOpType,
  recordRevisionKey,
  stripDatesToJsonPayload,
  type RestorePendingRecordLike,
} from './pgCrmMapper.ts';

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
  driveSync?: {
    driveConnectionStatus: string;
    driveSyncStatus: 'idle' | 'pending' | 'syncing' | 'synced' | 'failed' | 'needs_reconnect';
    driveReconnectRequired: boolean;
    pendingOpsCount: number;
    failedOpsCount: number;
    syncedOpsCount: number;
    lastSyncedSeqNo: number;
    lastVerifiedDriveSaveAt: string | null;
    nextRetryAt: string | null;
    lastError: string | null;
    parquetCodec: string;
  };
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
  pendingRecords?: RestorePendingRecordLike[];
  openConflicts: SyncConflictUiRecord[];
  cloudError: { code: string; message: string } | null;
}

export interface DirectCommitInput {
  entityType: SyncQueueOperation['entityType'] | string;
  operation: SyncQueueOperation['operation'] | string;
  recordId: string;
  payload?: Record<string, unknown>;
  changedFields?: string[];
  baseSnapshot?: Record<string, unknown>;
  baseRevision?: number;
  idempotencyKey?: string;
}

export interface DirectCommitResult {
  ok: boolean;
  confirmed: boolean;
  blocked: boolean;
  status?: 'accepted' | 'duplicate' | 'conflict' | 'rejected' | 'skipped';
  httpStatus?: number;
  permanent?: boolean;
  draftId?: string;
  idempotencyKey: string;
  serverSeq?: number;
  record?: {
    module?: string;
    recordId?: string;
    currentRevision?: number;
    isDeleted?: boolean;
    data?: Record<string, unknown>;
  };
  conflict?: SyncConflictUiRecord;
  currentRecord?: Record<string, unknown> | null;
  autoMergedFields?: string[];
  error?: string;
}

export interface DirectBatchCommitResult {
  ok: boolean;
  allConfirmed: boolean;
  confirmedCount: number;
  acceptedCount: number;
  duplicateCount: number;
  conflictCount: number;
  rejectedCount: number;
  transientFailureCount: number;
  confirmedKeys: Set<string>;
  results: DirectCommitResult[];
  error?: string;
}

export function createLogicalActionId(prefix = 'act'): string {
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 16) || 'act';
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${safePrefix}_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
  }
  const rand = Math.random().toString(36).slice(2, 12);
  return `${safePrefix}_${Date.now().toString(36)}_${rand}`;
}

export function buildDeterministicIdempotencyKey(parts: string[]): string {
  const joined = parts.join('|');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < joined.length; i += 1) {
    const ch = joined.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  const prefix = parts[0]?.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'op';
  return `det_${prefix}_${hex1}${hex2}`;
}

interface DirectPendingDraftMeta {
  module: string;
  opType: 'create' | 'update' | 'delete' | 'restore' | 'settings_update';
  baseRevision: number;
  changedFields?: string[];
  baseSnapshot?: Record<string, unknown>;
  conflict?: SyncConflictUiRecord;
  currentRecord?: Record<string, unknown> | null;
  autoMergedFields?: string[];
  ackRecord?: DirectCommitResult['record'];
  ackStatus?: 'accepted' | 'duplicate';
  permanent?: boolean;
  httpStatus?: number;
}

export function isPermanentSyncErrorStatus(status: number): boolean {
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 422;
}

export function isTransientSyncErrorStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

export function formatPostgresNetworkError(
  err: unknown,
  context: 'restore' | 'save' | 'batch'
): string {
  const raw = err instanceof Error ? err.message.trim() : '';
  const lower = raw.toLowerCase();
  const isGenericNetworkFailure =
    !raw ||
    lower === 'failed to fetch' ||
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('load failed') ||
    lower.includes('network request failed') ||
    lower.includes('aborted') ||
    lower.includes('abort') ||
    lower.includes('timed out') ||
    lower.includes('timeout');
  if (isGenericNetworkFailure) {
    if (context === 'restore') {
      return 'Unable to connect to your CRM database. Changes have not been confirmed as saved.';
    }
    if (context === 'batch') {
      return 'Unable to connect to your CRM database. Batch changes have not been confirmed as saved; drafts are held temporarily in memory.';
    }
    return 'Unable to connect to your CRM database. Changes have not been confirmed as saved; your draft is held temporarily in memory.';
  }
  return raw;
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
  driveReconnectRequired?: boolean;
  driveSyncStatus?: 'idle' | 'pending' | 'syncing' | 'synced' | 'failed' | 'needs_reconnect' | null;
  pendingDriveOpsCount?: number;
  failedDriveOpsCount?: number;
}): DetailedSyncState {
  if (params.restoring) return 'restoring';
  if (params.openConflictsCount > 0) return 'conflict';
  if (
    params.archivalStatus === 'auth_expired' ||
    params.driveReconnectRequired ||
    params.driveSyncStatus === 'needs_reconnect'
  ) {
    return 'drive-needs-reconnect';
  }
  if (params.archivalStatus === 'archiving' || params.driveSyncStatus === 'syncing') {
    return 'archiving';
  }
  if (params.archivalStatus === 'verifying') return 'verifying-backup';
  if (!params.isOnline || params.pendingOutboxCount > 0) {
    return params.postgresAvailable ? 'saved-device' : 'pg-unavailable';
  }
  if (!params.postgresAvailable) return 'pg-unavailable';
  if ((params.failedDriveOpsCount ?? 0) > 0 || params.driveSyncStatus === 'failed') {
    return 'drive-sync-failed';
  }
  if ((params.pendingDriveOpsCount ?? 0) > 0 || params.driveSyncStatus === 'pending') {
    return 'waiting-archive';
  }
  if (params.driveSyncStatus !== null && params.driveSyncStatus !== undefined) {
    if (
      params.driveSyncStatus === 'synced' &&
      (params.pendingDriveOpsCount ?? 0) === 0 &&
      (params.failedDriveOpsCount ?? 0) === 0
    ) {
      return 'backed-up';
    }
  }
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
  sqliteStore?: SqliteWorkspaceStore;
  directPostgresMode?: boolean;
  getAuthHeaders: () => Promise<Record<string, string>>;
  onRemoteStateApplied: (snapshot: WorkspaceBackupSnapshot) => void;
  onSyncUiStateChange: (uiState: WorkspaceSyncUiState) => void;
  onSessionInvalidated?: (reason: string) => void;
  fetchImpl?: typeof fetch;
  isBrowserOnline?: () => boolean;
}

export class WorkspaceSyncController {
  private readonly opts: WorkspaceSyncControllerOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly directMode: boolean;
  private readonly directDraftMeta = new Map<string, DirectPendingDraftMeta>();
  private readonly coordinator: ReturnType<
    typeof createOnlineSaveCoordinator<Record<string, unknown>>
  >;
  private inMemorySnapshot: WorkspaceBackupSnapshot | null = null;
  private recordRevisions = new Map<string, number>();
  private ownCommittedRevisions = new Map<string, number>();
  private inFlightByRecord = new Map<string, Promise<unknown>>();
  private inFlightIdenticalOps = new Map<
    string,
    Map<string, Promise<DirectCommitResult>>
  >();
  private restoreError: string | null = null;
  private hasCompletedInitialRestore = false;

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
  private driveConnectionStatus: string | null = null;
  private driveSyncStatus: WorkspaceSyncUiState['driveSyncStatus'] = null;
  private pendingDriveOpsCount = 0;
  private failedDriveOpsCount = 0;
  private lastVerifiedDriveSeq = 0;
  private driveReconnectRequired = false;
  private driveNextRetryAt: string | null = null;
  private driveLastError: string | null = null;
  private parquetCodec: string | null = null;
  private pendingTemporaryOpsCount = 0;
  private openConflicts: SyncConflictUiRecord[] = [];
  private resolvedConflictIds = new Set<string>();
  private processedOpIds = new Set<string>();
  private storageProvider: string;
  private sseConnecting = false;
  private sseRetryAttempt = 0;
  private readonly maxSseRetries = 6;
  private sseExhausted = false;
  private ssePausedForAuth = false;
  private syncPausedForPermanentError = false;
  private permanentErrorCode: number | null = null;
  private restoreRetryAttempt = 0;
  private restoreRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private activeRestoreAbort: AbortController | null = null;
  private readonly maxRestoreRetries = 6;
  private restoreExhausted = false;

  constructor(opts: WorkspaceSyncControllerOptions) {
    this.opts = opts;
    this.storageProvider = opts.storageProvider;
    this.fetchImpl = opts.fetchImpl ?? fetch.bind(globalThis);
    this.directMode = opts.directPostgresMode ?? !opts.sqliteStore;
    this.coordinator = createOnlineSaveCoordinator<Record<string, unknown>>({
      submitToPostgres: (draft) => this.submitDirectDraftToPostgres(draft),
      checkConnectivity: () => this.probePostgresConnectivity(),
      isBrowserOnline: opts.isBrowserOnline,
      onChange: (snap) => {
        if (this.directMode) {
          this.handleCoordinatorStateChange(snap);
        }
      },
    });
  }

  private handleCoordinatorStateChange(
    snap: OnlineSaveCoordinatorSnapshot<Record<string, unknown>>
  ): void {
    if (snap.connectionStatus === 'offline' || snap.connectionStatus === 'postgres_unavailable') {
      this.postgresAvailable = false;
    } else if (
      snap.connectionStatus === 'online' ||
      snap.connectionStatus === 'reconnected_pending_retry'
    ) {
      this.postgresAvailable = true;
    }
    this.emitUiState(snap.pendingCount);
  }

  private async probePostgresConnectivity(): Promise<boolean> {
    if (this.destroyed) return false;
    try {
      const headers = await this.opts.getAuthHeaders();
      if (!headers.Authorization) return false;
      const resp = await this.fetchImpl(
        `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/status`,
        { headers }
      );
      if (!resp.ok) return false;
      const data = (await resp.json().catch(() => null)) as SyncStatusApiResponse | null;
      if (data && data.postgresAvailable) {
        this.postgresAvailable = true;
        this.restoreError = null;
        this.pendingTemporaryOpsCount = data.pendingTemporaryOpsCount;
        this.msUntilArchival = data.msUntilArchival;
        if (
          typeof data.drivePersistenceIdleMinutes === 'number' &&
          data.drivePersistenceIdleMinutes > 0
        ) {
          this.drivePersistenceIdleMinutes = data.drivePersistenceIdleMinutes;
        }
        this.applyStatusStateFromServer(data.state, data.openConflicts || [], data.driveSync);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private getDirectPendingCount(): number {
    return this.coordinator.getSnapshot().pendingCount;
  }

  private async getCurrentPendingOutboxCount(): Promise<number> {
    if (this.directMode || !this.opts.sqliteStore) {
      return this.getDirectPendingCount();
    }
    const pending = await this.opts.sqliteStore
      .getPendingOutboxOperations(this.opts.workspaceKey)
      .catch(() => []);
    return pending.length;
  }

  isDirectPostgresMode(): boolean {
    return this.directMode;
  }

  getInMemorySnapshot(): WorkspaceBackupSnapshot | null {
    return this.inMemorySnapshot;
  }

  getRecordRevision(module: string, recordId: string): number {
    return this.recordRevisions.get(recordRevisionKey(module, recordId)) ?? 0;
  }

  updateStorageProvider(provider: string): void {
    if (this.storageProvider === provider) return;
    this.storageProvider = provider;
    this.emitUiState(this.getDirectPendingCount());
  }

  registerConfirmedRecords(
    records: Array<{
      module: string;
      recordId: string;
      currentRevision: number;
      isDeleted?: boolean;
      data?: Record<string, unknown>;
    }>
  ): void {
    if (this.destroyed || !Array.isArray(records) || records.length === 0) return;
    let snapshot = this.inMemorySnapshot;
    for (const rec of records) {
      if (!rec || typeof rec.module !== 'string' || typeof rec.recordId !== 'string') continue;
      if (typeof rec.currentRevision === 'number' && Number.isFinite(rec.currentRevision) && rec.currentRevision >= 0) {
        const key = recordRevisionKey(rec.module, rec.recordId);
        const existingRev = this.recordRevisions.get(key) ?? 0;
        if (rec.currentRevision >= existingRev) {
          this.recordRevisions.set(key, rec.currentRevision);
          if (rec.data && typeof rec.data === 'object') {
            snapshot = applyConfirmedRecordToSnapshot(snapshot, {
              workspaceId: this.opts.workspaceId,
              module: rec.module,
              recordId: rec.recordId,
              opType: rec.isDeleted ? 'delete' : 'create',
              data: rec.data,
              isDeleted: Boolean(rec.isDeleted),
            });
          }
        }
      }
    }
    this.inMemorySnapshot = snapshot;
  }

  getRestoreError(): string | null {
    return this.restoreError;
  }

  hasInitialRestoreCompleted(): boolean {
    return this.hasCompletedInitialRestore;
  }

  getCoordinatorSnapshot(): OnlineSaveCoordinatorSnapshot<Record<string, unknown>> {
    return this.coordinator.getSnapshot();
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
    pendingMemoryDraftsCount: number;
    postgresAvailable: boolean;
    restoreError: string | null;
    hasCompletedInitialRestore: boolean;
  } {
    const pendingMemoryDraftsCount = this.getDirectPendingCount();
    return {
      pausedForPermanentError: this.syncPausedForPermanentError,
      permanentErrorCode: this.permanentErrorCode,
      pendingCount: this.directMode ? pendingMemoryDraftsCount : this.pendingTemporaryOpsCount,
      pendingMemoryDraftsCount,
      postgresAvailable: this.postgresAvailable,
      restoreError: this.restoreError,
      hasCompletedInitialRestore: this.hasCompletedInitialRestore,
    };
  }

  retryConnection(): void {
    if (this.destroyed) return;
    const needsRestore =
      !this.hasCompletedInitialRestore ||
      !this.postgresAvailable ||
      Boolean(this.restoreError);
    const hasPendingDrafts = this.getDirectPendingCount() > 0;
    this.sseRetryAttempt = 0;
    this.sseExhausted = false;
    this.restoreRetryAttempt = 0;
    this.restoreExhausted = false;
    this.syncPausedForPermanentError = false;
    this.permanentErrorCode = null;
    if (needsRestore) {
      this.restoreError = null;
    }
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
    if (this.directMode) {
      if (hasPendingDrafts || !this.postgresAvailable) {
        void this.coordinator.recheckConnection();
      }
    } else {
      void this.refreshStatus();
    }
    if (needsRestore) {
      void this.initializeAndRestore();
    } else if (!this.sseConnected && !this.sseConnecting && !this.ssePausedForAuth) {
      void this.connectSseStream();
    }
  }

  private emitUiState(pendingOutboxCount = 0): void {
    if (this.destroyed) return;
    const isOnline = this.opts.isBrowserOnline
      ? this.opts.isBrowserOnline()
      : typeof navigator === 'undefined'
        ? true
        : navigator.onLine !== false;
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
      storageProvider: this.storageProvider,
      driveReconnectRequired: this.driveReconnectRequired,
      driveSyncStatus: this.driveSyncStatus,
      pendingDriveOpsCount: this.pendingDriveOpsCount,
      failedDriveOpsCount: this.failedDriveOpsCount,
    });

    this.opts.onSyncUiStateChange({
      detailedState,
      storageEngine:
        this.directMode || !this.opts.sqliteStore
          ? 'postgres-direct'
          : this.opts.sqliteStore.getEngineKind(),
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
      restoreError: this.restoreError,
      pendingMemoryDraftsCount: this.getDirectPendingCount(),
      driveConnectionStatus: this.driveConnectionStatus,
      driveSyncStatus: this.driveSyncStatus,
      pendingDriveOpsCount: this.pendingDriveOpsCount,
      failedDriveOpsCount: this.failedDriveOpsCount,
      lastVerifiedDriveSeq: this.lastVerifiedDriveSeq,
      driveReconnectRequired: this.driveReconnectRequired,
      driveNextRetryAt: this.driveNextRetryAt,
      driveLastError: this.driveLastError,
      parquetCodec: this.parquetCodec,
    });
  }

  async commitDirectOperation(input: DirectCommitInput): Promise<DirectCommitResult> {
    const mappedModule = mapEntityTypeToSyncModule(input.entityType);
    const mappedOpType = normalizeSyncOpType(input.operation);

    if (!mappedModule || !mappedOpType) {
      return {
        ok: true,
        confirmed: false,
        blocked: false,
        status: 'skipped',
        idempotencyKey: input.idempotencyKey || generateIdempotencyKey(),
      };
    }

    const revKey = recordRevisionKey(mappedModule, input.recordId);
    const cleanPayload = stripDatesToJsonPayload(input.payload);
    const hasExplicitBaseRevision =
      typeof input.baseRevision === 'number' &&
      Number.isFinite(input.baseRevision) &&
      input.baseRevision >= 0;

    // Build deterministic signature for identical in-flight duplicate detection.
    // Reuses the pending promise & idempotency key instead of sending a second POST with a new key.
    const sortedKeys = Object.keys(cleanPayload).sort();
    const signaturePayload: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      if (k === 'updatedAt' || k === 'leadScoreBreakdown') continue;
      signaturePayload[k] = cleanPayload[k];
    }
    const normalizedChangedFields = input.changedFields
      ? input.changedFields
          .filter((f) => f !== 'updatedAt' && f !== 'leadScoreBreakdown')
          .sort()
      : null;
    const opSignature = JSON.stringify({
      module: mappedModule,
      recordId: input.recordId,
      opType: mappedOpType,
      baseRevision: hasExplicitBaseRevision ? input.baseRevision : null,
      changedFields: normalizedChangedFields,
      payload: signaturePayload,
    });

    const existingIdentical = this.inFlightIdenticalOps.get(revKey)?.get(opSignature);
    if (existingIdentical) {
      return existingIdentical;
    }

    // Capture the base revision at the moment this call started so we NEVER silently
    // adopt an intervening SSE revision from another session while waiting in the queue.
    const initialBaseRevision = hasExplicitBaseRevision
      ? input.baseRevision!
      : this.getRecordRevision(mappedModule, input.recordId);
    const priorOwnCommittedRev = this.ownCommittedRevisions.get(revKey) ?? 0;

    const idempotencyKey = input.idempotencyKey || generateIdempotencyKey();
    const draftId = `${mappedModule}:${input.recordId}:${idempotencyKey}`;
    const coordinatorOp: 'create' | 'update' | 'delete' =
      mappedOpType === 'create'
        ? 'create'
        : mappedOpType === 'delete'
          ? 'delete'
          : 'update';

    const previousInFlight = hasExplicitBaseRevision
      ? null
      : (this.inFlightByRecord.get(revKey) ?? null);

    const runOperation = async (): Promise<DirectCommitResult> => {
      if (previousInFlight) {
        await previousInFlight.catch(() => undefined);
      }

      // If caller supplied an explicit baseRevision (e.g. captured when edit form opened),
      // ALWAYS preserve it verbatim. Otherwise, advance ONLY over this tab's own newly
      // committed write — never over an intervening SSE update from another session.
      let effectiveBaseRevision = initialBaseRevision;
      if (!hasExplicitBaseRevision) {
        const latestOwnCommittedRev = this.ownCommittedRevisions.get(revKey) ?? 0;
        if (latestOwnCommittedRev > priorOwnCommittedRev) {
          effectiveBaseRevision = Math.max(initialBaseRevision, latestOwnCommittedRev);
        }
      }

      this.directDraftMeta.set(draftId, {
        module: mappedModule,
        opType: mappedOpType,
        baseRevision: effectiveBaseRevision,
        changedFields: input.changedFields,
        baseSnapshot: input.baseSnapshot ? stripDatesToJsonPayload(input.baseSnapshot) : undefined,
      });

      const result = await this.coordinator.saveOperation({
        entityType: mappedModule,
        operation: coordinatorOp,
        recordId: input.recordId,
        payload: cleanPayload,
        idempotencyKey,
        draftId,
      });

      const meta = this.directDraftMeta.get(draftId);

    if (result.confirmed) {
      const ackRecord = meta?.ackRecord;
      const ackStatus = meta?.ackStatus ?? 'accepted';
      const autoMergedFields = meta?.autoMergedFields ?? [];
      this.directDraftMeta.delete(draftId);
      return {
        ok: true,
        confirmed: true,
        blocked: false,
        status: ackStatus,
        httpStatus: 200,
        draftId,
        idempotencyKey,
        serverSeq: result.serverSeq,
        record: ackRecord,
        autoMergedFields,
      };
    }

    if (meta?.conflict) {
      const conflict = meta.conflict;
      const currentRecord = meta.currentRecord ?? null;
      return {
        ok: false,
        confirmed: false,
        blocked: true,
        status: 'conflict',
        httpStatus: 409,
        draftId,
        idempotencyKey,
        conflict,
        currentRecord,
        error: result.error,
      };
    }

    if (meta?.permanent) {
      const httpStatus = meta.httpStatus;
      this.directDraftMeta.delete(draftId);
      this.coordinator.discardPendingDraft(draftId);
      return {
        ok: false,
        confirmed: false,
        blocked: true,
        status: 'rejected',
        permanent: true,
        httpStatus,
        draftId,
        idempotencyKey,
        error: result.error,
      };
    }

    return {
      ok: false,
      confirmed: false,
      blocked: true,
      httpStatus: meta?.httpStatus,
      draftId,
      idempotencyKey,
      error: result.error,
    };
    };

    const opPromise = runOperation();
    let recSigMap = this.inFlightIdenticalOps.get(revKey);
    if (!recSigMap) {
      recSigMap = new Map();
      this.inFlightIdenticalOps.set(revKey, recSigMap);
    }
    recSigMap.set(opSignature, opPromise);
    if (!hasExplicitBaseRevision) {
      this.inFlightByRecord.set(revKey, opPromise);
    }
    try {
      return await opPromise;
    } finally {
      const currentMap = this.inFlightIdenticalOps.get(revKey);
      if (currentMap?.get(opSignature) === opPromise) {
        currentMap.delete(opSignature);
        if (currentMap.size === 0) {
          this.inFlightIdenticalOps.delete(revKey);
        }
      }
      if (this.inFlightByRecord.get(revKey) === opPromise) {
        this.inFlightByRecord.delete(revKey);
      }
    }
  }

  async commitDirectBatch(
    inputs: DirectCommitInput[],
    options?: { chunkSize?: number }
  ): Promise<DirectBatchCommitResult> {
    const chunkSize = Math.max(1, Math.min(100, Math.floor(options?.chunkSize ?? 50)));
    const results: DirectCommitResult[] = [];
    const confirmedKeys = new Set<string>();
    let acceptedCount = 0;
    let duplicateCount = 0;
    let conflictCount = 0;
    let rejectedCount = 0;
    let transientFailureCount = 0;
    let firstError: string | undefined;

    const prepared: Array<{
      input: DirectCommitInput;
      mappedModule: string;
      mappedOpType: 'create' | 'update' | 'delete' | 'restore' | 'settings_update';
      coordinatorOp: 'create' | 'update' | 'delete';
      idempotencyKey: string;
      draftId: string;
      baseRevision: number;
      cleanPayload: Record<string, unknown>;
    }> = [];

    for (const input of inputs) {
      const idempotencyKey = input.idempotencyKey || generateIdempotencyKey();
      const mappedModule = mapEntityTypeToSyncModule(input.entityType);
      const mappedOpType = normalizeSyncOpType(input.operation);
      if (!mappedModule || !mappedOpType) {
        results.push({
          ok: true,
          confirmed: false,
          blocked: false,
          status: 'skipped',
          idempotencyKey,
        });
        continue;
      }
      const cleanPayload = stripDatesToJsonPayload(input.payload);
      const baseRevision = this.getRecordRevision(mappedModule, input.recordId);
      const draftId = `${mappedModule}:${input.recordId}:${idempotencyKey}`;
      const coordinatorOp: 'create' | 'update' | 'delete' =
        mappedOpType === 'create'
          ? 'create'
          : mappedOpType === 'delete'
            ? 'delete'
            : 'update';
      prepared.push({
        input,
        mappedModule,
        mappedOpType,
        coordinatorOp,
        idempotencyKey,
        draftId,
        baseRevision,
        cleanPayload,
      });
    }

    if (prepared.length === 0) {
      return {
        ok: true,
        allConfirmed: true,
        confirmedCount: 0,
        acceptedCount: 0,
        duplicateCount: 0,
        conflictCount: 0,
        rejectedCount: 0,
        transientFailureCount: 0,
        confirmedKeys,
        results,
      };
    }

    let headers: Record<string, string>;
    try {
      headers = await this.opts.getAuthHeaders();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to obtain authentication token.';
      for (const item of prepared) {
        transientFailureCount += 1;
        this.directDraftMeta.set(item.draftId, {
          module: item.mappedModule,
          opType: item.mappedOpType,
          baseRevision: item.baseRevision,
          changedFields: item.input.changedFields,
          ...(item.input.baseSnapshot
            ? { baseSnapshot: stripDatesToJsonPayload(item.input.baseSnapshot) }
            : {}),
        });
        this.coordinator.retainPendingDraft({
          entityType: item.mappedModule,
          operation: item.coordinatorOp,
          recordId: item.input.recordId,
          payload: item.cleanPayload,
          idempotencyKey: item.idempotencyKey,
          draftId: item.draftId,
          error: msg,
          markUnavailable: true,
        });
        results.push({
          ok: false,
          confirmed: false,
          blocked: true,
          draftId: item.draftId,
          idempotencyKey: item.idempotencyKey,
          error: msg,
        });
      }
      this.emitUiState(this.getDirectPendingCount());
      return {
        ok: false,
        allConfirmed: false,
        confirmedCount: 0,
        acceptedCount: 0,
        duplicateCount: 0,
        conflictCount: 0,
        rejectedCount: 0,
        transientFailureCount,
        confirmedKeys,
        results,
        error: msg,
      };
    }

    if (!headers.Authorization) {
      const msg = 'Authentication is required to save changes to PostgreSQL.';
      for (const item of prepared) {
        rejectedCount += 1;
        results.push({
          ok: false,
          confirmed: false,
          blocked: true,
          status: 'rejected',
          permanent: true,
          httpStatus: 401,
          draftId: item.draftId,
          idempotencyKey: item.idempotencyKey,
          error: msg,
        });
      }
      return {
        ok: false,
        allConfirmed: false,
        confirmedCount: 0,
        acceptedCount: 0,
        duplicateCount: 0,
        conflictCount: 0,
        rejectedCount,
        transientFailureCount: 0,
        confirmedKeys,
        results,
        error: msg,
      };
    }

    const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    if (!browserOnline) {
      const msg = 'Offline — batch save blocked and kept in browser memory until you reconnect.';
      this.postgresAvailable = false;
      for (const item of prepared) {
        transientFailureCount += 1;
        this.directDraftMeta.set(item.draftId, {
          module: item.mappedModule,
          opType: item.mappedOpType,
          baseRevision: item.baseRevision,
          changedFields: item.input.changedFields,
        });
        this.coordinator.retainPendingDraft({
          entityType: item.mappedModule,
          operation: item.coordinatorOp,
          recordId: item.input.recordId,
          payload: item.cleanPayload,
          idempotencyKey: item.idempotencyKey,
          draftId: item.draftId,
          error: msg,
          markUnavailable: true,
        });
        results.push({
          ok: false,
          confirmed: false,
          blocked: true,
          draftId: item.draftId,
          idempotencyKey: item.idempotencyKey,
          error: msg,
        });
      }
      this.emitUiState(this.getDirectPendingCount());
      return {
        ok: false,
        allConfirmed: false,
        confirmedCount: 0,
        acceptedCount: 0,
        duplicateCount: 0,
        conflictCount: 0,
        rejectedCount: 0,
        transientFailureCount,
        confirmedKeys,
        results,
        error: msg,
      };
    }

    for (let i = 0; i < prepared.length; i += chunkSize) {
      const chunk = prepared.slice(i, i + chunkSize);
      const clientCreatedAt = new Date().toISOString();
      const bodyPayload = {
        operations: chunk.map((item) => {
          const opBody: Record<string, unknown> = {
            operationId: item.idempotencyKey,
            idempotencyKey: item.idempotencyKey,
            module: item.mappedModule,
            recordId: item.input.recordId,
            opType: item.mappedOpType,
            baseRevision: item.baseRevision,
            payload: item.cleanPayload,
            clientCreatedAt,
          };
          if (item.input.changedFields && item.input.changedFields.length > 0) {
            opBody.changedFields = item.input.changedFields;
          }
          if (item.input.baseSnapshot) {
            opBody.baseSnapshot = stripDatesToJsonPayload(item.input.baseSnapshot);
          }
          return opBody;
        }),
      };

      let resp: Response;
      try {
        resp = await this.fetchImpl(
          `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/operations/batch`,
          {
            method: 'POST',
            headers: {
              ...headers,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(bodyPayload),
          }
        );
      } catch (err) {
        const msg = formatPostgresNetworkError(err, 'batch');
        firstError = firstError || msg;
        this.postgresAvailable = false;
        for (const item of chunk) {
          transientFailureCount += 1;
          this.directDraftMeta.set(item.draftId, {
            module: item.mappedModule,
            opType: item.mappedOpType,
            baseRevision: item.baseRevision,
            changedFields: item.input.changedFields,
            ...(item.input.baseSnapshot
              ? { baseSnapshot: stripDatesToJsonPayload(item.input.baseSnapshot) }
              : {}),
          });
          this.coordinator.retainPendingDraft({
            entityType: item.mappedModule,
            operation: item.coordinatorOp,
            recordId: item.input.recordId,
            payload: item.cleanPayload,
            idempotencyKey: item.idempotencyKey,
            draftId: item.draftId,
            error: msg,
            markUnavailable: true,
          });
          results.push({
            ok: false,
            confirmed: false,
            blocked: true,
            draftId: item.draftId,
            idempotencyKey: item.idempotencyKey,
            error: msg,
          });
        }
        continue;
      }

      if (isPermanentSyncErrorStatus(resp.status)) {
        const errBody = (await resp.json().catch(() => ({}))) as { error?: string };
        const msg = errBody.error || `Batch save rejected (${resp.status}).`;
        firstError = firstError || msg;
        if (resp.status === 401) {
          this.ssePausedForAuth = true;
        }
        for (const item of chunk) {
          rejectedCount += 1;
          results.push({
            ok: false,
            confirmed: false,
            blocked: true,
            status: 'rejected',
            permanent: true,
            httpStatus: resp.status,
            draftId: item.draftId,
            idempotencyKey: item.idempotencyKey,
            error: msg,
          });
        }
        continue;
      }

      if (isTransientSyncErrorStatus(resp.status) || !resp.ok) {
        const errBody = (await resp.json().catch(() => ({}))) as { error?: string };
        const msg =
          errBody.error ||
          (resp.status === 503
            ? 'PostgreSQL database is temporarily unavailable. Unconfirmed batch drafts are preserved in memory.'
            : `PostgreSQL batch save failed (${resp.status}). Drafts are preserved in memory.`);
        firstError = firstError || msg;
        this.postgresAvailable = false;
        for (const item of chunk) {
          transientFailureCount += 1;
          this.directDraftMeta.set(item.draftId, {
            module: item.mappedModule,
            opType: item.mappedOpType,
            baseRevision: item.baseRevision,
            changedFields: item.input.changedFields,
            ...(item.input.baseSnapshot
              ? { baseSnapshot: stripDatesToJsonPayload(item.input.baseSnapshot) }
              : {}),
          });
          this.coordinator.retainPendingDraft({
            entityType: item.mappedModule,
            operation: item.coordinatorOp,
            recordId: item.input.recordId,
            payload: item.cleanPayload,
            idempotencyKey: item.idempotencyKey,
            draftId: item.draftId,
            error: msg,
            markUnavailable: true,
          });
          results.push({
            ok: false,
            confirmed: false,
            blocked: true,
            httpStatus: resp.status,
            draftId: item.draftId,
            idempotencyKey: item.idempotencyKey,
            error: msg,
          });
        }
        continue;
      }

      const body = (await resp.json().catch(() => null)) as {
        results?: Array<{
          operationId: string;
          idempotencyKey: string;
          module: string;
          recordId: string;
          ok: boolean;
          status: 'accepted' | 'duplicate' | 'conflict' | 'rejected' | 'error';
          httpStatus: number;
          operation?: {
            operationId?: string;
            seqNo: number;
            resultingRevision: number;
            payload?: Record<string, unknown>;
          };
          record?: {
            module?: string;
            recordId?: string;
            currentRevision?: number;
            isDeleted?: boolean;
            data?: Record<string, unknown>;
          };
          conflict?: SyncConflictUiRecord;
          currentRecord?: Record<string, unknown> | null;
          autoMergedFields?: string[];
          error?: string;
        }>;
        state?: SyncStatusApiResponse['state'] | null;
      } | null;

      if (!body || !Array.isArray(body.results)) {
        const msg = 'Server did not return a valid PostgreSQL batch commit confirmation.';
        firstError = firstError || msg;
        for (const item of chunk) {
          transientFailureCount += 1;
          this.directDraftMeta.set(item.draftId, {
            module: item.mappedModule,
            opType: item.mappedOpType,
            baseRevision: item.baseRevision,
            changedFields: item.input.changedFields,
            ...(item.input.baseSnapshot
              ? { baseSnapshot: stripDatesToJsonPayload(item.input.baseSnapshot) }
              : {}),
          });
          this.coordinator.retainPendingDraft({
            entityType: item.mappedModule,
            operation: item.coordinatorOp,
            recordId: item.input.recordId,
            payload: item.cleanPayload,
            idempotencyKey: item.idempotencyKey,
            draftId: item.draftId,
            error: msg,
            markUnavailable: true,
          });
          results.push({
            ok: false,
            confirmed: false,
            blocked: true,
            httpStatus: 502,
            draftId: item.draftId,
            idempotencyKey: item.idempotencyKey,
            error: msg,
          });
        }
        continue;
      }

      this.postgresAvailable = true;
      this.restoreError = null;
      const byIdem = new Map(body.results.map((r) => [r.idempotencyKey, r]));

      for (const item of chunk) {
        const r = byIdem.get(item.idempotencyKey);
        if (!r) {
          const msg = `Missing server confirmation for ${item.mappedModule}:${item.input.recordId}.`;
          firstError = firstError || msg;
          transientFailureCount += 1;
          this.directDraftMeta.set(item.draftId, {
            module: item.mappedModule,
            opType: item.mappedOpType,
            baseRevision: item.baseRevision,
            changedFields: item.input.changedFields,
            ...(item.input.baseSnapshot
              ? { baseSnapshot: stripDatesToJsonPayload(item.input.baseSnapshot) }
              : {}),
          });
          this.coordinator.retainPendingDraft({
            entityType: item.mappedModule,
            operation: item.coordinatorOp,
            recordId: item.input.recordId,
            payload: item.cleanPayload,
            idempotencyKey: item.idempotencyKey,
            draftId: item.draftId,
            error: msg,
          });
          results.push({
            ok: false,
            confirmed: false,
            blocked: true,
            draftId: item.draftId,
            idempotencyKey: item.idempotencyKey,
            error: msg,
          });
          continue;
        }

        if (r.ok && (r.status === 'accepted' || r.status === 'duplicate') && r.operation) {
          this.processedOpIds.add(item.idempotencyKey);
          if (r.operation.operationId) {
            this.processedOpIds.add(r.operation.operationId);
          }
          this.lastSeenSeqNo = Math.max(this.lastSeenSeqNo, r.operation.seqNo);
          if (r.status === 'accepted') {
            acceptedCount += 1;
            this.pendingTemporaryOpsCount += 1;
          } else {
            duplicateCount += 1;
          }
          const nextRev = r.record?.currentRevision ?? r.operation.resultingRevision;
          if (typeof nextRev === 'number' && Number.isFinite(nextRev)) {
            const key = recordRevisionKey(item.mappedModule, item.input.recordId);
            const prevRev = this.recordRevisions.get(key) ?? 0;
            this.recordRevisions.set(key, Math.max(prevRev, nextRev));
          }
          this.inMemorySnapshot = applyConfirmedRecordToSnapshot(this.inMemorySnapshot, {
            workspaceId: this.opts.workspaceId,
            module: item.mappedModule,
            recordId: item.input.recordId,
            opType: item.mappedOpType,
            data: r.record?.data ?? item.cleanPayload,
            isDeleted: r.record?.isDeleted ?? item.mappedOpType === 'delete',
          });
          this.directDraftMeta.delete(item.draftId);
          this.coordinator.discardPendingDraft(item.draftId);
          confirmedKeys.add(recordRevisionKey(item.mappedModule, item.input.recordId));
          results.push({
            ok: true,
            confirmed: true,
            blocked: false,
            status: r.status,
            httpStatus: 200,
            draftId: item.draftId,
            idempotencyKey: item.idempotencyKey,
            serverSeq: r.operation.seqNo,
            record: r.record,
            autoMergedFields: r.autoMergedFields ?? [],
          });
        } else if (r.status === 'conflict') {
          conflictCount += 1;
          const msg = r.error || 'Conflicting edit detected in PostgreSQL.';
          firstError = firstError || msg;
          if (r.conflict && !this.resolvedConflictIds.has(r.conflict.conflictId)) {
            this.openConflicts = [
              r.conflict,
              ...this.openConflicts.filter((c) => c.conflictId !== r.conflict!.conflictId),
            ];
            this.directDraftMeta.set(item.draftId, {
              module: item.mappedModule,
              opType: item.mappedOpType,
              baseRevision: item.baseRevision,
              changedFields: item.input.changedFields,
              conflict: r.conflict,
              currentRecord: r.currentRecord ?? null,
            });
          }
          results.push({
            ok: false,
            confirmed: false,
            blocked: true,
            status: 'conflict',
            httpStatus: 409,
            draftId: item.draftId,
            idempotencyKey: item.idempotencyKey,
            conflict: r.conflict,
            currentRecord: r.currentRecord ?? null,
            error: msg,
          });
        } else {
          rejectedCount += 1;
          const msg = r.error || `Operation rejected (${r.httpStatus}).`;
          firstError = firstError || msg;
          this.directDraftMeta.delete(item.draftId);
          results.push({
            ok: false,
            confirmed: false,
            blocked: true,
            status: 'rejected',
            permanent: true,
            httpStatus: r.httpStatus,
            draftId: item.draftId,
            idempotencyKey: item.idempotencyKey,
            error: msg,
          });
        }
      }

      if (body.state) {
        this.applyStatusStateFromServer(body.state, this.openConflicts);
      }
    }

    this.emitUiState(this.getDirectPendingCount());
    const allConfirmed =
      conflictCount === 0 && rejectedCount === 0 && transientFailureCount === 0;
    return {
      ok: allConfirmed,
      allConfirmed,
      confirmedCount: acceptedCount + duplicateCount,
      acceptedCount,
      duplicateCount,
      conflictCount,
      rejectedCount,
      transientFailureCount,
      confirmedKeys,
      results,
      ...(firstError ? { error: firstError } : {}),
    };
  }

  private async submitDirectDraftToPostgres(
    draft: PendingMemoryDraft<Record<string, unknown>>
  ): Promise<{
    ok: boolean;
    status?: number;
    serverSeq?: number;
    error?: string;
    transient?: boolean;
  }> {
    if (this.destroyed) {
      return {
        ok: false,
        transient: true,
        error: 'Sync controller was shut down before save could complete.',
      };
    }

    const meta = this.directDraftMeta.get(draft.draftId);
    const moduleName = meta?.module ?? draft.entityType;
    const opType = meta?.opType ?? draft.operation;
    const baseRevision = meta?.baseRevision ?? this.getRecordRevision(moduleName, draft.recordId);

    let headers: Record<string, string>;
    try {
      headers = await this.opts.getAuthHeaders();
    } catch (err) {
      return {
        ok: false,
        transient: true,
        error: err instanceof Error ? err.message : 'Unable to obtain authentication token.',
      };
    }
    if (!headers.Authorization) {
      if (meta) {
        meta.permanent = true;
        meta.httpStatus = 401;
      }
      return {
        ok: false,
        status: 401,
        transient: false,
        error: 'Authentication is required to save changes to PostgreSQL.',
      };
    }

    const bodyPayload: Record<string, unknown> = {
      operationId: draft.idempotencyKey,
      idempotencyKey: draft.idempotencyKey,
      module: moduleName,
      recordId: draft.recordId,
      opType,
      baseRevision,
      payload: draft.payload,
      clientCreatedAt: draft.createdAtIso,
    };
    if (meta?.changedFields && meta.changedFields.length > 0) {
      bodyPayload.changedFields = meta.changedFields;
    }
    if (meta?.baseSnapshot) {
      bodyPayload.baseSnapshot = meta.baseSnapshot;
    }

    let resp: Response;
    try {
      resp = await this.fetchImpl(
        `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/operations`,
        {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(bodyPayload),
        }
      );
    } catch (err) {
      this.postgresAvailable = false;
      if (meta) meta.httpStatus = undefined;
      return {
        ok: false,
        transient: true,
        error: formatPostgresNetworkError(err, 'save'),
      };
    }

    if (meta) meta.httpStatus = resp.status;

    if (resp.status === 409) {
      this.postgresAvailable = true;
      const body = (await resp.json().catch(() => ({}))) as {
        conflict?: SyncConflictUiRecord;
        currentRecord?: Record<string, unknown> | null;
        state?: SyncStatusApiResponse['state'];
        error?: string;
      };
      if (body.conflict && !this.resolvedConflictIds.has(body.conflict.conflictId)) {
        if (meta) {
          meta.conflict = body.conflict;
          meta.currentRecord = body.currentRecord ?? null;
        }
        this.openConflicts = [
          body.conflict,
          ...this.openConflicts.filter((c) => c.conflictId !== body.conflict!.conflictId),
        ];
      }
      if (body.state) {
        this.applyStatusStateFromServer(body.state, this.openConflicts);
      }
      this.emitUiState(this.getDirectPendingCount());
      return {
        ok: false,
        status: 409,
        transient: false,
        error: body.error || 'A conflicting edit exists in PostgreSQL. Review and resolve it.',
      };
    }

    if (isPermanentSyncErrorStatus(resp.status)) {
      const errBody = (await resp.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
      };
      if (meta) meta.permanent = true;
      if (resp.status === 401) {
        this.ssePausedForAuth = true;
      }
      return {
        ok: false,
        status: resp.status,
        transient: false,
        error: errBody.error || `Save rejected (${resp.status}).`,
      };
    }

    if (isTransientSyncErrorStatus(resp.status) || !resp.ok) {
      const errBody = (await resp.json().catch(() => ({}))) as {
        error?: string;
        code?: string;
      };
      this.postgresAvailable = false;
      return {
        ok: false,
        status: resp.status,
        transient: true,
        error:
          errBody.error ||
          (resp.status === 503
            ? 'PostgreSQL database is temporarily unavailable. Your draft is preserved in memory.'
            : `PostgreSQL save failed (${resp.status}). Your draft is preserved in memory.`),
      };
    }

    const ack = (await resp.json()) as {
      ok?: boolean;
      status?: 'accepted' | 'duplicate';
      operation?: {
        operationId?: string;
        seqNo: number;
        resultingRevision: number;
        payload?: Record<string, unknown>;
      };
      record?: {
        module?: string;
        recordId?: string;
        currentRevision?: number;
        isDeleted?: boolean;
        data?: Record<string, unknown>;
      };
      state?: SyncStatusApiResponse['state'];
      autoMergedFields?: string[];
    };

    if (!ack.ok || !ack.operation || typeof ack.operation.seqNo !== 'number') {
      return {
        ok: false,
        status: 502,
        transient: true,
        error: 'Server did not return a valid PostgreSQL commit confirmation.',
      };
    }

    this.postgresAvailable = true;
    this.restoreError = null;
    this.processedOpIds.add(draft.idempotencyKey);
    if (ack.operation.operationId) {
      this.processedOpIds.add(ack.operation.operationId);
    }
    this.lastSeenSeqNo = Math.max(this.lastSeenSeqNo, ack.operation.seqNo);
    if (ack.status !== 'duplicate') {
      this.pendingTemporaryOpsCount += 1;
    }

    const nextRev = ack.record?.currentRevision ?? ack.operation.resultingRevision;
    if (typeof nextRev === 'number' && Number.isFinite(nextRev)) {
      const key = recordRevisionKey(moduleName, draft.recordId);
      const prevRev = this.recordRevisions.get(key) ?? 0;
      const monotonicRev = Math.max(prevRev, nextRev);
      this.recordRevisions.set(key, monotonicRev);
      const prevOwn = this.ownCommittedRevisions.get(key) ?? 0;
      this.ownCommittedRevisions.set(key, Math.max(prevOwn, nextRev));
    }

    this.inMemorySnapshot = applyConfirmedRecordToSnapshot(this.inMemorySnapshot, {
      workspaceId: this.opts.workspaceId,
      module: moduleName,
      recordId: draft.recordId,
      opType,
      data: ack.record?.data ?? draft.payload,
      isDeleted: ack.record?.isDeleted ?? opType === 'delete',
    });

    if (ack.state) {
      this.applyStatusStateFromServer(ack.state, this.openConflicts);
    }

    if (meta) {
      meta.ackRecord = ack.record;
      meta.ackStatus = ack.status ?? 'accepted';
      meta.autoMergedFields = ack.autoMergedFields ?? [];
    }

    return {
      ok: true,
      status: 200,
      serverSeq: ack.operation.seqNo,
    };
  }

  async retryPendingDrafts(): Promise<{ confirmedCount: number; failedCount: number }> {
    const res = await this.coordinator.retryPendingDraftsExplicitly((draft) => {
      const meta = this.directDraftMeta.get(draft.draftId);
      // Do not blindly re-POST conflicted (409) drafts — those belong in the Conflict Resolution Drawer.
      return !meta?.conflict;
    });
    if (res.confirmedCount > 0 && this.inMemorySnapshot && !this.destroyed) {
      this.opts.onRemoteStateApplied(this.inMemorySnapshot);
    }
    this.emitUiState(this.getDirectPendingCount());
    return res;
  }

  discardPendingDraft(draftId: string): void {
    this.directDraftMeta.delete(draftId);
    this.coordinator.discardPendingDraft(draftId);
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

    const pendingBeforeCount = await this.getCurrentPendingOutboxCount();
    this.emitUiState(pendingBeforeCount);

    let restoreSucceeded = false;
    const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.activeRestoreAbort = abortController;
    const restoreTimeout = abortController
      ? setTimeout(() => {
          abortController.abort();
        }, 20_000)
      : null;

    try {
      let lastVerifiedWatermark = 0;
      let lastVerifiedManifestSha256: string | null = null;
      let lastAcceptedSeqNo = 0;

      if (!this.directMode && this.opts.sqliteStore) {
        await this.opts.sqliteStore.migrateFromIndexedDbIfNeeded(this.opts.workspaceKey);
        const meta = await this.opts.sqliteStore.getMeta(this.opts.workspaceKey);
        this.lastSeenSeqNo = meta.lastAcceptedSeqNo;
        lastVerifiedWatermark = meta.lastVerifiedWatermark;
        lastVerifiedManifestSha256 = meta.lastVerifiedManifestSha256;
        lastAcceptedSeqNo = meta.lastAcceptedSeqNo;
      }

      const headers = await this.opts.getAuthHeaders();
      if (!headers.Authorization || this.destroyed) {
        this.restoring = false;
        if (!this.destroyed) {
          this.emitUiState(pendingBeforeCount);
        }
        return;
      }

      const qs = new URLSearchParams();
      if (!this.directMode) {
        if (lastVerifiedWatermark > 0) {
          qs.set('localVerifiedWatermark', String(lastVerifiedWatermark));
        }
        if (lastVerifiedManifestSha256) {
          qs.set('localManifestSha256', lastVerifiedManifestSha256);
        }
        if (lastAcceptedSeqNo > 0) {
          qs.set('localLastSeqNo', String(lastAcceptedSeqNo));
        }
      }

      const queryString = qs.toString();
      const resp = await this.fetchImpl(
        `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/restore${
          queryString ? `?${queryString}` : ''
        }`,
        abortController ? { headers, signal: abortController.signal } : { headers }
      );

      if (this.destroyed) {
        return;
      }

      if (isPermanentSyncErrorStatus(resp.status)) {
        const errBody = (await resp.json().catch(() => ({}))) as { error?: string };
        this.syncPausedForPermanentError = true;
        this.permanentErrorCode = resp.status;
        this.restoreError = errBody.error || `Unable to restore workspace (${resp.status}).`;
        this.restoring = false;
        this.emitUiState(pendingBeforeCount);
        return;
      }

      if (isTransientSyncErrorStatus(resp.status)) {
        const errBody = (await resp.json().catch(() => ({}))) as { error?: string };
        this.postgresAvailable = false;
        this.restoreError =
          errBody.error ||
          (resp.status === 503
            ? 'Unable to connect to your CRM database. Changes have not been confirmed as saved.'
            : `Workspace restore temporarily failed (${resp.status}).`);
        this.restoring = false;
        this.emitUiState(pendingBeforeCount);
        this.scheduleRestoreRetry();
        return;
      }

      if (resp.ok) {
        restoreSucceeded = true;
        this.postgresAvailable = true;
        this.restoreError = null;
        this.restoreRetryAttempt = 0;
        this.restoreExhausted = false;
        this.syncPausedForPermanentError = false;
        this.permanentErrorCode = null;
        const data = (await resp.json()) as RestoreApiResponse;
        this.applyStatusStateFromServer(data.state, data.openConflicts || []);

        if (this.directMode || !this.opts.sqliteStore) {
          this.hasCompletedInitialRestore = true;
          const restoredRevs = buildRevisionMapFromRestore(data.pendingRecords);
          const previousRevs = this.recordRevisions;
          const previousSnapshot = this.inMemorySnapshot;
          const mergedRevs = new Map<string, number>(previousRevs);
          const preservedNewerRecords: Array<{ module: string; recordId: string; data: Record<string, unknown> }> = [];

          for (const [key, restoredRev] of restoredRevs.entries()) {
            const existingRev = previousRevs.get(key) ?? 0;
            if (restoredRev >= existingRev) {
              mergedRevs.set(key, restoredRev);
            }
          }

          // Preserve any local server-confirmed edits whose revision advanced WHILE restore was in flight
          if (previousSnapshot) {
            for (const [key, existingRev] of previousRevs.entries()) {
              const restoredRev = restoredRevs.get(key) ?? 0;
              if (existingRev > restoredRev) {
                const sep = key.indexOf('::');
                if (sep > 0) {
                  const mod = key.slice(0, sep);
                  const recId = key.slice(sep + 2);
                  const list = (previousSnapshot as unknown as Record<string, unknown>)[mod];
                  if (Array.isArray(list)) {
                    const idField = mod === 'crmHistory' ? 'eventKey' : 'id';
                    const match = (list as Array<Record<string, unknown>>).find(
                      (item) => String(item?.[idField] ?? item?.id ?? '') === recId
                    );
                    if (match) {
                      preservedNewerRecords.push({ module: mod, recordId: recId, data: match });
                    }
                  }
                }
              }
            }
          }

          this.recordRevisions = mergedRevs;
          let restoredSnapshot =
            data.snapshot ?? createEmptyWorkspaceSnapshot(this.opts.workspaceId);
          for (const newer of preservedNewerRecords) {
            restoredSnapshot = applyConfirmedRecordToSnapshot(restoredSnapshot, {
              workspaceId: this.opts.workspaceId,
              module: newer.module,
              recordId: newer.recordId,
              opType: 'update',
              data: newer.data,
              isDeleted: Boolean(newer.data.deletedAt),
            });
          }
          this.inMemorySnapshot = restoredSnapshot;
          if (!this.destroyed) {
            this.opts.onRemoteStateApplied(restoredSnapshot);
          }
          if (this.getDirectPendingCount() > 0) {
            void this.coordinator.recheckConnection();
          }
        } else if (data.mode === 'full_reconcile' && data.snapshot) {
          await this.opts.sqliteStore.seedBaselineSnapshot(this.opts.workspaceKey, data.snapshot, {
            lastAcceptedSeqNo: data.state.lastAcceptedSeqNo,
            lastVerifiedWatermark:
              data.manifest?.watermarkSeq ?? data.state.lastVerifiedSeqWatermark,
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
    } catch (err) {
      if (this.destroyed) {
        return;
      }
      this.postgresAvailable = false;
      this.restoreError = formatPostgresNetworkError(err, 'restore');
      this.emitUiState(pendingBeforeCount);
      this.scheduleRestoreRetry();
    } finally {
      this.restoring = false;
      if (restoreTimeout) clearTimeout(restoreTimeout);
      if (this.activeRestoreAbort === abortController) {
        this.activeRestoreAbort = null;
      }
    }

    if (!restoreSucceeded || this.destroyed || this.syncPausedForPermanentError) return;

    this.emitUiState(await this.getCurrentPendingOutboxCount());
    if (!this.directMode) {
      await this.flushOutbox();
    }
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
    conflicts: SyncConflictUiRecord[],
    driveSync?: SyncStatusApiResponse['driveSync']
  ): void {
    this.archivalStatus = state.archivalStatus;
    this.archivalError = state.lastError;
    this.lastAcceptedSeqNo = state.lastAcceptedSeqNo;
    this.lastVerifiedSeqWatermark = state.lastVerifiedSeqWatermark;
    this.lastVerifiedProvider = state.lastVerifiedDriveProvider;
    this.archiveDueAt = state.archiveDueAt;
    this.openConflicts = conflicts.filter((c) => !this.resolvedConflictIds.has(c.conflictId));
    this.lastSeenSeqNo = Math.max(this.lastSeenSeqNo, state.lastAcceptedSeqNo);

    if (driveSync) {
      this.driveConnectionStatus = driveSync.driveConnectionStatus;
      this.driveSyncStatus = driveSync.driveSyncStatus;
      this.driveReconnectRequired = Boolean(driveSync.driveReconnectRequired);
      this.pendingDriveOpsCount = Number(driveSync.pendingOpsCount || 0);
      this.failedDriveOpsCount = Number(driveSync.failedOpsCount || 0);
      this.lastVerifiedDriveSeq = Number(driveSync.lastSyncedSeqNo || 0);
      this.driveNextRetryAt = driveSync.nextRetryAt ?? null;
      this.driveLastError = driveSync.lastError ?? null;
      this.parquetCodec = driveSync.parquetCodec ?? null;
      // Preserve Drive's verified save timestamp rather than overwriting it with stale Stage 1 state.lastVerifiedAt
      this.lastVerifiedBackupAt = driveSync.lastVerifiedDriveSaveAt ?? state.lastVerifiedAt ?? null;
      if (driveSync.lastVerifiedDriveSaveAt) {
        this.lastVerifiedProvider = 'google-drive';
      }
    } else {
      this.lastVerifiedBackupAt = state.lastVerifiedAt;
    }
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
      const pendingCount = await this.getCurrentPendingOutboxCount();
      if (isPermanentSyncErrorStatus(resp.status)) {
        this.syncPausedForPermanentError = true;
        this.permanentErrorCode = resp.status;
        if (resp.status === 401 || resp.status === 403) {
          this.ssePausedForAuth = true;
        }
        this.emitUiState(pendingCount);
        return;
      }
      if (isTransientSyncErrorStatus(resp.status)) {
        this.postgresAvailable = false;
        this.emitUiState(pendingCount);
        return;
      }
      if (resp.ok) {
        const data = (await resp.json()) as SyncStatusApiResponse;
        this.postgresAvailable = data.postgresAvailable;
        if (data.postgresAvailable) {
          this.restoreError = null;
          this.sseRetryAttempt = 0;
          this.sseExhausted = false;
          this.ssePausedForAuth = false;
          this.syncPausedForPermanentError = false;
          this.permanentErrorCode = null;
        }
        this.pendingTemporaryOpsCount = data.pendingTemporaryOpsCount;
        this.msUntilArchival = data.msUntilArchival;
        if (
          typeof data.drivePersistenceIdleMinutes === 'number' &&
          data.drivePersistenceIdleMinutes > 0
        ) {
          this.drivePersistenceIdleMinutes = data.drivePersistenceIdleMinutes;
        }
        this.applyStatusStateFromServer(data.state, data.openConflicts || [], data.driveSync);
        this.emitUiState(pendingCount);
      }
    } catch {
      // Leave state unchanged on transient network failure
    }
  }

  scheduleFlush(delayMs = 150): void {
    if (this.directMode || this.destroyed || this.syncPausedForPermanentError) return;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      void this.flushOutbox();
    }, delayMs);
  }

  async flushOutbox(): Promise<void> {
    if (this.directMode || !this.opts.sqliteStore) {
      this.emitUiState(this.getDirectPendingCount());
      return;
    }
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
    const sqliteStore = this.opts.sqliteStore;
    if (!sqliteStore) return false;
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
        await sqliteStore.markOutboxOperationFailed({
          workspaceKey: this.opts.workspaceKey,
          operationId: op.operationId,
          errorMessage: `Permanent sync error (${resp.status}). Sync paused.`,
        });
        return false;
      }

      if (isTransientSyncErrorStatus(resp.status)) {
        this.postgresAvailable = false;
        await sqliteStore.markOutboxOperationFailed({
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
          await sqliteStore.recordConflictFromServer({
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
        await sqliteStore.markOutboxOperationFailed({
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

      await sqliteStore.markOutboxOperationAcked({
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
      await sqliteStore.markOutboxOperationFailed({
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

    if (this.directMode || !this.opts.sqliteStore) {
      this.resolvedConflictIds.add(params.conflictId);
      this.processedOpIds.add(body.operation.operationId);
      this.lastSeenSeqNo = Math.max(this.lastSeenSeqNo, body.operation.seqNo);
      const revKey = recordRevisionKey(body.operation.module, body.operation.recordId);
      const prevRev = this.recordRevisions.get(revKey) ?? 0;
      this.recordRevisions.set(revKey, Math.max(prevRev, body.operation.resultingRevision));
      this.inMemorySnapshot = applyConfirmedRecordToSnapshot(this.inMemorySnapshot, {
        workspaceId: this.opts.workspaceId,
        module: body.operation.module,
        recordId: body.operation.recordId,
        opType: body.operation.opType,
        data: body.operation.payload,
        isDeleted: body.operation.opType === 'delete',
      });
      this.openConflicts = this.openConflicts.filter((c) => c.conflictId !== params.conflictId);
      for (const [draftId, meta] of this.directDraftMeta.entries()) {
        if (meta.conflict?.conflictId === params.conflictId) {
          this.directDraftMeta.delete(draftId);
          this.coordinator.discardPendingDraft(draftId);
        }
      }
      if (body.state) {
        this.applyStatusStateFromServer(body.state, this.openConflicts);
      }
      if (this.inMemorySnapshot && !this.destroyed) {
        this.opts.onRemoteStateApplied(this.inMemorySnapshot);
      }
      this.emitUiState(this.getDirectPendingCount());
      return true;
    }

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
    const snap = await this.opts.sqliteStore.loadWorkspaceSnapshotFromSqlite(
      this.opts.workspaceKey
    );
    if (snap) {
      this.opts.onRemoteStateApplied(snap);
    }
    const pending = await this.opts.sqliteStore.getPendingOutboxOperations(
      this.opts.workspaceKey
    );
    this.emitUiState(pending.length);
    return true;
  }

  async triggerArchiveNow(): Promise<{ ok: boolean; message?: string }> {
    const headers = await this.opts.getAuthHeaders();
    if (!headers.Authorization) {
      return { ok: false, message: 'Sign in required.' };
    }
    this.archivalStatus = 'archiving';
    this.emitUiState(await this.getCurrentPendingOutboxCount());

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
        stage?: number;
        synced?: boolean;
        syncedOpsCount?: number;
        filesUploaded?: Array<{ path?: string }>;
        errorMessage?: string;
        error?: string;
        reason?: string;
        errorCode?: string;
        reconnectRequired?: boolean;
      };
      await this.refreshStatus();
      const isStage2Verified = data.stage === 2 && data.synced === true;
      if (resp.ok && isStage2Verified) {
        const count = Number(data.syncedOpsCount ?? 0);
        const uploaded = Array.isArray(data.filesUploaded) ? data.filesUploaded.length : 0;
        if (count === 0 && uploaded === 0) {
          return { ok: true, message: 'All workspace data is already synced and verified in Google Drive.' };
        }
        return {
          ok: true,
          message: `Verified Stage 2 Google Drive sync complete (${uploaded} file${uploaded === 1 ? '' : 's'} verified).`,
        };
      }
      if (!resp.ok || !data.archived) {
        if (resp.ok && data.reason === 'nothing_to_archive') {
          if (
            this.lastVerifiedSeqWatermark > 0 &&
            this.lastAcceptedSeqNo <= this.lastVerifiedSeqWatermark
          ) {
            return { ok: true, message: 'All workspace data is already backed up to Google Drive.' };
          }
          return {
            ok: false,
            message: 'No pending changes to archive yet, and no verified Google Drive backup exists.',
          };
        }
        return {
          ok: false,
          message:
            data.errorMessage ||
            data.error ||
            (data.reconnectRequired || data.errorCode === 'DRIVE_RECONNECT_REQUIRED'
              ? 'Google Drive authorization expired. Please reconnect Google Drive.'
              : data.errorCode === 'SYNC_IN_PROGRESS' || data.reason === 'archive_lock_busy'
                ? 'Another Drive sync is already in progress. Please wait a moment.'
                : data.errorCode === 'DRIVE_CONNECTION_NOT_READY' || data.errorCode === 'cloud_disconnected'
                  ? 'Google Drive folder provisioning is not complete yet. Verify Drive setup in Settings.'
                  : 'Unable to complete verified Google Drive sync right now.'),
        };
      }
      return { ok: true, message: 'Verified backup completed to Google Drive.' };
    } catch {
      await this.refreshStatus();
      return { ok: false, message: 'Network error while requesting cloud archive.' };
    }
  }

  async pullFromGoogleDrive(options?: {
    applyMode?: 'preview' | 'apply' | 'fill_missing';
    includeLegacyStage1?: boolean;
  }): Promise<DrivePullResult> {
    const headers = await this.opts.getAuthHeaders();
    if (!headers.Authorization) {
      throw new Error('Sign in required before pulling from Google Drive.');
    }

    const resp = await this.fetchImpl(
      `/api/workspaces/${encodeURIComponent(this.opts.workspaceId)}/sync/drive-pull`,
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          applyMode: options?.applyMode ?? 'apply',
          includeLegacyStage1: options?.includeLegacyStage1 ?? true,
        }),
      }
    );

    const data = (await resp.json().catch(() => ({}))) as Partial<DrivePullResult> & {
      error?: string;
      code?: string;
    };

    if (!resp.ok || data.ok === false) {
      const code = data.code || data.errorCode || '';
      const message =
        data.error ||
        data.errorMessage ||
        (resp.status === 401 || code === 'DRIVE_RECONNECT_REQUIRED' || data.reconnectRequired
          ? 'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
          : code === 'PULL_IN_PROGRESS'
            ? 'Another Google Drive pull is already running for this workspace. Please wait a moment.'
            : code === 'DRIVE_CONNECTION_NOT_READY'
              ? 'Google Drive is not connected or provisioned yet for this workspace.'
              : 'Unable to pull CRM data from Google Drive.');
      throw new Error(message);
    }

    const pullResult = data as DrivePullResult;
    const isPreview = (options?.applyMode ?? 'apply') === 'preview';
    if (!isPreview && (pullResult.restoredCount > 0 || pullResult.conflictCount > 0)) {
      await this.initializeAndRestore();
    } else {
      await this.refreshStatus();
    }
    return pullResult;
  }

  async applyIncomingSseOperation(op: {
    operationId: string;
    seqNo: number;
    module: string;
    recordId: string;
    opType: string;
    resultingRevision: number;
    payload: Record<string, unknown>;
  }): Promise<boolean> {
    if (op.seqNo <= this.lastSeenSeqNo || this.processedOpIds.has(op.operationId)) {
      return false;
    }
    this.processedOpIds.add(op.operationId);
    this.lastSeenSeqNo = Math.max(this.lastSeenSeqNo, op.seqNo);
    this.lastAcceptedSeqNo = Math.max(this.lastAcceptedSeqNo, op.seqNo);

    if (this.directMode || !this.opts.sqliteStore) {
      const revKey = recordRevisionKey(op.module, op.recordId);
      const existingRev = this.recordRevisions.get(revKey) ?? 0;
      if (op.resultingRevision < existingRev) {
        return false;
      }
      this.recordRevisions.set(revKey, Math.max(existingRev, op.resultingRevision));
      this.inMemorySnapshot = applyConfirmedRecordToSnapshot(this.inMemorySnapshot, {
        workspaceId: this.opts.workspaceId,
        module: op.module,
        recordId: op.recordId,
        opType: op.opType,
        data: op.payload,
        isDeleted: op.opType === 'delete',
      });
      if (this.inMemorySnapshot && !this.destroyed) {
        this.opts.onRemoteStateApplied(this.inMemorySnapshot);
      }
      this.emitUiState(this.getDirectPendingCount());
      return true;
    }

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
    this.emitUiState(await this.getCurrentPendingOutboxCount());
    return applied;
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
          this.emitUiState(await this.getCurrentPendingOutboxCount());
          return;
        }
        if (isTransientSyncErrorStatus(ticketResp.status)) {
          this.postgresAvailable = false;
          this.emitUiState(await this.getCurrentPendingOutboxCount());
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
        this.emitUiState(await this.getCurrentPendingOutboxCount());
        if (!this.directMode) {
          void this.flushOutbox();
        }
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
          await this.applyIncomingSseOperation(op);
        } catch {
          // Ignore malformed SSE frame
        }
      });

      es.addEventListener('sync.conflict', async (event) => {
        try {
          const conflict = JSON.parse((event as MessageEvent).data) as SyncConflictUiRecord;
          if (this.resolvedConflictIds.has(conflict.conflictId)) return;
          if (!this.directMode && this.opts.sqliteStore) {
            await this.opts.sqliteStore.recordConflictFromServer({
              workspaceKey: this.opts.workspaceKey,
              conflict,
            });
          }
          this.openConflicts = [
            conflict,
            ...this.openConflicts.filter((c) => c.conflictId !== conflict.conflictId),
          ];
          this.emitUiState(await this.getCurrentPendingOutboxCount());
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
            this.resolvedConflictIds.add(payload.conflict.conflictId);
            if (!this.directMode && this.opts.sqliteStore) {
              await this.opts.sqliteStore.removeConflict(
                this.opts.workspaceKey,
                payload.conflict.conflictId
              );
            }
            this.openConflicts = this.openConflicts.filter(
              (c) => c.conflictId !== payload.conflict!.conflictId
            );
          }
          this.emitUiState(await this.getCurrentPendingOutboxCount());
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
          this.emitUiState(await this.getCurrentPendingOutboxCount());
        } catch {
          // ignore
        }
      });

      es.addEventListener('sync.session_invalidated', (event) => {
        try {
          const info = JSON.parse((event as MessageEvent).data) as { reason?: string };
          const reason = typeof info.reason === 'string' && info.reason ? info.reason : 'session_invalidated';
          this.sseConnected = false;
          es.close();
          this.eventSource = null;
          this.opts.onSessionInvalidated?.(reason);
          if (reason === 'access_revoked' || reason === 'workspace_removed') {
            this.ssePausedForAuth = true;
            this.syncPausedForPermanentError = true;
            this.permanentErrorCode = 403;
            void this.getCurrentPendingOutboxCount().then((c) => this.emitUiState(c));
            return;
          }
          this.scheduleSseReconnect(50);
        } catch {
          this.sseConnected = false;
          es.close();
          this.eventSource = null;
          this.scheduleSseReconnect();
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
    if (this.activeRestoreAbort) {
      this.activeRestoreAbort.abort();
      this.activeRestoreAbort = null;
    }
    this.coordinator.dispose();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.restoreRetryTimer) clearTimeout(this.restoreRetryTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  }
}
