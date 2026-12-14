import crypto from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';

describe('Growth & Automation APIs (Public Forms & Admin Outbound Webhooks)', () => {
  it('serves active public form definitions and accepts unauthenticated lead submissions with honeypot & validation protection', async () => {
    const queuedLeads: Array<{ workspaceId: string; email: string; formId: string }> = [];

    const app = await createApp({
      enableVite: false,
      publicFormFetcher: async (workspaceId, formId) => ({
        workspaceId,
        formId,
        title: 'Agency Discovery Form',
        subtitle: 'Tell us about your team',
        brandColor: '#2563EB',
        logoUrl: 'https://cdn.example.com/logo.png',
        buttonText: 'Request Quote',
        thankYouMessage: 'Thanks! We will reply shortly.',
        fields: [
          {
            id: 'fld_name',
            type: 'full_name',
            label: 'Full Name',
            placeholder: 'Jane Doe',
            required: true,
          },
          {
            id: 'fld_email',
            type: 'work_email',
            label: 'Work Email',
            placeholder: 'jane@acme.com',
            required: true,
          },
        ],
        active: true,
      }),
      publicLeadSubmitter: async (workspaceId, input) => {
        if (input._hp && input._hp.trim().length > 0) {
          return { id: 'lead_drop_bot', queued: true, spamFiltered: true };
        }
        queuedLeads.push({ workspaceId, email: input.email, formId: input.formId });
        return { id: 'inb_12345', queued: true };
      },
    });

    // 1. Public form fetch works without authentication
    const formRes = await request(app)
      .get('/api/public/forms/ws_acme/camp_lead_1')
      .expect(200);
    expect(formRes.body.ok).toBe(true);
    expect(formRes.body.form.title).toBe('Agency Discovery Form');
    expect(formRes.body.form.fields).toHaveLength(2);

    // 2. Invalid email rejected with 400
    await request(app)
      .post('/api/public/leads/ws_acme')
      .send({
        formId: 'camp_lead_1',
        fullName: 'Jane Doe',
        email: 'not-an-email',
      })
      .expect(400);

    // 3. Valid lead queued cleanly
    const leadRes = await request(app)
      .post('/api/public/leads/ws_acme')
      .send({
        formId: 'camp_lead_1',
        fullName: 'Jane Doe',
        email: 'jane@acme.com',
        companyName: 'Acme Corp',
        message: 'Looking for CRM onboarding.',
      })
      .expect(201);
    expect(leadRes.body).toEqual({ ok: true, id: 'inb_12345', queued: true });
    expect(queuedLeads).toHaveLength(1);

    // 4. Filled honeypot silently returns 201 without enqueueing bot spam
    const botRes = await request(app)
      .post('/api/public/leads/ws_acme')
      .send({
        formId: 'camp_lead_1',
        fullName: 'Spam Bot',
        email: 'bot@spam.example',
        _hp: 'http://spam.link',
      })
      .expect(201);
    expect(botRes.body.queued).toBe(true);
    expect(queuedLeads).toHaveLength(1);
  });

  it('enforces company_admin RBAC, SSRF checks, and HMAC signing on POST /api/webhooks/outbound/test', async () => {
    let deliveredHeaders: Record<string, string> = {};
    let deliveredBody = '';

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: false,
      dnsLookup: async (host) => {
        if (host === 'private.internal.test') {
          return [{ address: '127.0.0.1', family: 4 }];
        }
        return [{ address: '34.205.12.10', family: 4 }];
      },
      verifyMasterToken: async (token) => {
        if (token === 'admin-token') {
          return {
            uid: 'ws_admin_1',
            email: 'owner@acme.com',
            emailVerified: true,
            admin: false,
            role: 'company_admin',
            companyId: 'ws_admin_1',
          };
        }
        if (token === 'staff-token') {
          return {
            uid: 'staff_1',
            email: 'rep@acme.com',
            emailVerified: true,
            admin: false,
            role: 'company_staff',
            companyId: 'ws_admin_1',
          };
        }
        return null;
      },
      outboundWebhookFetch: (async (_url: unknown, init?: RequestInit) => {
        deliveredHeaders = (init?.headers as Record<string, string>) || {};
        deliveredBody = typeof init?.body === 'string' ? init.body : '';
        return new Response('accepted', { status: 202 });
      }) as typeof fetch,
    });

    // 1. Unauthenticated -> 401
    await request(app)
      .post('/api/webhooks/outbound/test')
      .send({
        workspaceId: 'ws_admin_1',
        url: 'https://hooks.zapier.com/hooks/catch/1/2',
        event: 'webhook.test',
      })
      .expect(401);

    // 2. company_staff -> 403
    await request(app)
      .post('/api/webhooks/outbound/test')
      .set('Authorization', 'Bearer staff-token')
      .send({
        workspaceId: 'ws_admin_1',
        url: 'https://hooks.zapier.com/hooks/catch/1/2',
        event: 'webhook.test',
      })
      .expect(403);

    // 3. SSRF target -> 400
    await request(app)
      .post('/api/webhooks/outbound/test')
      .set('Authorization', 'Bearer admin-token')
      .send({
        workspaceId: 'ws_admin_1',
        url: 'https://private.internal.test/hook',
        event: 'webhook.test',
      })
      .expect(400);

    // 4. Valid company_admin signed test webhook -> 200
    const secret = 'whsec_test_999';
    const okRes = await request(app)
      .post('/api/webhooks/outbound/test')
      .set('Authorization', 'Bearer admin-token')
      .send({
        workspaceId: 'ws_admin_1',
        webhookName: 'Zapier Deal Hook',
        url: 'https://hooks.zapier.com/hooks/catch/1/2',
        event: 'webhook.test',
        signingSecret: secret,
      })
      .expect(200);

    expect(okRes.body.ok).toBe(true);
    expect(okRes.body.delivery.statusCode).toBe(202);
    expect(okRes.body.delivery.signed).toBe(true);

    const sigHeader = deliveredHeaders['X-Veylo-Signature'] || '';
    const tsHeader = deliveredHeaders['X-Veylo-Timestamp'] || '';
    const expectedHmac = crypto
      .createHmac('sha256', secret)
      .update(`${tsHeader}.${deliveredBody}`, 'utf8')
      .digest('hex');
    expect(sigHeader).toBe(`t=${tsHeader},v1=${expectedHmac}`);
  });
});
