import crypto from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getFirebaseAdminAuth, getFirebaseAdminFirestore } from './firebaseAdmin.ts';
import {
  billingCategoryToSeatCycle,
  BillingTierId,
  calculateExtraSeatsBreakdown,
  coerceDateOrNull,
  computeWorkspaceBillingSummary,
  EntitlementBillingCategory,
  getAllExtraSeatPackConfigs,
  getClientPlanCatalog,
  getServerPlanConfig,
  NormalizedEntitlement,
  normalizeLegacyOrTierPlan,
  PASS_GRACE_PERIOD_MS,
  RawEntitlementInput,
  recalculateEntitlementsPure,
  resolveEntitlementBillingCategory,
  SELF_SERVE_REFUND_WINDOW_MS,
  WorkspaceLicenseStatus,
  WorkspacePlanId,
} from './billingPlans.ts';
import { redactSecretsForLog, sanitizeAuditMetadata } from './sanitization.ts';
import {
  PurgeSeededSummary,
  SEEDED_CRM_SUBCOLLECTIONS,
  createEmptyPurgeSummary,
  isDemoVaultFileLink,
  isSeededRecord,
} from './seededCleanup.ts';
import {
  AI_CREDIT_PACKS,
  createFirestoreAiCreditStore,
  type AiCreditStore,
  type AiPackId,
} from './aiCredits.ts';

export class BillingHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'BillingHttpError';
    this.status = status;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface VerifyStandardWebhookParams {
  rawBody: Buffer | string;
  webhookId: string;
  webhookTimestamp: string;
  webhookSignature: string;
  secret: string;
  nowMs?: number;
  toleranceSeconds?: number;
}

export function verifyStandardWebhookSignature({
  rawBody,
  webhookId,
  webhookTimestamp,
  webhookSignature,
  secret,
  nowMs = Date.now(),
  toleranceSeconds = 300,
}: VerifyStandardWebhookParams): { valid: boolean; reason?: string } {
  const cleanSecret = secret.trim();
  const cleanId = webhookId.trim();
  const cleanTs = webhookTimestamp.trim();
  const cleanSig = webhookSignature.trim();

  if (!cleanSecret) {
    return { valid: false, reason: 'Webhook secret is not configured.' };
  }
  if (!cleanId || !cleanTs || !cleanSig) {
    return { valid: false, reason: 'Missing Standard Webhooks signature headers.' };
  }
  if (!/^\d+$/.test(cleanTs)) {
    return { valid: false, reason: 'Invalid webhook timestamp.' };
  }
  const tsSeconds = Number(cleanTs);
  const nowSeconds = Math.floor(nowMs / 1000);
  if (!Number.isFinite(tsSeconds) || Math.abs(nowSeconds - tsSeconds) > toleranceSeconds) {
    return { valid: false, reason: 'Webhook timestamp is stale or outside tolerance window.' };
  }

  const keyBytes = cleanSecret.startsWith('whsec_')
    ? Buffer.from(cleanSecret.slice(6), 'base64')
    : Buffer.from(cleanSecret, 'utf8');
  if (keyBytes.length === 0) {
    return { valid: false, reason: 'Webhook secret key is empty.' };
  }

  const bodyUtf8 = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const signedContent = `${cleanId}.${cleanTs}.${bodyUtf8}`;
  const expectedBase64 = crypto
    .createHmac('sha256', keyBytes)
    .update(signedContent, 'utf8')
    .digest('base64');
  const expectedBuf = Buffer.from(expectedBase64, 'utf8');

  const signatureParts = cleanSig.split(/\s+/).filter(Boolean);
  for (const part of signatureParts) {
    const commaIdx = part.indexOf(',');
    if (commaIdx <= 0) continue;
    const version = part.slice(0, commaIdx);
    const candidateSig = part.slice(commaIdx + 1);
    if (version !== 'v1' || !candidateSig) continue;
    const candidateBuf = Buffer.from(candidateSig, 'utf8');
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return { valid: true };
    }
  }

  return { valid: false, reason: 'Webhook HMAC signature mismatch.' };
}

export function resolveDodoBaseUrl(dodoEnv?: string): string {
  const raw = (dodoEnv ?? process.env.DODO_ENV ?? 'test').trim().toLowerCase();
  return raw === 'live' || raw === 'production'
    ? 'https://live.dodopayments.com'
    : 'https://test.dodopayments.com';
}

export async function syncDodoProductPrices(params?: {
  envOverride?: Record<string, string | undefined>;
  dodoFetch?: typeof fetch;
  logger?: Pick<Console, 'log' | 'warn'>;
}): Promise<{ syncedCount: number; skippedCount: number; failedCount: number }> {
  const env = params?.envOverride ?? process.env;
  const apiKey = (env.DODO_PAYMENTS_API_KEY || '').trim();
  if (!apiKey) {
    return { syncedCount: 0, skippedCount: 0, failedCount: 0 };
  }

  const logger = params?.logger ?? console;
  const fetchImpl = params?.dodoFetch ?? fetch;
  const dodoBaseUrl = resolveDodoBaseUrl(env.DODO_ENV);

  try {
    const { plans, extraSeats } = getClientPlanCatalog(env);
    const configuredSeatPacks = getAllExtraSeatPackConfigs(env).filter((p) =>
      Boolean(p.dodoProductId.trim())
    );
    const items: Array<{ productId: string; name: string; priceStr: string }> = [
      ...plans.map((p) => ({
        productId: p.dodoProductId.trim(),
        name: p.name,
        priceStr: p.price,
      })),
      {
        productId: extraSeats.dodoProductId.trim(),
        name: `+${extraSeats.count} Extra Staff Seats`,
        priceStr: extraSeats.price,
      },
      ...configuredSeatPacks.map((p) => ({
        productId: p.dodoProductId.trim(),
        name: p.syncName,
        priceStr: p.price,
      })),
    ];

    let syncedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;

    for (const item of items) {
      if (!item.productId) {
        skippedCount += 1;
        continue;
      }
      const parsedPrice = Number(item.priceStr);
      const amountInCents = Math.round(parsedPrice * 100);
      if (!Number.isFinite(amountInCents) || amountInCents <= 0) {
        skippedCount += 1;
        continue;
      }

      try {
        const resp = await fetchImpl(
          `${dodoBaseUrl}/products/${encodeURIComponent(item.productId)}`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              name: item.name,
              price: {
                price: amountInCents,
                currency: 'USD',
                discount: 0,
                purchasing_power_parity: false,
              },
            }),
          }
        );

        if (resp.ok) {
          syncedCount += 1;
        } else {
          failedCount += 1;
          logger.warn(
            `[billing] Failed to sync product ${item.productId} (HTTP ${resp.status})`
          );
        }
      } catch (err) {
        failedCount += 1;
        const safeMsg = redactSecretsForLog(
          err instanceof Error ? err.message : String(err)
        ).replaceAll(apiKey, '[REDACTED]');
        logger.warn(`[billing] Error syncing product ${item.productId}: ${safeMsg}`);
      }
    }

    logger.log(`[billing] Synced ${syncedCount} product prices to Dodo Payments`);
    return { syncedCount, skippedCount, failedCount };
  } catch (err) {
    const safeMsg = redactSecretsForLog(
      err instanceof Error ? err.message : String(err)
    ).replaceAll(apiKey, '[REDACTED]');
    logger.warn(`[billing] Product price auto-sync aborted: ${safeMsg}`);
    return { syncedCount: 0, skippedCount: 0, failedCount: 1 };
  }
}

export interface DodoWebhookMetadata {
  workspaceId?: string;
  tier?: string;
  addonType?: string;
  baseSeats?: string | number;
  extraSeatsToAdd?: string | number;
  seatsToAdd?: string | number;
  durationDays?: string | number;
  purchaserUid?: string;
  billingCycle?: string;
  billingCategory?: string;
  overrideCurrentPass?: string | boolean;
  targetEntitlementId?: string;
  aiPackId?: string;
  targetUserId?: string;
  requestsGranted?: string | number;
  checkoutSessionId?: string;
}

export interface DodoWebhookPayload {
  type?: string;
  event_type?: string;
  data?: {
    metadata?: DodoWebhookMetadata;
    payment_id?: string;
    subscription_id?: string;
    checkout_session_id?: string;
    total_amount?: number;
    refund_amount?: number;
    refunded_amount?: number;
    status?: string;
    is_trial?: boolean;
    currency?: string;
  };
}

export interface BillingWorkspaceRecord {
  id: string;
  ownerId: string;
  name?: string;
  plan?: WorkspacePlanId;
  licenseStatus?: WorkspaceLicenseStatus;
  baseSeats?: number;
  extraSeats?: number;
  licenseExpiresAt?: Date | null;
  licenseGraceEndsAt?: Date | null;
  activeEntitlementId?: string | null;
  activatedAt?: Date | null;
  lastPaymentId?: string;
  suspended?: boolean;
}

export interface RefundWorkspaceResult {
  ok: true;
  workspaceId: string;
  refundId: string | null;
  paymentId: string;
  entitlementId?: string | null;
  licenseStatus: WorkspaceLicenseStatus;
  planId?: WorkspacePlanId;
  planName?: string;
  baseSeats?: number;
  extraSeats?: number;
  activeEntitlementId?: string | null;
  queueRecalculated?: boolean;
  restoredPlanName?: string | null;
  queuedCount?: number;
}

export interface OverrideWorkspacePassResult {
  ok: true;
  workspaceId: string;
  activatedEntitlementId: string;
  overriddenEntitlementId: string | null;
  closedCount?: number;
  closedEntitlementIds?: string[];
  planId: WorkspacePlanId;
  planName: string;
  baseSeats: number;
  extraSeats: number;
  licenseExpiresAt: string | null;
  graceEndsAt: string | null;
}

export interface CancelQueuedEntitlementResult {
  ok: true;
  workspaceId: string;
  cancelledEntitlementId: string;
  planId: WorkspacePlanId;
  planName: string;
  baseSeats: number;
  extraSeats: number;
  licenseExpiresAt: string | null;
  scheduledCount: number;
}

export interface SyncWorkspaceEntitlementsResult {
  ok: true;
  workspaceId: string;
  licenseStatus: WorkspaceLicenseStatus;
  planId: WorkspacePlanId;
  baseSeats: number;
  extraSeats: number;
  activeEntitlementId: string | null;
  scheduledCount: number;
  workspace?: Record<string, unknown>;
  entitlements?: Array<Record<string, unknown>>;
}

export interface CreatedStaffInviteResult {
  id: string;
  code: string;
  email: string;
  companyId: string;
  systemRole: 'company_staff';
  status: 'pending';
  invitedByUid: string;
  invitedByEmail: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface RedeemedStaffInviteResult {
  ok: true;
  workspaceId: string;
  code: string;
  role: 'company_staff';
  redeemedByUid: string;
}

export interface RedeemedLicenseResult {
  ok: true;
  workspaceId: string;
  plan: WorkspacePlanId;
  licenseStatus: 'active';
  baseSeats: number;
  licenseExpiresAt: string | null;
}

export interface TransferOwnershipResult {
  ok: true;
  workspaceId: string;
  previousOwnerUid: string;
  newOwnerUid: string;
  newOwnerEmail: string;
  newOwnerName: string;
}

export interface AuthoritativeSeatBreakdown {
  purchasedSeats: number;
  baseSeats: number;
  extraSeats: number;
  totalAllowedStaff: number;
  activeMembersCount: number;
  reservedPendingInvitesCount: number;
  suspendedMembersCount: number;
  availableSeats: number;
  excessSeatsCount: number;
  isPlanActive: boolean;
}

export function computeAuthoritativeSeatBreakdown(params: {
  workspace: {
    plan?: WorkspacePlanId | string;
    licenseStatus?: WorkspaceLicenseStatus | string;
    baseSeats?: number;
    extraSeats?: number;
    licenseExpiresAt?: Date | null;
    licenseGraceEndsAt?: Date | null;
    suspended?: boolean;
  };
  activeStaffCount: number;
  reservedPendingInvitesCount: number;
  suspendedMembersCount?: number;
  entitlements?: Parameters<typeof computeWorkspaceBillingSummary>[5];
  now?: Date;
}): AuthoritativeSeatBreakdown {
  const now = params.now ?? new Date();
  const activeStaffCount = Math.max(0, Math.floor(params.activeStaffCount || 0));
  const reservedPendingInvitesCount = Math.max(
    0,
    Math.floor(params.reservedPendingInvitesCount || 0)
  );
  const suspendedMembersCount = Math.max(0, Math.floor(params.suspendedMembersCount || 0));

  const summary = computeWorkspaceBillingSummary(
    {
      plan: params.workspace.plan as WorkspacePlanId,
      licenseStatus: params.workspace.licenseStatus as WorkspaceLicenseStatus,
      baseSeats: params.workspace.baseSeats,
      extraSeats: params.workspace.extraSeats,
      licenseExpiresAt: params.workspace.licenseExpiresAt,
      licenseGraceEndsAt: params.workspace.licenseGraceEndsAt,
      suspended: params.workspace.suspended,
    },
    activeStaffCount,
    reservedPendingInvitesCount,
    now,
    undefined,
    params.entitlements
  );

  // Total company seats = 1 Company Owner + totalAllowedStaff
  const purchasedSeats = summary.isPlanActive ? Math.max(1, 1 + summary.totalAllowedStaff) : 1;
  const availableSeats = summary.isPlanActive
    ? Math.max(0, summary.totalAllowedStaff - (activeStaffCount + reservedPendingInvitesCount))
    : 0;

  return {
    purchasedSeats,
    baseSeats: summary.baseSeats,
    extraSeats: summary.extraSeats,
    totalAllowedStaff: summary.totalAllowedStaff,
    activeMembersCount: activeStaffCount + 1,
    reservedPendingInvitesCount,
    suspendedMembersCount,
    availableSeats,
    excessSeatsCount: summary.excessSeatsCount,
    isPlanActive: summary.isPlanActive,
  };
}

export interface BillingPersistenceStore {
  verifyWorkspaceAdmin: (
    workspaceId: string,
    callerUid: string
  ) => Promise<{ workspace: BillingWorkspaceRecord }>;
  getWorkspaceSeatUsage?: (
    workspaceId: string,
    callerUid: string
  ) => Promise<{
    workspace: BillingWorkspaceRecord;
    activeStaffCount: number;
    pendingInvitesCount: number;
  }>;
  processDodoWebhook: (params: {
    webhookId: string;
    eventType: string;
    payload: DodoWebhookPayload;
    now?: Date;
  }) => Promise<{ duplicate: boolean; workspaceId?: string; aiHandled?: boolean }>;
  refundWorkspacePlan: (params: {
    workspaceId: string;
    callerUid: string;
    callerEmail: string;
    callerName: string;
    dodoApiKey: string;
    dodoBaseUrl: string;
    dodoFetch: typeof fetch;
    paymentId?: string;
    entitlementId?: string;
    now?: Date;
  }) => Promise<RefundWorkspaceResult>;
  overrideWorkspacePass?: (params: {
    workspaceId: string;
    entitlementId: string;
    callerUid: string;
    callerEmail: string;
    callerName: string;
    now?: Date;
  }) => Promise<OverrideWorkspacePassResult>;
  cancelQueuedEntitlement?: (params: {
    workspaceId: string;
    entitlementId: string;
    actorUid: string;
    actorEmail: string;
    actorName: string;
    reason?: string;
    now?: Date;
  }) => Promise<CancelQueuedEntitlementResult>;
  recalculateWorkspaceEntitlements?: (params: {
    workspaceId: string;
    callerUid?: string;
    now?: Date;
  }) => Promise<SyncWorkspaceEntitlementsResult>;
  createStaffInvite: (params: {
    workspaceId: string;
    email: string;
    invitedByUid: string;
    invitedByEmail: string;
    now?: Date;
  }) => Promise<CreatedStaffInviteResult>;
  redeemStaffInvite: (params: {
    workspaceId: string;
    code: string;
    callerUid: string;
    callerEmail: string;
    callerName: string;
    now?: Date;
  }) => Promise<RedeemedStaffInviteResult>;
  redeemLicenseKey: (params: {
    workspaceId: string;
    licenseKey: string;
    callerUid: string;
    now?: Date;
  }) => Promise<RedeemedLicenseResult>;
  transferWorkspaceOwnership?: (params: {
    workspaceId: string;
    callerUid: string;
    callerEmail: string;
    callerName: string;
    newOwnerUid: string;
  }) => Promise<TransferOwnershipResult>;
}

export function getAdminFirestore() {
  return getFirebaseAdminFirestore();
}

export async function getWorkspaceAccessStatus(
  workspaceId: string,
  now: Date = new Date()
): Promise<{
  exists: boolean;
  isPlanActive: boolean;
  suspended: boolean;
  ownerId: string;
}> {
  try {
    const db = getAdminFirestore();
    const wsSnap = await db.collection('workspaces').doc(workspaceId).get();
    if (!wsSnap.exists) {
      return { exists: false, isPlanActive: false, suspended: false, ownerId: '' };
    }
    const wsData = wsSnap.data() || {};
    const summary = computeWorkspaceBillingSummary(
      {
        plan: wsData.plan,
        licenseStatus: wsData.licenseStatus,
        baseSeats: wsData.baseSeats,
        extraSeats: wsData.extraSeats,
        licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt),
        suspended: wsData.suspended,
      },
      0,
      0,
      now
    );
    return {
      exists: true,
      isPlanActive: summary.isPlanActive,
      suspended: Boolean(wsData.suspended) || wsData.licenseStatus === 'suspended',
      ownerId: String(wsData.ownerId || ''),
    };
  } catch (err) {
    mapAdminSdkError(err);
  }
}

export async function purgeWorkspaceSeededRecords(params: {
  workspaceId: string;
  actorUid?: string;
  actorEmail?: string;
  actorName?: string;
}): Promise<PurgeSeededSummary> {
  try {
    const db = getAdminFirestore();
    const wsRef = db.collection('workspaces').doc(params.workspaceId);
    const wsSnap = await wsRef.get();
    if (!wsSnap.exists) {
      throw new BillingHttpError(404, 'Workspace not found.');
    }

    const summary = createEmptyPurgeSummary(params.workspaceId);
    const wsData = wsSnap.data() || {};
    const existingLinks = Array.isArray(wsData.fileLinks) ? wsData.fileLinks : [];
    const cleanedLinks = existingLinks.filter((link) => {
      if (link && typeof link === 'object' && isDemoVaultFileLink(link as Record<string, unknown>)) {
        summary.removedFileLinksCount += 1;
        return false;
      }
      return true;
    });

    if (wsData.seeded === true || summary.removedFileLinksCount > 0) {
      await wsRef.update({
        seeded: false,
        ...(summary.removedFileLinksCount > 0 ? { fileLinks: cleanedLinks } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
      summary.workspaceSeededCleared = true;
    }

    for (const subcol of SEEDED_CRM_SUBCOLLECTIONS) {
      try {
        const snap = await wsRef.collection(subcol).get();
        const refsToDelete = snap.docs
          .filter((d) => isSeededRecord(subcol, d.id, d.data() || {}))
          .map((d) => d.ref);

        for (let i = 0; i < refsToDelete.length; i += 400) {
          const batch = db.batch();
          for (const ref of refsToDelete.slice(i, i + 400)) {
            batch.delete(ref);
          }
          await batch.commit();
        }
        summary.deletedByCollection[subcol] = refsToDelete.length;
        summary.totalDeleted += refsToDelete.length;
      } catch {
        summary.deletedByCollection[subcol] = 0;
      }
    }

    if (summary.totalDeleted > 0 || summary.removedFileLinksCount > 0 || summary.workspaceSeededCleared) {
      await db.collection('master_audit_logs').doc().set({
        actorUid: params.actorUid || String(wsData.ownerId || params.workspaceId),
        actorEmail: (params.actorEmail || 'system@veylocrm.com').slice(0, 200),
        action: 'WORKSPACE_SEEDED_PURGE',
        targetType: 'workspace',
        targetId: params.workspaceId,
        workspaceId: params.workspaceId,
        summary: 'Purged mock and seeded workspace records',
        metadata: sanitizeAuditMetadata({
          totalDeleted: summary.totalDeleted,
          removedFileLinksCount: summary.removedFileLinksCount,
          workspaceSeededCleared: summary.workspaceSeededCleared,
        }),
        createdAt: FieldValue.serverTimestamp(),
      });
    }

    return summary;
  } catch (err) {
    mapAdminSdkError(err);
  }
}

function mapAdminSdkError(err: unknown): never {
  if (err instanceof BillingHttpError) {
    throw err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code)
      : '';
  if (
    code === '7' ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('Could not load the default credentials') ||
    msg.includes('UNAUTHENTICATED') ||
    msg.includes('Unable to detect a Project Id')
  ) {
    throw new BillingHttpError(
      503,
      'Server-side Firebase Admin database access is not yet authorized on this environment.'
    );
  }
  throw err;
}

export function resolvePackUsdCents(
  tier: string,
  addonType: string,
  metadata: DodoWebhookMetadata,
  rawTotalAmount: number
): number {
  const cleanTier = String(tier || '').trim().toLowerCase();
  const cleanAddon = String(addonType || '').trim().toLowerCase();

  if (cleanAddon === 'ai_credits') {
    const rawPack = String(metadata.aiPackId || '').trim().toLowerCase() as AiPackId;
    const pack = AI_CREDIT_PACKS[rawPack];
    if (pack) {
      const envOverride = (process.env[pack.priceEnvKey] || '').trim();
      const envNum = Number(envOverride);
      const priceNum =
        envOverride && Number.isFinite(envNum) && envNum > 0
          ? envNum
          : Number(pack.defaultPriceUsd);
      if (Number.isFinite(priceNum) && priceNum > 0) return Math.round(priceNum * 100);
    }
    const parsed = Math.round(Number(rawTotalAmount) || 0);
    return parsed > 0 ? parsed : 500;
  }

  if (cleanAddon === 'extra_seats') {
    const seats = Math.max(
      1,
      Math.floor(Number(metadata.extraSeatsToAdd ?? metadata.seatsToAdd) || 1)
    );
    const cat = resolveEntitlementBillingCategory({
      billingCategory: metadata.billingCategory,
      billingCycle: metadata.billingCycle,
      planKey: cleanTier,
      durationDays: metadata.durationDays,
    });
    return calculateExtraSeatsBreakdown(seats, billingCategoryToSeatCycle(cat)).totalCents;
  }

  switch (cleanTier) {
    case 'custom':
      return 900;
    case 'starter':
      return 3900;
    case 'team':
      return 7900;
    case 'growth':
      return 14900;
    case 'enterprise':
      return 49900;
    default: {
      const parsed = Math.round(Number(rawTotalAmount) || 0);
      return parsed > 0 ? parsed : 100;
    }
  }
}

export function bootstrapLegacyEntitlements(
  wsData: Record<string, unknown>,
  now: Date
): RawEntitlementInput[] {
  const planKey = normalizeLegacyOrTierPlan(wsData.plan);
  if (planKey === 'unactivated' || wsData.licenseStatus !== 'active') {
    return [];
  }
  const startsAt = coerceDateOrNull(wsData.activatedAt) || now;
  const expiresAt = coerceDateOrNull(wsData.licenseExpiresAt);
  const graceEndsAt =
    coerceDateOrNull(wsData.licenseGraceEndsAt) ??
    (expiresAt ? new Date(expiresAt.getTime() + PASS_GRACE_PERIOD_MS) : null);
  const billingCategory = resolveEntitlementBillingCategory({
    planKey,
    expiresAt,
  });
  const durationDays = expiresAt
    ? Math.max(1, Math.round((expiresAt.getTime() - startsAt.getTime()) / 86_400_000))
    : planKey === 'starter'
      ? 365
      : planKey === 'team' || planKey === 'growth' || planKey === 'enterprise'
        ? 730
        : 30;
  const baseSeats = Math.max(0, Math.floor(Number(wsData.baseSeats) || 0));
  const extraSeats = Math.max(0, Math.floor(Number(wsData.extraSeats) || 0));
  const paymentId =
    typeof wsData.lastPaymentId === 'string' && wsData.lastPaymentId.trim()
      ? wsData.lastPaymentId.trim()
      : 'legacy_active';
  const legacyPassId =
    typeof wsData.activeEntitlementId === 'string' && wsData.activeEntitlementId.trim()
      ? wsData.activeEntitlementId.trim()
      : 'ent_legacy_pass';

  const result: RawEntitlementInput[] = [
    {
      id: legacyPassId,
      entitlementId: legacyPassId,
      paymentId,
      kind: 'pass',
      planKey,
      billingCategory,
      seats: baseSeats,
      durationDays,
      startsAt,
      expiresAt,
      graceEndsAt,
      status: 'active',
      createdAt: startsAt,
    },
  ];
  if (extraSeats > 0) {
    result.push({
      id: 'ent_legacy_extra_seats',
      entitlementId: 'ent_legacy_extra_seats',
      paymentId: 'legacy_extra_seats',
      kind: 'extra_seats',
      planKey,
      billingCategory,
      seats: extraSeats,
      durationDays,
      startsAt,
      expiresAt,
      graceEndsAt,
      status: 'active',
      linkedPassEntitlementId: legacyPassId,
      createdAt: startsAt,
    });
  }
  return result;
}

export function serializeEntitlementForFirestore(
  ent: NormalizedEntitlement
): Record<string, unknown> {
  return {
    id: ent.entitlementId,
    entitlementId: ent.entitlementId,
    paymentId: ent.paymentId,
    kind: ent.kind,
    planKey: ent.planKey,
    planName: ent.planName,
    billingCategory: ent.billingCategory,
    seats: ent.seats,
    durationDays: ent.durationDays,
    startsAt: Timestamp.fromDate(ent.startsAt),
    expiresAt: ent.expiresAt ? Timestamp.fromDate(ent.expiresAt) : null,
    graceEndsAt: ent.graceEndsAt ? Timestamp.fromDate(ent.graceEndsAt) : null,
    status: ent.status,
    linkedPassEntitlementId: ent.linkedPassEntitlementId ?? null,
    overriddenAt: ent.overriddenAt ? Timestamp.fromDate(ent.overriddenAt) : null,
    overriddenByEntitlementId: ent.overriddenByEntitlementId ?? null,
    refundSuperseded: Boolean(ent.refundSuperseded),
    refundSupersededAt: ent.refundSupersededAt ? Timestamp.fromDate(ent.refundSupersededAt) : null,
    refundedAt: ent.refundedAt ? Timestamp.fromDate(ent.refundedAt) : null,
    refundId: ent.refundId ?? null,
    amountCents: ent.amountCents,
    grantedByEmail: ent.grantedByEmail ?? null,
    reason: ent.reason ?? null,
    createdAt: Timestamp.fromDate(ent.createdAt),
    updatedAt: FieldValue.serverTimestamp(),
  };
}

export function loadEntitlementInputsFromSnap(
  entitlementsSnap: FirebaseFirestore.QuerySnapshot,
  wsData: Record<string, unknown>,
  now: Date
): RawEntitlementInput[] {
  if (!entitlementsSnap.empty) {
    return entitlementsSnap.docs.map((docSnap) => ({
      id: docSnap.id,
      ...(docSnap.data() || {}),
    })) as RawEntitlementInput[];
  }
  return bootstrapLegacyEntitlements(wsData, now);
}

export function syncEntitlementsInTransaction(params: {
  tx: FirebaseFirestore.Transaction;
  db: FirebaseFirestore.Firestore;
  wsRef: FirebaseFirestore.DocumentReference;
  wsData: Record<string, unknown>;
  rawEntitlements: RawEntitlementInput[];
  membersSnap?: FirebaseFirestore.QuerySnapshot | null;
  now: Date;
  explicitLicenseStatus?: WorkspaceLicenseStatus;
  initialWorkspaceFields?: Record<string, unknown>;
}) {
  const {
    tx,
    db,
    wsRef,
    wsData,
    rawEntitlements,
    membersSnap,
    now,
    explicitLicenseStatus,
    initialWorkspaceFields,
  } = params;
  const recalc = recalculateEntitlementsPure(rawEntitlements, now);
  const existingById = new Map<string, RawEntitlementInput>();
  for (const raw of rawEntitlements) {
    const rid = String(raw.entitlementId || raw.id || '').trim();
    if (rid) existingById.set(rid, raw);
  }

  for (const ent of recalc.entitlements) {
    const prev = existingById.get(ent.entitlementId);
    const prevExpMs = prev ? coerceDateOrNull(prev.expiresAt)?.getTime() ?? null : null;
    const nextExpMs = ent.expiresAt ? ent.expiresAt.getTime() : null;
    const prevGraceMs = prev ? coerceDateOrNull(prev.graceEndsAt)?.getTime() ?? null : null;
    const nextGraceMs = ent.graceEndsAt ? ent.graceEndsAt.getTime() : null;
    const unchanged =
      prev &&
      Boolean(prev.id) &&
      prev.status === ent.status &&
      prev.seats === ent.seats &&
      prev.planKey === ent.planKey &&
      prevExpMs === nextExpMs &&
      prevGraceMs === nextGraceMs &&
      Boolean(prev.refundSuperseded) === Boolean(ent.refundSuperseded) &&
      (prev.refundId ?? null) === (ent.refundId ?? null) &&
      (prev.overriddenByEntitlementId ?? null) === (ent.overriddenByEntitlementId ?? null);
    if (unchanged) continue;
    tx.set(
      wsRef.collection('entitlements').doc(ent.entitlementId),
      serializeEntitlementForFirestore(ent)
    );
  }

  const nextStatus: WorkspaceLicenseStatus =
    explicitLicenseStatus ??
    (wsData.suspended === true ? 'suspended' : recalc.effectiveStatus);
  const isActive = nextStatus === 'active' && recalc.activePass !== null;
  const expiresTs = recalc.expiresAt ? Timestamp.fromDate(recalc.expiresAt) : null;
  const graceTs = recalc.graceEndsAt ? Timestamp.fromDate(recalc.graceEndsAt) : null;
  const activatedTs = recalc.activatedAt ? Timestamp.fromDate(recalc.activatedAt) : null;

  const wsUpdates: Record<string, unknown> = {
    ...(initialWorkspaceFields || {}),
    plan: isActive ? recalc.planId : recalc.activePass?.planKey ?? normalizeLegacyOrTierPlan(wsData.plan),
    licenseStatus: nextStatus,
    suspended: nextStatus === 'suspended' ? Boolean(wsData.suspended) : false,
    baseSeats: isActive ? recalc.baseSeats : 0,
    extraSeats: isActive ? recalc.extraSeats : 0,
    licenseExpiresAt: expiresTs,
    licenseGraceEndsAt: graceTs,
    activeEntitlementId: recalc.activeEntitlementId ?? null,
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (activatedTs) {
    wsUpdates.activatedAt = activatedTs;
  }
  if (recalc.lastPaymentId) {
    wsUpdates.lastPaymentId = recalc.lastPaymentId.slice(0, 160);
  }
  tx.set(wsRef, wsUpdates, { merge: true });

  // Team continuity guarantee: NEVER demote, revoke, or seat-lock existing active members on pass transitions
  if (membersSnap && isActive) {
    const ownerId = String(wsData.ownerId || '');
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
          expiresAt: expiresTs,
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

  return recalc;
}

function generateSecureInviteCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  const suffix = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  return `KST-${suffix}`;
}

export function createFirebaseBillingStore(deps?: {
  aiCreditStore?: AiCreditStore;
}): BillingPersistenceStore {
  const aiStore = deps?.aiCreditStore ?? createFirestoreAiCreditStore();
  return {
    async verifyWorkspaceAdmin(workspaceId, callerUid) {
      try {
        const db = getAdminFirestore();
        const wsRef = db.collection('workspaces').doc(workspaceId);
        const wsSnap = await wsRef.get();
        if (!wsSnap.exists) {
          throw new BillingHttpError(404, 'Workspace not found.');
        }
        const wsData = wsSnap.data() || {};
        const ownerId = String(wsData.ownerId || '');
        const memberSnap = await wsRef.collection('members').doc(callerUid).get();
        const memberData = memberSnap.exists ? memberSnap.data() : null;
        if (memberData?.role === 'company_staff') {
          throw new BillingHttpError(403, 'Forbidden: only Company Admins can manage billing.');
        }
        const isAdminMember =
          memberData?.status === 'active' && memberData?.role === 'company_admin';
        if (ownerId !== callerUid && !isAdminMember) {
          throw new BillingHttpError(403, 'Forbidden: only the Company Admin can perform billing actions.');
        }
        return {
          workspace: {
            id: wsSnap.id,
            ownerId,
            name: typeof wsData.name === 'string' ? wsData.name : undefined,
            plan: normalizeLegacyOrTierPlan(wsData.plan),
            licenseStatus:
              wsData.licenseStatus === 'active' ||
              wsData.licenseStatus === 'expired' ||
              wsData.licenseStatus === 'suspended' ||
              wsData.licenseStatus === 'refunded'
                ? wsData.licenseStatus
                : 'unactivated',
            baseSeats: Number(wsData.baseSeats) || 0,
            extraSeats: Number(wsData.extraSeats) || 0,
            licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt),
            licenseGraceEndsAt: coerceDateOrNull(wsData.licenseGraceEndsAt),
            activeEntitlementId:
              typeof wsData.activeEntitlementId === 'string' ? wsData.activeEntitlementId : null,
            activatedAt: coerceDateOrNull(wsData.activatedAt),
            lastPaymentId: typeof wsData.lastPaymentId === 'string' ? wsData.lastPaymentId : undefined,
            suspended: Boolean(wsData.suspended),
          },
        };
      } catch (err) {
        mapAdminSdkError(err);
      }
    },

    async getWorkspaceSeatUsage(workspaceId, callerUid) {
      try {
        const { workspace } = await this.verifyWorkspaceAdmin(workspaceId, callerUid);
        const db = getAdminFirestore();
        const wsRef = db.collection('workspaces').doc(workspaceId);
        const now = Date.now();
        const [membersSnap, invitesSnap] = await Promise.all([
          wsRef.collection('members').get(),
          wsRef.collection('inviteCodes').get(),
        ]);
        let activeStaffCount = 0;
        for (const docSnap of membersSnap.docs) {
          const m = docSnap.data();
          if (
            m.status === 'active' &&
            m.role === 'company_staff' &&
            docSnap.id !== workspace.ownerId &&
            m.uid !== workspace.ownerId
          ) {
            activeStaffCount += 1;
          }
        }
        let pendingInvitesCount = 0;
        for (const invDoc of invitesSnap.docs) {
          const inv = invDoc.data();
          const invExpiry = coerceDateOrNull(inv.expiresAt);
          if (inv.status === 'pending' && (!invExpiry || invExpiry.getTime() > now)) {
            pendingInvitesCount += 1;
          }
        }
        return { workspace, activeStaffCount, pendingInvitesCount };
      } catch (err) {
        mapAdminSdkError(err);
      }
    },

    async processDodoWebhook({ webhookId, eventType, payload, now = new Date() }) {
      const cleanWebhookId = String(webhookId || '').trim();
      if (!cleanWebhookId || cleanWebhookId.length > 256 || cleanWebhookId.includes('/')) {
        throw new BillingHttpError(400, 'Invalid webhook-id header format.');
      }
      try {
        const db = getAdminFirestore();
        const webhookRef = db.collection('processed_webhooks').doc(cleanWebhookId);
        const existingWebhookPre = await webhookRef.get();
        if (existingWebhookPre.exists) {
          const prevMeta = payload.data?.metadata || {};
          return {
            duplicate: true,
            workspaceId: String(prevMeta.workspaceId || '').trim() || undefined,
          };
        }

        const metadata = payload.data?.metadata || {};
        const workspaceId = String(metadata.workspaceId || '').trim();
        const normalizedEvent = eventType.trim().toLowerCase();
        const paymentIdStr = String(payload.data?.payment_id || webhookId).slice(0, 160);
        const addonType = String(metadata.addonType || 'plan').trim().toLowerCase();
        const checkoutSessionId = String(
          payload.data?.checkout_session_id || metadata.checkoutSessionId || ''
        ).trim();

        const wsRefPre = workspaceId ? db.collection('workspaces').doc(workspaceId) : null;
        const wsSnapPre = wsRefPre ? await wsRefPre.get() : null;
        const wsDataPre = wsSnapPre?.exists ? wsSnapPre.data() || {} : {};
        const ownerIdPre = String(wsDataPre.ownerId || workspaceId);

        let precomputedAiPackResult: Awaited<
          ReturnType<AiCreditStore['grantPurchasedAiPackWithLineage']>
        > | null = null;
        let precomputedAiRefundResult: Awaited<
          ReturnType<AiCreditStore['applyDodoRefundWithLineage']>
        > | null = null;
        let precomputedAiDisputeResult: Awaited<
          ReturnType<AiCreditStore['applyDodoDisputeWithLineage']>
        > | null = null;

        // Execute idempotent individual wallet / lot / entitlement hooks BEFORE marking processed_webhooks
        if (wsSnapPre?.exists && normalizedEvent === 'payment.succeeded') {
          if (addonType === 'ai_credits') {
            const rawPackId = String(metadata.aiPackId || '').trim().toLowerCase() as AiPackId;
            const packCfg = AI_CREDIT_PACKS[rawPackId];
            const checkoutIntent = checkoutSessionId
              ? await aiStore.getCheckoutIntent?.(checkoutSessionId).catch(() => null)
              : null;
            const purchaserUid = String(
              checkoutIntent?.purchaserUid || metadata.purchaserUid || ownerIdPre
            ).trim();
            const recipientUid = String(
              checkoutIntent?.targetUserId || metadata.targetUserId || purchaserUid
            ).trim();
            const baseReq = packCfg
              ? packCfg.requests
              : Math.max(0, Math.floor(Number(metadata.requestsGranted) || 0));
            const bonusReq = packCfg ? packCfg.bonusRequests : 0;
            const totalReq = baseReq + bonusReq;
            const rawPayloadAmount =
              typeof payload.data?.total_amount === 'number' ? payload.data.total_amount : undefined;
            const paidCents =
              rawPayloadAmount === 0
                ? 0
                : resolvePackUsdCents(
                    'custom',
                    'ai_credits',
                    metadata,
                    Number(payload.data?.total_amount) || 0
                  );

            precomputedAiPackResult = await aiStore.grantPurchasedAiPackWithLineage({
              workspaceId,
              purchaserUid,
              recipientUid,
              packId: rawPackId || 'custom',
              paymentId: paymentIdStr,
              checkoutSessionId: checkoutSessionId || null,
              amountCents: paidCents,
              currency: String(payload.data?.currency || 'USD').slice(0, 10),
              requestsGranted: totalReq,
              expectedWorkspaceId: workspaceId,
              webhookId: cleanWebhookId,
              reason: `${packCfg?.name || 'AI Request Pack'} (+${totalReq} requests)`,
              nowMs: now.getTime(),
            });
          } else if (addonType === 'plan') {
            const checkoutIntent = checkoutSessionId
              ? await aiStore.getCheckoutIntent?.(checkoutSessionId).catch(() => null)
              : null;
            const tier = normalizeLegacyOrTierPlan(metadata.tier);
            const targetTier: BillingTierId = tier === 'unactivated' ? 'starter' : tier;
            const planPaidCents =
              typeof payload.data?.total_amount === 'number' && payload.data.total_amount === 0
                ? 0
                : resolvePackUsdCents(
                    targetTier,
                    'plan',
                    metadata,
                    Number(payload.data?.total_amount) || 0
                  );
            const purchaserUid = String(
              checkoutIntent?.purchaserUid || metadata.purchaserUid || ownerIdPre
            ).trim();
            const isTrial =
              payload.data?.is_trial === true ||
              String(metadata.tier || '').toLowerCase() === 'free' ||
              String(payload.data?.status || '').toLowerCase() === 'trialing';

            if (purchaserUid && planPaidCents > 0 && !isTrial) {
              await aiStore.grantLifetimeFreeRequestsForSubscription({
                purchaserUid,
                workspaceId,
                paymentId: paymentIdStr,
                planId: targetTier,
                amountCents: planPaidCents,
                isTrial,
                nowMs: now.getTime(),
              });
            }
          }
        } else if (wsSnapPre?.exists && normalizedEvent === 'refund.succeeded') {
          const explicitPayId =
            typeof payload.data?.payment_id === 'string' && payload.data.payment_id.trim()
              ? payload.data.payment_id.trim().slice(0, 160)
              : '';
          let isAiRefund = addonType === 'ai_credits';
          let matchedAiPayData: Record<string, unknown> | null = null;
          if (!isAiRefund && explicitPayId && wsRefPre) {
            const payCheck = await wsRefPre
              .collection('payments')
              .where('paymentId', '==', explicitPayId)
              .limit(5)
              .get();
            const foundAi = payCheck.docs.find((d) => {
              const pd = d.data() || {};
              return pd.kind === 'ai_credits' || pd.addonType === 'ai_credits';
            });
            if (foundAi) {
              isAiRefund = true;
              matchedAiPayData = foundAi.data() || null;
            }
          }
          if (isAiRefund && explicitPayId) {
            const refundCentsRaw =
              payload.data?.refund_amount ??
              payload.data?.refunded_amount ??
              payload.data?.total_amount;
            const origCents = Math.max(
              0,
              Math.floor(Number(matchedAiPayData?.amountCents) || 0)
            );
            precomputedAiRefundResult = await aiStore.applyDodoRefundWithLineage({
              workspaceId,
              paymentId: explicitPayId,
              webhookId: cleanWebhookId,
              ...(refundCentsRaw !== undefined
                ? { refundDeltaCents: Math.max(0, Math.round(Number(refundCentsRaw) || 0)) }
                : {}),
              ...(origCents > 0 ? { originalAmountCents: origCents } : {}),
              reason: 'Dodo payment refund reversal',
              nowMs: now.getTime(),
            });
          }
        } else if (
          wsSnapPre?.exists &&
          (normalizedEvent === 'dispute.opened' ||
            normalizedEvent === 'dispute.won' ||
            normalizedEvent === 'dispute.lost')
        ) {
          const explicitPayId =
            typeof payload.data?.payment_id === 'string' && payload.data.payment_id.trim()
              ? payload.data.payment_id.trim().slice(0, 160)
              : '';
          if (explicitPayId) {
            const disputeStatus =
              normalizedEvent === 'dispute.opened'
                ? 'opened'
                : normalizedEvent === 'dispute.won'
                  ? 'won'
                  : 'lost';
            precomputedAiDisputeResult = await aiStore.applyDodoDisputeWithLineage({
              workspaceId,
              paymentId: explicitPayId,
              webhookId: cleanWebhookId,
              status: disputeStatus,
              amountCents: Math.max(0, Math.round(Number(payload.data?.total_amount) || 0)),
              nowMs: now.getTime(),
            });
          }
        }

        const result = await db.runTransaction(async (tx) => {
          const existingWebhook = await tx.get(webhookRef);
          if (existingWebhook.exists) {
            return { duplicate: true, workspaceId: workspaceId || undefined };
          }

          let wsSnap: FirebaseFirestore.DocumentSnapshot | null = null;
          let membersSnap: FirebaseFirestore.QuerySnapshot | null = null;
          let entitlementsSnap: FirebaseFirestore.QuerySnapshot | null = null;
          let preloadedPaysSnap: FirebaseFirestore.QuerySnapshot | null = null;
          const wsRef = workspaceId ? db.collection('workspaces').doc(workspaceId) : null;
          if (wsRef) {
            wsSnap = await tx.get(wsRef);
            if (wsSnap.exists) {
              const reads: Array<Promise<FirebaseFirestore.QuerySnapshot>> = [
                tx.get(wsRef.collection('members')),
                tx.get(wsRef.collection('entitlements')),
              ];
              if (
                normalizedEvent === 'refund.succeeded' ||
                normalizedEvent === 'subscription.cancelled'
              ) {
                const wsPreData = wsSnap.data() || {};
                const prePayId =
                  typeof payload.data?.payment_id === 'string' && payload.data.payment_id.trim()
                    ? payload.data.payment_id.trim().slice(0, 160)
                    : typeof wsPreData.lastPaymentId === 'string'
                      ? wsPreData.lastPaymentId.trim().slice(0, 160)
                      : '';
                if (prePayId) {
                  reads.push(
                    tx.get(wsRef.collection('payments').where('paymentId', '==', prePayId).limit(10))
                  );
                }
              }
              const resSnaps = await Promise.all(reads);
              membersSnap = resSnaps[0] || null;
              entitlementsSnap = resSnaps[1] || null;
              preloadedPaysSnap = resSnaps[2] || null;
            }
          }

          const WEBHOOK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
          const webhookTtlTimestamp = Timestamp.fromMillis(now.getTime() + WEBHOOK_TTL_MS);

          // All Firestore reads complete above; commit webhook marker & updates below.
          tx.set(webhookRef, {
            webhookId,
            eventType,
            workspaceId: workspaceId || '',
            processedAt: Timestamp.fromDate(now),
            expireAt: webhookTtlTimestamp,
          });

          if (!wsRef || !wsSnap || !wsSnap.exists || !entitlementsSnap) {
            return { duplicate: false, workspaceId: workspaceId || undefined };
          }

          const wsData = wsSnap.data() || {};
          const ownerId = String(wsData.ownerId || workspaceId);
          const companyId = String(wsData.companyId || workspaceId);
          const rawEntitlements = loadEntitlementInputsFromSnap(entitlementsSnap, wsData, now);

          if (normalizedEvent === 'subscription.active') {
            if (payload.data?.subscription_id) {
              tx.set(
                wsRef,
                {
                  dodoSubscriptionId: String(payload.data.subscription_id).slice(0, 160),
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
            }
            tx.set(db.collection('master_audit_logs').doc(), {
              actorUid: ownerId,
              actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
              action: 'SUBSCRIPTION_ACTIVE_RECORDED',
              targetType: 'billing',
              targetId: workspaceId,
              workspaceId,
              summary: 'Subscription active status webhook synced (credits require verified payment.succeeded)',
              metadata: sanitizeAuditMetadata({
                subscriptionId: String(payload.data?.subscription_id || ''),
              }),
              createdAt: FieldValue.serverTimestamp(),
            });
          } else if (normalizedEvent === 'payment.succeeded') {
            const stateBefore = recalculateEntitlementsPure(rawEntitlements, now);

            if (addonType === 'ai_credits') {
              if (precomputedAiPackResult?.status === 'duplicate') {
                return { duplicate: true, workspaceId };
              }
              if (precomputedAiPackResult?.status === 'quarantined') {
                tx.set(db.collection('master_audit_logs').doc(), {
                  actorUid: String(metadata.purchaserUid || ownerId).slice(0, 128),
                  actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
                  action: 'AI_CREDITS_QUARANTINED',
                  targetType: 'billing',
                  targetId: workspaceId,
                  workspaceId,
                  summary: `Quarantined suspicious or invalid AI pack payment ${paymentIdStr}`,
                  metadata: sanitizeAuditMetadata({
                    paymentId: paymentIdStr,
                    reason: precomputedAiPackResult.quarantinedReason || 'quarantined',
                  }),
                  createdAt: FieldValue.serverTimestamp(),
                });
                return { duplicate: false, workspaceId };
              }

              const rawPackId = String(metadata.aiPackId || '').trim().toLowerCase() as AiPackId;
              const packCfg = AI_CREDIT_PACKS[rawPackId];
              const purchaserUid = String(metadata.purchaserUid || ownerId).trim();
              const targetUid = String(
                precomputedAiPackResult?.lot?.intendedRecipientUid ||
                  metadata.targetUserId ||
                  purchaserUid
              ).trim();
              const baseReq = packCfg ? packCfg.requests : Math.max(1, Math.floor(Number(metadata.requestsGranted) || 0));
              const bonusReq = packCfg ? packCfg.bonusRequests : 0;
              const totalReq = Math.max(1, baseReq + bonusReq);
              const paidCents = resolvePackUsdCents(
                'custom',
                'ai_credits',
                metadata,
                Number(payload.data?.total_amount) || 0
              );

              const paymentDocId = `pay_ai_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
              tx.set(wsRef.collection('payments').doc(paymentDocId), {
                id: paymentDocId,
                workspaceId,
                companyId,
                paymentId: paymentIdStr,
                webhookId,
                kind: 'ai_credits',
                addonType: 'ai_credits',
                aiPackId: rawPackId || 'custom',
                purchaserUid,
                targetUserId: targetUid,
                lotId: precomputedAiPackResult?.lot?.lotId || `lot_${paymentIdStr}`,
                tier: normalizeLegacyOrTierPlan(wsData.plan),
                planName: `${packCfg?.name || 'Veylo AI Request Pack'} (+${totalReq} requests)`,
                amountCents: paidCents,
                currency: 'USD',
                status: 'succeeded',
                seatsGranted: 0,
                extraSeatsGranted: 0,
                requestsGranted: totalReq,
                daysGranted: 0,
                createdAt: FieldValue.serverTimestamp(),
              });

              tx.set(db.collection('master_audit_logs').doc(), {
                actorUid: purchaserUid.slice(0, 128),
                actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
                action: 'AI_CREDITS_PURCHASED',
                targetType: 'billing',
                targetId: workspaceId,
                workspaceId,
                summary: `Purchased ${packCfg?.name || 'AI Request Pack'} (+${totalReq} requests) for personal wallet ${targetUid}`,
                metadata: sanitizeAuditMetadata({
                  addonType: 'ai_credits',
                  aiPackId: rawPackId || 'custom',
                  purchaserUid,
                  targetUserId: targetUid,
                  requestsGranted: totalReq,
                  bonusRequests: bonusReq,
                  paymentId: paymentIdStr,
                }),
                createdAt: FieldValue.serverTimestamp(),
              });
            } else if (addonType === 'extra_seats') {
              const seatsToAdd = Math.max(
                1,
                Math.floor(Number(metadata.extraSeatsToAdd ?? metadata.seatsToAdd) || 5)
              );
              const billingCategory = resolveEntitlementBillingCategory({
                billingCategory: metadata.billingCategory,
                billingCycle: metadata.billingCycle,
                planKey: metadata.tier || wsData.plan,
                durationDays: metadata.durationDays,
              });
              const paidCents = resolvePackUsdCents(
                'custom',
                addonType,
                { ...metadata, billingCycle: billingCategoryToSeatCycle(billingCategory) },
                Number(payload.data?.total_amount) || 0
              );

              const livePasses = [
                ...(stateBefore.activePass ? [stateBefore.activePass] : []),
                ...stateBefore.scheduledQueue,
              ];
              const categoryPasses = livePasses.filter((p) => p.billingCategory === billingCategory);
              const explicitTarget =
                typeof metadata.targetEntitlementId === 'string' && metadata.targetEntitlementId.trim()
                  ? categoryPasses.find(
                      (p) => p.entitlementId === metadata.targetEntitlementId!.trim()
                    )
                  : null;
              const anchorPass = explicitTarget || categoryPasses[0] || livePasses[0] || null;
              const tailPass =
                categoryPasses.length > 0
                  ? categoryPasses[categoryPasses.length - 1]
                  : anchorPass;
              const poolExpiresAt =
                categoryPasses.length > 0
                  ? categoryPasses.some((p) => p.expiresAt === null)
                    ? null
                    : tailPass?.expiresAt ?? null
                  : anchorPass
                    ? anchorPass.expiresAt
                    : coerceDateOrNull(wsData.licenseExpiresAt);
              const poolGraceEndsAt = poolExpiresAt
                ? new Date(poolExpiresAt.getTime() + PASS_GRACE_PERIOD_MS)
                : null;

              const seatEntitlementId = `ent_seats_${now.getTime()}_${crypto.randomBytes(3).toString('hex')}`;
              rawEntitlements.push({
                id: seatEntitlementId,
                entitlementId: seatEntitlementId,
                paymentId: paymentIdStr,
                kind: 'extra_seats',
                planKey: anchorPass?.planKey || normalizeLegacyOrTierPlan(wsData.plan),
                billingCategory,
                seats: seatsToAdd,
                durationDays: anchorPass?.durationDays ?? 0,
                startsAt: anchorPass ? anchorPass.startsAt : now,
                expiresAt: poolExpiresAt,
                graceEndsAt: poolGraceEndsAt,
                status: anchorPass ? anchorPass.status : 'active',
                linkedPassEntitlementId: anchorPass?.entitlementId ?? null,
                amountCents: paidCents,
                createdAt: now,
              });

              const recalc = syncEntitlementsInTransaction({
                tx,
                db,
                wsRef,
                wsData,
                rawEntitlements,
                membersSnap,
                now,
              });

              const paymentDocId = `pay_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
              tx.set(wsRef.collection('payments').doc(paymentDocId), {
                id: paymentDocId,
                workspaceId,
                companyId,
                paymentId: paymentIdStr,
                entitlementId: seatEntitlementId,
                webhookId,
                kind: 'extra_seats',
                addonType: 'extra_seats',
                billingCategory,
                tier: anchorPass?.planKey || normalizeLegacyOrTierPlan(wsData.plan),
                planName: `${billingCategory === 'monthly' ? '30-Day' : 'Multi-Year'} Extra Staff Seats (+${seatsToAdd})`,
                amountCents: paidCents,
                currency: 'USD',
                status: 'succeeded',
                seatsGranted: seatsToAdd,
                extraSeatsGranted: seatsToAdd,
                daysGranted: 0,
                expiresAt: poolExpiresAt
                  ? Timestamp.fromDate(poolExpiresAt)
                  : wsData.licenseExpiresAt ?? null,
                createdAt: FieldValue.serverTimestamp(),
              });

              tx.set(db.collection('master_audit_logs').doc(), {
                actorUid: ownerId,
                actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
                action: 'PASS_ACTIVATED',
                targetType: 'billing',
                targetId: workspaceId,
                workspaceId,
                summary: `Added +${seatsToAdd} ${billingCategory === 'monthly' ? '30-Day' : 'Multi-Year'} Extra Staff Seats`,
                metadata: sanitizeAuditMetadata({
                  addonType: 'extra_seats',
                  billingCategory,
                  seatsAdded: seatsToAdd,
                  totalExtraSeats: recalc.extraSeats,
                  linkedPassEntitlementId: anchorPass?.entitlementId || 'none',
                }),
                createdAt: FieldValue.serverTimestamp(),
              });
            } else {
              const tier = normalizeLegacyOrTierPlan(metadata.tier);
              const targetTier: BillingTierId = tier === 'unactivated' ? 'starter' : tier;
              const serverPlan = getServerPlanConfig(targetTier);
              const baseSeats = Math.max(
                1,
                Math.floor(Number(metadata.baseSeats) || serverPlan?.seats || 3)
              );
              const extraSeatsToAdd = Math.max(
                0,
                Math.floor(Number(metadata.extraSeatsToAdd ?? metadata.seatsToAdd) || 0)
              );
              const durationDays =
                metadata.durationDays !== undefined && metadata.durationDays !== ''
                  ? Math.max(0, Math.floor(Number(metadata.durationDays) || 0))
                  : serverPlan?.durationDays ?? 365;
              const billingCategory: EntitlementBillingCategory = resolveEntitlementBillingCategory({
                planKey: targetTier,
                durationDays,
              });
              const overrideCurrentPass =
                metadata.overrideCurrentPass === true ||
                String(metadata.overrideCurrentPass || '').trim().toLowerCase() === 'true';

              const newPassEntitlementId = `ent_pass_${now.getTime()}_${crypto.randomBytes(3).toString('hex')}`;
              let overriddenPassId: string | null = null;
              let startsAt = now;
              const liveBefore = [
                ...(stateBefore.activePass ? [stateBefore.activePass] : []),
                ...stateBefore.scheduledQueue,
              ];

              if (liveBefore.length > 0) {
                const priorLiveIds = new Set(liveBefore.map((p) => p.entitlementId));
                for (const item of rawEntitlements) {
                  const itemId = String(item.entitlementId || item.id || '');
                  if (item.kind !== 'extra_seats' && priorLiveIds.has(itemId)) {
                    item.refundSuperseded = true;
                    item.refundSupersededAt = item.refundSupersededAt ?? now;
                  }
                }
              }

              if (overrideCurrentPass && liveBefore.length > 0) {
                const closedPassIds = new Set(liveBefore.map((p) => p.entitlementId));
                overriddenPassId = liveBefore[0]?.entitlementId ?? null;
                for (const item of rawEntitlements) {
                  const itemId = String(item.entitlementId || item.id || '');
                  if (item.kind !== 'extra_seats' && closedPassIds.has(itemId)) {
                    item.status = 'overridden';
                    item.overriddenAt = now;
                    item.overriddenByEntitlementId = newPassEntitlementId;
                  }
                }
                for (const closedPass of liveBefore) {
                  const ovDocId = `pay_ov_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
                  tx.set(wsRef.collection('payments').doc(ovDocId), {
                    id: ovDocId,
                    workspaceId,
                    companyId,
                    paymentId: closedPass.paymentId || closedPass.entitlementId,
                    entitlementId: closedPass.entitlementId,
                    overriddenByEntitlementId: newPassEntitlementId,
                    kind: 'override',
                    addonType: 'plan',
                    billingCategory: closedPass.billingCategory,
                    tier: closedPass.planKey,
                    planName: `${closedPass.planName} (Overridden)`,
                    amountCents: 0,
                    currency: 'USD',
                    status: 'overridden',
                    seatsGranted: 0,
                    extraSeatsGranted: 0,
                    daysGranted: 0,
                    reason: 'Replaced early via Activate Now (Override)',
                    expiresAt: closedPass.expiresAt ? Timestamp.fromDate(closedPass.expiresAt) : null,
                    createdAt: FieldValue.serverTimestamp(),
                  });
                }
                startsAt = now;
              } else if (liveBefore.length > 0) {
                const tail = liveBefore[liveBefore.length - 1];
                const tailExpMs = tail.expiresAt ? tail.expiresAt.getTime() : now.getTime();
                startsAt = new Date(Math.max(now.getTime(), tailExpMs));
              }

              const expiresDate =
                durationDays === 0 ? null : new Date(startsAt.getTime() + durationDays * 86_400_000);
              const graceEndsDate = expiresDate
                ? new Date(expiresDate.getTime() + PASS_GRACE_PERIOD_MS)
                : null;
              const initialStatus =
                !stateBefore.activePass || overrideCurrentPass ? 'active' : 'scheduled';

              const planPaidCents = resolvePackUsdCents(
                targetTier,
                'plan',
                metadata,
                Number(payload.data?.total_amount) || 0
              );
              const bundledSeatsCents =
                extraSeatsToAdd > 0
                  ? calculateExtraSeatsBreakdown(
                      extraSeatsToAdd,
                      billingCategoryToSeatCycle(billingCategory)
                    ).totalCents
                  : 0;

              rawEntitlements.push({
                id: newPassEntitlementId,
                entitlementId: newPassEntitlementId,
                paymentId: paymentIdStr,
                kind: 'pass',
                planKey: targetTier,
                planName: serverPlan?.name || targetTier,
                billingCategory,
                seats: baseSeats,
                durationDays,
                startsAt,
                expiresAt: expiresDate,
                graceEndsAt: graceEndsDate,
                status: initialStatus,
                amountCents: planPaidCents,
                createdAt: now,
              });

              if (extraSeatsToAdd > 0) {
                const bundledSeatId = `ent_seats_${now.getTime()}_${crypto.randomBytes(3).toString('hex')}`;
                rawEntitlements.push({
                  id: bundledSeatId,
                  entitlementId: bundledSeatId,
                  paymentId: paymentIdStr,
                  kind: 'extra_seats',
                  planKey: targetTier,
                  billingCategory,
                  seats: extraSeatsToAdd,
                  durationDays,
                  startsAt,
                  expiresAt: expiresDate,
                  graceEndsAt: graceEndsDate,
                  status: initialStatus,
                  linkedPassEntitlementId: newPassEntitlementId,
                  amountCents: bundledSeatsCents,
                  createdAt: now,
                });
              }

              syncEntitlementsInTransaction({
                tx,
                db,
                wsRef,
                wsData,
                rawEntitlements,
                membersSnap,
                now,
              });

              if (payload.data?.subscription_id) {
                tx.update(wsRef, {
                  dodoSubscriptionId: String(payload.data.subscription_id).slice(0, 160),
                });
              }

              const expiresTs = expiresDate ? Timestamp.fromDate(expiresDate) : null;
              const paymentDocId = `pay_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
              tx.set(wsRef.collection('payments').doc(paymentDocId), {
                id: paymentDocId,
                workspaceId,
                companyId,
                paymentId: paymentIdStr,
                entitlementId: newPassEntitlementId,
                webhookId,
                kind: 'plan',
                addonType: 'plan',
                billingCategory,
                tier: targetTier,
                planName: serverPlan?.name || targetTier,
                amountCents: planPaidCents + bundledSeatsCents,
                currency: 'USD',
                status: 'succeeded',
                seatsGranted: baseSeats + extraSeatsToAdd,
                extraSeatsGranted: extraSeatsToAdd,
                daysGranted: durationDays,
                expiresAt: expiresTs,
                createdAt: FieldValue.serverTimestamp(),
              });

              tx.set(db.collection('master_audit_logs').doc(), {
                actorUid: ownerId,
                actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
                action: overriddenPassId ? 'PASS_OVERRIDDEN' : 'PASS_ACTIVATED',
                targetType: 'billing',
                targetId: workspaceId,
                workspaceId,
                summary: overriddenPassId
                  ? `${serverPlan?.name || targetTier} Activated Immediately (Override)`
                  : initialStatus === 'scheduled'
                    ? `${serverPlan?.name || targetTier} Queued`
                    : `${serverPlan?.name || targetTier} Activated`,
                metadata: sanitizeAuditMetadata({
                  addonType: 'plan',
                  tier: targetTier,
                  entitlementId: newPassEntitlementId,
                  status: initialStatus,
                  baseSeats,
                  extraSeatsAdded: extraSeatsToAdd,
                  durationDays,
                  ...(overriddenPassId ? { overriddenEntitlementId: overriddenPassId } : {}),
                }),
                createdAt: FieldValue.serverTimestamp(),
              });
            }
          } else if (
            normalizedEvent === 'payment.failed' ||
            normalizedEvent === 'subscription.on_hold'
          ) {
            const graceEndsAt = new Date(now.getTime() + PASS_GRACE_PERIOD_MS);
            tx.set(
              wsRef,
              {
                pastDueSince: Timestamp.fromDate(now),
                graceEndsAt: Timestamp.fromDate(graceEndsAt),
                licenseGraceEndsAt: Timestamp.fromDate(graceEndsAt),
                billingGraceStatus: normalizedEvent === 'subscription.on_hold' ? 'on_hold_grace' : 'past_due_grace',
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            tx.set(db.collection('master_audit_logs').doc(), {
              actorUid: 'dodo-webhook',
              actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
              action: normalizedEvent === 'subscription.on_hold' ? 'SUBSCRIPTION_ON_HOLD' : 'PAYMENT_FAILED',
              targetType: 'billing',
              targetId: workspaceId,
              workspaceId,
              summary: `5-day grace period active after ${normalizedEvent}`,
              metadata: sanitizeAuditMetadata({
                paymentId: paymentIdStr,
                eventType: normalizedEvent,
                graceEndsAt: graceEndsAt.toISOString(),
              }),
              createdAt: FieldValue.serverTimestamp(),
            });
          } else if (normalizedEvent === 'subscription.renewed') {
            tx.set(
              wsRef,
              {
                pastDueSince: null,
                billingGraceStatus: 'clear',
                cancellationRequestedAt: null,
                cancelledAt: null,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            syncEntitlementsInTransaction({
              tx,
              db,
              wsRef,
              wsData: { ...wsData, suspended: wsData.disputeStatus === 'lost' },
              rawEntitlements,
              membersSnap,
              now,
            });
            tx.set(db.collection('master_audit_logs').doc(), {
              actorUid: 'dodo-webhook',
              actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
              action: 'SUBSCRIPTION_RENEWED',
              targetType: 'billing',
              targetId: workspaceId,
              workspaceId,
              summary: 'Subscription renewed and grace period cleared (no additional free AI credits)',
              metadata: sanitizeAuditMetadata({ paymentId: paymentIdStr }),
              createdAt: FieldValue.serverTimestamp(),
            });
          } else if (normalizedEvent === 'subscription.expired') {
            const recalcExp = syncEntitlementsInTransaction({
              tx,
              db,
              wsRef,
              wsData,
              rawEntitlements,
              membersSnap,
              now,
            });
            if (!recalcExp.activePass) {
              tx.set(
                wsRef,
                {
                  licenseStatus: 'expired',
                  billingGraceStatus: 'expired',
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
            }
          } else if (
            normalizedEvent === 'dispute.opened' ||
            normalizedEvent === 'dispute.won' ||
            normalizedEvent === 'dispute.lost'
          ) {
            if (normalizedEvent === 'dispute.opened') {
              tx.set(
                wsRef,
                {
                  disputeStatus: 'open',
                  disputeOpenedAt: Timestamp.fromDate(now),
                  disputePaymentId: paymentIdStr,
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
            } else if (normalizedEvent === 'dispute.won') {
              tx.set(
                wsRef,
                {
                  disputeStatus: 'won',
                  disputeResolvedAt: Timestamp.fromDate(now),
                  suspended: false,
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
              syncEntitlementsInTransaction({
                tx,
                db,
                wsRef,
                wsData: { ...wsData, suspended: false },
                rawEntitlements,
                membersSnap,
                now,
              });
            } else {
              tx.set(
                wsRef,
                {
                  disputeStatus: 'lost',
                  disputeResolvedAt: Timestamp.fromDate(now),
                  suspended: true,
                  licenseStatus: 'suspended',
                  updatedAt: FieldValue.serverTimestamp(),
                },
                { merge: true }
              );
            }
            tx.set(db.collection('master_audit_logs').doc(), {
              actorUid: 'dodo-webhook',
              actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
              action: normalizedEvent.toUpperCase().replace('.', '_'),
              targetType: 'billing',
              targetId: workspaceId,
              workspaceId,
              summary: `Dispute transition: ${normalizedEvent}`,
              metadata: sanitizeAuditMetadata({
                paymentId: paymentIdStr,
                disputeStatus: normalizedEvent,
                frozenAiCredits: precomputedAiDisputeResult?.frozenAmount ?? 0,
                releasedAiCredits: precomputedAiDisputeResult?.releasedAmount ?? 0,
                reversedAiCredits: precomputedAiDisputeResult?.reversedAmount ?? 0,
                shortfallAiCredits: precomputedAiDisputeResult?.shortfallAmount ?? 0,
              }),
              createdAt: FieldValue.serverTimestamp(),
            });
          } else if (normalizedEvent === 'subscription.cancelled') {
            tx.set(
              wsRef,
              {
                cancellationRequestedAt: wsData.cancellationRequestedAt ?? Timestamp.fromDate(now),
                cancelledAt: Timestamp.fromDate(now),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            const explicitPaymentId =
              typeof payload.data?.payment_id === 'string' && payload.data.payment_id.trim()
                ? payload.data.payment_id.trim().slice(0, 160)
                : '';
            let matchedCancelled = false;
            if (explicitPaymentId) {
              for (const item of rawEntitlements) {
                if (item.kind === 'extra_seats') continue;
                if (String(item.paymentId || '').trim() === explicitPaymentId) {
                  item.status = 'expired';
                  matchedCancelled = true;
                }
              }
            }
            if (matchedCancelled) {
              syncEntitlementsInTransaction({
                tx,
                db,
                wsRef,
                wsData,
                rawEntitlements,
                membersSnap,
                now,
              });
            }
            tx.set(db.collection('master_audit_logs').doc(), {
              actorUid: 'dodo-webhook',
              actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
              action: 'SUBSCRIPTION_CANCELLED',
              targetType: 'billing',
              targetId: workspaceId,
              workspaceId,
              summary: matchedCancelled
                ? 'Subscription cancelled for matched payment period'
                : 'Subscription cancellation recorded; existing paid access preserved',
              metadata: sanitizeAuditMetadata({
                paymentId: explicitPaymentId || 'none',
                matchedEntitlement: matchedCancelled,
              }),
              createdAt: FieldValue.serverTimestamp(),
            });
          } else if (normalizedEvent === 'refund.succeeded') {
            const explicitPaymentId =
              typeof payload.data?.payment_id === 'string' && payload.data.payment_id.trim()
                ? payload.data.payment_id.trim().slice(0, 160)
                : '';
            const stateBefore = recalculateEntitlementsPure(rawEntitlements, now);
            const targetPaymentId = explicitPaymentId || stateBefore.lastPaymentId || '';

            const matchedAiCreditPayment = preloadedPaysSnap?.docs.find((d) => {
              const pd = d.data() || {};
              return pd.kind === 'ai_credits' || pd.addonType === 'ai_credits';
            });
            const isAiCreditRefund = addonType === 'ai_credits' || Boolean(matchedAiCreditPayment);

            if (isAiCreditRefund) {
              if (precomputedAiRefundResult?.deduplicated) {
                return { duplicate: true, workspaceId };
              }
              const reversedCredits = precomputedAiRefundResult?.reversedAmount ?? 0;
              const alreadyUsedCredits = precomputedAiRefundResult?.shortfallAmount ?? 0;

              const refPayId = `pay_ref_ai_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
              tx.set(wsRef.collection('payments').doc(refPayId), {
                id: refPayId,
                workspaceId,
                companyId,
                paymentId: targetPaymentId || webhookId,
                webhookId,
                kind: 'refund',
                addonType: 'ai_credits',
                purchaserUid: precomputedAiRefundResult?.purchaserUid || ownerId,
                tier: normalizeLegacyOrTierPlan(wsData.plan),
                planName: 'AI Request Pack (Refunded)',
                amountCents: Math.max(
                  0,
                  Math.round(
                    Number(
                      payload.data?.refund_amount ??
                        payload.data?.refunded_amount ??
                        payload.data?.total_amount ??
                        0
                    ) || 0
                  )
                ),
                currency: String(payload.data?.currency || 'USD').slice(0, 10),
                status: 'refunded',
                seatsGranted: 0,
                extraSeatsGranted: 0,
                requestsReversed: reversedCredits,
                requestsAlreadyUsed: alreadyUsedCredits,
                daysGranted: 0,
                refundedAt: Timestamp.fromDate(now),
                createdAt: FieldValue.serverTimestamp(),
              });
            } else {
              let matchedPassTier: WorkspacePlanId = normalizeLegacyOrTierPlan(wsData.plan);
              let matchedPassExpiresAt: Date | null = coerceDateOrNull(wsData.licenseExpiresAt);

              for (const item of rawEntitlements) {
                if (item.kind === 'extra_seats') continue;
                const itemPaymentId = String(item.paymentId || '').trim();
                if (explicitPaymentId && itemPaymentId === explicitPaymentId) {
                  item.status = 'refunded';
                  item.refundedAt = now;
                  if (item.kind === 'pass') {
                    matchedPassTier = normalizeLegacyOrTierPlan(item.planKey);
                    matchedPassExpiresAt = coerceDateOrNull(item.expiresAt);
                  }
                } else if (
                  !explicitPaymentId &&
                  stateBefore.activePass &&
                  (item.entitlementId || item.id) === stateBefore.activePass.entitlementId
                ) {
                  item.status = 'refunded';
                  item.refundedAt = now;
                  matchedPassTier = stateBefore.activePass.planKey;
                  matchedPassExpiresAt = stateBefore.activePass.expiresAt;
                }
              }

              syncEntitlementsInTransaction({
                tx,
                db,
                wsRef,
                wsData,
                rawEntitlements,
                membersSnap,
                now,
              });

              let resolvedRefundCents = Math.max(0, Math.round(Number(payload.data?.total_amount) || 0));
              let updatedOriginalPayment = false;
              if (targetPaymentId && preloadedPaysSnap) {
                for (const pDoc of preloadedPaysSnap.docs) {
                  const pData = pDoc.data() || {};
                  if (pData.kind !== 'refund' && pData.status === 'succeeded') {
                    const amt = Math.max(0, Math.round(Number(pData.amountCents) || 0));
                    if (amt > 0 && resolvedRefundCents === 0) {
                      resolvedRefundCents = amt;
                    }
                    tx.update(pDoc.ref, {
                      status: 'refunded',
                      refundStatus: 'refunded',
                      refundedAt: Timestamp.fromDate(now),
                    });
                    updatedOriginalPayment = true;
                  }
                }
              }

              if (!updatedOriginalPayment) {
                const refundedPlanCfg =
                  matchedPassTier !== 'unactivated' ? getServerPlanConfig(matchedPassTier) : null;
                const paymentDocId = `pay_ref_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
                tx.set(wsRef.collection('payments').doc(paymentDocId), {
                  id: paymentDocId,
                  workspaceId,
                  companyId,
                  paymentId: targetPaymentId || webhookId,
                  webhookId,
                  kind: 'refund',
                  addonType: 'plan',
                  tier: matchedPassTier,
                  planName: `${refundedPlanCfg?.name || matchedPassTier} (Refunded)`,
                  amountCents: resolvedRefundCents,
                  currency: String(payload.data?.currency || 'USD').slice(0, 10),
                  status: 'refunded',
                  seatsGranted: 0,
                  extraSeatsGranted: 0,
                  daysGranted: 0,
                  expiresAt: matchedPassExpiresAt ? Timestamp.fromDate(matchedPassExpiresAt) : null,
                  refundedAt: Timestamp.fromDate(now),
                  createdAt: FieldValue.serverTimestamp(),
                });
              }
            }
          }

          return { duplicate: false, workspaceId, aiHandled: true };
        });

        return result;
      } catch (err) {
        mapAdminSdkError(err);
      }
    },

    async refundWorkspacePlan({
      workspaceId,
      callerUid,
      callerEmail,
      callerName,
      dodoApiKey,
      dodoBaseUrl,
      dodoFetch,
      paymentId: requestedPaymentId,
      entitlementId: requestedEntitlementId,
      now = new Date(),
    }) {
      try {
        const db = getAdminFirestore();
        const wsRef = db.collection('workspaces').doc(workspaceId);
        const [wsSnap, entitlementsSnap] = await Promise.all([
          wsRef.get(),
          wsRef.collection('entitlements').get(),
        ]);
        if (!wsSnap.exists) {
          throw new BillingHttpError(404, 'Workspace not found.');
        }
        const wsData = wsSnap.data() || {};
        const ownerId = String(wsData.ownerId || '');
        const memberSnap = await wsRef.collection('members').doc(callerUid).get();
        const memberData = memberSnap.exists ? memberSnap.data() : null;
        if (memberData?.role === 'company_staff') {
          throw new BillingHttpError(403, 'Forbidden: only Company Admins can request a refund.');
        }
        const isAdminMember =
          memberData?.status === 'active' && memberData?.role === 'company_admin';
        if (ownerId !== callerUid && !isAdminMember) {
          throw new BillingHttpError(403, 'Forbidden: only the Company Admin can request a refund.');
        }

        const rawEntitlements = loadEntitlementInputsFromSnap(entitlementsSnap, wsData, now);
        const stateBefore = recalculateEntitlementsPure(rawEntitlements, now);

        const cleanEntId = requestedEntitlementId?.trim() || '';
        const cleanPayId = requestedPaymentId?.trim() || '';

        let targetEnt: NormalizedEntitlement | undefined;
        if (cleanEntId || cleanPayId) {
          const matching = stateBefore.entitlements.filter(
            (e) =>
              (cleanEntId && e.entitlementId === cleanEntId) ||
              (cleanPayId && e.paymentId === cleanPayId)
          );
          if (matching.length === 0) {
            throw new BillingHttpError(404, 'Target purchase entitlement was not found.');
          }
          targetEnt = matching.find((e) => e.kind === 'pass') || matching[0];
        } else {
          if (wsData.licenseStatus !== 'active' || wsData.suspended === true) {
            throw new BillingHttpError(400, 'Workspace does not have an active refundable plan.');
          }
          if (stateBefore.activePass) {
            targetEnt = stateBefore.entitlements.find(
              (e) => e.entitlementId === stateBefore.activePass!.entitlementId
            );
          }
        }

        if (!targetEnt) {
          throw new BillingHttpError(400, 'Workspace does not have an active refundable plan.');
        }
        if (targetEnt.kind === 'extra_seats' || targetEnt.kind === 'admin_grant') {
          throw new BillingHttpError(
            403,
            '14-day self-serve refunds are only available for purchased Multi-Year (1–2 Year) passes.'
          );
        }
        if (targetEnt.status === 'refunded') {
          throw new BillingHttpError(409, 'This pass purchase has already been refunded.');
        }
        if (targetEnt.status !== 'active' && targetEnt.status !== 'scheduled') {
          throw new BillingHttpError(409, 'Only active or queued passes are eligible for a refund.');
        }
        if (
          targetEnt.billingCategory === 'monthly' ||
          targetEnt.planKey === 'custom' ||
          targetEnt.planKey === 'unactivated'
        ) {
          throw new BillingHttpError(
            403,
            '14-day self-serve refunds are only available for Multi-Year (1–2 Year) passes. The 30-Day Pass is non-refundable.'
          );
        }
        if (!targetEnt.paymentId || targetEnt.paymentId.startsWith('legacy_')) {
          throw new BillingHttpError(
            400,
            'No refundable Dodo payment ID is recorded for this pass.'
          );
        }

        const purchaseAnchor =
          targetEnt.createdAt.getTime() > 0 ? targetEnt.createdAt : targetEnt.startsAt;
        if (now.getTime() - purchaseAnchor.getTime() > SELF_SERVE_REFUND_WINDOW_MS) {
          throw new BillingHttpError(
            403,
            'The 14-day self-serve refund window for this Multi-Year pass has expired.'
          );
        }

        if (targetEnt.refundSuperseded) {
          throw new BillingHttpError(
            409,
            'Refund unavailable — superseded by newer pass.'
          );
        }

        const liveQueueOrder = [
          ...(stateBefore.activePass ? [stateBefore.activePass] : []),
          ...stateBefore.scheduledQueue,
        ];
        const topQueuePass =
          liveQueueOrder.length > 0 ? liveQueueOrder[liveQueueOrder.length - 1] : null;
        if (topQueuePass && targetEnt.entitlementId !== topQueuePass.entitlementId) {
          throw new BillingHttpError(
            409,
            'Refund unavailable while a newer pass is queued. Refund the newest queued pass first.'
          );
        }

        const targetPaymentId = targetEnt.paymentId;
        const targetEntitlementId = targetEnt.entitlementId;
        const refundOperationId = `refop_${targetEntitlementId}_${targetPaymentId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
        const entDocRef = wsRef.collection('entitlements').doc(targetEntitlementId);

        // Atomic TOCTOU lock: reserve refund_pending BEFORE calling Dodo's refund API
        await db.runTransaction(async (tx) => {
          const entSnap = await tx.get(entDocRef);
          const cur = entSnap.exists ? entSnap.data() || {} : {};
          if (cur.status === 'refunded' || cur.refundStatus === 'refunded') {
            throw new BillingHttpError(409, 'This pass purchase has already been refunded.');
          }
          if (cur.refundStatus === 'refund_pending' || cur.refundStatus === 'unknown') {
            throw new BillingHttpError(
              409,
              'A refund for this purchase is already being processed or reconciled. Please wait before trying again.'
            );
          }
          tx.set(
            entDocRef,
            {
              refundStatus: 'refund_pending',
              refundOperationId,
              refundRequestedAt: Timestamp.fromDate(now),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        });

        let resp: Response;
        try {
          resp = await dodoFetch(`${dodoBaseUrl}/refunds`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${dodoApiKey}`,
              'Content-Type': 'application/json',
              'Idempotency-Key': refundOperationId,
            },
            body: JSON.stringify({
              payment_id: targetPaymentId,
              reason: '14-day customer self-serve refund',
            }),
          });
        } catch (fetchErr) {
          // Network timeout or ambiguous failure: mark 'unknown' so we never double-refund
          await entDocRef
            .set(
              {
                refundStatus: 'unknown',
                refundLastError: redactSecretsForLog(fetchErr instanceof Error ? fetchErr.message : String(fetchErr)).slice(0, 200),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            )
            .catch(() => undefined);
          throw new BillingHttpError(
            502,
            'Your refund request is still being verified with our payment provider. Please wait before trying again so you are not refunded twice.'
          );
        }

        const refundJson = (await resp.json().catch(() => ({}))) as {
          refund_id?: string;
          id?: string;
          status?: string;
          message?: string;
          error?: string;
          detail?: string;
        };

        const dodoRefundStatus =
          typeof refundJson.status === 'string' ? refundJson.status.trim().toLowerCase() : '';
        const dodoRefundRejected =
          dodoRefundStatus === 'failed' ||
          dodoRefundStatus === 'rejected' ||
          dodoRefundStatus === 'cancelled';

        if (!resp.ok || dodoRefundRejected) {
          const isAmbiguous5xx = resp.status >= 500 && !dodoRefundRejected;
          await entDocRef
            .set(
              {
                refundStatus: isAmbiguous5xx ? 'unknown' : 'failed',
                refundLastError: `HTTP ${resp.status}`.slice(0, 120),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            )
            .catch(() => undefined);
          const fallbackMsg =
            resp.status === 429
              ? 'Dodo Payments rate limit reached (429). Please wait a moment and try again.'
              : isAmbiguous5xx
                ? 'Your refund status is still being verified with our payment provider. Please check back shortly.'
                : `Dodo Payments declined the refund request (HTTP ${resp.status}).`;
          const msg =
            refundJson.message || refundJson.error || refundJson.detail || fallbackMsg;
          throw new BillingHttpError(resp.status === 429 ? 429 : 502, String(msg).slice(0, 240));
        }

        const refundId =
          typeof refundJson.refund_id === 'string'
            ? refundJson.refund_id
            : typeof refundJson.id === 'string'
              ? refundJson.id
              : null;

        const txResult = await db.runTransaction(async (tx) => {
          const [txWsSnap, txEntSnap, txMembersSnap, matchedPays] = await Promise.all([
            tx.get(wsRef),
            tx.get(wsRef.collection('entitlements')),
            tx.get(wsRef.collection('members')),
            tx.get(wsRef.collection('payments').where('paymentId', '==', targetPaymentId).limit(10)),
          ]);

          const txWsData = txWsSnap.data() || {};
          const txEntitlements = loadEntitlementInputsFromSnap(txEntSnap, txWsData, now);

          // Surgical reversal: ONLY target pass; extra_seats are independent & pooled by remaining category passes
          for (const item of txEntitlements) {
            if (item.kind === 'extra_seats') continue;
            const id = String(item.entitlementId || item.id || '');
            const pId = String(item.paymentId || '').trim();
            if (id === targetEntitlementId || (pId && pId === targetPaymentId)) {
              item.status = 'refunded';
              item.refundedAt = now;
              item.refundId = refundId || '';
            }
          }

          const recalcAfter = syncEntitlementsInTransaction({
            tx,
            db,
            wsRef,
            wsData: txWsData,
            rawEntitlements: txEntitlements,
            membersSnap: txMembersSnap,
            now,
          });
          tx.set(
            entDocRef,
            {
              refundStatus: 'refunded',
              refundId: refundId || '',
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );

          let refundedAmountCents = targetEnt.amountCents || 0;
          let updatedOriginalPayment = false;
          for (const pDoc of matchedPays.docs) {
            const pData = pDoc.data() || {};
            if (pData.kind !== 'refund' && pData.status === 'succeeded') {
              const amt = Math.max(0, Math.round(Number(pData.amountCents) || 0));
              if (amt > 0) refundedAmountCents = amt;
              tx.update(pDoc.ref, {
                status: 'refunded',
                refundedAt: Timestamp.fromDate(now),
                refundId: refundId || '',
              });
              updatedOriginalPayment = true;
            }
          }
          if (!updatedOriginalPayment) {
            const planCfg =
              targetEnt.planKey !== 'unactivated'
                ? getServerPlanConfig(targetEnt.planKey)
                : null;
            if (refundedAmountCents === 0 && planCfg?.price) {
              refundedAmountCents = Math.max(0, Math.round(Number(planCfg.price) * 100));
            }

            const paymentDocId = `pay_ref_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
            tx.set(wsRef.collection('payments').doc(paymentDocId), {
              id: paymentDocId,
              workspaceId,
              companyId: String(txWsData.companyId || workspaceId),
              paymentId: targetPaymentId,
              entitlementId: targetEntitlementId,
              refundId: refundId || '',
              kind: 'refund',
              addonType: 'plan',
              billingCategory: targetEnt.billingCategory,
              tier: targetEnt.planKey,
              planName: `${planCfg?.name || targetEnt.planKey} (Self-Serve Refund)`,
              amountCents: refundedAmountCents,
              currency: 'USD',
              status: 'refunded',
              seatsGranted: 0,
              extraSeatsGranted: 0,
              daysGranted: 0,
              expiresAt: targetEnt.expiresAt ? Timestamp.fromDate(targetEnt.expiresAt) : null,
              refundedAt: Timestamp.fromDate(now),
              createdAt: FieldValue.serverTimestamp(),
            });
          }

          const auditRef = db.collection('master_audit_logs').doc();
          tx.set(auditRef, {
            actorUid: callerUid,
            actorEmail: callerEmail.trim().slice(0, 200) || 'admin@veylocrm.com',
            action: 'PLAN_REFUNDED',
            targetType: 'billing',
            targetId: workspaceId,
            workspaceId,
            summary: String(txWsData.name || workspaceId).slice(0, 200),
            metadata: sanitizeAuditMetadata({
              plan: targetEnt.planKey,
              entitlementId: targetEntitlementId,
              paymentId: targetPaymentId,
              refundId: refundId || '',
              remainingStatus: recalcAfter.effectiveStatus,
              restoredPlan: recalcAfter.activePass?.planName || 'none',
            }),
            createdAt: FieldValue.serverTimestamp(),
          });

          return recalcAfter;
        });

        return {
          ok: true,
          workspaceId,
          refundId,
          paymentId: targetPaymentId,
          entitlementId: targetEntitlementId,
          licenseStatus: txResult.effectiveStatus,
          planId: txResult.planId,
          planName: txResult.planName,
          baseSeats: txResult.baseSeats,
          extraSeats: txResult.extraSeats,
          activeEntitlementId: txResult.activeEntitlementId,
          queueRecalculated: true,
          restoredPlanName: txResult.activePass?.planName ?? null,
          queuedCount: txResult.scheduledQueue.length,
        };
      } catch (err) {
        mapAdminSdkError(err);
      }
    },

    async overrideWorkspacePass({
      workspaceId,
      entitlementId,
      callerUid,
      callerEmail,
      callerName,
      now = new Date(),
    }) {
      try {
        const db = getAdminFirestore();
        const wsRef = db.collection('workspaces').doc(workspaceId);

        return await db.runTransaction(async (tx) => {
          const [wsSnap, entitlementsSnap, membersSnap] = await Promise.all([
            tx.get(wsRef),
            tx.get(wsRef.collection('entitlements')),
            tx.get(wsRef.collection('members')),
          ]);
          if (!wsSnap.exists) {
            throw new BillingHttpError(404, 'Workspace not found.');
          }
          const wsData = wsSnap.data() || {};
          const ownerId = String(wsData.ownerId || '');
          const callerMemberSnap = await tx.get(wsRef.collection('members').doc(callerUid));
          const callerMember = callerMemberSnap.exists ? callerMemberSnap.data() : null;
          if (callerMember?.role === 'company_staff') {
            throw new BillingHttpError(403, 'Forbidden: only Company Admins can override passes.');
          }
          const isAdminMember =
            callerMember?.status === 'active' && callerMember?.role === 'company_admin';
          if (ownerId !== callerUid && !isAdminMember) {
            throw new BillingHttpError(403, 'Forbidden: only Company Admins can override passes.');
          }

          const rawEntitlements = loadEntitlementInputsFromSnap(entitlementsSnap, wsData, now);
          const beforeState = recalculateEntitlementsPure(rawEntitlements, now);
          const targetItem = rawEntitlements.find(
            (e) =>
              (e.entitlementId || e.id) === entitlementId &&
              (e.kind === 'pass' || e.kind === 'admin_grant')
          );
          if (!targetItem) {
            throw new BillingHttpError(404, 'Queued pass entitlement was not found.');
          }

          const targetNorm = beforeState.entitlements.find(
            (e) => e.entitlementId === entitlementId
          );
          if (!targetNorm || targetNorm.status !== 'scheduled') {
            throw new BillingHttpError(
              409,
              'Only a scheduled pass in your queue can be promoted immediately.'
            );
          }

          const liveQueueOrder = [
            ...(beforeState.activePass ? [beforeState.activePass] : []),
            ...beforeState.scheduledQueue,
          ];
          const targetIdx = liveQueueOrder.findIndex((p) => p.entitlementId === entitlementId);
          const passesAhead = targetIdx > 0 ? liveQueueOrder.slice(0, targetIdx) : [];
          const closedPassIds = new Set(passesAhead.map((p) => p.entitlementId));
          const overriddenEntitlementId =
            passesAhead[0]?.entitlementId ?? beforeState.activePass?.entitlementId ?? null;
          const closedEntitlementIds: string[] = [];
          const companyId = String(wsData.companyId || workspaceId);

          // 1) Close EVERY active or queued pass scheduled ahead of target pass (preserve category-pooled extra seats)
          for (const item of rawEntitlements) {
            const itemId = String(item.entitlementId || item.id || '');
            if (
              (item.kind === 'pass' || item.kind === 'admin_grant') &&
              closedPassIds.has(itemId)
            ) {
              item.status = 'overridden';
              item.overriddenAt = now;
              item.overriddenByEntitlementId = entitlementId;
              closedEntitlementIds.push(itemId);
            }
          }

          // 2) Record one 'Overridden' ledger row per closed pass in Payment & Pass History
          for (const closedPass of passesAhead) {
            const ovDocId = `pay_ov_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
            tx.set(wsRef.collection('payments').doc(ovDocId), {
              id: ovDocId,
              workspaceId,
              companyId,
              paymentId: closedPass.paymentId || closedPass.entitlementId,
              entitlementId: closedPass.entitlementId,
              overriddenByEntitlementId: entitlementId,
              kind: 'override',
              addonType: 'plan',
              billingCategory: closedPass.billingCategory,
              tier: closedPass.planKey,
              planName: `${closedPass.planName} (Overridden)`,
              amountCents: 0,
              currency: 'USD',
              status: 'overridden',
              seatsGranted: 0,
              extraSeatsGranted: 0,
              daysGranted: 0,
              reason: 'Replaced early via Activate Now (Override)',
              expiresAt: closedPass.expiresAt ? Timestamp.fromDate(closedPass.expiresAt) : null,
              createdAt: FieldValue.serverTimestamp(),
            });
          }

          const durationDays = Math.max(0, targetNorm.durationDays);
          const nextExpires =
            durationDays === 0 ? null : new Date(now.getTime() + durationDays * 86_400_000);
          const nextGrace = nextExpires
            ? new Date(nextExpires.getTime() + PASS_GRACE_PERIOD_MS)
            : null;

          // 3) Promote target pass to Active immediately; category extra seats pool onto it cleanly
          targetItem.startsAt = now;
          targetItem.expiresAt = nextExpires;
          targetItem.graceEndsAt = nextGrace;
          targetItem.status = 'active';

          const recalcAfter = syncEntitlementsInTransaction({
            tx,
            db,
            wsRef,
            wsData,
            rawEntitlements,
            membersSnap,
            now,
          });

          tx.set(db.collection('master_audit_logs').doc(), {
            actorUid: callerUid,
            actorEmail: callerEmail.trim().slice(0, 200) || 'admin@veylocrm.com',
            action: 'PASS_OVERRIDDEN',
            targetType: 'billing',
            targetId: workspaceId,
            workspaceId,
            summary: `Promoted ${recalcAfter.planName} immediately`,
            metadata: sanitizeAuditMetadata({
              activatedEntitlementId: entitlementId,
              overriddenEntitlementId: overriddenEntitlementId || 'none',
              closedCount: closedEntitlementIds.length,
              planId: recalcAfter.planId,
              baseSeats: recalcAfter.baseSeats,
              extraSeats: recalcAfter.extraSeats,
            }),
            createdAt: FieldValue.serverTimestamp(),
          });

          return {
            ok: true,
            workspaceId,
            activatedEntitlementId: entitlementId,
            overriddenEntitlementId,
            closedCount: passesAhead.length,
            closedEntitlementIds,
            planId: recalcAfter.planId,
            planName: recalcAfter.planName,
            baseSeats: recalcAfter.baseSeats,
            extraSeats: recalcAfter.extraSeats,
            licenseExpiresAt: recalcAfter.expiresAt ? recalcAfter.expiresAt.toISOString() : null,
            graceEndsAt: recalcAfter.graceEndsAt ? recalcAfter.graceEndsAt.toISOString() : null,
          };
        });
      } catch (err) {
        mapAdminSdkError(err);
      }
    },

    async cancelQueuedEntitlement({
      workspaceId,
      entitlementId,
      actorUid,
      actorEmail,
      actorName,
      reason,
      now = new Date(),
    }) {
      try {
        const db = getAdminFirestore();
        const wsRef = db.collection('workspaces').doc(workspaceId);
        return await db.runTransaction(async (tx) => {
          const [wsSnap, entitlementsSnap, membersSnap] = await Promise.all([
            tx.get(wsRef),
            tx.get(wsRef.collection('entitlements')),
            tx.get(wsRef.collection('members')),
          ]);
          if (!wsSnap.exists) {
            throw new BillingHttpError(404, 'Workspace not found.');
          }
          const wsData = wsSnap.data() || {};
          const rawEntitlements = loadEntitlementInputsFromSnap(entitlementsSnap, wsData, now);
          const beforeState = recalculateEntitlementsPure(rawEntitlements, now);

          const targetItem = rawEntitlements.find(
            (e) =>
              (e.entitlementId || e.id) === entitlementId &&
              (e.kind === 'pass' || e.kind === 'admin_grant')
          );
          if (!targetItem) {
            throw new BillingHttpError(404, 'Queued pass entitlement was not found.');
          }

          const targetNorm = beforeState.entitlements.find(
            (e) => e.entitlementId === entitlementId
          );
          if (!targetNorm || targetNorm.status !== 'scheduled') {
            throw new BillingHttpError(
              409,
              'Only a queued (scheduled) pass can be cancelled without affecting the active pass.'
            );
          }

          const cleanReason =
            typeof reason === 'string' && reason.trim()
              ? reason.trim().slice(0, 300)
              : 'Cancelled by Master Admin';

          targetItem.status = 'cancelled';
          targetItem.overriddenAt = now;
          targetItem.reason = cleanReason;

          const recalcAfter = syncEntitlementsInTransaction({
            tx,
            db,
            wsRef,
            wsData,
            rawEntitlements,
            membersSnap,
            now,
          });

          const cleanActorEmail = actorEmail.trim().slice(0, 200) || 'master@veylocrm.com';
          const cleanActorName = actorName.trim().slice(0, 120) || 'Master Admin';

          tx.set(db.collection('master_audit_logs').doc(), {
            actorUid,
            actorEmail: cleanActorEmail,
            actorName: cleanActorName,
            targetUid: String(wsData.ownerUid || wsData.ownerId || workspaceId),
            targetWorkspaceId: workspaceId,
            action: 'MASTER_PACK_CANCELLED',
            reason: cleanReason,
            before: {
              entitlementId,
              planKey: targetNorm.planKey,
              status: 'scheduled',
            },
            after: {
              entitlementId,
              status: 'cancelled',
              scheduledRemaining: recalcAfter.scheduledQueue.length,
            },
            createdAt: FieldValue.serverTimestamp(),
          });

          return {
            ok: true,
            workspaceId,
            cancelledEntitlementId: entitlementId,
            planId: recalcAfter.planId,
            planName: recalcAfter.planName,
            baseSeats: recalcAfter.baseSeats,
            extraSeats: recalcAfter.extraSeats,
            licenseExpiresAt: recalcAfter.expiresAt ? recalcAfter.expiresAt.toISOString() : null,
            scheduledCount: recalcAfter.scheduledQueue.length,
          };
        });
      } catch (err) {
        mapAdminSdkError(err);
      }
    },

    async recalculateWorkspaceEntitlements({ workspaceId, callerUid, now = new Date() }) {
      try {
        const db = getAdminFirestore();
        const wsRef = db.collection('workspaces').doc(workspaceId);
        return await db.runTransaction(async (tx) => {
          const [wsSnap, entitlementsSnap, membersSnap] = await Promise.all([
            tx.get(wsRef),
            tx.get(wsRef.collection('entitlements')),
            tx.get(wsRef.collection('members')),
          ]);
          if (!wsSnap.exists) {
            throw new BillingHttpError(404, 'Workspace not found.');
          }
          const wsData = wsSnap.data() || {};
          if (callerUid) {
            const ownerId = String(wsData.ownerId || '');
            const memberSnap = await tx.get(wsRef.collection('members').doc(callerUid));
            if (ownerId !== callerUid && !memberSnap.exists) {
              throw new BillingHttpError(403, 'Forbidden: not a member of this workspace.');
            }
          }
          const rawEntitlements = loadEntitlementInputsFromSnap(entitlementsSnap, wsData, now);
          if (rawEntitlements.length === 0) {
            const fallbackStatus: WorkspaceLicenseStatus =
              wsData.suspended === true
                ? 'suspended'
                : wsData.licenseStatus === 'refunded'
                  ? 'refunded'
                  : wsData.licenseStatus === 'expired'
                    ? 'expired'
                    : 'unactivated';
            const fallbackPlanId = normalizeLegacyOrTierPlan(wsData.plan);
            const fallbackBaseSeats = Math.max(0, Number(wsData.baseSeats) || 0);
            const fallbackExtraSeats = Math.max(0, Number(wsData.extraSeats) || 0);
            return {
              ok: true,
              workspaceId,
              licenseStatus: fallbackStatus,
              planId: fallbackPlanId,
              baseSeats: fallbackBaseSeats,
              extraSeats: fallbackExtraSeats,
              activeEntitlementId: null,
              scheduledCount: 0,
              workspace: {
                id: workspaceId,
                plan: fallbackPlanId,
                licenseStatus: fallbackStatus,
                suspended: Boolean(wsData.suspended),
                baseSeats: fallbackBaseSeats,
                extraSeats: fallbackExtraSeats,
                licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt)?.toISOString() ?? null,
                licenseGraceEndsAt:
                  coerceDateOrNull(wsData.licenseGraceEndsAt)?.toISOString() ?? null,
                activeEntitlementId: null,
                activatedAt: coerceDateOrNull(wsData.activatedAt)?.toISOString() ?? null,
                lastPaymentId:
                  typeof wsData.lastPaymentId === 'string' ? wsData.lastPaymentId : null,
              },
              entitlements: [],
            };
          }

          const recalc = syncEntitlementsInTransaction({
            tx,
            db,
            wsRef,
            wsData,
            rawEntitlements,
            membersSnap,
            now,
          });

          const isActiveNow = recalc.effectiveStatus === 'active' && recalc.activePass !== null;
          const resolvedPlanId = isActiveNow
            ? recalc.planId
            : recalc.activePass?.planKey ?? normalizeLegacyOrTierPlan(wsData.plan);

          return {
            ok: true,
            workspaceId,
            licenseStatus: recalc.effectiveStatus,
            planId: recalc.planId,
            baseSeats: recalc.baseSeats,
            extraSeats: recalc.extraSeats,
            activeEntitlementId: recalc.activeEntitlementId,
            scheduledCount: recalc.scheduledQueue.length,
            workspace: {
              id: workspaceId,
              plan: resolvedPlanId,
              licenseStatus:
                wsData.suspended === true ? 'suspended' : recalc.effectiveStatus,
              suspended: Boolean(wsData.suspended),
              baseSeats: isActiveNow ? recalc.baseSeats : 0,
              extraSeats: isActiveNow ? recalc.extraSeats : 0,
              licenseExpiresAt: recalc.expiresAt ? recalc.expiresAt.toISOString() : null,
              licenseGraceEndsAt: recalc.graceEndsAt ? recalc.graceEndsAt.toISOString() : null,
              activeEntitlementId: recalc.activeEntitlementId,
              activatedAt: recalc.activatedAt ? recalc.activatedAt.toISOString() : null,
              lastPaymentId: recalc.lastPaymentId ?? null,
            },
            entitlements: recalc.entitlements.map((ent) => ({
              id: ent.entitlementId,
              entitlementId: ent.entitlementId,
              paymentId: ent.paymentId,
              kind: ent.kind,
              planKey: ent.planKey,
              planName: ent.planName,
              billingCategory: ent.billingCategory,
              seats: ent.seats,
              durationDays: ent.durationDays,
              startsAt: ent.startsAt.toISOString(),
              expiresAt: ent.expiresAt ? ent.expiresAt.toISOString() : null,
              graceEndsAt: ent.graceEndsAt ? ent.graceEndsAt.toISOString() : null,
              status: ent.status,
              refundSuperseded: ent.refundSuperseded,
              linkedPassEntitlementId: ent.linkedPassEntitlementId,
            })),
          };
        });
      } catch (err) {
        mapAdminSdkError(err);
      }
    },

    async createStaffInvite({ workspaceId, email, invitedByUid, invitedByEmail, now = new Date() }) {
      try {
        const db = getAdminFirestore();
        const wsRef = db.collection('workspaces').doc(workspaceId);
        const cleanEmail = email.trim().toLowerCase().slice(0, 200);
        const inviteId = `inv_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const code = generateSecureInviteCode();
        const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

        return await db.runTransaction(async (tx) => {
          const [wsSnap, entitlementsSnap] = await Promise.all([
            tx.get(wsRef),
            tx.get(wsRef.collection('entitlements')),
          ]);
          if (!wsSnap.exists) {
            throw new BillingHttpError(404, 'Workspace not found.');
          }
          const wsData = wsSnap.data() || {};
          const ownerId = String(wsData.ownerId || '');
          const companyId = String(wsData.companyId || workspaceId);

          const callerMemberSnap = await tx.get(wsRef.collection('members').doc(invitedByUid));
          const callerMemberData = callerMemberSnap.exists ? callerMemberSnap.data() : null;
          if (callerMemberData?.role === 'company_staff') {
            throw new BillingHttpError(403, 'Only Company Admins can invite staff.');
          }
          const isAdminMember =
            callerMemberData?.status === 'active' && callerMemberData?.role === 'company_admin';
          if (ownerId !== invitedByUid && !isAdminMember) {
            throw new BillingHttpError(403, 'Only Company Admins can generate staff invites.');
          }

          const membersSnap = await tx.get(wsRef.collection('members'));
          let activeStaffCount = 0;
          const ownerEmailLower = String(wsData.ownerEmail || '').trim().toLowerCase();
          if (ownerEmailLower && ownerEmailLower === cleanEmail) {
            throw new BillingHttpError(
              409,
              'This email is already the Company Owner of this workspace.'
            );
          }
          for (const docSnap of membersSnap.docs) {
            const m = docSnap.data();
            const mEmail = String(m.email || '').trim().toLowerCase();
            if (mEmail && mEmail === cleanEmail && m.status === 'active') {
              throw new BillingHttpError(
                409,
                `${cleanEmail} is already an active member of this workspace.`
              );
            }
            if (
              m.status === 'active' &&
              m.role === 'company_staff' &&
              docSnap.id !== ownerId &&
              m.uid !== ownerId
            ) {
              activeStaffCount += 1;
            }
          }

          const invitesSnap = await tx.get(wsRef.collection('inviteCodes'));
          let unredeemedInvitesCount = 0;
          for (const invDoc of invitesSnap.docs) {
            const inv = invDoc.data();
            const invExpiry = coerceDateOrNull(inv.expiresAt);
            const isLivePending =
              inv.status === 'pending' && (!invExpiry || invExpiry.getTime() > now.getTime());
            if (isLivePending) {
              if (String(inv.email || '').trim().toLowerCase() === cleanEmail) {
                throw new BillingHttpError(
                  409,
                  `A pending invitation already exists for ${cleanEmail}.`
                );
              }
              unredeemedInvitesCount += 1;
            }
          }

          const rawEntitlements = loadEntitlementInputsFromSnap(entitlementsSnap, wsData, now);
          const summary = computeWorkspaceBillingSummary(
            {
              plan: wsData.plan,
              licenseStatus: wsData.licenseStatus,
              baseSeats: wsData.baseSeats,
              extraSeats: wsData.extraSeats,
              licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt),
              licenseGraceEndsAt: coerceDateOrNull(wsData.licenseGraceEndsAt),
              suspended: wsData.suspended,
            },
            activeStaffCount,
            unredeemedInvitesCount,
            now,
            undefined,
            rawEntitlements.length > 0 ? rawEntitlements : undefined
          );

          if (!summary.isPlanActive) {
            throw new BillingHttpError(
              403,
              'Activate or renew your workspace plan before inviting staff members.'
            );
          }

          if (activeStaffCount + unredeemedInvitesCount >= summary.totalAllowedStaff) {
            const excessSuffix =
              summary.excessSeatsCount > 0
                ? ` You currently have ${summary.excessSeatsCount} excess seat${summary.excessSeatsCount === 1 ? '' : 's'} above the active plan limit.`
                : '';
            throw new BillingHttpError(
              403,
              `Seat Limit Reached (${activeStaffCount} active + ${unredeemedInvitesCount} pending / ${summary.totalAllowedStaff} staff invites allowed).${excessSuffix} Upgrade your plan or add extra staff seats.`
            );
          }

          const invitePayload = {
            code,
            email: cleanEmail,
            companyId,
            systemRole: 'company_staff' as const,
            status: 'pending' as const,
            invitedByUid,
            invitedByEmail: invitedByEmail.trim().toLowerCase().slice(0, 200),
            expiresAt: Timestamp.fromDate(expiresAt),
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          };

          tx.set(wsRef.collection('inviteCodes').doc(inviteId), invitePayload);
          tx.set(db.collection('invite_directory').doc(code), {
            inviteDocId: inviteId,
            code,
            workspaceId,
            companyId,
            email: cleanEmail,
            systemRole: 'company_staff',
            status: 'pending',
            invitedByUid,
            invitedByEmail: invitedByEmail.trim().toLowerCase().slice(0, 200),
            expiresAt: Timestamp.fromDate(expiresAt),
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });

          return {
            id: inviteId,
            code,
            email: cleanEmail,
            companyId,
            systemRole: 'company_staff',
            status: 'pending',
            invitedByUid,
            invitedByEmail: invitedByEmail.trim().toLowerCase().slice(0, 200),
            expiresAt: expiresAt.toISOString(),
            createdAt: now.toISOString(),
            updatedAt: now.toISOString(),
          };
        });
      } catch (err) {
        mapAdminSdkError(err);
      }
    },

    async redeemStaffInvite({
      workspaceId,
      code,
      callerUid,
      callerEmail,
      callerName,
      now = new Date(),
    }) {
      try {
        const db = getAdminFirestore();
        const normalizedCode = code.trim().toUpperCase();
        const cleanEmail = callerEmail.trim().toLowerCase();
        const wsRef = db.collection('workspaces').doc(workspaceId);
        const dirRef = db.collection('invite_directory').doc(normalizedCode);

        return await db.runTransaction(async (tx) => {
          const [wsSnap, entitlementsSnap] = await Promise.all([
            tx.get(wsRef),
            tx.get(wsRef.collection('entitlements')),
          ]);
          if (!wsSnap.exists) {
            throw new BillingHttpError(404, 'Target workspace not found.');
          }
          const wsData = wsSnap.data() || {};
          if (wsData.suspended === true || wsData.licenseStatus === 'suspended') {
            throw new BillingHttpError(403, 'Forbidden: target workspace is suspended.');
          }

          const dirSnap = await tx.get(dirRef);
          if (!dirSnap.exists) {
            throw new BillingHttpError(404, 'Invite code not found or expired.');
          }
          const invData = dirSnap.data() || {};
          if (String(invData.workspaceId || '') !== workspaceId) {
            throw new BillingHttpError(403, 'Invite code does not belong to this workspace.');
          }
          if (String(invData.email || '').trim().toLowerCase() !== cleanEmail) {
            throw new BillingHttpError(
              403,
              `This invite belongs to ${String(invData.email || 'another email')}. Sign in with that verified email.`
            );
          }

          const memberRef = wsRef.collection('members').doc(callerUid);
          const existingMemberSnap = await tx.get(memberRef);
          const existingMember = existingMemberSnap.exists ? existingMemberSnap.data() : null;
          if (existingMember?.status === 'active' && existingMember?.role === 'company_staff') {
            return {
              ok: true,
              workspaceId,
              code: normalizedCode,
              role: 'company_staff',
              redeemedByUid: callerUid,
            };
          }

          if (invData.status !== 'pending') {
            throw new BillingHttpError(409, 'This invite code has already been redeemed or revoked.');
          }
          const expiresAt = coerceDateOrNull(invData.expiresAt);
          if (expiresAt && expiresAt.getTime() <= now.getTime()) {
            throw new BillingHttpError(410, 'This invite link has expired. Request a fresh invite.');
          }

          const ownerId = String(wsData.ownerId || '');
          const membersSnap = await tx.get(wsRef.collection('members'));
          let activeStaffCount = 0;
          for (const docSnap of membersSnap.docs) {
            const m = docSnap.data();
            if (
              m.status === 'active' &&
              m.role === 'company_staff' &&
              docSnap.id !== ownerId &&
              m.uid !== ownerId
            ) {
              activeStaffCount += 1;
            }
          }

          const rawEntitlements = loadEntitlementInputsFromSnap(entitlementsSnap, wsData, now);
          const summary = computeWorkspaceBillingSummary(
            {
              plan: wsData.plan,
              licenseStatus: wsData.licenseStatus,
              baseSeats: wsData.baseSeats,
              extraSeats: wsData.extraSeats,
              licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt),
              licenseGraceEndsAt: coerceDateOrNull(wsData.licenseGraceEndsAt),
              suspended: wsData.suspended,
            },
            activeStaffCount,
            0,
            now,
            undefined,
            rawEntitlements.length > 0 ? rawEntitlements : undefined
          );

          if (!summary.isPlanActive) {
            throw new BillingHttpError(
              403,
              'This workspace subscription is inactive or expired. Ask your Company Admin to activate it.'
            );
          }

          if (activeStaffCount >= summary.totalAllowedStaff) {
            throw new BillingHttpError(
              403,
              'Seat Limit Reached: Ask your Company Admin to upgrade the workspace plan or add extra staff seats.'
            );
          }

          const companyId = String(invData.companyId || wsData.companyId || workspaceId);
          const inviteDocId = String(invData.inviteDocId || '');
          const wsLabel = String(wsData.name || 'Team Workspace').slice(0, 120);

          tx.update(dirRef, {
            status: 'accepted',
            acceptedByUid: callerUid,
            updatedAt: FieldValue.serverTimestamp(),
          });
          if (inviteDocId) {
            tx.update(wsRef.collection('inviteCodes').doc(inviteDocId), {
              status: 'accepted',
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
          tx.set(memberRef, {
            uid: callerUid,
            email: cleanEmail,
            displayName: callerName.trim().slice(0, 120) || cleanEmail.split('@')[0],
            workspaceId,
            companyId,
            role: 'company_staff',
            status: 'active',
            seatAccessState: 'active',
            expiresAt: summary.expiresAt ? Timestamp.fromDate(summary.expiresAt) : null,
            revokedAt: null,
            inviteCode: normalizedCode,
            createdAt: existingMemberSnap.exists ? existingMember?.createdAt || FieldValue.serverTimestamp() : FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          const pointerRef = db.collection('user_memberships').doc(callerUid);
          tx.set(
            pointerRef,
            {
              uid: callerUid,
              workspaceId,
              companyId,
              workspaceName: wsLabel,
              role: 'company_staff',
              status: 'active',
              inviteCode: normalizedCode,
              updatedAt: FieldValue.serverTimestamp(),
              createdAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );

          return {
            ok: true,
            workspaceId,
            code: normalizedCode,
            role: 'company_staff',
            redeemedByUid: callerUid,
          };
        });
      } catch (err) {
        mapAdminSdkError(err);
      }
    },

    async redeemLicenseKey({ workspaceId, licenseKey, callerUid, now = new Date() }) {
      try {
        const db = getAdminFirestore();
        const normalizedKey = licenseKey.trim().toUpperCase();
        const wsRef = db.collection('workspaces').doc(workspaceId);

        return await db.runTransaction(async (tx) => {
          const wsSnap = await tx.get(wsRef);
          if (!wsSnap.exists) {
            throw new BillingHttpError(404, 'Workspace not found.');
          }
          const wsData = wsSnap.data() || {};
          const ownerId = String(wsData.ownerId || '');
          const memberSnap = await tx.get(wsRef.collection('members').doc(callerUid));
          const memberData = memberSnap.exists ? memberSnap.data() : null;
          if (memberData?.role === 'company_staff') {
            throw new BillingHttpError(403, 'Only Company Admins can redeem license keys.');
          }
          const isAdminMember =
            memberData?.status === 'active' && memberData?.role === 'company_admin';
          if (ownerId !== callerUid && !isAdminMember) {
            throw new BillingHttpError(403, 'Only the Company Admin can redeem a license key.');
          }

          const licenseQuery = db
            .collection('licenses')
            .where('licenseKey', '==', normalizedKey)
            .limit(1);
          const [licSnap, membersSnap, entitlementsSnap] = await Promise.all([
            tx.get(licenseQuery),
            tx.get(wsRef.collection('members')),
            tx.get(wsRef.collection('entitlements')),
          ]);
          if (licSnap.empty) {
            throw new BillingHttpError(404, 'Invalid license key. Check the key and try again.');
          }
          const licDoc = licSnap.docs[0];
          const licData = licDoc.data() || {};
          if (licData.status !== 'active') {
            throw new BillingHttpError(403, 'This license key has been suspended or revoked.');
          }
          if (
            licData.redeemedByWorkspaceId &&
            String(licData.redeemedByWorkspaceId) !== workspaceId
          ) {
            throw new BillingHttpError(409, 'This license key has already been redeemed by another workspace.');
          }

          let mappedPlan = normalizeLegacyOrTierPlan(licData.plan);
          if (mappedPlan === 'unactivated') {
            mappedPlan = 'starter';
          }
          const planCfg = getServerPlanConfig(mappedPlan as BillingTierId);
          const baseSeats = Math.max(
            1,
            Number(licData.seatsLimit) || planCfg?.seats || 3
          );
          const durationDays = Math.max(
            0,
            Number(licData.durationDays ?? planCfg?.durationDays ?? 0) || 0
          );

          const rawEntitlements = loadEntitlementInputsFromSnap(entitlementsSnap, wsData, now);
          const stateBefore = recalculateEntitlementsPure(rawEntitlements, now);
          const tail =
            stateBefore.scheduledQueue[stateBefore.scheduledQueue.length - 1] ||
            stateBefore.activePass;
          const startsAt = tail
            ? new Date(Math.max(now.getTime(), tail.expiresAt ? tail.expiresAt.getTime() : now.getTime()))
            : now;
          const expiresDate =
            durationDays === 0 ? null : new Date(startsAt.getTime() + durationDays * 86_400_000);
          const graceEndsDate = expiresDate
            ? new Date(expiresDate.getTime() + PASS_GRACE_PERIOD_MS)
            : null;
          const billingCategory = resolveEntitlementBillingCategory({
            planKey: mappedPlan,
            durationDays,
          });
          const licEntitlementId = `ent_lic_${now.getTime()}_${crypto.randomBytes(3).toString('hex')}`;

          rawEntitlements.push({
            id: licEntitlementId,
            entitlementId: licEntitlementId,
            paymentId: normalizedKey.slice(0, 64),
            kind: 'pass',
            planKey: mappedPlan,
            planName: planCfg?.name || mappedPlan,
            billingCategory,
            seats: baseSeats,
            durationDays,
            startsAt,
            expiresAt: expiresDate,
            graceEndsAt: graceEndsDate,
            status: stateBefore.activePass ? 'scheduled' : 'active',
            amountCents: 0,
            createdAt: now,
          });

          const recalcAfter = syncEntitlementsInTransaction({
            tx,
            db,
            wsRef,
            wsData,
            rawEntitlements,
            membersSnap,
            now,
          });

          tx.update(wsRef, {
            activatedLicenseKey: normalizedKey.slice(0, 64),
          });

          const expiresTs = expiresDate ? Timestamp.fromDate(expiresDate) : null;
          const paymentDocId = `pay_lic_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          tx.set(wsRef.collection('payments').doc(paymentDocId), {
            id: paymentDocId,
            workspaceId,
            companyId: String(wsData.companyId || workspaceId),
            paymentId: normalizedKey.slice(0, 64),
            entitlementId: licEntitlementId,
            kind: 'license',
            addonType: 'license_key',
            billingCategory,
            tier: mappedPlan,
            planName: `${planCfg?.name || mappedPlan} (License Key)`,
            amountCents: 0,
            currency: 'USD',
            status: 'succeeded',
            seatsGranted: baseSeats,
            extraSeatsGranted: 0,
            daysGranted: durationDays,
            expiresAt: expiresTs,
            createdAt: FieldValue.serverTimestamp(),
          });

          tx.set(db.collection('master_audit_logs').doc(), {
            actorUid: callerUid,
            actorEmail: String(wsData.ownerEmail || 'admin@veylocrm.com').slice(0, 200),
            action: 'PASS_ACTIVATED',
            targetType: 'billing',
            targetId: workspaceId,
            workspaceId,
            summary: `License Key Activated (${mappedPlan})`,
            metadata: sanitizeAuditMetadata({
              addonType: 'license_key',
              tier: mappedPlan,
              baseSeats,
              durationDays,
              entitlementId: licEntitlementId,
            }),
            createdAt: FieldValue.serverTimestamp(),
          });

          tx.update(licDoc.ref, {
            redeemedByWorkspaceId: workspaceId,
            redeemedAt: Timestamp.fromDate(now),
            updatedAt: FieldValue.serverTimestamp(),
          });

          return {
            ok: true,
            workspaceId,
            plan: recalcAfter.planId,
            licenseStatus: 'active',
            baseSeats: recalcAfter.baseSeats,
            licenseExpiresAt: recalcAfter.expiresAt ? recalcAfter.expiresAt.toISOString() : null,
          };
        });
      } catch (err) {
        mapAdminSdkError(err);
      }
    },

    async transferWorkspaceOwnership({
      workspaceId,
      callerUid,
      callerEmail,
      callerName,
      newOwnerUid,
    }) {
      try {
        if (!newOwnerUid || newOwnerUid === callerUid) {
          throw new BillingHttpError(400, 'Select an active Company Staff member other than yourself.');
        }
        const db = getAdminFirestore();
        const wsRef = db.collection('workspaces').doc(workspaceId);

        const txResult = await db.runTransaction(async (tx) => {
          const wsSnap = await tx.get(wsRef);
          if (!wsSnap.exists) {
            throw new BillingHttpError(404, 'Workspace not found.');
          }
          const wsData = wsSnap.data() || {};
          if (wsData.suspended === true) {
            throw new BillingHttpError(403, 'Workspace is suspended and cannot transfer ownership.');
          }

          const currentOwnerId = String(wsData.ownerId || '');
          const callerMemberRef = wsRef.collection('members').doc(callerUid);
          const targetMemberRef = wsRef.collection('members').doc(newOwnerUid);
          const [callerMemberSnap, targetMemberSnap] = await Promise.all([
            tx.get(callerMemberRef),
            tx.get(targetMemberRef),
          ]);

          const callerMember = callerMemberSnap.exists ? callerMemberSnap.data() : null;
          if (callerMember?.role === 'company_staff') {
            throw new BillingHttpError(403, 'Only the active Company Admin can transfer ownership.');
          }
          const isCallerAdminMember =
            callerMember?.status === 'active' && callerMember?.role === 'company_admin';
          if (currentOwnerId !== callerUid && !isCallerAdminMember) {
            throw new BillingHttpError(403, 'Only the current Company Admin can transfer ownership.');
          }

          if (!targetMemberSnap.exists) {
            throw new BillingHttpError(400, 'Selected member does not belong to this workspace.');
          }
          const targetMember = targetMemberSnap.data() || {};
          if (
            targetMember.role !== 'company_staff' ||
            targetMember.status !== 'active' ||
            Boolean(targetMember.revokedAt)
          ) {
            throw new BillingHttpError(
              400,
              'Target user must be an active Company Staff member of this workspace.'
            );
          }

          const newOwnerEmail = String(targetMember.email || '').trim().slice(0, 200);
          const newOwnerName = String(
            targetMember.displayName ||
              targetMember.name ||
              (newOwnerEmail ? newOwnerEmail.split('@')[0] : 'Workspace Owner')
          )
            .trim()
            .slice(0, 120);

          tx.update(wsRef, {
            ownerId: newOwnerUid,
            ownerUid: newOwnerUid,
            ownerEmail: newOwnerEmail,
            ownerName: newOwnerName,
            updatedAt: FieldValue.serverTimestamp(),
          });

          tx.set(
            targetMemberRef,
            {
              uid: newOwnerUid,
              workspaceId,
              companyId: workspaceId,
              role: 'company_admin',
              status: 'active',
              seatAccessState: 'active',
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );

          tx.set(
            callerMemberRef,
            {
              uid: callerUid,
              email: (callerEmail || String(wsData.ownerEmail || '')).trim().slice(0, 200),
              displayName: (callerName || String(wsData.ownerName || 'Previous Owner')).trim().slice(0, 120),
              workspaceId,
              companyId: workspaceId,
              role: 'company_staff',
              status: 'active',
              seatAccessState: 'active',
              ...(callerMemberSnap.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );

          tx.set(
            db.collection('user_memberships').doc(newOwnerUid),
            {
              uid: newOwnerUid,
              workspaceId,
              companyId: workspaceId,
              role: 'company_admin',
              status: 'active',
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );

          tx.set(
            db.collection('user_memberships').doc(callerUid),
            {
              uid: callerUid,
              workspaceId,
              companyId: workspaceId,
              role: 'company_staff',
              status: 'active',
              ...(callerMemberSnap.exists ? {} : { createdAt: FieldValue.serverTimestamp() }),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );

          tx.set(db.collection('master_audit_logs').doc(), {
            actorUid: callerUid,
            actorEmail: (callerEmail || String(wsData.ownerEmail || 'owner@veylocrm.com')).slice(0, 200),
            action: 'OWNERSHIP_TRANSFERRED',
            targetType: 'workspace',
            targetId: workspaceId,
            workspaceId,
            summary: `Ownership transferred to ${newOwnerName} (${newOwnerEmail})`,
            metadata: sanitizeAuditMetadata({
              previousOwnerUid: callerUid,
              newOwnerUid,
              newOwnerEmail,
            }),
            createdAt: FieldValue.serverTimestamp(),
          });

          return {
            ok: true as const,
            workspaceId,
            previousOwnerUid: callerUid,
            newOwnerUid,
            newOwnerEmail,
            newOwnerName,
          };
        });

        // Reconcile Auth custom claims & revoke refresh tokens so stale admin/staff privileges expire immediately
        try {
          const adminAuth = getFirebaseAdminAuth();
          const [newUserRec, oldUserRec] = await Promise.all([
            adminAuth.getUser(newOwnerUid).catch(() => null),
            adminAuth.getUser(callerUid).catch(() => null),
          ]);
          const tasks: Promise<unknown>[] = [];
          if (newUserRec) {
            const prevClaims = (newUserRec.customClaims || {}) as Record<string, unknown>;
            tasks.push(
              adminAuth.setCustomUserClaims(newOwnerUid, {
                ...prevClaims,
                role: 'company_admin',
                companyId: workspaceId,
                status: 'active',
              })
            );
            tasks.push(adminAuth.revokeRefreshTokens(newOwnerUid));
          }
          if (oldUserRec) {
            const prevClaims = (oldUserRec.customClaims || {}) as Record<string, unknown>;
            tasks.push(
              adminAuth.setCustomUserClaims(callerUid, {
                ...prevClaims,
                role: 'company_staff',
                companyId: workspaceId,
                status: 'active',
              })
            );
            tasks.push(adminAuth.revokeRefreshTokens(callerUid));
          }
          await Promise.allSettled(tasks);
        } catch (claimErr) {
          console.warn(
            '[transferOwnership] Failed to reconcile Auth custom claims:',
            redactSecretsForLog(claimErr instanceof Error ? claimErr.message : String(claimErr))
          );
        }

        return txResult;
      } catch (err) {
        mapAdminSdkError(err);
      }
    },
  };
}
