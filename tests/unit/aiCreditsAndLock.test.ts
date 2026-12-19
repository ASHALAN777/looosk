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

  it('grants lifetime starter allowance once per workspace exclusively to Company Admin (Staff get 0 free)', async () => {
    const store = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    store.seedWorkspace('ws_alpha', 5, true);

    const summary = await store.getWorkspaceAiSummary('ws_alpha');
    expect(summary.aiFreeStarterGranted).toBe(true);
    expect(summary.aiFreeStarterRemaining).toBe(5);

    // Company Admin consumes starter credit before purchased wallet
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

    // Company Staff receives ZERO free starter credits and is rejected when wallet is empty
    await expect(
      store.reserveCredit({
        reservationId: 'res_staff_1',
        jobId: 'job_staff_1',
        workspaceId: 'ws_alpha',
        uid: 'staff_1',
        role: 'company_staff',
        taskType: 'chat',
      })
    ).rejects.toMatchObject({ status: 402 });

    // Once Admin buys credits specifically for staff_1, staff_1 can reserve from user_wallet
    await store.grantPurchasedCredits({
      workspaceId: 'ws_alpha',
      targetUid: 'staff_1',
      amount: 100,
      referenceId: 'pay_staff_pack_1',
      type: 'purchase',
      actorUid: 'admin_1',
    });
    const staffRes = await store.reserveCredit({
      reservationId: 'res_staff_2',
      jobId: 'job_staff_2',
      workspaceId: 'ws_alpha',
      uid: 'staff_1',
      role: 'company_staff',
      taskType: 'chat',
    });
    expect(staffRes.bucket).toBe('user_wallet');
    expect(staffRes.remainingWalletPurchased).toBe(99);
  });

  it('supports idempotent webhook credits and audited reassignment between wallets', async () => {
    const store = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    store.seedWorkspace('ws_beta', 5, true);

    const g1 = await store.grantPurchasedCredits({
      workspaceId: 'ws_beta',
      targetUid: 'staff_a',
      amount: 100,
      referenceId: 'wh_evt_1',
      type: 'purchase',
      actorUid: 'admin_1',
    });
    const g2 = await store.grantPurchasedCredits({
      workspaceId: 'ws_beta',
      targetUid: 'staff_a',
      amount: 100,
      referenceId: 'wh_evt_1',
      type: 'purchase',
      actorUid: 'admin_1',
    });
    expect(g1.deduplicated).toBe(false);
    expect(g2.deduplicated).toBe(true);
    expect((await store.getMemberWallet('ws_beta', 'staff_a')).purchasedRemaining).toBe(100);

    await store.reassignWalletCredits({
      workspaceId: 'ws_beta',
      sourceUid: 'staff_a',
      recipientUid: 'staff_b',
      amount: 40,
      actorUid: 'admin_1',
      reason: 'Departure reassignment',
    });
    expect((await store.getMemberWallet('ws_beta', 'staff_a')).purchasedRemaining).toBe(60);
    expect((await store.getMemberWallet('ws_beta', 'staff_b')).purchasedRemaining).toBe(40);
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
