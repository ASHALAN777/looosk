import crypto from 'node:crypto';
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
import type { Stage2DriveSyncEngine } from './stage2DriveSyncEngine.ts';
import {
  classifyPostgresError,
  PostgresUnavailableError,
} from './postgresPool.ts';
import type {
  CommitSyncOperationInput,
  PostgresSyncHub,
  SyncConflictItem,
  SyncRecordHead,
} from './postgresSyncHub.ts';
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
import {
  extractPhoneMatchKey,
  isPlaceholderContactEmail,
  isValidCsvEmail,
  isValidCsvPhone,
  normalizeCompanyNameKey,
  normalizeContactEmail,
  normalizePhoneDisplay,
} from '../utils/csvImportSchema.ts';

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
  'teamShares',
  'teamAssignments',
  'teamTransfers',
  'teamAttestations',
  'fileLinks',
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

const csvContactImportRowSchema = z
  .object({
    rowNumber: z.number().int().min(1).max(100_000),
    idempotencyKey: z.string().trim().min(3).max(160),
    recordId: z.string().trim().min(3).max(160).optional(),
    firstName: z.string().max(120).default(''),
    lastName: z.string().max(120).default(''),
    email: z.string().max(260).default(''),
    phone: z.string().max(60).default(''),
    jobTitle: z.string().max(160).default(''),
    companyName: z.string().max(200).default(''),
    lifecycleStage: z
      .enum(['Lead', 'MQL', 'SQL', 'Opportunity', 'Customer', 'Evangelist'])
      .default('Lead'),
    leadStatus: z.string().max(60).default('New'),
    leadScore: z.number().finite().min(0).max(100).optional(),
    source: z.string().max(80).default('Inbound Form'),
    tags: z.array(z.string().max(60)).max(20).optional(),
    notes: z.string().max(2000).default(''),
    lastContactedAt: z.string().max(40).optional(),
    customValues: z.record(z.string(), z.string().max(500)).optional(),
  })
  .strict();

const csvContactsImportBodySchema = z
  .object({
    importId: z
      .string()
      .trim()
      .min(3)
      .max(100)
      .regex(/^[a-zA-Z0-9_-]+$/),
    batchIndex: z.number().int().min(0).max(10_000).default(0),
    autoCreateCompanies: z.boolean().default(true),
    skipExistingDuplicates: z.boolean().default(true),
    rows: z.array(csvContactImportRowSchema).min(1).max(200),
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
  stage2DriveSyncEngine?: Stage2DriveSyncEngine | null;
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
      let driveSync: Record<string, unknown> | undefined;
      if (deps.stage2DriveSyncEngine) {
        try {
          const s2 = await deps.stage2DriveSyncEngine.getDriveSyncStatus(
            workspaceId,
            isAdmin ? undefined : { scopeToOwnerUid: auth.caller.uid }
          );
          if (s2.driveConnectionStatus !== 'not_provisioned') {
            driveSync = {
              driveConnectionStatus: s2.driveConnectionStatus,
              driveSyncStatus: s2.driveSyncStatus,
              driveReconnectRequired: s2.driveReconnectRequired,
              pendingOpsCount: s2.pendingOpsCount,
              failedOpsCount: s2.failedOpsCount,
              syncedOpsCount: s2.syncedOpsCount,
              lastSyncedSeqNo: s2.lastSyncedSeqNo,
              lastVerifiedDriveSaveAt: s2.lastVerifiedDriveSaveAt,
              nextRetryAt: s2.nextRetryAt,
              lastError: s2.lastError,
              parquetCodec: s2.parquetCodec,
            };
          }
        } catch {
          // Non-fatal: keep primary sync status response available
        }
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
        ...(driveSync ? { driveSync } : {}),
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
    const routeStartedAt = performance.now();
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const tAuthStart = performance.now();
    const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
      requireActivePass: deps.enforcePaidPass,
    });
    const authMs = performance.now() - tAuthStart;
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
      const tPermsStart = performance.now();
      const perms = await deps.getEffectivePermissions(workspaceId, auth.teamCaller);
      const permsMs = performance.now() - tPermsStart;

      const tPreLookupStart = performance.now();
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
      const hasSseListeners =
        typeof ready.sseBroker?.getConnectedCount === 'function' &&
        ready.sseBroker.getConnectedCount(workspaceId) > 0;
      const needsVisModeLookup = !isAdmin || hasSseListeners;

      let visMode: 'all' | 'assigned' = 'all';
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
        if (needsVisModeLookup) {
          const [directRec, directVisMode] = await Promise.all([
            ready.syncHub.getRecordByKey(workspaceId, op.module, op.recordId),
            resolveStaffVisibilityModeDirect(ready.syncHub, workspaceId),
          ]);
          existingRec = directRec;
          visMode = directVisMode;
        } else {
          existingRec = await ready.syncHub.getRecordByKey(workspaceId, op.module, op.recordId);
        }
      } else if (needsVisModeLookup) {
        visMode = await resolveStaffVisibilityModeDirect(ready.syncHub, workspaceId);
      }
      const preLookupMs = performance.now() - tPreLookupStart;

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
      const saveStarted = performance.now();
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
      const pgTxMs = performance.now() - saveStarted;
      globalSyncTimingRecorder.record({
        requestId: saveReqId,
        workspaceId,
        stage: 'first_save',
        durationMs: Math.round(pgTxMs),
        outcome: result.status === 'conflict' ? 'error' : 'ok',
        errorCode: result.status === 'conflict' ? 'SYNC_CONFLICT' : null,
      });

      const formatServerTiming = (sseMs: number) => {
        const totalMs = performance.now() - routeStartedAt;
        return [
          `auth;dur=${authMs.toFixed(1)}`,
          `perms;dur=${permsMs.toFixed(1)}`,
          `pre;dur=${preLookupMs.toFixed(1)}`,
          `pg;dur=${pgTxMs.toFixed(1)}`,
          ...(result.timings
            ? [
                `pg_lock;dur=${result.timings.stateLockMs.toFixed(1)}`,
                `pg_idem;dur=${result.timings.idempotencyLookupMs.toFixed(1)}`,
                `pg_rec;dur=${result.timings.existingRecordLockMs.toFixed(1)}`,
                `pg_op;dur=${result.timings.opInsertMs.toFixed(1)}`,
                `pg_upsert;dur=${result.timings.recordUpsertMs.toFixed(1)}`,
                `pg_state;dur=${result.timings.stateUpdateMs.toFixed(1)}`,
              ]
            : []),
          `sse;dur=${sseMs.toFixed(1)}`,
          `total;dur=${totalMs.toFixed(1)}`,
        ].join(', ');
      };

      if (result.status === 'conflict') {
        const tSse = performance.now();
        const conflictExistingRec =
          existingRec ??
          (result.currentRecord
            ? {
                ownerUid: result.currentRecord.ownerUid,
                data: result.currentRecord.data,
              }
            : null);
        ready.sseBroker.publishConflict(result.conflict, visMode, conflictExistingRec);
        const sseMs = performance.now() - tSse;
        res.setHeader('Server-Timing', formatServerTiming(sseMs));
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

      let sseMs = 0;
      if (result.status === 'accepted') {
        const sseStarted = performance.now();
        if (
          op.module === 'workspace' &&
          typeof ready.sseBroker?.getConnectedCount === 'function' &&
          ready.sseBroker.getConnectedCount(workspaceId) > 0
        ) {
          const latestRecs = await ready.syncHub.listRecordsSince(workspaceId, 0);
          const nextVisMode = await resolveStaffVisibilityMode(workspaceId, latestRecs);
          ready.sseBroker.refreshWorkspaceClientVisibility(workspaceId, nextVisMode, (caller) =>
            buildVisibleIdsByKindFromRecords(latestRecs, caller, nextVisMode)
          );
          ready.sseBroker.publishOperation(result.operation, nextVisMode);
        } else {
          ready.sseBroker.publishOperation(result.operation, visMode);
        }
        sseMs = performance.now() - sseStarted;
        globalSyncTimingRecorder.record({
          requestId: saveReqId,
          workspaceId,
          stage: 'first_sse_broadcast',
          durationMs: Math.round(sseMs),
          outcome: 'ok',
          errorCode: null,
        });
      }

      res.setHeader('Server-Timing', formatServerTiming(sseMs));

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
        typeof ready.sseBroker?.getConnectedCount === 'function' &&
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

      const batchStartedAt = performance.now();
      const batchId = `bat_${crypto.randomBytes(6).toString('hex')}`;
      const opsList = parsed.data.operations;
      const containsWorkspaceUpdate = opsList.some((op) => op.module === 'workspace');
      const useSingleTransaction =
        !containsWorkspaceUpdate &&
        typeof ready.syncHub.commitOperationsBatch === 'function';

      let ssePublishMs = 0;
      let pgQueryCount = 0;

      if (useSingleTransaction) {
        const resultSlots: Array<(typeof results)[number] | null> = new Array(opsList.length).fill(null);
        const authorizedSlots: Array<{
          slotIndex: number;
          op: (typeof opsList)[number];
          idemKey: string;
          input: CommitSyncOperationInput;
          existingRec: SyncRecordHead | null;
        }> = [];

        for (let i = 0; i < opsList.length; i++) {
          const op = opsList[i]!;
          const idemKey = op.idempotencyKey || op.operationId;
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
            resultSlots[i] = {
              operationId: op.operationId,
              idempotencyKey: idemKey,
              module: op.module,
              recordId: op.recordId,
              ok: false,
              status: 'rejected',
              httpStatus: authDenial.status,
              ...(authDenial.code ? { code: authDenial.code } : {}),
              error: authDenial.error,
            };
            continue;
          }
          authorizedSlots.push({
            slotIndex: i,
            op,
            idemKey,
            existingRec,
            input: {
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
            },
          });
        }

        if (authorizedSlots.length > 0) {
          const batchCommit = await ready.syncHub.commitOperationsBatch(
            authorizedSlots.map((s) => s.input)
          );
          latestState = batchCommit.workspaceState;
          pgQueryCount = batchCommit.queryCount;

          const tSse = performance.now();
          for (let j = 0; j < authorizedSlots.length; j++) {
            const slot = authorizedSlots[j]!;
            const commitRes = batchCommit.results[j]!;

            if (commitRes.status === 'conflict') {
              conflictCount += 1;
              const conflictExistingRec =
                slot.existingRec ??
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
              resultSlots[slot.slotIndex] = {
                operationId: slot.op.operationId,
                idempotencyKey: slot.idemKey,
                module: slot.op.module,
                recordId: slot.op.recordId,
                ok: false,
                status: 'conflict',
                httpStatus: 409,
                conflict: sanitizedConflict,
                currentRecord: sanitizedCurrentRecord,
              };
              continue;
            }

            if (commitRes.record) {
              existingByKey.set(`${slot.op.module}::${slot.op.recordId}`, commitRes.record);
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

            resultSlots[slot.slotIndex] = {
              operationId: slot.op.operationId,
              idempotencyKey: slot.idemKey,
              module: slot.op.module,
              recordId: slot.op.recordId,
              ok: true,
              status: commitRes.status,
              httpStatus: 200,
              operation: sanitizedBatchOp,
              record: sanitizedBatchRec,
              autoMergedFields: commitRes.status === 'accepted' ? commitRes.autoMergedFields : [],
            };
          }
          ssePublishMs = performance.now() - tSse;
        }

        for (const r of resultSlots) {
          if (r) results.push(r);
        }
      } else {
        for (const op of opsList) {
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
            pgQueryCount += 6;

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
      }

      const totalBatchMs = Number((performance.now() - batchStartedAt).toFixed(2));
      console.info(
        JSON.stringify({
          event: 'sync_batch_completed',
          batchId,
          workspaceId,
          mode: useSingleTransaction ? 'single_tx_bulk' : 'sequential_tx',
          opCount: opsList.length,
          acceptedCount,
          duplicateCount,
          conflictCount,
          rejectedCount,
          pgQueryCount,
          ssePublishMs: Number(ssePublishMs.toFixed(2)),
          totalServerMs: totalBatchMs,
        })
      );

      const allConfirmed = conflictCount === 0 && rejectedCount === 0;
      res.status(200).json({
        ok: allConfirmed,
        allConfirmed,
        acceptedCount,
        duplicateCount,
        conflictCount,
        rejectedCount,
        queryCount: pgQueryCount,
        results,
        state: latestState,
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Failed to synchronize CRM batch operations.');
    }
  });

  // 2c. Optimized Bulk CSV Contact + Company Import Pipeline
  // Resolves existing companies & duplicate contacts in bulk, creates missing companies in 1 transaction,
  // commits valid contacts in 1 transaction, preserves RBAC & idempotency, and logs safe timing metrics.
  router.post('/api/workspaces/:workspaceId/sync/imports/contacts', async (req, res) => {
    const startedAt = performance.now();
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

    const parsed = csvContactsImportBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid CSV contact import payload.',
      });
      return;
    }

    const { importId, batchIndex, autoCreateCompanies, skipExistingDuplicates, rows } = parsed.data;
    const isAdmin =
      auth.teamCaller.isMaster || auth.teamCaller.role === 'company_admin';
    const actorName =
      auth.teamCaller.displayName || auth.caller.displayName || auth.caller.email || auth.caller.uid;
    const nowIso = new Date().toISOString();
    const todayDate = nowIso.slice(0, 10);

    let companyLookupMs = 0;
    let companyCreateMs = 0;
    let contactLookupMs = 0;
    let contactWriteMs = 0;
    let auditLogMs = 0;
    let ssePublishMs = 0;
    let queryCount = 0;

    type ImportOutcome =
      | 'imported'
      | 'duplicate_skipped'
      | 'validation_rejected'
      | 'permission_denied'
      | 'conflict'
      | 'database_failure'
      | 'pending_retry';

    interface RowOutcome {
      rowNumber: number;
      idempotencyKey: string;
      outcome: ImportOutcome;
      recordId?: string;
      companyId?: string;
      companyName?: string;
      idempotentReplay?: boolean;
      error?: string;
      code?: string;
    }

    try {
      const perms = await deps.getEffectivePermissions(workspaceId, auth.teamCaller);
      const visMode = await resolveStaffVisibilityModeDirect(ready.syncHub, workspaceId);
      queryCount += 1;

      const hasPerm = (perm: 'create_leads' | 'create_contacts' | 'create_companies'): boolean => {
        if (isAdmin) return true;
        try {
          assertCustomRolePermission(perms, perm);
          return true;
        } catch {
          return false;
        }
      };
      const canCreateLead = hasPerm('create_leads');
      const canCreateContact = hasPerm('create_contacts');
      const canCreateCompany = hasPerm('create_companies');

      const rowOutcomes = new Map<number, RowOutcome>();
      const validRows: Array<(typeof rows)[number]> = [];

      // 1. Validate rows and check per-row creation permissions
      for (const row of rows) {
        const cleanEmail = normalizeContactEmail(row.email);
        const cleanPhone = row.phone.trim();
        const cleanFirst = row.firstName.trim();
        const cleanLast = row.lastName.trim();
        const hasRealEmail = Boolean(cleanEmail) && !isPlaceholderContactEmail(cleanEmail);

        if (hasRealEmail && !isValidCsvEmail(cleanEmail)) {
          rowOutcomes.set(row.rowNumber, {
            rowNumber: row.rowNumber,
            idempotencyKey: row.idempotencyKey,
            outcome: 'validation_rejected',
            error: `Invalid email address "${row.email.trim()}".`,
          });
          continue;
        }
        if (cleanPhone && !isValidCsvPhone(cleanPhone)) {
          rowOutcomes.set(row.rowNumber, {
            rowNumber: row.rowNumber,
            idempotencyKey: row.idempotencyKey,
            outcome: 'validation_rejected',
            error: `Invalid phone number "${cleanPhone}".`,
          });
          continue;
        }
        if (!cleanFirst && !cleanLast && !hasRealEmail && !cleanPhone) {
          rowOutcomes.set(row.rowNumber, {
            rowNumber: row.rowNumber,
            idempotencyKey: row.idempotencyKey,
            outcome: 'validation_rejected',
            error: 'Row must include at least a name, email, or phone number.',
          });
          continue;
        }

        const isLeadRow = row.lifecycleStage.trim().toLowerCase() === 'lead';
        if ((isLeadRow && !canCreateLead) || (!isLeadRow && !canCreateContact)) {
          rowOutcomes.set(row.rowNumber, {
            rowNumber: row.rowNumber,
            idempotencyKey: row.idempotencyKey,
            outcome: 'permission_denied',
            code: 'PERMISSION_DENIED',
            error: isLeadRow
              ? 'Your role does not allow creating leads.'
              : 'Your role does not allow creating contacts.',
          });
          continue;
        }

        validRows.push(row);
      }

      // 2. Bulk company resolution (single parameterized workspace-scoped query)
      const companyIdByNorm = new Map<string, string>();
      const companyDisplayByNorm = new Map<string, string>();
      const companyPhoneByNorm = new Map<string, string>();
      for (const row of validRows) {
        const displayName = row.companyName.trim().replace(/\s+/g, ' ');
        const normKey = normalizeCompanyNameKey(displayName);
        if (!normKey) continue;
        if (!companyDisplayByNorm.has(normKey)) {
          companyDisplayByNorm.set(normKey, displayName);
          companyPhoneByNorm.set(normKey, row.phone.trim() ? normalizePhoneDisplay(row.phone) : '');
        }
      }

      const uniqueNormCompanyNames = Array.from(companyDisplayByNorm.keys());
      const createdCompanies: SyncRecordHead[] = [];
      let companyPermissionDenied = false;

      if (uniqueNormCompanyNames.length > 0) {
        const tCoLookup = performance.now();
        const existingCompanies = await ready.syncHub.findCompaniesByNormalizedNames(
          workspaceId,
          uniqueNormCompanyNames
        );
        queryCount += 1;
        companyLookupMs = performance.now() - tCoLookup;

        for (const co of existingCompanies) {
          const nameVal = typeof co.data.name === 'string' ? co.data.name : '';
          const normKey = normalizeCompanyNameKey(nameVal);
          if (!normKey || companyIdByNorm.has(normKey)) continue;
          // Reuse existing company ID even across case/whitespace differences without overwriting data.
          // For Staff under assigned-only visibility, avoid leaking inaccessible company metadata.
          if (
            !isAdmin &&
            visMode === 'assigned' &&
            !isRecordDataAccessibleToCaller(
              'companies',
              co.data,
              {
                uid: auth.caller.uid,
                role: auth.teamCaller.role,
                isMaster: auth.teamCaller.isMaster,
                staffVisibilityMode: visMode,
              },
              co.ownerUid
            )
          ) {
            // Mark as matched to avoid creating a duplicate company owned by someone else,
            // while never exposing its private fields in the response.
            companyIdByNorm.set(normKey, co.recordId);
            continue;
          }
          companyIdByNorm.set(normKey, co.recordId);
        }

        // 3. Bulk-create genuinely missing companies in ONE single transaction
        if (autoCreateCompanies) {
          const missingNorms = uniqueNormCompanyNames.filter((k) => !companyIdByNorm.has(k));
          if (missingNorms.length > 0) {
            if (!canCreateCompany) {
              companyPermissionDenied = true;
            } else {
              const companyOps: CommitSyncOperationInput[] = missingNorms.map((normKey) => {
                const displayName = companyDisplayByNorm.get(normKey)!;
                const hash = crypto
                  .createHash('sha256')
                  .update(`${workspaceId}:company:${normKey}`)
                  .digest('hex');
                const recordId = `cmp_imp_${hash.slice(0, 16)}`;
                const idemKey = `imp_co_${hash.slice(0, 24)}`;
                return {
                  workspaceId,
                  operationId: idemKey,
                  idempotencyKey: idemKey,
                  actorUid: auth.caller.uid,
                  actorName,
                  module: 'companies',
                  recordId,
                  opType: 'create',
                  baseRevision: 0,
                  payload: {
                    id: recordId,
                    ownerId: auth.caller.uid,
                    ownerName: actorName,
                    name: displayName,
                    domain: '',
                    industry: 'General',
                    size: '1-10',
                    annualRevenue: 0,
                    phone: companyPhoneByNorm.get(normKey) || '',
                    city: '',
                    country: '',
                    accountType: 'Prospect',
                    notes: 'Auto-created from CSV contact import.',
                    customValues: {},
                    createdAt: nowIso,
                    updatedAt: nowIso,
                  },
                  clientCreatedAt: nowIso,
                };
              });

              const tCoCreate = performance.now();
              const coBatchRes = await ready.syncHub.commitOperationsBatch(companyOps);
              queryCount += coBatchRes.queryCount;
              companyCreateMs = performance.now() - tCoCreate;

              const tCoSse = performance.now();
              for (const resItem of coBatchRes.results) {
                if (resItem.status === 'accepted') {
                  const normKey = normalizeCompanyNameKey(
                    String(resItem.record.data.name || '')
                  );
                  if (normKey) companyIdByNorm.set(normKey, resItem.record.recordId);
                  createdCompanies.push(resItem.record);
                  ready.sseBroker.publishOperation(resItem.operation, visMode);
                } else if (resItem.status === 'duplicate' && resItem.record) {
                  const normKey = normalizeCompanyNameKey(
                    String(resItem.record.data.name || '')
                  );
                  if (normKey) companyIdByNorm.set(normKey, resItem.record.recordId);
                  createdCompanies.push(resItem.record);
                }
              }
              ssePublishMs += performance.now() - tCoSse;
            }
          }
        }
      }

      // 4. Bulk contact duplicate lookup (existing DB rows + in-batch duplicate check)
      const emailsToCheck: string[] = [];
      const phonesToCheck: string[] = [];
      for (const row of validRows) {
        const normEmail = normalizeContactEmail(row.email);
        if (!isPlaceholderContactEmail(normEmail)) emailsToCheck.push(normEmail);
        const pk = extractPhoneMatchKey(row.phone);
        if (pk) phonesToCheck.push(pk);
      }

      const existingEmailSet = new Set<string>();
      const existingPhoneSet = new Set<string>();
      const existingIdemToRecord = new Map<string, string>();
      if (skipExistingDuplicates && (emailsToCheck.length > 0 || phonesToCheck.length > 0)) {
        const tCtLookup = performance.now();
        const existingContacts = await ready.syncHub.findContactsByEmailsAndPhones(
          workspaceId,
          emailsToCheck,
          phonesToCheck
        );
        queryCount += 1;
        contactLookupMs = performance.now() - tCtLookup;

        for (const c of existingContacts) {
          const emailVal =
            typeof c.data.email === 'string' ? normalizeContactEmail(c.data.email) : '';
          if (!isPlaceholderContactEmail(emailVal)) existingEmailSet.add(emailVal);
          const phoneVal = typeof c.data.phone === 'string' ? extractPhoneMatchKey(c.data.phone) : '';
          if (phoneVal) existingPhoneSet.add(phoneVal);
          if (c.lastOperationId) {
            existingIdemToRecord.set(c.lastOperationId, c.recordId);
          }
        }
      }

      const seenBatchEmails = new Set<string>();
      const seenBatchPhones = new Set<string>();
      const contactOps: CommitSyncOperationInput[] = [];
      const contactMetaByOpId = new Map<
        string,
        { row: (typeof rows)[number]; companyId: string; companyName: string }
      >();

      for (const row of validRows) {
        const normEmail = normalizeContactEmail(row.email);
        const hasRealEmail = !isPlaceholderContactEmail(normEmail);
        const pk = extractPhoneMatchKey(row.phone);
        const cleanCompanyName = row.companyName.trim().replace(/\s+/g, ' ');
        const companyNorm = normalizeCompanyNameKey(cleanCompanyName);
        const resolvedCompanyId = companyNorm ? companyIdByNorm.get(companyNorm) || '' : '';

        if (skipExistingDuplicates) {
          const matchesBatch =
            (hasRealEmail && seenBatchEmails.has(normEmail)) ||
            (Boolean(pk) && seenBatchPhones.has(pk));
          const matchesDb =
            (hasRealEmail && existingEmailSet.has(normEmail)) ||
            (Boolean(pk) && existingPhoneSet.has(pk));
          // Allow idempotent replay when the exact same operation/idempotencyKey already committed this record
          const isExactReplay = existingIdemToRecord.has(row.idempotencyKey);
          if (!isExactReplay && (matchesBatch || matchesDb)) {
            rowOutcomes.set(row.rowNumber, {
              rowNumber: row.rowNumber,
              idempotencyKey: row.idempotencyKey,
              outcome: 'duplicate_skipped',
              companyId: resolvedCompanyId || undefined,
              companyName: cleanCompanyName || undefined,
              error: matchesBatch
                ? 'Duplicate email or phone within the same CSV batch.'
                : 'Matches an existing contact in this workspace.',
            });
            continue;
          }
        }

        if (hasRealEmail) seenBatchEmails.add(normEmail);
        if (pk) seenBatchPhones.add(pk);

        const hash = crypto
          .createHash('sha256')
          .update(`${workspaceId}:contact:${row.idempotencyKey}`)
          .digest('hex');
        const recordId = row.recordId || `cnt_imp_${hash.slice(0, 16)}`;
        const opId = row.idempotencyKey;
        const formattedPhone = row.phone.trim() ? normalizePhoneDisplay(row.phone) : '';

        contactOps.push({
          workspaceId,
          operationId: opId,
          idempotencyKey: row.idempotencyKey,
          actorUid: auth.caller.uid,
          actorName,
          module: 'contacts',
          recordId,
          opType: 'create',
          baseRevision: 0,
          payload: {
            id: recordId,
            ownerId: auth.caller.uid,
            ownerName: actorName,
            firstName: row.firstName.trim() || 'Imported',
            lastName: row.lastName.trim() || 'Lead',
            email: normEmail || 'lead@example.com',
            phone: formattedPhone,
            jobTitle: row.jobTitle.trim(),
            companyId: resolvedCompanyId,
            companyName: cleanCompanyName,
            lifecycleStage: row.lifecycleStage,
            leadStatus: row.leadStatus || 'New',
            leadScore: typeof row.leadScore === 'number' ? Math.round(row.leadScore) : 35,
            source: row.source || 'Inbound Form',
            tags: (row.tags && row.tags.length > 0 ? row.tags : ['CSV Import']).slice(0, 20),
            notes: row.notes.trim(),
            lastContactedAt: row.lastContactedAt || todayDate,
            customValues: row.customValues || {},
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          clientCreatedAt: nowIso,
        });
        contactMetaByOpId.set(opId, {
          row,
          companyId: resolvedCompanyId,
          companyName: cleanCompanyName,
        });
      }

      // 5. Commit valid contacts in ONE single PostgreSQL transaction
      let latestState: Awaited<ReturnType<PostgresSyncHub['getWorkspaceState']>> | null = null;
      const importedContacts: SyncRecordHead[] = [];

      if (contactOps.length > 0) {
        const tCtWrite = performance.now();
        const ctBatchRes = await ready.syncHub.commitOperationsBatch(contactOps);
        queryCount += ctBatchRes.queryCount;
        latestState = ctBatchRes.workspaceState;
        contactWriteMs = performance.now() - tCtWrite;

        const tCtSse = performance.now();
        for (let i = 0; i < contactOps.length; i++) {
          const op = contactOps[i]!;
          const meta = contactMetaByOpId.get(op.operationId)!;
          const resItem = ctBatchRes.results[i]!;

          if (resItem.status === 'accepted') {
            importedContacts.push(resItem.record);
            ready.sseBroker.publishOperation(resItem.operation, visMode);
            rowOutcomes.set(meta.row.rowNumber, {
              rowNumber: meta.row.rowNumber,
              idempotencyKey: meta.row.idempotencyKey,
              outcome: 'imported',
              recordId: resItem.record.recordId,
              companyId: meta.companyId || undefined,
              companyName: meta.companyName || undefined,
            });
          } else if (resItem.status === 'duplicate') {
            if (resItem.record) {
              importedContacts.push(resItem.record);
            }
            rowOutcomes.set(meta.row.rowNumber, {
              rowNumber: meta.row.rowNumber,
              idempotencyKey: meta.row.idempotencyKey,
              outcome: 'imported',
              idempotentReplay: true,
              recordId: resItem.record?.recordId,
              companyId: meta.companyId || undefined,
              companyName: meta.companyName || undefined,
            });
          } else if (resItem.status === 'conflict') {
            ready.sseBroker.publishConflict(resItem.conflict, visMode, resItem.currentRecord);
            rowOutcomes.set(meta.row.rowNumber, {
              rowNumber: meta.row.rowNumber,
              idempotencyKey: meta.row.idempotencyKey,
              outcome: 'conflict',
              recordId: resItem.currentRecord.recordId,
              companyId: meta.companyId || undefined,
              companyName: meta.companyName || undefined,
              error: 'Record conflicted with a newer workspace change.',
            });
          }
        }
        ssePublishMs += performance.now() - tCtSse;
      }

      // 6. Single batch audit log (best-effort; never fails already-committed contacts)
      if (importedContacts.length > 0 && isAdmin) {
        const tAudit = performance.now();
        try {
          const auditHash = crypto
            .createHash('sha256')
            .update(`${workspaceId}:audit:${importId}:${batchIndex}`)
            .digest('hex')
            .slice(0, 16);
          const auditId = `aud_imp_${auditHash}`;
          const auditRes = await ready.syncHub.commitOperation({
            workspaceId,
            operationId: auditId,
            idempotencyKey: auditId,
            actorUid: auth.caller.uid,
            actorName,
            module: 'auditLogs',
            recordId: auditId,
            opType: 'create',
            baseRevision: 0,
            payload: {
              id: auditId,
              actorUid: auth.caller.uid,
              actorName,
              action: 'BULK_CONTACTS_IMPORTED',
              entityType: 'contact',
              entityId: importId,
              entityName: `${importedContacts.length} Contacts CSV Import (Batch ${batchIndex + 1})`,
              metadata: {
                importId,
                batchIndex,
                contactsImported: importedContacts.length,
                companiesCreated: createdCompanies.length,
                source: 'CSV Import',
              },
              createdAt: nowIso,
            },
            clientCreatedAt: nowIso,
          });
          queryCount += 6;
          if (auditRes.status === 'accepted') {
            latestState = auditRes.workspaceState;
            ready.sseBroker.publishOperation(auditRes.operation, visMode);
          }
        } catch {
          // Best-effort audit write must not invalidate already-committed contacts.
        }
        auditLogMs = performance.now() - tAudit;
      }

      const orderedResults = rows.map(
        (r) =>
          rowOutcomes.get(r.rowNumber) ?? {
            rowNumber: r.rowNumber,
            idempotencyKey: r.idempotencyKey,
            outcome: 'database_failure' as const,
            error: 'Row did not produce a confirmed outcome.',
          }
      );

      const counts = {
        total: orderedResults.length,
        imported: 0,
        duplicateSkipped: 0,
        validationRejected: 0,
        permissionDenied: 0,
        conflict: 0,
        databaseFailure: 0,
        pendingRetry: 0,
        companiesCreated: createdCompanies.length,
        companiesReused: Math.max(0, companyIdByNorm.size - createdCompanies.length),
      };
      for (const r of orderedResults) {
        if (r.outcome === 'imported') counts.imported += 1;
        else if (r.outcome === 'duplicate_skipped') counts.duplicateSkipped += 1;
        else if (r.outcome === 'validation_rejected') counts.validationRejected += 1;
        else if (r.outcome === 'permission_denied') counts.permissionDenied += 1;
        else if (r.outcome === 'conflict') counts.conflict += 1;
        else if (r.outcome === 'database_failure') counts.databaseFailure += 1;
        else if (r.outcome === 'pending_retry') counts.pendingRetry += 1;
      }

      const totalServerMs = Number((performance.now() - startedAt).toFixed(2));
      const timings = {
        companyLookupMs: Number(companyLookupMs.toFixed(2)),
        companyCreateMs: Number(companyCreateMs.toFixed(2)),
        contactLookupMs: Number(contactLookupMs.toFixed(2)),
        contactWriteMs: Number(contactWriteMs.toFixed(2)),
        auditLogMs: Number(auditLogMs.toFixed(2)),
        ssePublishMs: Number(ssePublishMs.toFixed(2)),
        totalServerMs,
      };

      // Safe structured telemetry log (no tokens, cookies, passwords, emails, or phones)
      console.info(
        JSON.stringify({
          event: 'csv_contacts_import_batch',
          importId,
          batchIndex,
          workspaceId,
          counts,
          queryCount,
          timings,
        })
      );

      const companyMapping: Record<string, string> = {};
      for (const [k, id] of companyIdByNorm.entries()) {
        companyMapping[k] = id;
      }

      res.status(200).json({
        ok: counts.databaseFailure === 0 && counts.conflict === 0,
        importId,
        batchIndex,
        counts,
        companyPermissionDenied,
        companyMapping,
        createdCompanies: createdCompanies.map((c) => ({
          ...(isAdmin ? c : { ...c, data: stripPrivateNoteFields(c.data) }),
        })),
        importedContacts: importedContacts.map((c) => ({
          ...(isAdmin ? c : { ...c, data: stripPrivateNoteFields(c.data) }),
        })),
        results: orderedResults,
        queryCount,
        timings,
        state: latestState,
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Failed to import CSV contacts batch.');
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
          typeof ready.sseBroker?.getConnectedCount === 'function' &&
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
      const requestedMode = (req.body as { mode?: unknown } | undefined)?.mode;
      if (deps.stage2DriveSyncEngine) {
        const s2Status = await deps.stage2DriveSyncEngine
          .getDriveSyncStatus(workspaceId)
          .catch(() => null);
        const isStage2Active = Boolean(
          s2Status &&
            (s2Status.driveConnectionStatus === 'ready' ||
              s2Status.driveConnectionStatus === 'connected' ||
              s2Status.driveConnectionStatus === 'provisioning' ||
              s2Status.driveConnectionStatus === 'needs_reconnect')
        );
        if (isStage2Active && requestedMode === 'stage1') {
          res.status(409).json({
            ok: false,
            errorCode: 'stage2_workspace_protected',
            error:
              'This workspace uses Stage 2 Google Drive BYOS sync. Stage 1 archival is disabled to protect operational records.',
          });
          return;
        }
        if (isStage2Active) {
          const s2Result = await deps.stage2DriveSyncEngine.syncWorkspaceNow({
            workspaceId,
            force: true,
          });
          if (s2Result.reconnectRequired || s2Result.errorCode === 'DRIVE_RECONNECT_REQUIRED') {
            res.status(401).json({ ok: false, stage: 2, archived: false, ...s2Result });
            return;
          }
          if (
            s2Result.errorCode === 'DRIVE_CONNECTION_NOT_READY' ||
            s2Result.errorCode === 'SYNC_IN_PROGRESS' ||
            s2Result.errorCode === 'MEMBER_FOLDER_NOT_PROVISIONED'
          ) {
            res.status(409).json({ ok: false, stage: 2, archived: false, ...s2Result });
            return;
          }
          if (s2Result.failedCollections.length > 0 || s2Result.errorCode) {
            res.status(502).json({ ok: false, stage: 2, archived: false, ...s2Result });
            return;
          }
          res.json({
            ok: true,
            stage: 2,
            archived: s2Result.synced,
            ...s2Result,
          });
          return;
        }
      }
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

  // 8. Stage 2 Google Drive BYOS Honest Status (Staff scoped to own folder metadata only)
  router.get('/api/workspaces/:workspaceId/sync/drive-status', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
      requireActivePass: false,
    });
    if (!auth) return;
    if (!deps.stage2DriveSyncEngine) {
      res.status(503).json({
        code: deps.postgresConfigError ? 'POSTGRES_CONFIG_ERROR' : 'STAGE2_SYNC_UNAVAILABLE',
        error: 'Stage 2 Google Drive synchronization is unavailable (PostgreSQL not configured).',
      });
      return;
    }
    try {
      const isAdmin = isCallerAdmin({
        role: auth.teamCaller.role,
        isMaster: auth.teamCaller.isMaster,
      });
      const status = await deps.stage2DriveSyncEngine.getDriveSyncStatus(
        workspaceId,
        isAdmin ? undefined : { scopeToOwnerUid: auth.caller.uid }
      );
      res.json({
        ok: true,
        ...status,
      });
    } catch (err) {
      handleSyncRouteError(res, err, 'Unable to read Google Drive synchronization status.');
    }
  });

  // 9. Stage 2 Manual Drive Sync Trigger (Admin: workspace; Staff: strictly own member folder)
  router.post('/api/workspaces/:workspaceId/sync/drive-sync-now', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
      requireActivePass: false,
    });
    if (!auth) return;
    if (!deps.stage2DriveSyncEngine) {
      res.status(503).json({
        code: deps.postgresConfigError ? 'POSTGRES_CONFIG_ERROR' : 'STAGE2_SYNC_UNAVAILABLE',
        error: 'Stage 2 Google Drive synchronization is unavailable (PostgreSQL not configured).',
      });
      return;
    }
    try {
      const isAdmin = isCallerAdmin({
        role: auth.teamCaller.role,
        isMaster: auth.teamCaller.isMaster,
      });
      const force = Boolean((req.body as { force?: unknown } | undefined)?.force);
      const result = await deps.stage2DriveSyncEngine.syncWorkspaceNow({
        workspaceId,
        force,
        // Never trust body ownerUid/userId — Staff is strictly scoped to own folder
        restrictToOwnerUid: isAdmin ? undefined : auth.caller.uid,
      });
      if (result.reconnectRequired || result.errorCode === 'DRIVE_RECONNECT_REQUIRED') {
        res.status(401).json({ ok: false, ...result });
        return;
      }
      if (
        result.errorCode === 'DRIVE_CONNECTION_NOT_READY' ||
        result.errorCode === 'SYNC_IN_PROGRESS' ||
        result.errorCode === 'MEMBER_FOLDER_NOT_PROVISIONED'
      ) {
        res.status(409).json({ ok: false, ...result });
        return;
      }
      if (result.failedCollections.length > 0 || result.errorCode) {
        res.status(502).json({ ok: false, ...result });
        return;
      }
      res.json({ ok: true, ...result });
    } catch (err) {
      handleSyncRouteError(res, err, 'Failed to synchronize CRM changes to Google Drive.');
    }
  });

  // 10. Stage 2 Controlled Reconcile From Google Drive (Company Admin Only, default preview)
  const reconcileBodySchema = z
    .object({
      applyMode: z.enum(['preview', 'fill_missing']).default('preview'),
    })
    .strict();

  router.post('/api/workspaces/:workspaceId/sync/drive-reconcile', async (req, res) => {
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
    if (!deps.stage2DriveSyncEngine) {
      res.status(503).json({
        code: deps.postgresConfigError ? 'POSTGRES_CONFIG_ERROR' : 'STAGE2_SYNC_UNAVAILABLE',
        error: 'Stage 2 Google Drive reconciliation is unavailable (PostgreSQL not configured).',
      });
      return;
    }
    const parsed = reconcileBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid reconcile options.',
      });
      return;
    }
    try {
      const diff = await deps.stage2DriveSyncEngine.reconcileFromDrive({
        workspaceId,
        applyMode: parsed.data.applyMode,
        actorUid: auth.caller.uid,
      });
      res.json({ ok: true, ...diff });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/401|expired|revoked|BYOS_AUTH_EXPIRED/i.test(msg)) {
        res.status(401).json({
          ok: false,
          code: 'DRIVE_RECONNECT_REQUIRED',
          error: 'Google Drive authorization expired or was revoked. Please reconnect Google Drive.',
        });
        return;
      }
      if (/BYOS_DISCONNECTED/i.test(msg)) {
        res.status(409).json({
          ok: false,
          code: 'DRIVE_CONNECTION_NOT_READY',
          error: 'Google Drive is not connected for this workspace.',
        });
        return;
      }
      handleSyncRouteError(res, err, 'Failed to reconcile CRM data from Google Drive.');
    }
  });

  // 11. Explicit Non-Destructive Pull From Google Drive (Admin full workspace; Staff own folder + permitted shared)
  const drivePullBodySchema = z
    .object({
      applyMode: z.enum(['preview', 'apply', 'fill_missing']).default('apply'),
      includeLegacyStage1: z.boolean().default(true),
    })
    .strict();

  router.post('/api/workspaces/:workspaceId/sync/drive-pull', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!deps.isValidWorkspaceId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await deps.verifyWorkspaceCaller(req, res, workspaceId, {
      requireActivePass: false,
    });
    if (!auth) return;
    if (!deps.stage2DriveSyncEngine) {
      res.status(503).json({
        code: deps.postgresConfigError ? 'POSTGRES_CONFIG_ERROR' : 'STAGE2_SYNC_UNAVAILABLE',
        error: 'Google Drive pull is unavailable (PostgreSQL not configured).',
      });
      return;
    }
    const parsed = drivePullBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid Google Drive pull options.',
      });
      return;
    }
    try {
      const pullResult = await deps.stage2DriveSyncEngine.pullFromGoogleDrive({
        workspaceId,
        actorUid: auth.caller.uid,
        actorRole: auth.teamCaller.role,
        isMaster: Boolean(auth.teamCaller.isMaster),
        applyMode: parsed.data.applyMode,
        includeLegacyStage1: parsed.data.includeLegacyStage1,
      });

      if (pullResult.reconnectRequired || pullResult.errorCode === 'DRIVE_RECONNECT_REQUIRED') {
        res.status(401).json({
          ok: false,
          code: 'DRIVE_RECONNECT_REQUIRED',
          error:
            pullResult.errorMessage ||
            'Google Drive authorization expired or was revoked. Please reconnect Google Drive.',
          ...pullResult,
        });
        return;
      }

      if (
        pullResult.errorCode === 'PULL_IN_PROGRESS' ||
        pullResult.errorCode === 'DRIVE_CONNECTION_NOT_READY' ||
        pullResult.errorCode?.startsWith('DRIVE_IDENTITY_') ||
        (pullResult.errorCode?.startsWith('STAGE1_FOLDER_') &&
          pullResult.restoredCount === 0 &&
          pullResult.collectionsChecked === 0)
      ) {
        res.status(409).json({
          ok: false,
          code: pullResult.errorCode,
          error:
            pullResult.errorMessage ||
            'Google Drive pull could not start due to workspace Drive state or an active pull.',
          ...pullResult,
        });
        return;
      }

      if (pullResult.conflictsCreated.length > 0 && deps.sseBroker) {
        for (const conflict of pullResult.conflictsCreated) {
          deps.sseBroker.publishConflict(conflict);
        }
      }

      res.json({ ok: true, ...pullResult });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/401|expired|revoked|BYOS_AUTH_EXPIRED/i.test(msg)) {
        res.status(401).json({
          ok: false,
          code: 'DRIVE_RECONNECT_REQUIRED',
          error: 'Google Drive authorization expired or was revoked. Please reconnect Google Drive.',
        });
        return;
      }
      if (/BYOS_DISCONNECTED/i.test(msg)) {
        res.status(409).json({
          ok: false,
          code: 'DRIVE_CONNECTION_NOT_READY',
          error: 'Google Drive is not connected for this workspace.',
        });
        return;
      }
      handleSyncRouteError(res, err, 'Failed to pull CRM records from Google Drive.');
    }
  });

  return router;
}
