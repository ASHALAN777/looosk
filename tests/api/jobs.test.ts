import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import type { FirestoreTokenVerifier, VerifiedCaller } from '../../src/lib/firestoreApi';

const TOKENS: Record<string, VerifiedCaller> = {
  'token-user-a': {
    uid: 'user_a_uid',
    email: 'alice@example.com',
    emailVerified: true,
  },
  'token-user-b': {
    uid: 'user_b_uid',
    email: 'bob@example.com',
    emailVerified: true,
  },
  'token-unverified': {
    uid: 'user_unverified',
    email: 'unverified@example.com',
    emailVerified: false,
  },
};

const verifyToken: FirestoreTokenVerifier = async (token) => TOKENS[token] || null;

async function pollJobUntilDone(
  app: Awaited<ReturnType<typeof createApp>>,
  jobId: string,
  headers: Record<string, string>
) {
  for (let i = 0; i < 60; i++) {
    const res = await request(app).get(`/api/jobs/${jobId}`).set(headers);
    if (
      res.status === 200 &&
      ['completed', 'failed', 'cancelled'].includes(res.body.job?.status)
    ) {
      return res;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for job API completion');
}

describe('Background Jobs Queue API (/api/jobs/*)', () => {
  it('rejects unauthenticated callers and unverified Firebase emails', async () => {
    const app = await createApp({
      enableVite: false,
      firestoreApi: { verifyToken },
    });

    const noAuth = await request(app).post('/api/jobs/enqueue').send({
      type: 'bulk_csv_contacts_import',
      payload: {
        headers: ['Full Name', 'Email'],
        rows: [['Alice', 'alice@example.com']],
        mappings: ['fullName', 'email'],
      },
    });
    expect(noAuth.status).toBe(401);

    const unverified = await request(app)
      .post('/api/jobs/enqueue')
      .set('Authorization', 'Bearer token-unverified')
      .send({
        type: 'bulk_csv_contacts_import',
        payload: {
          headers: ['Full Name', 'Email'],
          rows: [['Alice', 'alice@example.com']],
          mappings: ['fullName', 'email'],
        },
      });
    expect(unverified.status).toBe(403);
  });

  it('returns 202 immediately, enforces cross-tenant isolation, and completes CSV import jobs asynchronously', async () => {
    const app = await createApp({
      enableVite: false,
      firestoreApi: { verifyToken },
    });

    const spoofRes = await request(app)
      .post('/api/jobs/enqueue')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        workspaceId: 'user_b_uid',
        type: 'bulk_csv_contacts_import',
        payload: {
          headers: ['Full Name', 'Email'],
          rows: [['Maya Lin', 'maya@example.com']],
          mappings: ['fullName', 'email'],
        },
      });
    expect(spoofRes.status).toBe(403);

    const enqueueRes = await request(app)
      .post('/api/jobs/enqueue')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        type: 'bulk_csv_contacts_import',
        label: 'Import Q4 Wholesale Leads',
        payload: {
          headers: ['Full Name', 'Email', 'Company'],
          rows: [
            ['Maya Lin', 'maya@harbor.io', 'Harbor Roasters'],
            ['Jordan Ellis', 'jordan@metroprint.co', 'Metro Print Co'],
          ],
          mappings: ['fullName', 'email', 'companyName'],
          autoCreateCompanies: true,
        },
      });

    expect(enqueueRes.status).toBe(202);
    const jobId = enqueueRes.body.job.id as string;
    expect(jobId).toMatch(/^job_/);

    // Cross-tenant read & cancel must be rejected with 404
    const crossRead = await request(app)
      .get(`/api/jobs/${jobId}`)
      .set('Authorization', 'Bearer token-user-b');
    expect(crossRead.status).toBe(404);

    const crossCancel = await request(app)
      .post(`/api/jobs/${jobId}/cancel`)
      .set('Authorization', 'Bearer token-user-b')
      .send({});
    expect(crossCancel.status).toBe(404);

    const completedRes = await pollJobUntilDone(app, jobId, {
      Authorization: 'Bearer token-user-a',
    });
    expect(completedRes.body.job.status).toBe('completed');
    expect(completedRes.body.job.result.importedContacts).toHaveLength(2);
    expect(completedRes.body.job.result.autoCompanies).toEqual([
      'Harbor Roasters',
      'Metro Print Co',
    ]);

    const listRes = await request(app)
      .get('/api/jobs')
      .set('Authorization', 'Bearer token-user-a');
    expect(listRes.status).toBe(200);
    expect(listRes.body.jobs.some((j: { id: string }) => j.id === jobId)).toBe(true);
    expect(listRes.body.stats).toBeDefined();

    // Verify workspace owner can cancel an active/queued batch job cleanly
    const toCancelRes = await request(app)
      .post('/api/jobs/enqueue')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'camp_cancel',
          campaignName: 'Cancel Test',
          channel: 'Email',
          subjectTemplate: 'Hello {{first_name}}',
          bodyTemplate: 'Body',
          recipients: Array.from({ length: 120 }, (_, i) => ({
            contactId: `c_${i}`,
            firstName: 'Lead',
            lastName: String(i),
            email: `lead${i}@example.com`,
          })),
        },
      });
    expect(toCancelRes.status).toBe(202);
    const cancelRes = await request(app)
      .post(`/api/jobs/${toCancelRes.body.job.id}/cancel`)
      .set('Authorization', 'Bearer token-user-a')
      .send({});
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.job.status).toBe('cancelled');
  });

  it('enforces HMAC-signed single-use guest tokens, blocks unsigned X-Guest-Session, and prevents token replay & cross-guest access', async () => {
    const app = await createApp({
      enableVite: false,
      firestoreApi: { verifyToken },
    });

    // Unsigned client-supplied X-Guest-Session header is strictly rejected with 401
    await request(app)
      .post('/api/jobs/enqueue')
      .set({ 'X-Guest-Session': 'guest_demo_session_alpha' })
      .send({
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'camp_spoof',
          campaignName: 'Spoof',
          channel: 'Email',
          subjectTemplate: 'Hi',
          bodyTemplate: 'Body',
          recipients: [{ contactId: 'c1', firstName: 'A', lastName: 'B', email: 'a@b.co' }],
        },
      })
      .expect(401);

    // Mint guest session + single-use enqueue token for Guest A
    const tokenResA1 = await request(app)
      .post('/api/jobs/guest-token')
      .send({ scope: ['jobs:enqueue'] })
      .expect(200);
    expect(tokenResA1.body.ok).toBe(true);
    expect(tokenResA1.body.guestId).toMatch(/^guest_/);
    const enqueueTokenA = tokenResA1.body.token as string;
    const sessionTokenA = tokenResA1.body.sessionToken as string;

    // Mint guest session for Guest B
    const tokenResB = await request(app)
      .post('/api/jobs/guest-token')
      .send({ scope: ['jobs:read'] })
      .expect(200);
    const readTokenB = tokenResB.body.token as string;

    // Wrong scope (read token used for enqueue) -> 403
    await request(app)
      .post('/api/jobs/enqueue')
      .set({ 'X-Guest-Token': readTokenB })
      .send({
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'camp_scope',
          campaignName: 'Scope Check',
          channel: 'Email',
          subjectTemplate: 'Hi',
          bodyTemplate: 'Body',
          recipients: [{ contactId: 'c1', firstName: 'A', lastName: 'B', email: 'a@b.co' }],
        },
      })
      .expect(403);

    // Guests are strictly forbidden from enqueueing outreach email jobs (403)
    const guestOutreachRes = await request(app)
      .post('/api/jobs/enqueue')
      .set({ 'X-Guest-Token': enqueueTokenA })
      .send({
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'camp_q4',
          campaignName: 'Wholesale Welcome',
          channel: 'Email',
          subjectTemplate: 'Welcome {{first_name}}',
          bodyTemplate: 'Hi {{first_name}} at {{company_name}}!',
          recipients: [
            {
              contactId: 'cnt_1',
              firstName: 'Elena',
              lastName: 'Vance',
              email: 'elena@testco.io',
              companyName: 'TestCo',
            },
          ],
        },
      });
    expect(guestOutreachRes.status).toBe(403);

    // Mint a fresh single-use enqueue token for Guest A to run an allowed guest CSV import job
    const tokenResA2 = await request(app)
      .post('/api/jobs/guest-token')
      .send({ sessionToken: sessionTokenA, scope: ['jobs:enqueue'] })
      .expect(200);
    const csvEnqueueTokenA = tokenResA2.body.token as string;

    const csvRes = await request(app)
      .post('/api/jobs/enqueue')
      .set({ 'X-Guest-Token': csvEnqueueTokenA })
      .send({
        type: 'bulk_csv_contacts_import',
        payload: {
          headers: ['First Name', 'Last Name', 'Email'],
          rows: [['Elena', 'Vance', 'elena@testco.io']],
          mappings: ['firstName', 'lastName', 'email'],
        },
      });

    expect(csvRes.status).toBe(202);
    const jobId = csvRes.body.job.id as string;

    // Replaying the same single-use enqueue token must fail with 401
    await request(app)
      .post('/api/jobs/enqueue')
      .set({ 'X-Guest-Token': csvEnqueueTokenA })
      .send({
        type: 'bulk_csv_contacts_import',
        payload: {
          headers: ['Email'],
          rows: [['a@b.co']],
          mappings: ['email'],
        },
      })
      .expect(401);

    // Mint fresh read token bound to Guest A's session
    const readTokenResA = await request(app)
      .post('/api/jobs/guest-token')
      .send({ sessionToken: sessionTokenA, scope: ['jobs:read'] })
      .expect(200);
    const readTokenA = readTokenResA.body.token as string;

    // Guest B cannot read Guest A's job
    const otherGuestReadRes = await request(app)
      .post('/api/jobs/guest-token')
      .send({ sessionToken: tokenResB.body.sessionToken, scope: ['jobs:read'] })
      .expect(200);
    const otherGuestRead = await request(app)
      .get(`/api/jobs/${jobId}`)
      .set({ 'X-Guest-Token': otherGuestReadRes.body.token });
    expect(otherGuestRead.status).toBe(404);

    // Guest A polls using fresh read token
    let doneRes = await request(app)
      .get(`/api/jobs/${jobId}`)
      .set({ 'X-Guest-Token': readTokenA });
    for (let i = 0; i < 60 && !['completed', 'failed', 'cancelled'].includes(doneRes.body.job?.status); i++) {
      await new Promise((r) => setTimeout(r, 15));
      const nextTok = await request(app)
        .post('/api/jobs/guest-token')
        .send({ sessionToken: sessionTokenA, scope: ['jobs:read'] })
        .expect(200);
      doneRes = await request(app)
        .get(`/api/jobs/${jobId}`)
        .set({ 'X-Guest-Token': nextTok.body.token });
    }
    expect(doneRes.body.job.status).toBe('completed');
    expect(doneRes.body.job.result.importedContacts[0].email).toBe('elena@testco.io');

    const readyRes = await request(app).get('/api/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.jobQueue).toBeDefined();
    expect(readyRes.body.jobQueue.backend).toBe('memory');
    expect(readyRes.body.jobQueue.maxConcurrentWorkers).toBe(4);
  });

  it('handles malformed job IDs, invalid guest headers, array payloads, and oversized batch limits cleanly', async () => {
    const app = await createApp({
      enableVite: false,
      firestoreApi: { verifyToken },
    });

    const badGuestShort = await request(app)
      .get('/api/jobs')
      .set('X-Guest-Session', 'guest_abc');
    expect(badGuestShort.status).toBe(401);

    const badGuestPrefix = await request(app)
      .get('/api/jobs')
      .set('X-Guest-Session', 'attacker_session_123456');
    expect(badGuestPrefix.status).toBe(401);

    const badJobIdGet = await request(app)
      .get('/api/jobs/invalid$id!')
      .set('Authorization', 'Bearer token-user-a');
    expect(badJobIdGet.status).toBe(400);

    const badJobIdCancel = await request(app)
      .post('/api/jobs/invalid$id!/cancel')
      .set('Authorization', 'Bearer token-user-a')
      .send({});
    expect(badJobIdCancel.status).toBe(400);

    const arrayBody = await request(app)
      .post('/api/jobs/enqueue')
      .set('Authorization', 'Bearer token-user-a')
      .send([]);
    expect(arrayBody.status).toBe(400);

    const badChannel = await request(app)
      .post('/api/jobs/enqueue')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'c1',
          campaignName: 'Invalid Channel',
          channel: 'Webhook',
          subjectTemplate: 'Hi',
          bodyTemplate: 'Body',
          recipients: [
            {
              contactId: 'cnt_1',
              firstName: 'A',
              lastName: 'B',
              email: 'a@b.co',
            },
          ],
        },
      });
    expect(badChannel.status).toBe(400);

    const overLimitOutreach = await request(app)
      .post('/api/jobs/enqueue')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'c1',
          campaignName: 'Over Cap',
          channel: 'Email',
          subjectTemplate: 'Hi',
          bodyTemplate: 'Body',
          recipients: Array.from({ length: 501 }, (_, i) => ({
            contactId: `c_${i}`,
            firstName: 'U',
            lastName: String(i),
            email: `u${i}@example.com`,
          })),
        },
      });
    expect(overLimitOutreach.status).toBe(400);

    const weirdLimitQuery = await request(app)
      .get('/api/jobs?limit=notanumber')
      .set('Authorization', 'Bearer token-user-a');
    expect(weirdLimitQuery.status).toBe(200);
    expect(Array.isArray(weirdLimitQuery.body.jobs)).toBe(true);
  });
});
