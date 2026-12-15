import crypto from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getFirebaseAdminFirestore } from './firebaseAdmin.ts';
import {
  BillingTierId,
  coerceDateOrNull,
  computeWorkspaceBillingSummary,
  getAllExtraSeatPackConfigs,
  getClientPlanCatalog,
  getServerPlanConfig,
  normalizeLegacyOrTierPlan,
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

export class BillingHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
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
}

export interface DodoWebhookPayload {
  type?: string;
  event_type?: string;
  data?: {
    metadata?: DodoWebhookMetadata;
    payment_id?: string;
    subscription_id?: string;
    total_amount?: number;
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
  activatedAt?: Date | null;
  lastPaymentId?: string;
  suspended?: boolean;
}

export interface RefundWorkspaceResult {
  ok: true;
  workspaceId: string;
  refundId: string | null;
  paymentId: string;
  licenseStatus: 'refunded';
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
  }) => Promise<{ duplicate: boolean; workspaceId?: string }>;
  refundWorkspacePlan: (params: {
    workspaceId: string;
    callerUid: string;
    callerEmail: string;
    callerName: string;
    dodoApiKey: string;
    dodoBaseUrl: string;
    dodoFetch: typeof fetch;
    now?: Date;
  }) => Promise<RefundWorkspaceResult>;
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
    }

    if (summary.totalDeleted > 0 || summary.removedFileLinksCount > 0 || summary.workspaceSeededCleared) {
      await wsRef.collection('auditLogs').doc().set({
        ownerId: params.actorUid || String(wsData.ownerId || params.workspaceId),
        actorEmail: (params.actorEmail || 'system@veylocrm.com').slice(0, 200),
        actorName: (params.actorName || 'Platform Operations').slice(0, 120),
        action: 'SETTINGS_UPDATED',
        entityType: 'workspace',
        entityId: params.workspaceId,
        entityName: 'Purged mock and seeded workspace records',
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

function resolvePackUsdCents(
  tier: string,
  addonType: string,
  metadata: DodoWebhookMetadata,
  rawTotalAmount: number
): number {
  const cleanTier = String(tier || '').trim().toLowerCase();
  const cleanAddon = String(addonType || '').trim().toLowerCase();

  if (cleanAddon === 'extra_seats') {
    const seats = Math.max(1, Math.floor(Number(metadata.extraSeatsToAdd ?? metadata.seatsToAdd) || 1));
    const cycle = String(metadata.billingCycle || 'multi-year').trim().toLowerCase();
    if (cycle === '30d' || cycle === 'monthly') {
      if (seats === 1) return 100;
      if (seats === 5) return 350;
      if (seats === 10) return 600;
      return seats * 100;
    } else {
      if (seats === 1) return 399;
      if (seats === 5) return 1499;
      if (seats === 10) return 2699;
      return seats * 399;
    }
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

function generateSecureInviteCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  const suffix = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  return `KST-${suffix}`;
}

export function createFirebaseBillingStore(): BillingPersistenceStore {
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
      try {
        const db = getAdminFirestore();
        const webhookRef = db.collection('processed_webhooks').doc(webhookId);
        const metadata = payload.data?.metadata || {};
        const workspaceId = String(metadata.workspaceId || '').trim();

        const result = await db.runTransaction(async (tx) => {
          const existingWebhook = await tx.get(webhookRef);
          if (existingWebhook.exists) {
            return { duplicate: true, workspaceId: workspaceId || undefined };
          }

          let wsSnap: FirebaseFirestore.DocumentSnapshot | null = null;
          let membersSnap: FirebaseFirestore.QuerySnapshot | null = null;
          const wsRef = workspaceId ? db.collection('workspaces').doc(workspaceId) : null;
          if (wsRef) {
            wsSnap = await tx.get(wsRef);
            if (wsSnap.exists) {
              membersSnap = await tx.get(wsRef.collection('members'));
            }
          }

          tx.set(webhookRef, {
            webhookId,
            eventType,
            workspaceId: workspaceId || '',
            processedAt: Timestamp.fromDate(now),
          });

          if (!wsRef || !wsSnap || !wsSnap.exists) {
            return { duplicate: false, workspaceId: workspaceId || undefined };
          }

          const wsData = wsSnap.data() || {};
          const ownerId = String(wsData.ownerId || workspaceId);
          const companyId = String(wsData.companyId || workspaceId);
          const normalizedEvent = eventType.trim().toLowerCase();
          const addonType = String(metadata.addonType || 'plan').trim().toLowerCase();

          if (normalizedEvent === 'payment.succeeded' || normalizedEvent === 'subscription.active') {
            if (addonType === 'extra_seats') {
              const seatsToAdd = Math.max(
                1,
                Math.floor(Number(metadata.extraSeatsToAdd ?? metadata.seatsToAdd) || 5)
              );
              const existingExtraSeats = Math.max(0, Number(wsData.extraSeats) || 0);
              const nextExtraSeats = existingExtraSeats + seatsToAdd;
              const paidCents = resolvePackUsdCents('custom', addonType, metadata, Number(payload.data?.total_amount) || 0);
              const updates: Record<string, unknown> = {
                extraSeats: nextExtraSeats,
                updatedAt: FieldValue.serverTimestamp(),
              };
              if (payload.data?.payment_id) {
                updates.lastPaymentId = String(payload.data.payment_id).slice(0, 160);
              }
              tx.update(wsRef, updates);

              if (membersSnap && wsData.licenseStatus === 'active') {
                const totalAllowedStaff = Math.max(0, Number(wsData.baseSeats) || 0) + nextExtraSeats;
                let activeStaffRunning = 0;
                const nonRevokedStaff = membersSnap.docs
                  .filter((d) => {
                    const m = d.data();
                    return m.role === 'company_staff' && d.id !== ownerId && m.uid !== ownerId && m.status !== 'revoked';
                  })
                  .sort((a, b) => (a.data().status === 'active' ? -1 : 1) - (b.data().status === 'active' ? -1 : 1));
                for (const mDoc of nonRevokedStaff) {
                  if (activeStaffRunning < totalAllowedStaff) {
                    activeStaffRunning += 1;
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

              const paymentDocId = `pay_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
              tx.set(wsRef.collection('payments').doc(paymentDocId), {
                id: paymentDocId,
                workspaceId,
                companyId,
                paymentId: String(payload.data?.payment_id || webhookId).slice(0, 160),
                webhookId,
                kind: 'extra_seats',
                addonType: 'extra_seats',
                tier: normalizeLegacyOrTierPlan(wsData.plan),
                planName: `Extra Staff Seats Add-On (+${seatsToAdd})`,
                amountCents: paidCents,
                currency: 'USD',
                status: 'succeeded',
                seatsGranted: seatsToAdd,
                extraSeatsGranted: seatsToAdd,
                daysGranted: 0,
                expiresAt: wsData.licenseExpiresAt ?? null,
                createdAt: FieldValue.serverTimestamp(),
              });

              tx.set(wsRef.collection('auditLogs').doc(), {
                ownerId,
                actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
                actorName: String(wsData.ownerName || 'Company Admin').slice(0, 120),
                action: 'PASS_ACTIVATED',
                entityType: 'billing',
                entityId: workspaceId,
                entityName: `Added +${seatsToAdd} Extra Staff Seats`,
                metadata: sanitizeAuditMetadata({
                  addonType: 'extra_seats',
                  seatsAdded: seatsToAdd,
                  totalExtraSeats: nextExtraSeats,
                }),
                createdAt: FieldValue.serverTimestamp(),
              });
            } else {
              const tier = normalizeLegacyOrTierPlan(metadata.tier);
              const targetTier: BillingTierId = tier === 'unactivated' ? 'starter' : tier;
              const serverPlan = getServerPlanConfig(targetTier);
              const existingBaseSeats = Math.max(0, Number(wsData.baseSeats) || 0);
              const incomingBaseSeats = Math.floor(Number(metadata.baseSeats) || serverPlan?.seats || 3);
              const baseSeats = Math.max(existingBaseSeats, incomingBaseSeats); // NEVER double seats across passes

              const extraSeatsToAdd = Math.max(
                0,
                Math.floor(Number(metadata.extraSeatsToAdd ?? metadata.seatsToAdd) || 0)
              );
              const defaultDays = serverPlan?.durationDays ?? 365;
              const durationDays = Math.max(
                0,
                Number(metadata.durationDays ?? defaultDays) || defaultDays
              );

              const existingExpiresAt = coerceDateOrNull(wsData.licenseExpiresAt);
              const baseStart =
                wsData.licenseStatus === 'active' && existingExpiresAt && existingExpiresAt.getTime() > now.getTime()
                  ? existingExpiresAt.getTime()
                  : now.getTime();
              const expiresAt =
                durationDays === 0
                  ? null
                  : Timestamp.fromDate(new Date(baseStart + durationDays * 86_400_000)); // Stack days (30 + 30 = 60d)

              const existingExtraSeats = Math.max(0, Number(wsData.extraSeats) || 0);
              const nextExtraSeats =
                extraSeatsToAdd > 0 ? existingExtraSeats + extraSeatsToAdd : existingExtraSeats;

              const paidCents = resolvePackUsdCents(targetTier, addonType, metadata, Number(payload.data?.total_amount) || 0);

              const updates: Record<string, unknown> = {
                licenseStatus: 'active',
                suspended: false,
                plan: targetTier,
                baseSeats,
                licenseExpiresAt: expiresAt,
                activatedAt: Timestamp.fromDate(now),
                updatedAt: FieldValue.serverTimestamp(),
              };
              if (extraSeatsToAdd > 0) {
                updates.extraSeats = nextExtraSeats;
              }
              if (payload.data?.payment_id) {
                updates.lastPaymentId = String(payload.data.payment_id).slice(0, 160);
              }
              if (payload.data?.subscription_id) {
                updates.dodoSubscriptionId = String(payload.data.subscription_id).slice(0, 160);
              }
              tx.update(wsRef, updates);

              if (membersSnap) {
                const totalAllowedStaff = baseSeats + nextExtraSeats;
                const nonRevokedStaff = membersSnap.docs
                  .filter((d) => {
                    const m = d.data();
                    return m.role === 'company_staff' && d.id !== ownerId && m.uid !== ownerId && m.status !== 'revoked';
                  })
                  .sort((a, b) => (a.data().status === 'active' ? -1 : 1) - (b.data().status === 'active' ? -1 : 1));
                let restoredCount = 0;
                for (const mDoc of nonRevokedStaff) {
                  if (restoredCount < totalAllowedStaff) {
                    restoredCount += 1;
                    tx.update(mDoc.ref, {
                      status: 'active',
                      seatAccessState: 'active',
                      expiresAt,
                      updatedAt: FieldValue.serverTimestamp(),
                    });
                    tx.set(
                      db.collection('user_memberships').doc(mDoc.id),
                      { status: 'active', updatedAt: FieldValue.serverTimestamp() },
                      { merge: true }
                    );
                  } else {
                    tx.update(mDoc.ref, {
                      seatAccessState: 'seat_locked',
                      expiresAt,
                      updatedAt: FieldValue.serverTimestamp(),
                    });
                  }
                }
              }

              const paymentDocId = `pay_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
              tx.set(wsRef.collection('payments').doc(paymentDocId), {
                id: paymentDocId,
                workspaceId,
                companyId,
                paymentId: String(payload.data?.payment_id || webhookId).slice(0, 160),
                webhookId,
                kind: 'plan',
                addonType: 'plan',
                tier: targetTier,
                planName: serverPlan?.name || targetTier,
                amountCents: paidCents,
                currency: 'USD',
                status: 'succeeded',
                seatsGranted: baseSeats + extraSeatsToAdd,
                extraSeatsGranted: extraSeatsToAdd,
                daysGranted: durationDays,
                expiresAt,
                createdAt: FieldValue.serverTimestamp(),
              });

              tx.set(wsRef.collection('auditLogs').doc(), {
                ownerId,
                actorEmail: String(wsData.ownerEmail || 'billing@veylocrm.com').slice(0, 200),
                actorName: String(wsData.ownerName || 'Company Admin').slice(0, 120),
                action: 'PASS_ACTIVATED',
                entityType: 'billing',
                entityId: workspaceId,
                entityName: `${serverPlan?.name || targetTier} Activated`,
                metadata: sanitizeAuditMetadata({
                  addonType: 'plan',
                  tier: targetTier,
                  baseSeats,
                  extraSeatsAdded: extraSeatsToAdd,
                  durationDays,
                }),
                createdAt: FieldValue.serverTimestamp(),
              });
            }
          } else if (
            normalizedEvent === 'refund.succeeded' ||
            normalizedEvent === 'subscription.cancelled'
          ) {
            const refundPaymentId = String(payload.data?.payment_id || wsData.lastPaymentId || webhookId).slice(0, 160);
            let resolvedRefundCents = Math.max(0, Math.round(Number(payload.data?.total_amount) || 0));
            if (normalizedEvent === 'refund.succeeded' && resolvedRefundCents === 0 && refundPaymentId) {
              const matchingPays = await tx.get(
                wsRef.collection('payments').where('paymentId', '==', refundPaymentId).limit(5)
              );
              for (const pDoc of matchingPays.docs) {
                const pData = pDoc.data() || {};
                const amt = Math.max(0, Math.round(Number(pData.amountCents) || 0));
                if (amt > 0 && pData.status === 'succeeded') {
                  resolvedRefundCents = amt;
                  break;
                }
              }
            }
            const refundedTier = normalizeLegacyOrTierPlan(wsData.plan);
            const refundedPlanCfg = refundedTier !== 'unactivated' ? getServerPlanConfig(refundedTier) : null;
            tx.update(wsRef, {
              licenseStatus: normalizedEvent === 'refund.succeeded' ? 'refunded' : 'suspended',
              extraSeats: 0,
              updatedAt: FieldValue.serverTimestamp(),
            });
            const paymentDocId = `pay_ref_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
            tx.set(wsRef.collection('payments').doc(paymentDocId), {
              id: paymentDocId,
              workspaceId,
              companyId,
              paymentId: refundPaymentId,
              webhookId,
              kind: 'refund',
              addonType: 'plan',
              tier: refundedTier,
              planName: `${refundedPlanCfg?.name || refundedTier} (Refunded)`,
              amountCents: resolvedRefundCents,
              currency: String(payload.data?.currency || 'USD').slice(0, 10),
              status: normalizedEvent === 'refund.succeeded' ? 'refunded' : 'cancelled',
              seatsGranted: 0,
              extraSeatsGranted: 0,
              daysGranted: 0,
              expiresAt: wsData.licenseExpiresAt ?? null,
              createdAt: FieldValue.serverTimestamp(),
            });
          }

          return { duplicate: false, workspaceId };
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
      now = new Date(),
    }) {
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
          throw new BillingHttpError(403, 'Forbidden: only Company Admins can request a refund.');
        }
        const isAdminMember =
          memberData?.status === 'active' && memberData?.role === 'company_admin';
        if (ownerId !== callerUid && !isAdminMember) {
          throw new BillingHttpError(403, 'Forbidden: only the Company Admin can request a refund.');
        }

        const plan = normalizeLegacyOrTierPlan(wsData.plan);
        const activatedAt = coerceDateOrNull(wsData.activatedAt);
        const lastPaymentId =
          typeof wsData.lastPaymentId === 'string' ? wsData.lastPaymentId.trim() : '';

        if (wsData.licenseStatus !== 'active' || wsData.suspended === true) {
          throw new BillingHttpError(400, 'Workspace does not have an active refundable plan.');
        }
        if (plan === 'custom' || plan === 'unactivated') {
          throw new BillingHttpError(
            403,
            '14-day self-serve refunds are only available for Multi-Year (1–2 Year) passes. The 30-Day Pass is non-refundable.'
          );
        }
        if (!lastPaymentId) {
          throw new BillingHttpError(
            400,
            'No refundable Dodo payment ID is recorded on this workspace.'
          );
        }
        if (
          !activatedAt ||
          now.getTime() - activatedAt.getTime() > SELF_SERVE_REFUND_WINDOW_MS
        ) {
          throw new BillingHttpError(
            403,
            'The 14-day self-serve refund window for this Multi-Year pass has expired.'
          );
        }

        const resp = await dodoFetch(`${dodoBaseUrl}/refunds`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${dodoApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            payment_id: lastPaymentId,
            reason: '14-day customer self-serve refund',
          }),
        });

        const refundJson = (await resp.json().catch(() => ({}))) as {
          refund_id?: string;
          id?: string;
          message?: string;
          error?: string;
        };

        if (!resp.ok) {
          const msg =
            refundJson.message ||
            refundJson.error ||
            'Dodo Payments declined the refund request.';
          throw new BillingHttpError(502, String(msg).slice(0, 240));
        }

        const refundId =
          typeof refundJson.refund_id === 'string'
            ? refundJson.refund_id
            : typeof refundJson.id === 'string'
              ? refundJson.id
              : null;

        await db.runTransaction(async (tx) => {
          let refundedAmountCents = 0;
          const matchedPays = await tx.get(
            wsRef.collection('payments').where('paymentId', '==', lastPaymentId).limit(5)
          );
          for (const pDoc of matchedPays.docs) {
            const pData = pDoc.data() || {};
            const amt = Math.max(0, Math.round(Number(pData.amountCents) || 0));
            if (amt > 0 && pData.status === 'succeeded') {
              refundedAmountCents = amt;
              break;
            }
          }
          const planCfg = getServerPlanConfig(plan);
          if (refundedAmountCents === 0 && planCfg?.price) {
            refundedAmountCents = Math.max(0, Math.round(Number(planCfg.price) * 100));
          }

          tx.update(wsRef, {
            licenseStatus: 'refunded',
            extraSeats: 0,
            updatedAt: FieldValue.serverTimestamp(),
          });
          const paymentDocId = `pay_ref_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          tx.set(wsRef.collection('payments').doc(paymentDocId), {
            id: paymentDocId,
            workspaceId,
            companyId: String(wsData.companyId || workspaceId),
            paymentId: lastPaymentId,
            refundId: refundId || '',
            kind: 'refund',
            addonType: 'plan',
            tier: plan,
            planName: `${planCfg?.name || plan} (Self-Serve Refund)`,
            amountCents: refundedAmountCents,
            currency: 'USD',
            status: 'refunded',
            seatsGranted: 0,
            extraSeatsGranted: 0,
            daysGranted: 0,
            expiresAt: wsData.licenseExpiresAt ?? null,
            createdAt: FieldValue.serverTimestamp(),
          });
          const auditRef = wsRef.collection('auditLogs').doc();
          tx.set(auditRef, {
            ownerId: callerUid,
            actorEmail: callerEmail.trim().slice(0, 200) || 'admin@veylocrm.com',
            actorName: callerName.trim().slice(0, 120) || 'Company Admin',
            action: 'PLAN_REFUNDED',
            entityType: 'billing',
            entityId: workspaceId,
            entityName: String(wsData.name || workspaceId).slice(0, 200),
            metadata: sanitizeAuditMetadata({
              plan,
              paymentId: lastPaymentId,
              refundId: refundId || '',
            }),
            createdAt: FieldValue.serverTimestamp(),
          });
        });

        return {
          ok: true,
          workspaceId,
          refundId,
          paymentId: lastPaymentId,
          licenseStatus: 'refunded',
        };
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
          const wsSnap = await tx.get(wsRef);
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

          const invitesSnap = await tx.get(wsRef.collection('inviteCodes'));
          let unredeemedInvitesCount = 0;
          for (const invDoc of invitesSnap.docs) {
            const inv = invDoc.data();
            const invExpiry = coerceDateOrNull(inv.expiresAt);
            if (inv.status === 'pending' && (!invExpiry || invExpiry.getTime() > now.getTime())) {
              unredeemedInvitesCount += 1;
            }
          }

          const summary = computeWorkspaceBillingSummary(
            {
              plan: wsData.plan,
              licenseStatus: wsData.licenseStatus,
              baseSeats: wsData.baseSeats,
              extraSeats: wsData.extraSeats,
              licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt),
              suspended: wsData.suspended,
            },
            activeStaffCount,
            unredeemedInvitesCount,
            now
          );

          if (!summary.isPlanActive) {
            throw new BillingHttpError(
              403,
              'Activate or renew your workspace plan before inviting staff members.'
            );
          }

          if (activeStaffCount + unredeemedInvitesCount >= summary.totalAllowedStaff) {
            throw new BillingHttpError(
              403,
              `Seat Limit Reached (${activeStaffCount} active + ${unredeemedInvitesCount} pending / ${summary.totalAllowedStaff} staff invites allowed). Upgrade your plan or add extra staff seats.`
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
          const wsSnap = await tx.get(wsRef);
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

          const summary = computeWorkspaceBillingSummary(
            {
              plan: wsData.plan,
              licenseStatus: wsData.licenseStatus,
              baseSeats: wsData.baseSeats,
              extraSeats: wsData.extraSeats,
              licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt),
              suspended: wsData.suspended,
            },
            activeStaffCount,
            0,
            now
          );

          if (!summary.isPlanActive) {
            throw new BillingHttpError(
              403,
              'This workspace subscription is inactive or expired. Ask your Company Admin to activate it.'
            );
          }

          // Owner-excluded active staff enforcement (does not double-count reserved pending invites)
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
            expiresAt: wsData.licenseExpiresAt ?? null,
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
          const [licSnap, membersSnap] = await Promise.all([
            tx.get(licenseQuery),
            tx.get(wsRef.collection('members')),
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
          const expiresDate =
            durationDays === 0 ? null : new Date(now.getTime() + durationDays * 86_400_000);
          const expiresTs = expiresDate ? Timestamp.fromDate(expiresDate) : null;
          const existingExtraSeats = Math.max(0, Number(wsData.extraSeats) || 0);
          const totalAllowedStaff = baseSeats + existingExtraSeats;

          tx.update(wsRef, {
            plan: mappedPlan,
            licenseStatus: 'active',
            suspended: false,
            baseSeats,
            activatedAt: Timestamp.fromDate(now),
            licenseExpiresAt: expiresTs,
            activatedLicenseKey: normalizedKey.slice(0, 64),
            updatedAt: FieldValue.serverTimestamp(),
          });

          // Restore eligible non-revoked company_staff and align expiry; never restore revoked members
          const nonRevokedStaff = membersSnap.docs
            .filter((d) => {
              const m = d.data();
              return m.role === 'company_staff' && d.id !== ownerId && m.uid !== ownerId && m.status !== 'revoked';
            })
            .sort((a, b) => (a.data().status === 'active' ? -1 : 1) - (b.data().status === 'active' ? -1 : 1));
          let restoredCount = 0;
          for (const mDoc of nonRevokedStaff) {
            if (restoredCount < totalAllowedStaff) {
              restoredCount += 1;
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
            } else {
              tx.update(mDoc.ref, {
                seatAccessState: 'seat_locked',
                expiresAt: expiresTs,
                updatedAt: FieldValue.serverTimestamp(),
              });
            }
          }

          const paymentDocId = `pay_lic_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          tx.set(wsRef.collection('payments').doc(paymentDocId), {
            id: paymentDocId,
            workspaceId,
            companyId: String(wsData.companyId || workspaceId),
            paymentId: normalizedKey.slice(0, 64),
            addonType: 'license_key',
            tier: mappedPlan,
            amountCents: 0,
            currency: 'USD',
            status: 'succeeded',
            seatsGranted: baseSeats,
            expiresAt: expiresTs,
            createdAt: FieldValue.serverTimestamp(),
          });

          tx.set(wsRef.collection('auditLogs').doc(), {
            ownerId: callerUid,
            actorEmail: String(wsData.ownerEmail || 'admin@veylocrm.com').slice(0, 200),
            actorName: String(wsData.ownerName || 'Company Admin').slice(0, 120),
            action: 'PASS_ACTIVATED',
            entityType: 'billing',
            entityId: workspaceId,
            entityName: `License Key Activated (${mappedPlan})`,
            metadata: sanitizeAuditMetadata({
              addonType: 'license_key',
              tier: mappedPlan,
              baseSeats,
              durationDays,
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
            plan: mappedPlan,
            licenseStatus: 'active',
            baseSeats,
            licenseExpiresAt: expiresDate ? expiresDate.toISOString() : null,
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

        return await db.runTransaction(async (tx) => {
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
              createdAt: FieldValue.serverTimestamp(),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );

          tx.set(wsRef.collection('auditLogs').doc(), {
            ownerId: callerUid,
            actorEmail: (callerEmail || String(wsData.ownerEmail || 'owner@veylocrm.com')).slice(0, 200),
            actorName: (callerName || String(wsData.ownerName || 'Company Admin')).slice(0, 120),
            action: 'OWNERSHIP_TRANSFERRED',
            entityType: 'workspace',
            entityId: workspaceId,
            entityName: `Ownership transferred to ${newOwnerName} (${newOwnerEmail})`,
            metadata: sanitizeAuditMetadata({
              previousOwnerUid: callerUid,
              newOwnerUid,
              newOwnerEmail,
            }),
            createdAt: FieldValue.serverTimestamp(),
          });

          return {
            ok: true,
            workspaceId,
            previousOwnerUid: callerUid,
            newOwnerUid,
            newOwnerEmail,
            newOwnerName,
          };
        });
      } catch (err) {
        mapAdminSdkError(err);
      }
    },
  };
}
