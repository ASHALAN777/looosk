import 'dotenv/config';
import crypto from 'node:crypto';
import { UnrecoverableError, Worker, type Job } from 'bullmq';
import { executeVeyloAiTask, toPublicAiError } from '../lib/aiChatService.ts';
import { createFirestoreAiCreditStore, type AiCreditStore } from '../lib/aiCredits.ts';
import {
  AI_QUEUE_NAME,
  createBullMqRedisConnection,
  parseAiQueueConcurrency,
  parseAiWorkerDrainDelaySec,
  parseAiWorkerStalledIntervalMs,
  type AiQueueJobData,
} from '../lib/aiQueue.ts';
import { defaultEncryptedSpool, type EncryptedTtlSpool } from '../lib/encryptedTtlSpool.ts';
import { AiUserLockManager, createIoRedisLockBackend } from '../lib/redisLock.ts';
import { redactSecretsForLog } from '../lib/sanitization.ts';

const WORKER_LEASE_DURATION_MS = 120_000;
const LOCK_RENEW_INTERVAL_MS = 60_000;

export interface AiWorkerProcessorDeps {
  creditStore: AiCreditStore;
  spool: EncryptedTtlSpool;
  lockManager: AiUserLockManager;
  executeTask?: typeof executeVeyloAiTask;
}

/**
 * Checkpointed single-job processor (exported for deterministic crash-recovery tests).
 */
export async function processAiQueueJob(
  data: AiQueueJobData,
  attemptNumber: number,
  maxAttempts: number,
  deps: AiWorkerProcessorDeps
): Promise<{ status: string }> {
  const { creditStore, spool, lockManager } = deps;
  const executeTask = deps.executeTask ?? executeVeyloAiTask;
  const attemptId = `att_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const isFinalAttempt = attemptNumber >= maxAttempts;

  const lockHandle =
    data.lockKey && data.lockToken ? { key: data.lockKey, token: data.lockToken } : null;

  let renewTimer: ReturnType<typeof setInterval> | null = null;
  if (lockHandle) {
    renewTimer = setInterval(() => {
      void lockManager.renew(lockHandle, WORKER_LEASE_DURATION_MS);
    }, LOCK_RENEW_INTERVAL_MS);
    renewTimer.unref?.();
  }

  let terminalReached = false;
  let dispatchStarted = false;

  try {
    // 1. Check existing reservation state before doing any work (crash / retry safety)
    const existing = await creditStore.getReservation(data.workspaceId, data.reservationId);
    if (!existing) {
      terminalReached = true;
      return { status: 'missing_reservation' };
    }
    if (
      existing.status === 'completed' ||
      existing.status === 'refunded' ||
      existing.status === 'cancelled'
    ) {
      terminalReached = true;
      return { status: existing.status };
    }

    // If previous attempt persisted encrypted output before crashing, finalize immediately
    if (existing.outputPersistedAtMs && existing.resultSpoolId) {
      await creditStore.markResultPersistedAndComplete({
        workspaceId: data.workspaceId,
        reservationId: data.reservationId,
        attemptId,
        resultSpoolId: existing.resultSpoolId,
        resultSha256: existing.resultSha256 || '',
      });
      terminalReached = true;
      return { status: 'completed_recovered' };
    }

    // 2. Read encrypted temporary job input (repeatable read for retries)
    const { payload: inputEntry } = await spool.readAiJobInput(
      data.workspaceId,
      data.inputSpoolId,
      { workerAuthorized: true }
    );
    await creditStore.markPayloadPrepared(data.workspaceId, data.reservationId);

    // 2b. Re-verify Staff AI access right before invoking Gemini; refund cleanly if disabled while queued
    const effectiveRole =
      data.role ?? (data.uid === data.workspaceId ? 'company_admin' : 'company_staff');
    if (effectiveRole !== 'company_admin') {
      const memberWallet = await creditStore.getMemberWallet(data.workspaceId, data.uid);
      if (memberWallet.aiAccessEnabled === false) {
        await creditStore
          .refundIdempotent({
            workspaceId: data.workspaceId,
            reservationId: data.reservationId,
            reason: 'Cancelled: Staff AI access was disabled by Company Admin.',
          })
          .catch(() => undefined);
        terminalReached = true;
        return { status: 'cancelled_member_disabled' };
      }
    }

    // 3. Transition to processing and checkpoint dispatch start BEFORE upstream call
    dispatchStarted = true;
    await creditStore.markProcessingAttempt({
      workspaceId: data.workspaceId,
      reservationId: data.reservationId,
      attemptId,
      leaseDurationMs: WORKER_LEASE_DURATION_MS,
      providerDispatchStarted: true,
    });

    // 4. Execute confidential Veylo AI task
    const taskOutput = await executeTask(inputEntry.taskType as Parameters<typeof executeTask>[0], inputEntry.body);

    // 5. Mark upstream response received (never complete before encrypted result persists!)
    await creditStore.markResponseReceived(data.workspaceId, data.reservationId, attemptId);

    // 6. Persist encrypted AI result to EncryptedTtlSpool (shared VEYLO_SPOOL_DIR)
    const stagedResult = await spool.stageAiJobResult({
      jobId: data.jobId,
      reservationId: data.reservationId,
      workspaceId: data.workspaceId,
      ownerUid: data.uid,
      taskType: data.taskType,
      result: taskOutput.result,
      persistedAt: new Date().toISOString(),
    });

    // 7. Atomically mark result_persisted & completed ONLY after spool write succeeded
    await creditStore.markResultPersistedAndComplete({
      workspaceId: data.workspaceId,
      reservationId: data.reservationId,
      attemptId,
      resultSpoolId: stagedResult.id,
      resultSha256: stagedResult.payloadSha256,
    });

    terminalReached = true;
    return { status: 'completed' };
  } catch (err) {
    const pubErr = toPublicAiError(err);
    const shouldRetry = pubErr.retryable && !isFinalAttempt;
    const rawDetail = redactSecretsForLog(err instanceof Error ? err.message : String(err));
    console.error(
      `[Veylo AI Worker] task=${data.taskType} job=${data.jobId} attempt=${attemptNumber}/${maxAttempts} code=${pubErr.code} retry=${shouldRetry} detail=${rawDetail}`
    );

    if (shouldRetry) {
      await creditStore
        .markRetryPending(data.workspaceId, data.reservationId, attemptId, pubErr.message)
        .catch(() => undefined);
      // Do NOT release Redis lock or delete input spool on retry_pending!
      throw new Error(pubErr.message);
    }

    // Terminal failure: refund exact credit bucket ONLY if we know generation failed cleanly
    // (not an ambiguous crash mid-dispatch).
    terminalReached = true;
    if (!dispatchStarted || pubErr.code !== 'AI_UNKNOWN_OUTCOME') {
      await creditStore
        .refundIdempotent({
          workspaceId: data.workspaceId,
          reservationId: data.reservationId,
          reason: pubErr.message,
        })
        .catch(() => undefined);
    }
    throw new UnrecoverableError(pubErr.message);
  } finally {
    if (renewTimer) {
      clearInterval(renewTimer);
    }
    if (terminalReached) {
      await spool.deleteAiJobInput(data.workspaceId, data.inputSpoolId).catch(() => undefined);
      if (lockHandle) {
        await lockManager.release(lockHandle).catch(() => undefined);
      }
    }
  }
}

async function startWorker(): Promise<void> {
  const redisConn = createBullMqRedisConnection('worker');
  if (!redisConn) {
    console.error('[Veylo AI Worker] REDIS_URL is not configured. Exiting.');
    process.exit(1);
  }

  const concurrency = parseAiQueueConcurrency();
  const creditStore = createFirestoreAiCreditStore();
  const lockManager = new AiUserLockManager(createIoRedisLockBackend());

  const worker = new Worker<AiQueueJobData>(
    AI_QUEUE_NAME,
    async (job: Job<AiQueueJobData>) => {
      const attemptNumber = (job.attemptsMade || 0) + 1;
      const maxAttempts = job.opts.attempts || 3;
      return processAiQueueJob(job.data, attemptNumber, maxAttempts, {
        creditStore,
        spool: defaultEncryptedSpool,
        lockManager,
      });
    },
    {
      connection: redisConn,
      concurrency,
      lockDuration: WORKER_LEASE_DURATION_MS,
      stalledInterval: parseAiWorkerStalledIntervalMs(),
      drainDelay: parseAiWorkerDrainDelaySec(),
    }
  );

  // Periodic spool TTL cleanup
  const purgeTimer = setInterval(() => {
    void defaultEncryptedSpool.purgeExpired().catch(() => undefined);
  }, 5 * 60_000);
  purgeTimer.unref?.();

  worker.on('failed', (_job, err) => {
    const safeMsg = toPublicAiError(err).message;
    console.error(`[Veylo AI Worker] Job failed: ${safeMsg}`);
  });

  worker.on('error', () => {
    console.error('[Veylo AI Worker] Transient worker connection issue.');
  });

  console.log(`[Veylo AI Worker] Started with concurrency=${concurrency}`);

  const shutdown = async () => {
    clearInterval(purgeTimer);
    await worker.close().catch(() => undefined);
    await lockManager.close().catch(() => undefined);
    await redisConn.quit().catch(() => redisConn.disconnect());
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
}

// Run standalone when invoked directly (`npm run worker:ai`)
const isDirectEntry =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('aiWorker.ts');

if (isDirectEntry) {
  void startWorker();
}
