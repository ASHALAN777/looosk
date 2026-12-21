import crypto from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getFirebaseAdminFirestore } from './firebaseAdmin.ts';

export type AiCreditBucket = 'free_lifetime' | 'purchased_wallet' | 'allocated_wallet';

export type AiWalletMigrationStatus = 'not_needed' | 'in_progress' | 'completed' | 'quarantined';

export const TERMINAL_AI_RESERVATION_TTL_MS = 90 * 24 * 60 * 60 * 1000;
export const LIFETIME_FREE_REQUESTS_LIMIT = 5;

export type AiReservationStatus =
  | 'reserved'
  | 'queued'
  | 'processing'
  | 'retry_pending'
  | 'response_received'
  | 'result_persisted'
  | 'completed'
  | 'refunded'
  | 'cancelled'
  | 'outcome_unknown';

export type AiProgressEvent =
  | 'request_received'
  | 'credits_reserved'
  | 'payload_prepared'
  | 'processing'
  | 'retry_pending'
  | 'response_received'
  | 'result_persisted'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'outcome_unknown';

export type AiPackId = 'ai_5' | 'ai_10' | 'ai_15';

export interface AiCreditPackConfig {
  id: AiPackId;
  name: string;
  requests: number;
  bonusRequests: number;
  defaultPriceUsd: string;
  priceEnvKey: string;
  productEnvKey: string;
}

export const AI_CREDIT_PACKS: Record<AiPackId, AiCreditPackConfig> = {
  ai_5: {
    id: 'ai_5',
    name: 'AI Starter Pack',
    requests: 100,
    bonusRequests: 0,
    defaultPriceUsd: '5',
    priceEnvKey: 'VITE_PRICE_AI_5',
    productEnvKey: 'DODO_PRODUCT_AI_5',
  },
  ai_10: {
    id: 'ai_10',
    name: 'AI Growth Pack',
    requests: 250,
    bonusRequests: 0,
    defaultPriceUsd: '10',
    priceEnvKey: 'VITE_PRICE_AI_10',
    productEnvKey: 'DODO_PRODUCT_AI_10',
  },
  ai_15: {
    id: 'ai_15',
    name: 'AI Pro Pack',
    requests: 400,
    bonusRequests: 0,
    defaultPriceUsd: '15',
    priceEnvKey: 'VITE_PRICE_AI_15',
    productEnvKey: 'DODO_PRODUCT_AI_15',
  },
};

export function parseStarterCredits(env: Record<string, string | undefined> = process.env): number {
  const raw = env.AI_STARTER_CREDITS;
  if (raw === undefined || raw.trim() === '') return LIFETIME_FREE_REQUESTS_LIMIT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return LIFETIME_FREE_REQUESTS_LIMIT;
  return Math.min(LIFETIME_FREE_REQUESTS_LIMIT, Math.floor(parsed));
}

export function getPublicAiCreditPacks(env: Record<string, string | undefined> = process.env) {
  return (Object.values(AI_CREDIT_PACKS) as AiCreditPackConfig[]).map((pack) => {
    const rawPrice = (env[pack.priceEnvKey] || '').trim();
    const numPrice = Number(rawPrice);
    const priceUsd =
      rawPrice && Number.isFinite(numPrice) && numPrice > 0 ? rawPrice : pack.defaultPriceUsd;
    return {
      id: pack.id,
      name: pack.name,
      requests: pack.requests,
      bonusRequests: pack.bonusRequests,
      priceUsd,
    };
  });
}

export function resolveServerAiPackProductId(
  packId: AiPackId,
  env: Record<string, string | undefined> = process.env
): string {
  const cfg = AI_CREDIT_PACKS[packId];
  if (!cfg) return '';
  return (env[cfg.productEnvKey] || '').trim();
}

export function resolveAiPackExpectedCents(
  packId: AiPackId,
  env: Record<string, string | undefined> = process.env
): number {
  const cfg = AI_CREDIT_PACKS[packId];
  if (!cfg) return 0;
  const raw = (env[cfg.priceEnvKey] || cfg.defaultPriceUsd).trim();
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return Math.round(Number(cfg.defaultPriceUsd) * 100);
  return Math.round(parsed * 100);
}

export type AiLotSourceType =
  | 'direct_self_purchase'
  | 'admin_direct_staff_purchase'
  | 'admin_balance_allocation'
  | 'staff_handover'
  | 'legacy_migration'
  | 'admin_gift';

export type AiLotStatus =
  | 'active'
  | 'depleted'
  | 'frozen_dispute'
  | 'refunded'
  | 'quarantined'
  | 'forfeited';

export interface AiLotHistoryHop {
  action: 'purchase' | 'allocate' | 'handover' | 'migration' | 'gift';
  fromUid: string;
  toUid: string;
  amount: number;
  atMs: number;
  referenceId: string;
}

export interface AiPurchaseLot {
  lotId: string;
  ownerUid: string;
  originalPurchaserUid: string;
  intendedRecipientUid: string;
  paymentId: string;
  workspaceId: string;
  packId: string;
  amountCents: number;
  currency: string;
  sourceType: AiLotSourceType;
  parentLotId: string | null;
  allocationHistory: AiLotHistoryHop[];
  grantedCredits: number;
  remainingCredits: number;
  consumedCredits: number;
  reservedCredits: number;
  transferredOutCredits: number;
  refundReversedCredits: number;
  cumulativeRefundedCents: number;
  disputeStatus: 'none' | 'open' | 'won' | 'lost';
  frozenCredits: number;
  transferEligible: boolean;
  status: AiLotStatus;
  handoverFromUid: string | null;
  handoverOperationId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AiFreeEntitlementGrant {
  uid: string;
  granted: boolean;
  totalGranted: number;
  remaining: number;
  consumed: number;
  reserved: number;
  workspaceId: string | null;
  paymentId: string | null;
  planId: string | null;
  grantedAtMs: number | null;
  updatedAtMs: number;
}

export interface AiCheckoutIntent {
  sessionId: string;
  purchaserUid: string;
  workspaceId: string;
  addonType: 'plan' | 'extra_seats' | 'ai_credits';
  packId?: AiPackId;
  tier?: string;
  targetUserId?: string;
  expectedAmountCents: number;
  expectedRequests: number;
  currency: string;
  createdAtMs: number;
  consumedPaymentId?: string | null;
}

export interface AiWalletSnapshot {
  workspaceId: string;
  uid: string;
  purchasedRemaining: number;
  allocatedRemaining: number;
  availablePaidRemaining: number;
  reservedCredits: number;
  totalPurchased: number;
  totalAllocatedIn: number;
  totalAllocatedOut: number;
  totalTransferredIn: number;
  totalTransferredOut: number;
  totalUsed: number;
  quarantinedCredits: number;
  quarantineReason: string | null;
  aiRefundHold: boolean;
  shortfallCredits: number;
  shortfallPaymentId: string | null;
  aiAccessEnabled: boolean;
  freeRemaining?: number;
  freeTotalGranted?: number;
  updatedAt?: string;
}

export interface AiReservationLotAllocation {
  lotId: string;
  amount: number;
  sourceType: AiLotSourceType;
  originalPurchaserUid: string;
  paymentId: string;
  packId: string;
}

export interface AiReservationRecord {
  reservationId: string;
  jobId: string;
  workspaceId: string;
  uid: string;
  role: 'company_admin' | 'company_staff';
  bucket: AiCreditBucket;
  idempotencyKey: string | null;
  payloadSha256: string | null;
  lotAllocations: AiReservationLotAllocation[];
  status: AiReservationStatus;
  progressEvent: AiProgressEvent;
  taskType: string;
  amount: number;
  attemptId: string | null;
  attemptsCount: number;
  providerDispatchStarted: boolean;
  inputSpoolId: string | null;
  resultSpoolId: string | null;
  resultSha256: string | null;
  resultAcknowledgedAt: string | null;
  lockKey: string | null;
  lockToken: string | null;
  leaseExpiresAtMs: number | null;
  outputPersistedAtMs: number | null;
  refundedAtMs: number | null;
  completedAtMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
  lastErrorSafe: string | null;
  expireAt?: Timestamp | Date | string | null;
  history: Array<{ event: AiProgressEvent; atMs: number; note?: string }>;
}

export interface ReserveAiCreditInput {
  reservationId: string;
  jobId: string;
  workspaceId: string;
  uid: string;
  role: 'company_admin' | 'company_staff';
  taskType: string;
  idempotencyKey?: string | null;
  payloadSha256?: string | null;
  inputSpoolId?: string | null;
  lockKey?: string | null;
  lockToken?: string | null;
  nowMs?: number;
}

export interface ReserveAiCreditResult {
  ok: true;
  deduplicated: boolean;
  reservation: AiReservationRecord;
  bucket: AiCreditBucket;
  remainingStarterForAdmin: number | null;
  remainingWalletPurchased: number;
}

export type AiLedgerType =
  | 'free_entitlement_grant'
  | 'pack_purchase_credit'
  | 'admin_allocation_debit'
  | 'admin_allocation_credit'
  | 'reservation_hold'
  | 'consumption_settle'
  | 'reservation_release'
  | 'handover_debit'
  | 'handover_credit'
  | 'refund_reversal'
  | 'refund_shortfall'
  | 'dispute_freeze'
  | 'dispute_release'
  | 'deletion_forfeit'
  | 'migration_adjustment'
  | 'quarantine';

export interface AiCreditLedgerEntry {
  id: string;
  workspaceId: string;
  uid: string;
  ledgerType: AiLedgerType;
  type: AiLedgerType;
  bucket: AiCreditBucket;
  delta: number;
  balanceAfter: number;
  referenceId: string;
  actorUid?: string;
  counterpartyUid?: string;
  originalPurchaserUid?: string;
  paymentId?: string;
  packId?: string;
  lotId?: string;
  reason?: string;
  createdAtMs: number;
}

export interface HandoverPreviewResult {
  workspaceId: string;
  sourceUid: string;
  recipientUid: string;
  eligibleCredits: number;
  excludedFreeCredits: number;
  excludedReservedCredits: number;
  excludedFrozenOrQuarantinedCredits: number;
  activeReservationCount: number;
  blocked: boolean;
  blockReason: string | null;
  status: 'ready' | 'not_applicable' | 'blocked';
  eligibleLotsSummary: Array<{
    lotId: string;
    remainingCredits: number;
    originalPurchaserUid: string;
    paymentId: string;
    packId: string;
  }>;
}

export interface HandoverExecutionResult {
  status: 'transferred' | 'not_applicable';
  operationId: string;
  deduplicated: boolean;
  transferredCredits: number;
  sourceEligibleBalanceAfter: number;
  recipientBalanceAfter: number;
  transferredLotIds: string[];
}

export interface LegacyMigrationAuditItem {
  workspaceId: string;
  action: 'preserve_user_wallet' | 'recover_payment_lot' | 'quarantine_ambiguous' | 'clean';
  reason: string;
  legacySharedPurchased: number;
  legacyFreeRemaining: number;
  userWalletsFound: number;
  recoverablePaymentCredits: number;
  quarantinedCredits: number;
}

export interface LegacyMigrationAuditReport {
  dryRun: true;
  generatedAtMs: number;
  workspacesScanned: number;
  workspacesNeedingMigration: number;
  workspacesQuarantined: number;
  totalRecoverableCredits: number;
  totalQuarantinedCredits: number;
  items: LegacyMigrationAuditItem[];
}

export class AiCreditError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'AiCreditError';
    this.status = status;
    this.code = code;
  }
}

export interface AiCreditStore {
  getGlobalKillSwitch(): Promise<boolean>;
  setGlobalKillSwitch(disabled: boolean, actorUid: string, actorEmail: string): Promise<void>;

  getWorkspaceAiSummary(workspaceId: string): Promise<{
    aiFreeStarterRemaining: number;
    aiFreeStarterTotalGranted: number;
    aiFreeStarterGranted: boolean;
    aiPurchasedRemaining?: number;
    aiTotalPurchased?: number;
    aiTotalUsed?: number;
    aiWalletMigrationStatus?: AiWalletMigrationStatus;
    aiWalletMigrationNote?: string | null;
    aiEnabled: boolean;
  }>;

  setWorkspaceAiEnabled?(workspaceId: string, enabled: boolean, actorUid: string): Promise<void>;

  getUserFreeEntitlement(uid: string): Promise<AiFreeEntitlementGrant>;
  getPersonalWallet(uid: string, workspaceId?: string): Promise<AiWalletSnapshot>;
  getMemberWallet(workspaceId: string, uid: string): Promise<AiWalletSnapshot>;
  listWorkspaceWallets(workspaceId: string, memberUids?: string[]): Promise<AiWalletSnapshot[]>;
  listUserLots?(uid: string): Promise<AiPurchaseLot[]>;
  setMemberAiAccess(
    workspaceId: string,
    targetUid: string,
    enabled: boolean,
    actorUid: string
  ): Promise<AiWalletSnapshot>;

  recordCheckoutIntent?(intent: AiCheckoutIntent): Promise<void>;
  getCheckoutIntent?(sessionId: string): Promise<AiCheckoutIntent | null>;

  grantLifetimeFreeRequestsForSubscription(params: {
    purchaserUid: string;
    workspaceId: string;
    paymentId: string;
    planId: string;
    amountCents: number;
    billingCategory?: 'monthly' | 'yearly' | string;
    isTrial?: boolean;
    nowMs?: number;
  }): Promise<{ granted: boolean; remaining: number; reason?: string; grant: AiFreeEntitlementGrant }>;

  grantPurchasedAiPackWithLineage(params: {
    workspaceId: string;
    purchaserUid: string;
    recipientUid: string;
    packId: AiPackId | string;
    paymentId: string;
    checkoutSessionId?: string | null;
    amountCents: number;
    currency?: string;
    requestsGranted?: number;
    expectedWorkspaceId?: string;
    webhookId?: string;
    reason?: string;
    nowMs?: number;
  }): Promise<{
    status: 'granted' | 'duplicate' | 'quarantined';
    lot: AiPurchaseLot | null;
    wallet: AiWalletSnapshot | null;
    quarantinedReason?: string;
  }>;

  allocatePurchasedCreditsToStaff(params: {
    workspaceId: string;
    adminUid: string;
    staffUid: string;
    amount: number;
    reason: string;
    referenceId?: string;
    nowMs?: number;
  }): Promise<{
    adminWallet: AiWalletSnapshot;
    staffWallet: AiWalletSnapshot;
    createdLotIds: string[];
    deduplicated: boolean;
  }>;

  reserveCredit(input: ReserveAiCreditInput): Promise<ReserveAiCreditResult>;
  getReservation(workspaceId: string, reservationId: string): Promise<AiReservationRecord | null>;
  getReservationByJobId(workspaceId: string, jobId: string): Promise<AiReservationRecord | null>;
  markQueued(workspaceId: string, reservationId: string, jobId: string, nowMs?: number): Promise<AiReservationRecord>;
  markPayloadPrepared(workspaceId: string, reservationId: string, nowMs?: number): Promise<AiReservationRecord>;
  markProcessingAttempt(params: {
    workspaceId: string;
    reservationId: string;
    attemptId: string;
    leaseDurationMs: number;
    providerDispatchStarted: boolean;
    nowMs?: number;
  }): Promise<AiReservationRecord>;
  markRetryPending(
    workspaceId: string,
    reservationId: string,
    attemptId: string,
    safeReason?: string,
    nowMs?: number
  ): Promise<AiReservationRecord>;
  markResponseReceived(
    workspaceId: string,
    reservationId: string,
    attemptId: string,
    nowMs?: number
  ): Promise<AiReservationRecord>;
  markResultPersistedAndComplete(params: {
    workspaceId: string;
    reservationId: string;
    attemptId: string;
    resultSpoolId: string;
    resultSha256: string;
    nowMs?: number;
  }): Promise<{ reservation: AiReservationRecord; alreadyFinalized: boolean }>;
  markResultAcknowledged(
    workspaceId: string,
    reservationId: string,
    callerUid: string,
    nowMs?: number
  ): Promise<void>;
  cancelReservationAndRefund(params: {
    workspaceId: string;
    reservationId: string;
    callerUid: string;
    isAdmin: boolean;
    reason?: string;
    nowMs?: number;
  }): Promise<{ reservation: AiReservationRecord; refunded: boolean }>;
  refundIdempotent(params: {
    workspaceId: string;
    reservationId: string;
    reason: string;
    allowFromOutcomeUnknown?: boolean;
    nowMs?: number;
  }): Promise<{ reservation: AiReservationRecord; refunded: boolean }>;
  reconcileStaleReservation(params: {
    workspaceId: string;
    reservationId: string;
    nowMs?: number;
  }): Promise<{
    action: 'noop' | 'completed_from_output' | 'refunded_pre_dispatch' | 'marked_outcome_unknown';
    reservation: AiReservationRecord;
  }>;

  grantPurchasedCredits(params: {
    workspaceId: string;
    targetUid: string;
    amount: number;
    referenceId: string;
    type?: 'purchase' | 'admin_gift';
    actorUid?: string;
    reason?: string;
    nowMs?: number;
  }): Promise<{ wallet: AiWalletSnapshot; deduplicated: boolean }>;

  previewHandoverCredits(params: {
    workspaceId: string;
    sourceUid: string;
    recipientUid?: string;
  }): Promise<HandoverPreviewResult>;

  executeHandoverCreditTransfer(params: {
    workspaceId: string;
    sourceUid: string;
    recipientUid: string;
    actorUid: string;
    operationId: string;
    reason?: string;
    nowMs?: number;
  }): Promise<HandoverExecutionResult>;

  reassignWalletCredits(params: {
    workspaceId: string;
    sourceUid: string;
    recipientUid: string;
    amount?: number;
    actorUid: string;
    reason: string;
    referenceId?: string;
    nowMs?: number;
  }): Promise<{ source: AiWalletSnapshot; recipient: AiWalletSnapshot; transferredCredits: number; status: 'transferred' | 'not_applicable' }>;

  applyDodoRefundWithLineage(params: {
    workspaceId?: string;
    paymentId: string;
    webhookId: string;
    cumulativeRefundCents?: number;
    refundDeltaCents?: number;
    originalAmountCents?: number;
    reason?: string;
    nowMs?: number;
  }): Promise<{
    deduplicated: boolean;
    reversedAmount: number;
    shortfallAmount: number;
    purchaserUid: string | null;
    affectedLotIds: string[];
  }>;

  applyDodoDisputeWithLineage(params: {
    workspaceId?: string;
    paymentId: string;
    webhookId: string;
    status: 'opened' | 'won' | 'lost';
    amountCents?: number;
    nowMs?: number;
  }): Promise<{
    deduplicated: boolean;
    frozenAmount: number;
    releasedAmount: number;
    reversedAmount: number;
    shortfallAmount: number;
    purchaserUid: string | null;
  }>;

  forfeitUserCreditsOnAccountDeletion(params: {
    uid: string;
    workspaceId?: string;
    reason?: string;
    nowMs?: number;
  }): Promise<{
    forfeitedPurchasedAndAllocated: number;
    forfeitedFree: number;
    alreadyZero: boolean;
  }>;

  auditLegacyMigrationDryRun(workspaceId?: string): Promise<LegacyMigrationAuditReport>;
  executeLegacyMigrationWithQuarantine(params: {
    workspaceId: string;
    actorUid: string;
    nowMs?: number;
  }): Promise<{
    status: AiWalletMigrationStatus;
    migratedCount: number;
    addedPurchasedCredits: number;
    quarantinedReason?: string | null;
    deduplicated: boolean;
  }>;

  listMemberLedger(workspaceId: string, uid: string, limit?: number): Promise<AiCreditLedgerEntry[]>;
  listPersonalLedger(uid: string, limit?: number): Promise<AiCreditLedgerEntry[]>;
  listWorkspaceLedger(workspaceId: string, limit?: number): Promise<AiCreditLedgerEntry[]>;
  listStaleReservations(workspaceId?: string, nowMs?: number): Promise<AiReservationRecord[]>;
}

const TERMINAL_STATUSES = new Set<AiReservationStatus>(['completed', 'refunded', 'cancelled']);
const ACTIVE_RESERVATION_STATUSES: AiReservationStatus[] = [
  'reserved',
  'queued',
  'processing',
  'retry_pending',
  'response_received',
  'outcome_unknown',
];
const GLOBAL_KILL_SWITCH_CACHE_TTL_MS = 30_000;

function cleanId(raw: string, maxLen = 96): string {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, maxLen);
}

function isLotSpendable(lot: AiPurchaseLot): boolean {
  return (
    lot.status === 'active' &&
    lot.disputeStatus !== 'open' &&
    lot.disputeStatus !== 'lost' &&
    lot.remainingCredits > 0
  );
}

function isLotTransferable(lot: AiPurchaseLot): boolean {
  return (
    isLotSpendable(lot) &&
    lot.transferEligible &&
    lot.frozenCredits === 0
  );
}

function isDirectPurchaseSource(sourceType: AiLotSourceType): boolean {
  return (
    sourceType === 'direct_self_purchase' ||
    sourceType === 'admin_direct_staff_purchase' ||
    sourceType === 'admin_gift'
  );
}

function emptyFreeGrant(uid: string, nowMs = Date.now()): AiFreeEntitlementGrant {
  return {
    uid,
    granted: false,
    totalGranted: 0,
    remaining: 0,
    consumed: 0,
    reserved: 0,
    workspaceId: null,
    paymentId: null,
    planId: null,
    grantedAtMs: null,
    updatedAtMs: nowMs,
  };
}

function emptyPersonalWalletDoc(uid: string, workspaceId = ''): Record<string, unknown> {
  return {
    uid,
    primaryWorkspaceId: workspaceId,
    purchasedRemaining: 0,
    allocatedRemaining: 0,
    reservedCredits: 0,
    totalPurchased: 0,
    totalAllocatedIn: 0,
    totalAllocatedOut: 0,
    totalTransferredIn: 0,
    totalTransferredOut: 0,
    totalUsed: 0,
    quarantinedCredits: 0,
    quarantineReason: null,
    aiRefundHold: false,
    shortfallCredits: 0,
    shortfallPaymentId: null,
    updatedAtMs: Date.now(),
  };
}

export function createFirestoreAiCreditStore(): AiCreditStore {
  const getDb = () => getFirebaseAdminFirestore();
  let killSwitchCache: { value: boolean; expiresAtMs: number } | null = null;

  const globalFlagRef = () => getDb().collection('platform_settings').doc('ai_control');
  const wsRef = (workspaceId: string) => getDb().collection('workspaces').doc(workspaceId);
  const memberSettingsRef = (workspaceId: string, uid: string) =>
    wsRef(workspaceId).collection('ai_member_settings').doc(uid);
  const legacyWalletRef = (workspaceId: string, uid: string) =>
    wsRef(workspaceId).collection('ai_wallets').doc(uid);
  const userWalletRef = (uid: string) => getDb().collection('ai_user_wallets').doc(uid);
  const freeGrantRef = (uid: string) => getDb().collection('free_entitlement_grants').doc(uid);
  const lotCol = () => getDb().collection('ai_purchase_lots');
  const lotRef = (lotId: string) => lotCol().doc(lotId);
  const paymentGrantRef = (paymentId: string) =>
    getDb().collection('ai_payment_grants').doc(cleanId(paymentId, 128));
  const checkoutIntentRef = (sessionId: string) =>
    getDb().collection('ai_checkout_intents').doc(cleanId(sessionId, 128));
  const refundEventRef = (key: string) =>
    getDb().collection('ai_refund_events').doc(cleanId(key, 128));
  const handoverOpRef = (operationId: string) =>
    getDb().collection('ai_handover_operations').doc(cleanId(operationId, 128));
  const resRef = (workspaceId: string, reservationId: string) =>
    wsRef(workspaceId).collection('ai_reservations').doc(reservationId);
  const globalResRef = (reservationId: string) =>
    getDb().collection('ai_reservations').doc(reservationId);
  const globalLedgerCol = () => getDb().collection('ai_credit_ledger');
  const wsLedgerCol = (workspaceId: string) => wsRef(workspaceId).collection('ai_credit_ledger');

  const toWalletSnapshot = (
    workspaceId: string,
    uid: string,
    userData?: Record<string, unknown>,
    memberData?: Record<string, unknown>,
    freeData?: AiFreeEntitlementGrant
  ): AiWalletSnapshot => {
    const purchasedRemaining = Math.max(0, Math.floor(Number(userData?.purchasedRemaining) || 0));
    const allocatedRemaining = Math.max(0, Math.floor(Number(userData?.allocatedRemaining) || 0));
    const aiAccessEnabled = memberData ? memberData.aiAccessEnabled !== false : true;
    return {
      workspaceId,
      uid,
      purchasedRemaining,
      allocatedRemaining,
      availablePaidRemaining: purchasedRemaining + allocatedRemaining,
      reservedCredits: Math.max(0, Math.floor(Number(userData?.reservedCredits) || 0)),
      totalPurchased: Math.max(0, Math.floor(Number(userData?.totalPurchased) || 0)),
      totalAllocatedIn: Math.max(0, Math.floor(Number(userData?.totalAllocatedIn) || 0)),
      totalAllocatedOut: Math.max(0, Math.floor(Number(userData?.totalAllocatedOut) || 0)),
      totalTransferredIn: Math.max(0, Math.floor(Number(userData?.totalTransferredIn) || 0)),
      totalTransferredOut: Math.max(0, Math.floor(Number(userData?.totalTransferredOut) || 0)),
      totalUsed: Math.max(0, Math.floor(Number(userData?.totalUsed) || 0)),
      quarantinedCredits: Math.max(0, Math.floor(Number(userData?.quarantinedCredits) || 0)),
      quarantineReason: typeof userData?.quarantineReason === 'string' ? userData.quarantineReason : null,
      aiRefundHold: userData?.aiRefundHold === true,
      shortfallCredits: Math.max(0, Math.floor(Number(userData?.shortfallCredits) || 0)),
      shortfallPaymentId:
        typeof userData?.shortfallPaymentId === 'string' ? userData.shortfallPaymentId : null,
      aiAccessEnabled,
      ...(freeData
        ? { freeRemaining: freeData.remaining, freeTotalGranted: freeData.totalGranted }
        : {}),
      updatedAt:
        typeof userData?.updatedAtMs === 'number'
          ? new Date(userData.updatedAtMs).toISOString()
          : undefined,
    };
  };

  const writeLedgerDual = (
    tx: FirebaseFirestore.Transaction,
    entry: AiCreditLedgerEntry
  ) => {
    const docPayload = {
      ...entry,
      createdAt: FieldValue.serverTimestamp(),
    };
    tx.set(globalLedgerCol().doc(entry.id), docPayload);
    if (entry.workspaceId) {
      tx.set(wsLedgerCol(entry.workspaceId).doc(entry.id), docPayload);
    }
  };

  const appendEvent = (
    rec: AiReservationRecord,
    event: AiProgressEvent,
    atMs: number,
    note?: string
  ) => {
    const next = [...(rec.history || []), { event, atMs, ...(note ? { note } : {}) }];
    return next.slice(-40);
  };

  const applyReservationRefundInTx = async (
    tx: FirebaseFirestore.Transaction,
    rec: AiReservationRecord,
    reason: string,
    nextStatus: 'refunded' | 'cancelled',
    nowMs: number
  ): Promise<{ reservation: AiReservationRecord; refunded: boolean }> => {
    if (rec.status === 'refunded' || rec.status === 'cancelled' || rec.refundedAtMs) {
      return { reservation: rec, refunded: false };
    }
    if (rec.status === 'completed' || rec.outputPersistedAtMs) {
      return { reservation: rec, refunded: false };
    }

    const freeRef = freeGrantRef(rec.uid);
    const uwRef = userWalletRef(rec.uid);
    const lotRefs = (rec.lotAllocations || []).map((a) => lotRef(a.lotId));
    const [freeSnap, uwSnap, ...lotSnaps] = await Promise.all([
      tx.get(freeRef),
      tx.get(uwRef),
      ...lotRefs.map((r) => tx.get(r)),
    ]);

    let balanceAfter = 0;
    if (rec.bucket === 'free_lifetime') {
      const freeData = (freeSnap.exists ? freeSnap.data() : emptyFreeGrant(rec.uid, nowMs)) as AiFreeEntitlementGrant;
      const nextRem = Math.min(
        Math.max(0, freeData.totalGranted || LIFETIME_FREE_REQUESTS_LIMIT),
        Math.max(0, freeData.remaining) + rec.amount
      );
      balanceAfter = nextRem;
      tx.set(
        freeRef,
        {
          ...freeData,
          remaining: nextRem,
          reserved: Math.max(0, (freeData.reserved || 0) - rec.amount),
          updatedAtMs: nowMs,
        },
        { merge: true }
      );
    } else {
      const uwData = (uwSnap.exists ? uwSnap.data() : emptyPersonalWalletDoc(rec.uid, rec.workspaceId)) as Record<string, unknown>;
      let purchRem = Math.max(0, Math.floor(Number(uwData.purchasedRemaining) || 0));
      let allocRem = Math.max(0, Math.floor(Number(uwData.allocatedRemaining) || 0));
      const reservedCredits = Math.max(0, Math.floor(Number(uwData.reservedCredits) || 0) - rec.amount);

      for (let i = 0; i < (rec.lotAllocations || []).length; i++) {
        const alloc = rec.lotAllocations[i];
        const lSnap = lotSnaps[i];
        if (lSnap && lSnap.exists) {
          const lot = lSnap.data() as AiPurchaseLot;
          if (lot.status !== 'forfeited') {
            const restored = lot.remainingCredits + alloc.amount;
            tx.set(
              lotRefs[i],
              {
                remainingCredits: restored,
                reservedCredits: Math.max(0, (lot.reservedCredits || 0) - alloc.amount),
                status: lot.disputeStatus === 'open' ? 'frozen_dispute' : 'active',
                updatedAtMs: nowMs,
              },
              { merge: true }
            );
          }
        }
        if (isDirectPurchaseSource(alloc.sourceType)) {
          purchRem += alloc.amount;
        } else {
          allocRem += alloc.amount;
        }
      }
      balanceAfter = purchRem + allocRem;
      tx.set(
        uwRef,
        {
          purchasedRemaining: purchRem,
          allocatedRemaining: allocRem,
          reservedCredits,
          updatedAtMs: nowMs,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    const event: AiProgressEvent = nextStatus === 'cancelled' ? 'cancelled' : 'failed';
    const updated: AiReservationRecord = {
      ...rec,
      status: nextStatus,
      progressEvent: event,
      refundedAtMs: nowMs,
      leaseExpiresAtMs: null,
      updatedAtMs: nowMs,
      expireAt: Timestamp.fromMillis(nowMs + TERMINAL_AI_RESERVATION_TTL_MS),
      lastErrorSafe: reason.slice(0, 200),
      history: appendEvent(rec, event, nowMs, 'refunded'),
    };
    tx.set(resRef(rec.workspaceId, rec.reservationId), updated);
    tx.set(globalResRef(rec.reservationId), updated);

    writeLedgerDual(tx, {
      id: `led_rel_${cleanId(rec.reservationId)}`,
      workspaceId: rec.workspaceId,
      uid: rec.uid,
      ledgerType: 'reservation_release',
      type: 'reservation_release',
      bucket: rec.bucket,
      delta: rec.amount,
      balanceAfter,
      referenceId: rec.reservationId,
      reason: reason.slice(0, 200),
      createdAtMs: nowMs,
    });

    return { reservation: updated, refunded: true };
  };

  return {
    async getGlobalKillSwitch() {
      const nowMs = Date.now();
      if (killSwitchCache && killSwitchCache.expiresAtMs > nowMs) {
        return killSwitchCache.value;
      }
      const snap = await globalFlagRef().get();
      const disabled = snap.exists && snap.data()?.globalAiDisabled === true;
      killSwitchCache = { value: disabled, expiresAtMs: nowMs + GLOBAL_KILL_SWITCH_CACHE_TTL_MS };
      return disabled;
    },

    async setGlobalKillSwitch(disabled, actorUid, actorEmail) {
      const db = getDb();
      await db.runTransaction(async (tx) => {
        tx.set(
          globalFlagRef(),
          {
            globalAiDisabled: Boolean(disabled),
            updatedByUid: actorUid,
            updatedByEmail: actorEmail.slice(0, 200),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        tx.set(db.collection('master_audit_logs').doc(), {
          actorUid,
          actorEmail: actorEmail.slice(0, 200),
          action: disabled ? 'AI_KILL_SWITCH_ENABLED' : 'AI_KILL_SWITCH_DISABLED',
          targetType: 'platform',
          targetId: 'ai_control',
          summary: disabled
            ? 'Paused Veylo AI requests globally'
            : 'Resumed Veylo AI requests globally',
          createdAt: FieldValue.serverTimestamp(),
        });
      });
      killSwitchCache = {
        value: Boolean(disabled),
        expiresAtMs: Date.now() + GLOBAL_KILL_SWITCH_CACHE_TTL_MS,
      };
    },

    async getWorkspaceAiSummary(workspaceId) {
      const snap = await wsRef(workspaceId).get();
      const data = snap.exists ? snap.data() || {} : {};
      const ownerId = String(data.ownerId || data.ownerUid || workspaceId);
      const ownerFreeSnap = ownerId ? await freeGrantRef(ownerId).get().catch(() => null) : null;
      const ownerFree = ownerFreeSnap?.exists ? (ownerFreeSnap.data() as AiFreeEntitlementGrant) : null;
      return {
        aiFreeStarterRemaining: ownerFree ? Math.max(0, ownerFree.remaining) : 0,
        aiFreeStarterTotalGranted: ownerFree ? Math.max(0, ownerFree.totalGranted) : 0,
        aiFreeStarterGranted: Boolean(ownerFree?.granted),
        aiWalletMigrationStatus: (data.aiWalletMigrationStatus as AiWalletMigrationStatus) || 'not_needed',
        aiWalletMigrationNote:
          typeof data.aiWalletMigrationNote === 'string' ? data.aiWalletMigrationNote : null,
        aiEnabled: true,
      };
    },

    async setWorkspaceAiEnabled(workspaceId, enabled, actorUid) {
      await wsRef(workspaceId).set(
        {
          aiEnabled: Boolean(enabled),
          aiUpdatedByUid: actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    },

    async getUserFreeEntitlement(uid) {
      const snap = await freeGrantRef(uid).get();
      if (!snap.exists) return emptyFreeGrant(uid);
      return snap.data() as AiFreeEntitlementGrant;
    },

    async getPersonalWallet(uid, workspaceId = '') {
      const [uwSnap, freeSnap, memSnap] = await Promise.all([
        userWalletRef(uid).get(),
        freeGrantRef(uid).get(),
        workspaceId ? memberSettingsRef(workspaceId, uid).get() : Promise.resolve(null),
      ]);
      const freeData = freeSnap.exists ? (freeSnap.data() as AiFreeEntitlementGrant) : emptyFreeGrant(uid);
      return toWalletSnapshot(
        workspaceId || String(uwSnap.data()?.primaryWorkspaceId || ''),
        uid,
        uwSnap.exists ? uwSnap.data() : undefined,
        memSnap?.exists ? memSnap.data() : undefined,
        freeData
      );
    },

    async getMemberWallet(workspaceId, uid) {
      return this.getPersonalWallet(uid, workspaceId);
    },

    async listWorkspaceWallets(workspaceId, memberUids) {
      const uids = new Set<string>(memberUids || []);
      if (uids.size === 0) {
        const [membersSnap, wsSnap] = await Promise.all([
          wsRef(workspaceId).collection('members').get(),
          wsRef(workspaceId).get(),
        ]);
        const wsData = wsSnap.data() || {};
        if (wsData.ownerId) uids.add(String(wsData.ownerId));
        for (const docSnap of membersSnap.docs) {
          if (docSnap.data()?.status === 'active') uids.add(docSnap.id);
        }
      }
      const list = Array.from(uids);
      const snapshots = await Promise.all(list.map((uid) => this.getPersonalWallet(uid, workspaceId)));
      return snapshots;
    },

    async listUserLots(uid) {
      const snap = await lotCol().where('ownerUid', '==', uid).get();
      return snap.docs
        .map((d) => d.data() as AiPurchaseLot)
        .sort((a, b) => a.createdAtMs - b.createdAtMs);
    },

    async setMemberAiAccess(workspaceId, targetUid, enabled, actorUid) {
      const db = getDb();
      const memberRef = wsRef(workspaceId).collection('members').doc(targetUid);
      await db.runTransaction(async (tx) => {
        const memSnap = await tx.get(memberRef);
        tx.set(
          memberSettingsRef(workspaceId, targetUid),
          {
            workspaceId,
            uid: targetUid,
            aiAccessEnabled: Boolean(enabled),
            updatedByUid: actorUid,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        if (memSnap.exists) {
          tx.set(
            memberRef,
            {
              aiAccessEnabled: Boolean(enabled),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }
      });
      return this.getPersonalWallet(targetUid, workspaceId);
    },

    async recordCheckoutIntent(intent) {
      await checkoutIntentRef(intent.sessionId).set({
        ...intent,
        createdAt: FieldValue.serverTimestamp(),
      });
    },

    async getCheckoutIntent(sessionId) {
      if (!sessionId) return null;
      const snap = await checkoutIntentRef(sessionId).get();
      return snap.exists ? (snap.data() as AiCheckoutIntent) : null;
    },

    async grantLifetimeFreeRequestsForSubscription({
      purchaserUid,
      workspaceId,
      paymentId,
      planId,
      amountCents,
      isTrial = false,
      nowMs = Date.now(),
    }) {
      const cleanUid = String(purchaserUid || '').trim();
      if (!cleanUid || isTrial || amountCents <= 0) {
        return {
          granted: false,
          remaining: 0,
          reason: isTrial ? 'trial_ineligible' : amountCents <= 0 ? 'zero_amount_ineligible' : 'missing_purchaser',
          grant: emptyFreeGrant(cleanUid, nowMs),
        };
      }
      const lowerPlan = String(planId || '').toLowerCase();
      if (
        !lowerPlan ||
        lowerPlan === 'unactivated' ||
        lowerPlan === 'free' ||
        lowerPlan === 'ai_credits' ||
        lowerPlan === 'extra_seats'
      ) {
        return {
          granted: false,
          remaining: 0,
          reason: 'plan_ineligible',
          grant: emptyFreeGrant(cleanUid, nowMs),
        };
      }

      const db = getDb();
      const limit = parseStarterCredits();
      return db.runTransaction(async (tx) => {
        const fRef = freeGrantRef(cleanUid);
        const pGrantRef = paymentGrantRef(`sub_free_${paymentId}`);
        const [fSnap, pSnap] = await Promise.all([tx.get(fRef), tx.get(pGrantRef)]);

        if (fSnap.exists && fSnap.data()?.granted === true) {
          const existing = fSnap.data() as AiFreeEntitlementGrant;
          return {
            granted: false,
            remaining: existing.remaining,
            reason: 'already_granted_lifetime',
            grant: existing,
          };
        }
        if (pSnap.exists) {
          const existing = (fSnap.exists ? fSnap.data() : emptyFreeGrant(cleanUid, nowMs)) as AiFreeEntitlementGrant;
          return {
            granted: false,
            remaining: existing.remaining,
            reason: 'payment_already_processed',
            grant: existing,
          };
        }

        const grant: AiFreeEntitlementGrant = {
          uid: cleanUid,
          granted: true,
          totalGranted: limit,
          remaining: limit,
          consumed: 0,
          reserved: 0,
          workspaceId,
          paymentId,
          planId,
          grantedAtMs: nowMs,
          updatedAtMs: nowMs,
        };
        tx.set(fRef, { ...grant, grantedAt: FieldValue.serverTimestamp() });
        tx.set(pGrantRef, {
          paymentId: `sub_free_${paymentId}`,
          rawPaymentId: paymentId,
          kind: 'subscription_free',
          status: 'granted',
          purchaserUid: cleanUid,
          recipientUid: cleanUid,
          workspaceId,
          planId,
          amountCents,
          grantedCredits: limit,
          createdAtMs: nowMs,
          createdAt: FieldValue.serverTimestamp(),
        });
        writeLedgerDual(tx, {
          id: `led_free_${cleanId(cleanUid)}`,
          workspaceId,
          uid: cleanUid,
          ledgerType: 'free_entitlement_grant',
          type: 'free_entitlement_grant',
          bucket: 'free_lifetime',
          delta: limit,
          balanceAfter: limit,
          referenceId: paymentId,
          originalPurchaserUid: cleanUid,
          paymentId,
          reason: `Granted ${limit} lifetime free AI requests on paid subscription purchase (${planId})`,
          createdAtMs: nowMs,
        });
        return { granted: true, remaining: limit, grant };
      });
    },

    async grantPurchasedAiPackWithLineage({
      workspaceId,
      purchaserUid,
      recipientUid,
      packId,
      paymentId,
      checkoutSessionId,
      amountCents,
      currency = 'USD',
      requestsGranted,
      expectedWorkspaceId,
      webhookId,
      reason,
      nowMs = Date.now(),
    }) {
      const db = getDb();
      const packCfg = AI_CREDIT_PACKS[packId as AiPackId];
      const grantedCredits = Math.max(
        1,
        Math.floor(requestsGranted ?? (packCfg ? packCfg.requests + packCfg.bonusRequests : 0))
      );

      return db.runTransaction(async (tx) => {
        const pRef = paymentGrantRef(paymentId);
        const ciRef = checkoutSessionId ? checkoutIntentRef(checkoutSessionId) : null;
        const uwRef = userWalletRef(recipientUid);
        const [pSnap, ciSnap, uwSnap] = await Promise.all([
          tx.get(pRef),
          ciRef ? tx.get(ciRef) : Promise.resolve(null),
          tx.get(uwRef),
        ]);

        if (pSnap.exists) {
          return {
            status: 'duplicate' as const,
            lot: null,
            wallet: uwSnap.exists
              ? toWalletSnapshot(workspaceId, recipientUid, uwSnap.data())
              : null,
          };
        }

        // Validate checkout intent integrity when present & check cross-workspace / purchaser manipulation
        let quarantineReason: string | null = null;
        if (ciSnap?.exists) {
          const ci = ciSnap.data() as AiCheckoutIntent;
          if (ci.workspaceId !== workspaceId || ci.purchaserUid !== purchaserUid) {
            quarantineReason = `Webhook metadata mismatch against server checkout intent (${ci.purchaserUid}/${ci.workspaceId}).`;
          } else if (ci.targetUserId && ci.targetUserId !== recipientUid) {
            quarantineReason = `Webhook recipient ${recipientUid} does not match checkout intent recipient ${ci.targetUserId}.`;
          }
        }
        if (expectedWorkspaceId && expectedWorkspaceId !== workspaceId) {
          quarantineReason = 'Workspace mismatch on AI credit pack payment.';
        }
        if (amountCents <= 0 || !purchaserUid || !recipientUid) {
          quarantineReason = 'Invalid zero-amount or unidentified AI pack payment.';
        }

        const lotId = `lot_${cleanId(paymentId, 80)}`;
        const sourceType: AiLotSourceType =
          purchaserUid === recipientUid ? 'direct_self_purchase' : 'admin_direct_staff_purchase';

        if (quarantineReason) {
          tx.set(pRef, {
            paymentId,
            kind: 'ai_pack',
            status: 'quarantined',
            purchaserUid,
            recipientUid,
            workspaceId,
            packId,
            amountCents,
            currency,
            grantedCredits: 0,
            quarantinedReason: quarantineReason,
            webhookId: webhookId || null,
            createdAtMs: nowMs,
            createdAt: FieldValue.serverTimestamp(),
          });
          writeLedgerDual(tx, {
            id: `led_quar_${cleanId(paymentId)}`,
            workspaceId,
            uid: purchaserUid || recipientUid || workspaceId,
            ledgerType: 'quarantine',
            type: 'quarantine',
            bucket: 'purchased_wallet',
            delta: 0,
            balanceAfter: 0,
            referenceId: paymentId,
            originalPurchaserUid: purchaserUid,
            paymentId,
            packId: String(packId),
            reason: quarantineReason.slice(0, 200),
            createdAtMs: nowMs,
          });
          return {
            status: 'quarantined' as const,
            lot: null,
            wallet: null,
            quarantinedReason: quarantineReason,
          };
        }

        const uwData = (uwSnap.exists ? uwSnap.data() : emptyPersonalWalletDoc(recipientUid, workspaceId)) as Record<string, unknown>;
        const nextPurchased = Math.max(0, Math.floor(Number(uwData.purchasedRemaining) || 0)) + grantedCredits;
        const nextTotalPurchased = Math.max(0, Math.floor(Number(uwData.totalPurchased) || 0)) + grantedCredits;

        const lot: AiPurchaseLot = {
          lotId,
          ownerUid: recipientUid,
          originalPurchaserUid: purchaserUid,
          intendedRecipientUid: recipientUid,
          paymentId,
          workspaceId,
          packId: String(packId),
          amountCents,
          currency,
          sourceType,
          parentLotId: null,
          allocationHistory: [
            {
              action: 'purchase',
              fromUid: purchaserUid,
              toUid: recipientUid,
              amount: grantedCredits,
              atMs: nowMs,
              referenceId: paymentId,
            },
          ],
          grantedCredits,
          remainingCredits: grantedCredits,
          consumedCredits: 0,
          reservedCredits: 0,
          transferredOutCredits: 0,
          refundReversedCredits: 0,
          cumulativeRefundedCents: 0,
          disputeStatus: 'none',
          frozenCredits: 0,
          transferEligible: true,
          status: 'active',
          handoverFromUid: null,
          handoverOperationId: null,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        };

        tx.set(lotRef(lotId), lot);
        tx.set(pRef, {
          paymentId,
          kind: 'ai_pack',
          status: 'granted',
          purchaserUid,
          recipientUid,
          workspaceId,
          packId: String(packId),
          amountCents,
          currency,
          grantedCredits,
          lotId,
          webhookId: webhookId || null,
          createdAtMs: nowMs,
          createdAt: FieldValue.serverTimestamp(),
        });
        if (ciRef && ciSnap?.exists) {
          tx.set(ciRef, { consumedPaymentId: paymentId }, { merge: true });
        }
        tx.set(
          uwRef,
          {
            ...uwData,
            uid: recipientUid,
            primaryWorkspaceId: uwData.primaryWorkspaceId || workspaceId,
            purchasedRemaining: nextPurchased,
            totalPurchased: nextTotalPurchased,
            updatedAtMs: nowMs,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        const walletBalanceAfter =
          nextPurchased + Math.max(0, Math.floor(Number(uwData.allocatedRemaining) || 0));

        writeLedgerDual(tx, {
          id: `led_buy_${cleanId(paymentId)}`,
          workspaceId,
          uid: recipientUid,
          ledgerType: 'pack_purchase_credit',
          type: 'pack_purchase_credit',
          bucket: 'purchased_wallet',
          delta: grantedCredits,
          balanceAfter: walletBalanceAfter,
          referenceId: paymentId,
          actorUid: purchaserUid,
          originalPurchaserUid: purchaserUid,
          paymentId,
          packId: String(packId),
          lotId,
          reason:
            reason ||
            `${packCfg?.name || 'AI Request Pack'} (+${grantedCredits} requests)${
              purchaserUid !== recipientUid ? ` assigned by Company Admin` : ''
            }`,
          createdAtMs: nowMs,
        });

        return {
          status: 'granted' as const,
          lot,
          wallet: toWalletSnapshot(workspaceId, recipientUid, {
            ...uwData,
            purchasedRemaining: nextPurchased,
            totalPurchased: nextTotalPurchased,
            updatedAtMs: nowMs,
          }),
        };
      });
    },

    async allocatePurchasedCreditsToStaff({
      workspaceId,
      adminUid,
      staffUid,
      amount,
      reason,
      referenceId,
      nowMs = Date.now(),
    }) {
      if (adminUid === staffUid) {
        throw new AiCreditError(400, 'INVALID_RECIPIENT', 'Select a Staff member to allocate credits.');
      }
      const safeAmount = Math.max(1, Math.floor(amount));
      const refId = cleanId(referenceId || `alloc_${nowMs}_${crypto.randomBytes(4).toString('hex')}`, 96);
      const db = getDb();

      return db.runTransaction(async (tx) => {
        const adminWalletR = userWalletRef(adminUid);
        const staffWalletR = userWalletRef(staffUid);
        const debitLedgerRef = globalLedgerCol().doc(`led_alloc_out_${refId}`);
        const [adminSnap, staffSnap, dupSnap, adminLotsSnap] = await Promise.all([
          tx.get(adminWalletR),
          tx.get(staffWalletR),
          tx.get(debitLedgerRef),
          tx.get(lotCol().where('ownerUid', '==', adminUid)),
        ]);

        if (dupSnap.exists) {
          return {
            adminWallet: toWalletSnapshot(workspaceId, adminUid, adminSnap.data()),
            staffWallet: toWalletSnapshot(workspaceId, staffUid, staffSnap.data()),
            createdLotIds: [],
            deduplicated: true,
          };
        }

        const adminData = (adminSnap.exists ? adminSnap.data() : emptyPersonalWalletDoc(adminUid, workspaceId)) as Record<string, unknown>;
        const staffData = (staffSnap.exists ? staffSnap.data() : emptyPersonalWalletDoc(staffUid, workspaceId)) as Record<string, unknown>;

        if (adminData.aiRefundHold === true) {
          throw new AiCreditError(409, 'AI_REFUND_HOLD', 'Cannot allocate credits while a refund/dispute shortfall hold is active.');
        }

        const eligibleLots = adminLotsSnap.docs
          .map((d) => d.data() as AiPurchaseLot)
          .filter((l) => isLotSpendable(l))
          .sort((a, b) => a.createdAtMs - b.createdAtMs);

        const totalAvailable = eligibleLots.reduce((sum, l) => sum + l.remainingCredits, 0);
        if (totalAvailable < safeAmount) {
          throw new AiCreditError(
            409,
            'INSUFFICIENT_ADMIN_PURCHASED_CREDITS',
            'Insufficient purchased AI credits in your Admin wallet. Lifetime free requests cannot be allocated to Staff.'
          );
        }

        let remainingToSplit = safeAmount;
        let debitedDirect = 0;
        let debitedAllocated = 0;
        const createdLotIds: string[] = [];

        for (let idx = 0; idx < eligibleLots.length && remainingToSplit > 0; idx++) {
          const srcLot = eligibleLots[idx];
          const take = Math.min(remainingToSplit, srcLot.remainingCredits);
          remainingToSplit -= take;

          if (isDirectPurchaseSource(srcLot.sourceType)) {
            debitedDirect += take;
          } else {
            debitedAllocated += take;
          }

          const nextSrcRem = srcLot.remainingCredits - take;
          tx.set(
            lotRef(srcLot.lotId),
            {
              remainingCredits: nextSrcRem,
              transferredOutCredits: (srcLot.transferredOutCredits || 0) + take,
              status: nextSrcRem === 0 && srcLot.reservedCredits === 0 ? 'depleted' : srcLot.status,
              updatedAtMs: nowMs,
            },
            { merge: true }
          );

          const childLotId = `lot_al_${refId}_${idx}`;
          createdLotIds.push(childLotId);
          const childLot: AiPurchaseLot = {
            lotId: childLotId,
            ownerUid: staffUid,
            originalPurchaserUid: srcLot.originalPurchaserUid,
            intendedRecipientUid: staffUid,
            paymentId: srcLot.paymentId,
            workspaceId,
            packId: srcLot.packId,
            amountCents: srcLot.amountCents,
            currency: srcLot.currency,
            sourceType: 'admin_balance_allocation',
            parentLotId: srcLot.lotId,
            allocationHistory: [
              ...(srcLot.allocationHistory || []),
              {
                action: 'allocate',
                fromUid: adminUid,
                toUid: staffUid,
                amount: take,
                atMs: nowMs,
                referenceId: refId,
              },
            ],
            grantedCredits: take,
            remainingCredits: take,
            consumedCredits: 0,
            reservedCredits: 0,
            transferredOutCredits: 0,
            refundReversedCredits: 0,
            cumulativeRefundedCents: srcLot.cumulativeRefundedCents || 0,
            disputeStatus: 'none',
            frozenCredits: 0,
            transferEligible: true,
            status: 'active',
            handoverFromUid: null,
            handoverOperationId: null,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
          };
          tx.set(lotRef(childLotId), childLot);
        }

        const nextAdminPurchased = Math.max(0, Math.floor(Number(adminData.purchasedRemaining) || 0) - debitedDirect);
        const nextAdminAllocated = Math.max(0, Math.floor(Number(adminData.allocatedRemaining) || 0) - debitedAllocated);
        const nextAdminOut = Math.max(0, Math.floor(Number(adminData.totalAllocatedOut) || 0)) + safeAmount;

        const nextStaffAllocated = Math.max(0, Math.floor(Number(staffData.allocatedRemaining) || 0)) + safeAmount;
        const nextStaffIn = Math.max(0, Math.floor(Number(staffData.totalAllocatedIn) || 0)) + safeAmount;

        const nextAdminDoc = {
          ...adminData,
          uid: adminUid,
          primaryWorkspaceId: adminData.primaryWorkspaceId || workspaceId,
          purchasedRemaining: nextAdminPurchased,
          allocatedRemaining: nextAdminAllocated,
          totalAllocatedOut: nextAdminOut,
          updatedAtMs: nowMs,
          updatedAt: FieldValue.serverTimestamp(),
        };
        const nextStaffDoc = {
          ...staffData,
          uid: staffUid,
          primaryWorkspaceId: staffData.primaryWorkspaceId || workspaceId,
          allocatedRemaining: nextStaffAllocated,
          totalAllocatedIn: nextStaffIn,
          updatedAtMs: nowMs,
          updatedAt: FieldValue.serverTimestamp(),
        };

        tx.set(adminWalletR, nextAdminDoc, { merge: true });
        tx.set(staffWalletR, nextStaffDoc, { merge: true });

        writeLedgerDual(tx, {
          id: `led_alloc_out_${refId}`,
          workspaceId,
          uid: adminUid,
          ledgerType: 'admin_allocation_debit',
          type: 'admin_allocation_debit',
          bucket: 'purchased_wallet',
          delta: -safeAmount,
          balanceAfter: nextAdminPurchased + nextAdminAllocated,
          referenceId: refId,
          actorUid: adminUid,
          counterpartyUid: staffUid,
          originalPurchaserUid: adminUid,
          reason: reason.slice(0, 200),
          createdAtMs: nowMs,
        });
        writeLedgerDual(tx, {
          id: `led_alloc_in_${refId}`,
          workspaceId,
          uid: staffUid,
          ledgerType: 'admin_allocation_credit',
          type: 'admin_allocation_credit',
          bucket: 'allocated_wallet',
          delta: safeAmount,
          balanceAfter:
            Math.max(0, Math.floor(Number(staffData.purchasedRemaining) || 0)) + nextStaffAllocated,
          referenceId: refId,
          actorUid: adminUid,
          counterpartyUid: adminUid,
          originalPurchaserUid: adminUid,
          lotId: createdLotIds[0],
          reason: reason.slice(0, 200),
          createdAtMs: nowMs,
        });

        return {
          adminWallet: toWalletSnapshot(workspaceId, adminUid, nextAdminDoc),
          staffWallet: toWalletSnapshot(workspaceId, staffUid, nextStaffDoc),
          createdLotIds,
          deduplicated: false,
        };
      });
    },

    async reserveCredit(input) {
      const db = getDb();
      const nowMs = input.nowMs ?? Date.now();
      return db.runTransaction(async (tx) => {
        const rDocRef = resRef(input.workspaceId, input.reservationId);
        const wRef = wsRef(input.workspaceId);
        const uwRef = userWalletRef(input.uid);
        const fRef = freeGrantRef(input.uid);
        const msRef = memberSettingsRef(input.workspaceId, input.uid);

        const [existingSnap, wSnap, uwSnap, fSnap, msSnap, lotsSnap] = await Promise.all([
          tx.get(rDocRef),
          tx.get(wRef),
          tx.get(uwRef),
          tx.get(fRef),
          tx.get(msRef),
          tx.get(lotCol().where('ownerUid', '==', input.uid)),
        ]);

        if (existingSnap.exists) {
          const existing = existingSnap.data() as AiReservationRecord;
          if (
            input.payloadSha256 &&
            existing.payloadSha256 &&
            existing.payloadSha256 !== input.payloadSha256
          ) {
            throw new AiCreditError(
              409,
              'IDEMPOTENCY_KEY_CONFLICT',
              'Idempotency-Key was reused with a different request payload.'
            );
          }
          const freeData = fSnap.exists ? (fSnap.data() as AiFreeEntitlementGrant) : emptyFreeGrant(input.uid, nowMs);
          const uwData = uwSnap.exists ? uwSnap.data() || {} : {};
          const remPaid =
            Math.max(0, Math.floor(Number(uwData.purchasedRemaining) || 0)) +
            Math.max(0, Math.floor(Number(uwData.allocatedRemaining) || 0));
          return {
            ok: true as const,
            deduplicated: true,
            reservation: existing,
            bucket: existing.bucket,
            remainingStarterForAdmin: input.role === 'company_admin' ? freeData.remaining : null,
            remainingWalletPurchased: remPaid,
          };
        }

        if (!wSnap.exists) {
          throw new AiCreditError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
        }

        const wsData = wSnap.data() || {};

        if (input.role === 'company_staff' && msSnap.exists && msSnap.data()?.aiAccessEnabled === false) {
          throw new AiCreditError(
            403,
            'MEMBER_AI_DISABLED',
            'Your Company Admin has disabled Veylo AI access for your account.'
          );
        }

        if (wsData.aiWalletMigrationStatus === 'in_progress') {
          throw new AiCreditError(
            409,
            'AI_WALLET_MIGRATING',
            'Your AI wallet is being updated. Please retry in a few seconds.'
          );
        }

        const uwData = (uwSnap.exists ? uwSnap.data() : emptyPersonalWalletDoc(input.uid, input.workspaceId)) as Record<string, unknown>;
        if (uwData.aiRefundHold === true) {
          throw new AiCreditError(
            402,
            'AI_REFUND_HOLD',
            'Your AI wallet is temporarily paused due to a payment refund or dispute shortfall.'
          );
        }
        if (wsData.aiWalletMigrationStatus === 'quarantined' || (Number(uwData.quarantinedCredits) || 0) > 0) {
          throw new AiCreditError(
            409,
            'AI_WALLET_QUARANTINED',
            'Your AI balance is under migration review. No credits were deducted.'
          );
        }

        const freeData = fSnap.exists ? (fSnap.data() as AiFreeEntitlementGrant) : emptyFreeGrant(input.uid, nowMs);
        const canUseFree = input.role === 'company_admin' && freeData.granted && freeData.remaining > 0;

        let bucket: AiCreditBucket;
        let balanceAfter = 0;
        let nextFreeRemaining = input.role === 'company_admin' ? freeData.remaining : 0;
        let nextPurchased = Math.max(0, Math.floor(Number(uwData.purchasedRemaining) || 0));
        let nextAllocated = Math.max(0, Math.floor(Number(uwData.allocatedRemaining) || 0));
        const lotAllocations: AiReservationLotAllocation[] = [];

        if (canUseFree) {
          bucket = 'free_lifetime';
          nextFreeRemaining = freeData.remaining - 1;
          balanceAfter = nextFreeRemaining;
          tx.set(
            fRef,
            {
              ...freeData,
              remaining: nextFreeRemaining,
              reserved: (freeData.reserved || 0) + 1,
              updatedAtMs: nowMs,
            },
            { merge: true }
          );
        } else {
          const spendableLots = lotsSnap.docs
            .map((d) => d.data() as AiPurchaseLot)
            .filter((l) => isLotSpendable(l))
            .sort((a, b) => a.createdAtMs - b.createdAtMs);

          const chosenLot = spendableLots[0];
          if (!chosenLot) {
            throw new AiCreditError(
              402,
              'INSUFFICIENT_AI_CREDITS',
              input.role === 'company_admin'
                ? 'You have 0 Veylo AI requests remaining. Purchase an AI Request Pack ($5 / $10 / $15) to continue.'
                : 'You have 0 Veylo AI requests remaining in your personal wallet. Ask your Company Admin to purchase or allocate AI requests for you.'
            );
          }

          const isDirect = isDirectPurchaseSource(chosenLot.sourceType);
          bucket = isDirect ? 'purchased_wallet' : 'allocated_wallet';
          const nextLotRem = chosenLot.remainingCredits - 1;
          tx.set(
            lotRef(chosenLot.lotId),
            {
              remainingCredits: nextLotRem,
              reservedCredits: (chosenLot.reservedCredits || 0) + 1,
              updatedAtMs: nowMs,
            },
            { merge: true }
          );

          lotAllocations.push({
            lotId: chosenLot.lotId,
            amount: 1,
            sourceType: chosenLot.sourceType,
            originalPurchaserUid: chosenLot.originalPurchaserUid,
            paymentId: chosenLot.paymentId,
            packId: chosenLot.packId,
          });

          if (isDirect) {
            nextPurchased = Math.max(0, nextPurchased - 1);
          } else {
            nextAllocated = Math.max(0, nextAllocated - 1);
          }
          balanceAfter = nextPurchased + nextAllocated;

          tx.set(
            uwRef,
            {
              ...uwData,
              uid: input.uid,
              primaryWorkspaceId: uwData.primaryWorkspaceId || input.workspaceId,
              purchasedRemaining: nextPurchased,
              allocatedRemaining: nextAllocated,
              reservedCredits: Math.max(0, Math.floor(Number(uwData.reservedCredits) || 0)) + 1,
              updatedAtMs: nowMs,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }

        const record: AiReservationRecord = {
          reservationId: input.reservationId,
          jobId: input.jobId,
          workspaceId: input.workspaceId,
          uid: input.uid,
          role: input.role,
          bucket,
          idempotencyKey: input.idempotencyKey ?? null,
          payloadSha256: input.payloadSha256 ?? null,
          lotAllocations,
          status: 'reserved',
          progressEvent: 'credits_reserved',
          taskType: input.taskType,
          amount: 1,
          attemptId: null,
          attemptsCount: 0,
          providerDispatchStarted: false,
          inputSpoolId: input.inputSpoolId ?? null,
          resultSpoolId: null,
          resultSha256: null,
          resultAcknowledgedAt: null,
          lockKey: input.lockKey ?? null,
          lockToken: input.lockToken ?? null,
          leaseExpiresAtMs: nowMs + 90_000,
          outputPersistedAtMs: null,
          refundedAtMs: null,
          completedAtMs: null,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
          lastErrorSafe: null,
          history: [
            { event: 'request_received', atMs: nowMs },
            { event: 'credits_reserved', atMs: nowMs },
          ],
        };
        tx.set(rDocRef, record);
        tx.set(globalResRef(input.reservationId), record);

        writeLedgerDual(tx, {
          id: `led_res_${cleanId(input.reservationId)}`,
          workspaceId: input.workspaceId,
          uid: input.uid,
          ledgerType: 'reservation_hold',
          type: 'reservation_hold',
          bucket,
          delta: -1,
          balanceAfter,
          referenceId: input.reservationId,
          lotId: lotAllocations[0]?.lotId,
          paymentId: lotAllocations[0]?.paymentId,
          originalPurchaserUid: lotAllocations[0]?.originalPurchaserUid || input.uid,
          reason: input.taskType,
          createdAtMs: nowMs,
        });

        return {
          ok: true as const,
          deduplicated: false,
          reservation: record,
          bucket,
          remainingStarterForAdmin: input.role === 'company_admin' ? nextFreeRemaining : null,
          remainingWalletPurchased: nextPurchased + nextAllocated,
        };
      });
    },

    async getReservation(workspaceId, reservationId) {
      const snap = await resRef(workspaceId, reservationId).get();
      return snap.exists ? (snap.data() as AiReservationRecord) : null;
    },

    async getReservationByJobId(workspaceId, jobId) {
      const snap = await wsRef(workspaceId)
        .collection('ai_reservations')
        .where('jobId', '==', jobId)
        .limit(1)
        .get();
      if (snap.empty) return null;
      return snap.docs[0].data() as AiReservationRecord;
    },

    async markQueued(workspaceId, reservationId, jobId, nowMs = Date.now()) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const ref = resRef(workspaceId, reservationId);
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'AI request reservation not found.');
        }
        const rec = snap.data() as AiReservationRecord;
        if (TERMINAL_STATUSES.has(rec.status)) return rec;
        const updated: AiReservationRecord = {
          ...rec,
          jobId,
          status: 'queued',
          leaseExpiresAtMs: nowMs + 180_000,
          updatedAtMs: nowMs,
        };
        tx.set(ref, updated);
        tx.set(globalResRef(reservationId), updated);
        return updated;
      });
    },

    async markPayloadPrepared(workspaceId, reservationId, nowMs = Date.now()) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const ref = resRef(workspaceId, reservationId);
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'AI request reservation not found.');
        }
        const rec = snap.data() as AiReservationRecord;
        if (TERMINAL_STATUSES.has(rec.status)) return rec;
        const updated: AiReservationRecord = {
          ...rec,
          progressEvent: 'payload_prepared',
          updatedAtMs: nowMs,
          history: appendEvent(rec, 'payload_prepared', nowMs),
        };
        tx.set(ref, updated);
        tx.set(globalResRef(reservationId), updated);
        return updated;
      });
    },

    async markProcessingAttempt({
      workspaceId,
      reservationId,
      attemptId,
      leaseDurationMs,
      providerDispatchStarted,
      nowMs = Date.now(),
    }) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const ref = resRef(workspaceId, reservationId);
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'AI request reservation not found.');
        }
        const rec = snap.data() as AiReservationRecord;
        if (TERMINAL_STATUSES.has(rec.status)) return rec;
        const updated: AiReservationRecord = {
          ...rec,
          status: 'processing',
          progressEvent: 'processing',
          attemptId,
          attemptsCount: rec.attemptId === attemptId ? rec.attemptsCount : rec.attemptsCount + 1,
          providerDispatchStarted: rec.providerDispatchStarted || providerDispatchStarted,
          leaseExpiresAtMs: nowMs + Math.max(15_000, leaseDurationMs),
          updatedAtMs: nowMs,
          history:
            rec.progressEvent === 'processing' && rec.attemptId === attemptId
              ? rec.history
              : appendEvent(rec, 'processing', nowMs),
        };
        tx.set(ref, updated);
        tx.set(globalResRef(reservationId), updated);
        return updated;
      });
    },

    async markRetryPending(workspaceId, reservationId, attemptId, safeReason, nowMs = Date.now()) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const ref = resRef(workspaceId, reservationId);
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'AI request reservation not found.');
        }
        const rec = snap.data() as AiReservationRecord;
        if (TERMINAL_STATUSES.has(rec.status) || rec.outputPersistedAtMs) return rec;
        if (rec.attemptId && rec.attemptId !== attemptId) return rec;
        const updated: AiReservationRecord = {
          ...rec,
          status: 'retry_pending',
          progressEvent: 'retry_pending',
          leaseExpiresAtMs: nowMs + 180_000,
          updatedAtMs: nowMs,
          lastErrorSafe: safeReason ? safeReason.slice(0, 200) : rec.lastErrorSafe,
          history: appendEvent(rec, 'retry_pending', nowMs),
        };
        tx.set(ref, updated);
        tx.set(globalResRef(reservationId), updated);
        return updated;
      });
    },

    async markResponseReceived(workspaceId, reservationId, attemptId, nowMs = Date.now()) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const ref = resRef(workspaceId, reservationId);
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'AI request reservation not found.');
        }
        const rec = snap.data() as AiReservationRecord;
        if (TERMINAL_STATUSES.has(rec.status)) return rec;
        if (rec.attemptId && rec.attemptId !== attemptId) return rec;
        const updated: AiReservationRecord = {
          ...rec,
          status: 'response_received',
          progressEvent: 'response_received',
          updatedAtMs: nowMs,
          history: appendEvent(rec, 'response_received', nowMs),
        };
        tx.set(ref, updated);
        tx.set(globalResRef(reservationId), updated);
        return updated;
      });
    },

    async markResultPersistedAndComplete({
      workspaceId,
      reservationId,
      attemptId,
      resultSpoolId,
      resultSha256,
      nowMs = Date.now(),
    }) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const ref = resRef(workspaceId, reservationId);
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'AI request reservation not found.');
        }
        const rec = snap.data() as AiReservationRecord;
        if (rec.status === 'completed' || rec.status === 'refunded' || rec.status === 'cancelled') {
          return { reservation: rec, alreadyFinalized: true };
        }

        const fRef = freeGrantRef(rec.uid);
        const uwRef = userWalletRef(rec.uid);
        const lotRefs = (rec.lotAllocations || []).map((a) => lotRef(a.lotId));
        const [fSnap, uwSnap, ...lotSnaps] = await Promise.all([
          tx.get(fRef),
          tx.get(uwRef),
          ...lotRefs.map((r) => tx.get(r)),
        ]);

        let balanceAfter = 0;
        if (rec.bucket === 'free_lifetime') {
          const freeData = (fSnap.exists ? fSnap.data() : emptyFreeGrant(rec.uid, nowMs)) as AiFreeEntitlementGrant;
          balanceAfter = freeData.remaining;
          tx.set(
            fRef,
            {
              ...freeData,
              reserved: Math.max(0, (freeData.reserved || 0) - rec.amount),
              consumed: (freeData.consumed || 0) + rec.amount,
              updatedAtMs: nowMs,
            },
            { merge: true }
          );
        } else {
          const uwData = (uwSnap.exists ? uwSnap.data() : emptyPersonalWalletDoc(rec.uid, rec.workspaceId)) as Record<string, unknown>;
          const purchRem = Math.max(0, Math.floor(Number(uwData.purchasedRemaining) || 0));
          const allocRem = Math.max(0, Math.floor(Number(uwData.allocatedRemaining) || 0));
          balanceAfter = purchRem + allocRem;

          for (let i = 0; i < (rec.lotAllocations || []).length; i++) {
            const alloc = rec.lotAllocations[i];
            const lSnap = lotSnaps[i];
            if (lSnap && lSnap.exists) {
              const lot = lSnap.data() as AiPurchaseLot;
              const nextReserved = Math.max(0, (lot.reservedCredits || 0) - alloc.amount);
              tx.set(
                lotRefs[i],
                {
                  reservedCredits: nextReserved,
                  consumedCredits: (lot.consumedCredits || 0) + alloc.amount,
                  status: lot.remainingCredits === 0 && nextReserved === 0 ? 'depleted' : lot.status,
                  updatedAtMs: nowMs,
                },
                { merge: true }
              );
            }
          }
          tx.set(
            uwRef,
            {
              reservedCredits: Math.max(0, Math.floor(Number(uwData.reservedCredits) || 0) - rec.amount),
              totalUsed: Math.max(0, Math.floor(Number(uwData.totalUsed) || 0)) + rec.amount,
              updatedAtMs: nowMs,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }

        const withPersisted = appendEvent(rec, 'result_persisted', nowMs);
        const withCompleted = [...withPersisted, { event: 'completed' as const, atMs: nowMs }].slice(-40);
        const updated: AiReservationRecord = {
          ...rec,
          status: 'completed',
          progressEvent: 'completed',
          attemptId: attemptId || rec.attemptId,
          resultSpoolId,
          resultSha256,
          outputPersistedAtMs: nowMs,
          completedAtMs: nowMs,
          leaseExpiresAtMs: null,
          updatedAtMs: nowMs,
          expireAt: Timestamp.fromMillis(nowMs + TERMINAL_AI_RESERVATION_TTL_MS),
          history: withCompleted,
        };
        tx.set(ref, updated);
        tx.set(globalResRef(reservationId), updated);

        writeLedgerDual(tx, {
          id: `led_set_${cleanId(rec.reservationId)}`,
          workspaceId: rec.workspaceId,
          uid: rec.uid,
          ledgerType: 'consumption_settle',
          type: 'consumption_settle',
          bucket: rec.bucket,
          delta: 0,
          balanceAfter,
          referenceId: rec.reservationId,
          lotId: rec.lotAllocations[0]?.lotId,
          paymentId: rec.lotAllocations[0]?.paymentId,
          originalPurchaserUid: rec.lotAllocations[0]?.originalPurchaserUid || rec.uid,
          reason: `Completed ${rec.taskType} (-1 request settled)`,
          createdAtMs: nowMs,
        });

        return { reservation: updated, alreadyFinalized: false };
      });
    },

    async markResultAcknowledged(workspaceId, reservationId, callerUid, nowMs = Date.now()) {
      const db = getDb();
      await db.runTransaction(async (tx) => {
        const ref = resRef(workspaceId, reservationId);
        const snap = await tx.get(ref);
        if (!snap.exists) return;
        const rec = snap.data() as AiReservationRecord;
        if (rec.uid !== callerUid) {
          throw new AiCreditError(403, 'FORBIDDEN', 'You can only acknowledge your own AI request.');
        }
        if (rec.resultAcknowledgedAt) return;
        const patched = {
          ...rec,
          resultAcknowledgedAt: new Date(nowMs).toISOString(),
          updatedAtMs: nowMs,
        };
        tx.set(ref, patched, { merge: true });
        tx.set(globalResRef(reservationId), patched, { merge: true });
      });
    },

    async cancelReservationAndRefund({
      workspaceId,
      reservationId,
      callerUid,
      isAdmin,
      reason = 'Cancelled by user.',
      nowMs = Date.now(),
    }) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const ref = resRef(workspaceId, reservationId);
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'AI request reservation not found.');
        }
        const rec = snap.data() as AiReservationRecord;
        if (rec.uid !== callerUid && !isAdmin) {
          throw new AiCreditError(403, 'FORBIDDEN', 'You cannot cancel another user request.');
        }
        if (rec.status === 'completed' || rec.outputPersistedAtMs) {
          return { reservation: rec, refunded: false };
        }
        if (rec.status === 'cancelled' || rec.status === 'refunded') {
          return { reservation: rec, refunded: false };
        }
        if (rec.status === 'processing' && rec.providerDispatchStarted) {
          throw new AiCreditError(
            409,
            'CANNOT_CANCEL_IN_FLIGHT',
            'This Veylo AI request is already generating a response and cannot be cancelled.'
          );
        }
        return applyReservationRefundInTx(tx, rec, reason, 'cancelled', nowMs);
      });
    },

    async refundIdempotent({
      workspaceId,
      reservationId,
      reason,
      allowFromOutcomeUnknown = false,
      nowMs = Date.now(),
    }) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const ref = resRef(workspaceId, reservationId);
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'AI request reservation not found.');
        }
        const rec = snap.data() as AiReservationRecord;
        if (rec.status === 'outcome_unknown' && !allowFromOutcomeUnknown) {
          return { reservation: rec, refunded: false };
        }
        if (rec.status === 'completed' || rec.outputPersistedAtMs) {
          return { reservation: rec, refunded: false };
        }
        return applyReservationRefundInTx(tx, rec, reason, 'refunded', nowMs);
      });
    },

    async reconcileStaleReservation({ workspaceId, reservationId, nowMs = Date.now() }) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const ref = resRef(workspaceId, reservationId);
        const snap = await tx.get(ref);
        if (!snap.exists) {
          throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'AI request reservation not found.');
        }
        const rec = snap.data() as AiReservationRecord;
        if (TERMINAL_STATUSES.has(rec.status) || rec.status === 'outcome_unknown') {
          return { action: 'noop' as const, reservation: rec };
        }
        if (rec.leaseExpiresAtMs && rec.leaseExpiresAtMs > nowMs) {
          return { action: 'noop' as const, reservation: rec };
        }
        if (rec.outputPersistedAtMs && rec.resultSpoolId) {
          const updated: AiReservationRecord = {
            ...rec,
            status: 'completed',
            progressEvent: 'completed',
            completedAtMs: rec.completedAtMs ?? nowMs,
            leaseExpiresAtMs: null,
            updatedAtMs: nowMs,
            expireAt: Timestamp.fromMillis(nowMs + TERMINAL_AI_RESERVATION_TTL_MS),
            history: appendEvent(rec, 'completed', nowMs, 'reconciled'),
          };
          tx.set(ref, updated);
          tx.set(globalResRef(reservationId), updated);
          return { action: 'completed_from_output' as const, reservation: updated };
        }
        if (!rec.providerDispatchStarted) {
          const { reservation } = await applyReservationRefundInTx(
            tx,
            rec,
            'Request expired before processing began; credit refunded.',
            'refunded',
            nowMs
          );
          return { action: 'refunded_pre_dispatch' as const, reservation };
        }
        const updated: AiReservationRecord = {
          ...rec,
          status: 'outcome_unknown',
          progressEvent: 'outcome_unknown',
          leaseExpiresAtMs: null,
          updatedAtMs: nowMs,
          lastErrorSafe: 'Processing status is being reconciled. Your credit has not been charged twice.',
          history: appendEvent(rec, 'outcome_unknown', nowMs),
        };
        tx.set(ref, updated);
        tx.set(globalResRef(reservationId), updated);
        return { action: 'marked_outcome_unknown' as const, reservation: updated };
      });
    },

    async grantPurchasedCredits({
      workspaceId,
      targetUid,
      amount,
      referenceId,
      type = 'purchase',
      actorUid,
      reason,
      nowMs = Date.now(),
    }) {
      const outcome = await this.grantPurchasedAiPackWithLineage({
        workspaceId,
        purchaserUid: actorUid || targetUid,
        recipientUid: targetUid,
        packId: type === 'admin_gift' ? 'admin_gift' : 'custom',
        paymentId: referenceId,
        amountCents: type === 'admin_gift' ? 100 : 500,
        requestsGranted: Math.max(1, Math.floor(amount)),
        reason:
          reason ||
          (type === 'admin_gift'
            ? `Master Admin AI credit gift (+${Math.max(1, Math.floor(amount))} requests)`
            : 'AI Request Pack purchase'),
        nowMs,
      });
      const wallet = outcome.wallet || (await this.getPersonalWallet(targetUid, workspaceId));
      return { wallet, deduplicated: outcome.status === 'duplicate' };
    },

    async previewHandoverCredits({ workspaceId, sourceUid, recipientUid = '' }) {
      const db = getDb();
      const [uwSnap, freeSnap, lotsSnap, resSnap] = await Promise.all([
        userWalletRef(sourceUid).get(),
        freeGrantRef(sourceUid).get(),
        lotCol().where('ownerUid', '==', sourceUid).get(),
        wsRef(workspaceId)
          .collection('ai_reservations')
          .where('uid', '==', sourceUid)
          .get(),
      ]);

      const uwData = uwSnap.exists ? uwSnap.data() || {} : {};
      const freeData = freeSnap.exists ? (freeSnap.data() as AiFreeEntitlementGrant) : emptyFreeGrant(sourceUid);
      const allLots = lotsSnap.docs.map((d) => d.data() as AiPurchaseLot);
      const eligibleLots = allLots.filter((l) => isLotTransferable(l));
      const eligibleCredits = eligibleLots.reduce((sum, l) => sum + l.remainingCredits, 0);
      const excludedFreeCredits = freeData.granted ? Math.max(0, freeData.remaining) : 0;
      const excludedReservedCredits = Math.max(0, Math.floor(Number(uwData.reservedCredits) || 0));
      const excludedFrozenOrQuarantinedCredits =
        Math.max(0, Math.floor(Number(uwData.quarantinedCredits) || 0)) +
        allLots
          .filter((l) => l.status === 'frozen_dispute' || l.status === 'quarantined')
          .reduce((sum, l) => sum + l.remainingCredits + l.frozenCredits, 0);

      const activeReservations = resSnap.docs
        .map((d) => d.data() as AiReservationRecord)
        .filter((r) => ACTIVE_RESERVATION_STATUSES.includes(r.status));

      let blockReason: string | null = null;
      if (activeReservations.length > 0) {
        blockReason = `Departing user has ${activeReservations.length} active AI reservation(s) in flight. Wait for completion or cancellation before finalizing credit handover.`;
      } else if (uwData.aiRefundHold === true) {
        blockReason = 'Departing user wallet has an active refund/dispute shortfall hold.';
      } else if (excludedFrozenOrQuarantinedCredits > 0 && eligibleCredits === 0) {
        blockReason = 'Remaining AI credits are frozen under an active dispute or quarantine review.';
      }

      const blocked = Boolean(blockReason && eligibleCredits > 0) || activeReservations.length > 0;
      return {
        workspaceId,
        sourceUid,
        recipientUid,
        eligibleCredits,
        excludedFreeCredits,
        excludedReservedCredits,
        excludedFrozenOrQuarantinedCredits,
        activeReservationCount: activeReservations.length,
        blocked,
        blockReason,
        status: blocked ? 'blocked' : eligibleCredits === 0 ? 'not_applicable' : 'ready',
        eligibleLotsSummary: eligibleLots.map((l) => ({
          lotId: l.lotId,
          remainingCredits: l.remainingCredits,
          originalPurchaserUid: l.originalPurchaserUid,
          paymentId: l.paymentId,
          packId: l.packId,
        })),
      };
    },

    async executeHandoverCreditTransfer({
      workspaceId,
      sourceUid,
      recipientUid,
      actorUid,
      operationId,
      reason = 'Employee resignation handover',
      nowMs = Date.now(),
    }) {
      if (sourceUid === recipientUid) {
        throw new AiCreditError(400, 'INVALID_RECIPIENT', 'Departing employee and replacement must be different members.');
      }
      const cleanOpId = cleanId(operationId, 128);
      if (!cleanOpId) {
        throw new AiCreditError(400, 'INVALID_OPERATION_ID', 'Handover operationId is required.');
      }
      const db = getDb();

      return db.runTransaction(async (tx) => {
        const opRef = handoverOpRef(cleanOpId);
        const srcWalR = userWalletRef(sourceUid);
        const dstWalR = userWalletRef(recipientUid);
        const [opSnap, srcSnap, dstSnap, srcLotsSnap, activeResSnap] = await Promise.all([
          tx.get(opRef),
          tx.get(srcWalR),
          tx.get(dstWalR),
          tx.get(lotCol().where('ownerUid', '==', sourceUid)),
          tx.get(wsRef(workspaceId).collection('ai_reservations').where('uid', '==', sourceUid)),
        ]);

        if (opSnap.exists) {
          const prev = opSnap.data() as HandoverExecutionResult;
          return { ...prev, deduplicated: true };
        }

        const activeReservations = activeResSnap.docs
          .map((d) => d.data() as AiReservationRecord)
          .filter((r) => ACTIVE_RESERVATION_STATUSES.includes(r.status));
        if (activeReservations.length > 0) {
          throw new AiCreditError(
            409,
            'ACTIVE_AI_RESERVATIONS_EXIST',
            `Cannot transfer AI credits while ${activeReservations.length} AI request(s) are still reserved or processing.`
          );
        }

        const srcData = (srcSnap.exists ? srcSnap.data() : emptyPersonalWalletDoc(sourceUid, workspaceId)) as Record<string, unknown>;
        const dstData = (dstSnap.exists ? dstSnap.data() : emptyPersonalWalletDoc(recipientUid, workspaceId)) as Record<string, unknown>;

        if (srcData.aiRefundHold === true) {
          throw new AiCreditError(
            409,
            'AI_REFUND_HOLD',
            'Departing employee wallet has an unresolved refund/dispute shortfall hold.'
          );
        }

        const eligibleLots = srcLotsSnap.docs
          .map((d) => d.data() as AiPurchaseLot)
          .filter((l) => isLotTransferable(l))
          .sort((a, b) => a.createdAtMs - b.createdAtMs);

        const totalEligible = eligibleLots.reduce((sum, l) => sum + l.remainingCredits, 0);
        if (totalEligible === 0) {
          tx.set(
            memberSettingsRef(workspaceId, sourceUid),
            { workspaceId, uid: sourceUid, aiAccessEnabled: false, updatedByUid: actorUid, updatedAt: FieldValue.serverTimestamp() },
            { merge: true }
          );
          const result: HandoverExecutionResult = {
            status: 'not_applicable',
            operationId: cleanOpId,
            deduplicated: false,
            transferredCredits: 0,
            sourceEligibleBalanceAfter: 0,
            recipientBalanceAfter:
              Math.max(0, Math.floor(Number(dstData.purchasedRemaining) || 0)) +
              Math.max(0, Math.floor(Number(dstData.allocatedRemaining) || 0)),
            transferredLotIds: [],
          };
          tx.set(opRef, { ...result, workspaceId, sourceUid, recipientUid, actorUid, createdAtMs: nowMs });
          return result;
        }

        let debitedDirect = 0;
        let debitedAllocated = 0;
        const transferredLotIds: string[] = [];

        for (let i = 0; i < eligibleLots.length; i++) {
          const lot = eligibleLots[i];
          const amt = lot.remainingCredits;
          if (isDirectPurchaseSource(lot.sourceType)) {
            debitedDirect += amt;
          } else {
            debitedAllocated += amt;
          }

          tx.set(
            lotRef(lot.lotId),
            {
              remainingCredits: 0,
              transferredOutCredits: (lot.transferredOutCredits || 0) + amt,
              status: lot.reservedCredits === 0 ? 'depleted' : lot.status,
              updatedAtMs: nowMs,
            },
            { merge: true }
          );

          const dstLotId = `lot_ho_${cleanOpId}_${i}`;
          transferredLotIds.push(dstLotId);
          const dstLot: AiPurchaseLot = {
            lotId: dstLotId,
            ownerUid: recipientUid,
            originalPurchaserUid: lot.originalPurchaserUid,
            intendedRecipientUid: recipientUid,
            paymentId: lot.paymentId,
            workspaceId,
            packId: lot.packId,
            amountCents: lot.amountCents,
            currency: lot.currency,
            sourceType: 'staff_handover',
            parentLotId: lot.lotId,
            allocationHistory: [
              ...(lot.allocationHistory || []),
              {
                action: 'handover',
                fromUid: sourceUid,
                toUid: recipientUid,
                amount: amt,
                atMs: nowMs,
                referenceId: cleanOpId,
              },
            ],
            grantedCredits: amt,
            remainingCredits: amt,
            consumedCredits: 0,
            reservedCredits: 0,
            transferredOutCredits: 0,
            refundReversedCredits: 0,
            cumulativeRefundedCents: lot.cumulativeRefundedCents || 0,
            disputeStatus: 'none',
            frozenCredits: 0,
            transferEligible: true,
            status: 'active',
            handoverFromUid: sourceUid,
            handoverOperationId: cleanOpId,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
          };
          tx.set(lotRef(dstLotId), dstLot);
        }

        const nextSrcPurchased = Math.max(0, Math.floor(Number(srcData.purchasedRemaining) || 0) - debitedDirect);
        const nextSrcAllocated = Math.max(0, Math.floor(Number(srcData.allocatedRemaining) || 0) - debitedAllocated);
        const nextDstAllocated = Math.max(0, Math.floor(Number(dstData.allocatedRemaining) || 0)) + totalEligible;
        const recipientBalanceAfter =
          Math.max(0, Math.floor(Number(dstData.purchasedRemaining) || 0)) + nextDstAllocated;

        tx.set(
          srcWalR,
          {
            ...srcData,
            uid: sourceUid,
            purchasedRemaining: nextSrcPurchased,
            allocatedRemaining: nextSrcAllocated,
            totalTransferredOut: Math.max(0, Math.floor(Number(srcData.totalTransferredOut) || 0)) + totalEligible,
            updatedAtMs: nowMs,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        tx.set(
          dstWalR,
          {
            ...dstData,
            uid: recipientUid,
            primaryWorkspaceId: dstData.primaryWorkspaceId || workspaceId,
            allocatedRemaining: nextDstAllocated,
            totalTransferredIn: Math.max(0, Math.floor(Number(dstData.totalTransferredIn) || 0)) + totalEligible,
            updatedAtMs: nowMs,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
        tx.set(
          memberSettingsRef(workspaceId, sourceUid),
          { workspaceId, uid: sourceUid, aiAccessEnabled: false, updatedByUid: actorUid, updatedAt: FieldValue.serverTimestamp() },
          { merge: true }
        );

        const primaryPurchaser = eligibleLots[0]?.originalPurchaserUid || actorUid;
        writeLedgerDual(tx, {
          id: `led_ho_out_${cleanOpId}`,
          workspaceId,
          uid: sourceUid,
          ledgerType: 'handover_debit',
          type: 'handover_debit',
          bucket: 'purchased_wallet',
          delta: -totalEligible,
          balanceAfter: nextSrcPurchased + nextSrcAllocated,
          referenceId: cleanOpId,
          actorUid,
          counterpartyUid: recipientUid,
          originalPurchaserUid: primaryPurchaser,
          paymentId: eligibleLots[0]?.paymentId,
          packId: eligibleLots[0]?.packId,
          reason: reason.slice(0, 200),
          createdAtMs: nowMs,
        });
        writeLedgerDual(tx, {
          id: `led_ho_in_${cleanOpId}`,
          workspaceId,
          uid: recipientUid,
          ledgerType: 'handover_credit',
          type: 'handover_credit',
          bucket: 'allocated_wallet',
          delta: totalEligible,
          balanceAfter: recipientBalanceAfter,
          referenceId: cleanOpId,
          actorUid,
          counterpartyUid: sourceUid,
          originalPurchaserUid: primaryPurchaser,
          paymentId: eligibleLots[0]?.paymentId,
          packId: eligibleLots[0]?.packId,
          lotId: transferredLotIds[0],
          reason: reason.slice(0, 200),
          createdAtMs: nowMs,
        });

        const result: HandoverExecutionResult = {
          status: 'transferred',
          operationId: cleanOpId,
          deduplicated: false,
          transferredCredits: totalEligible,
          sourceEligibleBalanceAfter: 0,
          recipientBalanceAfter,
          transferredLotIds,
        };
        tx.set(opRef, { ...result, workspaceId, sourceUid, recipientUid, actorUid, createdAtMs: nowMs });
        return result;
      });
    },

    async reassignWalletCredits({
      workspaceId,
      sourceUid,
      recipientUid,
      actorUid,
      reason,
      referenceId,
      nowMs = Date.now(),
    }) {
      const opId = referenceId || `ho_${cleanId(workspaceId)}_${cleanId(sourceUid)}_${nowMs}`;
      const res = await this.executeHandoverCreditTransfer({
        workspaceId,
        sourceUid,
        recipientUid,
        actorUid,
        operationId: opId,
        reason,
        nowMs,
      });
      const [source, recipient] = await Promise.all([
        this.getPersonalWallet(sourceUid, workspaceId),
        this.getPersonalWallet(recipientUid, workspaceId),
      ]);
      return {
        source,
        recipient,
        transferredCredits: res.transferredCredits,
        status: res.status,
      };
    },

    async applyDodoRefundWithLineage({
      workspaceId = '',
      paymentId,
      webhookId,
      cumulativeRefundCents,
      refundDeltaCents,
      originalAmountCents,
      reason = 'Dodo payment refund reversal',
      nowMs = Date.now(),
    }) {
      const db = getDb();
      const evKey = `ref_${cleanId(webhookId || `${paymentId}_${cumulativeRefundCents || refundDeltaCents || 0}`)}`;
      return db.runTransaction(async (tx) => {
        const evRef = refundEventRef(evKey);
        const [evSnap, lotsSnap, pGrantSnap] = await Promise.all([
          tx.get(evRef),
          tx.get(lotCol().where('paymentId', '==', paymentId)),
          tx.get(paymentGrantRef(paymentId)),
        ]);

        if (evSnap.exists) {
          const prev = evSnap.data() || {};
          return {
            deduplicated: true,
            reversedAmount: Number(prev.reversedAmount) || 0,
            shortfallAmount: Number(prev.shortfallAmount) || 0,
            purchaserUid: typeof prev.purchaserUid === 'string' ? prev.purchaserUid : null,
            affectedLotIds: Array.isArray(prev.affectedLotIds) ? prev.affectedLotIds : [],
          };
        }

        const lots = lotsSnap.docs
          .map((d) => d.data() as AiPurchaseLot)
          .sort((a, b) => a.createdAtMs - b.createdAtMs);
        const pGrant = pGrantSnap.exists ? pGrantSnap.data() || {} : {};
        const purchaserUid = String(
          pGrant.purchaserUid || lots[0]?.originalPurchaserUid || ''
        ).trim() || null;

        const rootLot = lots.find((l) => l.parentLotId === null) || lots[0];
        const origCredits = Math.max(
          0,
          Math.floor(Number(pGrant.grantedCredits) || rootLot?.grantedCredits || 0)
        );
        const origCents = Math.max(
          1,
          Math.floor(Number(originalAmountCents) || Number(pGrant.amountCents) || rootLot?.amountCents || 1)
        );

        const priorCumulativeCents = Math.max(
          0,
          ...lots.map((l) => Number(l.cumulativeRefundedCents) || 0)
        );
        const nextCumulativeCents = Math.min(
          origCents,
          cumulativeRefundCents !== undefined
            ? Math.max(priorCumulativeCents, Math.floor(cumulativeRefundCents))
            : refundDeltaCents !== undefined
              ? priorCumulativeCents + Math.max(0, Math.floor(refundDeltaCents))
              : origCents
        );

        const priorReversedCredits = lots.reduce((sum, l) => sum + (l.refundReversedCredits || 0), 0);
        const targetTotalReversed = Math.min(
          origCredits,
          Math.floor((origCredits * nextCumulativeCents) / origCents)
        );
        let creditsToReverse = Math.max(0, targetTotalReversed - priorReversedCredits);

        // Pre-read all owner wallets in this payment lineage before mutating
        const ownerUids = Array.from(
          new Set([
            ...lots.map((l) => l.ownerUid),
            ...(purchaserUid ? [purchaserUid] : []),
          ].filter(Boolean))
        );
        const ownerWalSnaps = await Promise.all(ownerUids.map((u) => tx.get(userWalletRef(u))));
        const ownerWalMap = new Map<string, Record<string, unknown>>();
        ownerUids.forEach((u, i) => {
          ownerWalMap.set(
            u,
            (ownerWalSnaps[i].exists ? ownerWalSnaps[i].data() : emptyPersonalWalletDoc(u, workspaceId)) as Record<string, unknown>
          );
        });

        let reversedTotal = 0;
        const affectedLotIds: string[] = [];

        // Reverse remaining unused credits across lots descended from this paymentId cleanly (no negative balances)
        for (const lot of lots) {
          if (creditsToReverse <= 0) {
            tx.set(lotRef(lot.lotId), { cumulativeRefundedCents: nextCumulativeCents, updatedAtMs: nowMs }, { merge: true });
            continue;
          }
          const available = Math.max(0, lot.remainingCredits);
          const take = Math.min(creditsToReverse, available);
          creditsToReverse -= take;
          reversedTotal += take;
          if (take > 0) affectedLotIds.push(lot.lotId);

          const nextLotRem = lot.remainingCredits - take;
          const isFullRefund = nextCumulativeCents >= origCents;
          tx.set(
            lotRef(lot.lotId),
            {
              remainingCredits: nextLotRem,
              refundReversedCredits: (lot.refundReversedCredits || 0) + take,
              cumulativeRefundedCents: nextCumulativeCents,
              status: nextLotRem === 0 && (isFullRefund || lot.refundReversedCredits + take >= lot.grantedCredits) ? 'refunded' : lot.status,
              transferEligible: isFullRefund ? false : lot.transferEligible,
              updatedAtMs: nowMs,
            },
            { merge: true }
          );

          if (take > 0) {
            const oWal = ownerWalMap.get(lot.ownerUid)!;
            if (isDirectPurchaseSource(lot.sourceType)) {
              oWal.purchasedRemaining = Math.max(0, Math.floor(Number(oWal.purchasedRemaining) || 0) - take);
            } else {
              oWal.allocatedRemaining = Math.max(0, Math.floor(Number(oWal.allocatedRemaining) || 0) - take);
            }
            const balAfter =
              Math.max(0, Math.floor(Number(oWal.purchasedRemaining) || 0)) +
              Math.max(0, Math.floor(Number(oWal.allocatedRemaining) || 0));
            writeLedgerDual(tx, {
              id: `led_ref_${cleanId(evKey)}_${cleanId(lot.lotId, 40)}`,
              workspaceId: workspaceId || lot.workspaceId,
              uid: lot.ownerUid,
              ledgerType: 'refund_reversal',
              type: 'refund_reversal',
              bucket: isDirectPurchaseSource(lot.sourceType) ? 'purchased_wallet' : 'allocated_wallet',
              delta: -take,
              balanceAfter: balAfter,
              referenceId: paymentId,
              originalPurchaserUid: purchaserUid || undefined,
              paymentId,
              packId: lot.packId,
              lotId: lot.lotId,
              reason: reason.slice(0, 200),
              createdAtMs: nowMs,
            });
          }
        }

        const shortfallAmount = creditsToReverse;
        if (shortfallAmount > 0 && purchaserUid) {
          const pWal = ownerWalMap.get(purchaserUid)!;
          pWal.aiRefundHold = true;
          pWal.shortfallCredits = Math.max(0, Math.floor(Number(pWal.shortfallCredits) || 0)) + shortfallAmount;
          pWal.shortfallPaymentId = paymentId;
          const pBal =
            Math.max(0, Math.floor(Number(pWal.purchasedRemaining) || 0)) +
            Math.max(0, Math.floor(Number(pWal.allocatedRemaining) || 0));
          writeLedgerDual(tx, {
            id: `led_short_${cleanId(evKey)}`,
            workspaceId: workspaceId || rootLot?.workspaceId || '',
            uid: purchaserUid,
            ledgerType: 'refund_shortfall',
            type: 'refund_shortfall',
            bucket: 'purchased_wallet',
            delta: 0,
            balanceAfter: pBal,
            referenceId: paymentId,
            originalPurchaserUid: purchaserUid,
            paymentId,
            packId: rootLot?.packId,
            reason: `Refund shortfall of ${shortfallAmount} already-consumed requests recorded against original purchaser.`,
            createdAtMs: nowMs,
          });
        }

        for (const [uidKey, wDoc] of ownerWalMap.entries()) {
          tx.set(
            userWalletRef(uidKey),
            {
              ...wDoc,
              updatedAtMs: nowMs,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }

        const out = {
          deduplicated: false,
          reversedAmount: reversedTotal,
          shortfallAmount,
          purchaserUid,
          affectedLotIds,
        };
        tx.set(evRef, { ...out, paymentId, webhookId, createdAtMs: nowMs });
        return out;
      });
    },

    async applyDodoDisputeWithLineage({
      workspaceId = '',
      paymentId,
      webhookId,
      status,
      amountCents,
      nowMs = Date.now(),
    }) {
      const db = getDb();
      const evKey = `disp_${status}_${cleanId(webhookId || paymentId)}`;
      return db.runTransaction(async (tx) => {
        const evRef = refundEventRef(evKey);
        const [evSnap, lotsSnap, pGrantSnap] = await Promise.all([
          tx.get(evRef),
          tx.get(lotCol().where('paymentId', '==', paymentId)),
          tx.get(paymentGrantRef(paymentId)),
        ]);

        if (evSnap.exists) {
          const prev = evSnap.data() || {};
          return {
            deduplicated: true,
            frozenAmount: Number(prev.frozenAmount) || 0,
            releasedAmount: Number(prev.releasedAmount) || 0,
            reversedAmount: Number(prev.reversedAmount) || 0,
            shortfallAmount: Number(prev.shortfallAmount) || 0,
            purchaserUid: typeof prev.purchaserUid === 'string' ? prev.purchaserUid : null,
          };
        }

        const lots = lotsSnap.docs
          .map((d) => d.data() as AiPurchaseLot)
          .sort((a, b) => a.createdAtMs - b.createdAtMs);
        const pGrant = pGrantSnap.exists ? pGrantSnap.data() || {} : {};
        const purchaserUid = String(
          pGrant.purchaserUid || lots[0]?.originalPurchaserUid || ''
        ).trim() || null;

        const ownerUids = Array.from(
          new Set([...lots.map((l) => l.ownerUid), ...(purchaserUid ? [purchaserUid] : [])].filter(Boolean))
        );
        const ownerWalSnaps = await Promise.all(ownerUids.map((u) => tx.get(userWalletRef(u))));
        const ownerWalMap = new Map<string, Record<string, unknown>>();
        ownerUids.forEach((u, i) => {
          ownerWalMap.set(
            u,
            (ownerWalSnaps[i].exists ? ownerWalSnaps[i].data() : emptyPersonalWalletDoc(u, workspaceId)) as Record<string, unknown>
          );
        });

        let frozenAmount = 0;
        let releasedAmount = 0;
        let reversedAmount = 0;
        let shortfallAmount = 0;

        if (status === 'opened') {
          for (const lot of lots) {
            const toFreeze = Math.max(0, lot.remainingCredits);
            frozenAmount += toFreeze;
            tx.set(
              lotRef(lot.lotId),
              {
                remainingCredits: 0,
                frozenCredits: (lot.frozenCredits || 0) + toFreeze,
                disputeStatus: 'open',
                transferEligible: false,
                status: 'frozen_dispute',
                updatedAtMs: nowMs,
              },
              { merge: true }
            );
            if (toFreeze > 0) {
              const oWal = ownerWalMap.get(lot.ownerUid)!;
              if (isDirectPurchaseSource(lot.sourceType)) {
                oWal.purchasedRemaining = Math.max(0, Math.floor(Number(oWal.purchasedRemaining) || 0) - toFreeze);
              } else {
                oWal.allocatedRemaining = Math.max(0, Math.floor(Number(oWal.allocatedRemaining) || 0) - toFreeze);
              }
              const balAfter =
                Math.max(0, Math.floor(Number(oWal.purchasedRemaining) || 0)) +
                Math.max(0, Math.floor(Number(oWal.allocatedRemaining) || 0));
              writeLedgerDual(tx, {
                id: `led_disp_fr_${cleanId(evKey)}_${cleanId(lot.lotId, 40)}`,
                workspaceId: workspaceId || lot.workspaceId,
                uid: lot.ownerUid,
                ledgerType: 'dispute_freeze',
                type: 'dispute_freeze',
                bucket: isDirectPurchaseSource(lot.sourceType) ? 'purchased_wallet' : 'allocated_wallet',
                delta: -toFreeze,
                balanceAfter: balAfter,
                referenceId: paymentId,
                originalPurchaserUid: purchaserUid || undefined,
                paymentId,
                packId: lot.packId,
                lotId: lot.lotId,
                reason: `Dispute opened for payment ${paymentId}; ${toFreeze} credits frozen.`,
                createdAtMs: nowMs,
              });
            }
          }
        } else if (status === 'won') {
          for (const lot of lots) {
            const toRelease = Math.max(0, lot.frozenCredits || 0);
            releasedAmount += toRelease;
            const nextRem = lot.remainingCredits + toRelease;
            tx.set(
              lotRef(lot.lotId),
              {
                remainingCredits: nextRem,
                frozenCredits: 0,
                disputeStatus: 'won',
                transferEligible: true,
                status: nextRem > 0 ? 'active' : 'depleted',
                updatedAtMs: nowMs,
              },
              { merge: true }
            );
            if (toRelease > 0) {
              const oWal = ownerWalMap.get(lot.ownerUid)!;
              if (isDirectPurchaseSource(lot.sourceType)) {
                oWal.purchasedRemaining = Math.max(0, Math.floor(Number(oWal.purchasedRemaining) || 0)) + toRelease;
              } else {
                oWal.allocatedRemaining = Math.max(0, Math.floor(Number(oWal.allocatedRemaining) || 0)) + toRelease;
              }
              const balAfter =
                Math.max(0, Math.floor(Number(oWal.purchasedRemaining) || 0)) +
                Math.max(0, Math.floor(Number(oWal.allocatedRemaining) || 0));
              writeLedgerDual(tx, {
                id: `led_disp_rl_${cleanId(evKey)}_${cleanId(lot.lotId, 40)}`,
                workspaceId: workspaceId || lot.workspaceId,
                uid: lot.ownerUid,
                ledgerType: 'dispute_release',
                type: 'dispute_release',
                bucket: isDirectPurchaseSource(lot.sourceType) ? 'purchased_wallet' : 'allocated_wallet',
                delta: toRelease,
                balanceAfter: balAfter,
                referenceId: paymentId,
                originalPurchaserUid: purchaserUid || undefined,
                paymentId,
                packId: lot.packId,
                lotId: lot.lotId,
                reason: `Dispute won for payment ${paymentId}; ${toRelease} credits restored.`,
                createdAtMs: nowMs,
              });
            }
          }
          if (purchaserUid && ownerWalMap.has(purchaserUid)) {
            const pWal = ownerWalMap.get(purchaserUid)!;
            if (pWal.shortfallPaymentId === paymentId) {
              pWal.aiRefundHold = false;
              pWal.shortfallCredits = 0;
              pWal.shortfallPaymentId = null;
            }
          }
        } else {
          // dispute.lost — permanently reverse frozen/remaining credits and record shortfall on purchaser
          const grantedTotal = Math.max(
            0,
            Math.floor(Number(pGrant.grantedCredits) || lots.find((l) => l.parentLotId === null)?.grantedCredits || 0)
          );
          let alreadyAccountedReversed = 0;
          for (const lot of lots) {
            const rev = Math.max(0, lot.frozenCredits || 0) + Math.max(0, lot.remainingCredits || 0);
            reversedAmount += rev;
            alreadyAccountedReversed += rev + (lot.refundReversedCredits || 0);
            tx.set(
              lotRef(lot.lotId),
              {
                remainingCredits: 0,
                frozenCredits: 0,
                refundReversedCredits: (lot.refundReversedCredits || 0) + rev,
                disputeStatus: 'lost',
                transferEligible: false,
                status: 'refunded',
                updatedAtMs: nowMs,
              },
              { merge: true }
            );
            if (lot.remainingCredits > 0) {
              const oWal = ownerWalMap.get(lot.ownerUid)!;
              if (isDirectPurchaseSource(lot.sourceType)) {
                oWal.purchasedRemaining = Math.max(0, Math.floor(Number(oWal.purchasedRemaining) || 0) - lot.remainingCredits);
              } else {
                oWal.allocatedRemaining = Math.max(0, Math.floor(Number(oWal.allocatedRemaining) || 0) - lot.remainingCredits);
              }
            }
          }
          shortfallAmount = Math.max(0, grantedTotal - alreadyAccountedReversed);
          if (shortfallAmount > 0 && purchaserUid) {
            const pWal = ownerWalMap.get(purchaserUid)!;
            pWal.aiRefundHold = true;
            pWal.shortfallCredits = Math.max(0, Math.floor(Number(pWal.shortfallCredits) || 0)) + shortfallAmount;
            pWal.shortfallPaymentId = paymentId;
            writeLedgerDual(tx, {
              id: `led_disp_short_${cleanId(evKey)}`,
              workspaceId: workspaceId || lots[0]?.workspaceId || '',
              uid: purchaserUid,
              ledgerType: 'refund_shortfall',
              type: 'refund_shortfall',
              bucket: 'purchased_wallet',
              delta: 0,
              balanceAfter:
                Math.max(0, Math.floor(Number(pWal.purchasedRemaining) || 0)) +
                Math.max(0, Math.floor(Number(pWal.allocatedRemaining) || 0)),
              referenceId: paymentId,
              originalPurchaserUid: purchaserUid,
              paymentId,
              reason: `Dispute lost (${amountCents || 0}c); ${shortfallAmount} consumed credits recorded as shortfall.`,
              createdAtMs: nowMs,
            });
          }
        }

        for (const [uidKey, wDoc] of ownerWalMap.entries()) {
          tx.set(
            userWalletRef(uidKey),
            {
              ...wDoc,
              updatedAtMs: nowMs,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        }

        const out = {
          deduplicated: false,
          frozenAmount,
          releasedAmount,
          reversedAmount,
          shortfallAmount,
          purchaserUid,
        };
        tx.set(evRef, { ...out, paymentId, webhookId, status, createdAtMs: nowMs });
        return out;
      });
    },

    async forfeitUserCreditsOnAccountDeletion({
      uid,
      workspaceId = '',
      reason = 'Self-service personal account deletion forfeiture',
      nowMs = Date.now(),
    }) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const uwRef = userWalletRef(uid);
        const fRef = freeGrantRef(uid);
        const [uwSnap, fSnap, lotsSnap] = await Promise.all([
          tx.get(uwRef),
          tx.get(fRef),
          tx.get(lotCol().where('ownerUid', '==', uid)),
        ]);

        const uwData = (uwSnap.exists ? uwSnap.data() : emptyPersonalWalletDoc(uid, workspaceId)) as Record<string, unknown>;
        const fData = fSnap.exists ? (fSnap.data() as AiFreeEntitlementGrant) : emptyFreeGrant(uid, nowMs);

        const purchasedRem = Math.max(0, Math.floor(Number(uwData.purchasedRemaining) || 0));
        const allocatedRem = Math.max(0, Math.floor(Number(uwData.allocatedRemaining) || 0));
        const paidRem = purchasedRem + allocatedRem;
        const freeRem = fData.granted ? Math.max(0, fData.remaining) : 0;

        if (paidRem === 0 && freeRem === 0) {
          return {
            forfeitedPurchasedAndAllocated: 0,
            forfeitedFree: 0,
            alreadyZero: true,
          };
        }

        const wsId = workspaceId || String(uwData.primaryWorkspaceId || fData.workspaceId || '');

        for (const docSnap of lotsSnap.docs) {
          const lot = docSnap.data() as AiPurchaseLot;
          if (lot.remainingCredits > 0 || lot.status === 'active') {
            tx.set(
              docSnap.ref,
              {
                remainingCredits: 0,
                status: 'forfeited',
                transferEligible: false,
                updatedAtMs: nowMs,
              },
              { merge: true }
            );
          }
        }

        if (fSnap.exists) {
          tx.set(
            fRef,
            {
              remaining: 0,
              forfeitedAtMs: nowMs,
              updatedAtMs: nowMs,
            },
            { merge: true }
          );
        }

        tx.set(
          uwRef,
          {
            purchasedRemaining: 0,
            allocatedRemaining: 0,
            deletedAccountForfeitedAtMs: nowMs,
            updatedAtMs: nowMs,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        if (paidRem > 0) {
          writeLedgerDual(tx, {
            id: `led_forf_paid_${cleanId(uid)}_${nowMs}`,
            workspaceId: wsId,
            uid,
            ledgerType: 'deletion_forfeit',
            type: 'deletion_forfeit',
            bucket: purchasedRem >= allocatedRem ? 'purchased_wallet' : 'allocated_wallet',
            delta: -paidRem,
            balanceAfter: 0,
            referenceId: `acct_del_${uid}_${nowMs}`,
            reason: `${reason} (${paidRem} purchased/allocated requests forfeited)`.slice(0, 200),
            createdAtMs: nowMs,
          });
        }
        if (freeRem > 0) {
          writeLedgerDual(tx, {
            id: `led_forf_free_${cleanId(uid)}_${nowMs}`,
            workspaceId: wsId,
            uid,
            ledgerType: 'deletion_forfeit',
            type: 'deletion_forfeit',
            bucket: 'free_lifetime',
            delta: -freeRem,
            balanceAfter: 0,
            referenceId: `acct_del_${uid}_${nowMs}`,
            reason: `${reason} (${freeRem} free requests forfeited)`.slice(0, 200),
            createdAtMs: nowMs,
          });
        }

        return {
          forfeitedPurchasedAndAllocated: paidRem,
          forfeitedFree: freeRem,
          alreadyZero: false,
        };
      });
    },

    async auditLegacyMigrationDryRun(workspaceId) {
      const db = getDb();
      const wsDocs = workspaceId
        ? [await wsRef(workspaceId).get()].filter((d) => d.exists)
        : (await db.collection('workspaces').limit(200).get()).docs;

      const items: LegacyMigrationAuditItem[] = [];
      let totalRecoverableCredits = 0;
      let totalQuarantinedCredits = 0;
      let workspacesNeedingMigration = 0;
      let workspacesQuarantined = 0;

      for (const wsDoc of wsDocs) {
        const wsData = wsDoc.data() || {};
        const legacySharedPurchased = Math.max(0, Math.floor(Number(wsData.aiPurchasedRemaining) || 0));
        const legacyFreeRemaining = Math.max(0, Math.floor(Number(wsData.aiFreeStarterRemaining) || 0));
        const [legacyWalSnap, paySnap] = await Promise.all([
          wsDoc.ref.collection('ai_wallets').get(),
          wsDoc.ref.collection('payments').where('kind', '==', 'ai_credits').get(),
        ]);

        const ownerUid = String(wsData.ownerId || wsData.ownerUid || wsDoc.id);
        let recoverablePaymentCredits = 0;
        let hasCorrupted = false;

        for (const w of legacyWalSnap.docs) {
          const wd = w.data() || {};
          if (
            (wd.purchasedRemaining !== undefined && Number(wd.purchasedRemaining) < 0) ||
            (wd.totalPurchased !== undefined && Number(wd.totalPurchased) < 0)
          ) {
            hasCorrupted = true;
          }
        }

        if (hasCorrupted || wsData.aiWalletMigrationStatus === 'quarantined') {
          workspacesQuarantined += 1;
          totalQuarantinedCredits += legacySharedPurchased;
          items.push({
            workspaceId: wsDoc.id,
            action: 'quarantine_ambiguous',
            reason: 'Corrupted or previously quarantined legacy balance metadata requires manual review.',
            legacySharedPurchased,
            legacyFreeRemaining,
            userWalletsFound: legacyWalSnap.size,
            recoverablePaymentCredits: 0,
            quarantinedCredits: legacySharedPurchased,
          });
          continue;
        }

        for (const p of paySnap.docs) {
          const pd = p.data() || {};
          if (pd.status === 'succeeded') {
            recoverablePaymentCredits += Math.max(0, Math.floor(Number(pd.requestsGranted) || 0));
          }
        }

        const hasLegacySharedToMove =
          legacySharedPurchased > 0 && wsData.aiWalletMigrationVersion !== 2;
        if (hasLegacySharedToMove || legacyWalSnap.size > 0) {
          workspacesNeedingMigration += 1;
          const attribGuess =
            paySnap.docs.length > 0 ? Math.min(legacySharedPurchased, recoverablePaymentCredits) : 0;
          const unattrib = Math.max(0, legacySharedPurchased - attribGuess);
          totalRecoverableCredits += attribGuess;
          totalQuarantinedCredits += unattrib;
          items.push({
            workspaceId: wsDoc.id,
            action: unattrib > 0 ? 'quarantine_ambiguous' : 'recover_payment_lot',
            reason:
              unattrib > 0
                ? `${attribGuess} recoverable from AI pack payments; ${unattrib} unattributed shared balance will be quarantined for manual review.`
                : `Recoverable to ${ownerUid} / recipient payment lineage cleanly.`,
            legacySharedPurchased,
            legacyFreeRemaining,
            userWalletsFound: legacyWalSnap.size,
            recoverablePaymentCredits: attribGuess,
            quarantinedCredits: unattrib,
          });
        } else {
          items.push({
            workspaceId: wsDoc.id,
            action: 'clean',
            reason: 'No unmigrated shared pool credits.',
            legacySharedPurchased: 0,
            legacyFreeRemaining,
            userWalletsFound: legacyWalSnap.size,
            recoverablePaymentCredits: 0,
            quarantinedCredits: 0,
          });
        }
      }

      return {
        dryRun: true,
        generatedAtMs: Date.now(),
        workspacesScanned: wsDocs.length,
        workspacesNeedingMigration,
        workspacesQuarantined,
        totalRecoverableCredits,
        totalQuarantinedCredits,
        items,
      };
    },

    async executeLegacyMigrationWithQuarantine({
      workspaceId,
      actorUid,
      nowMs = Date.now(),
    }) {
      const db = getDb();
      const wRef = wsRef(workspaceId);

      const pre = await db.runTransaction(async (tx) => {
        const wSnap = await tx.get(wRef);
        if (!wSnap.exists) throw new AiCreditError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
        const wsData = wSnap.data() || {};
        if (wsData.aiWalletMigrationVersion === 2 && wsData.aiWalletMigrationStatus === 'completed') {
          return { state: 'completed' as const };
        }
        if (wsData.aiWalletMigrationStatus === 'quarantined') {
          return {
            state: 'quarantined' as const,
            reason: String(wsData.aiWalletMigrationNote || 'Workspace migration quarantined.'),
          };
        }
        return { state: 'ready' as const };
      });

      if (pre.state === 'completed') {
        return { status: 'completed', migratedCount: 0, addedPurchasedCredits: 0, deduplicated: true };
      }
      if (pre.state === 'quarantined') {
        return {
          status: 'quarantined',
          migratedCount: 0,
          addedPurchasedCredits: 0,
          quarantinedReason: pre.reason,
          deduplicated: true,
        };
      }

      return db.runTransaction(async (tx) => {
        const [wSnap, legacyWalletsSnap, paySnap] = await Promise.all([
          tx.get(wRef),
          tx.get(wRef.collection('ai_wallets')),
          tx.get(wRef.collection('payments').where('kind', '==', 'ai_credits')),
        ]);
        const wsData = wSnap.data() || {};
        if (wsData.aiWalletMigrationVersion === 2 && wsData.aiWalletMigrationStatus === 'completed') {
          return { status: 'completed', migratedCount: 0, addedPurchasedCredits: 0, deduplicated: true };
        }
        const ownerUid = String(wsData.ownerId || wsData.ownerUid || workspaceId);

        // Validate legacy member wallets first
        for (const d of legacyWalletsSnap.docs) {
          const wd = d.data() || {};
          if (
            (wd.purchasedRemaining !== undefined && (!Number.isFinite(Number(wd.purchasedRemaining)) || Number(wd.purchasedRemaining) < 0)) ||
            (wd.totalPurchased !== undefined && (!Number.isFinite(Number(wd.totalPurchased)) || Number(wd.totalPurchased) < 0)) ||
            (wd.totalUsed !== undefined && (!Number.isFinite(Number(wd.totalUsed)) || Number(wd.totalUsed) < 0))
          ) {
            const reason = `Legacy wallet for member ${d.id} has invalid negative/corrupted balance metadata.`;
            tx.set(
              wRef,
              {
                aiWalletMigrationStatus: 'quarantined',
                aiWalletMigrationNote: reason,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            return {
              status: 'quarantined',
              migratedCount: 0,
              addedPurchasedCredits: 0,
              quarantinedReason: reason,
              deduplicated: false,
            };
          }
        }

        // Migrate any non-zero legacy per-user wallets safely into individual personal wallets
        let migratedCount = 0;
        let addedPurchasedCredits = 0;

        for (const d of legacyWalletsSnap.docs) {
          const wd = d.data() || {};
          const rem = Math.max(0, Math.floor(Number(wd.purchasedRemaining) || 0));
          if (rem === 0 || wd.migratedToIndividualV2AtMs) continue;

          const uRef = userWalletRef(d.id);
          const uSnap = await tx.get(uRef);
          const uData = (uSnap.exists ? uSnap.data() : emptyPersonalWalletDoc(d.id, workspaceId)) as Record<string, unknown>;
          const nextPurchased = Math.max(0, Math.floor(Number(uData.purchasedRemaining) || 0)) + rem;

          const lotId = `lot_mig_v2_${cleanId(workspaceId, 24)}_${cleanId(d.id, 32)}`;
          const lot: AiPurchaseLot = {
            lotId,
            ownerUid: d.id,
            originalPurchaserUid: ownerUid,
            intendedRecipientUid: d.id,
            paymentId: `mig_legacy_${d.id}`,
            workspaceId,
            packId: 'legacy_migration',
            amountCents: 0,
            currency: 'USD',
            sourceType: 'legacy_migration',
            parentLotId: null,
            allocationHistory: [
              {
                action: 'migration',
                fromUid: ownerUid,
                toUid: d.id,
                amount: rem,
                atMs: nowMs,
                referenceId: lotId,
              },
            ],
            grantedCredits: rem,
            remainingCredits: rem,
            consumedCredits: 0,
            reservedCredits: 0,
            transferredOutCredits: 0,
            refundReversedCredits: 0,
            cumulativeRefundedCents: 0,
            disputeStatus: 'none',
            frozenCredits: 0,
            transferEligible: true,
            status: 'active',
            handoverFromUid: null,
            handoverOperationId: null,
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
          };
          tx.set(lotRef(lotId), lot);
          tx.set(
            uRef,
            {
              ...uData,
              uid: d.id,
              primaryWorkspaceId: uData.primaryWorkspaceId || workspaceId,
              purchasedRemaining: nextPurchased,
              totalPurchased: Math.max(0, Math.floor(Number(uData.totalPurchased) || 0)) + rem,
              updatedAtMs: nowMs,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
          tx.set(d.ref, { migratedToIndividualV2AtMs: nowMs }, { merge: true });
          writeLedgerDual(tx, {
            id: `led_mig2_${cleanId(workspaceId, 24)}_${cleanId(d.id, 32)}`,
            workspaceId,
            uid: d.id,
            ledgerType: 'migration_adjustment',
            type: 'migration_adjustment',
            bucket: 'purchased_wallet',
            delta: rem,
            balanceAfter: nextPurchased + Math.max(0, Math.floor(Number(uData.allocatedRemaining) || 0)),
            referenceId: lotId,
            actorUid,
            originalPurchaserUid: ownerUid,
            reason: `Migrated ${rem} legacy wallet requests into personal individual UID wallet`,
            createdAtMs: nowMs,
          });
          migratedCount += 1;
          addedPurchasedCredits += rem;
        }

        // Reconstruct any remaining shared pool balance from authoritative payment records if present
        const legacyShared = Math.max(0, Math.floor(Number(wsData.aiPurchasedRemaining) || 0));
        if (legacyShared > 0) {
          let recoverable = 0;
          const validPays = paySnap.docs
            .map((p) => p.data() || {})
            .filter((p) => p.status === 'succeeded' && Number(p.requestsGranted) > 0);
          for (const p of validPays) {
            recoverable += Math.floor(Number(p.requestsGranted) || 0);
          }
          const attribAmount = Math.min(legacyShared, recoverable);
          const unattribAmount = Math.max(0, legacyShared - attribAmount);

          if (attribAmount > 0) {
            const ownerRef = userWalletRef(ownerUid);
            const ownerSnap = await tx.get(ownerRef);
            const ownerData = (ownerSnap.exists ? ownerSnap.data() : emptyPersonalWalletDoc(ownerUid, workspaceId)) as Record<string, unknown>;
            const nextOwnerPurch = Math.max(0, Math.floor(Number(ownerData.purchasedRemaining) || 0)) + attribAmount;
            const lotId = `lot_mig_ws_${cleanId(workspaceId, 48)}`;
            tx.set(lotRef(lotId), {
              lotId,
              ownerUid,
              originalPurchaserUid: ownerUid,
              intendedRecipientUid: ownerUid,
              paymentId: String(validPays[0]?.paymentId || `mig_ws_${workspaceId}`),
              workspaceId,
              packId: 'legacy_migration',
              amountCents: 0,
              currency: 'USD',
              sourceType: 'legacy_migration',
              parentLotId: null,
              allocationHistory: [
                {
                  action: 'migration',
                  fromUid: workspaceId,
                  toUid: ownerUid,
                  amount: attribAmount,
                  atMs: nowMs,
                  referenceId: lotId,
                },
              ],
              grantedCredits: attribAmount,
              remainingCredits: attribAmount,
              consumedCredits: 0,
              reservedCredits: 0,
              transferredOutCredits: 0,
              refundReversedCredits: 0,
              cumulativeRefundedCents: 0,
              disputeStatus: 'none',
              frozenCredits: 0,
              transferEligible: true,
              status: 'active',
              handoverFromUid: null,
              handoverOperationId: null,
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
            } satisfies AiPurchaseLot);
            tx.set(
              ownerRef,
              {
                ...ownerData,
                uid: ownerUid,
                primaryWorkspaceId: workspaceId,
                purchasedRemaining: nextOwnerPurch,
                quarantinedCredits:
                  Math.max(0, Math.floor(Number(ownerData.quarantinedCredits) || 0)) + unattribAmount,
                ...(unattribAmount > 0
                  ? { quarantineReason: `${unattribAmount} legacy unattributed credits quarantined.` }
                  : {}),
                updatedAtMs: nowMs,
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
            migratedCount += 1;
            addedPurchasedCredits += attribAmount;
          }

          if (unattribAmount > 0) {
            writeLedgerDual(tx, {
              id: `led_mig_quar_${cleanId(workspaceId, 48)}`,
              workspaceId,
              uid: ownerUid,
              ledgerType: 'quarantine',
              type: 'quarantine',
              bucket: 'purchased_wallet',
              delta: 0,
              balanceAfter: 0,
              referenceId: `mig_quar_${workspaceId}`,
              actorUid,
              reason: `Quarantined ${unattribAmount} unattributed legacy shared credits without verified payment provenance`,
              createdAtMs: nowMs,
            });
          }
        }

        tx.set(
          wRef,
          {
            aiPurchasedRemaining: 0,
            aiWalletMigrationStatus: 'completed',
            aiWalletMigrationVersion: 2,
            aiWalletMigrationNote: null,
            aiWalletMigrationCompletedAtMs: nowMs,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );

        return {
          status: 'completed',
          migratedCount,
          addedPurchasedCredits,
          deduplicated: false,
        };
      });
    },

    async listMemberLedger(workspaceId, uid, limit = 50) {
      const snap = await globalLedgerCol()
        .where('uid', '==', uid)
        .limit(Math.max(1, Math.min(200, limit)))
        .get();
      return snap.docs
        .map((d) => d.data() as AiCreditLedgerEntry)
        .filter((e) => !workspaceId || e.workspaceId === workspaceId || !e.workspaceId)
        .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
    },

    async listPersonalLedger(uid, limit = 50) {
      const snap = await globalLedgerCol()
        .where('uid', '==', uid)
        .limit(Math.max(1, Math.min(200, limit)))
        .get();
      return snap.docs
        .map((d) => d.data() as AiCreditLedgerEntry)
        .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
    },

    async listWorkspaceLedger(workspaceId, limit = 100) {
      const snap = await wsLedgerCol(workspaceId)
        .limit(Math.max(1, Math.min(200, limit)))
        .get();
      return snap.docs
        .map((d) => d.data() as AiCreditLedgerEntry)
        .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
    },

    async listStaleReservations(workspaceId, nowMs = Date.now()) {
      const staleAgeCutoffMs = nowMs - 3 * 60_000;
      const snap = workspaceId
        ? await wsRef(workspaceId)
            .collection('ai_reservations')
            .where('status', 'in', ['reserved', 'queued', 'processing', 'retry_pending'])
            .limit(100)
            .get()
        : await getDb()
            .collection('ai_reservations')
            .where('status', 'in', ['reserved', 'queued', 'processing', 'retry_pending'])
            .limit(100)
            .get();
      return snap.docs
        .map((d) => d.data() as AiReservationRecord)
        .filter((r) => {
          if (r.leaseExpiresAtMs !== null && r.leaseExpiresAtMs <= nowMs) {
            return true;
          }
          const lastTouched = Number(r.updatedAtMs || r.createdAtMs || 0);
          return r.leaseExpiresAtMs === null && lastTouched > 0 && lastTouched <= staleAgeCutoffMs;
        });
    },
  };
}

/**
 * STRICTLY FOR UNIT/API TESTS — simulates full transactional individual wallet, lot lineage,
 * free lifetime grant, handover, refund shortfall, dispute freeze, and deletion isolation in-process.
 */
export function createInMemoryAiCreditStoreForTests(options?: {
  starterCredits?: number;
}): AiCreditStore & {
  seedWorkspace(workspaceId: string, freeAdminCredits?: number, aiEnabled?: boolean, ownerUid?: string): void;
  seedUserFreeGrant(uid: string, remaining?: number, workspaceId?: string): void;
  seedLegacyUserWallet(
    workspaceId: string,
    uid: string,
    snapshot: { purchasedRemaining: number; totalPurchased?: number; totalUsed?: number; aiAccessEnabled?: boolean }
  ): void;
  seedLegacySharedPool(workspaceId: string, sharedRemaining: number, ownerUid?: string): void;
} {
  let globalKillSwitch = false;
  const workspaces = new Map<
    string,
    {
      ownerUid: string;
      aiEnabled: boolean;
      legacySharedPurchased: number;
      legacyFreeRemaining: number;
      aiWalletMigrationStatus: AiWalletMigrationStatus;
      aiWalletMigrationVersion: number;
      aiWalletMigrationNote: string | null;
    }
  >();
  const freeGrants = new Map<string, AiFreeEntitlementGrant>();
  const userWallets = new Map<string, Record<string, unknown>>();
  const memberSettings = new Map<string, boolean>();
  const lots = new Map<string, AiPurchaseLot>();
  const paymentGrants = new Map<string, Record<string, unknown>>();
  const checkoutIntents = new Map<string, AiCheckoutIntent>();
  const refundEvents = new Map<string, Record<string, unknown>>();
  const handoverOps = new Map<string, HandoverExecutionResult>();
  const reservations = new Map<string, AiReservationRecord>();
  const ledgers = new Map<string, AiCreditLedgerEntry>();

  const msKey = (ws: string, uid: string) => `${ws}::${uid}`;
  const rKey = (ws: string, id: string) => `${ws}::${id}`;

  const getOrInitUserWallet = (uid: string, workspaceId = '') => {
    let w = userWallets.get(uid);
    if (!w) {
      w = emptyPersonalWalletDoc(uid, workspaceId);
      userWallets.set(uid, w);
    }
    return w;
  };

  const toSnap = (workspaceId: string, uid: string): AiWalletSnapshot => {
    const w = getOrInitUserWallet(uid, workspaceId);
    const f = freeGrants.get(uid) || emptyFreeGrant(uid);
    const enabled = memberSettings.has(msKey(workspaceId, uid))
      ? Boolean(memberSettings.get(msKey(workspaceId, uid)))
      : true;
    const purchasedRemaining = Math.max(0, Math.floor(Number(w.purchasedRemaining) || 0));
    const allocatedRemaining = Math.max(0, Math.floor(Number(w.allocatedRemaining) || 0));
    return {
      workspaceId: workspaceId || String(w.primaryWorkspaceId || ''),
      uid,
      purchasedRemaining,
      allocatedRemaining,
      availablePaidRemaining: purchasedRemaining + allocatedRemaining,
      reservedCredits: Math.max(0, Math.floor(Number(w.reservedCredits) || 0)),
      totalPurchased: Math.max(0, Math.floor(Number(w.totalPurchased) || 0)),
      totalAllocatedIn: Math.max(0, Math.floor(Number(w.totalAllocatedIn) || 0)),
      totalAllocatedOut: Math.max(0, Math.floor(Number(w.totalAllocatedOut) || 0)),
      totalTransferredIn: Math.max(0, Math.floor(Number(w.totalTransferredIn) || 0)),
      totalTransferredOut: Math.max(0, Math.floor(Number(w.totalTransferredOut) || 0)),
      totalUsed: Math.max(0, Math.floor(Number(w.totalUsed) || 0)),
      quarantinedCredits: Math.max(0, Math.floor(Number(w.quarantinedCredits) || 0)),
      quarantineReason: typeof w.quarantineReason === 'string' ? w.quarantineReason : null,
      aiRefundHold: w.aiRefundHold === true,
      shortfallCredits: Math.max(0, Math.floor(Number(w.shortfallCredits) || 0)),
      shortfallPaymentId: typeof w.shortfallPaymentId === 'string' ? w.shortfallPaymentId : null,
      aiAccessEnabled: enabled,
      freeRemaining: f.remaining,
      freeTotalGranted: f.totalGranted,
    };
  };

  const refundInternal = (
    rec: AiReservationRecord,
    reason: string,
    nextStatus: 'refunded' | 'cancelled',
    nowMs: number
  ): { reservation: AiReservationRecord; refunded: boolean } => {
    if (rec.status === 'refunded' || rec.status === 'cancelled' || rec.refundedAtMs) {
      return { reservation: rec, refunded: false };
    }
    if (rec.status === 'completed' || rec.outputPersistedAtMs) {
      return { reservation: rec, refunded: false };
    }
    let balanceAfter = 0;
    if (rec.bucket === 'free_lifetime') {
      const f = freeGrants.get(rec.uid) || emptyFreeGrant(rec.uid, nowMs);
      f.remaining = Math.min(f.totalGranted || LIFETIME_FREE_REQUESTS_LIMIT, f.remaining + rec.amount);
      f.reserved = Math.max(0, f.reserved - rec.amount);
      f.updatedAtMs = nowMs;
      freeGrants.set(rec.uid, f);
      balanceAfter = f.remaining;
    } else {
      const w = getOrInitUserWallet(rec.uid, rec.workspaceId);
      let purchRem = Math.max(0, Math.floor(Number(w.purchasedRemaining) || 0));
      let allocRem = Math.max(0, Math.floor(Number(w.allocatedRemaining) || 0));
      for (const alloc of rec.lotAllocations) {
        const lot = lots.get(alloc.lotId);
        if (lot && lot.status !== 'forfeited') {
          lot.remainingCredits += alloc.amount;
          lot.reservedCredits = Math.max(0, lot.reservedCredits - alloc.amount);
          lot.status = lot.disputeStatus === 'open' ? 'frozen_dispute' : 'active';
          lot.updatedAtMs = nowMs;
        }
        if (isDirectPurchaseSource(alloc.sourceType)) purchRem += alloc.amount;
        else allocRem += alloc.amount;
      }
      w.purchasedRemaining = purchRem;
      w.allocatedRemaining = allocRem;
      w.reservedCredits = Math.max(0, Math.floor(Number(w.reservedCredits) || 0) - rec.amount);
      w.updatedAtMs = nowMs;
      balanceAfter = purchRem + allocRem;
    }
    const ev: AiProgressEvent = nextStatus === 'cancelled' ? 'cancelled' : 'failed';
    rec.status = nextStatus;
    rec.progressEvent = ev;
    rec.refundedAtMs = nowMs;
    rec.leaseExpiresAtMs = null;
    rec.updatedAtMs = nowMs;
    rec.expireAt = new Date(nowMs + TERMINAL_AI_RESERVATION_TTL_MS).toISOString();
    rec.lastErrorSafe = reason.slice(0, 200);
    rec.history.push({ event: ev, atMs: nowMs, note: 'refunded' });
    ledgers.set(`ref_${rec.reservationId}`, {
      id: `ref_${rec.reservationId}`,
      workspaceId: rec.workspaceId,
      uid: rec.uid,
      ledgerType: 'reservation_release',
      type: 'reservation_release',
      bucket: rec.bucket,
      delta: rec.amount,
      balanceAfter,
      referenceId: rec.reservationId,
      reason,
      createdAtMs: nowMs,
    });
    return { reservation: { ...rec, history: [...rec.history] }, refunded: true };
  };

  return {
    seedWorkspace(workspaceId, freeAdminCredits = 0, aiEnabled = true, ownerUid = workspaceId) {
      if (!workspaces.has(workspaceId)) {
        workspaces.set(workspaceId, {
          ownerUid,
          aiEnabled,
          legacySharedPurchased: 0,
          legacyFreeRemaining: 0,
          aiWalletMigrationStatus: 'not_needed',
          aiWalletMigrationVersion: 2,
          aiWalletMigrationNote: null,
        });
      }
      const credits = Math.max(0, Math.floor(freeAdminCredits));
      if (credits > 0 && !freeGrants.has(ownerUid)) {
        freeGrants.set(ownerUid, {
          uid: ownerUid,
          granted: true,
          totalGranted: credits,
          remaining: credits,
          consumed: 0,
          reserved: 0,
          workspaceId,
          paymentId: `seed_${workspaceId}`,
          planId: 'starter',
          grantedAtMs: Date.now(),
          updatedAtMs: Date.now(),
        });
      }
    },
    seedUserFreeGrant(uid, remaining = options?.starterCredits ?? 5, workspaceId = uid) {
      const amt = Math.max(0, Math.floor(remaining));
      freeGrants.set(uid, {
        uid,
        granted: true,
        totalGranted: Math.max(LIFETIME_FREE_REQUESTS_LIMIT, amt),
        remaining: amt,
        consumed: Math.max(0, LIFETIME_FREE_REQUESTS_LIMIT - amt),
        reserved: 0,
        workspaceId,
        paymentId: `seed_free_${uid}`,
        planId: 'starter',
        grantedAtMs: Date.now(),
        updatedAtMs: Date.now(),
      });
    },
    seedLegacyUserWallet(workspaceId, uid, snapshot) {
      const w = getOrInitUserWallet(uid, workspaceId);
      const rem = Math.max(0, Math.floor(snapshot.purchasedRemaining));
      w.purchasedRemaining = Math.floor(snapshot.purchasedRemaining);
      w.totalPurchased = snapshot.totalPurchased ?? snapshot.purchasedRemaining;
      w.totalUsed = snapshot.totalUsed ?? 0;
      memberSettings.set(msKey(workspaceId, uid), snapshot.aiAccessEnabled !== false);
      if (rem > 0) {
        const lotId = `lot_seed_${workspaceId}_${uid}`;
        lots.set(lotId, {
          lotId,
          ownerUid: uid,
          originalPurchaserUid: uid,
          intendedRecipientUid: uid,
          paymentId: `seed_pay_${uid}`,
          workspaceId,
          packId: 'ai_5',
          amountCents: 500,
          currency: 'USD',
          sourceType: 'direct_self_purchase',
          parentLotId: null,
          allocationHistory: [
            {
              action: 'purchase',
              fromUid: uid,
              toUid: uid,
              amount: rem,
              atMs: Date.now(),
              referenceId: `seed_pay_${uid}`,
            },
          ],
          grantedCredits: rem,
          remainingCredits: rem,
          consumedCredits: 0,
          reservedCredits: 0,
          transferredOutCredits: 0,
          refundReversedCredits: 0,
          cumulativeRefundedCents: 0,
          disputeStatus: 'none',
          frozenCredits: 0,
          transferEligible: true,
          status: 'active',
          handoverFromUid: null,
          handoverOperationId: null,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        });
      }
    },
    seedLegacySharedPool(workspaceId, sharedRemaining, ownerUid = workspaceId) {
      workspaces.set(workspaceId, {
        ownerUid,
        aiEnabled: true,
        legacySharedPurchased: sharedRemaining,
        legacyFreeRemaining: 5,
        aiWalletMigrationStatus: 'not_needed',
        aiWalletMigrationVersion: 1,
        aiWalletMigrationNote: null,
      });
    },
    async getGlobalKillSwitch() {
      return globalKillSwitch;
    },
    async setGlobalKillSwitch(disabled) {
      globalKillSwitch = Boolean(disabled);
    },
    async getWorkspaceAiSummary(workspaceId) {
      const ws = workspaces.get(workspaceId);
      const ownerFree = ws ? freeGrants.get(ws.ownerUid) : undefined;
      return {
        aiFreeStarterRemaining: ownerFree?.remaining ?? 0,
        aiFreeStarterTotalGranted: ownerFree?.totalGranted ?? 0,
        aiFreeStarterGranted: Boolean(ownerFree?.granted),
        aiWalletMigrationStatus: ws?.aiWalletMigrationStatus ?? 'not_needed',
        aiWalletMigrationNote: ws?.aiWalletMigrationNote ?? null,
        aiEnabled: true,
      };
    },
    async setWorkspaceAiEnabled(workspaceId, enabled) {
      const ws = workspaces.get(workspaceId);
      if (ws) ws.aiEnabled = Boolean(enabled);
    },
    async getUserFreeEntitlement(uid) {
      return freeGrants.get(uid) ? { ...freeGrants.get(uid)! } : emptyFreeGrant(uid);
    },
    async getPersonalWallet(uid, workspaceId = '') {
      return toSnap(workspaceId, uid);
    },
    async getMemberWallet(workspaceId, uid) {
      return toSnap(workspaceId, uid);
    },
    async listWorkspaceWallets(workspaceId, memberUids) {
      const uids = new Set<string>(memberUids || []);
      const ws = workspaces.get(workspaceId);
      if (ws?.ownerUid) uids.add(ws.ownerUid);
      for (const [uid, w] of userWallets.entries()) {
        if (w.primaryWorkspaceId === workspaceId) uids.add(uid);
      }
      return Array.from(uids).map((uid) => toSnap(workspaceId, uid));
    },
    async listUserLots(uid) {
      return Array.from(lots.values())
        .filter((l) => l.ownerUid === uid)
        .sort((a, b) => a.createdAtMs - b.createdAtMs);
    },
    async setMemberAiAccess(workspaceId, targetUid, enabled) {
      memberSettings.set(msKey(workspaceId, targetUid), Boolean(enabled));
      return toSnap(workspaceId, targetUid);
    },
    async recordCheckoutIntent(intent) {
      checkoutIntents.set(cleanId(intent.sessionId, 128), { ...intent });
    },
    async getCheckoutIntent(sessionId) {
      const found = checkoutIntents.get(cleanId(sessionId, 128));
      return found ? { ...found } : null;
    },
    async grantLifetimeFreeRequestsForSubscription({
      purchaserUid,
      workspaceId,
      paymentId,
      planId,
      amountCents,
      isTrial = false,
      nowMs = Date.now(),
    }) {
      const cleanUid = String(purchaserUid || '').trim();
      if (!cleanUid || isTrial || amountCents <= 0) {
        return {
          granted: false,
          remaining: 0,
          reason: isTrial ? 'trial_ineligible' : 'zero_amount_ineligible',
          grant: emptyFreeGrant(cleanUid, nowMs),
        };
      }
      const lowerPlan = String(planId || '').toLowerCase();
      if (
        !lowerPlan ||
        lowerPlan === 'unactivated' ||
        lowerPlan === 'free' ||
        lowerPlan === 'ai_credits' ||
        lowerPlan === 'extra_seats'
      ) {
        return { granted: false, remaining: 0, reason: 'plan_ineligible', grant: emptyFreeGrant(cleanUid, nowMs) };
      }
      const existing = freeGrants.get(cleanUid);
      if (existing?.granted) {
        return {
          granted: false,
          remaining: existing.remaining,
          reason: 'already_granted_lifetime',
          grant: { ...existing },
        };
      }
      if (paymentGrants.has(`sub_free_${paymentId}`)) {
        return {
          granted: false,
          remaining: 0,
          reason: 'payment_already_processed',
          grant: emptyFreeGrant(cleanUid, nowMs),
        };
      }
      const limit = parseStarterCredits(options?.starterCredits !== undefined ? { AI_STARTER_CREDITS: String(options.starterCredits) } : process.env);
      const grant: AiFreeEntitlementGrant = {
        uid: cleanUid,
        granted: true,
        totalGranted: limit,
        remaining: limit,
        consumed: 0,
        reserved: 0,
        workspaceId,
        paymentId,
        planId,
        grantedAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      freeGrants.set(cleanUid, grant);
      paymentGrants.set(`sub_free_${paymentId}`, { paymentId, kind: 'subscription_free', purchaserUid: cleanUid });
      ledgers.set(`led_free_${cleanId(cleanUid)}`, {
        id: `led_free_${cleanId(cleanUid)}`,
        workspaceId,
        uid: cleanUid,
        ledgerType: 'free_entitlement_grant',
        type: 'free_entitlement_grant',
        bucket: 'free_lifetime',
        delta: limit,
        balanceAfter: limit,
        referenceId: paymentId,
        originalPurchaserUid: cleanUid,
        paymentId,
        reason: `Granted ${limit} lifetime free AI requests (${planId})`,
        createdAtMs: nowMs,
      });
      return { granted: true, remaining: limit, grant: { ...grant } };
    },
    async grantPurchasedAiPackWithLineage({
      workspaceId,
      purchaserUid,
      recipientUid,
      packId,
      paymentId,
      checkoutSessionId,
      amountCents,
      currency = 'USD',
      requestsGranted,
      expectedWorkspaceId,
      reason,
      nowMs = Date.now(),
    }) {
      const cleanPay = cleanId(paymentId, 128);
      if (paymentGrants.has(cleanPay)) {
        return { status: 'duplicate', lot: null, wallet: toSnap(workspaceId, recipientUid) };
      }
      let quarantineReason: string | null = null;
      if (checkoutSessionId) {
        const ci = checkoutIntents.get(cleanId(checkoutSessionId, 128));
        if (ci && (ci.workspaceId !== workspaceId || ci.purchaserUid !== purchaserUid || (ci.targetUserId && ci.targetUserId !== recipientUid))) {
          quarantineReason = 'Checkout intent mismatch';
        }
      }
      if (expectedWorkspaceId && expectedWorkspaceId !== workspaceId) {
        quarantineReason = 'Workspace mismatch';
      }
      if (amountCents <= 0 || !purchaserUid || !recipientUid) {
        quarantineReason = 'Invalid zero-amount or unidentified payment';
      }
      if (quarantineReason) {
        paymentGrants.set(cleanPay, { paymentId, status: 'quarantined', quarantineReason });
        return { status: 'quarantined', lot: null, wallet: null, quarantinedReason: quarantineReason };
      }
      const packCfg = AI_CREDIT_PACKS[packId as AiPackId];
      const grantedCredits = Math.max(1, Math.floor(requestsGranted ?? (packCfg ? packCfg.requests : 1)));
      const w = getOrInitUserWallet(recipientUid, workspaceId);
      w.purchasedRemaining = Math.max(0, Math.floor(Number(w.purchasedRemaining) || 0)) + grantedCredits;
      w.totalPurchased = Math.max(0, Math.floor(Number(w.totalPurchased) || 0)) + grantedCredits;
      w.updatedAtMs = nowMs;

      const lotId = `lot_${cleanId(paymentId, 80)}`;
      const lot: AiPurchaseLot = {
        lotId,
        ownerUid: recipientUid,
        originalPurchaserUid: purchaserUid,
        intendedRecipientUid: recipientUid,
        paymentId,
        workspaceId,
        packId: String(packId),
        amountCents,
        currency,
        sourceType: purchaserUid === recipientUid ? 'direct_self_purchase' : 'admin_direct_staff_purchase',
        parentLotId: null,
        allocationHistory: [
          {
            action: 'purchase',
            fromUid: purchaserUid,
            toUid: recipientUid,
            amount: grantedCredits,
            atMs: nowMs,
            referenceId: paymentId,
          },
        ],
        grantedCredits,
        remainingCredits: grantedCredits,
        consumedCredits: 0,
        reservedCredits: 0,
        transferredOutCredits: 0,
        refundReversedCredits: 0,
        cumulativeRefundedCents: 0,
        disputeStatus: 'none',
        frozenCredits: 0,
        transferEligible: true,
        status: 'active',
        handoverFromUid: null,
        handoverOperationId: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      lots.set(lotId, lot);
      paymentGrants.set(cleanPay, {
        paymentId,
        status: 'granted',
        purchaserUid,
        recipientUid,
        workspaceId,
        packId,
        amountCents,
        grantedCredits,
        lotId,
      });
      ledgers.set(`led_buy_${cleanPay}`, {
        id: `led_buy_${cleanPay}`,
        workspaceId,
        uid: recipientUid,
        ledgerType: 'pack_purchase_credit',
        type: 'pack_purchase_credit',
        bucket: 'purchased_wallet',
        delta: grantedCredits,
        balanceAfter: Number(w.purchasedRemaining) + Number(w.allocatedRemaining || 0),
        referenceId: paymentId,
        actorUid: purchaserUid,
        originalPurchaserUid: purchaserUid,
        paymentId,
        packId: String(packId),
        lotId,
        reason: reason || `Purchased ${packId} (+${grantedCredits} requests)`,
        createdAtMs: nowMs,
      });
      return { status: 'granted', lot: { ...lot }, wallet: toSnap(workspaceId, recipientUid) };
    },
    async allocatePurchasedCreditsToStaff({
      workspaceId,
      adminUid,
      staffUid,
      amount,
      reason,
      referenceId,
      nowMs = Date.now(),
    }) {
      if (adminUid === staffUid) {
        throw new AiCreditError(400, 'INVALID_RECIPIENT', 'Select a Staff member.');
      }
      const safeAmount = Math.max(1, Math.floor(amount));
      const refId = cleanId(referenceId || `alloc_${nowMs}`, 96);
      if (ledgers.has(`led_alloc_out_${refId}`)) {
        return {
          adminWallet: toSnap(workspaceId, adminUid),
          staffWallet: toSnap(workspaceId, staffUid),
          createdLotIds: [],
          deduplicated: true,
        };
      }
      const adminW = getOrInitUserWallet(adminUid, workspaceId);
      if (adminW.aiRefundHold === true) {
        throw new AiCreditError(409, 'AI_REFUND_HOLD', 'Refund/dispute shortfall hold active.');
      }
      const adminLots = Array.from(lots.values())
        .filter((l) => l.ownerUid === adminUid && isLotSpendable(l))
        .sort((a, b) => a.createdAtMs - b.createdAtMs);
      const avail = adminLots.reduce((s, l) => s + l.remainingCredits, 0);
      if (avail < safeAmount) {
        throw new AiCreditError(
          409,
          'INSUFFICIENT_ADMIN_PURCHASED_CREDITS',
          'Insufficient purchased AI credits in Admin wallet. Lifetime free requests cannot be allocated.'
        );
      }
      const staffW = getOrInitUserWallet(staffUid, workspaceId);
      let remaining = safeAmount;
      const createdLotIds: string[] = [];
      let idx = 0;
      for (const srcLot of adminLots) {
        if (remaining <= 0) break;
        const take = Math.min(remaining, srcLot.remainingCredits);
        remaining -= take;
        srcLot.remainingCredits -= take;
        srcLot.transferredOutCredits += take;
        if (srcLot.remainingCredits === 0 && srcLot.reservedCredits === 0) srcLot.status = 'depleted';
        srcLot.updatedAtMs = nowMs;

        if (isDirectPurchaseSource(srcLot.sourceType)) {
          adminW.purchasedRemaining = Math.max(0, Number(adminW.purchasedRemaining || 0) - take);
        } else {
          adminW.allocatedRemaining = Math.max(0, Number(adminW.allocatedRemaining || 0) - take);
        }
        const childLotId = `lot_al_${refId}_${idx++}`;
        createdLotIds.push(childLotId);
        lots.set(childLotId, {
          lotId: childLotId,
          ownerUid: staffUid,
          originalPurchaserUid: srcLot.originalPurchaserUid,
          intendedRecipientUid: staffUid,
          paymentId: srcLot.paymentId,
          workspaceId,
          packId: srcLot.packId,
          amountCents: srcLot.amountCents,
          currency: srcLot.currency,
          sourceType: 'admin_balance_allocation',
          parentLotId: srcLot.lotId,
          allocationHistory: [
            ...srcLot.allocationHistory,
            { action: 'allocate', fromUid: adminUid, toUid: staffUid, amount: take, atMs: nowMs, referenceId: refId },
          ],
          grantedCredits: take,
          remainingCredits: take,
          consumedCredits: 0,
          reservedCredits: 0,
          transferredOutCredits: 0,
          refundReversedCredits: 0,
          cumulativeRefundedCents: srcLot.cumulativeRefundedCents,
          disputeStatus: 'none',
          frozenCredits: 0,
          transferEligible: true,
          status: 'active',
          handoverFromUid: null,
          handoverOperationId: null,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        });
      }
      adminW.totalAllocatedOut = Number(adminW.totalAllocatedOut || 0) + safeAmount;
      staffW.allocatedRemaining = Number(staffW.allocatedRemaining || 0) + safeAmount;
      staffW.totalAllocatedIn = Number(staffW.totalAllocatedIn || 0) + safeAmount;

      ledgers.set(`led_alloc_out_${refId}`, {
        id: `led_alloc_out_${refId}`,
        workspaceId,
        uid: adminUid,
        ledgerType: 'admin_allocation_debit',
        type: 'admin_allocation_debit',
        bucket: 'purchased_wallet',
        delta: -safeAmount,
        balanceAfter: Number(adminW.purchasedRemaining || 0) + Number(adminW.allocatedRemaining || 0),
        referenceId: refId,
        actorUid: adminUid,
        counterpartyUid: staffUid,
        originalPurchaserUid: adminUid,
        reason,
        createdAtMs: nowMs,
      });
      ledgers.set(`led_alloc_in_${refId}`, {
        id: `led_alloc_in_${refId}`,
        workspaceId,
        uid: staffUid,
        ledgerType: 'admin_allocation_credit',
        type: 'admin_allocation_credit',
        bucket: 'allocated_wallet',
        delta: safeAmount,
        balanceAfter: Number(staffW.purchasedRemaining || 0) + Number(staffW.allocatedRemaining || 0),
        referenceId: refId,
        actorUid: adminUid,
        counterpartyUid: adminUid,
        originalPurchaserUid: adminUid,
        lotId: createdLotIds[0],
        reason,
        createdAtMs: nowMs,
      });

      return {
        adminWallet: toSnap(workspaceId, adminUid),
        staffWallet: toSnap(workspaceId, staffUid),
        createdLotIds,
        deduplicated: false,
      };
    },
    async reserveCredit(input) {
      const nowMs = input.nowMs ?? Date.now();
      const existing = reservations.get(rKey(input.workspaceId, input.reservationId));
      const ws = workspaces.get(input.workspaceId);
      const uw = getOrInitUserWallet(input.uid, input.workspaceId);
      const f = freeGrants.get(input.uid) || emptyFreeGrant(input.uid, nowMs);
      if (existing) {
        if (input.payloadSha256 && existing.payloadSha256 && existing.payloadSha256 !== input.payloadSha256) {
          throw new AiCreditError(409, 'IDEMPOTENCY_KEY_CONFLICT', 'Idempotency-Key conflict.');
        }
        return {
          ok: true,
          deduplicated: true,
          reservation: { ...existing, history: [...existing.history] },
          bucket: existing.bucket,
          remainingStarterForAdmin: input.role === 'company_admin' ? f.remaining : null,
          remainingWalletPurchased:
            Number(uw.purchasedRemaining || 0) + Number(uw.allocatedRemaining || 0),
        };
      }
      if (!ws) throw new AiCreditError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
      const memEnabled = memberSettings.has(msKey(input.workspaceId, input.uid))
        ? Boolean(memberSettings.get(msKey(input.workspaceId, input.uid)))
        : true;
      if (input.role === 'company_staff' && !memEnabled) {
        throw new AiCreditError(403, 'MEMBER_AI_DISABLED', 'Veylo AI access disabled by Admin.');
      }
      if (ws.aiWalletMigrationStatus === 'in_progress') {
        throw new AiCreditError(409, 'AI_WALLET_MIGRATING', 'Migrating.');
      }
      if (uw.aiRefundHold === true) {
        throw new AiCreditError(402, 'AI_REFUND_HOLD', 'Shortfall hold active.');
      }
      if (ws.aiWalletMigrationStatus === 'quarantined' || Number(uw.quarantinedCredits || 0) > 0) {
        throw new AiCreditError(409, 'AI_WALLET_QUARANTINED', 'Quarantined.');
      }

      let bucket: AiCreditBucket;
      let balanceAfter = 0;
      const lotAllocations: AiReservationLotAllocation[] = [];
      if (input.role === 'company_admin' && f.granted && f.remaining > 0) {
        bucket = 'free_lifetime';
        f.remaining -= 1;
        f.reserved += 1;
        f.updatedAtMs = nowMs;
        balanceAfter = f.remaining;
      } else {
        const spendable = Array.from(lots.values())
          .filter((l) => l.ownerUid === input.uid && isLotSpendable(l))
          .sort((a, b) => a.createdAtMs - b.createdAtMs);
        const chosen = spendable[0];
        if (!chosen) {
          throw new AiCreditError(
            402,
            'INSUFFICIENT_AI_CREDITS',
            input.role === 'company_admin'
              ? 'You have 0 Veylo AI requests remaining. Top up an AI Request Pack.'
              : 'You have 0 Veylo AI requests remaining. Ask your Company Admin to assign AI requests.'
          );
        }
        const isDirect = isDirectPurchaseSource(chosen.sourceType);
        bucket = isDirect ? 'purchased_wallet' : 'allocated_wallet';
        chosen.remainingCredits -= 1;
        chosen.reservedCredits += 1;
        chosen.updatedAtMs = nowMs;
        lotAllocations.push({
          lotId: chosen.lotId,
          amount: 1,
          sourceType: chosen.sourceType,
          originalPurchaserUid: chosen.originalPurchaserUid,
          paymentId: chosen.paymentId,
          packId: chosen.packId,
        });
        if (isDirect) uw.purchasedRemaining = Math.max(0, Number(uw.purchasedRemaining || 0) - 1);
        else uw.allocatedRemaining = Math.max(0, Number(uw.allocatedRemaining || 0) - 1);
        uw.reservedCredits = Number(uw.reservedCredits || 0) + 1;
        balanceAfter = Number(uw.purchasedRemaining || 0) + Number(uw.allocatedRemaining || 0);
      }

      const rec: AiReservationRecord = {
        reservationId: input.reservationId,
        jobId: input.jobId,
        workspaceId: input.workspaceId,
        uid: input.uid,
        role: input.role,
        bucket,
        idempotencyKey: input.idempotencyKey ?? null,
        payloadSha256: input.payloadSha256 ?? null,
        lotAllocations,
        status: 'reserved',
        progressEvent: 'credits_reserved',
        taskType: input.taskType,
        amount: 1,
        attemptId: null,
        attemptsCount: 0,
        providerDispatchStarted: false,
        inputSpoolId: input.inputSpoolId ?? null,
        resultSpoolId: null,
        resultSha256: null,
        resultAcknowledgedAt: null,
        lockKey: input.lockKey ?? null,
        lockToken: input.lockToken ?? null,
        leaseExpiresAtMs: nowMs + 90_000,
        outputPersistedAtMs: null,
        refundedAtMs: null,
        completedAtMs: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
        lastErrorSafe: null,
        history: [
          { event: 'request_received', atMs: nowMs },
          { event: 'credits_reserved', atMs: nowMs },
        ],
      };
      reservations.set(rKey(input.workspaceId, input.reservationId), rec);
      ledgers.set(`res_${input.reservationId}`, {
        id: `res_${input.reservationId}`,
        workspaceId: input.workspaceId,
        uid: input.uid,
        ledgerType: 'reservation_hold',
        type: 'reservation_hold',
        bucket,
        delta: -1,
        balanceAfter,
        referenceId: input.reservationId,
        lotId: lotAllocations[0]?.lotId,
        reason: input.taskType,
        createdAtMs: nowMs,
      });

      return {
        ok: true,
        deduplicated: false,
        reservation: { ...rec, history: [...rec.history] },
        bucket,
        remainingStarterForAdmin: input.role === 'company_admin' ? f.remaining : null,
        remainingWalletPurchased: Number(uw.purchasedRemaining || 0) + Number(uw.allocatedRemaining || 0),
      };
    },
    async getReservation(workspaceId, reservationId) {
      const r = reservations.get(rKey(workspaceId, reservationId));
      return r ? { ...r, history: [...r.history] } : null;
    },
    async getReservationByJobId(workspaceId, jobId) {
      for (const r of reservations.values()) {
        if (r.workspaceId === workspaceId && r.jobId === jobId) {
          return { ...r, history: [...r.history] };
        }
      }
      return null;
    },
    async markQueued(workspaceId, reservationId, jobId, nowMs = Date.now()) {
      const r = reservations.get(rKey(workspaceId, reservationId));
      if (!r) throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'Not found.');
      if (!TERMINAL_STATUSES.has(r.status)) {
        r.jobId = jobId;
        r.status = 'queued';
        r.leaseExpiresAtMs = nowMs + 180_000;
        r.updatedAtMs = nowMs;
      }
      return { ...r, history: [...r.history] };
    },
    async markPayloadPrepared(workspaceId, reservationId, nowMs = Date.now()) {
      const r = reservations.get(rKey(workspaceId, reservationId));
      if (!r) throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'Not found.');
      if (!TERMINAL_STATUSES.has(r.status)) {
        r.progressEvent = 'payload_prepared';
        r.updatedAtMs = nowMs;
        r.history.push({ event: 'payload_prepared', atMs: nowMs });
      }
      return { ...r, history: [...r.history] };
    },
    async markProcessingAttempt(params) {
      const nowMs = params.nowMs ?? Date.now();
      const r = reservations.get(rKey(params.workspaceId, params.reservationId));
      if (!r) throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'Not found.');
      if (!TERMINAL_STATUSES.has(r.status)) {
        r.status = 'processing';
        r.progressEvent = 'processing';
        if (r.attemptId !== params.attemptId) {
          r.attemptsCount += 1;
          r.history.push({ event: 'processing', atMs: nowMs });
        }
        r.attemptId = params.attemptId;
        r.providerDispatchStarted = r.providerDispatchStarted || params.providerDispatchStarted;
        r.leaseExpiresAtMs = nowMs + params.leaseDurationMs;
        r.updatedAtMs = nowMs;
      }
      return { ...r, history: [...r.history] };
    },
    async markRetryPending(workspaceId, reservationId, attemptId, safeReason, nowMs = Date.now()) {
      const r = reservations.get(rKey(workspaceId, reservationId));
      if (!r) throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'Not found.');
      if (!TERMINAL_STATUSES.has(r.status) && !r.outputPersistedAtMs && (!r.attemptId || r.attemptId === attemptId)) {
        r.status = 'retry_pending';
        r.progressEvent = 'retry_pending';
        r.leaseExpiresAtMs = nowMs + 180_000;
        r.updatedAtMs = nowMs;
        if (safeReason) r.lastErrorSafe = safeReason;
        r.history.push({ event: 'retry_pending', atMs: nowMs });
      }
      return { ...r, history: [...r.history] };
    },
    async markResponseReceived(workspaceId, reservationId, attemptId, nowMs = Date.now()) {
      const r = reservations.get(rKey(workspaceId, reservationId));
      if (!r) throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'Not found.');
      if (!TERMINAL_STATUSES.has(r.status) && (!r.attemptId || r.attemptId === attemptId)) {
        r.status = 'response_received';
        r.progressEvent = 'response_received';
        r.updatedAtMs = nowMs;
        r.history.push({ event: 'response_received', atMs: nowMs });
      }
      return { ...r, history: [...r.history] };
    },
    async markResultPersistedAndComplete(params) {
      const nowMs = params.nowMs ?? Date.now();
      const r = reservations.get(rKey(params.workspaceId, params.reservationId));
      if (!r) throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'Not found.');
      if (TERMINAL_STATUSES.has(r.status)) {
        return { reservation: { ...r, history: [...r.history] }, alreadyFinalized: true };
      }
      let balAfter = 0;
      if (r.bucket === 'free_lifetime') {
        const f = freeGrants.get(r.uid);
        if (f) {
          f.reserved = Math.max(0, f.reserved - r.amount);
          f.consumed += r.amount;
          balAfter = f.remaining;
        }
      } else {
        const uw = getOrInitUserWallet(r.uid, r.workspaceId);
        uw.reservedCredits = Math.max(0, Number(uw.reservedCredits || 0) - r.amount);
        uw.totalUsed = Number(uw.totalUsed || 0) + r.amount;
        for (const a of r.lotAllocations) {
          const l = lots.get(a.lotId);
          if (l) {
            l.reservedCredits = Math.max(0, l.reservedCredits - a.amount);
            l.consumedCredits += a.amount;
            if (l.remainingCredits === 0 && l.reservedCredits === 0) l.status = 'depleted';
          }
        }
        balAfter = Number(uw.purchasedRemaining || 0) + Number(uw.allocatedRemaining || 0);
      }
      r.status = 'completed';
      r.progressEvent = 'completed';
      r.resultSpoolId = params.resultSpoolId;
      r.resultSha256 = params.resultSha256;
      r.outputPersistedAtMs = nowMs;
      r.completedAtMs = nowMs;
      r.leaseExpiresAtMs = null;
      r.updatedAtMs = nowMs;
      r.expireAt = new Date(nowMs + TERMINAL_AI_RESERVATION_TTL_MS).toISOString();
      r.history.push({ event: 'result_persisted', atMs: nowMs });
      r.history.push({ event: 'completed', atMs: nowMs });
      ledgers.set(`set_${r.reservationId}`, {
        id: `set_${r.reservationId}`,
        workspaceId: r.workspaceId,
        uid: r.uid,
        ledgerType: 'consumption_settle',
        type: 'consumption_settle',
        bucket: r.bucket,
        delta: 0,
        balanceAfter: balAfter,
        referenceId: r.reservationId,
        reason: `Completed ${r.taskType}`,
        createdAtMs: nowMs,
      });
      return { reservation: { ...r, history: [...r.history] }, alreadyFinalized: false };
    },
    async markResultAcknowledged(workspaceId, reservationId, callerUid, nowMs = Date.now()) {
      const r = reservations.get(rKey(workspaceId, reservationId));
      if (!r) return;
      if (r.uid !== callerUid) throw new AiCreditError(403, 'FORBIDDEN', 'Forbidden.');
      if (!r.resultAcknowledgedAt) {
        r.resultAcknowledgedAt = new Date(nowMs).toISOString();
        r.updatedAtMs = nowMs;
      }
    },
    async cancelReservationAndRefund(params) {
      const nowMs = params.nowMs ?? Date.now();
      const r = reservations.get(rKey(params.workspaceId, params.reservationId));
      if (!r) throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'Not found.');
      if (r.uid !== params.callerUid && !params.isAdmin) {
        throw new AiCreditError(403, 'FORBIDDEN', 'Forbidden.');
      }
      if (r.status === 'processing' && r.providerDispatchStarted) {
        throw new AiCreditError(409, 'CANNOT_CANCEL_IN_FLIGHT', 'Cannot cancel in-flight request.');
      }
      return refundInternal(r, params.reason || 'Cancelled by user.', 'cancelled', nowMs);
    },
    async refundIdempotent(params) {
      const nowMs = params.nowMs ?? Date.now();
      const r = reservations.get(rKey(params.workspaceId, params.reservationId));
      if (!r) throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'Not found.');
      if (r.status === 'outcome_unknown' && !params.allowFromOutcomeUnknown) {
        return { reservation: { ...r, history: [...r.history] }, refunded: false };
      }
      return refundInternal(r, params.reason, 'refunded', nowMs);
    },
    async reconcileStaleReservation({ workspaceId, reservationId, nowMs = Date.now() }) {
      const r = reservations.get(rKey(workspaceId, reservationId));
      if (!r) throw new AiCreditError(404, 'RESERVATION_NOT_FOUND', 'Not found.');
      if (TERMINAL_STATUSES.has(r.status) || r.status === 'outcome_unknown') {
        return { action: 'noop', reservation: { ...r, history: [...r.history] } };
      }
      if (r.leaseExpiresAtMs && r.leaseExpiresAtMs > nowMs) {
        return { action: 'noop', reservation: { ...r, history: [...r.history] } };
      }
      if (r.outputPersistedAtMs && r.resultSpoolId) {
        r.status = 'completed';
        r.progressEvent = 'completed';
        r.completedAtMs = r.completedAtMs ?? nowMs;
        r.leaseExpiresAtMs = null;
        r.updatedAtMs = nowMs;
        r.expireAt = new Date(nowMs + TERMINAL_AI_RESERVATION_TTL_MS).toISOString();
        r.history.push({ event: 'completed', atMs: nowMs, note: 'reconciled' });
        return { action: 'completed_from_output', reservation: { ...r, history: [...r.history] } };
      }
      if (!r.providerDispatchStarted) {
        const { reservation } = refundInternal(
          r,
          'Request expired before processing began; credit refunded.',
          'refunded',
          nowMs
        );
        return { action: 'refunded_pre_dispatch', reservation };
      }
      r.status = 'outcome_unknown';
      r.progressEvent = 'outcome_unknown';
      r.leaseExpiresAtMs = null;
      r.updatedAtMs = nowMs;
      r.lastErrorSafe = 'Processing status is being reconciled.';
      r.history.push({ event: 'outcome_unknown', atMs: nowMs });
      return { action: 'marked_outcome_unknown', reservation: { ...r, history: [...r.history] } };
    },
    async grantPurchasedCredits({
      workspaceId,
      targetUid,
      amount,
      referenceId,
      type = 'purchase',
      actorUid,
      reason,
      nowMs = Date.now(),
    }) {
      const res = await this.grantPurchasedAiPackWithLineage({
        workspaceId,
        purchaserUid: actorUid || targetUid,
        recipientUid: targetUid,
        packId: type === 'admin_gift' ? 'admin_gift' : 'custom',
        paymentId: referenceId,
        amountCents: 500,
        requestsGranted: amount,
        reason,
        nowMs,
      });
      return { wallet: res.wallet || toSnap(workspaceId, targetUid), deduplicated: res.status === 'duplicate' };
    },
    async previewHandoverCredits({ workspaceId, sourceUid, recipientUid = '' }) {
      const uw = getOrInitUserWallet(sourceUid, workspaceId);
      const f = freeGrants.get(sourceUid) || emptyFreeGrant(sourceUid);
      const allLots = Array.from(lots.values()).filter((l) => l.ownerUid === sourceUid);
      const eligible = allLots.filter((l) => isLotTransferable(l));
      const eligibleCredits = eligible.reduce((s, l) => s + l.remainingCredits, 0);
      const activeRes = Array.from(reservations.values()).filter(
        (r) => r.workspaceId === workspaceId && r.uid === sourceUid && ACTIVE_RESERVATION_STATUSES.includes(r.status)
      );
      const blocked = activeRes.length > 0 || (uw.aiRefundHold === true && eligibleCredits > 0);
      return {
        workspaceId,
        sourceUid,
        recipientUid,
        eligibleCredits,
        excludedFreeCredits: f.granted ? f.remaining : 0,
        excludedReservedCredits: Number(uw.reservedCredits || 0),
        excludedFrozenOrQuarantinedCredits: Number(uw.quarantinedCredits || 0),
        activeReservationCount: activeRes.length,
        blocked,
        blockReason: activeRes.length > 0 ? 'Active AI reservation in progress.' : uw.aiRefundHold === true ? 'Refund hold active.' : null,
        status: blocked ? 'blocked' : eligibleCredits === 0 ? 'not_applicable' : 'ready',
        eligibleLotsSummary: eligible.map((l) => ({
          lotId: l.lotId,
          remainingCredits: l.remainingCredits,
          originalPurchaserUid: l.originalPurchaserUid,
          paymentId: l.paymentId,
          packId: l.packId,
        })),
      };
    },
    async executeHandoverCreditTransfer({
      workspaceId,
      sourceUid,
      recipientUid,
      actorUid,
      operationId,
      reason = 'Employee resignation handover',
      nowMs = Date.now(),
    }) {
      if (sourceUid === recipientUid) {
        throw new AiCreditError(400, 'INVALID_RECIPIENT', 'Same user.');
      }
      const cleanOp = cleanId(operationId, 128);
      if (handoverOps.has(cleanOp)) {
        return { ...handoverOps.get(cleanOp)!, deduplicated: true };
      }
      const preview = await this.previewHandoverCredits({ workspaceId, sourceUid, recipientUid });
      if (preview.activeReservationCount > 0) {
        throw new AiCreditError(409, 'ACTIVE_AI_RESERVATIONS_EXIST', 'Active AI reservation in progress.');
      }
      const srcW = getOrInitUserWallet(sourceUid, workspaceId);
      const dstW = getOrInitUserWallet(recipientUid, workspaceId);
      if (srcW.aiRefundHold === true) {
        throw new AiCreditError(409, 'AI_REFUND_HOLD', 'Refund hold active.');
      }
      const eligibleLots = Array.from(lots.values())
        .filter((l) => l.ownerUid === sourceUid && isLotTransferable(l))
        .sort((a, b) => a.createdAtMs - b.createdAtMs);
      const total = eligibleLots.reduce((s, l) => s + l.remainingCredits, 0);
      if (total === 0) {
        memberSettings.set(msKey(workspaceId, sourceUid), false);
        const res: HandoverExecutionResult = {
          status: 'not_applicable',
          operationId: cleanOp,
          deduplicated: false,
          transferredCredits: 0,
          sourceEligibleBalanceAfter: 0,
          recipientBalanceAfter: Number(dstW.purchasedRemaining || 0) + Number(dstW.allocatedRemaining || 0),
          transferredLotIds: [],
        };
        handoverOps.set(cleanOp, res);
        return res;
      }

      const transferredLotIds: string[] = [];
      eligibleLots.forEach((lot, idx) => {
        const amt = lot.remainingCredits;
        lot.remainingCredits = 0;
        lot.transferredOutCredits += amt;
        if (lot.reservedCredits === 0) lot.status = 'depleted';
        lot.updatedAtMs = nowMs;
        if (isDirectPurchaseSource(lot.sourceType)) {
          srcW.purchasedRemaining = Math.max(0, Number(srcW.purchasedRemaining || 0) - amt);
        } else {
          srcW.allocatedRemaining = Math.max(0, Number(srcW.allocatedRemaining || 0) - amt);
        }
        const dstLotId = `lot_ho_${cleanOp}_${idx}`;
        transferredLotIds.push(dstLotId);
        lots.set(dstLotId, {
          lotId: dstLotId,
          ownerUid: recipientUid,
          originalPurchaserUid: lot.originalPurchaserUid,
          intendedRecipientUid: recipientUid,
          paymentId: lot.paymentId,
          workspaceId,
          packId: lot.packId,
          amountCents: lot.amountCents,
          currency: lot.currency,
          sourceType: 'staff_handover',
          parentLotId: lot.lotId,
          allocationHistory: [
            ...lot.allocationHistory,
            { action: 'handover', fromUid: sourceUid, toUid: recipientUid, amount: amt, atMs: nowMs, referenceId: cleanOp },
          ],
          grantedCredits: amt,
          remainingCredits: amt,
          consumedCredits: 0,
          reservedCredits: 0,
          transferredOutCredits: 0,
          refundReversedCredits: 0,
          cumulativeRefundedCents: lot.cumulativeRefundedCents,
          disputeStatus: 'none',
          frozenCredits: 0,
          transferEligible: true,
          status: 'active',
          handoverFromUid: sourceUid,
          handoverOperationId: cleanOp,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        });
      });

      srcW.totalTransferredOut = Number(srcW.totalTransferredOut || 0) + total;
      dstW.allocatedRemaining = Number(dstW.allocatedRemaining || 0) + total;
      dstW.totalTransferredIn = Number(dstW.totalTransferredIn || 0) + total;
      memberSettings.set(msKey(workspaceId, sourceUid), false);

      const recBal = Number(dstW.purchasedRemaining || 0) + Number(dstW.allocatedRemaining || 0);
      ledgers.set(`led_ho_out_${cleanOp}`, {
        id: `led_ho_out_${cleanOp}`,
        workspaceId,
        uid: sourceUid,
        ledgerType: 'handover_debit',
        type: 'handover_debit',
        bucket: 'purchased_wallet',
        delta: -total,
        balanceAfter: 0,
        referenceId: cleanOp,
        actorUid,
        counterpartyUid: recipientUid,
        originalPurchaserUid: eligibleLots[0]?.originalPurchaserUid,
        reason,
        createdAtMs: nowMs,
      });
      ledgers.set(`led_ho_in_${cleanOp}`, {
        id: `led_ho_in_${cleanOp}`,
        workspaceId,
        uid: recipientUid,
        ledgerType: 'handover_credit',
        type: 'handover_credit',
        bucket: 'allocated_wallet',
        delta: total,
        balanceAfter: recBal,
        referenceId: cleanOp,
        actorUid,
        counterpartyUid: sourceUid,
        originalPurchaserUid: eligibleLots[0]?.originalPurchaserUid,
        lotId: transferredLotIds[0],
        reason,
        createdAtMs: nowMs,
      });

      const res: HandoverExecutionResult = {
        status: 'transferred',
        operationId: cleanOp,
        deduplicated: false,
        transferredCredits: total,
        sourceEligibleBalanceAfter: 0,
        recipientBalanceAfter: recBal,
        transferredLotIds,
      };
      handoverOps.set(cleanOp, res);
      return res;
    },
    async reassignWalletCredits(params) {
      const opId = params.referenceId || `ho_${params.sourceUid}_${Date.now()}`;
      const res = await this.executeHandoverCreditTransfer({
        workspaceId: params.workspaceId,
        sourceUid: params.sourceUid,
        recipientUid: params.recipientUid,
        actorUid: params.actorUid,
        operationId: opId,
        reason: params.reason,
        nowMs: params.nowMs,
      });
      return {
        source: toSnap(params.workspaceId, params.sourceUid),
        recipient: toSnap(params.workspaceId, params.recipientUid),
        transferredCredits: res.transferredCredits,
        status: res.status,
      };
    },
    async applyDodoRefundWithLineage({
      workspaceId = '',
      paymentId,
      webhookId,
      cumulativeRefundCents,
      refundDeltaCents,
      originalAmountCents,
      reason = 'Dodo refund',
      nowMs = Date.now(),
    }) {
      const evKey = `ref_${cleanId(webhookId || `${paymentId}_${cumulativeRefundCents || refundDeltaCents || 0}`)}`;
      if (refundEvents.has(evKey)) {
        return { ...(refundEvents.get(evKey) as any), deduplicated: true };
      }
      const matchedLots = Array.from(lots.values())
        .filter((l) => l.paymentId === paymentId)
        .sort((a, b) => a.createdAtMs - b.createdAtMs);
      const pGrant = paymentGrants.get(cleanId(paymentId, 128)) || {};
      const purchaserUid = String(pGrant.purchaserUid || matchedLots[0]?.originalPurchaserUid || '').trim() || null;
      const origCredits = Math.max(
        0,
        Math.floor(Number(pGrant.grantedCredits) || matchedLots.find((l) => !l.parentLotId)?.grantedCredits || 0)
      );
      const origCents = Math.max(
        1,
        Math.floor(Number(originalAmountCents) || Number(pGrant.amountCents) || matchedLots[0]?.amountCents || 1)
      );
      const priorCum = Math.max(0, ...matchedLots.map((l) => l.cumulativeRefundedCents));
      const nextCum = Math.min(
        origCents,
        cumulativeRefundCents !== undefined
          ? Math.max(priorCum, Math.floor(cumulativeRefundCents))
          : refundDeltaCents !== undefined
            ? priorCum + Math.max(0, Math.floor(refundDeltaCents))
            : origCents
      );
      const priorRev = matchedLots.reduce((s, l) => s + l.refundReversedCredits, 0);
      const targetRev = Math.min(origCredits, Math.floor((origCredits * nextCum) / origCents));
      let needed = Math.max(0, targetRev - priorRev);
      let reversedAmount = 0;
      const affectedLotIds: string[] = [];

      for (const lot of matchedLots) {
        lot.cumulativeRefundedCents = nextCum;
        if (needed <= 0) continue;
        const take = Math.min(needed, lot.remainingCredits);
        needed -= take;
        reversedAmount += take;
        if (take > 0) affectedLotIds.push(lot.lotId);
        lot.remainingCredits -= take;
        lot.refundReversedCredits += take;
        if (lot.remainingCredits === 0 && (nextCum >= origCents || lot.refundReversedCredits >= lot.grantedCredits)) {
          lot.status = 'refunded';
        }
        if (nextCum >= origCents) lot.transferEligible = false;
        lot.updatedAtMs = nowMs;

        if (take > 0) {
          const w = getOrInitUserWallet(lot.ownerUid, workspaceId || lot.workspaceId);
          if (isDirectPurchaseSource(lot.sourceType)) {
            w.purchasedRemaining = Math.max(0, Number(w.purchasedRemaining || 0) - take);
          } else {
            w.allocatedRemaining = Math.max(0, Number(w.allocatedRemaining || 0) - take);
          }
          ledgers.set(`led_ref_${evKey}_${lot.lotId}`, {
            id: `led_ref_${evKey}_${lot.lotId}`,
            workspaceId: workspaceId || lot.workspaceId,
            uid: lot.ownerUid,
            ledgerType: 'refund_reversal',
            type: 'refund_reversal',
            bucket: isDirectPurchaseSource(lot.sourceType) ? 'purchased_wallet' : 'allocated_wallet',
            delta: -take,
            balanceAfter: Number(w.purchasedRemaining || 0) + Number(w.allocatedRemaining || 0),
            referenceId: paymentId,
            originalPurchaserUid: purchaserUid || undefined,
            paymentId,
            packId: lot.packId,
            lotId: lot.lotId,
            reason,
            createdAtMs: nowMs,
          });
        }
      }

      const shortfallAmount = needed;
      if (shortfallAmount > 0 && purchaserUid) {
        const pw = getOrInitUserWallet(purchaserUid, workspaceId);
        pw.aiRefundHold = true;
        pw.shortfallCredits = Number(pw.shortfallCredits || 0) + shortfallAmount;
        pw.shortfallPaymentId = paymentId;
        ledgers.set(`led_short_${evKey}`, {
          id: `led_short_${evKey}`,
          workspaceId: workspaceId || matchedLots[0]?.workspaceId || '',
          uid: purchaserUid,
          ledgerType: 'refund_shortfall',
          type: 'refund_shortfall',
          bucket: 'purchased_wallet',
          delta: 0,
          balanceAfter: Number(pw.purchasedRemaining || 0) + Number(pw.allocatedRemaining || 0),
          referenceId: paymentId,
          originalPurchaserUid: purchaserUid,
          paymentId,
          reason: `Refund shortfall of ${shortfallAmount} already-consumed credits`,
          createdAtMs: nowMs,
        });
      }

      const out = { deduplicated: false, reversedAmount, shortfallAmount, purchaserUid, affectedLotIds };
      refundEvents.set(evKey, out);
      return out;
    },
    async applyDodoDisputeWithLineage({
      workspaceId = '',
      paymentId,
      webhookId,
      status,
      amountCents,
      nowMs = Date.now(),
    }) {
      const evKey = `disp_${status}_${cleanId(webhookId || paymentId)}`;
      if (refundEvents.has(evKey)) {
        return { ...(refundEvents.get(evKey) as any), deduplicated: true };
      }
      const matched = Array.from(lots.values()).filter((l) => l.paymentId === paymentId);
      const pGrant = paymentGrants.get(cleanId(paymentId, 128)) || {};
      const purchaserUid = String(pGrant.purchaserUid || matched[0]?.originalPurchaserUid || '').trim() || null;

      let frozenAmount = 0;
      let releasedAmount = 0;
      let reversedAmount = 0;
      let shortfallAmount = 0;

      if (status === 'opened') {
        for (const lot of matched) {
          const fz = lot.remainingCredits;
          frozenAmount += fz;
          lot.remainingCredits = 0;
          lot.frozenCredits += fz;
          lot.disputeStatus = 'open';
          lot.transferEligible = false;
          lot.status = 'frozen_dispute';
          if (fz > 0) {
            const w = getOrInitUserWallet(lot.ownerUid, workspaceId || lot.workspaceId);
            if (isDirectPurchaseSource(lot.sourceType)) w.purchasedRemaining = Math.max(0, Number(w.purchasedRemaining || 0) - fz);
            else w.allocatedRemaining = Math.max(0, Number(w.allocatedRemaining || 0) - fz);
          }
        }
      } else if (status === 'won') {
        for (const lot of matched) {
          const rl = lot.frozenCredits;
          releasedAmount += rl;
          lot.remainingCredits += rl;
          lot.frozenCredits = 0;
          lot.disputeStatus = 'won';
          lot.transferEligible = true;
          lot.status = lot.remainingCredits > 0 ? 'active' : 'depleted';
          if (rl > 0) {
            const w = getOrInitUserWallet(lot.ownerUid, workspaceId || lot.workspaceId);
            if (isDirectPurchaseSource(lot.sourceType)) w.purchasedRemaining = Number(w.purchasedRemaining || 0) + rl;
            else w.allocatedRemaining = Number(w.allocatedRemaining || 0) + rl;
          }
        }
        if (purchaserUid) {
          const pw = getOrInitUserWallet(purchaserUid, workspaceId);
          if (pw.shortfallPaymentId === paymentId) {
            pw.aiRefundHold = false;
            pw.shortfallCredits = 0;
            pw.shortfallPaymentId = null;
          }
        }
      } else {
        const grantedTotal = Math.max(
          0,
          Math.floor(Number(pGrant.grantedCredits) || matched.find((l) => !l.parentLotId)?.grantedCredits || 0)
        );
        let acct = 0;
        for (const lot of matched) {
          const rev = lot.frozenCredits + lot.remainingCredits;
          reversedAmount += rev;
          acct += rev + lot.refundReversedCredits;
          if (lot.remainingCredits > 0) {
            const w = getOrInitUserWallet(lot.ownerUid, workspaceId || lot.workspaceId);
            if (isDirectPurchaseSource(lot.sourceType)) w.purchasedRemaining = Math.max(0, Number(w.purchasedRemaining || 0) - lot.remainingCredits);
            else w.allocatedRemaining = Math.max(0, Number(w.allocatedRemaining || 0) - lot.remainingCredits);
          }
          lot.remainingCredits = 0;
          lot.frozenCredits = 0;
          lot.refundReversedCredits += rev;
          lot.disputeStatus = 'lost';
          lot.transferEligible = false;
          lot.status = 'refunded';
        }
        shortfallAmount = Math.max(0, grantedTotal - acct);
        if (shortfallAmount > 0 && purchaserUid) {
          const pw = getOrInitUserWallet(purchaserUid, workspaceId);
          pw.aiRefundHold = true;
          pw.shortfallCredits = Number(pw.shortfallCredits || 0) + shortfallAmount;
          pw.shortfallPaymentId = paymentId;
          ledgers.set(`led_disp_short_${evKey}`, {
            id: `led_disp_short_${evKey}`,
            workspaceId: workspaceId || matched[0]?.workspaceId || '',
            uid: purchaserUid,
            ledgerType: 'refund_shortfall',
            type: 'refund_shortfall',
            bucket: 'purchased_wallet',
            delta: 0,
            balanceAfter: Number(pw.purchasedRemaining || 0) + Number(pw.allocatedRemaining || 0),
            referenceId: paymentId,
            reason: `Dispute lost (${amountCents || 0}c); ${shortfallAmount} shortfall`,
            createdAtMs: nowMs,
          });
        }
      }
      const out = { deduplicated: false, frozenAmount, releasedAmount, reversedAmount, shortfallAmount, purchaserUid };
      refundEvents.set(evKey, out);
      return out;
    },
    async forfeitUserCreditsOnAccountDeletion({
      uid,
      workspaceId = '',
      reason = 'Self-service account deletion forfeiture',
      nowMs = Date.now(),
    }) {
      const uw = getOrInitUserWallet(uid, workspaceId);
      const f = freeGrants.get(uid);
      const paidRem = Math.max(0, Number(uw.purchasedRemaining || 0)) + Math.max(0, Number(uw.allocatedRemaining || 0));
      const freeRem = f?.granted ? Math.max(0, f.remaining) : 0;
      if (paidRem === 0 && freeRem === 0) {
        return { forfeitedPurchasedAndAllocated: 0, forfeitedFree: 0, alreadyZero: true };
      }
      for (const lot of lots.values()) {
        if (lot.ownerUid === uid) {
          lot.remainingCredits = 0;
          lot.status = 'forfeited';
          lot.transferEligible = false;
        }
      }
      if (f) {
        f.remaining = 0;
      }
      uw.purchasedRemaining = 0;
      uw.allocatedRemaining = 0;
      uw.deletedAccountForfeitedAtMs = nowMs;
      const wsId = workspaceId || String(uw.primaryWorkspaceId || '');
      if (paidRem > 0) {
        ledgers.set(`led_forf_paid_${uid}_${nowMs}`, {
          id: `led_forf_paid_${uid}_${nowMs}`,
          workspaceId: wsId,
          uid,
          ledgerType: 'deletion_forfeit',
          type: 'deletion_forfeit',
          bucket: 'purchased_wallet',
          delta: -paidRem,
          balanceAfter: 0,
          referenceId: `acct_del_${uid}`,
          reason,
          createdAtMs: nowMs,
        });
      }
      if (freeRem > 0) {
        ledgers.set(`led_forf_free_${uid}_${nowMs}`, {
          id: `led_forf_free_${uid}_${nowMs}`,
          workspaceId: wsId,
          uid,
          ledgerType: 'deletion_forfeit',
          type: 'deletion_forfeit',
          bucket: 'free_lifetime',
          delta: -freeRem,
          balanceAfter: 0,
          referenceId: `acct_del_${uid}`,
          reason,
          createdAtMs: nowMs,
        });
      }
      return {
        forfeitedPurchasedAndAllocated: paidRem,
        forfeitedFree: freeRem,
        alreadyZero: false,
      };
    },
    async auditLegacyMigrationDryRun(workspaceId) {
      const targetWs = workspaceId
        ? workspaces.get(workspaceId)
          ? [[workspaceId, workspaces.get(workspaceId)!] as const]
          : []
        : Array.from(workspaces.entries());
      const items: LegacyMigrationAuditItem[] = [];
      for (const [id, ws] of targetWs) {
        const uw = Array.from(userWallets.values()).filter((w) => w.primaryWorkspaceId === id);
        const invalid = uw.some((w) => Number(w.purchasedRemaining) < 0 || Number(w.totalPurchased) < 0);
        if (invalid || ws.aiWalletMigrationStatus === 'quarantined') {
          items.push({
            workspaceId: id,
            action: 'quarantine_ambiguous',
            reason: 'Corrupted legacy balance metadata detected.',
            legacySharedPurchased: ws.legacySharedPurchased,
            legacyFreeRemaining: ws.legacyFreeRemaining,
            userWalletsFound: uw.length,
            recoverablePaymentCredits: 0,
            quarantinedCredits: ws.legacySharedPurchased,
          });
        } else if (ws.legacySharedPurchased > 0) {
          items.push({
            workspaceId: id,
            action: 'quarantine_ambiguous',
            reason: `${ws.legacySharedPurchased} unattributed legacy shared credits quarantined.`,
            legacySharedPurchased: ws.legacySharedPurchased,
            legacyFreeRemaining: ws.legacyFreeRemaining,
            userWalletsFound: uw.length,
            recoverablePaymentCredits: 0,
            quarantinedCredits: ws.legacySharedPurchased,
          });
        } else {
          items.push({
            workspaceId: id,
            action: 'clean',
            reason: 'Clean.',
            legacySharedPurchased: 0,
            legacyFreeRemaining: ws.legacyFreeRemaining,
            userWalletsFound: uw.length,
            recoverablePaymentCredits: 0,
            quarantinedCredits: 0,
          });
        }
      }
      return {
        dryRun: true,
        generatedAtMs: Date.now(),
        workspacesScanned: items.length,
        workspacesNeedingMigration: items.filter((i) => i.action !== 'clean').length,
        workspacesQuarantined: items.filter((i) => i.action === 'quarantine_ambiguous').length,
        totalRecoverableCredits: items.reduce((s, i) => s + i.recoverablePaymentCredits, 0),
        totalQuarantinedCredits: items.reduce((s, i) => s + i.quarantinedCredits, 0),
        items,
      };
    },
    async executeLegacyMigrationWithQuarantine({ workspaceId, actorUid, nowMs = Date.now() }) {
      const ws = workspaces.get(workspaceId);
      if (!ws) throw new AiCreditError(404, 'WORKSPACE_NOT_FOUND', 'Not found.');
      if (ws.aiWalletMigrationStatus === 'completed' && ws.aiWalletMigrationVersion === 2) {
        return { status: 'completed', migratedCount: 0, addedPurchasedCredits: 0, deduplicated: true };
      }
      const uw = Array.from(userWallets.values()).filter((w) => w.primaryWorkspaceId === workspaceId);
      const invalid = uw.find((w) => Number(w.purchasedRemaining) < 0 || Number(w.totalPurchased) < 0);
      if (invalid) {
        const reason = `Legacy wallet for member ${invalid.uid} has invalid balance metadata and requires manual review.`;
        ws.aiWalletMigrationStatus = 'quarantined';
        ws.aiWalletMigrationNote = reason;
        return {
          status: 'quarantined',
          migratedCount: 0,
          addedPurchasedCredits: 0,
          quarantinedReason: reason,
          deduplicated: false,
        };
      }
      if (ws.legacySharedPurchased > 0) {
        const ownerW = getOrInitUserWallet(ws.ownerUid, workspaceId);
        ownerW.quarantinedCredits = Number(ownerW.quarantinedCredits || 0) + ws.legacySharedPurchased;
        ledgers.set(`led_mig_quar_${workspaceId}`, {
          id: `led_mig_quar_${workspaceId}`,
          workspaceId,
          uid: ws.ownerUid,
          ledgerType: 'quarantine',
          type: 'quarantine',
          bucket: 'purchased_wallet',
          delta: 0,
          balanceAfter: Number(ownerW.purchasedRemaining || 0),
          referenceId: `mig_quar_${workspaceId}`,
          actorUid,
          reason: `Quarantined ${ws.legacySharedPurchased} unattributed shared pool credits`,
          createdAtMs: nowMs,
        });
        ws.legacySharedPurchased = 0;
      }
      ws.aiWalletMigrationStatus = 'completed';
      ws.aiWalletMigrationVersion = 2;
      return { status: 'completed', migratedCount: uw.length, addedPurchasedCredits: 0, deduplicated: false };
    },
    async listMemberLedger(workspaceId, uid, limit = 50) {
      return Array.from(ledgers.values())
        .filter((e) => e.uid === uid && (!workspaceId || e.workspaceId === workspaceId || !e.workspaceId))
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .slice(0, limit);
    },
    async listPersonalLedger(uid, limit = 50) {
      return Array.from(ledgers.values())
        .filter((e) => e.uid === uid)
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .slice(0, limit);
    },
    async listWorkspaceLedger(workspaceId, limit = 100) {
      return Array.from(ledgers.values())
        .filter((e) => e.workspaceId === workspaceId)
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .slice(0, limit);
    },
    async listStaleReservations(workspaceId, nowMs = Date.now()) {
      const staleAgeCutoffMs = nowMs - 3 * 60_000;
      return Array.from(reservations.values()).filter((r) => {
        if (workspaceId && r.workspaceId !== workspaceId) return false;
        if (
          r.status !== 'reserved' &&
          r.status !== 'queued' &&
          r.status !== 'processing' &&
          r.status !== 'retry_pending'
        ) {
          return false;
        }
        if (r.leaseExpiresAtMs !== null && r.leaseExpiresAtMs <= nowMs) {
          return true;
        }
        const lastTouched = Number(r.updatedAtMs || r.createdAtMs || 0);
        return r.leaseExpiresAtMs === null && lastTouched > 0 && lastTouched <= staleAgeCutoffMs;
      });
    },
  };
}
