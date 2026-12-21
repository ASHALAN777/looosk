import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server.ts';
import { createFeedbackService } from '../../src/lib/feedbackService.ts';
import {
  buildTallyPrefillUrl,
  createTallySupportReceiptStore,
  validateTallyHttpsUrl,
  verifyTallyWebhookSignature,
} from '../../src/lib/tallySupport.ts';
import { buildClientTallyPrefillUrl } from '../../src/components/SupportTallyWidget.tsx';

function signTallyPayload(rawBody: string, secret: string): string {
  return crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('base64');
}

describe('Phase 3: Tally Support runtime config, URL prefill, webhook HMAC dedup, and persistent POST /api/contact', () => {
  it('validates HTTPS Tally URLs and preserves existing embed params & hash on prefill without secrets', () => {
    expect(validateTallyHttpsUrl('javascript:alert(1)')).toBeNull();
    expect(validateTallyHttpsUrl('http://tally.so/r/wXYZ')).toBeNull();
    expect(validateTallyHttpsUrl('https://user:pass@tally.so/r/wXYZ')).toBeNull();

    const base = 'https://tally.so/embed/w12345?alignLeft=1&hideTitle=1#support';
    const prefilled = buildTallyPrefillUrl({
      baseUrl: base,
      customerName: 'Aarav Sharma',
      customerEmail: 'aarav+crm@acme.in',
      companyName: 'Acme Corp',
      workspaceName: 'Acme Sales',
      originModule: 'quotes',
      appVersion: '2.4.0',
    });

    expect(prefilled).toBeTruthy();
    const parsed = new URL(prefilled!);
    expect(parsed.origin + parsed.pathname).toBe('https://tally.so/embed/w12345');
    expect(parsed.searchParams.get('alignLeft')).toBe('1');
    expect(parsed.searchParams.get('hideTitle')).toBe('1');
    expect(parsed.searchParams.get('customer_name')).toBe('Aarav Sharma');
    expect(parsed.searchParams.get('customer_email')).toBe('aarav+crm@acme.in');
    expect(parsed.searchParams.get('company_name')).toBe('Acme Corp');
    expect(parsed.searchParams.get('workspace_name')).toBe('Acme Sales');
    expect(parsed.searchParams.get('origin_module')).toBe('quotes');
    expect(parsed.searchParams.get('app_source')).toBe('veylo-crm');
    expect(parsed.searchParams.get('app_version')).toBe('2.4.0');
    expect(parsed.hash).toBe('#support');

    const clientPrefilled = buildClientTallyPrefillUrl({
      baseUrl: base,
      customerName: 'Priya',
      customerEmail: 'priya@acme.in',
    });
    expect(clientPrefilled).toBeTruthy();
    const clientParsed = new URL(clientPrefilled!);
    expect(clientParsed.searchParams.get('alignLeft')).toBe('1');
    expect(clientParsed.searchParams.get('hideTitle')).toBe('1');
    expect(clientParsed.searchParams.get('customer_name')).toBe('Priya');
    expect(clientParsed.searchParams.get('customer_email')).toBe('priya@acme.in');
    expect(clientParsed.searchParams.has('app_source')).toBe(false);
    expect(clientParsed.searchParams.has('workspace_name')).toBe(false);
    expect(clientParsed.searchParams.has('company_name')).toBe(false);
    expect(clientParsed.searchParams.has('origin_module')).toBe(false);
    expect(clientParsed.searchParams.has('app_version')).toBe(false);
    expect(clientParsed.hash).toBe('#support');
  });

  it('serves validated runtime Tally URLs from GET /api/runtime-config without exposing webhook secret', async () => {
    const app = await createApp({
      enableVite: false,
      tallyConfig: {
        supportFormUrl: 'https://tally.so/embed/mSup123?hideTitle=1',
        contactFormUrl: 'http://insecure.example.com/form',
        webhookSecret: 'super-secret-tally-hmac-key',
        appVersion: '1.9.0',
      },
    });

    const res = await request(app).get('/api/runtime-config').expect(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.tallySupportFormUrl).toBe('https://tally.so/embed/mSup123?hideTitle=1');
    expect(res.body.tallyContactFormUrl).toBeNull();
    expect(res.body.supportConfigured).toBe(true);
    expect(res.body.supportWebhookConfigured).toBe(true);
    expect(res.body.appVersion).toBe('1.9.0');
    expect(JSON.stringify(res.body)).not.toContain('super-secret-tally-hmac-key');
  });

  it('verifies Tally SHA-256 HMAC, rejects bad signatures, deduplicates across restart, and fails 500 if durable store fails', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'veylo-tally-test-'));
    const storePath = path.join(tmpDir, 'receipts.json');
    const secret = 'whsec_tally_test_secret_987654321';

    const payload = {
      eventId: 'evt_001',
      eventType: 'FORM_RESPONSE',
      createdAt: '2026-12-20T12:00:00.000Z',
      data: {
        responseId: 'resp_unique_abc',
        submissionId: 'sub_unique_abc',
        formId: 'form_support_1',
        fields: [
          { key: 'question_email', label: 'customer_email', value: 'user@acme.in' },
          { key: 'question_mod', label: 'origin_module', value: 'pipeline' },
        ],
      },
    };
    const rawBody = JSON.stringify(payload);
    const validSig = signTallyPayload(rawBody, secret);

    expect(verifyTallyWebhookSignature(Buffer.from(rawBody, 'utf8'), validSig, secret)).toBe(true);
    expect(verifyTallyWebhookSignature(Buffer.from(rawBody, 'utf8'), 'invalid-sig', secret)).toBe(false);

    const store1 = createTallySupportReceiptStore({ useFirestore: false, storeFilePath: storePath });
    const app1 = await createApp({
      enableVite: false,
      tallyReceiptStore: store1,
      tallyConfig: { webhookSecret: secret },
    });

    // Reject missing or invalid HMAC signature
    await request(app1)
      .post('/api/integrations/tally/support-webhook')
      .set('Content-Type', 'application/json')
      .send(rawBody)
      .expect(401);

    await request(app1)
      .post('/api/integrations/tally/support-webhook')
      .set('Content-Type', 'application/json')
      .set('Tally-Signature', signTallyPayload('{"tampered":true}', secret))
      .send(rawBody)
      .expect(401);

    // Valid signature persists durably
    const first = await request(app1)
      .post('/api/integrations/tally/support-webhook')
      .set('Content-Type', 'application/json')
      .set('Tally-Signature', validSig)
      .send(rawBody)
      .expect(200);
    expect(first.body.ok).toBe(true);
    expect(first.body.duplicate).toBe(false);
    expect(first.body.dedupKey).toBe('resp:resp_unique_abc');

    // Simulate fresh server restart reading same durable disk file -> duplicate detected
    const store2 = createTallySupportReceiptStore({ useFirestore: false, storeFilePath: storePath });
    const app2 = await createApp({
      enableVite: false,
      tallyReceiptStore: store2,
      tallyConfig: { webhookSecret: secret },
    });

    const replay = await request(app2)
      .post('/api/integrations/tally/support-webhook')
      .set('Content-Type', 'application/json')
      .set('Tally-Signature', validSig)
      .send(rawBody)
      .expect(200);
    expect(replay.body.ok).toBe(true);
    expect(replay.body.duplicate).toBe(true);

    // Durable persistence failure must return 500 rather than falsely returning 2xx
    const failingApp = await createApp({
      enableVite: false,
      tallyReceiptStore: {
        async recordReceipt() {
          throw new Error('Firestore durable write failed');
        },
      },
      tallyConfig: { webhookSecret: secret },
    });
    await request(failingApp)
      .post('/api/integrations/tally/support-webhook')
      .set('Content-Type', 'application/json')
      .set('Tally-Signature', validSig)
      .send(rawBody)
      .expect(500);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('persists POST /api/contact inquiries into feedbackService instead of returning ephemeral fake tickets', async () => {
    const feedbackService = createFeedbackService({
      useFirestore: false,
      storeFilePath: null,
    });
    const app = await createApp({
      enableVite: false,
      feedbackService,
    });

    const res = await request(app)
      .post('/api/contact')
      .send({
        name: 'Meera Nair',
        email: 'MEERA@ENTERPRISE.CO',
        company: 'Enterprise Co',
        topic: 'Billing & Invoices',
        message: 'Need GST invoice copy for our annual seat pass.',
      })
      .expect(201);

    expect(res.body.ok).toBe(true);
    expect(res.body.persisted).toBe(true);
    expect(res.body.ticketId).toMatch(/^INQ-[0-9A-F]+$/);

    const all = await feedbackService.listAllReports();
    expect(all.reports).toHaveLength(1);
    expect(all.reports[0].workspaceId).toBe('public-contact-enquiries');
    expect(all.reports[0].userEmail).toBe('meera@enterprise.co');
    expect(all.reports[0].description).toContain(res.body.ticketId);
    expect(all.reports[0].description).toContain('GST invoice copy');
  });
});
