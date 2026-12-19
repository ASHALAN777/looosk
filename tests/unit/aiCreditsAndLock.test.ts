import { describe, expect, it } from 'vitest';
import {
  AI_CREDIT_PACKS,
  createInMemoryAiCreditStoreForTests,
  parseStarterCredits,
} from '../../src/lib/aiCredits';
import {
  AiUserLockManager,
  buildAiUserLockKey,
  createTestMemoryLockBackend,
} from '../../src/lib/redisLock';

describe('Veylo AI Credits & Workspace-Isolated Redis Single-Flight Lock', () => {
  it('parses AI_STARTER_CREDITS cleanly with default 5', () => {
    expect(parseStarterCredits({})).toBe(5);
    expect(parseStarterCredits({ AI_STARTER_CREDITS: '10' })).toBe(10);
    expect(parseStarterCredits({ AI_STARTER_CREDITS: '0' })).toBe(0);
    expect(parseStarterCredits({ AI_STARTER_CREDITS: '-4' })).toBe(5);
    expect(parseStarterCredits({ AI_STARTER_CREDITS: 'invalid' })).toBe(5);
  });

  it('defines exact one-time AI request packs ($5/100, $10/250, $15/400 base counts only)', () => {
    expect(AI_CREDIT_PACKS.ai_5.requests).toBe(100);
    expect(AI_CREDIT_PACKS.ai_5.bonusRequests).toBe(0);
    expect(AI_CREDIT_PACKS.ai_10.requests).toBe(250);
    expect(AI_CREDIT_PACKS.ai_10.bonusRequests).toBe(0);
    expect(AI_CREDIT_PACKS.ai_15.requests).toBe(400);
    expect(AI_CREDIT_PACKS.ai_15.bonusRequests).toBe(0);
  });

  it('shares the 5 lifetime starter requests and purchased pool across Company Admin and Company Staff (free-first)', async () => {
    const store = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    store.seedWorkspace('ws_alpha', 5, true);

    const summary = await store.getWorkspaceAiSummary('ws_alpha');
    expect(summary.aiFreeStarterGranted).toBe(true);
    expect(summary.aiFreeStarterRemaining).toBe(5);

    // Company Admin consumes 1st starter credit from the shared workspace pool
    const adminRes = await store.reserveCredit({
      reservationId: 'res_admin_1',
      jobId: 'job_admin_1',
      workspaceId: 'ws_alpha',
      uid: 'admin_1',
      role: 'company_admin',
      taskType: 'chat',
    });
    expect(adminRes.bucket).toBe('workspace_starter');
    expect(adminRes.remainingStarterForAdmin).toBe(4);

    // Company Staff also draws from the SAME shared 5 lifetime free requests (never per-user)
    const staffRes = await store.reserveCredit({
      reservationId: 'res_staff_1',
      jobId: 'job_staff_1',
      workspaceId: 'ws_alpha',
      uid: 'staff_1',
      role: 'company_staff',
      taskType: 'chat',
    });
    expect(staffRes.bucket).toBe('workspace_starter');
    expect(staffRes.remainingStarterForAdmin).toBe(3);

    // Exhaust the remaining 3 free requests across admin & staff
    for (let i = 0; i < 3; i += 1) {
      await store.reserveCredit({
        reservationId: `res_exhaust_${i}`,
        jobId: `job_exhaust_${i}`,
        workspaceId: 'ws_alpha',
        uid: i % 2 === 0 ? 'admin_1' : 'staff_1',
        role: i % 2 === 0 ? 'company_admin' : 'company_staff',
        taskType: 'chat',
      });
    }

    // 6th request is rejected with 402 until purchased credits are added
    await expect(
      store.reserveCredit({
        reservationId: 'res_over_limit',
        jobId: 'job_over_limit',
        workspaceId: 'ws_alpha',
        uid: 'staff_1',
        role: 'company_staff',
        taskType: 'chat',
      })
    ).rejects.toMatchObject({ status: 402 });

    // Purchased pack credits go into the shared workspace pool
    await store.grantPurchasedCredits({
      workspaceId: 'ws_alpha',
      targetUid: 'admin_1',
      amount: 100,
      referenceId: 'pay_ws_pack_1',
      type: 'purchase',
      actorUid: 'admin_1',
    });
    const staffPaidRes = await store.reserveCredit({
      reservationId: 'res_staff_paid',
      jobId: 'job_staff_paid',
      workspaceId: 'ws_alpha',
      uid: 'staff_1',
      role: 'company_staff',
      taskType: 'chat',
    });
    expect(staffPaidRes.bucket).toBe('workspace_purchased');
    expect(staffPaidRes.remainingWalletPurchased).toBe(99);
  });

  it('supports idempotent webhook credits into the shared workspace pool and reversal on refund', async () => {
    const store = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    store.seedWorkspace('ws_beta', 5, true);

    const g1 = await store.grantPurchasedCredits({
      workspaceId: 'ws_beta',
      targetUid: 'admin_1',
      amount: 100,
      referenceId: 'wh_evt_1',
      type: 'purchase',
      actorUid: 'admin_1',
    });
    const g2 = await store.grantPurchasedCredits({
      workspaceId: 'ws_beta',
      targetUid: 'admin_1',
      amount: 100,
      referenceId: 'wh_evt_1',
      type: 'purchase',
      actorUid: 'admin_1',
    });
    expect(g1.deduplicated).toBe(false);
    expect(g2.deduplicated).toBe(true);
    const afterGrant = await store.getWorkspaceAiSummary('ws_beta');
    expect(afterGrant.aiPurchasedRemaining).toBe(100);
    expect(afterGrant.aiTotalPurchased).toBe(100);

    // Reverse unused purchased credits atomically on refund (idempotent)
    if (store.reversePurchasedCreditsForRefund) {
      const r1 = await store.reversePurchasedCreditsForRefund({
        workspaceId: 'ws_beta',
        requestedAmount: 100,
        referenceId: 'ref_evt_1',
        reason: 'Refund succeeded',
      });
      const r2 = await store.reversePurchasedCreditsForRefund({
        workspaceId: 'ws_beta',
        requestedAmount: 100,
        referenceId: 'ref_evt_1',
        reason: 'Refund succeeded duplicate',
      });
      expect(r1.deduplicated).toBe(false);
      expect(r2.deduplicated).toBe(true);
      expect((await store.getWorkspaceAiSummary('ws_beta')).aiPurchasedRemaining).toBe(0);
    }
  });

  it('isolates single-flight locks by workspaceId + uid with safe token release', async () => {
    const backend = createTestMemoryLockBackend();
    const mgr = new AiUserLockManager(backend);

    expect(buildAiUserLockKey('ws_1', 'u_1')).toBe('veylo:ai:lock:ws_1:u_1');

    const lockWs1 = await mgr.acquire({ workspaceId: 'ws_1', uid: 'u_1', ttlMs: 5_000 });
    expect(lockWs1.acquired).toBe(true);
    expect(lockWs1.handle).toBeDefined();

    // Same user in SAME workspace blocked
    const conflict = await mgr.acquire({ workspaceId: 'ws_1', uid: 'u_1', ttlMs: 5_000 });
    expect(conflict.acquired).toBe(false);
    expect(conflict.error).toBe('busy');

    // Same user in DIFFERENT workspace allowed concurrently
    const lockWs2 = await mgr.acquire({ workspaceId: 'ws_2', uid: 'u_1', ttlMs: 5_000 });
    expect(lockWs2.acquired).toBe(true);

    // Wrong token cannot release another worker's lock
    const badRelease = await mgr.release({ key: lockWs1.handle!.key, token: 'wrong-token' });
    expect(badRelease).toBe(false);
    expect((await mgr.acquire({ workspaceId: 'ws_1', uid: 'u_1', ttlMs: 5_000 })).acquired).toBe(
      false
    );

    // Matching token releases cleanly
    expect(await mgr.release(lockWs1.handle!)).toBe(true);
    expect((await mgr.acquire({ workspaceId: 'ws_1', uid: 'u_1', ttlMs: 5_000 })).acquired).toBe(
      true
    );
  });
});
