import express from 'express';
import { z } from 'zod';
import {
  assertCustomRolePermission,
  assertSyncOwnershipChangePermission,
  CustomRolePermissionError,
  type EffectiveCustomRolePermissions,
} from './customRoleEnforcement.ts';
import { canReopenDeal, isClosedDealStatus } from './dealLockSecurity.ts';
import type { CloudArchiveEngine } from './cloudArchiveEngine.ts';
import {
  classifyPostgresError,
  PostgresUnavailableError,
} from './postgresPool.ts';
import type { PostgresSyncHub } from './postgresSyncHub.ts';
import { redactSecretsForLog } from './sanitization.ts';
import type { SyncSseBroker } from './syncSseBroker.ts';
import { globalSyncTimingRecorder } from './syncTimingTelemetry.ts';
import { getByosEncryptionKeyDiagnostics } from './googleByosTokens.ts';

export const ALLOWED_SYNC_MODULES = new Set([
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
  'crmHistory',
  'workspace',
  'teamSettings',
  'teamNotifications',
  'customRoles',
]);

const commitOperationBodySchema = z
  .object({
    operationId: z.string().trim().min(3).max(160),
    idempotencyKey: z.string().trim().min(3).max(160).optional(),
    module: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine((m) => ALLOWED_SYNC_MODULES.has(m), 'Unsupported CRM sync module.'),
    recordId: z.string().trim().min(1).max(160),
    opType: z.enum(['create', 'update', 'delete', 'restore', 'settings_update']),
    baseRevision: z.number().int().min(0).max(1_000_000_000).default(0),
    payload: z.record(z.string(), z.unknown()),
    changedFields: z.array(z.string().trim().min(1).max(80)).max(120).optional(),
    baseSnapshot: z.record(z.string(), z.unknown()).optional(),
    clientCreatedAt: z.string().trim().max(64).optional(),
    schemaVersion: z.number().int().min(1).max(10).optional(),
  })
  .strict();

const resolveConflictBodySchema = z
  .object({
    strategy: z.enum(['keep_local', 'keep_remote', 'custom_merge', 'restore_deleted']),
    mergedData: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export interface VerifiedSyncCaller {
  caller: {
    uid: string;
    email: string;
    displayName?: string;
    role?: string;
    admin?: boolean;
  };
  idToken: string;
  teamCaller: {
    uid: string;
    email: string;
    displayName?: string;
    role: 'master_admin' | 'admin_staff' | 'company_admin' | 'company_staff';
    companyId?: string;
    isMaster?: boolean;
  };
}

export interface SyncApiRouterDependencies {
  syncHub: PostgresSyncHub | null;
  sseBroker: SyncSseBroker | null;
  archiveEngine: CloudArchiveEngine | null;
  postgresConfigured: boolean;
  postgresConfigError: string | null;
  enforcePaidPass: boolean;
  isValidWorkspaceId: (id: string) => boolean;
  verifyWorkspaceCaller: (
    req: express.Request,
    res: express.Response,
    workspaceId: string,
    opts?: { requireCompanyAdmin?: boolean; requireActivePass?: boolean }
  ) => Promise<VerifiedSyncCaller | null>;
  getEffectivePermissions: (
    workspaceId: string,
    teamCaller: VerifiedSyncCaller['teamCaller']
  ) => Promise<EffectiveCustomRolePermissions>;
  getWorkspaceStaffVisibilityMode?: (workspaceId: string) => Promise<'all' | 'assigned'>;
}

function handleSyncRouteError(res: express.Response, err: unknown, fallbackMsg: string): void {
  if (err instanceof CustomRolePermissionError) {
    res.status(err.status).json({
      code: err.code,
      permission: err.permission,
      error: err.message,
    });
    return;
  }
  if (err instanceof PostgresUnavailableError) {
    if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
      console.warn(`[sync-api] ${err.code}:`, redactSecretsForLog(err.message));
    }
    res.status(503).json({
      code: err.code,
      error: err.message,
    });
    return;
  }
  const classifiedPg = classifyPostgresError(err);
  if (classifiedPg) {
    if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
      console.warn(`[sync-api] ${classifiedPg.code}:`, redactSecretsForLog(classifiedPg.message));
    }
    res.status(503).json({
      code: classifiedPg.code,
      error: classifiedPg.message,
    });
    return;
  }
  const msg = redactSecretsForLog(err instanceof Error ? err.message : String(err));
  if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
    console.error('[sync-api] Unhandled sync error:', msg || fallbackMsg);
  }
  res.status(500).json({ code: 'SYNC_INTERNAL_ERROR', error: fallbackMsg });
}

export function createSyncApiRouter(deps: SyncApiRouterDependencies): express.Router {
  const router = express.Router({ mergeParams: true });

  const inFlightRestores = new Map<string, Promise<unknown>>();

  const getReadySyncDeps = (
    res: express.Response
  ): {
    syncHub: PostgresSyncHub;
    sseBroker: SyncSseBroker;
    archiveEngine: CloudArchiveEngine;
  } | null => {
    if (!deps.syncHub || !deps.sseBroker || !deps.archiveEngine) {
      res.status(503).json({
        code: deps.postgresConfigError ? 'POSTGRES_CONFIG_ERROR' : 'POSTGRES_UNCONFIGURED',
        error:
          deps.postgresConfigError ||
          'Online-first PostgreSQL synchronization is unavailable (DATABASE_URL is not configured). CRM saves are blocked until PostgreSQL reconnects; unsaved form drafts stay in browser memory while this tab remains open.',
      });
      return null;
    }
    return {
      syncHub: deps.syncHub,
      sseBroker: deps.sseBroker,
      archiveEngine: deps.archiveEngine,
    };
  };

  // 1. Sync Status & Health Summary
  router.get('/api/workspaces/:workspaceId/sync/status', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
      requireActivePass: false,
    });
    if (!auth) return;
    const ready = getReadySyncDeps(res);
    if (!ready) return;

    try {
      const [summary, conflicts] = await Promise.all([
        ready.syncHub.getWorkspaceStatusSummary(workspaceId),
        ready.syncHub.listOpenConflicts(workspaceId),
      ]);
      res.json({
        ok: true,
        postgresAvailable: true,
        ...summary,
        drivePersistenceIdleMinutes:
          summary.drivePersistenceIdleMinutes ??
          Math.max(1, Math.round(summary.inactivityThresholdMs / 60_000)),
        openConflicts: conflicts,
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Unable to read workspace sync status.');
    }
  });

  // 1b. Admin-Only Sync & Persistence Diagnostics (Redacted — Never Secrets)
  router.get('/api/workspaces/:workspaceId/sync/diagnostics', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;
    const keyDiag = getByosEncryptionKeyDiagnostics();
    if (!deps.syncHub) {
      res.json({
        ok: true,
        postgresConfigured: deps.postgresConfigured,
        postgresAvailable: false,
        postgresErrorCode: deps.postgresConfigError
          ? 'POSTGRES_CONFIG_ERROR'
          : 'POSTGRES_UNCONFIGURED',
        credentialKey: keyDiag,
        drivePersistenceIdleMinutes: null,
        recentTimings: globalSyncTimingRecorder.getRecentForWorkspace(workspaceId, 50),
      });
      return;
    }
    try {
      const summary = await deps.syncHub.getWorkspaceStatusSummary(workspaceId);
      res.json({
        ok: true,
        postgresConfigured: deps.postgresConfigured,
        postgresAvailable: true,
        credentialKey: keyDiag,
        drivePersistenceIdleMinutes:
          summary.drivePersistenceIdleMinutes ??
          Math.max(1, Math.round(summary.inactivityThresholdMs / 60_000)),
        inactivityThresholdMs: summary.inactivityThresholdMs,
        archivalStatus: summary.state.archivalStatus,
        lastVerifiedAt: summary.state.lastVerifiedAt,
        lastError: summary.state.lastError,
        recentTimings: globalSyncTimingRecorder.getRecentForWorkspace(workspaceId, 50),
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Unable to read sync diagnostics.');
    }
  });

  // 2. Commit Local Outbox Operation into PostgreSQL + SSE Broadcast
  router.post('/api/workspaces/:workspaceId/sync/operations', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
      requireActivePass: deps.enforcePaidPass,
    });
    if (!auth) return;
    const ready = getReadySyncDeps(res);
    if (!ready) return;

    const parsed = commitOperationBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid sync operation payload.',
      });
      return;
    }

    const op = parsed.data;
    const isAdmin =
      auth.teamCaller.isMaster || auth.teamCaller.role === 'company_admin';

    try {
      // Custom Role & RBAC enforcement
      const perms = await deps.getEffectivePermissions(workspaceId, auth.teamCaller);
      if (op.module === 'customRoles' && !isAdmin) {
        res.status(403).json({ error: 'Forbidden: only Company Admins may modify custom roles.' });
        return;
      }
      if (op.module === 'teamSettings' && !isAdmin) {
        res.status(403).json({ error: 'Forbidden: only Company Admins may modify team settings.' });
        return;
      }
      if (op.module === 'contacts' && op.opType === 'create') {
        const stage =
          typeof op.payload.lifecycleStage === 'string'
            ? op.payload.lifecycleStage.trim().toLowerCase()
            : '';
        if (stage === '' || stage === 'lead') {
          assertCustomRolePermission(perms, 'create_leads');
        } else {
          assertCustomRolePermission(perms, 'create_contacts');
        }
      } else if (op.module === 'companies' && op.opType === 'create') {
        assertCustomRolePermission(perms, 'create_companies');
      } else if (op.module === 'deals') {
        assertCustomRolePermission(perms, 'manage_deals');
      } else if (
        op.module === 'workspace' &&
        (Array.isArray(op.payload.pipelines) || Array.isArray(op.payload.customStages))
      ) {
        assertCustomRolePermission(perms, 'manage_sales_pipeline');
      }

      // Look up existing record when checking ownerId transfers/assignments or closed-deal locks
      const needsExistingLookup =
        (op.module === 'deals' && op.opType === 'update') ||
        ((op.module === 'contacts' || op.module === 'companies' || op.module === 'deals') &&
          (op.opType === 'update' || op.opType === 'restore') &&
          (op.changedFields?.includes('ownerId') || typeof op.payload.ownerId === 'string'));

      if (needsExistingLookup) {
        const existingRecs = await ready.syncHub.listRecordsSince(workspaceId, 0);
        const existingRec = existingRecs.find(
          (r) => r.module === op.module && r.recordId === op.recordId && !r.isDeleted
        );

        assertSyncOwnershipChangePermission({
          module: op.module,
          opType: op.opType,
          existingRecord: existingRec ? existingRec.data : null,
          incomingPayload: op.payload,
          effectivePermissions: perms,
        });

        // Closed Deal Lock enforcement if modifying a closed deal in PostgreSQL
        if (op.module === 'deals' && op.opType === 'update' && existingRec) {
          const prevStatus = String(existingRec.data.status || '');
          const nextStatus = String(op.payload.status || prevStatus);
          if (
            isClosedDealStatus(prevStatus) &&
            isClosedDealStatus(nextStatus) &&
            !canReopenDeal({ uid: auth.caller.uid, isCompanyAdmin: isAdmin }, {
              ownerId: String(existingRec.data.ownerId || ''),
              status: prevStatus as 'Open' | 'Won' | 'Lost',
            })
          ) {
            res.status(403).json({
              code: 'DEAL_LOCKED',
              error: 'Closed deal is locked. Only the deal owner or Company Admin may reopen it.',
            });
            return;
          }
        }
      }

      const actorName =
        auth.teamCaller.displayName || auth.caller.displayName || auth.caller.email || auth.caller.uid;

      const saveReqId = globalSyncTimingRecorder.newRequestId();
      const saveStarted = Date.now();
      const result = await ready.syncHub.commitOperation({
        workspaceId,
        operationId: op.operationId,
        idempotencyKey: op.idempotencyKey,
        actorUid: auth.caller.uid,
        actorName,
        module: op.module,
        recordId: op.recordId,
        opType: op.opType,
        baseRevision: op.baseRevision,
        payload: op.payload,
        changedFields: op.changedFields,
        baseSnapshot: op.baseSnapshot,
        clientCreatedAt: op.clientCreatedAt,
        schemaVersion: op.schemaVersion,
      });
      globalSyncTimingRecorder.record({
        requestId: saveReqId,
        workspaceId,
        stage: 'first_save',
        durationMs: Date.now() - saveStarted,
        outcome: result.status === 'conflict' ? 'error' : 'ok',
        errorCode: result.status === 'conflict' ? 'SYNC_CONFLICT' : null,
      });

      if (result.status === 'conflict') {
        ready.sseBroker.publishConflict(result.conflict);
        res.status(409).json({
          ok: false,
          status: 'conflict',
          conflict: result.conflict,
          currentRecord: result.currentRecord,
          state: result.workspaceState,
        });
        return;
      }

      if (result.status === 'accepted') {
        const sseStarted = Date.now();
        const visMode = deps.getWorkspaceStaffVisibilityMode
          ? await deps.getWorkspaceStaffVisibilityMode(workspaceId).catch(() => 'all' as const)
          : undefined;
        ready.sseBroker.publishOperation(result.operation, visMode);
        globalSyncTimingRecorder.record({
          requestId: saveReqId,
          workspaceId,
          stage: 'first_sse_broadcast',
          durationMs: Date.now() - sseStarted,
          outcome: 'ok',
          errorCode: null,
        });
      }

      res.status(200).json({
        ok: true,
        status: result.status,
        operation: result.operation,
        record: result.record,
        state: result.workspaceState,
        autoMergedFields: result.status === 'accepted' ? result.autoMergedFields : [],
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Failed to synchronize CRM operation.');
    }
  });

  // 3. Return Restore & Reconcile
  router.get('/api/workspaces/:workspaceId/sync/restore', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
      requireActivePass: false,
    });
    if (!auth) return;
    const ready = getReadySyncDeps(res);
    if (!ready) return;

    const rawWatermark = req.query.localVerifiedWatermark;
    const localVerifiedWatermark =
      typeof rawWatermark === 'string' && rawWatermark.trim() !== '' && Number.isFinite(Number(rawWatermark))
        ? Number(rawWatermark)
        : undefined;
    const rawLastSeq = req.query.localLastSeqNo;
    const localLastSeqNo =
      typeof rawLastSeq === 'string' && rawLastSeq.trim() !== '' && Number.isFinite(Number(rawLastSeq))
        ? Number(rawLastSeq)
        : undefined;
    const localManifestSha256 =
      typeof req.query.localManifestSha256 === 'string' && req.query.localManifestSha256.trim()
        ? req.query.localManifestSha256.trim()
        : undefined;
    const forceFullSnapshot = req.query.forceFullSnapshot === 'true';

    try {
      const restoreReqId = globalSyncTimingRecorder.newRequestId();
      const dedupeKey = `${workspaceId}:${auth.caller.uid}:${auth.teamCaller.role}:${localVerifiedWatermark ?? ''}:${localLastSeqNo ?? ''}:${localManifestSha256 ?? ''}`;
      const runRestore = () =>
        globalSyncTimingRecorder.measure(
          {
            requestId: restoreReqId,
            workspaceId,
            stage: 'postgres_restore_tx',
            classifyOutcome: (r) => ({
              outcome:
                r && typeof r === 'object' && 'snapshot' in r && (r as { snapshot?: unknown }).snapshot
                  ? 'ok'
                  : 'empty',
            }),
          },
          () =>
            ready.archiveEngine.restoreWorkspaceForCaller({
              workspaceId,
              caller: {
                uid: auth.caller.uid,
                role: auth.teamCaller.role,
                isMaster: auth.teamCaller.isMaster,
              },
              localVerifiedWatermark,
              localManifestSha256,
              localLastSeqNo,
              forceFullSnapshot,
            })
        );

      let restored: unknown;
      if (!forceFullSnapshot && inFlightRestores.has(dedupeKey)) {
        restored = await inFlightRestores.get(dedupeKey);
      } else {
        const promise = runRestore().finally(() => {
          inFlightRestores.delete(dedupeKey);
        });
        if (!forceFullSnapshot) {
          inFlightRestores.set(dedupeKey, promise);
        }
        restored = await promise;
      }

      globalSyncTimingRecorder.record({
        requestId: restoreReqId,
        workspaceId,
        stage: 'workspace_readiness',
        durationMs: 0,
        outcome: 'ok',
        errorCode: null,
      });

      res.json({
        ok: true,
        ...(restored as Record<string, unknown>),
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Unable to restore workspace data.');
    }
  });

  // 4. Resolve Conflict (Durable Resolution -> New Accepted Seq + SSE Broadcast)
  router.post(
    '/api/workspaces/:workspaceId/sync/conflicts/:conflictId/resolve',
    async (req, res) => {
      const workspaceId = String(req.params.workspaceId || '').trim();
      const conflictId = String(req.params.conflictId || '').trim();
      if (!deps.isValidWorkspaceId(workspaceId) || !conflictId || conflictId.length > 128) {
        res.status(400).json({ error: 'Invalid workspace or conflict identifier.' });
        return;
      }
      const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
        requireActivePass: deps.enforcePaidPass,
      });
      if (!auth) return;
      const ready = getReadySyncDeps(res);
      if (!ready) return;

      const parsed = resolveConflictBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid conflict resolution payload.',
        });
        return;
      }

      try {
        const actorName =
          auth.teamCaller.displayName || auth.caller.displayName || auth.caller.email || auth.caller.uid;
        const resolved = await ready.syncHub.resolveConflict({
          workspaceId,
          conflictId,
          resolvedByUid: auth.caller.uid,
          resolvedByName: actorName,
          strategy: parsed.data.strategy,
          mergedData: parsed.data.mergedData,
        });
        if (!resolved) {
          res.status(404).json({ error: 'Conflict record not found.' });
          return;
        }

        const visMode = deps.getWorkspaceStaffVisibilityMode
          ? await deps.getWorkspaceStaffVisibilityMode(workspaceId).catch(() => 'all' as const)
          : undefined;
        ready.sseBroker.publishOperation(resolved.operation, visMode);
        ready.sseBroker.publishConflictResolved(resolved.conflict, resolved.operation);

        res.json({
          ok: true,
          ...resolved,
        });
      } catch (err) {
        handleSyncRouteError(res, err, 'Failed to resolve synchronization conflict.');
      }
    }
  );

  // 5. Issue Short-Lived Single-Use SSE Stream Ticket
  router.post('/api/workspaces/:workspaceId/sync/sse-ticket', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
      requireActivePass: false,
    });
    if (!auth) return;
    const ready = getReadySyncDeps(res);
    if (!ready) return;

    try {
      const issued = await ready.syncHub.issueSseTicket({
        workspaceId,
        userUid: auth.caller.uid,
        role: auth.teamCaller.role,
        isMaster: Boolean(auth.teamCaller.isMaster),
        ttlMs: 60_000,
      });
      res.json({
        ok: true,
        ...issued,
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Unable to issue real-time stream ticket.');
    }
  });

  // 6. Real-Time Workspace SSE Stream (Ticket Auth + Cursor Replay)
  router.get('/api/workspaces/:workspaceId/sync/events', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const ready = getReadySyncDeps(res);
    if (!ready) return;

    const ticket = typeof req.query.ticket === 'string' ? req.query.ticket.trim() : '';
    if (!ticket) {
      res.status(401).json({ error: 'Missing SSE stream ticket.' });
      return;
    }

    try {
      const verified = await ready.syncHub.consumeSseTicket({ workspaceId, ticket });
      if (!verified) {
        res.status(401).json({ error: 'Invalid, expired, or already used SSE ticket.' });
        return;
      }

      const rawCursor =
        (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : '') ||
        (typeof req.query.cursor === 'string' ? req.query.cursor : '');
      const cursorSeq =
        rawCursor.trim() !== '' && Number.isFinite(Number(rawCursor))
          ? Math.max(0, Math.floor(Number(rawCursor)))
          : 0;

      const [summary, replayOps] = await Promise.all([
        ready.syncHub.getWorkspaceStatusSummary(workspaceId),
        ready.syncHub.listOperationsSince(workspaceId, cursorSeq, 500),
      ]);

      const visMode = deps.getWorkspaceStaffVisibilityMode
        ? await deps.getWorkspaceStaffVisibilityMode(workspaceId).catch(() => 'all' as const)
        : undefined;

      ready.sseBroker.attachStream({
        req,
        res,
        caller: {
          workspaceId,
          uid: verified.userUid,
          role: verified.role,
          isMaster: verified.isMaster,
          staffVisibilityMode: visMode,
        },
        replayOperations: replayOps,
        state: summary.state,
        openConflictCount: summary.openConflictCount,
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Failed to establish real-time sync stream.');
    }
  });

  // 7. Manual Verified Cloud Archival Trigger (Company Admin Only)
  router.post('/api/workspaces/:workspaceId/sync/archive-now', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;
    const ready = getReadySyncDeps(res);
    if (!ready) return;

    try {
      const result = await ready.archiveEngine.archiveWorkspaceNow(workspaceId);
      if (!result.archived && result.errorCode === 'auth_expired') {
        res.status(401).json({ ok: false, ...result });
        return;
      }
      if (!result.archived && result.errorCode === 'cloud_disconnected') {
        res.status(409).json({ ok: false, ...result });
        return;
      }
      if (!result.archived && result.errorCode) {
        res.status(502).json({ ok: false, ...result });
        return;
      }
      res.json({
        ok: true,
        ...result,
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Failed to archive workspace data to cloud storage.');
    }
  });

  return router;
}
