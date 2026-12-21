import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { createFirebaseBillingStore } from '../../src/lib/dodoBilling';
import { EncryptedTtlSpool } from '../../src/lib/encryptedTtlSpool';
import { createFeedbackService } from '../../src/lib/feedbackService';
import { TeamHubService } from '../../src/lib/teamHubService';
import type { FirestoreTokenVerifier, VerifiedCaller } from '../../src/lib/firestoreApi';

const TOKENS: Record<string, VerifiedCaller> = {
  'tok-admin': {
    uid: 'ws_sec_1',
    email: 'owner@sec.test',
    emailVerified: true,
    companyId: 'ws_sec_1',
    role: 'company_admin',
  },
};
const verifyToken: FirestoreTokenVerifier = async (tok) => TOKENS[tok] || null;

const ONE_PIXEL_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

describe('Backend Security Hardening Regressions (Spool, Feedback, TeamHub, Webhooks, Guest Tokens, AI Auth Ordering)', () => {
  it('encrypts public form definitions on disk via AES-256-GCM and expires forms past TTL', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'veylo-form-spool-'));
    try {
      const secret = 'test-spool-secret-material-32-chars-minimum!';
      let nowMs = Date.parse('2026-12-01T00:00:00.000Z');
      const spool = new EncryptedTtlSpool({
        spoolDir: tmpDir,
        encryptionKeySecret: secret,
        persistToDisk: true,
        formTtlMs: 60_000,
      });

      await spool.upsertFormDefinition(
        'ws_sec_1',
        'form_lead_1',
        {
          title: 'Confidential VIP Lead Intake',
          subtitle: 'SENSITIVE_MARKER_TEXT',
          brandColor: '#2563EB',
          logoUrl: '',
          buttonText: 'Submit',
          thankYouMessage: 'Thanks',
          fields: [
            {
              id: 'f1',
              type: 'work_email',
              label: 'Email',
              placeholder: 'email@work.com',
              required: true,
            },
          ],
          active: true,
        },
        { nowMs }
      );

      const formsDir = path.join(tmpDir, 'forms');
      const files = await fs.readdir(formsDir);
      expect(files.some((f) => f.endsWith('.enc.json'))).toBe(true);
      const rawDiskContent = await fs.readFile(path.join(formsDir, files[0]), 'utf8');
      expect(rawDiskContent).not.toContain('Confidential VIP Lead Intake');
      expect(rawDiskContent).not.toContain('SENSITIVE_MARKER_TEXT');
      const parsed = JSON.parse(rawDiskContent) as { iv?: string; tag?: string; ct?: string };
      expect(parsed.iv).toBeTypeOf('string');
      expect(parsed.tag).toBeTypeOf('string');
      expect(parsed.ct).toBeTypeOf('string');

      const fetched = await spool.getFormDefinition('ws_sec_1', 'form_lead_1', nowMs);
      expect(fetched).toMatchObject({ title: 'Confidential VIP Lead Intake' });

      // Advance clock past form TTL -> purged cleanly and inaccessible
      nowMs += 120_000;
      expect(await spool.getFormDefinition('ws_sec_1', 'form_lead_1', nowMs)).toBeNull();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unencrypted or tampered screenshot buffers in feedbackService instead of serving plaintext fallback', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'veylo-feedback-sec-'));
    const storeFile = path.join(tmpDir, 'reports.json');
    try {
      const svc = createFeedbackService({
        screenshotsDir: tmpDir,
        storeFilePath: storeFile,
        screenshotEncryptionSecret: 'feedback-secret-32-chars-minimum-ok',
      });

      const created = await svc.submitReport({
        userId: 'ws_sec_1',
        userEmail: 'owner@sec.test',
        userDisplayName: 'Owner',
        workspaceId: 'ws_sec_1',
        module: 'settings',
        description: 'Testing corrupted screenshot detection',
        screenshotDataUrl: ONE_PIXEL_PNG_DATA_URL,
      });

      const storedList = JSON.parse(await fs.readFile(storeFile, 'utf8')) as Array<{
        id: string;
        screenshotFilename?: string;
      }>;
      const savedFile = storedList.find((r) => r.id === created.id)?.screenshotFilename;
      expect(savedFile).toBeTruthy();

      // Overwrite encrypted binary file with raw unencrypted PNG magic bytes
      await fs.writeFile(
        path.join(tmpDir, savedFile!),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      );

      await expect(
        svc.readScreenshot({
          reportId: created.id,
          requesterUid: 'ws_sec_1',
          isMasterAdmin: false,
        })
      ).rejects.toThrow(/encryption header is missing or corrupted/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces teamHub allowMemberShares/allowMemberTransfers policies and filters prototype/sensitive keys', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'veylo-teamhub-sec-'));
    try {
      const spool = new EncryptedTtlSpool({
        spoolDir: tmpDir,
        encryptionKeySecret: 'teamhub-spool-secret-32-chars-minimum!',
        persistToDisk: false,
      });

      const svc = new TeamHubService({ spool });

      const adminCtx = {
        uid: 'ws_team_1',
        email: 'admin@team.test',
        displayName: 'Admin',
        role: 'company_admin' as const,
        companyId: 'ws_team_1',
      };
      const staffCtx = {
        uid: 'uid_staff_1',
        email: 'rep@team.test',
        displayName: 'Rep',
        role: 'company_staff' as const,
        companyId: 'ws_team_1',
      };

      const inv = svc.createInvite('ws_team_1', adminCtx, { email: 'rep@team.test' });
      svc.acceptInvite('ws_team_1', inv.code, {
        uid: 'uid_staff_1',
        email: 'rep@team.test',
        displayName: 'Rep One',
      });

      svc.updateTeamSettings('ws_team_1', adminCtx, {
        allowMemberShares: false,
        allowMemberTransfers: false,
      });

      // Staff blocked when allowMemberShares === false
      await expect(
        svc.createScopedShares('ws_team_1', staffCtx, {
          entityType: 'contact',
          entityId: 'cnt_1',
          entityLabel: 'Maya Lin',
          scope: 'single',
          recipientUids: ['ws_team_1'],
          recordPayload: { firstName: 'Maya' },
        })
      ).rejects.toThrow(/disabled for staff members/i);

      // Staff blocked when allowMemberTransfers === false
      await expect(
        svc.initiateOwnershipTransfer('ws_team_1', staffCtx, {
          entityType: 'deal',
          entityId: 'deal_1',
          entityLabel: 'Big Deal',
          newOwnerUid: 'ws_team_1',
          recordPayload: { title: 'Big Deal' },
        })
      ).rejects.toThrow(/disabled for staff members/i);

      // Prototype pollution and sensitive keys filtered from shared records even if explicitly requested
      const payloadFields = JSON.parse(
        '{"firstName":"Maya","privateNotes":"Secret boss note","apiKey":"sk_live_secret","__proto__":{"polluted":true},"constructor":"bad"}'
      ) as Record<string, unknown>;

      const created = await svc.createScopedShares('ws_team_1', adminCtx, {
        entityType: 'contact',
        entityId: 'cnt_safe',
        entityLabel: 'Maya Lin',
        scope: 'single',
        recipientUids: ['uid_staff_1'],
        shareFields: ['firstName', 'privateNotes', 'apiKey', '__proto__', 'constructor'],
        recordPayload: payloadFields,
      });
      expect(created).toHaveLength(1);
      expect(created[0].shareFields).toEqual(['id', 'ownerId', 'ownerName', 'firstName']);
      const staged = await spool.readStagedTransfer('ws_team_1', created[0].id, 'uid_staff_1');
      const stagedRecord = staged.payload.record;
      expect(stagedRecord.firstName).toBe('Maya');
      expect(stagedRecord.privateNotes).toBeUndefined();
      expect(stagedRecord.apiKey).toBeUndefined();
      expect(Object.prototype.hasOwnProperty.call(stagedRecord, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(stagedRecord, 'constructor')).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects malformed Dodo webhook-id values (empty, slash traversal, >256 chars) with 400 before DB write', async () => {
    const store = createFirebaseBillingStore();

    for (const badId of ['', '   ', 'folder/doc_id', 'x'.repeat(257)]) {
      await expect(
        store.processDodoWebhook({
          webhookId: badId,
          eventType: 'payment.succeeded',
          payload: { type: 'payment.succeeded', data: { payment_id: 'pay_1' } },
        })
      ).rejects.toThrow(/Invalid webhook-id header format/i);
    }
  });

  it('enforces HMAC guest job token signatures, 413 payload limits, and auth-before-validation on all /api/ai/* routes', async () => {
    const app = await createApp({
      enableVite: false,
      guestTokenSecret: 'unit-test-guest-hmac-secret-32-chars!',
      firestoreApi: { verifyToken },
    });

    // 1. Tampered guest token -> 401
    const tokRes = await request(app)
      .post('/api/jobs/guest-token')
      .send({ scope: ['jobs:enqueue'] })
      .expect(200);
    const validTok = tokRes.body.token as string;
    const tamperedTok = `${validTok.slice(0, -4)}XXXX`;

    await request(app)
      .post('/api/jobs/enqueue')
      .set('X-Guest-Token', tamperedTok)
      .send({
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'c1',
          campaignName: 'T',
          channel: 'Email',
          subjectTemplate: 'S',
          bodyTemplate: 'B',
          recipients: [{ contactId: 'c1', firstName: 'A', lastName: 'B', email: 'a@b.co' }],
        },
      })
      .expect(401);

    // 2. Oversized guest job payload (>256KB) -> 413
    const hugeBody = 'A'.repeat(270 * 1024);
    await request(app)
      .post('/api/jobs/enqueue')
      .set('X-Guest-Token', validTok)
      .send({
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'c_big',
          campaignName: 'Huge',
          channel: 'Email',
          subjectTemplate: 'S',
          bodyTemplate: hugeBody,
          recipients: [{ contactId: 'c1', firstName: 'A', lastName: 'B', email: 'a@b.co' }],
        },
      })
      .expect(413);

    // 3. Every /api/ai/* route enforces authentication (401) BEFORE Zod payload validation (400)
    const aiRoutes = [
      '/api/ai/extract-crm',
      '/api/ai/draft-outreach',
      '/api/ai/deal-coach',
      '/api/ai/generate-quote',
      '/api/ai/generate-invoice',
      '/api/ai/batch-wrapup',
      '/api/ai/morning-briefing',
      '/api/ai/lead-qualification',
      '/api/ai/csv-mapping',
      '/api/ai/chat',
    ];
    for (const route of aiRoutes) {
      const res = await request(app).post(route).send({ unexpectedJunkField: true });
      expect(res.status, `Expected 401 before 400 on unauthenticated ${route}`).toBe(401);
    }
  });
});
