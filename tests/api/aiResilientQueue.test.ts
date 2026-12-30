import type { Express } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { GoogleGenAI } from '@google/genai';
import { createApp } from '../../server';
import { createInMemoryAiCreditStoreForTests } from '../../src/lib/aiCredits';
import {
  AI_STALE_RESERVATION_MS,
  AI_WORKER_DRAIN_DELAY_SEC,
  AI_WORKER_STALLED_INTERVAL_MS,
  DEFAULT_AI_JOB_OPTIONS,
  parseAiQueueConcurrency,
} from '../../src/lib/aiQueue';
import { EncryptedTtlSpool } from '../../src/lib/encryptedTtlSpool';
import type { FirestoreTokenVerifier, VerifiedCaller } from '../../src/lib/firestoreApi';
import {
  AiUserLockManager,
  buildUpstashRedisOptions,
  createInMemoryLockBackend,
  type RedisLockBackend,
} from '../../src/lib/redisLock';

const TEST_TOKENS: Record<string, VerifiedCaller> = {
  'tok-paid-admin': {
    uid: 'admin_resilient',
    email: 'admin@resilient.test',
    emailVerified: true,
    companyId: 'ws_resilient',
    role: 'company_admin',
  },
  'tok-other-ws': {
    uid: 'admin_resilient',
    email: 'admin@resilient.test',
    emailVerified: true,
    companyId: 'ws_other',
    role: 'company_admin',
  },
};

const verifyToken: FirestoreTokenVerifier = async (token) => {
  const caller = TEST_TOKENS[token];
  if (!caller) throw new Error('Invalid token');
  return caller;
};

async function waitForJobStatus(
  app: Express,
  token: string,
  jobId: string,
  expected: string[],
  timeoutMs = 3_000
): Promise<{ status: string; lastError?: string | null }> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const res = await request(app)
      .get(`/api/ai/jobs/${jobId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', 'ws_resilient');
    if (res.status === 200 && expected.includes(res.body.status)) {
      return res.body;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for job ${jobId} to reach ${expected.join('/')}`);
}

describe('Upstash Redis TLS, Low-Command BullMQ Settings & Resilient In-Memory Fallback', () => {
  it('configures automatic TLS, enableReadyCheck: false, maxRetriesPerRequest: null for rediss://', () => {
    const upstash = buildUpstashRedisOptions('rediss://default:secret@example.upstash.io:6379');
    expect(upstash.maxRetriesPerRequest).toBeNull();
    expect(upstash.enableReadyCheck).toBe(false);
    expect(upstash.tls).toEqual({ rejectUnauthorized: true });

    const plain = buildUpstashRedisOptions('redis://localhost:6379');
    expect(plain.maxRetriesPerRequest).toBeNull();
    expect(plain.enableReadyCheck).toBe(false);
    expect(plain.tls).toBeUndefined();
  });

  it('bounds AI_QUEUE_CONCURRENCY to 30..50 (default 40) and uses low-command BullMQ retention', () => {
    expect(parseAiQueueConcurrency({})).toBe(40);
    expect(parseAiQueueConcurrency({ AI_QUEUE_CONCURRENCY: '12' })).toBe(30);
    expect(parseAiQueueConcurrency({ AI_QUEUE_CONCURRENCY: '42' })).toBe(42);
    expect(parseAiQueueConcurrency({ AI_QUEUE_CONCURRENCY: '99' })).toBe(50);
    expect(parseAiQueueConcurrency({ AI_QUEUE_CONCURRENCY: 'invalid' })).toBe(40);

    expect(DEFAULT_AI_JOB_OPTIONS.removeOnComplete).toEqual({ count: 100 });
    expect(DEFAULT_AI_JOB_OPTIONS.removeOnFail).toEqual({ count: 200 });
    expect(AI_WORKER_STALLED_INTERVAL_MS).toBe(300_000);
    expect(AI_WORKER_DRAIN_DELAY_SEC).toBe(300);
    expect(AI_STALE_RESERVATION_MS).toBe(3 * 60_000);
  });

  it('falls back to in-memory lock backend seamlessly when Redis throws at runtime', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const brokenRedis: RedisLockBackend = {
        setNxPx: async () => {
          throw new Error('ECONNRESET');
        },
        compareAndDelete: async () => {
          throw new Error('ECONNRESET');
        },
        compareAndExtend: async () => {
          throw new Error('ECONNRESET');
        },
        ping: async () => false,
        close: async () => undefined,
      };
      const mgr = new AiUserLockManager(brokenRedis, createInMemoryLockBackend());
      const first = await mgr.acquire({ workspaceId: 'ws_1', uid: 'u_1' });
      expect(first.acquired).toBe(true);
      expect(first.handle?.backendMode).toBe('in_memory');

      const dup = await mgr.acquire({ workspaceId: 'ws_1', uid: 'u_1' });
      expect(dup.acquired).toBe(false);
      expect(dup.error).toBe('busy');

      const otherWs = await mgr.acquire({ workspaceId: 'ws_2', uid: 'u_1' });
      expect(otherWs.acquired).toBe(true);

      expect(await mgr.renew(first.handle!)).toBe(true);
      expect(await mgr.release(first.handle!)).toBe(true);
      expect(await mgr.release(otherWs.handle!)).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('processes POST /api/ai/chat end-to-end (202 -> poll -> 200) when REDIS_URL is unset and refunds on failure', async () => {
    const prevRedisUrl = process.env.REDIS_URL;
    const prevGeminiKey = process.env.GEMINI_API_KEY;
    delete process.env.REDIS_URL;
    process.env.GEMINI_API_KEY = 'test-server-key';

    const spool = new EncryptedTtlSpool({
      encryptionKeySecret: 'test-spool-32-chars-minimum-secret!',
      persistToDisk: false,
    });
    const creditStore = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    creditStore.seedWorkspace('ws_resilient', 0, true, 'admin_resilient');
    creditStore.seedUserFreeGrant('admin_resilient', 5, 'ws_resilient');

    const createMock = vi.fn().mockResolvedValue({
      output_text: 'Top priority: close Harbor Roasters this week.',
      outputs: [{ type: 'text', text: 'Top priority: close Harbor Roasters this week.' }],
    });

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: true,
      firestoreApi: {
        verifyToken,
        isWorkspacePassActive: async (wsId) => wsId === 'ws_resilient' || wsId === 'ws_other',
      },
      aiCreditStore: creditStore,
      encryptedSpool: spool,
      checkWorkspaceMember: async (wsId) =>
        wsId === 'ws_resilient' || wsId === 'ws_other' ? 'owner' : 'none',
      aiChatOptions: {
        apiKey: 'test-server-key',
        clientFactory: () => ({ interactions: { create: createMock } }) as unknown as GoogleGenAI,
      },
    });

    try {
      const submit = await request(app)
        .post('/api/ai/chat')
        .set('Authorization', 'Bearer tok-paid-admin')
        .set('X-Workspace-Id', 'ws_resilient')
        .send({ messages: [{ role: 'user', content: 'What should I close next?' }] });

      expect(submit.status).toBe(202);
      expect(submit.body.jobId).toBeTruthy();

      const polled = await waitForJobStatus(app, 'tok-paid-admin', submit.body.jobId, ['completed']);
      expect(polled.status).toBe('completed');

      const result = await request(app)
        .get(`/api/ai/jobs/${submit.body.jobId}/result`)
        .set('Authorization', 'Bearer tok-paid-admin')
        .set('X-Workspace-Id', 'ws_resilient');

      expect(result.status).toBe(200);
      expect(JSON.stringify(result.body)).toContain('Harbor Roasters');
      expect(createMock).toHaveBeenCalledTimes(1);

      const freeAfterSuccess = await creditStore.getUserFreeEntitlement('admin_resilient');
      expect(freeAfterSuccess.remaining).toBe(4);

      // Simulate an upstream non-retryable Gemini auth error and confirm automatic 1-credit refund
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      createMock.mockRejectedValueOnce(Object.assign(new Error('API_KEY_INVALID'), { status: 401 }));

      const failSubmit = await request(app)
        .post('/api/ai/chat')
        .set('Authorization', 'Bearer tok-paid-admin')
        .set('X-Workspace-Id', 'ws_resilient')
        .send({ messages: [{ role: 'user', content: 'Trigger failure refund' }] });

      expect(failSubmit.status).toBe(202);
      const failPolled = await waitForJobStatus(app, 'tok-paid-admin', failSubmit.body.jobId, [
        'refunded',
        'failed',
      ]);
      expect(failPolled.status).toBe('refunded');
      errSpy.mockRestore();

      const freeAfterRefund = await creditStore.getUserFreeEntitlement('admin_resilient');
      expect(freeAfterRefund.remaining).toBe(4);
    } finally {
      await (app.locals.aiQueueManager as { close?: () => Promise<void> } | undefined)?.close?.();
      await (app.locals.aiLockManager as { close?: () => Promise<void> } | undefined)?.close?.();
      if (prevRedisUrl === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = prevRedisUrl;
      if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiKey;
    }
  });

  it('catches unleased stale reservations older than 3 minutes for startup refund sweep', async () => {
    const store = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    store.seedWorkspace('ws_stale', 0, true, 'admin_stale');
    store.seedUserFreeGrant('admin_stale', 5, 'ws_stale');
    const resv = await store.reserveCredit({
      reservationId: 'airesv_stale_unleased',
      jobId: 'aijob_stale_unleased',
      workspaceId: 'ws_stale',
      uid: 'admin_stale',
      role: 'company_admin',
      taskType: 'chat',
      idempotencyKey: null,
      payloadSha256: 'abc123',
      inputSpoolId: 'aiin_stale',
      lockKey: null,
      lockToken: null,
    });
    expect(resv.reservation.status).toBe('reserved');

    const futureMs = Date.now() + AI_STALE_RESERVATION_MS + 10_000;
    const stale = await store.listStaleReservations(undefined, futureMs);
    expect(stale.some((r) => r.reservationId === 'airesv_stale_unleased')).toBe(true);
  });
});
