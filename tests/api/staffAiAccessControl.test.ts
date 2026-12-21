import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server';
import { createInMemoryAiCreditStoreForTests } from '../../src/lib/aiCredits';
import type { AiQueueJobData, AiQueueManager } from '../../src/lib/aiQueue';
import type { BillingPersistenceStore, BillingWorkspaceRecord } from '../../src/lib/dodoBilling';
import { EncryptedTtlSpool } from '../../src/lib/encryptedTtlSpool';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';
import { AiUserLockManager, createTestMemoryLockBackend } from '../../src/lib/redisLock';
import { processAiQueueJob } from '../../src/workers/aiWorker';

const CALLERS: Record<string, VerifiedCaller> = {
  'tok-admin': {
    uid: 'admin_uid',
    email: 'admin@acme.test',
    emailVerified: true,
    companyId: 'ws_team',
    role: 'company_admin',
  },
  'tok-staff': {
    uid: 'staff_uid',
    email: 'staff@acme.test',
    emailVerified: true,
    companyId: 'ws_team',
    role: 'company_staff',
  },
};

function createBillingHarness(): BillingPersistenceStore {
  const ws: BillingWorkspaceRecord = {
    id: 'ws_team',
    ownerId: 'admin_uid',
    name: 'Acme AI Team',
    plan: 'team',
    licenseStatus: 'active',
    baseSeats: 5,
    extraSeats: 0,
    licenseExpiresAt: new Date(Date.now() + 60 * 86_400_000),
    activatedAt: new Date(),
    lastPaymentId: 'pay_sub',
    suspended: false,
  };
  return {
    async verifyWorkspaceAdmin() {
      return { workspace: ws };
    },
    async getWorkspaceSeatUsage() {
      return { workspace: ws, activeStaffCount: 1, pendingInvitesCount: 0 };
    },
    async redeemLicenseKey() {
      throw new Error('unused');
    },
    async createStaffInvite() {
      throw new Error('unused');
    },
    async redeemStaffInvite() {
      throw new Error('unused');
    },
    async refundWorkspacePlan() {
      throw new Error('unused');
    },
    async processDodoWebhook() {
      return { duplicate: false, workspaceId: 'ws_team', aiHandled: false };
    },
  };
}

function createHarnessQueue() {
  const jobs: AiQueueJobData[] = [];
  const manager: AiQueueManager = {
    isConfigured: () => true,
    isHealthy: async () => true,
    enqueue: async (data) => {
      jobs.push(data);
      return { jobId: data.jobId };
    },
    cancelIfQueued: async (jobId) => {
      const idx = jobs.findIndex((j) => j.jobId === jobId);
      if (idx >= 0) {
        jobs.splice(idx, 1);
        return 'removed';
      }
      return 'active_or_missing';
    },
    getTelemetry: async () => ({
      configured: true,
      connected: true,
      mode: 'in_memory_fallback',
      tls: false,
      concurrency: 4,
      waiting: jobs.length,
      active: 0,
      delayed: 0,
      failed: 0,
      completed: 0,
    }),
    close: async () => undefined,
  };
  return { manager, jobs };
}

describe('Admin-Controlled Per-Staff AI Access & Removal of Global AI Blocking', () => {
  it('never blocks Company Admin even if legacy workspace aiEnabled was false, and enforces Staff AI access before lock/credit reservation', async () => {
    const aiCreditStore = createInMemoryAiCreditStoreForTests();
    // Seed workspace with legacy aiEnabled = false to verify global toggle no longer blocks Admins
    aiCreditStore.seedWorkspace('ws_team', 5, false, 'admin_uid');

    // Give Staff their own allocated credits so 403 proves MEMBER_AI_DISABLED (not INSUFFICIENT_AI_CREDITS)
    await aiCreditStore.grantPurchasedAiPackWithLineage({
      workspaceId: 'ws_team',
      purchaserUid: 'admin_uid',
      recipientUid: 'staff_uid',
      paymentId: 'pay_staff_lot',
      packId: 'ai_5',
      amountCents: 500,
      requestsGranted: 5,
    });

    const lockBackend = createTestMemoryLockBackend();
    const aiLockManager = new AiUserLockManager(lockBackend);
    const acquireSpy = vi.spyOn(aiLockManager, 'acquire');
    const { manager: aiQueueManager, jobs } = createHarnessQueue();
    const aiSpool = new EncryptedTtlSpool({
      encryptionKeySecret: 'test-staff-ai-spool-secret-32-chars!!',
      persistToDisk: false,
    });

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: false,
      verifyMasterToken: async (tok) => CALLERS[tok] ?? null,
      checkWorkspaceMember: async (_ws, uid) =>
        uid === 'admin_uid' ? 'owner' : uid === 'staff_uid' ? 'active' : 'none',
      billingStore: createBillingHarness(),
      aiCreditStore,
      aiLockManager,
      aiQueueManager,
      encryptedSpool: aiSpool,
    });

    // 1. Company Admin AI status & submission remain active even with legacy aiEnabled=false
    const adminStatus = await request(app)
      .get('/api/ai/status')
      .set('Authorization', 'Bearer tok-admin')
      .set('x-workspace-id', 'ws_team');
    expect(adminStatus.status).toBe(200);
    expect(adminStatus.body.available).toBe(true);
    expect(adminStatus.body.workspaceAiEnabled).toBe(true);

    const adminChat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-admin')
      .set('x-workspace-id', 'ws_team')
      .send({ messages: [{ role: 'user', content: 'Summarize pipeline' }] });
    expect(adminChat.status).toBe(202);
    expect(jobs).toHaveLength(1);
    jobs.length = 0;

    // 2. Staff cannot toggle access & Admin cannot disable Company Admin AI access
    const staffToggleAttempt = await request(app)
      .patch('/api/workspaces/ws_team/ai-wallets/staff_uid/access')
      .set('Authorization', 'Bearer tok-staff')
      .send({ aiAccessEnabled: false });
    expect(staffToggleAttempt.status).toBe(403);

    const adminDisableSelf = await request(app)
      .patch('/api/workspaces/ws_team/ai-wallets/admin_uid/access')
      .set('Authorization', 'Bearer tok-admin')
      .send({ aiAccessEnabled: false });
    expect(adminDisableSelf.status).toBe(400);

    // 3. Company Admin disables Staff AI access cleanly
    const disableRes = await request(app)
      .patch('/api/workspaces/ws_team/ai-wallets/staff_uid/access')
      .set('Authorization', 'Bearer tok-admin')
      .send({ aiAccessEnabled: false });
    expect(disableRes.status).toBe(200);
    expect(disableRes.body.wallet.aiAccessEnabled).toBe(false);

    // Reset spy counter after Admin test request
    acquireSpy.mockClear();

    // 4. Disabled Staff is blocked on ALL AI endpoints BEFORE lock acquisition or credit reservation
    const chatBlocked = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-staff')
      .set('x-workspace-id', 'ws_team')
      .send({ messages: [{ role: 'user', content: 'Hello' }] });
    expect(chatBlocked.status).toBe(403);
    expect(chatBlocked.body.code).toBe('MEMBER_AI_DISABLED');

    const outreachBlocked = await request(app)
      .post('/api/ai/draft-outreach')
      .set('Authorization', 'Bearer tok-staff')
      .set('x-workspace-id', 'ws_team')
      .send({
        channel: 'Email',
        goal: 'Follow up',
        contact: { name: 'Alex', companyName: 'Beta Inc' },
      });
    expect(outreachBlocked.status).toBe(403);
    expect(outreachBlocked.body.code).toBe('MEMBER_AI_DISABLED');

    const extractBlocked = await request(app)
      .post('/api/ai/extract-crm')
      .set('Authorization', 'Bearer tok-staff')
      .set('x-workspace-id', 'ws_team')
      .send({ text: 'Call with Jordan at Acme about $10k deal' });
    expect(extractBlocked.status).toBe(403);
    expect(extractBlocked.body.code).toBe('MEMBER_AI_DISABLED');

    // Lock was NEVER acquired and Staff wallet balance (5 credits) was NEVER touched
    expect(acquireSpy).not.toHaveBeenCalled();
    const staffWalletAfter = await aiCreditStore.getPersonalWallet('staff_uid', 'ws_team');
    expect(staffWalletAfter.purchasedRemaining).toBe(5);

    // 5. Disabled Staff retains AI status read, personal wallet ledger, and non-AI CRM/BYOS access
    const staffStatus = await request(app)
      .get('/api/ai/status')
      .set('Authorization', 'Bearer tok-staff')
      .set('x-workspace-id', 'ws_team');
    expect(staffStatus.status).toBe(200);
    expect(staffStatus.body.available).toBe(false);
    expect(staffStatus.body.memberAiAccessEnabled).toBe(false);
    expect(staffStatus.body.purchasedRemaining).toBe(5);

    const staffLedger = await request(app)
      .get('/api/ai/me/ledger')
      .set('Authorization', 'Bearer tok-staff')
      .set('x-workspace-id', 'ws_team');
    expect(staffLedger.status).toBe(200);

    const staffByosStatus = await request(app)
      .get('/api/byos/ws_team/status')
      .set('Authorization', 'Bearer tok-staff');
    expect(staffByosStatus.status).toBe(200);

    // 6. Re-enable Staff, queue a job, then disable before worker runs -> worker refunds and skips Gemini!
    await request(app)
      .patch('/api/workspaces/ws_team/ai-wallets/staff_uid/access')
      .set('Authorization', 'Bearer tok-admin')
      .send({ aiAccessEnabled: true })
      .expect(200);

    const staffEnqueue = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-staff')
      .set('x-workspace-id', 'ws_team')
      .send({ messages: [{ role: 'user', content: 'Draft quick note' }] });
    expect(staffEnqueue.status).toBe(202);
    expect(jobs).toHaveLength(1);

    const walletReserved = await aiCreditStore.getPersonalWallet('staff_uid', 'ws_team');
    expect(walletReserved.purchasedRemaining).toBe(4);

    // Admin disables Staff mid-flight before worker picks up the job
    await aiCreditStore.setMemberAiAccess('ws_team', 'staff_uid', false, 'admin_uid');

    const executeTaskSpy = vi.fn();
    const workerOut = await processAiQueueJob(jobs[0], 1, 3, {
      creditStore: aiCreditStore,
      spool: aiSpool,
      lockManager: aiLockManager,
      executeTask: executeTaskSpy,
    });
    expect(workerOut.status).toBe('cancelled_member_disabled');
    expect(executeTaskSpy).not.toHaveBeenCalled();

    const walletRefunded = await aiCreditStore.getPersonalWallet('staff_uid', 'ws_team');
    expect(walletRefunded.purchasedRemaining).toBe(5);
  });
});
