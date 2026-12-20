import { FieldValue, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { getFirebaseAdminFirestore, hasFirebaseAdminCredentials } from './firebaseAdmin.ts';
import { sanitizeExternalText } from './sanitization.ts';
import type { HandoverSagaStage } from '../types/crm.ts';

export interface HandoverOperationRecord {
  operationId: string;
  workspaceId: string;
  departingUid: string;
  replacementUid: string | null;
  stage: HandoverSagaStage;
  handoverPending: boolean;
  reason: string | null;
  crmIntegrityPassed: boolean;
  crmIntegrityDigest: string | null;
  aiHandoverStatus: 'pending' | 'transferred' | 'not_applicable';
  aiTransferredCredits: number;
  suspendedAt: string | null;
  suspendedByUid: string | null;
  crmVerifiedAt: string | null;
  crmVerifiedByUid: string | null;
  aiTransferredAt: string | null;
  aiTransferredByUid: string | null;
  completedAt: string | null;
  completedByUid: string | null;
  suspendAuditEventId: string | null;
  completeAuditEventId: string | null;
  updatedAt: string;
}

export interface AuthoritativeMemberRecord {
  uid: string;
  email?: string;
  displayName?: string;
  workspaceId: string;
  companyId: string;
  role?: 'company_admin' | 'company_staff';
  status: 'active' | 'suspended' | 'revoked';
  handoverPending: boolean;
  handoverOperationId: string | null;
  handoverStage: HandoverSagaStage | null;
  handoverReason: string | null;
  handoverSuspendedAt: string | null;
  handoverSuspendedByUid: string | null;
  handoverReplacementUid: string | null;
  handoverCompletedAt: string | null;
  handoverCompletedByUid: string | null;
  updatedAt: string;
}

export interface WorkspaceHandoverStateSnapshot {
  members: Map<string, AuthoritativeMemberRecord>;
  operationsByUid: Map<string, HandoverOperationRecord>;
  operationsById: Map<string, HandoverOperationRecord>;
}

export class HandoverPersistenceError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly recoverable: boolean;

  constructor(status: number, code: string, message: string, recoverable = true) {
    super(message);
    this.name = 'HandoverPersistenceError';
    this.status = status;
    this.code = code;
    this.recoverable = recoverable;
    Object.setPrototypeOf(this, HandoverPersistenceError.prototype);
  }
}

export interface EmergencySuspendPersistenceInput {
  workspaceId: string;
  memberUid: string;
  memberEmail?: string;
  memberDisplayName?: string;
  memberRole?: 'company_admin' | 'company_staff';
  actorUid: string;
  operationId: string;
  reason: string;
  replacementUid?: string | null;
  now?: Date;
}

export interface EmergencySuspendPersistenceResult {
  member: AuthoritativeMemberRecord;
  operation: HandoverOperationRecord;
  deduplicated: boolean;
  auditRecorded: boolean;
  preservedExistingOperationId: boolean;
}

export interface RecordCrmVerifiedPersistenceInput {
  workspaceId: string;
  departingUid: string;
  replacementUid: string;
  operationId: string;
  actorUid: string;
  manifestHash: string;
  now?: Date;
}

export interface RecordCrmVerifiedPersistenceResult {
  member: AuthoritativeMemberRecord | null;
  operation: HandoverOperationRecord;
  deduplicated: boolean;
}

export interface RecordAiTransferredPersistenceInput {
  workspaceId: string;
  sourceUid: string;
  recipientUid: string;
  operationId: string;
  actorUid: string;
  status: 'transferred' | 'not_applicable';
  transferredCredits: number;
  now?: Date;
}

export interface RecordAiTransferredPersistenceResult {
  operation: HandoverOperationRecord;
  deduplicated: boolean;
}

export interface CompleteHandoverPersistenceInput {
  workspaceId: string;
  memberUid: string;
  memberEmail?: string;
  memberDisplayName?: string;
  memberRole?: 'company_admin' | 'company_staff';
  actorUid: string;
  operationId: string;
  crmIntegrityPassed: boolean;
  aiHandoverStatus: 'transferred' | 'not_applicable';
  replacementUid?: string | null;
  now?: Date;
}

export interface CompleteHandoverPersistenceResult {
  member: AuthoritativeMemberRecord;
  operation: HandoverOperationRecord;
  deduplicated: boolean;
  auditRecorded: boolean;
}

export interface HandoverPersistenceStore {
  isConfigured(): boolean;
  getMember(workspaceId: string, memberUid: string): Promise<AuthoritativeMemberRecord | null>;
  getOperation(workspaceId: string, operationId: string): Promise<HandoverOperationRecord | null>;
  listWorkspaceHandoverState(workspaceId: string): Promise<WorkspaceHandoverStateSnapshot>;
  emergencySuspend(
    input: EmergencySuspendPersistenceInput
  ): Promise<EmergencySuspendPersistenceResult>;
  recordCrmVerified(
    input: RecordCrmVerifiedPersistenceInput
  ): Promise<RecordCrmVerifiedPersistenceResult>;
  recordAiTransferred(
    input: RecordAiTransferredPersistenceInput
  ): Promise<RecordAiTransferredPersistenceResult>;
  completeHandover(
    input: CompleteHandoverPersistenceInput
  ): Promise<CompleteHandoverPersistenceResult>;
}

const DEFAULT_FIRESTORE_TIMEOUT_MS = 8_000;

function toIsoStringOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return val;
  if (typeof val === 'object' && val !== null) {
    const maybeTs = val as { toDate?: () => Date; seconds?: number };
    if (typeof maybeTs.toDate === 'function') {
      return maybeTs.toDate().toISOString();
    }
    if (typeof maybeTs.seconds === 'number') {
      return new Date(maybeTs.seconds * 1000).toISOString();
    }
  }
  return null;
}

function normalizeStage(val: unknown): HandoverSagaStage | null {
  if (
    val === 'access_suspended' ||
    val === 'crm_verified' ||
    val === 'ai_transferred' ||
    val === 'completed'
  ) {
    return val;
  }
  return null;
}

function stageRank(stage: HandoverSagaStage | null | undefined): number {
  switch (stage) {
    case 'access_suspended':
      return 1;
    case 'crm_verified':
      return 2;
    case 'ai_transferred':
      return 3;
    case 'completed':
      return 4;
    default:
      return 0;
  }
}

function maxStage(a: HandoverSagaStage | null | undefined, b: HandoverSagaStage): HandoverSagaStage {
  return stageRank(a) >= stageRank(b) && a ? a : b;
}

function normalizeMemberDoc(
  workspaceId: string,
  memberUid: string,
  data: Record<string, unknown>
): AuthoritativeMemberRecord {
  const status =
    data.status === 'suspended' || data.status === 'revoked' ? data.status : 'active';
  const role =
    data.role === 'company_admin'
      ? 'company_admin'
      : data.role === 'company_staff'
        ? 'company_staff'
        : undefined;
  return {
    uid: String(data.uid || memberUid),
    ...(typeof data.email === 'string' && data.email ? { email: data.email } : {}),
    ...(typeof data.displayName === 'string' && data.displayName
      ? { displayName: data.displayName }
      : {}),
    workspaceId: String(data.workspaceId || workspaceId),
    companyId: String(data.companyId || workspaceId),
    ...(role ? { role } : {}),
    status,
    handoverPending: data.handoverPending === true,
    handoverOperationId:
      typeof data.handoverOperationId === 'string' && data.handoverOperationId
        ? data.handoverOperationId
        : null,
    handoverStage: normalizeStage(data.handoverStage),
    handoverReason: typeof data.handoverReason === 'string' ? data.handoverReason : null,
    handoverSuspendedAt: toIsoStringOrNull(data.handoverSuspendedAt),
    handoverSuspendedByUid:
      typeof data.handoverSuspendedByUid === 'string' ? data.handoverSuspendedByUid : null,
    handoverReplacementUid:
      typeof data.handoverReplacementUid === 'string' ? data.handoverReplacementUid : null,
    handoverCompletedAt: toIsoStringOrNull(data.handoverCompletedAt),
    handoverCompletedByUid:
      typeof data.handoverCompletedByUid === 'string' ? data.handoverCompletedByUid : null,
    updatedAt: toIsoStringOrNull(data.updatedAt) || new Date().toISOString(),
  };
}

function normalizeOperationDoc(
  workspaceId: string,
  operationId: string,
  data: Record<string, unknown>
): HandoverOperationRecord {
  const aiStatus =
    data.aiHandoverStatus === 'transferred' || data.aiHandoverStatus === 'not_applicable'
      ? data.aiHandoverStatus
      : 'pending';
  return {
    operationId: String(data.operationId || operationId),
    workspaceId: String(data.workspaceId || workspaceId),
    departingUid: String(data.departingUid || ''),
    replacementUid: typeof data.replacementUid === 'string' ? data.replacementUid : null,
    stage: normalizeStage(data.stage) || 'access_suspended',
    handoverPending: data.handoverPending === true,
    reason: typeof data.reason === 'string' ? data.reason : null,
    crmIntegrityPassed: data.crmIntegrityPassed === true,
    crmIntegrityDigest:
      typeof data.crmIntegrityDigest === 'string' ? data.crmIntegrityDigest : null,
    aiHandoverStatus: aiStatus,
    aiTransferredCredits: Math.max(0, Math.floor(Number(data.aiTransferredCredits) || 0)),
    suspendedAt: toIsoStringOrNull(data.suspendedAt),
    suspendedByUid: typeof data.suspendedByUid === 'string' ? data.suspendedByUid : null,
    crmVerifiedAt: toIsoStringOrNull(data.crmVerifiedAt),
    crmVerifiedByUid: typeof data.crmVerifiedByUid === 'string' ? data.crmVerifiedByUid : null,
    aiTransferredAt: toIsoStringOrNull(data.aiTransferredAt),
    aiTransferredByUid:
      typeof data.aiTransferredByUid === 'string' ? data.aiTransferredByUid : null,
    completedAt: toIsoStringOrNull(data.completedAt),
    completedByUid: typeof data.completedByUid === 'string' ? data.completedByUid : null,
    suspendAuditEventId:
      typeof data.suspendAuditEventId === 'string' ? data.suspendAuditEventId : null,
    completeAuditEventId:
      typeof data.completeAuditEventId === 'string' ? data.completeAuditEventId : null,
    updatedAt: toIsoStringOrNull(data.updatedAt) || new Date().toISOString(),
  };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          reject(new HandoverPersistenceError(504, 'FIRESTORE_WRITE_TIMEOUT', timeoutMessage, true));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function wrapPersistenceError(err: unknown, context: string): never {
  if (err instanceof HandoverPersistenceError) {
    throw err;
  }
  if (err instanceof Error && err.name === 'HandoverPersistenceError') {
    throw err;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/deadline|timed?\s*out|DEADLINE_EXCEEDED/i.test(msg)) {
    throw new HandoverPersistenceError(
      504,
      'FIRESTORE_WRITE_TIMEOUT',
      `${context} timed out waiting for Firestore persistence. Retry safely with the same operationId.`,
      true
    );
  }
  if (/unavailable|ECONNREFUSED|ENOTFOUND|network/i.test(msg)) {
    throw new HandoverPersistenceError(
      503,
      'FIRESTORE_UNAVAILABLE',
      `${context} failed because Firestore is temporarily unavailable. Retry safely with the same operationId.`,
      true
    );
  }
  throw new HandoverPersistenceError(
    503,
    'FIRESTORE_PERSISTENCE_FAILED',
    `${context} could not be persisted reliably to Firestore. Retry safely with the same operationId.`,
    true
  );
}

export function createFirestoreHandoverStore(opts: {
  getDb?: () => Firestore;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
} = {}): HandoverPersistenceStore {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FIRESTORE_TIMEOUT_MS;
  const env = opts.env ?? process.env;

  const isEnvConfigured = () =>
    Boolean(opts.getDb) ||
    hasFirebaseAdminCredentials(env) ||
    Boolean((env.FIRESTORE_EMULATOR_HOST || '').trim());

  const requireDb = (): Firestore => {
    if (!isEnvConfigured()) {
      throw new HandoverPersistenceError(
        503,
        'FIRESTORE_UNAVAILABLE',
        'Authoritative Firestore persistence is unavailable (Admin SDK not configured). Handover state was not modified.',
        true
      );
    }
    try {
      return opts.getDb ? opts.getDb() : getFirebaseAdminFirestore(env);
    } catch (err) {
      throw new HandoverPersistenceError(
        503,
        'FIRESTORE_UNAVAILABLE',
        err instanceof Error
          ? `Firestore Admin SDK unavailable: ${err.message}`
          : 'Firestore Admin SDK unavailable.',
        true
      );
    }
  };

  const memberDocRef = (db: Firestore, workspaceId: string, memberUid: string) =>
    db.collection('workspaces').doc(workspaceId).collection('members').doc(memberUid);

  const opDocRef = (db: Firestore, workspaceId: string, operationId: string) =>
    db.collection('workspaces').doc(workspaceId).collection('handover_operations').doc(operationId);

  return {
    isConfigured: isEnvConfigured,

    async getMember(workspaceId, memberUid) {
      if (!isEnvConfigured()) return null;
      const db = requireDb();
      try {
        const snap = await withTimeout(
          memberDocRef(db, workspaceId, memberUid).get(),
          timeoutMs,
          'Firestore member read timed out'
        );
        if (!snap.exists) return null;
        return normalizeMemberDoc(workspaceId, memberUid, (snap.data() || {}) as Record<string, unknown>);
      } catch (err) {
        return wrapPersistenceError(err, 'Firestore member read');
      }
    },

    async getOperation(workspaceId, operationId) {
      if (!isEnvConfigured()) return null;
      const db = requireDb();
      try {
        const snap = await withTimeout(
          opDocRef(db, workspaceId, operationId).get(),
          timeoutMs,
          'Firestore handover operation read timed out'
        );
        if (!snap.exists) return null;
        return normalizeOperationDoc(
          workspaceId,
          operationId,
          (snap.data() || {}) as Record<string, unknown>
        );
      } catch (err) {
        return wrapPersistenceError(err, 'Firestore handover operation read');
      }
    },

    async listWorkspaceHandoverState(workspaceId) {
      if (!isEnvConfigured()) {
        return {
          members: new Map(),
          operationsByUid: new Map(),
          operationsById: new Map(),
        };
      }
      const db = requireDb();
      try {
        const [membersSnap, opsSnap] = await withTimeout(
          Promise.all([
            db.collection('workspaces').doc(workspaceId).collection('members').limit(250).get(),
            db.collection('workspaces').doc(workspaceId).collection('handover_operations').limit(250).get(),
          ]),
          timeoutMs,
          'Firestore handover state hydration timed out'
        );
        const members = new Map<string, AuthoritativeMemberRecord>();
        for (const docSnap of membersSnap.docs) {
          members.set(
            docSnap.id,
            normalizeMemberDoc(workspaceId, docSnap.id, (docSnap.data() || {}) as Record<string, unknown>)
          );
        }
        const operationsById = new Map<string, HandoverOperationRecord>();
        const operationsByUid = new Map<string, HandoverOperationRecord>();
        for (const opSnap of opsSnap.docs) {
          const op = normalizeOperationDoc(
            workspaceId,
            opSnap.id,
            (opSnap.data() || {}) as Record<string, unknown>
          );
          operationsById.set(op.operationId, op);
          const prev = operationsByUid.get(op.departingUid);
          if (
            !prev ||
            op.handoverPending ||
            (!prev.handoverPending && op.updatedAt > prev.updatedAt)
          ) {
            operationsByUid.set(op.departingUid, op);
          }
        }
        return { members, operationsByUid, operationsById };
      } catch (err) {
        return wrapPersistenceError(err, 'Firestore handover hydration');
      }
    },

    async emergencySuspend(input) {
      const db = requireDb();
      const now = input.now ?? new Date();
      const nowIso = now.toISOString();
      const cleanReason = sanitizeExternalText(input.reason, 500);
      const cleanOpId = sanitizeExternalText(input.operationId, 128);
      const cleanReplacementUid = input.replacementUid?.trim() || null;

      try {
        const txResult = await withTimeout(
          db.runTransaction(async (tx) => {
            const mRef = memberDocRef(db, input.workspaceId, input.memberUid);
            const mSnap = await tx.get(mRef);
            const mData = mSnap.exists ? (mSnap.data() as Record<string, unknown>) : null;

            const existingOpId =
              mData && typeof mData.handoverOperationId === 'string' && mData.handoverOperationId
                ? mData.handoverOperationId
                : null;

            if (mData && mData.status === 'revoked' && mData.handoverPending !== true) {
              throw new HandoverPersistenceError(
                409,
                'HANDOVER_ALREADY_COMPLETED',
                'This workspace member departure has already been completed.',
                false
              );
            }

            // Preserve any existing active pending operationId across retries & different devices
            const alreadyPending = Boolean(
              mData && mData.status === 'suspended' && mData.handoverPending === true && existingOpId
            );
            const effectiveOpId = alreadyPending && existingOpId ? existingOpId : cleanOpId;
            const preservedExistingOperationId = alreadyPending && effectiveOpId !== cleanOpId;

            const oRef = opDocRef(db, input.workspaceId, effectiveOpId);
            const oSnap = await tx.get(oRef);
            const existingOp = oSnap.exists
              ? normalizeOperationDoc(
                  input.workspaceId,
                  effectiveOpId,
                  (oSnap.data() || {}) as Record<string, unknown>
                )
              : null;

            if (alreadyPending && existingOp) {
              return {
                effectiveOpId,
                expectedStage: existingOp.stage,
                deduplicated: true,
                auditRecorded: false,
                preservedExistingOperationId,
              };
            }

            const suspendedAtStr =
              (mData && toIsoStringOrNull(mData.handoverSuspendedAt)) ||
              existingOp?.suspendedAt ||
              nowIso;
            const suspendedAtTs = Timestamp.fromDate(new Date(suspendedAtStr));
            const nextStage: HandoverSagaStage = existingOp?.stage || 'access_suspended';
            const nextReplacement =
              cleanReplacementUid ??
              (mData && typeof mData.handoverReplacementUid === 'string'
                ? mData.handoverReplacementUid
                : null) ??
              existingOp?.replacementUid ??
              null;
            const nextReason =
              (alreadyPending && typeof mData?.handoverReason === 'string' && mData.handoverReason) ||
              cleanReason;
            const auditEventId = existingOp?.suspendAuditEventId || `aud_susp_${effectiveOpId}`;

            const memberWrite: Record<string, unknown> = {
              uid: input.memberUid,
              workspaceId: input.workspaceId,
              companyId: input.workspaceId,
              role:
                (mData?.role === 'company_admin' || mData?.role === 'company_staff'
                  ? mData.role
                  : input.memberRole) || 'company_staff',
              status: 'suspended',
              handoverPending: true,
              handoverOperationId: effectiveOpId,
              handoverStage: nextStage,
              handoverReason: nextReason,
              handoverSuspendedAt: suspendedAtTs,
              handoverSuspendedByUid:
                (typeof mData?.handoverSuspendedByUid === 'string' && mData.handoverSuspendedByUid) ||
                input.actorUid,
              handoverReplacementUid: nextReplacement,
              updatedAt: Timestamp.fromDate(now),
            };
            if (!mData?.email && input.memberEmail) {
              memberWrite.email = input.memberEmail.toLowerCase();
            }
            if (!mData?.displayName && input.memberDisplayName) {
              memberWrite.displayName = sanitizeExternalText(input.memberDisplayName, 120);
            }
            if (!mSnap.exists) {
              memberWrite.createdAt = FieldValue.serverTimestamp();
            }

            const opWrite: Record<string, unknown> = {
              operationId: effectiveOpId,
              workspaceId: input.workspaceId,
              departingUid: input.memberUid,
              replacementUid: nextReplacement,
              stage: nextStage,
              handoverPending: true,
              reason: nextReason,
              crmIntegrityPassed: existingOp?.crmIntegrityPassed ?? false,
              crmIntegrityDigest: existingOp?.crmIntegrityDigest ?? null,
              aiHandoverStatus: existingOp?.aiHandoverStatus ?? 'pending',
              aiTransferredCredits: existingOp?.aiTransferredCredits ?? 0,
              suspendedAt: suspendedAtTs,
              suspendedByUid: existingOp?.suspendedByUid || input.actorUid,
              suspendAuditEventId: auditEventId,
              updatedAt: Timestamp.fromDate(now),
            };
            if (!oSnap.exists) {
              opWrite.createdAt = FieldValue.serverTimestamp();
            }

            tx.set(mRef, memberWrite, { merge: true });
            tx.set(oRef, opWrite, { merge: true });

            return {
              effectiveOpId,
              expectedStage: nextStage,
              deduplicated: alreadyPending,
              auditRecorded: !alreadyPending,
              preservedExistingOperationId,
            };
          }),
          timeoutMs,
          'Firestore emergency suspension transaction timed out'
        );

        // Mandatory post-commit read-back verification
        const [mReadback, opReadback] = await withTimeout(
          Promise.all([
            memberDocRef(db, input.workspaceId, input.memberUid).get(),
            opDocRef(db, input.workspaceId, txResult.effectiveOpId).get(),
          ]),
          timeoutMs,
          'Firestore emergency suspension read-back timed out'
        );

        if (!mReadback.exists || !opReadback.exists) {
          throw new HandoverPersistenceError(
            503,
            'HANDOVER_READBACK_MISMATCH',
            'Emergency suspension write did not verify on Firestore read-back (document missing).',
            true
          );
        }

        const verifiedMember = normalizeMemberDoc(
          input.workspaceId,
          input.memberUid,
          (mReadback.data() || {}) as Record<string, unknown>
        );
        const verifiedOp = normalizeOperationDoc(
          input.workspaceId,
          txResult.effectiveOpId,
          (opReadback.data() || {}) as Record<string, unknown>
        );

        if (
          verifiedMember.status !== 'suspended' ||
          verifiedMember.handoverPending !== true ||
          verifiedMember.handoverOperationId !== txResult.effectiveOpId ||
          verifiedOp.operationId !== txResult.effectiveOpId ||
          verifiedOp.departingUid !== input.memberUid ||
          verifiedOp.handoverPending !== true ||
          verifiedOp.stage !== txResult.expectedStage
        ) {
          throw new HandoverPersistenceError(
            503,
            'HANDOVER_READBACK_MISMATCH',
            'Firestore read-back metadata mismatch detected after emergency suspension commit.',
            true
          );
        }

        return {
          member: verifiedMember,
          operation: verifiedOp,
          deduplicated: txResult.deduplicated,
          auditRecorded: txResult.auditRecorded,
          preservedExistingOperationId: txResult.preservedExistingOperationId,
        };
      } catch (err) {
        return wrapPersistenceError(err, 'Emergency suspension metadata persistence');
      }
    },

    async recordCrmVerified(input) {
      const db = requireDb();
      const now = input.now ?? new Date();
      const cleanOpId = sanitizeExternalText(input.operationId, 128);
      const cleanDigest = sanitizeExternalText(input.manifestHash, 128);

      try {
        const txResult = await withTimeout(
          db.runTransaction(async (tx) => {
            const mRef = memberDocRef(db, input.workspaceId, input.departingUid);
            const oRef = opDocRef(db, input.workspaceId, cleanOpId);
            const [mSnap, oSnap] = await Promise.all([tx.get(mRef), tx.get(oRef)]);
            const existingOp = oSnap.exists
              ? normalizeOperationDoc(
                  input.workspaceId,
                  cleanOpId,
                  (oSnap.data() || {}) as Record<string, unknown>
                )
              : null;

            if (existingOp && existingOp.departingUid && existingOp.departingUid !== input.departingUid) {
              throw new HandoverPersistenceError(
                409,
                'CONFLICTING_OPERATION_ID',
                'This handover operationId is already bound to another team member.',
                false
              );
            }

            const alreadyVerified = Boolean(existingOp?.crmIntegrityPassed);
            const nextStage = maxStage(existingOp?.stage, 'crm_verified');
            const isCompleted = nextStage === 'completed';

            const opWrite: Record<string, unknown> = {
              operationId: cleanOpId,
              workspaceId: input.workspaceId,
              departingUid: input.departingUid,
              replacementUid: input.replacementUid,
              stage: nextStage,
              handoverPending: !isCompleted,
              reason: existingOp?.reason ?? null,
              crmIntegrityPassed: true,
              crmIntegrityDigest: existingOp?.crmIntegrityDigest || cleanDigest,
              aiHandoverStatus: existingOp?.aiHandoverStatus ?? 'pending',
              aiTransferredCredits: existingOp?.aiTransferredCredits ?? 0,
              crmVerifiedAt: existingOp?.crmVerifiedAt
                ? Timestamp.fromDate(new Date(existingOp.crmVerifiedAt))
                : Timestamp.fromDate(now),
              crmVerifiedByUid: existingOp?.crmVerifiedByUid || input.actorUid,
              updatedAt: Timestamp.fromDate(now),
            };
            if (!oSnap.exists) {
              opWrite.createdAt = FieldValue.serverTimestamp();
            }
            tx.set(oRef, opWrite, { merge: true });

            if (mSnap.exists) {
              const mData = mSnap.data() as Record<string, unknown>;
              const memberCurrentOpId =
                typeof mData.handoverOperationId === 'string' ? mData.handoverOperationId : null;
              if (!memberCurrentOpId || memberCurrentOpId === cleanOpId || mData.handoverPending === true) {
                tx.set(
                  mRef,
                  {
                    handoverOperationId: memberCurrentOpId || cleanOpId,
                    handoverStage: maxStage(normalizeStage(mData.handoverStage), nextStage),
                    handoverReplacementUid: input.replacementUid,
                    updatedAt: Timestamp.fromDate(now),
                  },
                  { merge: true }
                );
              }
            }

            return {
              expectedStage: nextStage,
              deduplicated: alreadyVerified,
            };
          }),
          timeoutMs,
          'Firestore CRM verification checkpoint timed out'
        );

        const [mReadback, opReadback] = await withTimeout(
          Promise.all([
            memberDocRef(db, input.workspaceId, input.departingUid).get(),
            opDocRef(db, input.workspaceId, cleanOpId).get(),
          ]),
          timeoutMs,
          'Firestore CRM verification read-back timed out'
        );

        if (!opReadback.exists) {
          throw new HandoverPersistenceError(
            503,
            'HANDOVER_READBACK_MISMATCH',
            'CRM verification checkpoint missing on Firestore read-back.',
            true
          );
        }
        const verifiedOp = normalizeOperationDoc(
          input.workspaceId,
          cleanOpId,
          (opReadback.data() || {}) as Record<string, unknown>
        );
        if (!verifiedOp.crmIntegrityPassed || stageRank(verifiedOp.stage) < stageRank(txResult.expectedStage)) {
          throw new HandoverPersistenceError(
            503,
            'HANDOVER_READBACK_MISMATCH',
            'Firestore read-back verification failed for CRM integrity checkpoint.',
            true
          );
        }

        const verifiedMember = mReadback.exists
          ? normalizeMemberDoc(
              input.workspaceId,
              input.departingUid,
              (mReadback.data() || {}) as Record<string, unknown>
            )
          : null;

        return {
          member: verifiedMember,
          operation: verifiedOp,
          deduplicated: txResult.deduplicated,
        };
      } catch (err) {
        return wrapPersistenceError(err, 'CRM verification checkpoint persistence');
      }
    },

    async recordAiTransferred(input) {
      const db = requireDb();
      const now = input.now ?? new Date();
      const cleanOpId = sanitizeExternalText(input.operationId, 128);

      try {
        const txResult = await withTimeout(
          db.runTransaction(async (tx) => {
            const mRef = memberDocRef(db, input.workspaceId, input.sourceUid);
            const oRef = opDocRef(db, input.workspaceId, cleanOpId);
            const [mSnap, oSnap] = await Promise.all([tx.get(mRef), tx.get(oRef)]);
            const existingOp = oSnap.exists
              ? normalizeOperationDoc(
                  input.workspaceId,
                  cleanOpId,
                  (oSnap.data() || {}) as Record<string, unknown>
                )
              : null;

            if (existingOp && existingOp.stage === 'access_suspended' && !existingOp.crmIntegrityPassed) {
              throw new HandoverPersistenceError(
                409,
                'CRM_HANDOVER_REQUIRED',
                'BYOS CRM record handover verification must pass completely before recording AI credit transfer.',
                false
              );
            }

            const alreadyRecorded = Boolean(
              existingOp &&
                (existingOp.aiHandoverStatus === 'transferred' ||
                  existingOp.aiHandoverStatus === 'not_applicable') &&
                stageRank(existingOp.stage) >= stageRank('ai_transferred')
            );
            const nextStage = maxStage(existingOp?.stage, 'ai_transferred');
            const isCompleted = nextStage === 'completed';

            const opWrite: Record<string, unknown> = {
              operationId: cleanOpId,
              workspaceId: input.workspaceId,
              departingUid: input.sourceUid,
              replacementUid: input.recipientUid,
              stage: nextStage,
              handoverPending: !isCompleted,
              crmIntegrityPassed: true,
              aiHandoverStatus: existingOp?.aiHandoverStatus && existingOp.aiHandoverStatus !== 'pending'
                ? existingOp.aiHandoverStatus
                : input.status,
              aiTransferredCredits: Math.max(
                existingOp?.aiTransferredCredits ?? 0,
                Math.max(0, Math.floor(input.transferredCredits))
              ),
              aiTransferredAt: existingOp?.aiTransferredAt
                ? Timestamp.fromDate(new Date(existingOp.aiTransferredAt))
                : Timestamp.fromDate(now),
              aiTransferredByUid: existingOp?.aiTransferredByUid || input.actorUid,
              updatedAt: Timestamp.fromDate(now),
            };
            if (!oSnap.exists) {
              opWrite.createdAt = FieldValue.serverTimestamp();
            }
            tx.set(oRef, opWrite, { merge: true });

            if (mSnap.exists) {
              const mData = mSnap.data() as Record<string, unknown>;
              if (mData.handoverOperationId === cleanOpId || mData.handoverPending === true) {
                tx.set(
                  mRef,
                  {
                    handoverStage: maxStage(normalizeStage(mData.handoverStage), nextStage),
                    handoverReplacementUid: input.recipientUid,
                    updatedAt: Timestamp.fromDate(now),
                  },
                  { merge: true }
                );
              }
            }

            return {
              expectedStage: nextStage,
              deduplicated: alreadyRecorded,
            };
          }),
          timeoutMs,
          'Firestore AI transfer checkpoint timed out'
        );

        const opReadback = await withTimeout(
          opDocRef(db, input.workspaceId, cleanOpId).get(),
          timeoutMs,
          'Firestore AI transfer checkpoint read-back timed out'
        );
        if (!opReadback.exists) {
          throw new HandoverPersistenceError(
            503,
            'HANDOVER_READBACK_MISMATCH',
            'AI transfer checkpoint missing on Firestore read-back.',
            true
          );
        }
        const verifiedOp = normalizeOperationDoc(
          input.workspaceId,
          cleanOpId,
          (opReadback.data() || {}) as Record<string, unknown>
        );
        if (
          verifiedOp.aiHandoverStatus !== input.status ||
          stageRank(verifiedOp.stage) < stageRank(txResult.expectedStage)
        ) {
          throw new HandoverPersistenceError(
            503,
            'HANDOVER_READBACK_MISMATCH',
            'Firestore read-back mismatch detected after AI transfer checkpoint write.',
            true
          );
        }

        return {
          operation: verifiedOp,
          deduplicated: txResult.deduplicated,
        };
      } catch (err) {
        return wrapPersistenceError(err, 'AI transfer checkpoint persistence');
      }
    },

    async completeHandover(input) {
      if (!input.crmIntegrityPassed) {
        throw new HandoverPersistenceError(
          409,
          'HANDOVER_INCOMPLETE',
          'Verified CRM integrity and completed AI credit handover are required before finalizing departure.',
          false
        );
      }

      const db = requireDb();
      const now = input.now ?? new Date();
      const nowIso = now.toISOString();
      const cleanOpId = sanitizeExternalText(input.operationId, 128);
      const cleanReplacementUid = input.replacementUid?.trim() || null;

      try {
        const txResult = await withTimeout(
          db.runTransaction(async (tx) => {
            const mRef = memberDocRef(db, input.workspaceId, input.memberUid);
            const oRef = opDocRef(db, input.workspaceId, cleanOpId);
            const [mSnap, oSnap] = await Promise.all([tx.get(mRef), tx.get(oRef)]);

            const mData = mSnap.exists ? (mSnap.data() as Record<string, unknown>) : null;
            const existingOp = oSnap.exists
              ? normalizeOperationDoc(
                  input.workspaceId,
                  cleanOpId,
                  (oSnap.data() || {}) as Record<string, unknown>
                )
              : null;

            const activeMemberOpId =
              mData && typeof mData.handoverOperationId === 'string' && mData.handoverOperationId
                ? mData.handoverOperationId
                : null;

            if (
              mData &&
              mData.handoverPending === true &&
              activeMemberOpId &&
              activeMemberOpId !== cleanOpId
            ) {
              const activeOpSnap = await tx.get(opDocRef(db, input.workspaceId, activeMemberOpId));
              const activeOp = activeOpSnap.exists
                ? normalizeOperationDoc(
                    input.workspaceId,
                    activeMemberOpId,
                    (activeOpSnap.data() || {}) as Record<string, unknown>
                  )
                : null;
              if (!activeOp || !activeOp.crmIntegrityPassed) {
                throw new HandoverPersistenceError(
                  409,
                  'HANDOVER_OPERATION_MISMATCH',
                  `Active pending handover uses operationId "${activeMemberOpId}". Resume using the existing operationId after verifying CRM reassignment.`,
                  true
                );
              }
            }

            if (existingOp && existingOp.stage === 'access_suspended' && !existingOp.crmIntegrityPassed) {
              throw new HandoverPersistenceError(
                409,
                'HANDOVER_INCOMPLETE',
                'CRM reassignment verification must be persisted before completing an emergency-suspended handover.',
                true
              );
            }

            const alreadyCompleted = Boolean(
              mData &&
                mData.status === 'revoked' &&
                mData.handoverPending === false &&
                mData.handoverOperationId === cleanOpId &&
                existingOp?.stage === 'completed'
            );

            if (alreadyCompleted) {
              return {
                deduplicated: true,
                auditRecorded: false,
                expectedReplacementUid:
                  (typeof mData?.handoverReplacementUid === 'string' && mData.handoverReplacementUid) ||
                  existingOp?.replacementUid ||
                  cleanReplacementUid,
              };
            }

            const nextReplacement =
              cleanReplacementUid ??
              existingOp?.replacementUid ??
              (typeof mData?.handoverReplacementUid === 'string'
                ? mData.handoverReplacementUid
                : null) ??
              null;

            const completedAtTs = Timestamp.fromDate(
              new Date(
                (mData && toIsoStringOrNull(mData.handoverCompletedAt)) ||
                  existingOp?.completedAt ||
                  nowIso
              )
            );
            const completeAuditEventId =
              existingOp?.completeAuditEventId || `aud_comp_${cleanOpId}`;

            const memberWrite: Record<string, unknown> = {
              uid: input.memberUid,
              workspaceId: input.workspaceId,
              companyId: input.workspaceId,
              role:
                (mData?.role === 'company_admin' || mData?.role === 'company_staff'
                  ? mData.role
                  : input.memberRole) || 'company_staff',
              status: 'revoked',
              handoverPending: false,
              handoverOperationId: cleanOpId,
              handoverStage: 'completed',
              handoverReplacementUid: nextReplacement,
              handoverCompletedAt: completedAtTs,
              handoverCompletedByUid:
                (typeof mData?.handoverCompletedByUid === 'string' && mData.handoverCompletedByUid) ||
                input.actorUid,
              revokedAt: completedAtTs,
              updatedAt: Timestamp.fromDate(now),
            };
            if (!mData?.email && input.memberEmail) {
              memberWrite.email = input.memberEmail.toLowerCase();
            }
            if (!mData?.displayName && input.memberDisplayName) {
              memberWrite.displayName = sanitizeExternalText(input.memberDisplayName, 120);
            }
            if (!mSnap.exists) {
              memberWrite.createdAt = FieldValue.serverTimestamp();
            }

            const opWrite: Record<string, unknown> = {
              operationId: cleanOpId,
              workspaceId: input.workspaceId,
              departingUid: input.memberUid,
              replacementUid: nextReplacement,
              stage: 'completed',
              handoverPending: false,
              reason:
                existingOp?.reason ??
                (typeof mData?.handoverReason === 'string' ? mData.handoverReason : null),
              crmIntegrityPassed: true,
              crmIntegrityDigest: existingOp?.crmIntegrityDigest ?? null,
              aiHandoverStatus: input.aiHandoverStatus,
              aiTransferredCredits: existingOp?.aiTransferredCredits ?? 0,
              completedAt: completedAtTs,
              completedByUid: existingOp?.completedByUid || input.actorUid,
              completeAuditEventId,
              updatedAt: Timestamp.fromDate(now),
            };
            if (!oSnap.exists) {
              opWrite.createdAt = FieldValue.serverTimestamp();
            }

            tx.set(mRef, memberWrite, { merge: true });
            tx.set(oRef, opWrite, { merge: true });

            return {
              deduplicated: false,
              auditRecorded: true,
              expectedReplacementUid: nextReplacement,
            };
          }),
          timeoutMs,
          'Firestore departure completion transaction timed out'
        );

        // Mandatory post-commit read-back verification
        const [mReadback, opReadback] = await withTimeout(
          Promise.all([
            memberDocRef(db, input.workspaceId, input.memberUid).get(),
            opDocRef(db, input.workspaceId, cleanOpId).get(),
          ]),
          timeoutMs,
          'Firestore departure completion read-back timed out'
        );

        if (!mReadback.exists || !opReadback.exists) {
          throw new HandoverPersistenceError(
            503,
            'HANDOVER_READBACK_MISMATCH',
            'Departure completion write did not verify on Firestore read-back (document missing).',
            true
          );
        }

        const verifiedMember = normalizeMemberDoc(
          input.workspaceId,
          input.memberUid,
          (mReadback.data() || {}) as Record<string, unknown>
        );
        const verifiedOp = normalizeOperationDoc(
          input.workspaceId,
          cleanOpId,
          (opReadback.data() || {}) as Record<string, unknown>
        );

        if (
          verifiedMember.status !== 'revoked' ||
          verifiedMember.handoverPending !== false ||
          verifiedMember.handoverOperationId !== cleanOpId ||
          verifiedMember.handoverStage !== 'completed' ||
          verifiedOp.stage !== 'completed' ||
          verifiedOp.handoverPending !== false ||
          verifiedOp.aiHandoverStatus !== input.aiHandoverStatus
        ) {
          throw new HandoverPersistenceError(
            503,
            'HANDOVER_READBACK_MISMATCH',
            'Firestore read-back metadata mismatch detected after departure completion commit.',
            true
          );
        }

        return {
          member: verifiedMember,
          operation: verifiedOp,
          deduplicated: txResult.deduplicated,
          auditRecorded: txResult.auditRecorded,
        };
      } catch (err) {
        return wrapPersistenceError(err, 'Departure completion metadata persistence');
      }
    },
  };
}

export type HandoverFaultKind =
  | 'none'
  | 'unavailable'
  | 'reject_write'
  | 'timeout_write'
  | 'readback_mismatch';

export type HandoverFaultMethod =
  | 'emergencySuspend'
  | 'recordCrmVerified'
  | 'recordAiTransferred'
  | 'completeHandover';

export interface InMemoryHandoverStoreForTests extends HandoverPersistenceStore {
  seedMember(member: Partial<AuthoritativeMemberRecord> & { workspaceId: string; uid: string }): void;
  setFault(
    fault: HandoverFaultKind,
    opts?: {
      methods?: HandoverFaultMethod[];
      oneShot?: boolean;
    }
  ): void;
  clearFault(): void;
  getOperationSnapshot(workspaceId: string, operationId: string): HandoverOperationRecord | null;
}

export function createInMemoryHandoverStoreForTests(): InMemoryHandoverStoreForTests {
  const membersByWs = new Map<string, Map<string, AuthoritativeMemberRecord>>();
  const opsByWs = new Map<string, Map<string, HandoverOperationRecord>>();
  let configured = true;
  let activeFault: HandoverFaultKind = 'none';
  let faultMethods: Set<HandoverFaultMethod> | null = null;
  let faultOneShot = false;

  const getWsMembers = (wsId: string) => {
    let m = membersByWs.get(wsId);
    if (!m) {
      m = new Map();
      membersByWs.set(wsId, m);
    }
    return m;
  };

  const getWsOps = (wsId: string) => {
    let m = opsByWs.get(wsId);
    if (!m) {
      m = new Map();
      opsByWs.set(wsId, m);
    }
    return m;
  };

  const maybeTriggerFault = (method: HandoverFaultMethod, phase: 'write' | 'readback') => {
    if (activeFault === 'none') return;
    if (faultMethods && !faultMethods.has(method)) return;
    if (phase === 'write' && activeFault === 'readback_mismatch') return;
    if (phase === 'readback' && activeFault !== 'readback_mismatch') return;

    const fault = activeFault;
    if (faultOneShot) {
      activeFault = 'none';
      faultMethods = null;
      faultOneShot = false;
    }

    if (fault === 'unavailable') {
      throw new HandoverPersistenceError(
        503,
        'FIRESTORE_UNAVAILABLE',
        'Simulated Firestore unavailable during handover operation.',
        true
      );
    }
    if (fault === 'reject_write') {
      throw new HandoverPersistenceError(
        503,
        'FIRESTORE_PERSISTENCE_FAILED',
        'Simulated Firestore write rejection (PERMISSION_DENIED / ABORTED).',
        true
      );
    }
    if (fault === 'timeout_write') {
      throw new HandoverPersistenceError(
        504,
        'FIRESTORE_WRITE_TIMEOUT',
        'Simulated Firestore write deadline exceeded.',
        true
      );
    }
    if (fault === 'readback_mismatch') {
      throw new HandoverPersistenceError(
        503,
        'HANDOVER_READBACK_MISMATCH',
        'Simulated Firestore post-write read-back mismatch.',
        true
      );
    }
  };

  return {
    isConfigured: () => configured,

    seedMember(member) {
      const wsMembers = getWsMembers(member.workspaceId);
      wsMembers.set(member.uid, {
        uid: member.uid,
        email: member.email,
        displayName: member.displayName,
        workspaceId: member.workspaceId,
        companyId: member.companyId || member.workspaceId,
        role: member.role || 'company_staff',
        status: member.status || 'active',
        handoverPending: member.handoverPending ?? false,
        handoverOperationId: member.handoverOperationId ?? null,
        handoverStage: member.handoverStage ?? null,
        handoverReason: member.handoverReason ?? null,
        handoverSuspendedAt: member.handoverSuspendedAt ?? null,
        handoverSuspendedByUid: member.handoverSuspendedByUid ?? null,
        handoverReplacementUid: member.handoverReplacementUid ?? null,
        handoverCompletedAt: member.handoverCompletedAt ?? null,
        handoverCompletedByUid: member.handoverCompletedByUid ?? null,
        updatedAt: member.updatedAt || new Date().toISOString(),
      });
    },

    setFault(fault, opts) {
      configured = fault !== 'unavailable';
      activeFault = fault;
      faultMethods = opts?.methods ? new Set(opts.methods) : null;
      faultOneShot = Boolean(opts?.oneShot);
    },

    clearFault() {
      configured = true;
      activeFault = 'none';
      faultMethods = null;
      faultOneShot = false;
    },

    getOperationSnapshot(workspaceId, operationId) {
      const op = getWsOps(workspaceId).get(operationId);
      return op ? { ...op } : null;
    },

    async getMember(workspaceId, memberUid) {
      if (activeFault === 'unavailable' && !faultMethods) {
        throw new HandoverPersistenceError(503, 'FIRESTORE_UNAVAILABLE', 'Firestore unavailable.', true);
      }
      const m = getWsMembers(workspaceId).get(memberUid);
      return m ? { ...m } : null;
    },

    async getOperation(workspaceId, operationId) {
      if (activeFault === 'unavailable' && !faultMethods) {
        throw new HandoverPersistenceError(503, 'FIRESTORE_UNAVAILABLE', 'Firestore unavailable.', true);
      }
      const op = getWsOps(workspaceId).get(operationId);
      return op ? { ...op } : null;
    },

    async listWorkspaceHandoverState(workspaceId) {
      const members = new Map<string, AuthoritativeMemberRecord>();
      for (const [uid, m] of getWsMembers(workspaceId).entries()) {
        members.set(uid, { ...m });
      }
      const operationsById = new Map<string, HandoverOperationRecord>();
      const operationsByUid = new Map<string, HandoverOperationRecord>();
      for (const [id, op] of getWsOps(workspaceId).entries()) {
        const copy = { ...op };
        operationsById.set(id, copy);
        const prev = operationsByUid.get(copy.departingUid);
        if (
          !prev ||
          copy.handoverPending ||
          (!prev.handoverPending && copy.updatedAt > prev.updatedAt)
        ) {
          operationsByUid.set(copy.departingUid, copy);
        }
      }
      return { members, operationsByUid, operationsById };
    },

    async emergencySuspend(input) {
      maybeTriggerFault('emergencySuspend', 'write');
      const now = input.now ?? new Date();
      const nowIso = now.toISOString();
      const cleanReason = sanitizeExternalText(input.reason, 500);
      const cleanOpId = sanitizeExternalText(input.operationId, 128);
      const cleanReplacementUid = input.replacementUid?.trim() || null;

      const wsMembers = getWsMembers(input.workspaceId);
      const wsOps = getWsOps(input.workspaceId);
      const prevMember = wsMembers.get(input.memberUid);

      if (prevMember && prevMember.status === 'revoked' && !prevMember.handoverPending) {
        throw new HandoverPersistenceError(
          409,
          'HANDOVER_ALREADY_COMPLETED',
          'This workspace member departure has already been completed.',
          false
        );
      }

      const alreadyPending = Boolean(
        prevMember &&
          prevMember.status === 'suspended' &&
          prevMember.handoverPending &&
          prevMember.handoverOperationId
      );
      const effectiveOpId =
        alreadyPending && prevMember?.handoverOperationId ? prevMember.handoverOperationId : cleanOpId;
      const preservedExistingOperationId = alreadyPending && effectiveOpId !== cleanOpId;
      const existingOp = wsOps.get(effectiveOpId);

      // Simulate read-back mismatch BEFORE committing authoritative mutation (or detect after rollback)
      maybeTriggerFault('emergencySuspend', 'readback');

      if (alreadyPending && existingOp) {
        return {
          member: { ...prevMember! },
          operation: { ...existingOp },
          deduplicated: true,
          auditRecorded: false,
          preservedExistingOperationId,
        };
      }

      const stage: HandoverSagaStage = existingOp?.stage || 'access_suspended';
      const nextReplacement =
        cleanReplacementUid ?? prevMember?.handoverReplacementUid ?? existingOp?.replacementUid ?? null;
      const nextReason = (alreadyPending && prevMember?.handoverReason) || cleanReason;

      const nextMember: AuthoritativeMemberRecord = {
        uid: input.memberUid,
        email: prevMember?.email || input.memberEmail,
        displayName: prevMember?.displayName || input.memberDisplayName,
        workspaceId: input.workspaceId,
        companyId: input.workspaceId,
        role: prevMember?.role || input.memberRole || 'company_staff',
        status: 'suspended',
        handoverPending: true,
        handoverOperationId: effectiveOpId,
        handoverStage: stage,
        handoverReason: nextReason,
        handoverSuspendedAt: prevMember?.handoverSuspendedAt || existingOp?.suspendedAt || nowIso,
        handoverSuspendedByUid: prevMember?.handoverSuspendedByUid || input.actorUid,
        handoverReplacementUid: nextReplacement,
        handoverCompletedAt: prevMember?.handoverCompletedAt ?? null,
        handoverCompletedByUid: prevMember?.handoverCompletedByUid ?? null,
        updatedAt: nowIso,
      };
      const nextOp: HandoverOperationRecord = {
        operationId: effectiveOpId,
        workspaceId: input.workspaceId,
        departingUid: input.memberUid,
        replacementUid: nextReplacement,
        stage,
        handoverPending: true,
        reason: nextReason,
        crmIntegrityPassed: existingOp?.crmIntegrityPassed ?? false,
        crmIntegrityDigest: existingOp?.crmIntegrityDigest ?? null,
        aiHandoverStatus: existingOp?.aiHandoverStatus ?? 'pending',
        aiTransferredCredits: existingOp?.aiTransferredCredits ?? 0,
        suspendedAt: nextMember.handoverSuspendedAt,
        suspendedByUid: existingOp?.suspendedByUid || input.actorUid,
        crmVerifiedAt: existingOp?.crmVerifiedAt ?? null,
        crmVerifiedByUid: existingOp?.crmVerifiedByUid ?? null,
        aiTransferredAt: existingOp?.aiTransferredAt ?? null,
        aiTransferredByUid: existingOp?.aiTransferredByUid ?? null,
        completedAt: existingOp?.completedAt ?? null,
        completedByUid: existingOp?.completedByUid ?? null,
        suspendAuditEventId: existingOp?.suspendAuditEventId || `aud_susp_${effectiveOpId}`,
        completeAuditEventId: existingOp?.completeAuditEventId ?? null,
        updatedAt: nowIso,
      };

      wsMembers.set(input.memberUid, nextMember);
      wsOps.set(effectiveOpId, nextOp);

      return {
        member: { ...nextMember },
        operation: { ...nextOp },
        deduplicated: alreadyPending,
        auditRecorded: !alreadyPending,
        preservedExistingOperationId,
      };
    },

    async recordCrmVerified(input) {
      maybeTriggerFault('recordCrmVerified', 'write');
      const nowIso = (input.now ?? new Date()).toISOString();
      const cleanOpId = sanitizeExternalText(input.operationId, 128);
      const wsMembers = getWsMembers(input.workspaceId);
      const wsOps = getWsOps(input.workspaceId);
      const existingOp = wsOps.get(cleanOpId);

      if (existingOp && existingOp.departingUid !== input.departingUid) {
        throw new HandoverPersistenceError(
          409,
          'CONFLICTING_OPERATION_ID',
          'This handover operationId is already bound to another team member.',
          false
        );
      }

      maybeTriggerFault('recordCrmVerified', 'readback');

      const alreadyVerified = Boolean(existingOp?.crmIntegrityPassed);
      const nextStage = maxStage(existingOp?.stage, 'crm_verified');
      const nextOp: HandoverOperationRecord = {
        operationId: cleanOpId,
        workspaceId: input.workspaceId,
        departingUid: input.departingUid,
        replacementUid: input.replacementUid,
        stage: nextStage,
        handoverPending: nextStage !== 'completed',
        reason: existingOp?.reason ?? null,
        crmIntegrityPassed: true,
        crmIntegrityDigest: existingOp?.crmIntegrityDigest || sanitizeExternalText(input.manifestHash, 128),
        aiHandoverStatus: existingOp?.aiHandoverStatus ?? 'pending',
        aiTransferredCredits: existingOp?.aiTransferredCredits ?? 0,
        suspendedAt: existingOp?.suspendedAt ?? null,
        suspendedByUid: existingOp?.suspendedByUid ?? null,
        crmVerifiedAt: existingOp?.crmVerifiedAt || nowIso,
        crmVerifiedByUid: existingOp?.crmVerifiedByUid || input.actorUid,
        aiTransferredAt: existingOp?.aiTransferredAt ?? null,
        aiTransferredByUid: existingOp?.aiTransferredByUid ?? null,
        completedAt: existingOp?.completedAt ?? null,
        completedByUid: existingOp?.completedByUid ?? null,
        suspendAuditEventId: existingOp?.suspendAuditEventId ?? null,
        completeAuditEventId: existingOp?.completeAuditEventId ?? null,
        updatedAt: nowIso,
      };
      wsOps.set(cleanOpId, nextOp);

      const prevMember = wsMembers.get(input.departingUid);
      let updatedMember: AuthoritativeMemberRecord | null = prevMember ? { ...prevMember } : null;
      if (
        prevMember &&
        (!prevMember.handoverOperationId ||
          prevMember.handoverOperationId === cleanOpId ||
          prevMember.handoverPending)
      ) {
        updatedMember = {
          ...prevMember,
          handoverOperationId: prevMember.handoverOperationId || cleanOpId,
          handoverStage: maxStage(prevMember.handoverStage, nextStage),
          handoverReplacementUid: input.replacementUid,
          updatedAt: nowIso,
        };
        wsMembers.set(input.departingUid, updatedMember);
      }

      return {
        member: updatedMember ? { ...updatedMember } : null,
        operation: { ...nextOp },
        deduplicated: alreadyVerified,
      };
    },

    async recordAiTransferred(input) {
      maybeTriggerFault('recordAiTransferred', 'write');
      const nowIso = (input.now ?? new Date()).toISOString();
      const cleanOpId = sanitizeExternalText(input.operationId, 128);
      const wsMembers = getWsMembers(input.workspaceId);
      const wsOps = getWsOps(input.workspaceId);
      const existingOp = wsOps.get(cleanOpId);

      if (existingOp && existingOp.stage === 'access_suspended' && !existingOp.crmIntegrityPassed) {
        throw new HandoverPersistenceError(
          409,
          'CRM_HANDOVER_REQUIRED',
          'BYOS CRM record handover verification must pass completely before recording AI credit transfer.',
          false
        );
      }

      maybeTriggerFault('recordAiTransferred', 'readback');

      const alreadyRecorded = Boolean(
        existingOp &&
          (existingOp.aiHandoverStatus === 'transferred' ||
            existingOp.aiHandoverStatus === 'not_applicable') &&
          stageRank(existingOp.stage) >= stageRank('ai_transferred')
      );
      const nextStage = maxStage(existingOp?.stage, 'ai_transferred');
      const nextOp: HandoverOperationRecord = {
        operationId: cleanOpId,
        workspaceId: input.workspaceId,
        departingUid: input.sourceUid,
        replacementUid: input.recipientUid,
        stage: nextStage,
        handoverPending: nextStage !== 'completed',
        reason: existingOp?.reason ?? null,
        crmIntegrityPassed: true,
        crmIntegrityDigest: existingOp?.crmIntegrityDigest ?? null,
        aiHandoverStatus:
          existingOp?.aiHandoverStatus && existingOp.aiHandoverStatus !== 'pending'
            ? existingOp.aiHandoverStatus
            : input.status,
        aiTransferredCredits: Math.max(
          existingOp?.aiTransferredCredits ?? 0,
          Math.max(0, Math.floor(input.transferredCredits))
        ),
        suspendedAt: existingOp?.suspendedAt ?? null,
        suspendedByUid: existingOp?.suspendedByUid ?? null,
        crmVerifiedAt: existingOp?.crmVerifiedAt ?? nowIso,
        crmVerifiedByUid: existingOp?.crmVerifiedByUid ?? input.actorUid,
        aiTransferredAt: existingOp?.aiTransferredAt || nowIso,
        aiTransferredByUid: existingOp?.aiTransferredByUid || input.actorUid,
        completedAt: existingOp?.completedAt ?? null,
        completedByUid: existingOp?.completedByUid ?? null,
        suspendAuditEventId: existingOp?.suspendAuditEventId ?? null,
        completeAuditEventId: existingOp?.completeAuditEventId ?? null,
        updatedAt: nowIso,
      };
      wsOps.set(cleanOpId, nextOp);

      const prevMember = wsMembers.get(input.sourceUid);
      if (prevMember && (prevMember.handoverOperationId === cleanOpId || prevMember.handoverPending)) {
        wsMembers.set(input.sourceUid, {
          ...prevMember,
          handoverStage: maxStage(prevMember.handoverStage, nextStage),
          handoverReplacementUid: input.recipientUid,
          updatedAt: nowIso,
        });
      }

      return {
        operation: { ...nextOp },
        deduplicated: alreadyRecorded,
      };
    },

    async completeHandover(input) {
      if (!input.crmIntegrityPassed) {
        throw new HandoverPersistenceError(
          409,
          'HANDOVER_INCOMPLETE',
          'Verified CRM integrity and completed AI credit handover are required before finalizing departure.',
          false
        );
      }

      maybeTriggerFault('completeHandover', 'write');
      const nowIso = (input.now ?? new Date()).toISOString();
      const cleanOpId = sanitizeExternalText(input.operationId, 128);
      const cleanReplacementUid = input.replacementUid?.trim() || null;

      const wsMembers = getWsMembers(input.workspaceId);
      const wsOps = getWsOps(input.workspaceId);
      const prevMember = wsMembers.get(input.memberUid);
      const existingOp = wsOps.get(cleanOpId);

      if (
        prevMember?.handoverPending &&
        prevMember.handoverOperationId &&
        prevMember.handoverOperationId !== cleanOpId
      ) {
        const activeOp = wsOps.get(prevMember.handoverOperationId);
        if (!activeOp || !activeOp.crmIntegrityPassed) {
          throw new HandoverPersistenceError(
            409,
            'HANDOVER_OPERATION_MISMATCH',
            `Active pending handover uses operationId "${prevMember.handoverOperationId}". Resume using the existing operationId after verifying CRM reassignment.`,
            true
          );
        }
      }

      if (existingOp && existingOp.stage === 'access_suspended' && !existingOp.crmIntegrityPassed) {
        throw new HandoverPersistenceError(
          409,
          'HANDOVER_INCOMPLETE',
          'CRM reassignment verification must be persisted before completing an emergency-suspended handover.',
          true
        );
      }

      maybeTriggerFault('completeHandover', 'readback');

      const alreadyCompleted = Boolean(
        prevMember &&
          prevMember.status === 'revoked' &&
          !prevMember.handoverPending &&
          prevMember.handoverOperationId === cleanOpId &&
          existingOp?.stage === 'completed'
      );

      if (alreadyCompleted && existingOp) {
        return {
          member: { ...prevMember! },
          operation: { ...existingOp },
          deduplicated: true,
          auditRecorded: false,
        };
      }

      const nextReplacement =
        cleanReplacementUid ?? existingOp?.replacementUid ?? prevMember?.handoverReplacementUid ?? null;

      const nextMember: AuthoritativeMemberRecord = {
        uid: input.memberUid,
        email: prevMember?.email || input.memberEmail,
        displayName: prevMember?.displayName || input.memberDisplayName,
        workspaceId: input.workspaceId,
        companyId: input.workspaceId,
        role: prevMember?.role || input.memberRole || 'company_staff',
        status: 'revoked',
        handoverPending: false,
        handoverOperationId: cleanOpId,
        handoverStage: 'completed',
        handoverReason: prevMember?.handoverReason ?? existingOp?.reason ?? null,
        handoverSuspendedAt: prevMember?.handoverSuspendedAt ?? existingOp?.suspendedAt ?? null,
        handoverSuspendedByUid: prevMember?.handoverSuspendedByUid ?? existingOp?.suspendedByUid ?? null,
        handoverReplacementUid: nextReplacement,
        handoverCompletedAt: prevMember?.handoverCompletedAt || existingOp?.completedAt || nowIso,
        handoverCompletedByUid: prevMember?.handoverCompletedByUid || input.actorUid,
        updatedAt: nowIso,
      };
      const nextOp: HandoverOperationRecord = {
        operationId: cleanOpId,
        workspaceId: input.workspaceId,
        departingUid: input.memberUid,
        replacementUid: nextReplacement,
        stage: 'completed',
        handoverPending: false,
        reason: existingOp?.reason ?? prevMember?.handoverReason ?? null,
        crmIntegrityPassed: true,
        crmIntegrityDigest: existingOp?.crmIntegrityDigest ?? null,
        aiHandoverStatus: input.aiHandoverStatus,
        aiTransferredCredits: existingOp?.aiTransferredCredits ?? 0,
        suspendedAt: existingOp?.suspendedAt ?? prevMember?.handoverSuspendedAt ?? null,
        suspendedByUid: existingOp?.suspendedByUid ?? prevMember?.handoverSuspendedByUid ?? null,
        crmVerifiedAt: existingOp?.crmVerifiedAt ?? nowIso,
        crmVerifiedByUid: existingOp?.crmVerifiedByUid ?? input.actorUid,
        aiTransferredAt: existingOp?.aiTransferredAt ?? nowIso,
        aiTransferredByUid: existingOp?.aiTransferredByUid ?? input.actorUid,
        completedAt: nextMember.handoverCompletedAt,
        completedByUid: existingOp?.completedByUid || input.actorUid,
        suspendAuditEventId: existingOp?.suspendAuditEventId ?? null,
        completeAuditEventId: existingOp?.completeAuditEventId || `aud_comp_${cleanOpId}`,
        updatedAt: nowIso,
      };

      wsMembers.set(input.memberUid, nextMember);
      wsOps.set(cleanOpId, nextOp);

      return {
        member: { ...nextMember },
        operation: { ...nextOp },
        deduplicated: false,
        auditRecorded: true,
      };
    },
  };
}
