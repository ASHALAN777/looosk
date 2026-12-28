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
import type { PostgresSyncHub, SyncConflictItem, SyncRecordHead } from './postgresSyncHub.ts';
import { redactSecretsForLog } from './sanitization.ts';
import {
  getNotificationRecipientUid,
  isCallerAdmin,
  isRecordDataAccessibleToCaller,
  sanitizeConflictForCaller,
  STAFF_ASSIGNED_RESTRICTED_MODULES,
  STAFF_PRIVILEGED_ADMIN_ONLY_MODULES,
  stripPrivateNoteFields,
  type SyncSseBroker,
} from './syncSseBroker.ts';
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

const commitBatchBodySchema = z
  .object({
    operations: z.array(commitOperationBodySchema).min(1).max(100),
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
  verifyStreamTicketUser?: (workspaceId: string, userUid: string) => Promise<boolean>;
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

  const resolveStaffVisibilityMode = async (
    workspaceId: string,
    allRecs: SyncRecordHead[]
  ): Promise<'all' | 'assigned'> => {
    const wsHead = allRecs
      .filter((r) => r.module === 'workspace' && !r.isDeleted)
      .reduce<SyncRecordHead | null>(
        (acc, cur) => (!acc || cur.lastSeqNo >= acc.lastSeqNo ? cur : acc),
        null
      );
    if (wsHead?.data?.staffVisibilityMode === 'assigned') return 'assigned';
    if (wsHead?.data?.staffVisibilityMode === 'all') return 'all';
    if (deps.getWorkspaceStaffVisibilityMode) {
      return deps.getWorkspaceStaffVisibilityMode(workspaceId).catch(() => 'all' as const);
    }
    return 'all';
  };

  const resolveStaffVisibilityModeDirect = async (
    syncHub: PostgresSyncHub,
    workspaceId: string
  ): Promise<'all' | 'assigned'> => {
    const wsHead = await syncHub.getLatestWorkspaceSettingsRecord(workspaceId);
    if (wsHead?.data?.staffVisibilityMode === 'assigned') return 'assigned';
    if (wsHead?.data?.staffVisibilityMode === 'all') return 'all';
    if (deps.getWorkspaceStaffVisibilityMode) {
      return deps.getWorkspaceStaffVisibilityMode(workspaceId).catch(() => 'all' as const);
    }
    return 'all';
  };

  const buildVisibleIdsByKindFromRecords = (
    allRecs: SyncRecordHead[],
    caller: { uid: string; role: string; isMaster?: boolean },
    staffVisibilityMode: 'all' | 'assigned'
  ): Record<string, Set<string>> => {
    const out: Record<string, Set<string>> = {
      company: new Set(),
      contact: new Set(),
      deal: new Set(),
      activity: new Set(),
      quote: new Set(),
    };
    const moduleToKind: Record<string, string> = {
      companies: 'company',
      contacts: 'contact',
      deals: 'deal',
      activities: 'activity',
      quotes: 'quote',
    };
    const ctx = { ...caller, staffVisibilityMode };
    for (const rec of allRecs) {
      if (rec.isDeleted) continue;
      const kind = moduleToKind[rec.module];
      if (!kind) continue;
      if (isRecordDataAccessibleToCaller(rec.module, rec.data, ctx, rec.ownerUid)) {
        out[kind]!.add(rec.recordId);
      }
    }
    return out;
  };

  const checkOperationWriteAuthorization = (params: {
    op: {
      module: string;
      opType: string;
      recordId: string;
      payload: Record<string, unknown>;
      changedFields?: string[];
    };
    auth: VerifiedSyncCaller;
    isAdmin: boolean;
    perms: EffectiveCustomRolePermissions;
    staffVisibilityMode: 'all' | 'assigned';
    existingRec: SyncRecordHead | null;
    visibleRecordIdsByKind?: Record<string, Set<string>>;
  }): { status: number; code?: string; error: string } | null => {
    const { op, auth, isAdmin, perms, staffVisibilityMode, existingRec, visibleRecordIdsByKind } = params;

    if (STAFF_PRIVILEGED_ADMIN_ONLY_MODULES.has(op.module) && !isAdmin) {
      if (op.module === 'customRoles') {
        return { status: 403, error: 'Forbidden: only Company Admins may modify custom roles.' };
      }
      if (op.module === 'teamSettings') {
        return { status: 403, error: 'Forbidden: only Company Admins may modify team settings.' };
      }
      if (op.module === 'outboundWebhooks') {
        return { status: 403, error: 'Forbidden: only Company Admins may modify outbound webhooks.' };
      }
      return { status: 403, error: 'Forbidden: only Company Admins may modify audit logs.' };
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

    // Strict Staff authorization for teamNotifications: empty recipientUid/ownerUid MUST NOT bypass auth
    if (op.module === 'teamNotifications' && !isAdmin) {
      const incomingRecipient = getNotificationRecipientUid(op.payload);
      if (op.opType === 'create') {
        if (!incomingRecipient || incomingRecipient !== auth.caller.uid) {
          return {
            status: 403,
            error:
              'Forbidden: non-admin members must specify themselves as the notification recipient.',
          };
        }
      } else {
        if (incomingRecipient && incomingRecipient !== auth.caller.uid) {
          return {
            status: 403,
            error: 'Forbidden: you cannot modify notifications for another user.',
          };
        }
        if (existingRec && !existingRec.isDeleted) {
          const existingRecipient = getNotificationRecipientUid(existingRec.data);
          if (!existingRecipient || existingRecipient !== auth.caller.uid) {
            return {
              status: 403,
              error: 'Forbidden: you can only modify your own notifications.',
            };
          }
        } else if (!incomingRecipient) {
          return {
            status: 403,
            error: 'Forbidden: notification recipient is required.',
          };
        }
      }
    }

    const callerVisCtx = {
      uid: auth.caller.uid,
      role: auth.teamCaller.role,
      isMaster: auth.teamCaller.isMaster,
      staffVisibilityMode,
      visibleRecordIdsByKind,
    };

    // Enforce assigned-record ownership on existing records even when ownerId is unchanged
    if (!isAdmin && STAFF_ASSIGNED_RESTRICTED_MODULES.has(op.module) && staffVisibilityMode === 'assigned') {
      if (existingRec) {
        if (
          !isRecordDataAccessibleToCaller(
            op.module,
            existingRec.data,
            callerVisCtx,
            existingRec.ownerUid
          )
        ) {
          return {
            status: 403,
            error: 'Forbidden: you do not have access to modify this assigned record.',
          };
        }
      }
    }

    // Enforce crmHistory visibility on non-admin writes
    if (!isAdmin && op.module === 'crmHistory') {
      if (!isRecordDataAccessibleToCaller(op.module, op.payload, callerVisCtx, auth.caller.uid)) {
        return {
          status: 403,
          error: 'Forbidden: you cannot write history events for inaccessible or privileged entities.',
        };
      }
    }

    // Enforce collaborator view-only & assigned-mode owner-only delete authorization across active and trashed records
    if (!isAdmin && STAFF_ASSIGNED_RESTRICTED_MODULES.has(op.module) && existingRec) {
      const collabs = Array.isArray(existingRec.data?.collaborators)
        ? (existingRec.data.collaborators as Array<{ uid?: string; permission?: string }>)
        : [];
      const selfCollab = collabs.find((c) => c?.uid === auth.caller.uid);
      const existingOwner =
        (typeof existingRec.data?.ownerId === 'string' && existingRec.data.ownerId.trim()) ||
        (typeof existingRec.ownerUid === 'string' && existingRec.ownerUid.trim()) ||
        '';
      const isOwner = Boolean(existingOwner && existingOwner === auth.caller.uid);
      if (
        !isOwner &&
        selfCollab?.permission === 'view' &&
        (op.opType === 'create' ||
          op.opType === 'update' ||
          op.opType === 'delete' ||
          op.opType === 'restore' ||
          op.opType === 'settings_update')
      ) {
        return {
          status: 403,
          error: 'Forbidden: you have view-only access to this record.',
        };
      }
      const isDeleteOrTrash =
        op.opType === 'delete' ||
        (Boolean(op.payload.deletedAt) &&
          !existingRec.data?.deletedAt &&
          (op.changedFields?.includes('deletedAt') || op.opType === 'update'));
      if (staffVisibilityMode === 'assigned' && isDeleteOrTrash && !isOwner) {
        return {
          status: 403,
          error: 'Forbidden: only the record owner or a Company Admin may delete this record.',
        };
      }
    }

    const activeExisting = existingRec && !existingRec.isDeleted ? existingRec : null;
    const ownershipExisting = op.opType === 'restore' ? existingRec : activeExisting;
    if (
      (op.module === 'contacts' || op.module === 'companies' || op.module === 'deals') &&
      (op.opType === 'update' || op.opType === 'restore') &&
      (op.changedFields?.includes('ownerId') || typeof op.payload.ownerId === 'string')
    ) {
      assertSyncOwnershipChangePermission({
        module: op.module,
        opType: op.opType,
        existingRecord: ownershipExisting ? ownershipExisting.data : null,
        incomingPayload: op.payload,
        effectivePermissions: perms,
      });
    }

    // Closed Deal Lock enforcement if modifying or hard-deleting an untrashed closed deal in PostgreSQL
    if (
      op.module === 'deals' &&
      (op.opType === 'update' || (op.opType === 'delete' && !activeExisting?.data.deletedAt)) &&
      activeExisting
    ) {
      const prevStatus = String(activeExisting.data.status || '');
      const nextStatus = op.opType === 'delete' ? prevStatus : String(op.payload.status || prevStatus);
      if (
        isClosedDealStatus(prevStatus) &&
        isClosedDealStatus(nextStatus) &&
        !canReopenDeal({ uid: auth.caller.uid, isCompanyAdmin: isAdmin }, {
          ownerId: String(activeExisting.data.ownerId || ''),
          status: prevStatus as 'Open' | 'Won' | 'Lost',
        })
      ) {
        return {
          status: 403,
          code: 'DEAL_LOCKED',
          error: 'Closed deal is locked. Only the deal owner or Company Admin may reopen it.',
        };
      }
    }

    return null;
  };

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
      const isAdmin = isCallerAdmin({
        role: auth.teamCaller.role,
        isMaster: auth.teamCaller.isMaster,
      });
      let visibleConflicts: SyncConflictItem[] = conflicts;
      if (!isAdmin && conflicts.length > 0) {
        const directVisMode = await resolveStaffVisibilityModeDirect(ready.syncHub, workspaceId);
        const targetRecs =
          directVisMode === 'assigned'
            ? await ready.syncHub.listRecordsSince(workspaceId, 0)
            : await ready.syncHub.getRecordsByKeys(
                workspaceId,
                conflicts.map((c) => ({ module: c.module, recordId: c.recordId }))
              );
        const visMode =
          directVisMode === 'assigned'
            ? await resolveStaffVisibilityMode(workspaceId, targetRecs)
            : directVisMode;
        const visibleIdsByKind =
          visMode === 'assigned'
            ? buildVisibleIdsByKindFromRecords(
                targetRecs,
                {
                  uid: auth.caller.uid,
                  role: auth.teamCaller.role,
                  isMaster: auth.teamCaller.isMaster,
                },
                visMode
              )
            : undefined;
        const recMap = new Map(targetRecs.map((r) => [`${r.module}::${r.recordId}`, r]));
        const callerCtx = {
          uid: auth.caller.uid,
          role: auth.teamCaller.role,
          isMaster: auth.teamCaller.isMaster,
          staffVisibilityMode: visMode,
          visibleRecordIdsByKind: visibleIdsByKind,
        };
        visibleConflicts = conflicts
          .map((c) =>
            sanitizeConflictForCaller(
              c,
              callerCtx,
              recMap.get(`${c.module}::${c.recordId}`) ?? null
            )
          )
          .filter((c): c is SyncConflictItem => c !== null);
      }
      res.json({
        ok: true,
        postgresAvailable: true,
        ...summary,
        openConflictCount: isAdmin ? summary.openConflictCount : visibleConflicts.length,
        drivePersistenceIdleMinutes:
          summary.drivePersistenceIdleMinutes ??
          Math.max(1, Math.round(summary.inactivityThresholdMs / 60_000)),
        openConflicts: visibleConflicts,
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
      // Custom Role, RBAC, assigned-record ownership, and notification authorization
      const perms = await deps.getEffectivePermissions(workspaceId, auth.teamCaller);
      const needsFullWorkspaceScan = !isAdmin && op.module === 'crmHistory';
      const needsRecordLookup =
        needsFullWorkspaceScan ||
        (!isAdmin &&
          (op.module === 'teamNotifications' ||
            STAFF_ASSIGNED_RESTRICTED_MODULES.has(op.module))) ||
        (op.module === 'deals' && op.opType === 'update') ||
        ((op.module === 'contacts' || op.module === 'companies' || op.module === 'deals') &&
          (op.opType === 'update' || op.opType === 'restore') &&
          (op.changedFields?.includes('ownerId') || typeof op.payload.ownerId === 'string'));

      let visMode: 'all' | 'assigned';
      let existingRec: SyncRecordHead | null = null;
      let visibleRecordIdsByKind: Record<string, Set<string>> | undefined;

      if (needsFullWorkspaceScan) {
        const allRecs = await ready.syncHub.listRecordsSince(workspaceId, 0);
        visMode = await resolveStaffVisibilityMode(workspaceId, allRecs);
        existingRec =
          allRecs.find((r) => r.module === op.module && r.recordId === op.recordId) ?? null;
        visibleRecordIdsByKind = buildVisibleIdsByKindFromRecords(
          allRecs,
          {
            uid: auth.caller.uid,
            role: auth.teamCaller.role,
            isMaster: auth.teamCaller.isMaster,
          },
          visMode
        );
      } else if (needsRecordLookup) {
        const [directRec, directVisMode] = await Promise.all([
          ready.syncHub.getRecordByKey(workspaceId, op.module, op.recordId),
          resolveStaffVisibilityModeDirect(ready.syncHub, workspaceId),
        ]);
        existingRec = directRec;
        visMode = directVisMode;
      } else {
        visMode = await resolveStaffVisibilityModeDirect(ready.syncHub, workspaceId);
      }

      const authDenial = checkOperationWriteAuthorization({
        op,
        auth,
        isAdmin,
        perms,
        staffVisibilityMode: visMode,
        existingRec,
        visibleRecordIdsByKind,
      });
      if (authDenial) {
        res.status(authDenial.status).json({
          ...(authDenial.code ? { code: authDenial.code } : {}),
          error: authDenial.error,
        });
        return;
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
        const conflictExistingRec =
          existingRec ??
          (result.currentRecord
            ? {
                ownerUid: result.currentRecord.ownerUid,
                data: result.currentRecord.data,
              }
            : null);
        ready.sseBroker.publishConflict(result.conflict, visMode, conflictExistingRec);
        const sanitizedConflict = isAdmin
          ? result.conflict
          : sanitizeConflictForCaller(
              result.conflict,
              {
                uid: auth.caller.uid,
                role: auth.teamCaller.role,
                isMaster: auth.teamCaller.isMaster,
                staffVisibilityMode: visMode,
                visibleRecordIdsByKind,
              },
              conflictExistingRec
            );
        const sanitizedCurrentRecord = isAdmin
          ? result.currentRecord
          : sanitizedConflict && result.currentRecord
            ? {
                ...result.currentRecord,
                data: stripPrivateNoteFields(result.currentRecord.data),
              }
            : null;
        res.status(409).json({
          ok: false,
          status: 'conflict',
          conflict: sanitizedConflict,
          currentRecord: sanitizedCurrentRecord,
          state: result.workspaceState,
        });
        return;
      }

      if (result.status === 'accepted') {
        const sseStarted = Date.now();
        if (op.module === 'workspace' && ready.sseBroker.getConnectedCount(workspaceId) > 0) {
          const latestRecs = await ready.syncHub.listRecordsSince(workspaceId, 0);
          const nextVisMode = await resolveStaffVisibilityMode(workspaceId, latestRecs);
          ready.sseBroker.refreshWorkspaceClientVisibility(workspaceId, nextVisMode, (caller) =>
            buildVisibleIdsByKindFromRecords(latestRecs, caller, nextVisMode)
          );
          ready.sseBroker.publishOperation(result.operation, nextVisMode);
        } else {
          ready.sseBroker.publishOperation(result.operation, visMode);
        }
        globalSyncTimingRecorder.record({
          requestId: saveReqId,
          workspaceId,
          stage: 'first_sse_broadcast',
          durationMs: Date.now() - sseStarted,
          outcome: 'ok',
          errorCode: null,
        });
      }

      const sanitizedOperation = isAdmin
        ? result.operation
        : {
            ...result.operation,
            payload: stripPrivateNoteFields(result.operation.payload),
          };
      const sanitizedRecord = isAdmin
        ? result.record
        : result.record
          ? {
              ...result.record,
              data: stripPrivateNoteFields(result.record.data),
            }
          : result.record;

      res.status(200).json({
        ok: true,
        status: result.status,
        operation: sanitizedOperation,
        record: sanitizedRecord,
        state: result.workspaceState,
        autoMergedFields: result.status === 'accepted' ? result.autoMergedFields : [],
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Failed to synchronize CRM operation.');
    }
  });

  // 2b. Commit Bounded Batch of Operations into PostgreSQL + SSE Broadcast
  // Reuses the exact same auth, RBAC, ownership, closed-deal, idempotency, and conflict rules per operation.
  router.post('/api/workspaces/:workspaceId/sync/operations/batch', async (req, res) => {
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

    const parsed = commitBatchBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid batch sync operations payload.',
      });
      return;
    }

    const isAdmin =
      auth.teamCaller.isMaster || auth.teamCaller.role === 'company_admin';
    const actorName =
      auth.teamCaller.displayName || auth.caller.displayName || auth.caller.email || auth.caller.uid;

    try {
      const perms = await deps.getEffectivePermissions(workspaceId, auth.teamCaller);
      const batchTouchesCrmHistoryAsStaff =
        !isAdmin && parsed.data.operations.some((op) => op.module === 'crmHistory');
      const batchUpdatesWorkspaceWithSse =
        parsed.data.operations.some((op) => op.module === 'workspace') &&
        ready.sseBroker.getConnectedCount(workspaceId) > 0;
      const needsFullBatchScan = batchTouchesCrmHistoryAsStaff || batchUpdatesWorkspaceWithSse;

      const existingRecs = needsFullBatchScan
        ? await ready.syncHub.listRecordsSince(workspaceId, 0)
        : await ready.syncHub.getRecordsByKeys(
            workspaceId,
            parsed.data.operations.map((op) => ({ module: op.module, recordId: op.recordId }))
          );
      const existingByKey = new Map<string, (typeof existingRecs)[number]>();
      for (const rec of existingRecs) {
        existingByKey.set(`${rec.module}::${rec.recordId}`, rec);
      }
      const batchVisMode = needsFullBatchScan
        ? await resolveStaffVisibilityMode(workspaceId, existingRecs)
        : await resolveStaffVisibilityModeDirect(ready.syncHub, workspaceId);
      const batchVisibleIdsByKind =
        !isAdmin && needsFullBatchScan
          ? buildVisibleIdsByKindFromRecords(
              existingRecs,
              {
                uid: auth.caller.uid,
                role: auth.teamCaller.role,
                isMaster: auth.teamCaller.isMaster,
              },
              batchVisMode
            )
          : undefined;
      let latestState: Awaited<ReturnType<PostgresSyncHub['getWorkspaceStatusSummary']>>['state'] | null = null;
      const results: Array<{
        operationId: string;
        idempotencyKey: string;
        module: string;
        recordId: string;
        ok: boolean;
        status: 'accepted' | 'duplicate' | 'conflict' | 'rejected' | 'error';
        httpStatus: number;
        operation?: unknown;
        record?: unknown;
        conflict?: unknown;
        currentRecord?: unknown;
        autoMergedFields?: string[];
        error?: string;
        code?: string;
      }> = [];

      let acceptedCount = 0;
      let duplicateCount = 0;
      let conflictCount = 0;
      let rejectedCount = 0;

      let activeBatchVisMode = batchVisMode;
      const moduleToKindMap: Record<string, string> = {
        companies: 'company',
        contacts: 'contact',
        deals: 'deal',
        activities: 'activity',
        quotes: 'quote',
      };

      for (const op of parsed.data.operations) {
        const idemKey = op.idempotencyKey || op.operationId;
        try {
          const existingRec = existingByKey.get(`${op.module}::${op.recordId}`) ?? null;
          const authDenial = checkOperationWriteAuthorization({
            op,
            auth,
            isAdmin,
            perms,
            staffVisibilityMode: activeBatchVisMode,
            existingRec,
            visibleRecordIdsByKind: batchVisibleIdsByKind,
          });
          if (authDenial) {
            rejectedCount += 1;
            results.push({
              operationId: op.operationId,
              idempotencyKey: idemKey,
              module: op.module,
              recordId: op.recordId,
              ok: false,
              status: 'rejected',
              httpStatus: authDenial.status,
              ...(authDenial.code ? { code: authDenial.code } : {}),
              error: authDenial.error,
            });
            continue;
          }

          const commitRes = await ready.syncHub.commitOperation({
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
          latestState = commitRes.workspaceState;

          if (commitRes.status === 'conflict') {
            conflictCount += 1;
            const conflictExistingRec =
              existingRec ??
              (commitRes.currentRecord
                ? {
                    ownerUid: commitRes.currentRecord.ownerUid,
                    data: commitRes.currentRecord.data,
                  }
                : null);
            ready.sseBroker.publishConflict(
              commitRes.conflict,
              activeBatchVisMode,
              conflictExistingRec
            );
            const sanitizedConflict = isAdmin
              ? commitRes.conflict
              : sanitizeConflictForCaller(
                  commitRes.conflict,
                  {
                    uid: auth.caller.uid,
                    role: auth.teamCaller.role,
                    isMaster: auth.teamCaller.isMaster,
                    staffVisibilityMode: activeBatchVisMode,
                    visibleRecordIdsByKind: batchVisibleIdsByKind,
                  },
                  conflictExistingRec
                );
            const sanitizedCurrentRecord = isAdmin
              ? commitRes.currentRecord
              : sanitizedConflict && commitRes.currentRecord
                ? {
                    ...commitRes.currentRecord,
                    data: stripPrivateNoteFields(commitRes.currentRecord.data),
                  }
                : null;
            results.push({
              operationId: op.operationId,
              idempotencyKey: idemKey,
              module: op.module,
              recordId: op.recordId,
              ok: false,
              status: 'conflict',
              httpStatus: 409,
              conflict: sanitizedConflict,
              currentRecord: sanitizedCurrentRecord,
            });
            continue;
          }

          if (commitRes.record) {
            existingByKey.set(`${op.module}::${op.recordId}`, commitRes.record);
            if (commitRes.record.module === 'workspace' && !commitRes.record.isDeleted) {
              if (commitRes.record.data?.staffVisibilityMode === 'assigned') {
                activeBatchVisMode = 'assigned';
              } else if (commitRes.record.data?.staffVisibilityMode === 'all') {
                activeBatchVisMode = 'all';
              }
            }
            if (!isAdmin && batchVisibleIdsByKind) {
              const kind = moduleToKindMap[commitRes.record.module];
              if (kind) {
                if (
                  !commitRes.record.isDeleted &&
                  isRecordDataAccessibleToCaller(
                    commitRes.record.module,
                    commitRes.record.data,
                    {
                      uid: auth.caller.uid,
                      role: auth.teamCaller.role,
                      isMaster: auth.teamCaller.isMaster,
                      staffVisibilityMode: activeBatchVisMode,
                    },
                    commitRes.record.ownerUid
                  )
                ) {
                  batchVisibleIdsByKind[kind]?.add(commitRes.record.recordId);
                } else {
                  batchVisibleIdsByKind[kind]?.delete(commitRes.record.recordId);
                }
              }
            }
          }

          if (commitRes.status === 'accepted') {
            acceptedCount += 1;
            if (
              commitRes.operation.module === 'workspace' &&
              ready.sseBroker.getConnectedCount(workspaceId) > 0
            ) {
              const currentRecs = Array.from(existingByKey.values());
              ready.sseBroker.refreshWorkspaceClientVisibility(
                workspaceId,
                activeBatchVisMode,
                (caller) => buildVisibleIdsByKindFromRecords(currentRecs, caller, activeBatchVisMode)
              );
            }
            ready.sseBroker.publishOperation(commitRes.operation, activeBatchVisMode);
          } else {
            duplicateCount += 1;
          }

          const sanitizedBatchOp = isAdmin
            ? commitRes.operation
            : {
                ...commitRes.operation,
                payload: stripPrivateNoteFields(commitRes.operation.payload),
              };
          const sanitizedBatchRec = isAdmin
            ? commitRes.record
            : commitRes.record
              ? {
                  ...commitRes.record,
                  data: stripPrivateNoteFields(commitRes.record.data),
                }
              : commitRes.record;

          results.push({
            operationId: op.operationId,
            idempotencyKey: idemKey,
            module: op.module,
            recordId: op.recordId,
            ok: true,
            status: commitRes.status,
            httpStatus: 200,
            operation: sanitizedBatchOp,
            record: sanitizedBatchRec,
            autoMergedFields: commitRes.status === 'accepted' ? commitRes.autoMergedFields : [],
          });
        } catch (opErr) {
          if (opErr instanceof CustomRolePermissionError) {
            rejectedCount += 1;
            results.push({
              operationId: op.operationId,
              idempotencyKey: idemKey,
              module: op.module,
              recordId: op.recordId,
              ok: false,
              status: 'rejected',
              httpStatus: opErr.status,
              code: opErr.code,
              error: opErr.message,
            });
            continue;
          }
          if (opErr instanceof PostgresUnavailableError) {
            throw opErr;
          }
          rejectedCount += 1;
          results.push({
            operationId: op.operationId,
            idempotencyKey: idemKey,
            module: op.module,
            recordId: op.recordId,
            ok: false,
            status: 'error',
            httpStatus: 500,
            error: opErr instanceof Error ? opErr.message : 'Failed to commit operation.',
          });
        }
      }

      const allConfirmed = conflictCount === 0 && rejectedCount === 0;
      res.status(200).json({
        ok: allConfirmed,
        allConfirmed,
        acceptedCount,
        duplicateCount,
        conflictCount,
        rejectedCount,
        results,
        state: latestState,
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Failed to synchronize CRM batch operations.');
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
        const conflict = await ready.syncHub.getConflictById(workspaceId, conflictId);
        if (!conflict) {
          res.status(404).json({ error: 'Conflict record not found.' });
          return;
        }
        const isAdmin = isCallerAdmin({
          role: auth.teamCaller.role,
          isMaster: auth.teamCaller.isMaster,
        });
        const allRecs = await ready.syncHub.listRecordsSince(workspaceId, 0);
        const visMode = await resolveStaffVisibilityMode(workspaceId, allRecs);
        const existingRec =
          allRecs.find((r) => r.module === conflict.module && r.recordId === conflict.recordId) ??
          null;
        const visibleIdsByKind = !isAdmin
          ? buildVisibleIdsByKindFromRecords(
              allRecs,
              {
                uid: auth.caller.uid,
                role: auth.teamCaller.role,
                isMaster: auth.teamCaller.isMaster,
              },
              visMode
            )
          : undefined;
        const callerVisCtx = {
          uid: auth.caller.uid,
          role: auth.teamCaller.role,
          isMaster: auth.teamCaller.isMaster,
          staffVisibilityMode: visMode,
          visibleRecordIdsByKind: visibleIdsByKind,
        };

        if (!isAdmin) {
          if (STAFF_PRIVILEGED_ADMIN_ONLY_MODULES.has(conflict.module)) {
            res.status(403).json({
              error: 'Forbidden: only Company Admins may resolve conflicts for privileged records.',
            });
            return;
          }
          const accessibleConflict = sanitizeConflictForCaller(conflict, callerVisCtx, existingRec);
          if (!accessibleConflict) {
            res.status(403).json({
              error: 'Forbidden: you do not have permission to resolve this conflict.',
            });
            return;
          }
          const perms = await deps.getEffectivePermissions(workspaceId, auth.teamCaller);
          const mergedPayload =
            parsed.data.strategy === 'custom_merge' || parsed.data.strategy === 'restore_deleted'
              ? { ...(existingRec?.data ?? conflict.remoteData), ...(parsed.data.mergedData || {}) }
              : { ...(existingRec?.data ?? conflict.remoteData), ...conflict.localData };
          const resolveDenial = checkOperationWriteAuthorization({
            op: {
              module: conflict.module,
              opType:
                parsed.data.strategy === 'restore_deleted'
                  ? 'restore'
                  : 'update',
              recordId: conflict.recordId,
              payload: mergedPayload,
            },
            auth,
            isAdmin,
            perms,
            staffVisibilityMode: visMode,
            existingRec,
            visibleRecordIdsByKind: visibleIdsByKind,
          });
          if (resolveDenial) {
            res.status(resolveDenial.status).json({
              ...(resolveDenial.code ? { code: resolveDenial.code } : {}),
              error: resolveDenial.error,
            });
            return;
          }
        }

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

        const nextResolvedVisMode =
          resolved.record.module === 'workspace'
            ? resolved.record.data?.staffVisibilityMode === 'assigned'
              ? 'assigned'
              : resolved.record.data?.staffVisibilityMode === 'all'
                ? 'all'
                : visMode
            : visMode;
        if (
          resolved.record.module === 'workspace' &&
          ready.sseBroker.getConnectedCount(workspaceId) > 0
        ) {
          const updatedRecs = allRecs.map((r) =>
            r.module === resolved.record.module && r.recordId === resolved.record.recordId
              ? resolved.record
              : r
          );
          ready.sseBroker.refreshWorkspaceClientVisibility(
            workspaceId,
            nextResolvedVisMode,
            (caller) => buildVisibleIdsByKindFromRecords(updatedRecs, caller, nextResolvedVisMode)
          );
        }
        ready.sseBroker.publishOperation(resolved.operation, nextResolvedVisMode);
        ready.sseBroker.publishConflictResolved(
          resolved.conflict,
          resolved.operation,
          nextResolvedVisMode,
          existingRec ?? { ownerUid: resolved.record.ownerUid, data: resolved.record.data }
        );

        res.json({
          ok: true,
          ...resolved,
          conflict: isAdmin
            ? resolved.conflict
            : sanitizeConflictForCaller(resolved.conflict, callerVisCtx, resolved.record),
          operation: isAdmin
            ? resolved.operation
            : {
                ...resolved.operation,
                payload: stripPrivateNoteFields(resolved.operation.payload),
              },
          record: isAdmin
            ? resolved.record
            : {
                ...resolved.record,
                data: stripPrivateNoteFields(resolved.record.data),
              },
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
      if (deps.verifyStreamTicketUser) {
        const stillAuthorized = await deps.verifyStreamTicketUser(workspaceId, verified.userUid);
        if (!stillAuthorized) {
          res.status(403).json({ error: 'Forbidden: workspace access has been suspended or revoked.' });
          return;
        }
      }

      const rawCursor =
        (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : '') ||
        (typeof req.query.cursor === 'string' ? req.query.cursor : '');
      const cursorSeq =
        rawCursor.trim() !== '' && Number.isFinite(Number(rawCursor))
          ? Math.max(0, Math.floor(Number(rawCursor)))
          : 0;

      const [summary, replayOps, allWsRecs, openConflicts] = await Promise.all([
        ready.syncHub.getWorkspaceStatusSummary(workspaceId),
        ready.syncHub.listOperationsSince(workspaceId, cursorSeq, 500),
        ready.syncHub.listRecordsSince(workspaceId, 0),
        ready.syncHub.listOpenConflicts(workspaceId),
      ]);

      const visMode = await resolveStaffVisibilityMode(workspaceId, allWsRecs);
      const isStreamAdmin = isCallerAdmin({
        role: verified.role,
        isMaster: verified.isMaster,
      });
      const visibleRecordIdsByKind = !isStreamAdmin
        ? buildVisibleIdsByKindFromRecords(
            allWsRecs,
            {
              uid: verified.userUid,
              role: verified.role,
              isMaster: verified.isMaster,
            },
            visMode
          )
        : undefined;

      const streamCallerCtx = {
        workspaceId,
        uid: verified.userUid,
        role: verified.role,
        isMaster: verified.isMaster,
        staffVisibilityMode: visMode,
        visibleRecordIdsByKind,
      };
      let filteredOpenConflictCount = summary.openConflictCount;
      if (!isStreamAdmin) {
        const recMap = new Map(allWsRecs.map((r) => [`${r.module}::${r.recordId}`, r]));
        filteredOpenConflictCount = openConflicts.filter((c) =>
          Boolean(
            sanitizeConflictForCaller(
              c,
              streamCallerCtx,
              recMap.get(`${c.module}::${c.recordId}`) ?? null
            )
          )
        ).length;
      }

      ready.sseBroker.attachStream({
        req,
        res,
        caller: streamCallerCtx,
        replayOperations: replayOps,
        state: summary.state,
        openConflictCount: filteredOpenConflictCount,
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
      const forceFullSnapshot = Boolean((req.body as { forceFullSnapshot?: unknown } | undefined)?.forceFullSnapshot);
      const result = await ready.archiveEngine.archiveWorkspaceNow(
        workspaceId,
        forceFullSnapshot ? { forceFullSnapshot: true } : undefined
      );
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
