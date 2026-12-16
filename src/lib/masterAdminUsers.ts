import { getAuth } from 'firebase-admin/auth';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getFirebaseAdminApp } from './firebaseAdmin.ts';
import {
  BillingTierId,
  EntitlementBillingCategory,
  EntitlementStatus,
  PASS_GRACE_PERIOD_MS,
  RawEntitlementInput,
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
  bootstrapLegacyEntitlements,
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

export interface MasterWorkspaceCategoryFlags {
  hasMonthlyPass: boolean;
  hasMultiYearPass: boolean;
  hasExtraSeats: boolean;
  hasFreeGiveaway: boolean;
}

export interface MasterWorkspaceEntitlementLine {
  entitlementId: string;
  paymentId: string;
  kind: 'pass' | 'extra_seats' | 'admin_grant';
  origin: 'dodo' | 'giveaway' | 'bug_bounty' | 'legacy';
  planKey: WorkspacePlanId;
  planName: string;
  billingCategory: EntitlementBillingCategory;
  seats: number;
  durationDays: number;
  startsAt: string;
  expiresAt: string | null;
  status: EntitlementStatus;
  amountCents: number;
  reason: string | null;
  grantedByEmail: string | null;
  createdAt: string;
}

export type MasterLifecycleEventType =
  | 'pass_purchased'
  | 'extra_seats_purchased'
  | 'giveaway_granted'
  | 'plan_overridden'
  | 'pass_cancelled'
  | 'pass_expired'
  | 'pass_refunded';

export interface MasterWorkspaceLifecycleEvent {
  id: string;
  timestampIso: string;
  eventType: MasterLifecycleEventType;
  title: string;
  amountCents: number;
  status: string;
  referenceId: string;
  detail: string;
}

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
  workspaceCategoryFlags?: MasterWorkspaceCategoryFlags;
  entitlementLines?: MasterWorkspaceEntitlementLine[];
  subscriptionPasses?: MasterWorkspaceEntitlementLine[];
  extraSeatAddons?: MasterWorkspaceEntitlementLine[];
  activePassesCount?: number;
  queuedPassesCount?: number;
  activeExtraSeatsCount?: number;
  lifecycleTimeline?: MasterWorkspaceLifecycleEvent[];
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
  subscriberPackCounts?: {
    monthly30d: number;
    starter: number;
    team: number;
    growth: number;
    enterprise: number;
    freeGiveaways: number;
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

  const subscriberPackCounts = {
    monthly30d: 0,
    starter: 0,
    team: 0,
    growth: 0,
    enterprise: 0,
    freeGiveaways: 0,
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
      const passList =
        row.subscriptionPasses ??
        row.entitlementLines?.filter((l) => l.kind === 'pass' || l.kind === 'admin_grant') ??
        [];
      const activePassLine = passList.find((l) => l.status === 'active');
      if (activePassLine?.kind === 'admin_grant' && activePassLine.billingCategory === 'monthly') {
        subscriberPackCounts.monthly30d += 1;
      } else if (row.planId === 'custom') subscriberPackCounts.monthly30d += 1;
      else if (row.planId === 'starter') subscriberPackCounts.starter += 1;
      else if (row.planId === 'team') subscriberPackCounts.team += 1;
      else if (row.planId === 'growth') subscriberPackCounts.growth += 1;
      else if (row.planId === 'enterprise') subscriberPackCounts.enterprise += 1;

      const isActiveGiveaway = activePassLine
        ? activePassLine.kind === 'admin_grant' ||
          activePassLine.origin === 'giveaway' ||
          activePassLine.origin === 'bug_bounty'
        : Boolean(row.workspaceCategoryFlags?.hasFreeGiveaway);
      if (isActiveGiveaway) {
        subscriberPackCounts.freeGiveaways += 1;
      }
    } else if (row.workspaceCategoryFlags?.hasFreeGiveaway) {
      subscriberPackCounts.freeGiveaways += 1;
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
    subscriberPackCounts,
  };
}

function classifyEntitlementOrigin(params: {
  kind: 'pass' | 'extra_seats' | 'admin_grant';
  paymentId: string;
  reason?: string | null;
  planName?: string | null;
  paymentKind?: string | null;
  paymentStatus?: string | null;
}): MasterWorkspaceEntitlementLine['origin'] {
  const combinedLabel = `${params.reason || ''} ${params.planName || ''}`;
  if (
    params.kind === 'admin_grant' ||
    params.paymentKind === 'admin_grant' ||
    params.paymentStatus === 'granted' ||
    params.paymentId.startsWith('admin_grant_')
  ) {
    return /bug\s*bounty/i.test(combinedLabel) ? 'bug_bounty' : 'giveaway';
  }
  if (params.paymentId.startsWith('legacy_')) {
    return 'legacy';
  }
  return 'dodo';
}

export function buildMasterWorkspaceCategoryAndLines(params: {
  rawEntitlements: RawEntitlementInput[];
  payments?: Array<{ id: string; data: Record<string, unknown> }>;
  wsData?: Record<string, unknown> | null;
  now?: Date;
}): {
  categoryFlags: MasterWorkspaceCategoryFlags;
  entitlementLines: MasterWorkspaceEntitlementLine[];
  subscriptionPasses: MasterWorkspaceEntitlementLine[];
  extraSeatAddons: MasterWorkspaceEntitlementLine[];
  activePassesCount: number;
  queuedPassesCount: number;
  activeExtraSeatsCount: number;
  lifecycleTimeline: MasterWorkspaceLifecycleEvent[];
} {
  const now = params.now ?? new Date();
  const payments = params.payments ?? [];
  const wsData = params.wsData ?? null;

  const paymentByPayId = new Map<string, { id: string; data: Record<string, unknown> }>();
  const paymentByEntId = new Map<string, { id: string; data: Record<string, unknown> }>();
  for (const p of payments) {
    const payId = typeof p.data.paymentId === 'string' && p.data.paymentId.trim() ? p.data.paymentId.trim() : p.id;
    paymentByPayId.set(payId, p);
    if (typeof p.data.entitlementId === 'string' && p.data.entitlementId.trim()) {
      paymentByEntId.set(p.data.entitlementId.trim(), p);
    }
  }

  const effectiveRaw: RawEntitlementInput[] =
    params.rawEntitlements.length > 0
      ? params.rawEntitlements
      : wsData
        ? bootstrapLegacyEntitlements(wsData, now)
        : [];

  const recalc = effectiveRaw.length > 0 ? recalculateEntitlementsPure(effectiveRaw, now) : null;
  const lines: MasterWorkspaceEntitlementLine[] = [];
  const rawEntById = new Map<string, RawEntitlementInput>();
  for (const raw of effectiveRaw) {
    const id = typeof raw.entitlementId === 'string' && raw.entitlementId ? raw.entitlementId : raw.id;
    if (id) rawEntById.set(id, raw);
  }

  if (recalc) {
    for (const ent of recalc.entitlements) {
      const matchedPay =
        paymentByEntId.get(ent.entitlementId) || paymentByPayId.get(ent.paymentId);
      const pd = matchedPay?.data || null;
      const reason =
        ent.reason ||
        (typeof pd?.reason === 'string' && pd.reason.trim() ? pd.reason.trim() : null);
      const grantedByEmail =
        ent.grantedByEmail ||
        (typeof pd?.grantedByEmail === 'string' && pd.grantedByEmail.trim()
          ? pd.grantedByEmail.trim()
          : null);
      const amountCents =
        ent.amountCents > 0
          ? ent.amountCents
          : typeof pd?.amountCents === 'number'
            ? Math.max(0, Math.round(pd.amountCents))
            : 0;
      const origin = classifyEntitlementOrigin({
        kind: ent.kind,
        paymentId: ent.paymentId,
        reason,
        planName: ent.planName,
        paymentKind: typeof pd?.kind === 'string' ? pd.kind : null,
        paymentStatus: typeof pd?.status === 'string' ? pd.status : null,
      });

      lines.push({
        entitlementId: ent.entitlementId,
        paymentId: ent.paymentId,
        kind: ent.kind,
        origin,
        planKey: ent.planKey,
        planName:
          ent.kind === 'extra_seats'
            ? `Extra Seats (${ent.billingCategory === 'monthly' ? '30-Day' : 'Multi-Year'})`
            : ent.planName,
        billingCategory: ent.billingCategory,
        seats: ent.seats,
        durationDays: ent.durationDays,
        startsAt: ent.startsAt.toISOString(),
        expiresAt: ent.expiresAt ? ent.expiresAt.toISOString() : null,
        status: ent.status,
        amountCents,
        reason,
        grantedByEmail,
        createdAt: ent.createdAt.toISOString(),
      });
    }
  }

  const orderRank: Record<EntitlementStatus, number> = {
    active: 0,
    scheduled: 1,
    expired: 2,
    overridden: 3,
    cancelled: 4,
    refunded: 5,
  };
  lines.sort((a, b) => {
    const rankDiff = orderRank[a.status] - orderRank[b.status];
    if (rankDiff !== 0) return rankDiff;
    if (a.status === 'scheduled' && b.status === 'scheduled') {
      return new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime();
    }
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  const subscriptionPasses = lines.filter(
    (line) => line.kind === 'pass' || line.kind === 'admin_grant'
  );
  const extraSeatAddons = lines.filter((line) => line.kind === 'extra_seats');
  const activePassesCount = subscriptionPasses.filter((line) => line.status === 'active').length;
  const queuedPassesCount = subscriptionPasses.filter((line) => line.status === 'scheduled').length;
  const activeExtraSeatsCount = extraSeatAddons
    .filter((line) => line.status === 'active' || line.status === 'scheduled')
    .reduce((sum, line) => sum + Math.max(0, Number(line.seats) || 0), 0);

  let hasMonthlyPass = false;
  let hasMultiYearPass = false;
  let hasExtraSeats = false;
  let hasFreeGiveaway = false;

  for (const line of lines) {
    if (line.status === 'refunded') continue;
    if (line.kind === 'extra_seats') {
      hasExtraSeats = true;
    } else {
      if (line.billingCategory === 'monthly') hasMonthlyPass = true;
      if (line.billingCategory === 'multi_year') hasMultiYearPass = true;
    }
    if (
      line.kind === 'admin_grant' ||
      line.origin === 'giveaway' ||
      line.origin === 'bug_bounty'
    ) {
      hasFreeGiveaway = true;
    }
  }

  for (const p of payments) {
    const pd = p.data;
    if (pd.status === 'refunded' || pd.status === 'failed' || pd.status === 'cancelled') continue;
    if (pd.kind === 'admin_grant' || pd.status === 'granted') {
      hasFreeGiveaway = true;
      const tier = normalizeLegacyOrTierPlan(pd.tier);
      const days = Number(pd.daysGranted) || 0;
      const cat = resolveEntitlementBillingCategory({
        billingCategory: pd.billingCategory,
        kind: 'admin_grant',
        planKey: tier,
        durationDays: days,
      });
      if (cat === 'monthly') hasMonthlyPass = true;
      else hasMultiYearPass = true;
    } else if (pd.kind === 'extra_seats' || pd.addonType === 'extra_seats') {
      hasExtraSeats = true;
    }
  }

  // Build unified chronological Activity & Billing Timeline across payments & entitlement transitions
  const lifecycleTimeline: MasterWorkspaceLifecycleEvent[] = [];
  const coveredPurchaseRefIds = new Set<string>();
  const coveredOverrideEntIds = new Set<string>();
  const coveredRefundRefIds = new Set<string>();

  for (const p of payments) {
    const pd = p.data;
    const pStatus = typeof pd.status === 'string' ? pd.status.trim().toLowerCase() : '';
    const pKind = typeof pd.kind === 'string' ? pd.kind.trim().toLowerCase() : '';
    const refId =
      typeof pd.entitlementId === 'string' && pd.entitlementId.trim()
        ? pd.entitlementId.trim()
        : typeof pd.paymentId === 'string' && pd.paymentId.trim()
          ? pd.paymentId.trim()
          : p.id;
    const paymentRefId =
      typeof pd.paymentId === 'string' && pd.paymentId.trim() ? pd.paymentId.trim() : p.id;
    const createdDate = coerceDateOrNull(pd.createdAt) || coerceDateOrNull(pd.updatedAt) || now;
    const timestampIso = createdDate.toISOString();
    const rawAmount = typeof pd.amountCents === 'number' ? Math.round(pd.amountCents) : 0;
    const planName =
      typeof pd.planName === 'string' && pd.planName.trim()
        ? pd.planName.trim()
        : typeof pd.tier === 'string' && pd.tier.trim()
          ? getPlanDisplayName(normalizeLegacyOrTierPlan(pd.tier))
          : 'Subscription Pass';
    const reasonStr = typeof pd.reason === 'string' && pd.reason.trim() ? pd.reason.trim() : '';

    if (pKind === 'override' || pStatus === 'overridden') {
      if (typeof pd.entitlementId === 'string' && pd.entitlementId.trim()) {
        coveredOverrideEntIds.add(pd.entitlementId.trim());
      }
      lifecycleTimeline.push({
        id: `pay_${p.id}`,
        timestampIso,
        eventType: 'plan_overridden',
        title: `${planName.replace(/\s*—\s*Overridden$/i, '')} — Overridden`,
        amountCents: 0,
        status: 'Overridden',
        referenceId: refId,
        detail: reasonStr || 'Closed early when promoting a queued pass',
      });
      continue;
    }

    if (pKind === 'refund') {
      coveredRefundRefIds.add(paymentRefId);
      if (typeof pd.entitlementId === 'string' && pd.entitlementId.trim()) {
        coveredRefundRefIds.add(pd.entitlementId.trim());
      }
      lifecycleTimeline.push({
        id: `pay_${p.id}`,
        timestampIso,
        eventType: 'pass_refunded',
        title: `${planName} — Refunded`,
        amountCents: -Math.abs(rawAmount),
        status: 'Refunded',
        referenceId: paymentRefId,
        detail: reasonStr || '14-day self-serve refund processed',
      });
      continue;
    }

    if (pKind === 'admin_grant' || pStatus === 'granted') {
      coveredPurchaseRefIds.add(refId);
      coveredPurchaseRefIds.add(paymentRefId);
      const days = Number(pd.daysGranted) || 0;
      const seats = Number(pd.seatsGranted) || 0;
      const isBugBounty = /bug\s*bounty/i.test(`${reasonStr} ${planName}`);
      const detailParts = [
        isBugBounty ? 'Bug Bounty Reward' : 'Free Giveaway',
        days > 0 ? `+${days}d` : null,
        seats > 0 ? `${seats} seats` : null,
        typeof pd.grantedByEmail === 'string' && pd.grantedByEmail ? `by ${pd.grantedByEmail}` : null,
        reasonStr || null,
      ].filter(Boolean);
      lifecycleTimeline.push({
        id: `pay_${p.id}`,
        timestampIso,
        eventType: 'giveaway_granted',
        title: planName,
        amountCents: 0,
        status: 'Granted',
        referenceId: refId,
        detail: detailParts.join(' · '),
      });
      continue;
    }

    if (pKind === 'extra_seats' || pd.addonType === 'extra_seats') {
      coveredPurchaseRefIds.add(refId);
      coveredPurchaseRefIds.add(paymentRefId);
      const qty = Math.max(1, Number(pd.extraSeatsCount) || 1);
      lifecycleTimeline.push({
        id: `pay_${p.id}`,
        timestampIso,
        eventType: 'extra_seats_purchased',
        title: `Extra Seat Add-On (+${qty} ${qty === 1 ? 'seat' : 'seats'})`,
        amountCents: Math.max(0, rawAmount),
        status: pStatus === 'refunded' ? 'Refunded' : 'Paid',
        referenceId: paymentRefId,
        detail: `${pd.billingCategory === 'monthly' ? 'Monthly (30-Day)' : 'Multi-Year'} seat pool`,
      });
      continue;
    }

    if (pStatus === 'succeeded' || pStatus === 'refunded') {
      coveredPurchaseRefIds.add(refId);
      coveredPurchaseRefIds.add(paymentRefId);
      lifecycleTimeline.push({
        id: `pay_${p.id}`,
        timestampIso,
        eventType: 'pass_purchased',
        title: `${planName} Purchased`,
        amountCents: Math.max(0, rawAmount),
        status: 'Paid',
        referenceId: paymentRefId,
        detail:
          Number(pd.extraSeatsCount) > 0
            ? `Includes +${Number(pd.extraSeatsCount)} extra seats`
            : 'Dodo checkout settled',
      });
      if (pStatus === 'refunded') {
        const refundedAtDate =
          coerceDateOrNull(pd.refundedAt) || coerceDateOrNull(pd.updatedAt) || createdDate;
        coveredRefundRefIds.add(paymentRefId);
        lifecycleTimeline.push({
          id: `pay_refund_${p.id}`,
          timestampIso: refundedAtDate.toISOString(),
          eventType: 'pass_refunded',
          title: `${planName} Refunded`,
          amountCents: -Math.abs(rawAmount),
          status: 'Refunded',
          referenceId: paymentRefId,
          detail: reasonStr || 'Self-serve 14-day refund completed',
        });
      }
    }
  }

  for (const line of lines) {
    const raw = rawEntById.get(line.entitlementId) as Record<string, unknown> | undefined;
    const isCoveredPurchase =
      coveredPurchaseRefIds.has(line.entitlementId) || coveredPurchaseRefIds.has(line.paymentId);
    if (!isCoveredPurchase && !line.paymentId.startsWith('legacy_')) {
      if (line.kind === 'admin_grant') {
        lifecycleTimeline.push({
          id: `ent_grant_${line.entitlementId}`,
          timestampIso: line.createdAt,
          eventType: 'giveaway_granted',
          title: line.planName,
          amountCents: 0,
          status: 'Granted',
          referenceId: line.entitlementId,
          detail: [
            line.origin === 'bug_bounty' ? 'Bug Bounty' : 'Free Giveaway',
            `${line.seats} seats`,
            line.durationDays > 0 ? `+${line.durationDays}d` : null,
            line.grantedByEmail ? `by ${line.grantedByEmail}` : null,
            line.reason || null,
          ]
            .filter(Boolean)
            .join(' · '),
        });
      } else if (line.kind === 'extra_seats') {
        lifecycleTimeline.push({
          id: `ent_seat_${line.entitlementId}`,
          timestampIso: line.createdAt,
          eventType: 'extra_seats_purchased',
          title: `${line.planName} (+${line.seats} ${line.seats === 1 ? 'seat' : 'seats'})`,
          amountCents: line.amountCents,
          status: 'Paid',
          referenceId: line.paymentId || line.entitlementId,
          detail: `${line.billingCategory === 'monthly' ? 'Monthly (30-Day)' : 'Multi-Year'} extra seat add-on`,
        });
      } else {
        lifecycleTimeline.push({
          id: `ent_pass_${line.entitlementId}`,
          timestampIso: line.createdAt,
          eventType: 'pass_purchased',
          title: line.planName,
          amountCents: line.amountCents,
          status: line.amountCents > 0 ? 'Paid' : 'Activated',
          referenceId: line.paymentId || line.entitlementId,
          detail: `${line.seats} seats · ${line.durationDays}d`,
        });
      }
    }

    if (line.status === 'overridden' && !coveredOverrideEntIds.has(line.entitlementId)) {
      const overriddenAt =
        coerceDateOrNull(raw?.overriddenAt) ||
        coerceDateOrNull(raw?.updatedAt) ||
        new Date(line.createdAt);
      lifecycleTimeline.push({
        id: `ent_overridden_${line.entitlementId}`,
        timestampIso: overriddenAt.toISOString(),
        eventType: 'plan_overridden',
        title: `${line.planName} — Overridden`,
        amountCents: 0,
        status: 'Overridden',
        referenceId: line.entitlementId,
        detail: 'Replaced by an active override pass',
      });
    } else if (line.status === 'cancelled') {
      const cancelledAt =
        coerceDateOrNull(raw?.cancelledAt) ||
        coerceDateOrNull(raw?.updatedAt) ||
        new Date(line.createdAt);
      lifecycleTimeline.push({
        id: `ent_cancelled_${line.entitlementId}`,
        timestampIso: cancelledAt.toISOString(),
        eventType: 'pass_cancelled',
        title: `${line.planName} — Cancelled`,
        amountCents: 0,
        status: 'Cancelled',
        referenceId: line.entitlementId,
        detail:
          (typeof raw?.cancelReason === 'string' && raw.cancelReason) ||
          'Cancelled queued pack by Master Admin',
      });
    } else if (line.status === 'expired') {
      const expiredIso = line.expiresAt || line.createdAt;
      lifecycleTimeline.push({
        id: `ent_expired_${line.entitlementId}`,
        timestampIso: expiredIso,
        eventType: 'pass_expired',
        title: `${line.planName} — Expired`,
        amountCents: 0,
        status: 'Expired',
        referenceId: line.entitlementId,
        detail:
          line.kind === 'extra_seats'
            ? 'Expired after category passes ended'
            : `${line.durationDays}d validity window ended`,
      });
    } else if (
      line.status === 'refunded' &&
      !coveredRefundRefIds.has(line.entitlementId) &&
      !coveredRefundRefIds.has(line.paymentId)
    ) {
      const refundedAt =
        coerceDateOrNull(raw?.refundedAt) ||
        coerceDateOrNull(raw?.updatedAt) ||
        new Date(line.createdAt);
      lifecycleTimeline.push({
        id: `ent_refund_${line.entitlementId}`,
        timestampIso: refundedAt.toISOString(),
        eventType: 'pass_refunded',
        title: `${line.planName} — Refunded`,
        amountCents: -Math.abs(line.amountCents),
        status: 'Refunded',
        referenceId: line.paymentId || line.entitlementId,
        detail: 'Pass refunded',
      });
    }
  }

  lifecycleTimeline.sort((a, b) => {
    const diff = new Date(b.timestampIso).getTime() - new Date(a.timestampIso).getTime();
    if (diff !== 0) return diff;
    return b.id.localeCompare(a.id);
  });

  return {
    categoryFlags: {
      hasMonthlyPass,
      hasMultiYearPass,
      hasExtraSeats,
      hasFreeGiveaway,
    },
    entitlementLines: lines,
    subscriptionPasses,
    extraSeatAddons,
    activePassesCount,
    queuedPassesCount,
    activeExtraSeatsCount,
    lifecycleTimeline,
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

        const [
          workspacesSnap,
          membershipsSnap,
          membersGroupSnap,
          invitesGroupSnap,
          paymentsGroupSnap,
          entitlementsGroupSnap,
        ] = await Promise.all([
          db.collection('workspaces').limit(2000).get(),
          db.collection('user_memberships').limit(3000).get(),
          db.collectionGroup('members').limit(5000).get(),
          db.collectionGroup('inviteCodes').limit(3000).get(),
          db.collectionGroup('payments').limit(5000).get().catch(() => null),
          db.collectionGroup('entitlements').limit(5000).get().catch(() => null),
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

        const entitlementsByWs = new Map<string, RawEntitlementInput[]>();
        if (entitlementsGroupSnap) {
          for (const entDoc of entitlementsGroupSnap.docs) {
            const wsId = entDoc.ref.parent.parent?.id;
            if (!wsId) continue;
            const list = entitlementsByWs.get(wsId) || [];
            list.push({
              id: entDoc.id,
              ...(entDoc.data() || {}),
            } as RawEntitlementInput);
            entitlementsByWs.set(wsId, list);
          }
        }

        const paymentsByWs = new Map<
          string,
          Array<{ id: string; data: Record<string, unknown> }>
        >();
        if (paymentsGroupSnap) {
          for (const pDoc of paymentsGroupSnap.docs) {
            const wsId = pDoc.ref.parent.parent?.id;
            if (!wsId) continue;
            const list = paymentsByWs.get(wsId) || [];
            list.push({ id: pDoc.id, data: (pDoc.data() || {}) as Record<string, unknown> });
            paymentsByWs.set(wsId, list);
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
          const wsEntitlements = targetWsId ? entitlementsByWs.get(targetWsId) || [] : [];
          const wsPayments = targetWsId ? paymentsByWs.get(targetWsId) || [] : [];

          const summary = computeWorkspaceBillingSummary(
            wsData
              ? {
                  plan: normalizedPlan,
                  licenseStatus: rawStatus,
                  baseSeats: Number(wsData.baseSeats) || 0,
                  extraSeats: Number(wsData.extraSeats) || 0,
                  licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt),
                  licenseGraceEndsAt: coerceDateOrNull(wsData.licenseGraceEndsAt),
                  activeEntitlementId:
                    typeof wsData.activeEntitlementId === 'string'
                      ? wsData.activeEntitlementId
                      : undefined,
                  activatedAt: coerceDateOrNull(wsData.activatedAt),
                  lastPaymentId: typeof wsData.lastPaymentId === 'string' ? wsData.lastPaymentId : undefined,
                  suspended,
                }
              : null,
            activeStaffCount,
            pendingInvitesCount,
            new Date(),
            undefined,
            wsEntitlements.length > 0 ? wsEntitlements : undefined
          );

          const {
            categoryFlags,
            entitlementLines,
            subscriptionPasses,
            extraSeatAddons,
            activePassesCount,
            queuedPassesCount,
            activeExtraSeatsCount,
            lifecycleTimeline,
          } = buildMasterWorkspaceCategoryAndLines({
            rawEntitlements: wsEntitlements,
            payments: wsPayments,
            wsData: (wsData as Record<string, unknown> | null) ?? null,
          });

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
            workspaceCategoryFlags: categoryFlags,
            entitlementLines,
            subscriptionPasses,
            extraSeatAddons,
            activePassesCount,
            queuedPassesCount,
            activeExtraSeatsCount,
            lifecycleTimeline,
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
                tier: pd.tier,
                planKey: pd.planKey,
                planName: pd.planName,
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
          // Execute ALL transaction reads before ANY writes
          const [wsSnap, membersSnap, entitlementsSnap] = await Promise.all([
            tx.get(wsRef),
            tx.get(wsRef.collection('members')),
            tx.get(wsRef.collection('entitlements')),
          ]);

          const isNewWorkspace = !wsSnap.exists;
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
              baseCurrency: 'USD',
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
          }

          const initialWorkspaceFields = isNewWorkspace
            ? {
                ...wsData,
                createdAt: FieldValue.serverTimestamp(),
              }
            : undefined;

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

          const rawEntitlements = loadEntitlementInputsFromSnap(entitlementsSnap, wsData, now);
          const existingSummary = computeWorkspaceBillingSummary(
            {
              plan: prevPlan,
              licenseStatus: prevStatus,
              baseSeats: prevBaseSeats,
              extraSeats: prevExtraSeats,
              licenseExpiresAt: prevExpiresAt,
              licenseGraceEndsAt: coerceDateOrNull(wsData.licenseGraceEndsAt),
              activeEntitlementId:
                typeof wsData.activeEntitlementId === 'string'
                  ? wsData.activeEntitlementId
                  : undefined,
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
          let createdEntitlementId: string | null = null;
          let createdPlanKey: WorkspacePlanId = nextPlan;
          let createdBillingCategory: EntitlementBillingCategory = 'multi_year';
          let createdBaseSeats = nextBaseSeats;
          let createdExtraSeats = 0;
          let createdExpiresAt: Date | null = nextExpiresAt;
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
              kind: 'admin_grant',
              planKey: grantPlanKey,
              durationDays: days,
            });
            const entId = `ent_grant_${now.getTime()}_${Math.random().toString(36).slice(2, 6)}`;
            createdEntitlementId = entId;
            createdPlanKey = grantPlanKey;
            createdBillingCategory = grantCategory;
            createdBaseSeats = grantSeats;
            createdExtraSeats = 0;
            createdExpiresAt = grantExpiresAt;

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
              initialWorkspaceFields,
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
            const grantExtraSeats =
              payload.extraSeats !== undefined && payload.extraSeats > 0
                ? Math.min(10000, Math.floor(payload.extraSeats))
                : 0;
            const grantCategory = resolveEntitlementBillingCategory({
              kind: 'admin_grant',
              planKey: tier,
              durationDays: days,
            });

            // Queue gifted pass behind active/scheduled tail pass instead of destroying active pass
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
            const grantExpiresAt =
              days === 0 ? null : new Date(startsAt.getTime() + days * 86_400_000);
            const grantGraceEndsAt = grantExpiresAt
              ? new Date(grantExpiresAt.getTime() + PASS_GRACE_PERIOD_MS)
              : null;
            const grantStatus = existingSummary.isPlanActive ? 'scheduled' : 'active';
            const entId = `ent_grant_${now.getTime()}_${Math.random().toString(36).slice(2, 6)}`;

            createdEntitlementId = entId;
            createdPlanKey = tier;
            createdBillingCategory = grantCategory;
            createdBaseSeats = grantSeats;
            createdExtraSeats = grantExtraSeats;
            createdExpiresAt = grantExpiresAt;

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
              startsAt,
              expiresAt: grantExpiresAt,
              graceEndsAt: grantGraceEndsAt,
              status: grantStatus,
              amountCents: 0,
              grantedByEmail: actorEmail.slice(0, 200),
              reason: reasonStr || null,
              createdAt: now,
            });

            if (grantExtraSeats > 0) {
              const seatEntId = `ent_grant_seats_${now.getTime()}_${Math.random().toString(36).slice(2, 6)}`;
              rawEntitlements.push({
                id: seatEntId,
                entitlementId: seatEntId,
                paymentId: grantId,
                kind: 'extra_seats',
                planKey: tier,
                billingCategory: grantCategory,
                seats: grantExtraSeats,
                durationDays: days,
                startsAt,
                expiresAt: grantExpiresAt,
                graceEndsAt: grantGraceEndsAt,
                status: grantStatus,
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
              initialWorkspaceFields,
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
            tx.set(
              wsRef,
              {
                ...(initialWorkspaceFields || {}),
                licenseStatus: 'suspended',
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          } else if (payload.action === 'reactivate_plan') {
            nextStatus = 'active';
            nextSuspended = false;
            if (nextPlan === 'unactivated') nextPlan = 'custom';
            if (nextBaseSeats <= 0) nextBaseSeats = 5;
            if (!nextActivatedAt) nextActivatedAt = now;
            createdPlanKey = nextPlan;
            createdBaseSeats = nextBaseSeats;
            createdExtraSeats = nextExtraSeats;
            createdExpiresAt = nextExpiresAt;
            auditAction = 'MASTER_PLAN_GRANTED';
            tx.set(
              wsRef,
              {
                ...(initialWorkspaceFields || {}),
                plan: nextPlan,
                licenseStatus: 'active',
                baseSeats: nextBaseSeats,
                extraSeats: nextExtraSeats,
                activatedAt: Timestamp.fromDate(nextActivatedAt),
                suspended: false,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          } else if (payload.action === 'suspend_auth') {
            nextSuspended = true;
            auditAction = 'MASTER_ACCOUNT_SUSPENDED';
            tx.set(
              wsRef,
              {
                ...(initialWorkspaceFields || {}),
                suspended: true,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          } else if (payload.action === 'reactivate_auth') {
            nextSuspended = false;
            auditAction = 'MASTER_ACCOUNT_REACTIVATED';
            tx.set(
              wsRef,
              {
                ...(initialWorkspaceFields || {}),
                suspended: false,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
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
                    ? `${getPlanDisplayName(createdPlanKey)} (Lifetime)`
                    : `${getPlanDisplayName(createdPlanKey)} (+${grantedDaysForLedger} Days)`
                  : `${getPlanDisplayName(createdPlanKey)} (Reactivated)`;
            tx.set(wsRef.collection('payments').doc(), {
              companyId: workspaceId,
              workspaceId,
              paymentId: grantId,
              ...(createdEntitlementId ? { entitlementId: createdEntitlementId } : {}),
              kind: 'admin_grant',
              addonType: 'plan',
              tier: createdPlanKey,
              billingCategory: createdBillingCategory,
              planName: `Gifted by Veylo Admin · ${passLabel}`,
              amountCents: 0,
              currency:
                typeof wsData.currency === 'string' && wsData.currency
                  ? wsData.currency
                  : 'USD',
              seatsGranted: createdBaseSeats + createdExtraSeats,
              extraSeatsGranted: createdExtraSeats,
              daysGranted: grantedDaysForLedger,
              expiresAt: createdExpiresAt ? Timestamp.fromDate(createdExpiresAt) : null,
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
