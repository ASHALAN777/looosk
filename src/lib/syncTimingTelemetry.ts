import crypto from 'node:crypto';
import { redactSecretsForLog } from './sanitization.ts';

/**
 * Redacted 12-stage timing instrumentation covering first Google Drive
 * connection, PostgreSQL initialization/restore, real-time SSE, and first
 * Drive persistence cycle.
 */
export const SYNC_TIMING_STAGES = [
  'oauth_callback',
  'credential_save_verify',
  'drive_folder_resolution',
  'drive_snapshot_discovery',
  'snapshot_download',
  'snapshot_validation',
  'postgres_connect_init',
  'postgres_restore_tx',
  'workspace_readiness',
  'first_save',
  'first_sse_broadcast',
  'first_drive_persistence',
] as const;

export type SyncTimingStage = (typeof SYNC_TIMING_STAGES)[number];

export interface SyncTimingEvent {
  requestId: string;
  workspaceId: string | null;
  stage: SyncTimingStage;
  durationMs: number;
  outcome: 'ok' | 'empty' | 'error';
  errorCode: string | null;
  timestampIso: string;
}

const MAX_RECENT_EVENTS = 250;

export class SyncTimingRecorder {
  private readonly events: SyncTimingEvent[] = [];
  private readonly logger: Pick<Console, 'log'> | null;
  private readonly nowMs: () => number;

  constructor(options?: { logger?: Pick<Console, 'log'> | null; nowMs?: () => number }) {
    this.logger =
      options?.logger !== undefined
        ? options.logger
        : process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'
          ? null
          : console;
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  newRequestId(): string {
    return crypto.randomBytes(6).toString('hex');
  }

  record(event: Omit<SyncTimingEvent, 'timestampIso'>): SyncTimingEvent {
    const safeEvent: SyncTimingEvent = {
      requestId: redactSecretsForLog(String(event.requestId || 'n/a')).slice(0, 64),
      workspaceId: event.workspaceId
        ? redactSecretsForLog(String(event.workspaceId)).slice(0, 128)
        : null,
      stage: event.stage,
      durationMs: Math.max(0, Math.round(Number(event.durationMs) || 0)),
      outcome: event.outcome,
      errorCode: event.errorCode
        ? redactSecretsForLog(String(event.errorCode)).slice(0, 80)
        : null,
      timestampIso: new Date(this.nowMs()).toISOString(),
    };

    this.events.push(safeEvent);
    if (this.events.length > MAX_RECENT_EVENTS) {
      this.events.splice(0, this.events.length - MAX_RECENT_EVENTS);
    }

    if (this.logger) {
      this.logger.log(
        JSON.stringify({
          tag: 'veylo_sync_timing',
          ...safeEvent,
        })
      );
    }
    return safeEvent;
  }

  async measure<T>(
    params: {
      requestId: string;
      workspaceId: string | null;
      stage: SyncTimingStage;
      classifyOutcome?: (result: T) => { outcome: 'ok' | 'empty' | 'error'; errorCode?: string | null };
      classifyError?: (err: unknown) => string | null;
    },
    fn: () => Promise<T>
  ): Promise<T> {
    const started = this.nowMs();
    try {
      const result = await fn();
      const classified = params.classifyOutcome ? params.classifyOutcome(result) : { outcome: 'ok' as const };
      this.record({
        requestId: params.requestId,
        workspaceId: params.workspaceId,
        stage: params.stage,
        durationMs: this.nowMs() - started,
        outcome: classified.outcome,
        errorCode: classified.errorCode ?? null,
      });
      return result;
    } catch (err) {
      const errorCode = params.classifyError
        ? params.classifyError(err)
        : err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? String((err as { code: string }).code)
          : 'UNEXPECTED_ERROR';
      this.record({
        requestId: params.requestId,
        workspaceId: params.workspaceId,
        stage: params.stage,
        durationMs: this.nowMs() - started,
        outcome: 'error',
        errorCode,
      });
      throw err;
    }
  }

  getRecentForWorkspace(workspaceId: string, limit = 50): SyncTimingEvent[] {
    const safeLimit = Math.max(1, Math.min(MAX_RECENT_EVENTS, limit));
    return this.events
      .filter((e) => e.workspaceId === workspaceId)
      .slice(-safeLimit);
  }

  getAllRecent(limit = 50): SyncTimingEvent[] {
    const safeLimit = Math.max(1, Math.min(MAX_RECENT_EVENTS, limit));
    return this.events.slice(-safeLimit);
  }
}

export const globalSyncTimingRecorder = new SyncTimingRecorder();
