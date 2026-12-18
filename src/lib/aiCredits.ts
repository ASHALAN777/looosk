import crypto from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { getFirebaseAdminFirestore } from './firebaseAdmin.ts';

export type AiCreditBucket = 'workspace_starter' | 'user_wallet';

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
    bonusRequests: 50,
    defaultPriceUsd: '10',
    priceEnvKey: 'VITE_PRICE_AI_10',
    productEnvKey: 'DODO_PRODUCT_AI_10',
  },
  ai_15: {
    id: 'ai_15',
    name: 'AI Pro Pack',
    requests: 400,
    bonusRequests: 100,
    defaultPriceUsd: '15',
    priceEnvKey: 'VITE_PRICE_AI_15',
    productEnvKey: 'DODO_PRODUCT_AI_15',
  },
};

export function parseStarterCredits(env: Record<string, string | undefined> = process.env): number {
  const raw = env.AI_STARTER_CREDITS;
  if (raw === undefined || raw.trim() === '') return 5;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 5;
  return Math.floor(parsed);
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

export interface AiWalletSnapshot {
  workspaceId: string;
  uid: string;
  purchasedRemaining: number;
  totalPurchased: number;
  totalUsed: number;
  aiAccessEnabled: boolean;
  updatedAt?: string;
}

export interface AiReservationRecord {
  reservationId: string;
  jobId: string;
  workspaceId: string;
  uid: string;
  role: 'company_admin' | 'company_staff';
  bucket: AiCreditBucket;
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
  history: Array<{ event: AiProgressEvent; atMs: number; note?: string }>;
}

export interface ReserveAiCreditInput {
  reservationId: string;
  jobId: string;
  workspaceId: string;
  uid: string;
  role: 'company_admin' | 'company_staff';
  taskType: string;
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

export interface AiCreditLedgerEntry {
  id: string;
  workspaceId: string;
  uid: string;
  type: 'purchase' | 'starter_grant' | 'reserve' | 'refund' | 'admin_gift' | 'reassign_out' | 'reassign_in';
  bucket: AiCreditBucket;
  delta: number;
  balanceAfter: number;
  referenceId: string;
  actorUid?: string;
  reason?: string;
  createdAtMs: number;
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
    aiEnabled: boolean;
  }>;
  getMemberWallet(workspaceId: string, uid: string): Promise<AiWalletSnapshot>;
  listWorkspaceWallets(workspaceId: string): Promise<AiWalletSnapshot[]>;
  setMemberAiAccess(
    workspaceId: string,
    targetUid: string,
    enabled: boolean,
    actorUid: string
  ): Promise<AiWalletSnapshot>;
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
  reassignWalletCredits(params: {
    workspaceId: string;
    sourceUid: string;
    recipientUid: string;
    amount: number;
    actorUid: string;
    reason: string;
    referenceId?: string;
    nowMs?: number;
  }): Promise<{ source: AiWalletSnapshot; recipient: AiWalletSnapshot }>;
  listMemberLedger(workspaceId: string, uid: string, limit?: number): Promise<AiCreditLedgerEntry[]>;
  listWorkspaceLedger(workspaceId: string, limit?: number): Promise<AiCreditLedgerEntry[]>;
  listStaleReservations(workspaceId?: string, nowMs?: number): Promise<AiReservationRecord[]>;
}

const TERMINAL_STATUSES = new Set<AiReservationStatus>(['completed', 'refunded', 'cancelled']);

export function createFirestoreAiCreditStore(): AiCreditStore {
  const getDb = () => getFirebaseAdminFirestore();

  const globalFlagRef = () => getDb().collection('platform_settings').doc('ai_control');
  const wsRef = (workspaceId: string) => getDb().collection('workspaces').doc(workspaceId);
  const walletRef = (workspaceId: string, uid: string) =>
    wsRef(workspaceId).collection('ai_wallets').doc(uid);
  const resRef = (workspaceId: string, reservationId: string) =>
    wsRef(workspaceId).collection('ai_reservations').doc(reservationId);
  const ledgerCol = (workspaceId: string) => wsRef(workspaceId).collection('ai_credit_ledger');

  const toWalletSnapshot = (
    workspaceId: string,
    uid: string,
    data?: Record<string, unknown>
  ): AiWalletSnapshot => ({
    workspaceId,
    uid,
    purchasedRemaining: Math.max(0, Math.floor(Number(data?.purchasedRemaining) || 0)),
    totalPurchased: Math.max(0, Math.floor(Number(data?.totalPurchased) || 0)),
    totalUsed: Math.max(0, Math.floor(Number(data?.totalUsed) || 0)),
    aiAccessEnabled: data?.aiAccessEnabled !== false,
    updatedAt:
      data?.updatedAt && typeof (data.updatedAt as { toDate?: () => Date }).toDate === 'function'
        ? (data.updatedAt as { toDate: () => Date }).toDate().toISOString()
        : undefined,
  });

  const appendEvent = (
    rec: AiReservationRecord,
    event: AiProgressEvent,
    atMs: number,
    note?: string
  ) => {
    const next = [...(rec.history || []), { event, atMs, ...(note ? { note } : {}) }];
    return next.slice(-40);
  };

  const applyRefundInTx = async (
    tx: FirebaseFirestore.Transaction,
    rec: AiReservationRecord,
    reason: string,
    nextStatus: 'refunded' | 'cancelled',
    nowMs: number
  ): Promise<{ reservation: AiReservationRecord; refunded: boolean }> => {
    if (rec.status === 'refunded' || rec.status === 'cancelled' || rec.refundedAtMs) {
      return { reservation: rec, refunded: false };
    }
    if (rec.status === 'completed') {
      return { reservation: rec, refunded: false };
    }

    const rDocRef = resRef(rec.workspaceId, rec.reservationId);
    let balanceAfter = 0;

    if (rec.bucket === 'workspace_starter') {
      const wRef = wsRef(rec.workspaceId);
      const wSnap = await tx.get(wRef);
      const current = Math.max(0, Math.floor(Number(wSnap.data()?.aiFreeStarterRemaining) || 0));
      balanceAfter = current + rec.amount;
      tx.set(
        wRef,
        {
          aiFreeStarterRemaining: balanceAfter,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } else {
      const walRef = walletRef(rec.workspaceId, rec.uid);
      const walSnap = await tx.get(walRef);
      const current = Math.max(0, Math.floor(Number(walSnap.data()?.purchasedRemaining) || 0));
      const used = Math.max(0, Math.floor(Number(walSnap.data()?.totalUsed) || 0));
      balanceAfter = current + rec.amount;
      tx.set(
        walRef,
        {
          workspaceId: rec.workspaceId,
          uid: rec.uid,
          purchasedRemaining: balanceAfter,
          totalUsed: Math.max(0, used - rec.amount),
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
      updatedAtMs: nowMs,
      lastErrorSafe: reason.slice(0, 200),
      history: appendEvent(rec, event, nowMs, 'refunded'),
    };
    tx.set(rDocRef, updated);

    const ledgerId = `led_ref_${rec.reservationId}`;
    tx.set(ledgerCol(rec.workspaceId).doc(ledgerId), {
      id: ledgerId,
      workspaceId: rec.workspaceId,
      uid: rec.uid,
      type: 'refund',
      bucket: rec.bucket,
      delta: rec.amount,
      balanceAfter,
      referenceId: rec.reservationId,
      reason: reason.slice(0, 200),
      createdAtMs: nowMs,
      createdAt: FieldValue.serverTimestamp(),
    });

    return { reservation: updated, refunded: true };
  };

  return {
    async getGlobalKillSwitch() {
      const snap = await globalFlagRef().get();
      return snap.exists && snap.data()?.globalAiDisabled === true;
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
    },

    async getWorkspaceAiSummary(workspaceId) {
      const snap = await wsRef(workspaceId).get();
      const data = snap.exists ? snap.data() || {} : {};
      return {
        aiFreeStarterRemaining: Math.max(0, Math.floor(Number(data.aiFreeStarterRemaining) || 0)),
        aiFreeStarterTotalGranted: Math.max(
          0,
          Math.floor(Number(data.aiFreeStarterTotalGranted) || 0)
        ),
        aiFreeStarterGranted: Boolean(data.aiFreeStarterGranted),
        aiEnabled: data.aiEnabled !== false,
      };
    },

    async getMemberWallet(workspaceId, uid) {
      const snap = await walletRef(workspaceId, uid).get();
      return toWalletSnapshot(workspaceId, uid, snap.exists ? snap.data() : undefined);
    },

    async listWorkspaceWallets(workspaceId) {
      const snap = await wsRef(workspaceId).collection('ai_wallets').get();
      return snap.docs.map((d) => toWalletSnapshot(workspaceId, d.id, d.data()));
    },

    async setMemberAiAccess(workspaceId, targetUid, enabled, actorUid) {
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const walRef = walletRef(workspaceId, targetUid);
        const snap = await tx.get(walRef);
        const prev = snap.exists ? snap.data() || {} : {};
        const next = {
          workspaceId,
          uid: targetUid,
          purchasedRemaining: Math.max(0, Math.floor(Number(prev.purchasedRemaining) || 0)),
          totalPurchased: Math.max(0, Math.floor(Number(prev.totalPurchased) || 0)),
          totalUsed: Math.max(0, Math.floor(Number(prev.totalUsed) || 0)),
          aiAccessEnabled: Boolean(enabled),
          updatedByUid: actorUid,
          updatedAt: FieldValue.serverTimestamp(),
        };
        tx.set(walRef, next, { merge: true });
        return toWalletSnapshot(workspaceId, targetUid, next);
      });
    },

    async reserveCredit(input) {
      const db = getDb();
      const nowMs = input.nowMs ?? Date.now();
      return db.runTransaction(async (tx) => {
        const rDocRef = resRef(input.workspaceId, input.reservationId);
        const wRef = wsRef(input.workspaceId);
        const walRef = walletRef(input.workspaceId, input.uid);

        const [existingSnap, wSnap, walSnap] = await Promise.all([
          tx.get(rDocRef),
          tx.get(wRef),
          tx.get(walRef),
        ]);

        if (existingSnap.exists) {
          const existing = existingSnap.data() as AiReservationRecord;
          const wsData = wSnap.exists ? wSnap.data() || {} : {};
          const walData = walSnap.exists ? walSnap.data() || {} : {};
          return {
            ok: true as const,
            deduplicated: true,
            reservation: existing,
            bucket: existing.bucket,
            remainingStarterForAdmin:
              input.role === 'company_admin'
                ? Math.max(0, Math.floor(Number(wsData.aiFreeStarterRemaining) || 0))
                : null,
            remainingWalletPurchased: Math.max(
              0,
              Math.floor(Number(walData.purchasedRemaining) || 0)
            ),
          };
        }

        if (!wSnap.exists) {
          throw new AiCreditError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
        }

        const wsData = wSnap.data() || {};
        if (wsData.aiEnabled === false) {
          throw new AiCreditError(
            403,
            'WORKSPACE_AI_DISABLED',
            'Veylo AI is currently disabled for this workspace.'
          );
        }

        const walData = walSnap.exists ? walSnap.data() || {} : {};
        if (walData.aiAccessEnabled === false && input.role === 'company_staff') {
          throw new AiCreditError(
            403,
            'MEMBER_AI_DISABLED',
            'Your Company Admin has disabled Veylo AI access for your account.'
          );
        }

        const starterRemaining = Math.max(
          0,
          Math.floor(Number(wsData.aiFreeStarterRemaining) || 0)
        );
        const walletRemaining = Math.max(
          0,
          Math.floor(Number(walData.purchasedRemaining) || 0)
        );
        const walletUsed = Math.max(0, Math.floor(Number(walData.totalUsed) || 0));

        let bucket: AiCreditBucket;
        let nextStarter = starterRemaining;
        let nextWallet = walletRemaining;
        let balanceAfter = 0;

        if (input.role === 'company_admin' && starterRemaining > 0) {
          bucket = 'workspace_starter';
          nextStarter = starterRemaining - 1;
          balanceAfter = nextStarter;
          tx.set(
            wRef,
            {
              aiFreeStarterRemaining: nextStarter,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        } else if (walletRemaining > 0) {
          bucket = 'user_wallet';
          nextWallet = walletRemaining - 1;
          balanceAfter = nextWallet;
          tx.set(
            walRef,
            {
              workspaceId: input.workspaceId,
              uid: input.uid,
              purchasedRemaining: nextWallet,
              totalPurchased: Math.max(0, Math.floor(Number(walData.totalPurchased) || 0)),
              totalUsed: walletUsed + 1,
              aiAccessEnabled: walData.aiAccessEnabled !== false,
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        } else {
          if (input.role === 'company_admin') {
            throw new AiCreditError(
              402,
              'INSUFFICIENT_AI_CREDITS',
              "You've used all available Veylo AI requests. Top up with an AI Request Pack ($5 / $10 / $15) to continue."
            );
          }
          throw new AiCreditError(
            402,
            'INSUFFICIENT_AI_CREDITS',
            'Your account has 0 Veylo AI requests remaining. Please ask your Company Admin to allocate AI requests.'
          );
        }

        const record: AiReservationRecord = {
          reservationId: input.reservationId,
          jobId: input.jobId,
          workspaceId: input.workspaceId,
          uid: input.uid,
          role: input.role,
          bucket,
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

        const ledgerId = `led_res_${input.reservationId}`;
        tx.set(ledgerCol(input.workspaceId).doc(ledgerId), {
          id: ledgerId,
          workspaceId: input.workspaceId,
          uid: input.uid,
          type: 'reserve',
          bucket,
          delta: -1,
          balanceAfter,
          referenceId: input.reservationId,
          reason: input.taskType,
          createdAtMs: nowMs,
          createdAt: FieldValue.serverTimestamp(),
        });

        return {
          ok: true as const,
          deduplicated: false,
          reservation: record,
          bucket,
          remainingStarterForAdmin: input.role === 'company_admin' ? nextStarter : null,
          remainingWalletPurchased: nextWallet,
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
        if (rec.status === 'completed') {
          return { reservation: rec, alreadyFinalized: true };
        }
        if (rec.status === 'refunded' || rec.status === 'cancelled') {
          return { reservation: rec, alreadyFinalized: true };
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
          history: withCompleted,
        };
        tx.set(ref, updated);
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
        tx.set(
          ref,
          {
            ...rec,
            resultAcknowledgedAt: new Date(nowMs).toISOString(),
            updatedAtMs: nowMs,
          },
          { merge: true }
        );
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
        return applyRefundInTx(tx, rec, reason, 'cancelled', nowMs);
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
        return applyRefundInTx(tx, rec, reason, 'refunded', nowMs);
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

        // Case 1: Output was already persisted -> finalize as completed (never refund!)
        if (rec.outputPersistedAtMs && rec.resultSpoolId) {
          const updated: AiReservationRecord = {
            ...rec,
            status: 'completed',
            progressEvent: 'completed',
            completedAtMs: rec.completedAtMs ?? nowMs,
            leaseExpiresAtMs: null,
            updatedAtMs: nowMs,
            history: appendEvent(rec, 'completed', nowMs, 'reconciled'),
          };
          tx.set(ref, updated);
          return { action: 'completed_from_output' as const, reservation: updated };
        }

        // Case 2: Provider dispatch never started -> safe idempotent refund
        if (!rec.providerDispatchStarted) {
          const { reservation } = await applyRefundInTx(
            tx,
            rec,
            'Request expired before processing began; credit refunded.',
            'refunded',
            nowMs
          );
          return { action: 'refunded_pre_dispatch' as const, reservation };
        }

        // Case 3: Provider dispatch started and no persisted output -> outcome_unknown
        // Never blindly refund solely because a processing lease expired.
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
      const db = getDb();
      const safeAmount = Math.max(1, Math.floor(amount));
      const ledgerId = `led_${type}_${referenceId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96)}`;
      return db.runTransaction(async (tx) => {
        const lRef = ledgerCol(workspaceId).doc(ledgerId);
        const walRef = walletRef(workspaceId, targetUid);
        const [lSnap, walSnap] = await Promise.all([tx.get(lRef), tx.get(walRef)]);
        if (lSnap.exists) {
          return {
            wallet: toWalletSnapshot(workspaceId, targetUid, walSnap.exists ? walSnap.data() : undefined),
            deduplicated: true,
          };
        }
        const prev = walSnap.exists ? walSnap.data() || {} : {};
        const nextRemaining = Math.max(0, Math.floor(Number(prev.purchasedRemaining) || 0)) + safeAmount;
        const nextTotal = Math.max(0, Math.floor(Number(prev.totalPurchased) || 0)) + safeAmount;
        const nextWalletData = {
          workspaceId,
          uid: targetUid,
          purchasedRemaining: nextRemaining,
          totalPurchased: nextTotal,
          totalUsed: Math.max(0, Math.floor(Number(prev.totalUsed) || 0)),
          aiAccessEnabled: prev.aiAccessEnabled !== false,
          updatedAt: FieldValue.serverTimestamp(),
        };
        tx.set(walRef, nextWalletData, { merge: true });
        tx.set(lRef, {
          id: ledgerId,
          workspaceId,
          uid: targetUid,
          type,
          bucket: 'user_wallet',
          delta: safeAmount,
          balanceAfter: nextRemaining,
          referenceId,
          ...(actorUid ? { actorUid } : {}),
          reason: (reason || (type === 'admin_gift' ? 'Master Admin AI credit gift' : 'AI Request Pack purchase')).slice(0, 200),
          createdAtMs: nowMs,
          createdAt: FieldValue.serverTimestamp(),
        });
        return {
          wallet: toWalletSnapshot(workspaceId, targetUid, nextWalletData),
          deduplicated: false,
        };
      });
    },

    async reassignWalletCredits({
      workspaceId,
      sourceUid,
      recipientUid,
      amount,
      actorUid,
      reason,
      referenceId,
      nowMs = Date.now(),
    }) {
      if (sourceUid === recipientUid) {
        throw new AiCreditError(400, 'INVALID_RECIPIENT', 'Source and recipient must be different members.');
      }
      const safeAmount = Math.max(1, Math.floor(amount));
      const refId = referenceId || `reassign_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
      const db = getDb();
      return db.runTransaction(async (tx) => {
        const srcRef = walletRef(workspaceId, sourceUid);
        const dstRef = walletRef(workspaceId, recipientUid);
        const [srcSnap, dstSnap] = await Promise.all([tx.get(srcRef), tx.get(dstRef)]);
        const srcData = srcSnap.exists ? srcSnap.data() || {} : {};
        const dstData = dstSnap.exists ? dstSnap.data() || {} : {};
        const srcBal = Math.max(0, Math.floor(Number(srcData.purchasedRemaining) || 0));
        if (srcBal < safeAmount) {
          throw new AiCreditError(
            409,
            'INSUFFICIENT_SOURCE_BALANCE',
            'Departing member does not have enough remaining purchased AI requests.'
          );
        }
        const nextSrcBal = srcBal - safeAmount;
        const nextDstBal = Math.max(0, Math.floor(Number(dstData.purchasedRemaining) || 0)) + safeAmount;

        const nextSrc = {
          workspaceId,
          uid: sourceUid,
          purchasedRemaining: nextSrcBal,
          totalPurchased: Math.max(0, Math.floor(Number(srcData.totalPurchased) || 0)),
          totalUsed: Math.max(0, Math.floor(Number(srcData.totalUsed) || 0)),
          aiAccessEnabled: false,
          updatedAt: FieldValue.serverTimestamp(),
        };
        const nextDst = {
          workspaceId,
          uid: recipientUid,
          purchasedRemaining: nextDstBal,
          totalPurchased: Math.max(0, Math.floor(Number(dstData.totalPurchased) || 0)) + safeAmount,
          totalUsed: Math.max(0, Math.floor(Number(dstData.totalUsed) || 0)),
          aiAccessEnabled: dstData.aiAccessEnabled !== false,
          updatedAt: FieldValue.serverTimestamp(),
        };

        tx.set(srcRef, nextSrc, { merge: true });
        tx.set(dstRef, nextDst, { merge: true });
        tx.set(ledgerCol(workspaceId).doc(`led_out_${refId}`), {
          id: `led_out_${refId}`,
          workspaceId,
          uid: sourceUid,
          type: 'reassign_out',
          bucket: 'user_wallet',
          delta: -safeAmount,
          balanceAfter: nextSrcBal,
          referenceId: refId,
          actorUid,
          reason: reason.slice(0, 200),
          createdAtMs: nowMs,
          createdAt: FieldValue.serverTimestamp(),
        });
        tx.set(ledgerCol(workspaceId).doc(`led_in_${refId}`), {
          id: `led_in_${refId}`,
          workspaceId,
          uid: recipientUid,
          type: 'reassign_in',
          bucket: 'user_wallet',
          delta: safeAmount,
          balanceAfter: nextDstBal,
          referenceId: refId,
          actorUid,
          reason: reason.slice(0, 200),
          createdAtMs: nowMs,
          createdAt: FieldValue.serverTimestamp(),
        });
        tx.set(db.collection('master_audit_logs').doc(), {
          actorUid,
          actorEmail: 'workspace-admin',
          action: 'AI_CREDITS_REASSIGNED',
          targetType: 'workspace',
          targetId: workspaceId,
          workspaceId,
          summary: `Reassigned ${safeAmount} AI requests from ${sourceUid} to ${recipientUid}`,
          metadata: { sourceUid, recipientUid, amount: safeAmount, reason: reason.slice(0, 200) },
          createdAt: FieldValue.serverTimestamp(),
        });

        return {
          source: toWalletSnapshot(workspaceId, sourceUid, nextSrc),
          recipient: toWalletSnapshot(workspaceId, recipientUid, nextDst),
        };
      });
    },

    async listMemberLedger(workspaceId, uid, limit = 50) {
      const snap = await ledgerCol(workspaceId)
        .where('uid', '==', uid)
        .limit(Math.max(1, Math.min(200, limit)))
        .get();
      return snap.docs
        .map((d) => d.data() as AiCreditLedgerEntry)
        .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
    },

    async listWorkspaceLedger(workspaceId, limit = 100) {
      const snap = await ledgerCol(workspaceId)
        .limit(Math.max(1, Math.min(200, limit)))
        .get();
      return snap.docs
        .map((d) => d.data() as AiCreditLedgerEntry)
        .sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
    },

    async listStaleReservations(workspaceId, nowMs = Date.now()) {
      if (!workspaceId) return [];
      const snap = await wsRef(workspaceId)
        .collection('ai_reservations')
        .where('status', 'in', ['reserved', 'queued', 'processing', 'retry_pending'])
        .limit(100)
        .get();
      return snap.docs
        .map((d) => d.data() as AiReservationRecord)
        .filter((r) => r.leaseExpiresAtMs !== null && r.leaseExpiresAtMs <= nowMs);
    },
  };
}

/**
 * STRICTLY FOR UNIT/API TESTS — simulates transactional credit isolation in-process.
 */
export function createInMemoryAiCreditStoreForTests(options?: {
  starterCredits?: number;
}): AiCreditStore & {
  seedWorkspace(workspaceId: string, starterCredits?: number, aiEnabled?: boolean): void;
} {
  let globalKillSwitch = false;
  const workspaces = new Map<
    string,
    {
      aiFreeStarterRemaining: number;
      aiFreeStarterTotalGranted: number;
      aiFreeStarterGranted: boolean;
      aiEnabled: boolean;
    }
  >();
  const wallets = new Map<string, AiWalletSnapshot>();
  const reservations = new Map<string, AiReservationRecord>();
  const ledgers = new Map<string, AiCreditLedgerEntry>();

  const wKey = (ws: string, uid: string) => `${ws}::${uid}`;
  const rKey = (ws: string, id: string) => `${ws}::${id}`;

  const getOrInitWallet = (ws: string, uid: string): AiWalletSnapshot => {
    const k = wKey(ws, uid);
    let w = wallets.get(k);
    if (!w) {
      w = {
        workspaceId: ws,
        uid,
        purchasedRemaining: 0,
        totalPurchased: 0,
        totalUsed: 0,
        aiAccessEnabled: true,
      };
      wallets.set(k, w);
    }
    return w;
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
    if (rec.bucket === 'workspace_starter') {
      const ws = workspaces.get(rec.workspaceId);
      if (ws) {
        ws.aiFreeStarterRemaining += rec.amount;
        balanceAfter = ws.aiFreeStarterRemaining;
      }
    } else {
      const wal = getOrInitWallet(rec.workspaceId, rec.uid);
      wal.purchasedRemaining += rec.amount;
      wal.totalUsed = Math.max(0, wal.totalUsed - rec.amount);
      balanceAfter = wal.purchasedRemaining;
    }
    const ev: AiProgressEvent = nextStatus === 'cancelled' ? 'cancelled' : 'failed';
    rec.status = nextStatus;
    rec.progressEvent = ev;
    rec.refundedAtMs = nowMs;
    rec.updatedAtMs = nowMs;
    rec.lastErrorSafe = reason.slice(0, 200);
    rec.history.push({ event: ev, atMs: nowMs, note: 'refunded' });
    ledgers.set(`ref_${rec.reservationId}`, {
      id: `ref_${rec.reservationId}`,
      workspaceId: rec.workspaceId,
      uid: rec.uid,
      type: 'refund',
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
    seedWorkspace(workspaceId, starterCredits = options?.starterCredits ?? 5, aiEnabled = true) {
      if (!workspaces.has(workspaceId)) {
        workspaces.set(workspaceId, {
          aiFreeStarterRemaining: Math.max(0, Math.floor(starterCredits)),
          aiFreeStarterTotalGranted: Math.max(0, Math.floor(starterCredits)),
          aiFreeStarterGranted: true,
          aiEnabled,
        });
      }
    },
    async getGlobalKillSwitch() {
      return globalKillSwitch;
    },
    async setGlobalKillSwitch(disabled) {
      globalKillSwitch = Boolean(disabled);
    },
    async getWorkspaceAiSummary(workspaceId) {
      const ws = workspaces.get(workspaceId);
      return ws
        ? { ...ws }
        : {
            aiFreeStarterRemaining: 0,
            aiFreeStarterTotalGranted: 0,
            aiFreeStarterGranted: false,
            aiEnabled: true,
          };
    },
    async getMemberWallet(workspaceId, uid) {
      return { ...getOrInitWallet(workspaceId, uid) };
    },
    async listWorkspaceWallets(workspaceId) {
      return Array.from(wallets.values())
        .filter((w) => w.workspaceId === workspaceId)
        .map((w) => ({ ...w }));
    },
    async setMemberAiAccess(workspaceId, targetUid, enabled) {
      const wal = getOrInitWallet(workspaceId, targetUid);
      wal.aiAccessEnabled = Boolean(enabled);
      return { ...wal };
    },
    async reserveCredit(input) {
      const nowMs = input.nowMs ?? Date.now();
      const existing = reservations.get(rKey(input.workspaceId, input.reservationId));
      const ws = workspaces.get(input.workspaceId);
      const wal = getOrInitWallet(input.workspaceId, input.uid);
      if (existing) {
        return {
          ok: true,
          deduplicated: true,
          reservation: { ...existing, history: [...existing.history] },
          bucket: existing.bucket,
          remainingStarterForAdmin:
            input.role === 'company_admin' ? ws?.aiFreeStarterRemaining ?? 0 : null,
          remainingWalletPurchased: wal.purchasedRemaining,
        };
      }
      if (!ws) throw new AiCreditError(404, 'WORKSPACE_NOT_FOUND', 'Workspace not found.');
      if (!ws.aiEnabled) {
        throw new AiCreditError(403, 'WORKSPACE_AI_DISABLED', 'Veylo AI is disabled.');
      }
      if (input.role === 'company_staff' && !wal.aiAccessEnabled) {
        throw new AiCreditError(403, 'MEMBER_AI_DISABLED', 'Veylo AI access disabled by Admin.');
      }
      let bucket: AiCreditBucket;
      let balanceAfter = 0;
      if (input.role === 'company_admin' && ws.aiFreeStarterRemaining > 0) {
        bucket = 'workspace_starter';
        ws.aiFreeStarterRemaining -= 1;
        balanceAfter = ws.aiFreeStarterRemaining;
      } else if (wal.purchasedRemaining > 0) {
        bucket = 'user_wallet';
        wal.purchasedRemaining -= 1;
        wal.totalUsed += 1;
        balanceAfter = wal.purchasedRemaining;
      } else {
        throw new AiCreditError(
          402,
          'INSUFFICIENT_AI_CREDITS',
          input.role === 'company_admin'
            ? "You've used all available Veylo AI requests. Top up with an AI Request Pack ($5 / $10 / $15) to continue."
            : 'Your account has 0 Veylo AI requests remaining. Please ask your Company Admin to allocate AI requests.'
        );
      }
      const rec: AiReservationRecord = {
        reservationId: input.reservationId,
        jobId: input.jobId,
        workspaceId: input.workspaceId,
        uid: input.uid,
        role: input.role,
        bucket,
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
        type: 'reserve',
        bucket,
        delta: -1,
        balanceAfter,
        referenceId: input.reservationId,
        reason: input.taskType,
        createdAtMs: nowMs,
      });
      return {
        ok: true,
        deduplicated: false,
        reservation: { ...rec, history: [...rec.history] },
        bucket,
        remainingStarterForAdmin: input.role === 'company_admin' ? ws.aiFreeStarterRemaining : null,
        remainingWalletPurchased: wal.purchasedRemaining,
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
      r.status = 'completed';
      r.progressEvent = 'completed';
      r.resultSpoolId = params.resultSpoolId;
      r.resultSha256 = params.resultSha256;
      r.outputPersistedAtMs = nowMs;
      r.completedAtMs = nowMs;
      r.leaseExpiresAtMs = null;
      r.updatedAtMs = nowMs;
      r.history.push({ event: 'result_persisted', atMs: nowMs });
      r.history.push({ event: 'completed', atMs: nowMs });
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
    async grantPurchasedCredits(params) {
      const id = `led_${params.type || 'purchase'}_${params.referenceId}`;
      const wal = getOrInitWallet(params.workspaceId, params.targetUid);
      if (ledgers.has(id)) {
        return { wallet: { ...wal }, deduplicated: true };
      }
      const amt = Math.max(1, Math.floor(params.amount));
      wal.purchasedRemaining += amt;
      wal.totalPurchased += amt;
      ledgers.set(id, {
        id,
        workspaceId: params.workspaceId,
        uid: params.targetUid,
        type: params.type || 'purchase',
        bucket: 'user_wallet',
        delta: amt,
        balanceAfter: wal.purchasedRemaining,
        referenceId: params.referenceId,
        actorUid: params.actorUid,
        reason: params.reason,
        createdAtMs: params.nowMs ?? Date.now(),
      });
      return { wallet: { ...wal }, deduplicated: false };
    },
    async reassignWalletCredits(params) {
      if (params.sourceUid === params.recipientUid) {
        throw new AiCreditError(400, 'INVALID_RECIPIENT', 'Same user.');
      }
      const src = getOrInitWallet(params.workspaceId, params.sourceUid);
      const dst = getOrInitWallet(params.workspaceId, params.recipientUid);
      const amt = Math.max(1, Math.floor(params.amount));
      if (src.purchasedRemaining < amt) {
        throw new AiCreditError(409, 'INSUFFICIENT_SOURCE_BALANCE', 'Not enough credits.');
      }
      src.purchasedRemaining -= amt;
      src.aiAccessEnabled = false;
      dst.purchasedRemaining += amt;
      dst.totalPurchased += amt;
      const nowMs = params.nowMs ?? Date.now();
      const refId = params.referenceId || `reassign_${nowMs}`;
      ledgers.set(`out_${refId}`, {
        id: `out_${refId}`,
        workspaceId: params.workspaceId,
        uid: params.sourceUid,
        type: 'reassign_out',
        bucket: 'user_wallet',
        delta: -amt,
        balanceAfter: src.purchasedRemaining,
        referenceId: refId,
        actorUid: params.actorUid,
        reason: params.reason,
        createdAtMs: nowMs,
      });
      ledgers.set(`in_${refId}`, {
        id: `in_${refId}`,
        workspaceId: params.workspaceId,
        uid: params.recipientUid,
        type: 'reassign_in',
        bucket: 'user_wallet',
        delta: amt,
        balanceAfter: dst.purchasedRemaining,
        referenceId: refId,
        actorUid: params.actorUid,
        reason: params.reason,
        createdAtMs: nowMs,
      });
      return { source: { ...src }, recipient: { ...dst } };
    },
    async listMemberLedger(workspaceId, uid, limit = 50) {
      return Array.from(ledgers.values())
        .filter((e) => e.workspaceId === workspaceId && e.uid === uid)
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
      return Array.from(reservations.values()).filter(
        (r) =>
          (!workspaceId || r.workspaceId === workspaceId) &&
          (r.status === 'reserved' ||
            r.status === 'queued' ||
            r.status === 'processing' ||
            r.status === 'retry_pending') &&
          r.leaseExpiresAtMs !== null &&
          r.leaseExpiresAtMs <= nowMs
      );
    },
  };
}
