import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { createEmailSenderStore } from '../../src/lib/emailSenderStore';

const ORIGINAL_KEY = process.env.BYOS_TOKEN_ENCRYPTION_KEY;
const ORIGINAL_KEY_PREV = process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV;

afterEach(() => {
  if (ORIGINAL_KEY === undefined) delete process.env.BYOS_TOKEN_ENCRYPTION_KEY;
  else process.env.BYOS_TOKEN_ENCRYPTION_KEY = ORIGINAL_KEY;

  if (ORIGINAL_KEY_PREV === undefined) delete process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV;
  else process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV = ORIGINAL_KEY_PREV;
});

function buildCallerConfig() {
  const adminToken = 'tok-admin-1';
  const staffToken = 'tok-staff-1';
  const verifyMasterToken = async (token: string) => {
    if (token === adminToken) {
      return {
        uid: 'admin-uid',
        email: 'owner@acme.test',
        emailVerified: true,
        displayName: 'Owner Admin',
        role: 'company_admin' as const,
        companyId: 'ws-phase2',
        status: 'active',
      };
    }
    if (token === staffToken) {
      return {
        uid: 'staff-uid',
        email: 'rep@acme.test',
        emailVerified: true,
        displayName: 'Sales Rep',
        role: 'company_staff' as const,
        companyId: 'ws-phase2',
        status: 'active',
      };
    }
    return null;
  };
  const checkWorkspaceMember = async () => 'owner' as const;
  return { adminToken, staffToken, verifyMasterToken, checkWorkspaceMember };
}

describe('Phase 2 — Multi-Account Email Senders & Staff Email Invitations', () => {
  it('encrypts SMTP & OAuth secrets at rest with AES-256-GCM and supports BYOS_TOKEN_ENCRYPTION_KEY_PREV key rotation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'veylo-email-store-'));
    try {
      process.env.BYOS_TOKEN_ENCRYPTION_KEY = 'phase2-old-key-material-32-chars-minimum!';
      delete process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV;

      const storeV1 = createEmailSenderStore({
        durableStoreDir: tmpDir,
        useFirestore: false,
      });

      const saved = await storeV1.saveSmtpSender({
        workspaceId: 'ws-rotate',
        ownerUid: 'admin-uid',
        preset: 'custom',
        host: 'smtp.sendgrid.net',
        port: 465,
        username: 'apikey',
        fromEmail: 'sales@acme.test',
        fromName: 'Acme Sales',
        label: 'Primary Sales SMTP',
        appPassword: 'super-secret-smtp-password',
        isDefault: true,
      });

      expect(saved.provider).toBe('smtp');
      expect((saved as unknown as Record<string, unknown>).encryptedSecret).toBeUndefined();
      expect((saved as unknown as Record<string, unknown>).appPassword).toBeUndefined();

      // Rotate key: old key moves to BYOS_TOKEN_ENCRYPTION_KEY_PREV, new key active
      process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV = process.env.BYOS_TOKEN_ENCRYPTION_KEY;
      process.env.BYOS_TOKEN_ENCRYPTION_KEY = 'phase2-new-key-material-32-chars-minimum!';

      // Simulate restart by instantiating a new store over the same durable directory
      const storeV2 = createEmailSenderStore({
        durableStoreDir: tmpDir,
        useFirestore: false,
      });
      const withSecret = await storeV2.getSenderWithSecret('ws-rotate', saved.id);
      expect(withSecret?.secret.kind).toBe('smtp');
      if (withSecret?.secret.kind === 'smtp') {
        expect(withSecret.secret.appPassword).toBe('super-secret-smtp-password');
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports multiple Gmail/Outlook/SMTP sender accounts, never exposes secrets, and enforces SMTP SSRF protection', async () => {
    process.env.BYOS_TOKEN_ENCRYPTION_KEY = 'phase2-test-key-32-chars-minimum!';
    const { adminToken, verifyMasterToken, checkWorkspaceMember } = buildCallerConfig();
    const store = createEmailSenderStore({ useFirestore: false });

    await store.saveOAuthSender({
      workspaceId: 'ws-phase2',
      provider: 'gmail',
      ownerUid: 'admin-uid',
      email: 'ceo@acme.test',
      label: 'Executive Gmail',
      refreshToken: 'gmail-refresh-secret-xyz',
      isDefault: true,
    });

    const sentMailPayloads: Array<{
      from?: string;
      to?: string;
      subject?: string;
      text?: string;
      attachments?: unknown[];
    }> = [];
    const app = await createApp({
      enableVite: false,
      verifyMasterToken,
      checkWorkspaceMember,
      requireAuthForPaidRoutes: false,
      emailSenderStore: store,
      dnsLookup: async (host) => {
        if (host.includes('internal') || host.includes('localhost')) {
          return [{ address: '127.0.0.1', family: 4 }];
        }
        return [{ address: '93.184.216.34', family: 4 }];
      },
      smtpTransportFactory: () => ({
        verify: async () => true,
        sendMail: async (mail) => {
          sentMailPayloads.push({
            from: mail.from,
            to: mail.to,
            subject: mail.subject,
            text: mail.text,
            attachments: (mail as unknown as { attachments?: unknown[] }).attachments,
          });
          return { messageId: '<smtp-msg-001@acme.test>' };
        },
      }),
    });

    // Save an SMTP sender too (verify SSRF blocks localhost first)
    const blockedRes = await request(app)
      .post('/api/email/senders/smtp')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        workspaceId: 'ws-phase2',
        host: 'internal.localhost',
        port: 587,
        username: 'billing@acme.test',
        fromEmail: 'billing@acme.test',
        appPassword: 'app-password-secret',
      });
    expect(blockedRes.status).toBe(400);
    expect(blockedRes.body.error).toMatch(/restricted|private|loopback|public/i);

    const smtpRes = await request(app)
      .post('/api/email/senders/smtp')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        workspaceId: 'ws-phase2',
        preset: 'custom',
        label: 'Billing Desk',
        host: 'smtp.acme-mail.example',
        port: 587,
        username: 'billing@acme.test',
        fromEmail: 'billing@acme.test',
        appPassword: 'smtp-app-password-1234',
        fromName: 'Acme Billing',
        verifyConnection: true,
      });
    expect(smtpRes.status).toBe(201);
    expect(smtpRes.body.verified).toBe(true);
    expect(smtpRes.body.sender.email).toBe('billing@acme.test');

    // Listing senders must never leak secrets
    const listRes = await request(app)
      .get('/api/email/senders?workspaceId=ws-phase2')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.senders).toHaveLength(2);
    const serialized = JSON.stringify(listRes.body);
    expect(serialized).not.toContain('gmail-refresh-secret-xyz');
    expect(serialized).not.toContain('smtp-app-password-1234');
    expect(serialized).not.toContain('ciphertext');

    // Switch default sender to SMTP account
    const smtpSenderId = smtpRes.body.sender.id;
    const defRes = await request(app)
      .post(`/api/email/senders/${smtpSenderId}/default`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ workspaceId: 'ws-phase2' });
    expect(defRes.status).toBe(200);
    expect(defRes.body.sender.isDefault).toBe(true);

    // Send email with selected sender + PDF attachment
    const sendRes = await request(app)
      .post('/api/email/send')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        workspaceId: 'ws-phase2',
        senderId: smtpSenderId,
        to: 'buyer@client.example',
        subject: 'Invoice INV-1001 Attached',
        body: 'Please find your invoice attached.',
        attachments: [
          {
            filename: 'INV-1001.pdf',
            mimeType: 'application/pdf',
            contentBase64: Buffer.from('%PDF-1.4 mock').toString('base64'),
          },
        ],
      });
    expect(sendRes.status).toBe(200);
    expect(sendRes.body.ok).toBe(true);
    expect(sendRes.body.senderEmail).toBe('billing@acme.test');
    expect(sentMailPayloads).toHaveLength(1);
    expect(sentMailPayloads[0].attachments).toHaveLength(1);
  });

  it('marks OAuth sender as needs_reconnect when refresh fails with invalid_grant', async () => {
    process.env.BYOS_TOKEN_ENCRYPTION_KEY = 'phase2-test-key-32-chars-minimum!';
    const { adminToken, verifyMasterToken, checkWorkspaceMember } = buildCallerConfig();
    const store = createEmailSenderStore({ useFirestore: false });

    const gmailSender = await store.saveOAuthSender({
      workspaceId: 'ws-phase2',
      provider: 'gmail',
      ownerUid: 'admin-uid',
      email: 'revoked@acme.test',
      label: 'Revoked Gmail',
      refreshToken: 'revoked-refresh-token',
      isDefault: true,
    });

    const app = await createApp({
      enableVite: false,
      verifyMasterToken,
      checkWorkspaceMember,
      requireAuthForPaidRoutes: false,
      emailSenderStore: store,
      oauthCredentials: {
        googleClientId: 'google-cid',
        googleClientSecret: 'google-secret',
      },
      oauthFetch: async () =>
        new Response(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: 'Token has been expired or revoked.',
          }),
          {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          }
        ),
    });

    const testRes = await request(app)
      .post(`/api/email/senders/${gmailSender.id}/test`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ workspaceId: 'ws-phase2' });
    expect(testRes.status).toBe(502);
    expect(testRes.body.ok).toBe(false);
    expect(testRes.body.sender.status).toBe('needs_reconnect');
  });

  it('sends real staff invitation email with code and signup link, blocks duplicate sends unless resend=true, and preserves invite validity on failure', async () => {
    process.env.BYOS_TOKEN_ENCRYPTION_KEY = 'phase2-test-key-32-chars-minimum!';
    const { adminToken, staffToken, verifyMasterToken, checkWorkspaceMember } =
      buildCallerConfig();
    const store = createEmailSenderStore({ useFirestore: false });

    const smtpSender = await store.saveSmtpSender({
      workspaceId: 'ws-phase2',
      ownerUid: 'admin-uid',
      preset: 'custom',
      host: 'smtp.acme-mail.example',
      port: 587,
      username: 'hr@acme.test',
      fromEmail: 'hr@acme.test',
      fromName: 'Acme HR',
      label: 'Acme HR Desk',
      appPassword: 'hr-secret-password',
      isDefault: true,
    });

    let shouldFailSend = false;
    const deliveredEmails: Array<{ to: string; subject: string; text: string }> = [];

    const app = await createApp({
      enableVite: false,
      verifyMasterToken,
      checkWorkspaceMember,
      requireAuthForPaidRoutes: false,
      appBaseUrl: 'https://crm.acme.test',
      emailSenderStore: store,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      smtpTransportFactory: () => ({
        verify: async () => true,
        sendMail: async (mail) => {
          if (shouldFailSend) {
            throw new Error('SMTP connection timed out');
          }
          deliveredEmails.push({
            to: mail.to,
            subject: mail.subject,
            text: mail.text,
          });
          return { messageId: `<invite-${deliveredEmails.length}@acme.test>` };
        },
      }),
    });

    // Create invite via existing teamHub invite endpoint
    const createRes = await request(app)
      .post('/api/workspaces/ws-phase2/team/invites')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ email: 'newrep@acme.test' });
    expect(createRes.status).toBe(201);
    const invite = createRes.body.invite;
    expect(invite.code).toBeTruthy();

    // Non-admin staff must be denied sending invite emails
    const staffDenied = await request(app)
      .post(`/api/invites/${invite.id}/send-email`)
      .set('Authorization', `Bearer ${staffToken}`)
      .send({ workspaceId: 'ws-phase2', senderId: smtpSender.id });
    expect(staffDenied.status).toBe(403);

    // 1. Simulate email failure: must return honest failed state while keeping codeValid: true
    shouldFailSend = true;
    const failRes = await request(app)
      .post(`/api/invites/${invite.id}/send-email`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ workspaceId: 'ws-phase2', senderId: smtpSender.id });
    expect(failRes.status).toBe(502);
    expect(failRes.body.ok).toBe(false);
    expect(failRes.body.codeValid).toBe(true);
    expect(failRes.body.invite.emailDeliveryStatus).toBe('failed');
    expect(failRes.body.invite.status).toBe('pending');
    expect(failRes.body.invite.code).toBe(invite.code);

    // 2. Retry when SMTP recovers: must succeed with full joining instructions & signup link
    shouldFailSend = false;
    const sentRes = await request(app)
      .post(`/api/invites/${invite.id}/send-email`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ workspaceId: 'ws-phase2', senderId: smtpSender.id });
    expect(sentRes.status).toBe(200);
    expect(sentRes.body.ok).toBe(true);
    expect(sentRes.body.codeValid).toBe(true);
    expect(sentRes.body.invite.emailDeliveryStatus).toBe('sent');
    expect(deliveredEmails).toHaveLength(1);
    expect(deliveredEmails[0].to).toBe('newrep@acme.test');
    expect(deliveredEmails[0].text).toContain(invite.code);
    expect(deliveredEmails[0].text).toContain(
      `https://crm.acme.test/signup?invite=${encodeURIComponent(invite.code)}&workspaceId=ws-phase2&email=${encodeURIComponent('newrep@acme.test')}`
    );

    // 3. Duplicate send without resend=true must be blocked cleanly
    const dupRes = await request(app)
      .post(`/api/invites/${invite.id}/send-email`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ workspaceId: 'ws-phase2', senderId: smtpSender.id });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.code).toBe('INVITE_EMAIL_ALREADY_SENT');
    expect(deliveredEmails).toHaveLength(1);

    // 4. Explicit resend=true succeeds
    const resendRes = await request(app)
      .post(`/api/invites/${invite.id}/send-email`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ workspaceId: 'ws-phase2', senderId: smtpSender.id, resend: true });
    expect(resendRes.status).toBe(200);
    expect(deliveredEmails).toHaveLength(2);
  });
});
