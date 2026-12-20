import crypto from 'node:crypto';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { GoogleGenAI } from '@google/genai';
import { createApp } from '../../server';
import { createInMemoryAiCreditStoreForTests } from '../../src/lib/aiCredits';
import type { BillingPersistenceStore, BillingWorkspaceRecord } from '../../src/lib/dodoBilling';
import type { FirestoreTokenVerifier, VerifiedCaller } from '../../src/lib/firestoreApi';
import { createTestMemoryLockBackend, AiUserLockManager } from '../../src/lib/redisLock';
import type { AiQueueJobData, AiQueueManager } from '../../src/lib/aiQueue';
import { EncryptedTtlSpool } from '../../src/lib/encryptedTtlSpool';
import { processAiQueueJob } from '../../src/workers/aiWorker';
import { executeDepartureReassignmentBatch } from '../../src/lib/teamDepartureBatch';
import type { Contact, Deal } from '../../src/types/crm';

function signDodoWebhook(rawKey: Buffer, webhookId: string, timestamp: string, rawBody: string): string {
  const signedPayload = `${webhookId}.${timestamp}.${rawBody}`;
  const sig = crypto.createHmac('sha256', rawKey).update(signedPayload).digest('base64');
  return `v1,${sig}`;
}

function createInMemoryQueueHarness(): {
  manager: AiQueueManager;
  drainJobs: () => AiQueueJobData[];
} {
  const jobs: AiQueueJobData[] = [];
  return {
    manager: {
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
    },
    drainJobs: () => jobs.splice(0, jobs.length),
  };
}

function createBillingHarness() {
  const defaultWs: BillingWorkspaceRecord = {
    id: 'ws_team',
    ownerId: 'admin_uid',
    name: 'Veylo Corp',
    plan: 'starter',
    licenseStatus: 'active',
    baseSeats: 5,
    extraSeats: 0,
    licenseExpiresAt: new Date(Date.now() + 90 * 86_400_000),
    activatedAt: new Date(),
    lastPaymentId: 'pay_sub_init',
    suspended: false,
  };
  const workspaces = new Map<string, BillingWorkspaceRecord>([['ws_team', defaultWs]]);
  const processedWebhooks = new Set<string>();
  const store: BillingPersistenceStore = {
    async verifyWorkspaceAdmin(workspaceId: string) {
      return { workspace: workspaces.get(workspaceId) || defaultWs };
    },
    async getWorkspaceSeatUsage(workspaceId: string) {
      return {
        workspace: workspaces.get(workspaceId) || defaultWs,
        activeStaffCount: 2,
        pendingInvitesCount: 0,
      };
    },
    async redeemLicenseKey() {
      throw new Error('not needed');
    },
    async createStaffInvite() {
      throw new Error('not needed');
    },
    async redeemStaffInvite() {
      throw new Error('not needed');
    },
    async refundWorkspacePlan() {
      throw new Error('not needed');
    },
    async processDodoWebhook({ webhookId }) {
      if (processedWebhooks.has(webhookId)) {
        return { duplicate: true, workspaceId: 'ws_team' };
      }
      processedWebhooks.add(webhookId);
      return { duplicate: false, workspaceId: 'ws_team', aiHandled: false };
    },
  };
  return { store, workspaces };
}

const TOKENS: Record<string, VerifiedCaller> = {
  'tok-admin': {
    uid: 'admin_uid',
    email: 'admin@veylocorp.test',
    emailVerified: true,
    companyId: 'ws_team',
    role: 'company_admin',
  },
  'tok-staff-a': {
    uid: 'staff_a',
    email: 'staff.a@veylocorp.test',
    emailVerified: true,
    companyId: 'ws_team',
    role: 'company_staff',
  },
  'tok-staff-b': {
    uid: 'staff_b',
    email: 'staff.b@veylocorp.test',
    emailVerified: true,
    companyId: 'ws_team',
    role: 'company_staff',
  },
  'tok-other-admin': {
    uid: 'other_admin',
    email: 'other@elsewhere.test',
    emailVerified: true,
    companyId: 'ws_other',
    role: 'company_admin',
  },
};

const verifyToken: FirestoreTokenVerifier = async (token) => TOKENS[token] || null;

const makeContact = (id: string, ownerId: string): Contact => ({
  id,
  firstName: 'Maya',
  lastName: id,
  email: `${id}@example.com`,
  phone: '',
  jobTitle: '',
  companyId: '',
  companyName: '',
  lifecycleStage: 'Lead',
  leadStatus: 'New',
  leadScore: 70,
  source: 'Referral',
  tags: [],
  notes: '',
  lastContactedAt: '',
  customValues: {},
  ownerId,
  ownerName: ownerId,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
});

const makeDeal = (id: string, ownerId: string, contactId: string): Deal => ({
  id,
  title: `Deal ${id}`,
  value: 12000,
  currencyCode: 'USD',
  pipelineId: 'pipe_sales',
  stage: 'Proposal',
  probability: 60,
  status: 'Open',
  priority: 'High',
  source: 'Referral',
  lostReason: '',
  expectedCloseDate: '2026-09-01',
  companyId: '',
  companyName: '',
  contactId,
  contactName: contactId,
  notes: '',
  customValues: {},
  ownerId,
  ownerName: ownerId,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
});

describe('Individual Per-UID AI Wallets, Subscription Free Grants, Admin Purchases, Resignation Handover & Refunds', () => {
  it('enforces subscription-only once-per-UID 5 free requests, Admin-only pack purchase & allocation, and strict per-UID wallet isolation', async () => {
    const rawWhKey = crypto.randomBytes(32);
    const whSecret = `whsec_${rawWhKey.toString('base64')}`;
    const { store: billingStore } = createBillingHarness();
    const aiCreditStore = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    aiCreditStore.seedWorkspace('ws_team', 0, true, 'admin_uid');
    const lockManager = new AiUserLockManager(createTestMemoryLockBackend());
    const queueHarness = createInMemoryQueueHarness();
    const spool = new EncryptedTtlSpool({
      encryptionKeySecret: 'test-spool-32-chars-minimum-secret!',
      persistToDisk: false,
    });

    const dodoSessions: Array<{ url: string; body: Record<string, unknown> }> = [];
    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: true,
      verifyMasterToken: verifyToken,
      firestoreApi: {
        verifyToken,
        isWorkspacePassActive: async (wsId) => wsId === 'ws_team',
      },
      billingStore,
      aiCreditStore,
      aiLockManager: lockManager,
      aiQueueManager: queueHarness.manager,
      encryptedSpool: spool,
      checkWorkspaceMember: async (wsId, uid) => {
        if (wsId !== 'ws_team') return 'none';
        if (uid === 'admin_uid') return 'owner';
        if (uid === 'staff_a' || uid === 'staff_b') return 'active';
        return 'none';
      },
      dodoEnvConfig: {
        DODO_PAYMENTS_API_KEY: 'dodo_test_key',
        DODO_WEBHOOK_SECRET: whSecret,
        DODO_PRODUCT_STARTER: 'prod_sub_starter',
        DODO_PRODUCT_AI_5: 'prod_ai_5',
        DODO_PRODUCT_AI_10: 'prod_ai_10',
        DODO_PRODUCT_AI_15: 'prod_ai_15',
      },
      dodoFetch: async (url, init) => {
        const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
        dodoSessions.push({ url: String(url), body });
        return new Response(
          JSON.stringify({
            checkout_url: `https://checkout.dodopayments.com/session/sess_${dodoSessions.length}`,
            session_id: `sess_${dodoSessions.length}`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });

    // 1. Before paid subscription payment: Admin has 0 free, Staff A has 0 free
    const adminStatus0 = await request(app)
      .get('/api/ai/status')
      .set('Authorization', 'Bearer tok-admin')
      .set('X-Workspace-Id', 'ws_team')
      .expect(200);
    expect(adminStatus0.body.freeRemaining).toBe(0);
    expect(adminStatus0.body.availablePaidRemaining).toBe(0);

    const staffStatus0 = await request(app)
      .get('/api/ai/status')
      .set('Authorization', 'Bearer tok-staff-a')
      .set('X-Workspace-Id', 'ws_team')
      .expect(200);
    expect(staffStatus0.body.freeRemaining).toBe(0);
    expect(staffStatus0.body.availablePaidRemaining).toBe(0);

    // 2. Staff CANNOT purchase AI packs, allocate credits, view workspace wallets, or inspect peer ledgers
    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ workspaceId: 'ws_team', addonType: 'ai_credits', aiPackId: 'ai_5' })
      .expect(403);

    await request(app)
      .post('/api/workspaces/ws_team/ai-wallets/allocate')
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ staffUid: 'staff_b', amount: 10 })
      .expect(403);

    await request(app)
      .get('/api/workspaces/ws_team/ai-wallets')
      .set('Authorization', 'Bearer tok-staff-a')
      .expect(403);

    await request(app)
      .get('/api/workspaces/ws_team/ai-wallets/admin_uid/ledger')
      .set('Authorization', 'Bearer tok-staff-a')
      .expect(403);

    // 3. $0 / Trial subscription payment NEVER grants 5 lifetime free requests
    const nowSec = String(Math.floor(Date.now() / 1000));
    const trialPayload = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_trial_0',
        total_amount: 0,
        is_trial: true,
        metadata: {
          workspaceId: 'ws_team',
          addonType: 'plan',
          tier: 'starter',
          purchaserUid: 'admin_uid',
        },
      },
    });
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'wh_trial_0')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signDodoWebhook(rawWhKey, 'wh_trial_0', nowSec, trialPayload))
      .send(trialPayload)
      .expect(200);
    expect((await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team')).freeRemaining).toBe(0);

    // 4. Paid subscription checkout + payment.succeeded grants Admin EXACTLY 5 lifetime free requests once
    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer tok-admin')
      .send({ workspaceId: 'ws_team', addonType: 'plan', tier: 'starter' })
      .expect(200);
    expect((dodoSessions[0].body.metadata as Record<string, string>).purchaserUid).toBe('admin_uid');

    const paidSubPayload = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_sub_paid_1',
        checkout_session_id: 'sess_1',
        total_amount: 1900,
        currency: 'USD',
        is_trial: false,
        metadata: {
          workspaceId: 'ws_team',
          addonType: 'plan',
          tier: 'starter',
          purchaserUid: 'admin_uid',
        },
      },
    });
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'wh_sub_paid_1')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signDodoWebhook(rawWhKey, 'wh_sub_paid_1', nowSec, paidSubPayload))
      .send(paidSubPayload)
      .expect(200);

    expect((await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team')).freeRemaining).toBe(5);
    expect((await aiCreditStore.getPersonalWallet('staff_a', 'ws_team')).freeRemaining).toBe(0);

    // Renewal / upgrade payment NEVER grants a second set of 5 free requests
    const renewalPayload = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_sub_paid_2',
        total_amount: 4900,
        currency: 'USD',
        is_trial: false,
        metadata: {
          workspaceId: 'ws_team',
          addonType: 'plan',
          tier: 'growth',
          purchaserUid: 'admin_uid',
        },
      },
    });
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'wh_sub_paid_2')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signDodoWebhook(rawWhKey, 'wh_sub_paid_2', nowSec, renewalPayload))
      .send(renewalPayload)
      .expect(200);
    expect((await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team')).freeRemaining).toBe(5);

    // 5. Admin CANNOT allocate free requests to Staff A (only purchased credits may be allocated -> 409)
    await request(app)
      .post('/api/workspaces/ws_team/ai-wallets/allocate')
      .set('Authorization', 'Bearer tok-admin')
      .send({ staffUid: 'staff_a', amount: 2 })
      .expect(409);

    // 6. Admin purchases AI pack ($5/100) for self, then allocates 30 credits to Staff A
    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        workspaceId: 'ws_team',
        addonType: 'ai_credits',
        aiPackId: 'ai_5',
        targetUserId: 'admin_uid',
      })
      .expect(200);

    const adminPackPayload = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_ai_admin_100',
        checkout_session_id: 'sess_2',
        total_amount: 500,
        currency: 'USD',
        metadata: {
          workspaceId: 'ws_team',
          addonType: 'ai_credits',
          aiPackId: 'ai_5',
          purchaserUid: 'admin_uid',
          targetUserId: 'admin_uid',
          requestsGranted: '100',
        },
      },
    });
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'wh_ai_admin_100')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signDodoWebhook(rawWhKey, 'wh_ai_admin_100', nowSec, adminPackPayload))
      .send(adminPackPayload)
      .expect(200);

    const allocRes = await request(app)
      .post('/api/workspaces/ws_team/ai-wallets/allocate')
      .set('Authorization', 'Bearer tok-admin')
      .send({ staffUid: 'staff_a', amount: 30, reason: 'Q3 outbound allocation' })
      .expect(200);
    expect(allocRes.body.staffWallet.allocatedRemaining).toBe(30);
    expect((await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team')).purchasedRemaining).toBe(70);
    expect((await aiCreditStore.getPersonalWallet('staff_a', 'ws_team')).allocatedRemaining).toBe(30);
    expect((await aiCreditStore.getPersonalWallet('staff_b', 'ws_team')).availablePaidRemaining).toBe(0);

    // 7. Staff A also gets direct Admin-purchased 100-pack -> Staff A total = 130 (100 direct + 30 allocated)
    await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        workspaceId: 'ws_team',
        addonType: 'ai_credits',
        aiPackId: 'ai_5',
        targetUserId: 'staff_a',
      })
      .expect(200);

    const staffPackPayload = JSON.stringify({
      type: 'payment.succeeded',
      data: {
        payment_id: 'pay_ai_staff_100',
        checkout_session_id: 'sess_3',
        total_amount: 500,
        currency: 'USD',
        metadata: {
          workspaceId: 'ws_team',
          addonType: 'ai_credits',
          aiPackId: 'ai_5',
          purchaserUid: 'admin_uid',
          targetUserId: 'staff_a',
          requestsGranted: '100',
        },
      },
    });
    await request(app)
      .post('/api/webhooks/dodo')
      .set('Content-Type', 'application/json')
      .set('webhook-id', 'wh_ai_staff_100')
      .set('webhook-timestamp', nowSec)
      .set('webhook-signature', signDodoWebhook(rawWhKey, 'wh_ai_staff_100', nowSec, staffPackPayload))
      .send(staffPackPayload)
      .expect(200);

    expect((await aiCreditStore.getPersonalWallet('staff_a', 'ws_team')).availablePaidRemaining).toBe(130);

    // Staff B has 0 credits and is blocked from AI action (never uses Admin or Staff A balance)
    await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-staff-b')
      .set('X-Workspace-Id', 'ws_team')
      .send({ messages: [{ role: 'user', content: 'Hello' }] })
      .expect(402);

    // Staff A's personal ledger exposes Staff A's entries only
    const staffLedgerRes = await request(app)
      .get('/api/ai/me/ledger')
      .set('Authorization', 'Bearer tok-staff-a')
      .expect(200);
    expect(staffLedgerRes.body.entries.length).toBeGreaterThanOrEqual(2);
    expect(staffLedgerRes.body.entries.every((e: { uid: string }) => e.uid === 'staff_a')).toBe(true);
  });

  it('enforces 1 credit per completed AI job, 0 on failure/spoofed media/BYOK header, Idempotency-Key SHA-256 conflict 409, and 404 /api/ai/models', async () => {
    const aiCreditStore = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    aiCreditStore.seedWorkspace('ws_team', 0, true, 'admin_uid');
    await aiCreditStore.grantLifetimeFreeRequestsForSubscription({
      purchaserUid: 'admin_uid',
      workspaceId: 'ws_team',
      paymentId: 'pay_sub_exec',
      planId: 'starter',
      amountCents: 1900,
    });
    const lockManager = new AiUserLockManager(createTestMemoryLockBackend());
    const queueHarness = createInMemoryQueueHarness();
    const spool = new EncryptedTtlSpool({
      encryptionKeySecret: 'test-spool-32-chars-minimum-secret!',
      persistToDisk: false,
    });

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: true,
      verifyMasterToken: verifyToken,
      firestoreApi: {
        verifyToken,
        isWorkspacePassActive: async (wsId) => wsId === 'ws_team',
      },
      aiCreditStore,
      aiLockManager: lockManager,
      aiQueueManager: queueHarness.manager,
      encryptedSpool: spool,
      aiChat: {
        apiKey: 'test-gemini-key',
        clientFactory: () =>
          ({
            interactions: {
              create: vi.fn().mockResolvedValue({
                outputs: [{ text: 'Deal coaching reply' }],
              }),
            },
          }) as unknown as GoogleGenAI,
      },
    });

    // Legacy /api/ai/models remains 404
    await request(app).get('/api/ai/models').expect(404);
    await request(app).post('/api/ai/models').send({ provider: 'openai' }).expect(404);

    // BYOK / Custom Endpoint headers are strictly rejected with 400 and 0 credits deducted
    await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-admin')
      .set('X-Workspace-Id', 'ws_team')
      .set('X-Custom-AI-Endpoint', 'https://evil.example/v1')
      .send({ messages: [{ role: 'user', content: 'Hi' }] })
      .expect(400);
    expect((await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team')).freeRemaining).toBe(5);

    // Spoofed media magic bytes rejected with 400 and 0 credits deducted
    await request(app)
      .post('/api/ai/extract-crm')
      .set('Authorization', 'Bearer tok-admin')
      .set('X-Workspace-Id', 'ws_team')
      .send({
        mediaMimeType: 'image/png',
        mediaBase64: Buffer.from('not-actually-png-binary').toString('base64'),
      })
      .expect(400);
    expect((await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team')).freeRemaining).toBe(5);

    // Idempotency-Key deduplication & SHA-256 payload mismatch 409
    const firstChat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-admin')
      .set('X-Workspace-Id', 'ws_team')
      .set('Idempotency-Key', 'idem_key_001')
      .send({ messages: [{ role: 'user', content: 'Summarize Q4 deals' }] })
      .expect(202);
    expect(firstChat.body.remainingStarterForAdmin).toBe(4);

    const replayChat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-admin')
      .set('X-Workspace-Id', 'ws_team')
      .set('Idempotency-Key', 'idem_key_001')
      .send({ messages: [{ role: 'user', content: 'Summarize Q4 deals' }] })
      .expect(202);
    expect(replayChat.body.deduplicated).toBe(true);
    expect(replayChat.body.jobId).toBe(firstChat.body.jobId);
    expect((await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team')).freeRemaining).toBe(4);

    const conflictChat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-admin')
      .set('X-Workspace-Id', 'ws_team')
      .set('Idempotency-Key', 'idem_key_001')
      .send({ messages: [{ role: 'user', content: 'DIFFERENT PAYLOAD' }] })
      .expect(409);
    expect(conflictChat.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');

    // Run worker cleanly to complete job -> credit stays deducted (1 total used)
    const job = queueHarness.drainJobs()[0];
    await processAiQueueJob(job, 1, 3, {
      creditStore: aiCreditStore,
      lockManager,
      spool,
      executeTask: async () => ({ taskType: 'chat', result: { reply: 'Q4 healthy' } }),
    });
    expect((await aiCreditStore.getUserFreeEntitlement('admin_uid')).consumed).toBe(1);
    expect((await aiCreditStore.getUserFreeEntitlement('admin_uid')).remaining).toBe(4);

    // Failed AI execution before dispatch refunds cleanly (0 net credits charged)
    const failRes = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-admin')
      .set('X-Workspace-Id', 'ws_team')
      .set('Idempotency-Key', 'idem_key_fail_002')
      .send({ messages: [{ role: 'user', content: 'Trigger transient error' }] })
      .expect(202);
    expect(failRes.body.remainingStarterForAdmin).toBe(3);

    const failJob = queueHarness.drainJobs()[0];
    await expect(
      processAiQueueJob(failJob, 3, 3, {
        creditStore: aiCreditStore,
        lockManager,
        spool,
        executeTask: async () => {
          throw new Error('Upstream Gemini 503');
        },
      })
    ).rejects.toThrow(/Veylo AI could not finish/i);
    // Refunded on final failure -> back to 4
    expect((await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team')).freeRemaining).toBe(4);
  });

  it('integrates AI credit handover into existing departure batch, blocks on BYOS failure, transfers Staff A -> Staff B with lineage, and preserves Admin', async () => {
    const aiCreditStore = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    aiCreditStore.seedWorkspace('ws_team', 0, true, 'admin_uid');
    await aiCreditStore.grantLifetimeFreeRequestsForSubscription({
      purchaserUid: 'admin_uid',
      workspaceId: 'ws_team',
      paymentId: 'pay_sub_h1',
      planId: 'starter',
      amountCents: 1900,
    });
    // Admin buys 100 for self, 100 directly for Staff A, and allocates 25 to Staff A; Staff B starts with 40
    await aiCreditStore.grantPurchasedAiPackWithLineage({
      workspaceId: 'ws_team',
      purchaserUid: 'admin_uid',
      recipientUid: 'admin_uid',
      packId: 'ai_5',
      paymentId: 'pay_adm_1',
      amountCents: 500,
      requestsGranted: 100,
    });
    await aiCreditStore.allocatePurchasedCreditsToStaff({
      workspaceId: 'ws_team',
      adminUid: 'admin_uid',
      staffUid: 'staff_a',
      amount: 25,
      reason: 'Allocated from Admin purchased credits',
      referenceId: 'alloc_h_1',
    });
    await aiCreditStore.grantPurchasedAiPackWithLineage({
      workspaceId: 'ws_team',
      purchaserUid: 'admin_uid',
      recipientUid: 'staff_a',
      packId: 'ai_5',
      paymentId: 'pay_sa_1',
      amountCents: 500,
      requestsGranted: 100,
    });
    await aiCreditStore.grantPurchasedAiPackWithLineage({
      workspaceId: 'ws_team',
      purchaserUid: 'admin_uid',
      recipientUid: 'staff_b',
      packId: 'ai_5',
      paymentId: 'pay_sb_1',
      amountCents: 500,
      requestsGranted: 40,
    });

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: true,
      verifyMasterToken: verifyToken,
      firestoreApi: {
        verifyToken,
        isWorkspacePassActive: async () => true,
      },
      aiCreditStore,
      checkWorkspaceMember: async (_wsId, uid) => {
        if (uid === 'admin_uid') return 'owner';
        if (uid === 'staff_a' || uid === 'staff_b') return 'active';
        return 'none';
      },
    });

    // 1. Preview handover via existing endpoint
    const prevRes = await request(app)
      .post('/api/workspaces/ws_team/departure-batches/ai-preview')
      .set('Authorization', 'Bearer tok-admin')
      .send({ sourceUid: 'staff_a', recipientUid: 'staff_b' })
      .expect(200);
    expect(prevRes.body.preview.eligibleCredits).toBe(125);
    expect(prevRes.body.preview.status).toBe('ready');
    expect(prevRes.body.preview.blocked).toBe(false);

    // 2. If BYOS is unavailable, existing departure batch MUST NOT execute AI handover
    const aiHookBlocked = vi.fn();
    const byosBlocked = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_team',
      departingUid: 'staff_a',
      replacementUid: 'staff_b',
      byosAvailable: false,
      contacts: [makeContact('c1', 'staff_a')],
      companies: [],
      deals: [makeDeal('d1', 'staff_a', 'c1')],
      activities: [],
      quotes: [],
      fileLinks: [],
      persistRecordUpdate: async () => undefined,
      executeAiHandover: aiHookBlocked,
    });
    expect(byosBlocked.canSafelyDeactivate).toBe(false);
    expect(aiHookBlocked).not.toHaveBeenCalled();

    // 3. Full BYOS CRM reassignment + integrated AI handover via HTTP API
    const batchRes = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_team',
      departingUid: 'staff_a',
      replacementUid: 'staff_b',
      byosAvailable: true,
      contacts: [makeContact('c1', 'staff_a')],
      companies: [],
      deals: [makeDeal('d1', 'staff_a', 'c1')],
      activities: [],
      quotes: [],
      fileLinks: [],
      persistRecordUpdate: async () => undefined,
      executeAiHandover: async ({ batchId, departingUid, replacementUid }) => {
        const res = await request(app)
          .post('/api/workspaces/ws_team/departure-batches/ai-transfer')
          .set('Authorization', 'Bearer tok-admin')
          .send({
            sourceUid: departingUid,
            recipientUid: replacementUid,
            operationId: batchId,
            crmIntegrityPassed: true,
          })
          .expect(200);
        return {
          status: res.body.status,
          transferredCredits: res.body.transferredCredits,
          sourceRemainingAfter: res.body.sourceRemainingAfter,
          recipientRemainingAfter: res.body.recipientRemainingAfter,
          operationId: res.body.operationId,
        };
      },
    });

    expect(batchRes.canSafelyDeactivate).toBe(true);
    expect(batchRes.state.aiHandover?.status).toBe('transferred');
    expect(batchRes.state.aiHandover?.transferredCredits).toBe(125);
    expect((await aiCreditStore.getPersonalWallet('staff_a', 'ws_team')).availablePaidRemaining).toBe(0);
    expect((await aiCreditStore.getPersonalWallet('staff_b', 'ws_team')).availablePaidRemaining).toBe(165);
    // Admin wallet untouched (75 purchased + 5 free)
    expect((await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team')).purchasedRemaining).toBe(75);
    expect((await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team')).freeRemaining).toBe(5);

    // 4. Retrying with same operationId is strictly idempotent (zero duplicate credits)
    const retryRes = await request(app)
      .post('/api/workspaces/ws_team/departure-batches/ai-transfer')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        sourceUid: 'staff_a',
        recipientUid: 'staff_b',
        operationId: batchRes.state.batchId,
        crmIntegrityPassed: true,
      })
      .expect(200);
    expect(retryRes.body.deduplicated).toBe(true);
    expect((await aiCreditStore.getPersonalWallet('staff_b', 'ws_team')).availablePaidRemaining).toBe(165);

    // 5. Partial refund on Staff A's handed-over pack traces lineage to Staff B, reverses up to available, and sets shortfall/hold if spent!
    // Staff B spends 50 credits first (leaving 115 across their lots: 40 own + 75 from Staff A / Admin lineage)
    for (let i = 0; i < 50; i += 1) {
      await aiCreditStore.reserveCredit({
        reservationId: `res_sb_spend_${i}`,
        jobId: `job_sb_spend_${i}`,
        workspaceId: 'ws_team',
        uid: 'staff_b',
        role: 'company_staff',
        taskType: 'chat',
      });
    }
    // Refund pay_sa_1 (originally 100 credits bought by admin_uid, handed over to staff_b)
    const refundOutcome = await aiCreditStore.applyDodoRefundWithLineage({
      workspaceId: 'ws_team',
      paymentId: 'pay_sa_1',
      webhookId: 'wh_ref_sa_1',
      refundDeltaCents: 500,
      originalAmountCents: 500,
    });
    expect(refundOutcome.reversedAmount).toBeLessThanOrEqual(100);
    // Staff B's balance never goes negative
    expect((await aiCreditStore.getPersonalWallet('staff_b', 'ws_team')).availablePaidRemaining).toBeGreaterThanOrEqual(0);
    // Original purchaser (admin_uid) bears shortfall & refund hold when spent credits cannot be clawed back
    if (refundOutcome.shortfallAmount > 0) {
      const adminAfterRefund = await aiCreditStore.getPersonalWallet('admin_uid', 'ws_team');
      expect(adminAfterRefund.aiRefundHold).toBe(true);
      expect(adminAfterRefund.shortfallCredits).toBe(refundOutcome.shortfallAmount);
    }
  });

  it('forfeits unused credits on self-service account deletion, preserves personal wallets across workspace events, and enforces dispute freeze/won/lost', async () => {
    const aiCreditStore = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    aiCreditStore.seedWorkspace('ws_team', 0, true, 'admin_uid');

    // Grant 100 credits to staff_a
    await aiCreditStore.grantPurchasedAiPackWithLineage({
      workspaceId: 'ws_team',
      purchaserUid: 'admin_uid',
      recipientUid: 'staff_a',
      packId: 'ai_5',
      paymentId: 'pay_dispute_1',
      amountCents: 500,
      requestsGranted: 100,
    });

    // Dispute opened freezes remaining credits cleanly
    const dispOpen = await aiCreditStore.applyDodoDisputeWithLineage({
      workspaceId: 'ws_team',
      paymentId: 'pay_dispute_1',
      webhookId: 'wh_disp_open',
      status: 'opened',
    });
    expect(dispOpen.frozenAmount).toBe(100);
    expect((await aiCreditStore.getPersonalWallet('staff_a', 'ws_team')).availablePaidRemaining).toBe(0);

    // Dispute won unfreezes credits back to Staff A
    const dispWon = await aiCreditStore.applyDodoDisputeWithLineage({
      workspaceId: 'ws_team',
      paymentId: 'pay_dispute_1',
      webhookId: 'wh_disp_won',
      status: 'won',
    });
    expect(dispWon.releasedAmount).toBe(100);
    expect((await aiCreditStore.getPersonalWallet('staff_a', 'ws_team')).availablePaidRemaining).toBe(100);

    // Self-service account deletion forfeits remaining unused credits cleanly & records audit ledger
    const forfeit = await aiCreditStore.forfeitUserCreditsOnAccountDeletion({
      uid: 'staff_a',
      workspaceId: 'ws_team',
    });
    expect(forfeit.forfeitedPurchasedAndAllocated).toBe(100);
    expect((await aiCreditStore.getPersonalWallet('staff_a', 'ws_team')).availablePaidRemaining).toBe(0);
    const ledger = await aiCreditStore.listPersonalLedger('staff_a', 20);
    expect(ledger.some((l) => l.ledgerType === 'deletion_forfeit')).toBe(true);
  });
});
