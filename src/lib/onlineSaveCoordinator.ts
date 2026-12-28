export type OnlineConnectionStatus =
  | 'online'
  | 'offline'
  | 'postgres_unavailable'
  | 'reconnected_pending_retry';

export interface PendingMemoryDraft<TPayload = Record<string, unknown>> {
  draftId: string;
  idempotencyKey: string;
  entityType: string;
  operation: 'create' | 'update' | 'delete';
  recordId: string;
  payload: TPayload;
  createdAtIso: string;
  lastError: string | null;
  attempts: number;
}

export interface OnlineSaveAttemptResult {
  ok: boolean;
  confirmed: boolean;
  blocked: boolean;
  draftId?: string;
  idempotencyKey: string;
  serverSeq?: number;
  error?: string;
}

export interface OnlineSaveCoordinatorSnapshot<TPayload = Record<string, unknown>> {
  connectionStatus: OnlineConnectionStatus;
  pendingDrafts: Array<PendingMemoryDraft<TPayload>>;
  pendingCount: number;
  lastError: string | null;
  retryAttempt: number;
  nextRecheckDelayMs: number | null;
  hasUnsavedChanges: boolean;
  usesOfflineSqliteFallback: false;
}

export interface CreateOnlineSaveCoordinatorOptions<TPayload = Record<string, unknown>> {
  submitToPostgres: (draft: PendingMemoryDraft<TPayload>) => Promise<{
    ok: boolean;
    status?: number;
    serverSeq?: number;
    error?: string;
    transient?: boolean;
  }>;
  checkConnectivity: () => Promise<boolean>;
  isBrowserOnline?: () => boolean;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  maxAutoRecheckAttempts?: number;
  jitterRatio?: number;
  random?: () => number;
  onChange?: (snapshot: OnlineSaveCoordinatorSnapshot<TPayload>) => void;
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export function generateIdempotencyKey(): string {
  const rand =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Math.random().toString(16).slice(2)}${Math.random().toString(16).slice(2)}`;
  return `op_${Date.now().toString(36)}_${rand}`;
}

export function computeJitteredBackoffMs(params: {
  attempt: number;
  baseMs: number;
  maxMs: number;
  jitterRatio?: number;
  random?: () => number;
}): number {
  const exp = Math.min(params.maxMs, params.baseMs * Math.pow(2, Math.max(0, params.attempt)));
  const ratio = params.jitterRatio ?? 0.2;
  const rng = params.random ?? Math.random;
  const jitter = (rng() * 2 - 1) * exp * ratio;
  return Math.max(100, Math.round(Math.min(params.maxMs, exp + jitter)));
}

/**
 * Rule 1 Online-First Save Coordinator:
 * - Blocks CRM saves when offline or PostgreSQL is unavailable.
 * - Preserves unsaved input strictly in temporary browser memory (Map) while page stays open.
 * - NEVER introduces SQLite/OPFS offline fallback.
 * - NEVER confirms a save before PostgreSQL acknowledges the transaction.
 * - Uses unique idempotency keys per pending change.
 * - Auto-rechecks connectivity with bounded exponential backoff + jitter.
 * - On reconnect, transitions to `reconnected_pending_retry` and waits for EXPLICIT user retry
 *   (NO silent auto-submit or auto-flush).
 */
export function createOnlineSaveCoordinator<TPayload = Record<string, unknown>>(
  options: CreateOnlineSaveCoordinatorOptions<TPayload>
) {
  const baseBackoffMs = options.baseBackoffMs ?? 1500;
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;
  const maxAutoRecheckAttempts = options.maxAutoRecheckAttempts ?? 6;
  const scheduleTimer =
    options.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer =
    options.cancelTimer ?? ((handle) => clearTimeout(handle));
  const isBrowserOnline =
    options.isBrowserOnline ??
    (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));

  const pendingDrafts = new Map<string, PendingMemoryDraft<TPayload>>();
  let connectionStatus: OnlineConnectionStatus = isBrowserOnline() ? 'online' : 'offline';
  let lastError: string | null = null;
  let retryAttempt = 0;
  let nextRecheckDelayMs: number | null = null;
  let recheckTimer: ReturnType<typeof setTimeout> | null = null;
  let checkInFlight: Promise<boolean> | null = null;

  const getSnapshot = (): OnlineSaveCoordinatorSnapshot<TPayload> => {
    const list = Array.from(pendingDrafts.values());
    return {
      connectionStatus,
      pendingDrafts: list,
      pendingCount: list.length,
      lastError,
      retryAttempt,
      nextRecheckDelayMs,
      hasUnsavedChanges: list.length > 0,
      usesOfflineSqliteFallback: false,
    };
  };

  const emit = () => {
    options.onChange?.(getSnapshot());
  };

  const clearRecheckTimer = () => {
    if (recheckTimer !== null) {
      cancelTimer(recheckTimer);
      recheckTimer = null;
    }
    nextRecheckDelayMs = null;
  };

  const scheduleConnectivityRecheck = () => {
    if (recheckTimer !== null) return;
    if (retryAttempt >= maxAutoRecheckAttempts) {
      nextRecheckDelayMs = null;
      emit();
      return;
    }
    const delay = computeJitteredBackoffMs({
      attempt: retryAttempt,
      baseMs: baseBackoffMs,
      maxMs: maxBackoffMs,
      jitterRatio: options.jitterRatio,
      random: options.random,
    });
    nextRecheckDelayMs = delay;
    recheckTimer = scheduleTimer(() => {
      recheckTimer = null;
      void recheckConnection();
    }, delay);
    emit();
  };

  const recheckConnection = async (): Promise<boolean> => {
    if (checkInFlight) return checkInFlight;
    clearRecheckTimer();
    const run = (async () => {
      if (!isBrowserOnline()) {
        connectionStatus = 'offline';
        lastError = 'No internet connection. Saves are paused while your unsaved edits stay in memory.';
        retryAttempt += 1;
        scheduleConnectivityRecheck();
        return false;
      }
      const reachable = await options.checkConnectivity().catch(() => false);
      if (reachable) {
        retryAttempt = 0;
        lastError = null;
        // CRITICAL: Never auto-submit/auto-flush pending drafts on reconnect!
        connectionStatus = pendingDrafts.size > 0 ? 'reconnected_pending_retry' : 'online';
        emit();
        return true;
      }
      connectionStatus = 'postgres_unavailable';
      lastError = 'PostgreSQL database is temporarily unavailable. Saves are paused.';
      retryAttempt += 1;
      scheduleConnectivityRecheck();
      return false;
    })();
    checkInFlight = run;
    try {
      return await run;
    } finally {
      checkInFlight = null;
    }
  };

  const saveOperation = async (input: {
    entityType: string;
    operation: 'create' | 'update' | 'delete';
    recordId: string;
    payload: TPayload;
    idempotencyKey?: string;
    draftId?: string;
  }): Promise<OnlineSaveAttemptResult> => {
    const idempotencyKey = input.idempotencyKey || generateIdempotencyKey();
    const draftId = input.draftId || `${input.entityType}:${input.recordId}:${idempotencyKey}`;
    const existing = pendingDrafts.get(draftId);
    const draft: PendingMemoryDraft<TPayload> = existing
      ? {
          ...existing,
          payload: input.payload,
          attempts: existing.attempts + 1,
        }
      : {
          draftId,
          idempotencyKey,
          entityType: input.entityType,
          operation: input.operation,
          recordId: input.recordId,
          payload: input.payload,
          createdAtIso: new Date().toISOString(),
          lastError: null,
          attempts: 1,
        };

    // Block immediately when browser is offline
    if (!isBrowserOnline()) {
      draft.lastError = 'Offline — save blocked and kept in browser memory until you reconnect.';
      pendingDrafts.set(draftId, draft);
      connectionStatus = 'offline';
      lastError = draft.lastError;
      scheduleConnectivityRecheck();
      emit();
      return {
        ok: false,
        confirmed: false,
        blocked: true,
        draftId,
        idempotencyKey,
        error: draft.lastError,
      };
    }

    const res: {
      ok: boolean;
      status?: number;
      serverSeq?: number;
      error?: string;
      transient?: boolean;
    } = await options.submitToPostgres(draft).catch((err) => ({
      ok: false,
      transient: true,
      error: err instanceof Error ? err.message : 'Network request failed.',
    }));

    if (res.ok && typeof res.serverSeq === 'number') {
      pendingDrafts.delete(draftId);
      clearRecheckTimer();
      retryAttempt = 0;
      lastError = null;
      connectionStatus = pendingDrafts.size > 0 ? 'reconnected_pending_retry' : 'online';
      emit();
      return {
        ok: true,
        confirmed: true,
        blocked: false,
        draftId,
        idempotencyKey,
        serverSeq: res.serverSeq,
      };
    }

    // Never confirm a save unless PostgreSQL commits transactionally
    const errMsg =
      res.error ||
      'Save could not be confirmed by PostgreSQL. Your input is preserved in memory.';
    draft.lastError = errMsg;
    pendingDrafts.set(draftId, draft);
    lastError = errMsg;
    if (res.transient !== false || (res.status && res.status >= 500)) {
      connectionStatus = isBrowserOnline() ? 'postgres_unavailable' : 'offline';
      scheduleConnectivityRecheck();
    }
    emit();
    return {
      ok: false,
      confirmed: false,
      blocked: true,
      draftId,
      idempotencyKey,
      error: errMsg,
    };
  };

  /**
   * Explicit user action to submit preserved in-memory pending changes once reconnected.
   * Reuses each draft's original idempotency key to prevent duplicates.
   */
  const retryPendingDraftsExplicitly = async (
    shouldRetry?: (draft: PendingMemoryDraft<TPayload>) => boolean
  ): Promise<{
    confirmedCount: number;
    failedCount: number;
  }> => {
    const drafts = Array.from(pendingDrafts.values());
    let confirmedCount = 0;
    let failedCount = 0;
    for (const draft of drafts) {
      if (shouldRetry && !shouldRetry(draft)) {
        continue;
      }
      const res = await saveOperation({
        entityType: draft.entityType,
        operation: draft.operation,
        recordId: draft.recordId,
        payload: draft.payload,
        idempotencyKey: draft.idempotencyKey,
        draftId: draft.draftId,
      });
      if (res.confirmed) {
        confirmedCount += 1;
      } else {
        failedCount += 1;
      }
    }
    return { confirmedCount, failedCount };
  };

  const discardPendingDraft = (draftId: string) => {
    pendingDrafts.delete(draftId);
    if (pendingDrafts.size === 0 && connectionStatus === 'reconnected_pending_retry') {
      connectionStatus = 'online';
      lastError = null;
    }
    emit();
  };

  const discardAllPendingDrafts = () => {
    pendingDrafts.clear();
    if (connectionStatus === 'reconnected_pending_retry') {
      connectionStatus = 'online';
      lastError = null;
    }
    emit();
  };

  const markBrowserOffline = () => {
    connectionStatus = 'offline';
    lastError = 'No internet connection. Saves are blocked while unsaved input stays in memory.';
    emit();
  };

  const retainPendingDraft = (input: {
    entityType: string;
    operation: 'create' | 'update' | 'delete';
    recordId: string;
    payload: TPayload;
    idempotencyKey: string;
    draftId?: string;
    error: string;
    markUnavailable?: boolean;
  }): PendingMemoryDraft<TPayload> => {
    const draftId = input.draftId || `${input.entityType}:${input.recordId}:${input.idempotencyKey}`;
    const existing = pendingDrafts.get(draftId);
    const draft: PendingMemoryDraft<TPayload> = existing
      ? {
          ...existing,
          payload: input.payload,
          lastError: input.error,
          attempts: existing.attempts + 1,
        }
      : {
          draftId,
          idempotencyKey: input.idempotencyKey,
          entityType: input.entityType,
          operation: input.operation,
          recordId: input.recordId,
          payload: input.payload,
          createdAtIso: new Date().toISOString(),
          lastError: input.error,
          attempts: 1,
        };
    pendingDrafts.set(draftId, draft);
    lastError = input.error;
    if (input.markUnavailable) {
      connectionStatus = isBrowserOnline() ? 'postgres_unavailable' : 'offline';
      scheduleConnectivityRecheck();
    }
    emit();
    return draft;
  };

  const dispose = () => {
    clearRecheckTimer();
  };

  return {
    getSnapshot,
    saveOperation,
    retainPendingDraft,
    recheckConnection,
    retryPendingDraftsExplicitly,
    discardPendingDraft,
    discardAllPendingDrafts,
    markBrowserOffline,
    dispose,
  };
}
