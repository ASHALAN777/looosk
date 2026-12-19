import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createInMemoryAiCreditStoreForTests } from '../../src/lib/aiCredits';
import { EncryptedTtlSpool } from '../../src/lib/encryptedTtlSpool';
import { AiUserLockManager, createTestMemoryLockBackend } from '../../src/lib/redisLock';
import { processAiQueueJob } from '../../src/workers/aiWorker';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Veylo AI Worker Execution, Result Persistence & Stale-Lease Crash Recovery', () => {
  it('persists encrypted result BEFORE marking job completed and cleans up input spool', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veylo-worker-ok-'));
    tempDirs.push(dir);
    const spool = new EncryptedTtlSpool({
      spoolDir: dir,
      encryptionKeySecret: 'test-key-32-chars-minimum-secret!',
      persistToDisk: true,
    });
    const creditStore = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    const lockManager = new AiUserLockManager(createTestMemoryLockBackend());

    creditStore.seedWorkspace('ws_1', 5, true, 'admin_1');
    const reserved = await creditStore.reserveCredit({
      reservationId: 'res_ok',
      jobId: 'job_ok',
      workspaceId: 'ws_1',
      uid: 'admin_1',
      role: 'company_admin',
      taskType: 'chat',
    });
    const lock = await lockManager.acquire({ workspaceId: 'ws_1', uid: 'admin_1' });
    expect(lock.acquired).toBe(true);
    const input = await spool.stageAiJobInput({
      jobId: 'job_ok',
      reservationId: reserved.reservation.reservationId,
      workspaceId: 'ws_1',
      ownerUid: 'admin_1',
      taskType: 'chat',
      body: { messages: [{ role: 'user', content: 'Hello' }] },
      stagedAt: new Date().toISOString(),
    });

    const outcome = await processAiQueueJob(
      {
        jobId: 'job_ok',
        reservationId: reserved.reservation.reservationId,
        workspaceId: 'ws_1',
        uid: 'admin_1',
        taskType: 'chat',
        inputSpoolId: input.id,
        lockKey: lock.handle!.key,
        lockToken: lock.handle!.token,
        enqueuedAtMs: Date.now(),
      },
      1,
      3,
      {
        creditStore,
        lockManager,
        spool,
        executeTask: async () => ({
          taskType: 'chat',
          result: { reply: 'Pipeline looks healthy.' },
        }),
      }
    );

    expect(outcome.status).toBe('completed');
    const saved = await creditStore.getReservation('ws_1', reserved.reservation.reservationId);
    expect(saved?.status).toBe('completed');
    expect(saved?.resultSpoolId).toBeTruthy();

    // Input deleted, encrypted result retained until ack
    await expect(
      spool.readAiJobInput('ws_1', input.id, { workerAuthorized: true })
    ).rejects.toMatchObject({ status: 404 });
    const resPayload = await spool.readAiJobResult('ws_1', saved!.resultSpoolId!, 'admin_1');
    expect(resPayload.payload.result).toEqual({ reply: 'Pipeline looks healthy.' });

    // Lock released cleanly
    expect((await lockManager.acquire({ workspaceId: 'ws_1', uid: 'admin_1' })).acquired).toBe(
      true
    );
  });

  it('transitions to outcome_unknown (NOT blind refund) when worker lease expires after dispatch started', async () => {
    const creditStore = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    creditStore.seedWorkspace('ws_2', 5, true, 'admin_2');
    const nowMs = Date.now();

    const reserved = await creditStore.reserveCredit({
      reservationId: 'res_stale_post',
      jobId: 'job_stale_post',
      workspaceId: 'ws_2',
      uid: 'admin_2',
      role: 'company_admin',
      taskType: 'chat',
      nowMs,
    });
    await creditStore.markProcessingAttempt({
      workspaceId: 'ws_2',
      reservationId: reserved.reservation.reservationId,
      attemptId: 'att_1',
      leaseDurationMs: 60_000,
      providerDispatchStarted: true,
      nowMs,
    });

    // Lease expired with no persisted output -> must mark outcome_unknown without blind refund
    const reconciled = await creditStore.reconcileStaleReservation({
      workspaceId: 'ws_2',
      reservationId: reserved.reservation.reservationId,
      nowMs: nowMs + 120_000,
    });

    expect(reconciled.action).toBe('marked_outcome_unknown');
    expect(reconciled.reservation.status).toBe('outcome_unknown');
    const summary = await creditStore.getWorkspaceAiSummary('ws_2');
    expect(summary.aiFreeStarterRemaining).toBe(4);
  });

  it('refunds cleanly when worker lease expires BEFORE dispatch started', async () => {
    const creditStore = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    creditStore.seedWorkspace('ws_3', 5, true, 'admin_3');
    const nowMs = Date.now();

    const reserved = await creditStore.reserveCredit({
      reservationId: 'res_stale_pre',
      jobId: 'job_stale_pre',
      workspaceId: 'ws_3',
      uid: 'admin_3',
      role: 'company_admin',
      taskType: 'chat',
      nowMs,
    });
    await creditStore.markProcessingAttempt({
      workspaceId: 'ws_3',
      reservationId: reserved.reservation.reservationId,
      attemptId: 'att_pre',
      leaseDurationMs: 60_000,
      providerDispatchStarted: false,
      nowMs,
    });

    const reconciled = await creditStore.reconcileStaleReservation({
      workspaceId: 'ws_3',
      reservationId: reserved.reservation.reservationId,
      nowMs: nowMs + 120_000,
    });

    expect(reconciled.action).toBe('refunded_pre_dispatch');
    expect(reconciled.reservation.status).toBe('refunded');
    const summary = await creditStore.getWorkspaceAiSummary('ws_3');
    expect(summary.aiFreeStarterRemaining).toBe(5);
  });
});
