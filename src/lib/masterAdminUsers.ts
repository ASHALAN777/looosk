import { getAuth } from 'firebase-admin/auth';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getFirebaseAdminApp } from './firebaseAdmin.ts';
import {
  BillingTierId,
  PASS_GRACE_PERIOD_MS,
  WorkspaceLicenseStatus,
  WorkspacePlanId,
  coerceDateOrNull,
  computeWorkspaceBillingSummary,
  getPlanDisplayName,
  getServerPlanConfig,
  normalizeLegacyOrTierPlan,
  recalculateEntitlementsPure,
  resolveEntitlementBillingCategory,
} from './billingPlans.ts';
import {
  BillingHttpError,
  getAdminFirestore,
  loadEntitlementInputsFromSnap,
  syncEntitlementsInTransaction,
} from './dodoBilling.ts';
import { sanitizeAuditMetadata } from './sanitization.ts';
import type { StorageProviderId } from '../types/crm.ts';
import {
  MasterRevenueAnalytics,
  RawMasterPaymentRecord,
  computeMasterRevenueAnalytics,
} from './masterRevenue.ts';

export type MasterPlanActionType =
  | 'add_days'
  | 'grant_plan'
  | 'revoke_plan'
  | 'reactivate_plan'
  | 'suspend_auth'
  | 'reactivate_auth';

export interface MasterUserDirectoryRow {
  uid: string;
  email: string;
  displayName: string;
  authDisabled: boolean;
  emailVerified: boolean;
  createdAt: string | null;
  lastSignInAt: string | null;
  lastActiveAt: string | null;
  hasWorkspace: boolean;
  workspaceId: string | null;
  workspaceName: string | null;
  membershipRole: 'company_admin' | 'company_staff' | 'none';
  planId: WorkspacePlanId;
  planName: string;
  effectiveStatus: WorkspaceLicenseStatus;
  rawStatus: WorkspaceLicenseStatus;
  suspended: boolean;
  isPlanActive: boolean;
  licenseExpiresAt: string | null;
  daysRemaining: number | null;
  activatedAt: string | null;
  baseSeats: number;
  extraSeats: number;
  totalAllowedStaff: number;
  activeStaffCount: number;
  pendingInvitesCount: number;
  remainingInviteSlots: number;
  storageProvider: StorageProviderId;
  storageConnected: boolean;
}

export interface MasterDirectorySummary {
  totalUsers: number;
  activePaidWorkspaces: number;
  expiringSoonWorkspaces: number;
  totalSeatsAllocated: number;
  verifiedTotal: number;
  verified7d: number;
  storageBreakdown: {
    notConnected: number;
    googleDrive: number;
    oneDrive: number;
    dropbox: number;
    localFolder: number;
  };
}

export interface MasterPlanActionPayload {
  action: MasterPlanActionType;
  tier?: BillingTierId;
  baseSeats?: number;
  extraSeats?: number;
  durationDays?: number;
  reason?: string;
}

export interface MasterPlanActionResult {
  workspaceId: string;
  ownerUid: string;
  action: MasterPlanActionType;
  planId: WorkspacePlanId;
  licenseStatus: WorkspaceLicenseStatus;
  suspended: boolean;
  authDisabled: boolean;
  baseSeats: number;
  extraSeats: number;
  licenseExpiresAt: string | null;
}

export interface MasterAdminDirectoryService {
  listUsers: () => Promise<{
    users: MasterUserDirectoryRow[];
    summary: MasterDirectorySummary;
    revenue?: MasterRevenueAnalytics;
  }>;
  executePlanAction: (params: {
    workspaceId: string;
    actorUid: string;
    actorEmail: string;
    actorName: string;
    payload: MasterPlanActionPayload;
    now?: Date;
  }) => Promise<MasterPlanActionResult>;
}

function toIsoOrNull(val: unknown): string | null {
  const d = coerceDateOrNull(val);
  return d ? d.toISOString() : null;
}

function normalizeLicenseStatus(raw: unknown): WorkspaceLicenseStatus {
  if (
    raw === 'unactivated' ||
    raw === 'active' ||
    raw === 'expired' ||
    raw === 'suspended' ||
    raw === 'refunded'
  ) {
    return raw;
  }
  return 'unactivated';
}

function getAdminApp() {
  return getFirebaseAdminApp();
}

function mapMasterDirectoryError(err: unknown): never {
  if (err instanceof BillingHttpError) {
    throw err;
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  if (
    /Could not load the default credentials|Permission denied|PERMISSION_DENIED|insufficient authentication/i.test(
      msg
    )
  ) {
    throw new BillingHttpError(
      503,
      'Firebase Admin SDK credentials are not configured in this environment. Set a service account or IAM role.'
    );
  }
  throw err;
}

export function computeMasterDirectorySummary(
  rows: MasterUserDirectoryRow[],
  nowMs = Date.now()
): MasterDirectorySummary {
  const seenWorkspaces = new Set<string>();
  let activePaidWorkspaces = 0;
  let expiringSoonWorkspaces = 0;
  let totalSeatsAllocated = 0;
  let verifiedTotal = 0;
  let verified7d = 0;
  const sevenDaysMs = 7 * 86_400_000;
  const storageBreakdown = {
    notConnected: 0,
    googleDrive: 0,
    oneDrive: 0,
    dropbox: 0,
    localFolder: 0,
  };

  for (const row of rows) {
    if (row.emailVerified) {
      verifiedTotal += 1;
      if (row.createdAt) {
        const createdMs = new Date(row.createdAt).getTime();
        if (Number.isFinite(createdMs) && nowMs - createdMs <= sevenDaysMs) {
          verified7d += 1;
        }
      }
    }
    if (!row.hasWorkspace || !row.workspaceId || row.membershipRole === 'company_staff') {
      continue;
    }
    if (seenWorkspaces.has(row.workspaceId)) continue;
    seenWorkspaces.add(row.workspaceId);

    if (!row.storageConnected || row.storageProvider === 'none') {
      storageBreakdown.notConnected += 1;
    } else if (row.storageProvider === 'google-drive') {
      storageBreakdown.googleDrive += 1;
    } else if (row.storageProvider === 'onedrive') {
      storageBreakdown.oneDrive += 1;
    } else if (row.storageProvider === 'dropbox') {
      storageBreakdown.dropbox += 1;
    } else if (row.storageProvider === 'local-folder') {
      storageBreakdown.localFolder += 1;
    } else {
      storageBreakdown.notConnected += 1;
    }

    if (row.isPlanActive) {
      activePaidWorkspaces += 1;
      totalSeatsAllocated += Math.max(0, row.totalAllowedStaff);
      if (row.daysRemaining !== null && row.daysRemaining <= 7) {
        expiringSoonWorkspaces += 1;
      }
    }
  }

  return {
    totalUsers: rows.length,
    activePaidWorkspaces,
    expiringSoonWorkspaces,
    totalSeatsAllocated,
    verifiedTotal,
    verified7d,
    storageBreakdown,
  };
}

export function createFirebaseMasterDirectoryService(): MasterAdminDirectoryService {
  return {
    async listUsers() {
      try {
        const app = getAdminApp();
        const adminAuth = getAuth(app);
        const db = getAdminFirestore();

        const allAuthUsers = [];
        let pageToken: string | undefined;
        do {
          const page = await adminAuth.listUsers(1000, pageToken);
          allAuthUsers.push(...page.users);
          pageToken = page.pageToken;
        } while (pageToken && allAuthUsers.length < 10_000);

        const [workspacesSnap, membershipsSnap, membersGroupSnap, invitesGroupSnap, paymentsGroupSnap] =
          await Promise.all([
            db.collection('workspaces').get(),
            db.collection('user_memberships').get(),
            db.collectionGroup('members').get(),
            db.collectionGroup('inviteCodes').get(),
            db.collectionGroup('payments').get().catch(() => null),
          ]);

        const workspacesById = new Map<string, FirebaseFirestore.DocumentData>();
        const workspaceIdByOwnerUid = new Map<string, string>();
        for (const wsDoc of workspacesSnap.docs) {
          const data = wsDoc.data() || {};
          workspacesById.set(wsDoc.id, data);
          const ownerId = typeof data.ownerId === 'string' && data.ownerId ? data.ownerId : wsDoc.id;
          const ownerUid = typeof data.ownerUid === 'string' && data.ownerUid ? data.ownerUid : ownerId;
          workspaceIdByOwnerUid.set(ownerId, wsDoc.id);
          workspaceIdByOwnerUid.set(ownerUid, wsDoc.id);
        }

        const membershipByUid = new Map<
          string,
          { companyId: string; systemRole: 'company_admin' | 'company_staff'; status: string }
        >();
        for (const memDoc of membershipsSnap.docs) {
          const m = memDoc.data() || {};
          const companyId = typeof m.companyId === 'string' ? m.companyId : '';
          if (!companyId) continue;
          membershipByUid.set(memDoc.id, {
            companyId,
            systemRole: m.systemRole === 'company_staff' ? 'company_staff' : 'company_admin',
            status: typeof m.status === 'string' ? m.status : 'active',
          });
        }

        const activeStaffCountByWs = new Map<string, number>();
        for (const memberDoc of membersGroupSnap.docs) {
          const wsId = memberDoc.ref.parent.parent?.id;
          if (!wsId) continue;
          const wsData = workspacesById.get(wsId);
          const ownerId =
            typeof wsData?.ownerId === 'string' && wsData.ownerId ? wsData.ownerId : wsId;
          const m = memberDoc.data() || {};
          if (
            m.role === 'company_staff' &&
            m.status === 'active' &&
            memberDoc.id !== ownerId &&
            m.uid !== ownerId
          ) {
            activeStaffCountByWs.set(wsId, (activeStaffCountByWs.get(wsId) || 0) + 1);
          }
        }

        const nowMs = Date.now();
        const pendingInvitesByWs = new Map<string, number>();
        for (const invDoc of invitesGroupSnap.docs) {
          const wsId = invDoc.ref.parent.parent?.id;
          if (!wsId) continue;
          const inv = invDoc.data() || {};
          const exp = coerceDateOrNull(inv.expiresAt);
          if (inv.status === 'pending' && exp && exp.getTime() > nowMs) {
            pendingInvitesByWs.set(wsId, (pendingInvitesByWs.get(wsId) || 0) + 1);
          }
        }

        const authUserByUid = new Map(allAuthUsers.map((u) => [u.uid, u]));
        const seenUids = new Set<string>();
        const rows: MasterUserDirectoryRow[] = [];

        const buildRow = (params: {
          uid: string;
          email: string;
          displayName: string;
          authDisabled: boolean;
          emailVerified: boolean;
          createdAt: string | null;
          lastSignInAt: string | null;
        }) => {
          const membership = membershipByUid.get(params.uid);
          const ownedWsId = workspaceIdByOwnerUid.get(params.uid) || (workspacesById.has(params.uid) ? params.uid : null);
          const targetWsId =
            ownedWsId || (membership && membership.status === 'active' ? membership.companyId : null);
          const wsData = targetWsId ? workspacesById.get(targetWsId) || null : null;

          const activeStaffCount = targetWsId ? activeStaffCountByWs.get(targetWsId) || 0 : 0;
          const pendingInvitesCount = targetWsId ? pendingInvitesByWs.get(targetWsId) || 0 : 0;

          const membershipRole: MasterUserDirectoryRow['membershipRole'] = !wsData
            ? 'none'
            : ownedWsId
              ? 'company_admin'
              : membership?.systemRole === 'company_staff'
                ? 'company_staff'
                : String(wsData.ownerId || '') === params.uid
                  ? 'company_admin'
                  : 'company_staff';

          const normalizedPlan = wsData ? normalizeLegacyOrTierPlan(wsData.plan) : 'unactivated';
          const rawStatus = wsData ? normalizeLicenseStatus(wsData.licenseStatus) : 'unactivated';
          const suspended = Boolean(wsData?.suspended);
          const summary = computeWorkspaceBillingSummary(
            wsData
              ? {
                  plan: normalizedPlan,
                  licenseStatus: rawStatus,
                  baseSeats: Number(wsData.baseSeats) || 0,
                  extraSeats: Number(wsData.extraSeats) || 0,
                  licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt),
                  activatedAt: coerceDateOrNull(wsData.activatedAt),
                  lastPaymentId: typeof wsData.lastPaymentId === 'string' ? wsData.lastPaymentId : undefined,
                  suspended,
                }
              : null,
            activeStaffCount,
            pendingInvitesCount
          );

          const wsUpdatedAt = wsData ? toIsoOrNull(wsData.updatedAt) : null;
          const lastActiveAt =
            wsUpdatedAt && params.lastSignInAt
              ? new Date(wsUpdatedAt).getTime() >= new Date(params.lastSignInAt).getTime()
                ? wsUpdatedAt
                : params.lastSignInAt
              : wsUpdatedAt || params.lastSignInAt || params.createdAt;

          const rawProvider = wsData?.storageProvider;
          const validConnectedProvider: StorageProviderId | null =
            rawProvider === 'google-drive' ||
            rawProvider === 'onedrive' ||
            rawProvider === 'dropbox' ||
            rawProvider === 'local-folder'
              ? rawProvider
              : null;
          const wsStorageConnected = Boolean(wsData?.storageConnected && validConnectedProvider);
          const wsStorageProvider: StorageProviderId =
            wsStorageConnected && validConnectedProvider ? validConnectedProvider : 'none';

          rows.push({
            uid: params.uid,
            email: params.email,
            displayName: params.displayName,
            authDisabled: params.authDisabled,
            emailVerified: params.emailVerified,
            createdAt: params.createdAt,
            lastSignInAt: params.lastSignInAt,
            lastActiveAt,
            hasWorkspace: Boolean(wsData && targetWsId),
            workspaceId: targetWsId,
            workspaceName: wsData ? String(wsData.name || 'Unnamed Workspace') : null,
            membershipRole,
            planId: summary.planId,
            planName: wsData ? summary.planName : 'Unactivated',
            effectiveStatus: summary.effectiveStatus,
            rawStatus: summary.rawStatus,
            suspended,
            isPlanActive: summary.isPlanActive,
            licenseExpiresAt: summary.expiresAt ? summary.expiresAt.toISOString() : null,
            daysRemaining: summary.daysRemaining,
            activatedAt: summary.activatedAt ? summary.activatedAt.toISOString() : null,
            baseSeats: summary.baseSeats,
            extraSeats: summary.extraSeats,
            totalAllowedStaff: summary.totalAllowedStaff,
            activeStaffCount: summary.activeStaffCount,
            pendingInvitesCount: summary.pendingInvitesCount,
            remainingInviteSlots: summary.remainingInviteSlots,
            storageProvider: wsStorageProvider,
            storageConnected: wsStorageConnected,
          });
        };

        for (const u of allAuthUsers) {
          seenUids.add(u.uid);
          const created = u.metadata.creationTime ? new Date(u.metadata.creationTime).toISOString() : null;
          const lastSign = u.metadata.lastSignInTime
            ? new Date(u.metadata.lastSignInTime).toISOString()
            : null;
          buildRow({
            uid: u.uid,
            email: u.email || '',
            displayName: u.displayName || (u.email ? u.email.split('@')[0] : 'User'),
            authDisabled: Boolean(u.disabled),
            emailVerified: Boolean(u.emailVerified),
            createdAt: created,
            lastSignInAt: lastSign,
          });
        }

        // Also include any workspace owners missing from Auth pagination edge cases
        for (const [wsId, wsData] of workspacesById.entries()) {
          const ownerUid =
            typeof wsData.ownerUid === 'string' && wsData.ownerUid
              ? wsData.ownerUid
              : typeof wsData.ownerId === 'string' && wsData.ownerId
                ? wsData.ownerId
                : wsId;
          if (seenUids.has(ownerUid) || authUserByUid.has(ownerUid)) continue;
          seenUids.add(ownerUid);
          buildRow({
            uid: ownerUid,
            email: String(wsData.ownerEmail || ''),
            displayName: String(wsData.ownerName || 'Workspace Owner'),
            authDisabled: false,
            emailVerified: true,
            createdAt: toIsoOrNull(wsData.createdAt),
            lastSignInAt: toIsoOrNull(wsData.updatedAt),
          });
        }

        rows.sort((a, b) => {
          const aTime = a.lastActiveAt ? new Date(a.lastActiveAt).getTime() : 0;
          const bTime = b.lastActiveAt ? new Date(b.lastActiveAt).getTime() : 0;
          return bTime - aTime;
        });

        const rawPayments: RawMasterPaymentRecord[] = paymentsGroupSnap
          ? paymentsGroupSnap.docs.map((pDoc) => {
              const pd = pDoc.data() || {};
              return {
                id: pDoc.id,
                amountCents: pd.amountCents,
                status: pd.status,
                kind: pd.kind,
                currency: pd.currency,
                createdAt: pd.createdAt,
                refundedAt: pd.refundedAt,
              };
            })
          : [];

        const signupDates: Array<string | Date | null> = [];
        for (const wsData of workspacesById.values()) {
          if (wsData.createdAt) {
            signupDates.push(toIsoOrNull(wsData.createdAt));
          }
        }
        if (signupDates.length === 0) {
          for (const row of rows) {
            if (row.createdAt) signupDates.push(row.createdAt);
          }
        }

        const revenue = computeMasterRevenueAnalytics({
          payments: rawPayments,
          signupDates,
        });

        return {
          users: rows,
          summary: computeMasterDirectorySummary(rows),
          revenue,
        };
      } catch (err) {
        mapMasterDirectoryError(err);
      }
    },

    async executePlanAction({
      workspaceId,
      actorUid,
      actorEmail,
      actorName,
      payload,
      now = new Date(),
    }) {
      try {
        const app = getAdminApp();
        const adminAuth = getAuth(app);
        const db = getAdminFirestore();
        const wsRef = db.collection('workspaces').doc(workspaceId);

        const initialWsSnap = await wsRef.get();
        let resolvedOwnerUid = workspaceId;
        let authUserRecord = null;
        if (initialWsSnap.exists) {
          const d = initialWsSnap.data() || {};
          resolvedOwnerUid = String(d.ownerUid || d.ownerId || workspaceId);
          authUserRecord = await adminAuth.getUser(resolvedOwnerUid).catch(() => null);
        } else {
          authUserRecord = await adminAuth.getUser(workspaceId).catch(() => null);
          if (!authUserRecord) {
            throw new BillingHttpError(404, 'Workspace or Firebase user not found.');
          }
          resolvedOwnerUid = authUserRecord.uid;
        }

        if (
          (payload.action === 'suspend_auth' || payload.action === 'reactivate_auth') &&
          resolvedOwnerUid === actorUid
        ) {
          throw new BillingHttpError(400, 'Cannot suspend or modify your own Master Admin Auth status.');
        }

        let updatedAuthDisabled = Boolean(authUserRecord?.disabled);
        if (payload.action === 'suspend_auth') {
          await adminAuth.updateUser(resolvedOwnerUid, { disabled: true });
          await adminAuth.revokeRefreshTokens(resolvedOwnerUid).catch(() => undefined);
          updatedAuthDisabled = true;
        } else if (payload.action === 'reactivate_auth') {
          await adminAuth.updateUser(resolvedOwnerUid, { disabled: false });
          updatedAuthDisabled = false;
        }

        if (
          !initialWsSnap.exists &&
          (payload.action === 'suspend_auth' || payload.action === 'reactivate_auth')
        ) {
          await db.collection('master_audit_logs').add({
            actorUid,
            actorEmail: actorEmail.slice(0, 200),
            actorName: actorName.slice(0, 120),
            targetUid: resolvedOwnerUid,
            targetWorkspaceId: null,
            action:
              payload.action === 'suspend_auth'
                ? 'MASTER_ACCOUNT_SUSPENDED'
                : 'MASTER_ACCOUNT_REACTIVATED',
            reason: (payload.reason || '').slice(0, 300),
            before: { authDisabled: Boolean(authUserRecord?.disabled) },
            after: { authDisabled: updatedAuthDisabled },
            createdAt: FieldValue.serverTimestamp(),
          });
          return {
            workspaceId,
            ownerUid: resolvedOwnerUid,
            action: payload.action,
            planId: 'unactivated',
            licenseStatus: 'unactivated',
            suspended: updatedAuthDisabled,
            authDisabled: updatedAuthDisabled,
            baseSeats: 0,
            extraSeats: 0,
            licenseExpiresAt: null,
          };
        }

        return await db.runTransaction(async (tx) => {
          const wsSnap = await tx.get(wsRef);
          let wsData = wsSnap.exists ? wsSnap.data() || {} : null;

          if (!wsData) {
            if (!authUserRecord) {
              throw new BillingHttpError(404, 'Workspace owner user not found.');
            }
            const cleanEmail = (authUserRecord.email || '').slice(0, 200);
            const cleanName = (
              authUserRecord.displayName ||
              (cleanEmail ? cleanEmail.split('@')[0] : 'Workspace Owner')
            ).slice(0, 120);
            wsData = {
              ownerId: authUserRecord.uid,
              ownerUid: authUserRecord.uid,
              ownerEmail: cleanEmail,
              ownerName: cleanName,
              name: `${cleanName}'s Workspace`.slice(0, 140),
              industry: 'B2B & Local Services',
              currency: 'USD',
              monthlyGoal: 35000,
              interfaceMode: 'complete',
              customStages: [],
              pipelines: [],
              customFields: [],
              serviceCatalog: [],
              savedViews: [],
              fileLinks: [],
              dashboardLayout: [],
              seeded: false,
              companyId: workspaceId,
              defaultCountryCode: '+1',
              onboardingCompleted: false,
              onboardingSetupCompleted: false,
              storageProvider: 'none',
              storageConnected: false,
              staffVisibilityMode: 'all',
              plan: 'unactivated',
              licenseStatus: 'unactivated',
              baseSeats: 0,
              extraSeats: 0,
              licenseExpiresAt: null,
              activatedAt: null,
              suspended: false,
            };
            tx.set(wsRef, {
              ...wsData,
              createdAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            });
          }

          const ownerId = String(wsData.ownerId || workspaceId);
          const prevPlan = normalizeLegacyOrTierPlan(wsData.plan);
          const prevStatus = normalizeLicenseStatus(wsData.licenseStatus);
          const prevBaseSeats = Math.max(0, Number(wsData.baseSeats) || 0);
          const prevExtraSeats = Math.max(0, Number(wsData.extraSeats) || 0);
          const prevExpiresAt = coerceDateOrNull(wsData.licenseExpiresAt);
          const prevSuspended = Boolean(wsData.suspended);

          const beforeSnapshot = {
            plan: prevPlan,
            licenseStatus: prevStatus,
            baseSeats: prevBaseSeats,
            extraSeats: prevExtraSeats,
            licenseExpiresAt: prevExpiresAt ? prevExpiresAt.toISOString() : null,
            suspended: prevSuspended,
          };

          const [membersSnap, entitlementsSnap] = await Promise.all([
            tx.get(wsRef.collection('members')),
            tx.get(wsRef.collection('entitlements')),
          ]);
          const rawEntitlements = loadEntitlementInputsFromSnap(entitlementsSnap, wsData, now);
          const existingSummary = computeWorkspaceBillingSummary(
            {
              plan: prevPlan,
              licenseStatus: prevStatus,
              baseSeats: prevBaseSeats,
              extraSeats: prevExtraSeats,
              licenseExpiresAt: prevExpiresAt,
              licenseGraceEndsAt: coerceDateOrNull(wsData.licenseGraceEndsAt),
              activatedAt: coerceDateOrNull(wsData.activatedAt),
              suspended: prevSuspended,
            },
            0,
            0,
            now,
            undefined,
            rawEntitlements.length > 0 ? rawEntitlements : undefined
          );

          let nextPlan: WorkspacePlanId = prevPlan;
          let nextStatus: WorkspaceLicenseStatus = prevStatus;
          let nextBaseSeats = prevBaseSeats;
          let nextExtraSeats = prevExtraSeats;
          let nextExpiresAt: Date | null = prevExpiresAt;
          let nextActivatedAt: Date | null = coerceDateOrNull(wsData.activatedAt);
          let nextSuspended = prevSuspended;
          let auditAction = 'MASTER_PLAN_GRANTED';
          let grantedDaysForLedger = 0;
          const reasonStr = (payload.reason || '').trim().slice(0, 300);
          const grantId = `admin_grant_${now.getTime()}`;

          if (payload.action === 'add_days') {
            const days = Math.max(1, Math.min(3650, Math.floor(payload.durationDays ?? 30)));
            grantedDaysForLedger = days;
            const tail =
              existingSummary.scheduledQueue[existingSummary.scheduledQueue.length - 1] ||
              existingSummary.activePass;
            const startsAt = tail
              ? new Date(
                  Math.max(
                    now.getTime(),
                    tail.expiresAt ? tail.expiresAt.getTime() : now.getTime()
                  )
                )
              : now;
            const grantExpiresAt = new Date(startsAt.getTime() + days * 86_400_000);
            const grantGraceEndsAt = new Date(grantExpiresAt.getTime() + PASS_GRACE_PERIOD_MS);
            const grantPlanKey: WorkspacePlanId =
              existingSummary.isPlanActive && existingSummary.planId !== 'unactivated'
                ? existingSummary.planId
                : prevPlan !== 'unactivated'
                  ? prevPlan
                  : 'custom';
            const grantSeats =
              existingSummary.baseSeats > 0
                ? existingSummary.baseSeats
                : prevBaseSeats > 0
                  ? prevBaseSeats
                  : 5;
            const grantCategory = resolveEntitlementBillingCategory({
              planKey: grantPlanKey,
              durationDays: days,
            });
            const entId = `ent_grant_${now.getTime()}_${Math.random().toString(36).slice(2, 6)}`;
            rawEntitlements.push({
              id: entId,
              entitlementId: entId,
              paymentId: grantId,
              kind: 'admin_grant',
              planKey: grantPlanKey,
              planName: `Admin Grant · ${getPlanDisplayName(grantPlanKey)} (+${days}d)`,
              billingCategory: grantCategory,
              seats: grantSeats,
              durationDays: days,
              startsAt,
              expiresAt: grantExpiresAt,
              graceEndsAt: grantGraceEndsAt,
              status: existingSummary.isPlanActive ? 'scheduled' : 'active',
              amountCents: 0,
              grantedByEmail: actorEmail.slice(0, 200),
              reason: reasonStr || null,
              createdAt: now,
            });

            const recalc = syncEntitlementsInTransaction({
              tx,
              db,
              wsRef,
              wsData: { ...wsData, suspended: false },
              rawEntitlements,
              membersSnap,
              now,
              explicitLicenseStatus: 'active',
            });
            nextPlan = recalc.planId;
            nextStatus = 'active';
            nextBaseSeats = recalc.baseSeats;
            nextExtraSeats = recalc.extraSeats;
            nextExpiresAt = recalc.expiresAt;
            nextActivatedAt = recalc.activatedAt || now;
            nextSuspended = false;
            auditAction = 'MASTER_PLAN_EXTENDED';
          } else if (payload.action === 'grant_plan') {
            const tier: BillingTierId = payload.tier || 'team';
            const tierCfg = getServerPlanConfig(tier);
            const defaultDaysByTier: Record<BillingTierId, number> = {
              custom: 30,
              starter: 365,
              team: 730,
              growth: 730,
              enterprise: 730,
            };
            const fallbackDays =
              tier === 'custom'
                ? Math.max(30, tierCfg?.durationDays ?? 30)
                : tierCfg?.durationDays ?? defaultDaysByTier[tier] ?? 365;
            const days =
              payload.durationDays !== undefined
                ? Math.max(0, Math.min(3650, Math.floor(payload.durationDays)))
                : fallbackDays;
            grantedDaysForLedger = days;
            const grantSeats = Math.max(
              1,
              Math.min(10000, Math.floor(payload.baseSeats ?? tierCfg?.seats ?? 5))
            );
            const grantCategory = resolveEntitlementBillingCategory({
              planKey: tier,
              durationDays: days,
            });
            const grantExpiresAt =
              days === 0 ? null : new Date(now.getTime() + days * 86_400_000);
            const grantGraceEndsAt = grantExpiresAt
              ? new Date(grantExpiresAt.getTime() + PASS_GRACE_PERIOD_MS)
              : null;
            const entId = `ent_grant_${now.getTime()}_${Math.random().toString(36).slice(2, 6)}`;

            // Supersede any existing active pass so the newly granted plan takes immediate effect
            const beforeState = recalculateEntitlementsPure(rawEntitlements, now);
            if (beforeState.activePass) {
              for (const item of rawEntitlements) {
                if ((item.entitlementId || item.id) === beforeState.activePass.entitlementId) {
                  item.status = 'overridden';
                  item.overriddenAt = now;
                  item.overriddenByEntitlementId = entId;
                }
              }
            }

            rawEntitlements.push({
              id: entId,
              entitlementId: entId,
              paymentId: grantId,
              kind: 'admin_grant',
              planKey: tier,
              planName: getPlanDisplayName(tier),
              billingCategory: grantCategory,
              seats: grantSeats,
              durationDays: days,
              startsAt: now,
              expiresAt: grantExpiresAt,
              graceEndsAt: grantGraceEndsAt,
              status: 'active',
              amountCents: 0,
              grantedByEmail: actorEmail.slice(0, 200),
              reason: reasonStr || null,
              createdAt: now,
            });

            if (payload.extraSeats !== undefined && payload.extraSeats > 0) {
              const seatEntId = `ent_grant_seats_${now.getTime()}_${Math.random().toString(36).slice(2, 6)}`;
              rawEntitlements.push({
                id: seatEntId,
                entitlementId: seatEntId,
                paymentId: grantId,
                kind: 'extra_seats',
                planKey: tier,
                billingCategory: grantCategory,
                seats: Math.min(10000, Math.floor(payload.extraSeats)),
                durationDays: days,
                startsAt: now,
                expiresAt: grantExpiresAt,
                graceEndsAt: grantGraceEndsAt,
                status: 'active',
                linkedPassEntitlementId: entId,
                amountCents: 0,
                grantedByEmail: actorEmail.slice(0, 200),
                reason: reasonStr || null,
                createdAt: now,
              });
            }

            const recalc = syncEntitlementsInTransaction({
              tx,
              db,
              wsRef,
              wsData: { ...wsData, suspended: false },
              rawEntitlements,
              membersSnap,
              now,
              explicitLicenseStatus: 'active',
            });
            nextPlan = recalc.planId;
            nextStatus = 'active';
            nextBaseSeats = recalc.baseSeats;
            nextExtraSeats = recalc.extraSeats;
            nextExpiresAt = recalc.expiresAt;
            nextActivatedAt = recalc.activatedAt || now;
            nextSuspended = false;
            auditAction = 'MASTER_PLAN_GRANTED';
          } else if (payload.action === 'revoke_plan') {
            nextStatus = 'suspended';
            auditAction = 'MASTER_PLAN_SUSPENDED';
            tx.update(wsRef, {
              licenseStatus: 'suspended',
              updatedAt: FieldValue.serverTimestamp(),
            });
          } else if (payload.action === 'reactivate_plan') {
            nextStatus = 'active';
            nextSuspended = false;
            if (nextPlan === 'unactivated') nextPlan = 'custom';
            if (nextBaseSeats <= 0) nextBaseSeats = 5;
            if (!nextActivatedAt) nextActivatedAt = now;
            auditAction = 'MASTER_PLAN_GRANTED';
            tx.update(wsRef, {
              plan: nextPlan,
              licenseStatus: 'active',
              baseSeats: nextBaseSeats,
              extraSeats: nextExtraSeats,
              activatedAt: Timestamp.fromDate(nextActivatedAt),
              suspended: false,
              updatedAt: FieldValue.serverTimestamp(),
            });
          } else if (payload.action === 'suspend_auth') {
            nextSuspended = true;
            auditAction = 'MASTER_ACCOUNT_SUSPENDED';
            tx.update(wsRef, {
              suspended: true,
              updatedAt: FieldValue.serverTimestamp(),
            });
          } else if (payload.action === 'reactivate_auth') {
            nextSuspended = false;
            auditAction = 'MASTER_ACCOUNT_REACTIVATED';
            tx.update(wsRef, {
              suspended: false,
              updatedAt: FieldValue.serverTimestamp(),
            });
          }

          if (payload.action === 'reactivate_plan') {
            for (const mDoc of membersSnap.docs) {
              const m = mDoc.data() || {};
              if (
                m.role === 'company_staff' &&
                mDoc.id !== ownerId &&
                m.uid !== ownerId &&
                m.status !== 'revoked'
              ) {
                tx.update(mDoc.ref, {
                  status: 'active',
                  seatAccessState: 'active',
                  updatedAt: FieldValue.serverTimestamp(),
                });
                tx.set(
                  db.collection('user_memberships').doc(mDoc.id),
                  { status: 'active', updatedAt: FieldValue.serverTimestamp() },
                  { merge: true }
                );
              }
            }
          }

          const afterSnapshot = {
            plan: nextPlan,
            licenseStatus: nextStatus,
            baseSeats: nextBaseSeats,
            extraSeats: nextExtraSeats,
            licenseExpiresAt: nextExpiresAt ? nextExpiresAt.toISOString() : null,
            suspended: nextSuspended,
            authDisabled: updatedAuthDisabled,
          };

          if (
            payload.action === 'add_days' ||
            payload.action === 'grant_plan' ||
            payload.action === 'reactivate_plan'
          ) {
            const isBugBountyGrant = /^Bug Bounty/i.test(reasonStr);
            const passLabel =
              payload.action === 'add_days'
                ? grantedDaysForLedger === 30
                  ? isBugBountyGrant
                    ? 'Bug Bounty 30-Day Pass (+30 Days)'
                    : '30-Day Pass (+30 Days)'
                  : grantedDaysForLedger === 365
                    ? '1-Year Pass (+365 Days)'
                    : grantedDaysForLedger === 730
                      ? '2-Year Pass (+730 Days)'
                      : `${grantedDaysForLedger}-Day Pass (+${grantedDaysForLedger} Days)`
                : payload.action === 'grant_plan'
                  ? grantedDaysForLedger === 0
                    ? `${getPlanDisplayName(nextPlan)} (Lifetime)`
                    : `${getPlanDisplayName(nextPlan)} (+${grantedDaysForLedger} Days)`
                  : `${getPlanDisplayName(nextPlan)} (Reactivated)`;
            tx.set(wsRef.collection('payments').doc(), {
              companyId: workspaceId,
              workspaceId,
              paymentId: `admin_grant_${now.getTime()}`,
              kind: 'admin_grant',
              tier: nextPlan,
              planName: `Gifted by Veylo Admin · ${passLabel}`,
              amountCents: 0,
              currency:
                typeof wsData.currency === 'string' && wsData.currency
                  ? wsData.currency
                  : 'USD',
              extraSeatsGranted: 0,
              daysGranted: grantedDaysForLedger,
              grantedByEmail: actorEmail.slice(0, 200),
              ...(reasonStr ? { reason: reasonStr } : {}),
              status: 'granted',
              createdAt: FieldValue.serverTimestamp(),
            });
          }

          tx.set(wsRef.collection('auditLogs').doc(), {
            ownerId: actorUid,
            actorEmail: actorEmail.slice(0, 200),
            actorName: actorName.slice(0, 120),
            action: auditAction,
            entityType: 'billing',
            entityId: workspaceId,
            entityName: `Master Admin: ${payload.action} (${nextPlan})`,
            metadata: sanitizeAuditMetadata({
              action: payload.action,
              plan: nextPlan,
              licenseStatus: nextStatus,
              baseSeats: nextBaseSeats,
              extraSeats: nextExtraSeats,
              daysGranted: grantedDaysForLedger,
              licenseExpiresAt: nextExpiresAt ? nextExpiresAt.toISOString() : 'none',
              reason: reasonStr || 'master_admin_action',
            }),
            createdAt: FieldValue.serverTimestamp(),
          });

          tx.set(db.collection('master_audit_logs').doc(), {
            actorUid,
            actorEmail: actorEmail.slice(0, 200),
            actorName: actorName.slice(0, 120),
            targetUid: resolvedOwnerUid,
            targetWorkspaceId: workspaceId,
            action: auditAction,
            reason: reasonStr,
            before: beforeSnapshot,
            after: afterSnapshot,
            createdAt: FieldValue.serverTimestamp(),
          });

          return {
            workspaceId,
            ownerUid: resolvedOwnerUid,
            action: payload.action,
            planId: nextPlan,
            licenseStatus: nextStatus,
            suspended: nextSuspended,
            authDisabled: updatedAuthDisabled,
            baseSeats: nextBaseSeats,
            extraSeats: nextExtraSeats,
            licenseExpiresAt: nextExpiresAt ? nextExpiresAt.toISOString() : null,
          };
        });
      } catch (err) {
        mapMasterDirectoryError(err);
      }
    },
  };
}
