import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  authorizeEmailSenderAccess,
  EmailDeliveryError,
  isAmbiguousPostDispatchError,
  isCallerAuthorizedForSender,
  type EmailSenderActor,
} from '../../src/lib/emailDeliveryService';
import { BackgroundJobProcessor } from '../../src/lib/jobQueue';
import { createJobsRouter } from '../../src/lib/jobQueueRouter';
import {
  buildLeadSubmissionMarker,
  hasLeadSubmissionMarker,
  verifyByosReadBackForLead,
} from '../../src/lib/publicLeadCommit';
import type { RedisConnectionPool } from '../../src/lib/redisPool';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm';

function createMockRedisPool(): {
  pool: RedisConnectionPool;
  store: Map<string, string>;
  hashes: Map<string, Map<string, string>>;
  lists: Map<string, string[]>;
  sets: Map<string, Set<string>>;
} {
  const store = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();

  const executeCommand = vi.fn(async (args: string[]) => {
    const cmd = String(args[0] || '').toUpperCase();
    const key = String(args[1] || '');
    switch (cmd) {
      case 'GET':
        return store.get(key) ?? null;
      case 'SET':
        store.set(key, String(args[2] ?? ''));
        return 'OK';
      case 'DEL':
        store.delete(key);
        hashes.delete(key);
        lists.delete(key);
        return 1;
      case 'HSET': {
        let h = hashes.get(key);
        if (!h) {
          h = new Map<string, string>();
          hashes.set(key, h);
        }
        h.set(String(args[2]), String(args[3]));
        return 1;
      }
      case 'HGETALL': {
        const h = hashes.get(key);
        if (!h) return [];
        const flat: string[] = [];
        for (const [f, v] of h.entries()) {
          flat.push(f, v);
        }
        return flat;
      }
      case 'RPUSH': {
        let list = lists.get(key);
        if (!list) {
          list = [];
          lists.set(key, list);
        }
        list.push(String(args[2]));
        return list.length;
      }
      case 'LPUSH': {
        let list = lists.get(key);
        if (!list) {
          list = [];
          lists.set(key, list);
        }
        list.unshift(String(args[2]));
        return list.length;
      }
      case 'LRANGE': {
        const list = lists.get(key) || [];
        const start = Number(args[2] ?? 0);
        const stop = Number(args[3] ?? -1);
        return stop === -1 ? list.slice(start) : list.slice(start, stop + 1);
      }
      case 'LREM': {
        const list = lists.get(key);
        if (!list) return 0;
        const val = String(args[3]);
        const next = list.filter((x) => x !== val);
        const removed = list.length - next.length;
        lists.set(key, next);
        return removed;
      }
      case 'SADD': {
        let s = sets.get(key);
        if (!s) {
          s = new Set<string>();
          sets.set(key, s);
        }
        s.add(String(args[2]));
        return 1;
      }
      case 'SMEMBERS':
        return Array.from(sets.get(key) || []);
      case 'EXPIRE':
      case 'ZADD':
      case 'ZREM':
      case 'ZREMRANGEBYSCORE':
        return 1;
      default:
        return null;
    }
  });

  const pool = {
    isConfigured: () => true,
    executeCommand,
  } as unknown as RedisConnectionPool;

  return { pool, store, hashes, lists, sets };
}

async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Phase 1: Centralized Email Sender Authorization', () => {
  const privateSender = {
    workspaceId: 'ws_alpha',
    ownerUid: 'uid_staff_b',
    scope: 'user' as const,
    status: 'connected',
  };
  const sharedSender = {
    workspaceId: 'ws_alpha',
    ownerUid: 'uid_staff_b',
    scope: 'workspace' as const,
    status: 'connected',
  };

  it('strictly restricts private (user-scoped) senders to owner only — even admins are denied', () => {
    const owner: EmailSenderActor = { uid: 'uid_staff_b', isAdmin: false };
    const staffA: EmailSenderActor = { uid: 'uid_staff_a', isAdmin: false };
    const admin: EmailSenderActor = { uid: 'uid_admin', isAdmin: true };
    const system: EmailSenderActor = {
      uid: 'system',
      isAdmin: false,
      isSystemWorkspaceNotification: true,
    };

    expect(isCallerAuthorizedForSender(privateSender, 'ws_alpha', owner)).toBe(true);
    expect(isCallerAuthorizedForSender(privateSender, 'ws_alpha', staffA)).toBe(false);
    expect(isCallerAuthorizedForSender(privateSender, 'ws_alpha', admin)).toBe(false);
    expect(isCallerAuthorizedForSender(privateSender, 'ws_alpha', system)).toBe(false);

    expect(() => authorizeEmailSenderAccess(privateSender, 'ws_alpha', admin)).toThrowError(
      EmailDeliveryError
    );
    try {
      authorizeEmailSenderAccess(privateSender, 'ws_alpha', admin);
    } catch (err) {
      expect((err as EmailDeliveryError).status).toBe(403);
      expect((err as EmailDeliveryError).code).toBe('SENDER_FORBIDDEN');
    }
  });

  it('restricts shared workspace senders strictly to owner and workspace admins', () => {
    const owner: EmailSenderActor = { uid: 'uid_staff_b', isAdmin: false };
    const staffA: EmailSenderActor = { uid: 'uid_staff_a', isAdmin: false };
    const admin: EmailSenderActor = { uid: 'uid_admin', isAdmin: true };
    const system: EmailSenderActor = {
      uid: 'system',
      isAdmin: false,
      isSystemWorkspaceNotification: true,
    };

    expect(isCallerAuthorizedForSender(sharedSender, 'ws_alpha', owner)).toBe(true);
    expect(isCallerAuthorizedForSender(sharedSender, 'ws_alpha', admin)).toBe(true);
    expect(isCallerAuthorizedForSender(sharedSender, 'ws_alpha', system)).toBe(true);
    expect(isCallerAuthorizedForSender(sharedSender, 'ws_alpha', staffA)).toBe(false);
  });

  it('blocks cross-workspace access, empty UID, and disconnected senders', () => {
    const owner: EmailSenderActor = { uid: 'uid_staff_b', isAdmin: true };
    expect(isCallerAuthorizedForSender(privateSender, 'ws_beta', owner)).toBe(false);
    expect(isCallerAuthorizedForSender(sharedSender, 'ws_beta', owner)).toBe(false);
    expect(isCallerAuthorizedForSender(sharedSender, 'ws_alpha', { uid: '', isAdmin: true })).toBe(
      false
    );

    expect(() =>
      authorizeEmailSenderAccess({ ...privateSender, status: 'error' }, 'ws_alpha', owner, {
        requireConnected: true,
      })
    ).toThrow(/not connected/i);
  });

  it('blocks unauthorized sender and guest outreach batch enqueue at jobs router boundary', async () => {
    const processor = new BackgroundJobProcessor();
    const authorizeOutreachSender = vi.fn(async ({ senderAccountId, actorUid }) => {
      if (senderAccountId === 'sender_staff_b' && actorUid !== 'uid_staff_b') {
        throw new EmailDeliveryError(403, 'SENDER_FORBIDDEN', 'Forbidden sender');
      }
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/jobs',
      createJobsRouter({
        processor,
        verifyToken: async (token) => {
          if (token === 'staff-a-token') {
            return {
              uid: 'uid_staff_a',
              email: 'a@example.com',
              emailVerified: true,
              name: 'Staff A',
              companyId: 'ws_alpha',
              role: 'company_staff',
              admin: false,
            };
          }
          return null;
        },
        authorizeOutreachSender,
        canAccessWorkspace: async () => true,
        isWorkspaceSuspended: async () => false,
        isWorkspacePassActive: async () => true,
        guestTokenSecret: 'test-guest-secret-0123456789abcdef',
      })
    );

    // Staff A tries to enqueue outreach using Staff B's senderAccountId
    const resForbidden = await request(app)
      .post('/api/jobs/enqueue')
      .set('Authorization', 'Bearer staff-a-token')
      .send({
        workspaceId: 'ws_alpha',
        type: 'outreach_campaign_batch',
        label: 'Unauthorized Test',
        payload: {
          campaignId: 'camp_1',
          campaignName: 'Camp 1',
          channel: 'Email',
          senderAccountId: 'sender_staff_b',
          subjectTemplate: 'Hello',
          bodyTemplate: 'Body',
          recipients: [{ contactId: 'c1', firstName: 'Jane', lastName: 'Doe', email: 'jane@acme.test' }],
        },
      });
    expect(resForbidden.status).toBe(403);
    expect(authorizeOutreachSender).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: 'ws_alpha',
        senderAccountId: 'sender_staff_b',
        actorUid: 'uid_staff_a',
        actorIsAdmin: false,
      })
    );

    // Guest token caller tries to enqueue outreach_campaign_batch
    const guestReq = await request(app).post('/api/jobs/guest-token').send({ scope: ['jobs:enqueue'] });
    expect(guestReq.status).toBe(200);
    const guestRes = await request(app)
      .post('/api/jobs/enqueue')
      .set('X-Guest-Token', guestReq.body.token)
      .send({
        type: 'outreach_campaign_batch',
        label: 'Guest Abuse',
        payload: {
          campaignId: 'camp_1',
          campaignName: 'Camp 1',
          channel: 'Email',
          subjectTemplate: 'Hello',
          bodyTemplate: 'Body',
          recipients: [{ contactId: 'c1', firstName: 'Jane', lastName: 'Doe', email: 'jane@acme.test' }],
        },
      });
    expect(guestRes.status).toBe(403);
  });
});

describe('Phase 2 & 6: Durable Outreach Jobs, Timeouts & Idempotent Commits', () => {
  it('distinguishes definite pre-dispatch errors from ambiguous post-dispatch timeouts', () => {
    expect(isAmbiguousPostDispatchError({ code: 'ECONNREFUSED', message: 'Connection refused' })).toBe(
      false
    );
    expect(isAmbiguousPostDispatchError({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND' })).toBe(
      false
    );
    expect(isAmbiguousPostDispatchError(new Error('Invalid login: 535 Authentication failed'))).toBe(
      false
    );

    expect(isAmbiguousPostDispatchError({ code: 'ETIMEDOUT', message: 'ETIMEDOUT' })).toBe(true);
    expect(isAmbiguousPostDispatchError({ code: 'ESOCKETTIMEDOUT', message: 'Socket timeout' })).toBe(
      true
    );
    expect(isAmbiguousPostDispatchError({ code: 'ECONNRESET', message: 'socket hang up' })).toBe(true);
    expect(isAmbiguousPostDispatchError({ name: 'AbortError', message: 'aborted' })).toBe(true);
  });

  it('records delivery_unknown on ambiguous timeout without blind auto-retry', async () => {
    const { pool } = createMockRedisPool();
    const processor = new BackgroundJobProcessor({ redisPool: pool });
    const sendFn = vi.fn(async () => ({
      ok: false,
      error: 'Connection timed out after request dispatch.',
      errorCode: 'DELIVERY_TIMEOUT_UNKNOWN',
      deliveryUnknown: true,
    }));
    processor.setOutreachEmailSender(sendFn);

    const job = await processor.enqueue({
      workspaceId: 'ws_alpha',
      type: 'outreach_campaign_batch',
      label: 'Timeout Batch',
      actorUid: 'uid_owner',
      actorIsAdmin: true,
      payload: {
        campaignId: 'camp_t1',
        campaignName: 'Timeout Batch',
        channel: 'Email',
        senderAccountId: 'sender_owner',
        subjectTemplate: 'Hi {{first_name}}',
        bodyTemplate: 'Checking in',
        recipients: [{ contactId: 'c_1', firstName: 'Alex', lastName: 'Lee', email: 'alex@acme.test' }],
      },
    });

    await waitFor(async () => {
      const curr = await processor.getJob('ws_alpha', job.id);
      return curr?.status === 'completed';
    });

    // Must ONLY attempt once — never blindly auto-retry ambiguous timeout!
    expect(sendFn).toHaveBeenCalledTimes(1);
    const completed = await processor.getJob('ws_alpha', job.id);
    expect(completed?.progress.unknown).toBe(1);
    expect(completed?.progress.succeeded).toBe(0);
    expect(completed?.result?.kind).toBe('outreach_campaign_batch');
    if (completed?.result?.kind === 'outreach_campaign_batch') {
      expect(completed.result.deliveries[0].status).toBe('delivery_unknown');
      expect(completed.result.deliveries[0].attemptId).toBeTruthy();
    }

    // markJobCommitted is idempotent across duplicate calls/tabs
    const firstCommit = await processor.markJobCommitted('ws_alpha', job.id, `run_${job.id}`);
    const secondCommit = await processor.markJobCommitted('ws_alpha', job.id, `run_${job.id}`);
    expect(firstCommit.alreadyCommitted).toBe(false);
    expect(secondCommit.alreadyCommitted).toBe(true);
  });

  it('stops batch immediately when sender authorization is revoked mid-run', async () => {
    const processor = new BackgroundJobProcessor();
    const sendFn = vi.fn(async () => ({
      ok: false,
      error: 'Forbidden: sender access revoked.',
      errorCode: 'SENDER_FORBIDDEN',
    }));
    processor.setOutreachEmailSender(sendFn);

    const job = await processor.enqueue({
      workspaceId: 'ws_alpha',
      type: 'outreach_campaign_batch',
      label: 'Revoked Sender Test',
      actorUid: 'uid_staff_a',
      actorIsAdmin: false,
      payload: {
        campaignId: 'camp_revoked',
        campaignName: 'Revoked Test',
        channel: 'Email',
        senderAccountId: 'sender_shared',
        subjectTemplate: 'Hi',
        bodyTemplate: 'Body',
        recipients: [
          { contactId: 'c1', firstName: 'A', lastName: 'One', email: 'a@acme.test' },
          { contactId: 'c2', firstName: 'B', lastName: 'Two', email: 'b@acme.test' },
          { contactId: 'c3', firstName: 'C', lastName: 'Three', email: 'c@acme.test' },
        ],
      },
    });

    await waitFor(async () => {
      const curr = await processor.getJob('ws_alpha', job.id);
      return curr?.status === 'failed';
    });

    // Stopped immediately on first recipient without hitting c2/c3
    expect(sendFn).toHaveBeenCalledTimes(1);
    const failedJob = await processor.getJob('ws_alpha', job.id);
    expect(failedJob?.error).toContain('revoked');
  });

  it('recovers queued jobs from Redis and converts stuck sending attempts to delivery_unknown on restart', async () => {
    const { pool, store, hashes, lists } = createMockRedisPool();
    const nowIso = new Date().toISOString();
    const stuckJobId = 'job_stuck_restart_1';
    const stuckJob = {
      id: stuckJobId,
      workspaceId: 'ws_alpha',
      type: 'outreach_campaign_batch',
      label: 'Interrupted Run',
      status: 'processing',
      createdAt: nowIso,
      updatedAt: nowIso,
      actorUid: 'uid_owner',
      actorIsAdmin: true,
      progress: { total: 2, processed: 0, succeeded: 0, failed: 0, skipped: 0, unknown: 0, percent: 0 },
    };
    const stuckPayload = {
      campaignId: 'camp_restart',
      campaignName: 'Interrupted Run',
      channel: 'Email',
      senderAccountId: 'sender_owner',
      subjectTemplate: 'Hi {{first_name}}',
      bodyTemplate: 'Hello',
      recipients: [
        { contactId: 'c1', firstName: 'First', lastName: 'Person', email: 'first@acme.test' },
        { contactId: 'c2', firstName: 'Second', lastName: 'Person', email: 'second@acme.test' },
      ],
    };

    store.set(`kestrel:job:${stuckJobId}`, JSON.stringify(stuckJob));
    store.set(`kestrel:job:payload:${stuckJobId}`, JSON.stringify(stuckPayload));
    lists.set('kestrel:jobs:pending', [stuckJobId]);
    hashes.set(
      `kestrel:job:attempts:${stuckJobId}`,
      new Map([
        [
          'c1',
          JSON.stringify({
            contactId: 'c1',
            contactName: 'First Person',
            email: 'first@acme.test',
            status: 'sending',
            attemptId: `att_${stuckJobId}_c1`,
          }),
        ],
      ])
    );

    const freshProcessor = new BackgroundJobProcessor({ redisPool: pool });
    const sendFn = vi.fn(async ({ to }: { to: string }) => ({
      ok: true,
      messageId: `msg_${to}`,
    }));
    freshProcessor.setOutreachEmailSender(sendFn);

    const recovery = await freshProcessor.recoverPendingJobs();
    expect(recovery.reconciledUnknown).toBe(1);
    expect(recovery.requeued).toBe(1);

    await waitFor(async () => {
      const curr = await freshProcessor.getJob('ws_alpha', stuckJobId);
      return curr?.status === 'completed';
    });

    // ONLY c2 should be sent! c1 (stuck in 'sending') must NOT be resent.
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(sendFn.mock.calls[0][0].to).toBe('second@acme.test');

    const finalJob = await freshProcessor.getJob('ws_alpha', stuckJobId);
    expect(finalJob?.progress.unknown).toBe(1);
    expect(finalJob?.progress.succeeded).toBe(1);
  });
});

describe('Phase 3: Public Lead Form Persistence & Read-Back Verification', () => {
  const baseSnapshot: WorkspaceBackupSnapshot = {
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    workspace: {
      id: 'ws_alpha',
      name: 'Alpha Test',
      industry: 'SaaS',
      currency: 'USD',
      monthlyGoal: 10000,
      interfaceMode: 'simple',
      customStages: [],
      pipelines: [],
      customFields: [],
      dashboardLayout: [],
    },
    contacts: [
      {
        id: 'cnt_1',
        firstName: 'Maya',
        lastName: 'Patel',
        email: 'maya@example.com',
        phone: '',
        companyId: 'comp_1',
        companyName: 'Acme Corp',
        jobTitle: '',
        lifecycleStage: 'Lead',
        leadStatus: 'New',
        leadScore: 50,
        source: 'Inbound Form',
        tags: [],
        notes: `Submitted via form ${buildLeadSubmissionMarker('sub_123')}`,
        lastContactedAt: '',
        customValues: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    companies: [],
    deals: [
      {
        id: 'deal_1',
        pipelineId: 'default',
        title: 'Inbound Lead: Maya Patel',
        companyId: 'comp_1',
        companyName: 'Acme Corp',
        contactId: 'cnt_1',
        contactName: 'Maya Patel',
        value: 0,
        stage: 'Lead',
        probability: 20,
        status: 'Open',
        priority: 'Medium',
        source: 'Inbound Form',
        lostReason: '',
        expectedCloseDate: '',
        ownerName: 'Owner',
        notes: buildLeadSubmissionMarker('sub_123'),
        customValues: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ],
    activities: [
      {
        id: 'act_1',
        type: 'Task',
        subject: 'Follow up with Maya',
        body: `Follow up ${buildLeadSubmissionMarker('sub_123')}`,
        priority: 'Medium',
        outcome: '',
        contactId: 'cnt_1',
        contactName: 'Maya Patel',
        companyId: 'comp_1',
        companyName: 'Acme Corp',
        dealId: 'deal_1',
        dealTitle: 'Inbound Lead: Maya Patel',
        status: 'Open',
        dueDate: new Date().toISOString(),
        ownerName: 'Owner',
        createdAt: new Date().toISOString(),
      },
    ],
    campaigns: [],
    quotes: [],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
  };

  it('detects existing idempotency markers across contact, deal, and activity', () => {
    const found = hasLeadSubmissionMarker(baseSnapshot, 'sub_123');
    expect(found.existingContactId).toBe('cnt_1');
    expect(found.existingDealId).toBe('deal_1');
    expect(found.existingActivityId).toBe('act_1');

    const missing = hasLeadSubmissionMarker(baseSnapshot, 'sub_other');
    expect(missing.existingContactId).toBeUndefined();
    expect(missing.existingDealId).toBeUndefined();
    expect(missing.existingActivityId).toBeUndefined();
  });

  it('verifies complete read-back snapshot and rejects missing/mismatched records', () => {
    expect(
      verifyByosReadBackForLead(baseSnapshot, {
        submissionId: 'sub_123',
        contactId: 'cnt_1',
        normalizedEmail: 'maya@example.com',
        dealId: 'deal_1',
        activityId: 'act_1',
      })
    ).toEqual({ verified: true });

    expect(
      verifyByosReadBackForLead(null, {
        submissionId: 'sub_123',
        contactId: 'cnt_1',
        normalizedEmail: 'maya@example.com',
      }).verified
    ).toBe(false);

    expect(
      verifyByosReadBackForLead(
        { ...baseSnapshot, contacts: [] },
        { submissionId: 'sub_123', contactId: 'cnt_1', normalizedEmail: 'maya@example.com' }
      ).verified
    ).toBe(false);

    expect(
      verifyByosReadBackForLead(baseSnapshot, {
        submissionId: 'sub_123',
        contactId: 'cnt_1',
        normalizedEmail: 'wrong@example.com',
      }).verified
    ).toBe(false);

    expect(
      verifyByosReadBackForLead(
        { ...baseSnapshot, deals: [{ ...baseSnapshot.deals[0], contactId: 'other_contact' }] },
        {
          submissionId: 'sub_123',
          contactId: 'cnt_1',
          normalizedEmail: 'maya@example.com',
          dealId: 'deal_1',
        }
      ).verified
    ).toBe(false);

    expect(
      verifyByosReadBackForLead(
        { ...baseSnapshot, activities: [] },
        {
          submissionId: 'sub_123',
          contactId: 'cnt_1',
          normalizedEmail: 'maya@example.com',
          activityId: 'act_1',
        }
      ).verified
    ).toBe(false);
  });
});
