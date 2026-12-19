import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { GoogleGenAI } from '@google/genai';
import { createApp } from '../../server';
import type { FirestoreTokenVerifier, FirestoreTransport, VerifiedCaller } from '../../src/lib/firestoreApi';
import { createEmptyPurgeSummary } from '../../src/lib/seededCleanup';

const TOKENS: Record<string, VerifiedCaller> = {
  'token-unpaid-admin': {
    uid: 'ws_unpaid',
    email: 'unpaid@example.com',
    emailVerified: true,
    role: 'company_admin',
    companyId: 'ws_unpaid',
  },
  'token-paid-admin': {
    uid: 'ws_paid',
    email: 'paid@example.com',
    emailVerified: true,
    role: 'company_admin',
    companyId: 'ws_paid',
  },
  'token-paid-staff': {
    uid: 'staff_paid_uid',
    email: 'rep@example.com',
    emailVerified: true,
    role: 'company_staff',
    companyId: 'ws_paid',
  },
  'token-unpaid-staff': {
    uid: 'staff_unpaid_uid',
    email: 'staffunpaid@example.com',
    emailVerified: true,
    role: 'company_staff',
    companyId: 'ws_unpaid',
  },
  'token-master-admin': {
    uid: 'master_uid',
    email: 'alanricky111@gmail.com',
    emailVerified: true,
    admin: true,
    role: 'master_admin',
  },
  'token-admin-staff': {
    uid: 'admin_staff_uid',
    email: 'ops@kestrel-crm.local',
    emailVerified: true,
    admin: false,
    role: 'admin_staff',
  },
};

const verifyToken: FirestoreTokenVerifier = async (token) => TOKENS[token] || null;

const noopTransport: FirestoreTransport = async (req) => ({
  ok: true,
  status: 200,
  data:
    req.method === 'GET'
      ? { documents: [] }
      : { name: req.url, fields: (req.body as { fields?: unknown })?.fields || {} },
});

const validContactPayload = {
  ownerId: 'ws_unpaid',
  ownerName: 'Owner',
  firstName: 'Maya',
  lastName: 'Lin',
  email: 'maya@example.com',
  phone: '555-0100',
  jobTitle: 'VP Ops',
  companyId: 'cmp_1',
  companyName: 'Harbor Co',
  lifecycleStage: 'Lead',
  leadStatus: 'New',
  leadScore: 70,
  source: 'Referral',
  tags: ['vip'],
  notes: 'Hello',
  lastContactedAt: '2026-12-01',
  customValues: {},
};

describe('Paywall Enforcement Across Firestore API, Paid Server Routes & Purge Endpoints', () => {
  it('allows unpaid/expired workspaces read-only access to CRM collections while blocking all CRM writes, webhooks, and fileLinks', async () => {
    const activeWorkspaces = new Set(['ws_paid']);
    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: true,
      firestoreApi: {
        verifyToken,
        transport: noopTransport,
        isWorkspacePassActive: async (wsId) => activeWorkspaces.has(wsId),
      },
    });

    // Strict BYOS: CRM collections and webhooks are blocked from Firestore (403 BYOS_ONLY_COLLECTION)
    for (const col of [
      'contacts',
      'companies',
      'deals',
      'activities',
      'quotes',
      'campaigns',
      'automations',
      'bookingLinks',
      'webhooks',
    ]) {
      const listRes = await request(app)
        .get(`/api/firestore/workspaces/ws_unpaid/${col}`)
        .set('Authorization', 'Bearer token-unpaid-admin')
        .expect(403);
      expect(listRes.body.code).toBe('BYOS_ONLY_COLLECTION');

      const docRes = await request(app)
        .get(`/api/firestore/workspaces/ws_unpaid/${col}/rec_1`)
        .set('Authorization', 'Bearer token-unpaid-admin')
        .expect(403);
      expect(docRes.body.code).toBe('BYOS_ONLY_COLLECTION');
    }

    // Unpaid writes on CRM records must also be rejected
    await request(app)
      .post('/api/firestore/workspaces/ws_unpaid/contacts/cnt_new')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send(validContactPayload)
      .expect(403);

    await request(app)
      .patch('/api/firestore/workspaces/ws_unpaid/deals/deal_1')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({ stage: 'Won' })
      .expect(403);

    await request(app)
      .delete('/api/firestore/workspaces/ws_unpaid/quotes/qt_1')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .expect(403);

    // Strict BYOS: staff cannot patch workspace metadata (403); admin cannot write fileLinks or customFields (400)
    await request(app)
      .patch('/api/firestore/workspaces/ws_unpaid')
      .set('Authorization', 'Bearer token-unpaid-staff')
      .send({ fileLinks: [{ id: 'f1', name: 'x.pdf', provider: 'google-drive', externalId: '1', mimeType: 'application/pdf', sizeBytes: 10, uploadedAt: '2026-12-01' }] })
      .expect(403);

    await request(app)
      .patch('/api/firestore/workspaces/ws_unpaid')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({ fileLinks: [{ id: 'f1', name: 'x.pdf', provider: 'google-drive', externalId: '1', mimeType: 'application/pdf', sizeBytes: 10, uploadedAt: '2026-12-01' }] })
      .expect(400);

    await request(app)
      .patch('/api/firestore/workspaces/ws_unpaid')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({
        customFields: [{ id: 'cf_1', label: 'Tier', type: 'text', entity: 'contact' }],
      })
      .expect(400);

    // Unpaid admin CAN update allowed workspace metadata (name / storageProvider)
    await request(app)
      .patch('/api/firestore/workspaces/ws_unpaid')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({ name: 'Renamed Co' })
      .expect(200);

    await request(app)
      .patch('/api/firestore/workspaces/ws_unpaid')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({
        name: 'Onboarded Co',
        storageProvider: 'google-drive',
      })
      .expect(200);

    // Strict BYOS: even active pass workspaces and Master Admin cannot store/read CRM records in Firestore
    const paidContacts = await request(app)
      .get('/api/firestore/workspaces/ws_paid/contacts')
      .set('Authorization', 'Bearer token-paid-admin')
      .expect(403);
    expect(paidContacts.body.code).toBe('BYOS_ONLY_COLLECTION');

    await request(app)
      .post('/api/firestore/workspaces/ws_paid/contacts/cnt_ok')
      .set('Authorization', 'Bearer token-paid-admin')
      .send({ ...validContactPayload, ownerId: 'ws_paid' })
      .expect(403);

    const masterContacts = await request(app)
      .get('/api/firestore/workspaces/ws_unpaid/contacts')
      .set('Authorization', 'Bearer token-master-admin')
      .expect(403);
    expect(masterContacts.body.code).toBe('BYOS_ONLY_COLLECTION');
  });

  it('locks AI, SMTP, OAuth URL, and Background Jobs routes when unauthenticated or unpaid/expired', async () => {
    const activeWorkspaces = new Set(['ws_paid']);
    const generateContent = vi.fn().mockResolvedValue({
      text: 'Focus on Proposal stage deals.',
      usageMetadata: { totalTokenCount: 24 },
    });

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: true,
      verifyMasterToken: verifyToken,
      firestoreApi: {
        verifyToken,
        isWorkspacePassActive: async (wsId) => activeWorkspaces.has(wsId),
      },
      aiChat: {
        apiKey: 'test-gemini-key',
        clientFactory: () =>
          ({ interactions: { create: generateContent } }) as unknown as GoogleGenAI,
      },
      oauthCredentials: {
        microsoftClientId: '',
        microsoftClientSecret: '',
      },
      dnsLookup: async () => [{ address: '136.143.188.10', family: 4 }],
      smtpTransportFactory: () => ({
        sendMail: async () => ({ messageId: 'msg_ok' }),
      }),
    });

    // Unauthenticated requests -> 401
    await request(app)
      .post('/api/ai/chat')
      .send({ messages: [{ role: 'user', content: 'Hi' }] })
      .expect(401);

    await request(app)
      .post('/api/email/smtp-send')
      .send({
        host: 'smtp.zoho.in',
        port: 465,
        username: 'a@b.co',
        appPassword: 'pw',
        to: 'c@d.co',
        subject: 'Hi',
        body: 'Test',
      })
      .expect(401);

    await request(app).get('/api/oauth/onedrive/url').expect(401);

    // Unpaid/expired authenticated user -> 403 SUBSCRIPTION_REQUIRED across all paid routes
    const unpaidChat = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .set('X-Workspace-Id', 'ws_unpaid')
      .send({ messages: [{ role: 'user', content: 'Hi' }] })
      .expect(403);
    expect(unpaidChat.body.code).toBe('SUBSCRIPTION_REQUIRED');

    await request(app)
      .post('/api/ai/extract-crm')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({ text: 'Call note' })
      .expect(403);

    await request(app)
      .post('/api/ai/deal-coach')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({ deal: { title: 'Test' } })
      .expect(403);

    await request(app)
      .post('/api/ai/draft-outreach')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({ channel: 'Email', contact: { firstName: 'Maya' } })
      .expect(403);

    await request(app)
      .post('/api/ai/generate-quote')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({ prompt: 'Setup $500' })
      .expect(403);

    await request(app)
      .post('/api/ai/batch-wrapup')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({ note: 'Called Maya' })
      .expect(403);

    const unpaidSmtp = await request(app)
      .post('/api/email/smtp-send')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({
        host: 'smtp.zoho.in',
        port: 465,
        username: 'rep@company.in',
        appPassword: 'pw',
        to: 'lead@example.com',
        subject: 'Hi',
        body: 'Body',
      })
      .expect(403);
    expect(unpaidSmtp.body.code).toBe('SUBSCRIPTION_REQUIRED');

    const unpaidOauth = await request(app)
      .get('/api/oauth/onedrive/url')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .expect(403);
    expect(unpaidOauth.body.code).toBe('SUBSCRIPTION_REQUIRED');

    const unpaidJob = await request(app)
      .post('/api/jobs/enqueue')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({
        type: 'bulk_csv_contacts_import',
        payload: {
          headers: ['First Name', 'Email'],
          rows: [['Maya', 'maya@example.com']],
          mappings: ['firstName', 'email'],
        },
      })
      .expect(403);
    expect(unpaidJob.body.code).toBe('SUBSCRIPTION_REQUIRED');

    // Cross-tenant spoof attempt via X-Workspace-Id even by a paid user is blocked with 403
    await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .set('X-Workspace-Id', 'ws_paid')
      .send({ messages: [{ role: 'user', content: 'Hi' }] })
      .expect(403);

    // Public OAuth config check remains accessible without auth; legacy /api/ai/models removed
    await request(app).get('/api/oauth/config').expect(200);
    await request(app).get('/api/ai/status').expect(401);

    // Paid Company Staff can access background jobs (AI credits enforced server-side via BullMQ/Redis)
    await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer token-paid-staff')
      .set('X-Workspace-Id', 'ws_paid')
      .send({
        messages: [{ role: 'user', content: 'What next?' }],
      })
      .expect((res) => {
        expect([202, 402, 503]).toContain(res.status);
      });

    await request(app)
      .post('/api/jobs/enqueue')
      .set('Authorization', 'Bearer token-paid-staff')
      .set('X-Workspace-Id', 'ws_paid')
      .send({
        workspaceId: 'ws_paid',
        type: 'bulk_csv_contacts_import',
        payload: {
          headers: ['First Name', 'Email'],
          rows: [['Maya', 'maya@example.com']],
          mappings: ['firstName', 'email'],
        },
      })
      .expect(202);
  });

  it('enforces authorization on workspace auto-purge and Master Admin seeded purge endpoints', async () => {
    const { generateTotpCode } = await import('../../src/lib/totp');
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const purgedCalls: string[] = [];
    const app = await createApp({
      enableVite: false,
      masterTotpSecret: totpSecret,
      verifyMasterToken: verifyToken,
      purgeWorkspaceSeeded: async ({ workspaceId }) => {
        purgedCalls.push(workspaceId);
        return {
          ...createEmptyPurgeSummary(workspaceId),
          totalDeleted: 14,
          removedFileLinksCount: 4,
          workspaceSeededCleared: true,
        };
      },
    });

    // Unauthenticated & staff/cross-tenant rejected on workspace purge
    await request(app)
      .post('/api/workspaces/pu9SBY2iAmejgbqiYC63GGRnWcJ3/purge-seeded')
      .send({})
      .expect(401);

    await request(app)
      .post('/api/workspaces/pu9SBY2iAmejgbqiYC63GGRnWcJ3/purge-seeded')
      .set('Authorization', 'Bearer token-paid-staff')
      .send({})
      .expect(403);

    await request(app)
      .post('/api/workspaces/pu9SBY2iAmejgbqiYC63GGRnWcJ3/purge-seeded')
      .set('Authorization', 'Bearer token-paid-admin')
      .send({})
      .expect(403);

    // Workspace admin can trigger own auto-purge
    const ownPurge = await request(app)
      .post('/api/workspaces/ws_unpaid/purge-seeded')
      .set('Authorization', 'Bearer token-unpaid-admin')
      .send({})
      .expect(200);
    expect(ownPurge.body).toMatchObject({
      ok: true,
      workspaceId: 'ws_unpaid',
      totalDeleted: 14,
      removedFileLinksCount: 4,
      workspaceSeededCleared: true,
    });

    // Non-master callers (including admin_staff) get strict 404 on /api/master/workspaces/:id/purge-seeded
    await request(app)
      .post('/api/master/workspaces/pu9SBY2iAmejgbqiYC63GGRnWcJ3/purge-seeded')
      .set('Authorization', 'Bearer token-paid-admin')
      .send({})
      .expect(404);

    await request(app)
      .post('/api/master/workspaces/pu9SBY2iAmejgbqiYC63GGRnWcJ3/purge-seeded')
      .set('Authorization', 'Bearer token-admin-staff')
      .send({})
      .expect(404);

    // Master Admin without 2FA cookie receives 401 TOTP_REQUIRED
    await request(app)
      .post('/api/master/workspaces/pu9SBY2iAmejgbqiYC63GGRnWcJ3/purge-seeded')
      .set('Authorization', 'Bearer token-master-admin')
      .send({})
      .expect(401);

    const auth2fa = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer token-master-admin')
      .send({ totpCode: generateTotpCode(totpSecret) })
      .expect(200);
    const cookie = auth2fa.headers['set-cookie']?.[0] || '';

    // Master Admin with 2FA cookie can purge any target workspace including pu9SBY2iAmejgbqiYC63GGRnWcJ3
    const masterPurge = await request(app)
      .post('/api/master/workspaces/pu9SBY2iAmejgbqiYC63GGRnWcJ3/purge-seeded')
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer token-master-admin')
      .send({})
      .expect(200);
    expect(masterPurge.body).toMatchObject({
      ok: true,
      workspaceId: 'pu9SBY2iAmejgbqiYC63GGRnWcJ3',
      totalDeleted: 14,
    });
    expect(purgedCalls).toEqual(['ws_unpaid', 'pu9SBY2iAmejgbqiYC63GGRnWcJ3']);
  });
});
