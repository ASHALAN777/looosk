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
  it('enforces max 5 lifetime free requests in parseStarterCredits', () => {
    expect(parseStarterCredits({})).toBe(5);
    expect(parseStarterCredits({ AI_STARTER_CREDITS: '10' })).toBe(5);
    expect(parseStarterCredits({ AI_STARTER_CREDITS: '3' })).toBe(3);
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

  it('isolates per-UID wallets: Admin receives 5 lifetime free via paid subscription, Staff receives 0 free and cannot spend Admin credits', async () => {
    const store = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    store.seedWorkspace('ws_alpha', 0, true, 'admin_1');

    // Grant 5 lifetime free requests only upon verified eligible paid subscription
    const grantRes = await store.grantLifetimeFreeRequestsForSubscription({
      purchaserUid: 'admin_1',
      workspaceId: 'ws_alpha',
      paymentId: 'pay_sub_1',
      planId: 'starter',
      amountCents: 1900,
    });
    expect(grantRes.granted).toBe(true);
    expect(grantRes.remaining).toBe(5);

    // Renewals / repeat subscriptions NEVER grant another 5 free requests
    const repeatRes = await store.grantLifetimeFreeRequestsForSubscription({
      purchaserUid: 'admin_1',
      workspaceId: 'ws_alpha',
      paymentId: 'pay_sub_renewal',
      planId: 'growth',
      amountCents: 4900,
    });
    expect(repeatRes.granted).toBe(false);
    expect(repeatRes.remaining).toBe(5);

    // Staff has 0 free requests and cannot spend Admin's free or purchased credits
    const staffWallet = await store.getPersonalWallet('staff_1', 'ws_alpha');
    expect(staffWallet.freeRemaining ?? 0).toBe(0);
    expect(staffWallet.availablePaidRemaining).toBe(0);
    await expect(
      store.reserveCredit({
        reservationId: 'res_staff_0',
        jobId: 'job_staff_0',
        workspaceId: 'ws_alpha',
        uid: 'staff_1',
        role: 'company_staff',
        taskType: 'chat',
      })
    ).rejects.toMatchObject({ status: 402 });

    // Admin consumes 1st lifetime free credit (free_lifetime first)
    const adminRes = await store.reserveCredit({
      reservationId: 'res_admin_1',
      jobId: 'job_admin_1',
      workspaceId: 'ws_alpha',
      uid: 'admin_1',
      role: 'company_admin',
      taskType: 'chat',
    });
    expect(adminRes.bucket).toBe('free_lifetime');
    expect(adminRes.remainingStarterForAdmin).toBe(4);

    // Admin purchases a 100-credit pack for Admin, then allocates 25 to staff_1
    await store.grantPurchasedAiPackWithLineage({
      workspaceId: 'ws_alpha',
      purchaserUid: 'admin_1',
      recipientUid: 'admin_1',
      packId: 'ai_5',
      paymentId: 'pay_ws_pack_1',
      amountCents: 500,
      requestsGranted: 100,
    });

    const alloc = await store.allocatePurchasedCreditsToStaff({
      workspaceId: 'ws_alpha',
      adminUid: 'admin_1',
      staffUid: 'staff_1',
      amount: 25,
      reason: 'Team outreach allocation',
      referenceId: 'alloc_1',
    });
    expect(alloc.adminWallet.purchasedRemaining).toBe(75);
    expect(alloc.staffWallet.allocatedRemaining).toBe(25);

    const staffPaidRes = await store.reserveCredit({
      reservationId: 'res_staff_paid',
      jobId: 'job_staff_paid',
      workspaceId: 'ws_alpha',
      uid: 'staff_1',
      role: 'company_staff',
      taskType: 'chat',
    });
    expect(staffPaidRes.bucket).toBe('allocated_wallet');
    expect(staffPaidRes.remainingWalletPurchased).toBe(24);
    expect((await store.getPersonalWallet('admin_1', 'ws_alpha')).purchasedRemaining).toBe(75);
  });

  it('supports idempotent webhook pack credits into individual wallets and lineage reversal on refund', async () => {
    const store = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    store.seedWorkspace('ws_beta', 0, true, 'admin_1');

    const g1 = await store.grantPurchasedAiPackWithLineage({
      workspaceId: 'ws_beta',
      purchaserUid: 'admin_1',
      recipientUid: 'staff_1',
      packId: 'ai_5',
      paymentId: 'wh_evt_1',
      amountCents: 500,
      requestsGranted: 100,
    });
    const g2 = await store.grantPurchasedAiPackWithLineage({
      workspaceId: 'ws_beta',
      purchaserUid: 'admin_1',
      recipientUid: 'staff_1',
      packId: 'ai_5',
      paymentId: 'wh_evt_1',
      amountCents: 500,
      requestsGranted: 100,
    });
    expect(g1.status).toBe('granted');
    expect(g2.status).toBe('duplicate');
    const staffSnap = await store.getPersonalWallet('staff_1', 'ws_beta');
    expect(staffSnap.purchasedRemaining).toBe(100);
    expect(staffSnap.totalPurchased).toBe(100);
    expect((await store.getPersonalWallet('admin_1', 'ws_beta')).purchasedRemaining).toBe(0);

    // Reverse unused purchased credits atomically on refund (idempotent)
    const r1 = await store.applyDodoRefundWithLineage({
      paymentId: 'wh_evt_1',
      webhookId: 'ref_evt_1',
      refundDeltaCents: 500,
      originalAmountCents: 500,
      workspaceId: 'ws_beta',
      reason: 'Refund succeeded',
    });
    const r2 = await store.applyDodoRefundWithLineage({
      paymentId: 'wh_evt_1',
      webhookId: 'ref_evt_1',
      refundDeltaCents: 500,
      originalAmountCents: 500,
      workspaceId: 'ws_beta',
      reason: 'Refund succeeded duplicate',
    });
    expect(r1.deduplicated).toBe(false);
    expect(r1.reversedAmount).toBe(100);
    expect(r2.deduplicated).toBe(true);
    expect((await store.getPersonalWallet('staff_1', 'ws_beta')).purchasedRemaining).toBe(0);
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
