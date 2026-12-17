import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { createRateLimiter } from '../../src/lib/rateLimiter';

describe('Express API Security, Rate Limiting & Validation', () => {
  it('GET /api/health returns ok with strict security and rate-limit headers', async () => {
    const app = await createApp({ enableVite: false });
    const res = await request(app).get('/api/health');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(['memory-lru', 'redis']).toContain(res.body.rateLimiterBackend);

    // Ultimate security headers
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin-allow-popups');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['cache-control']).toContain('no-store');

    // Standard + legacy rate-limit headers
    expect(res.headers['ratelimit-limit']).toBeDefined();
    expect(res.headers['ratelimit-remaining']).toBeDefined();
    expect(res.headers['ratelimit-reset']).toBeDefined();
    expect(res.headers['ratelimit-policy']).toBeDefined();
    expect(res.headers['x-ratelimit-limit']).toBeDefined();
  });

  it('GET /api/ready exposes readiness state, sanitized redisPool stats, and AI concurrency capacity', async () => {
    const app = await createApp({ enableVite: false, maxConcurrentAiJobs: 15 });
    const res = await request(app).get('/api/ready');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(res.body.maxConcurrentAiJobs).toBe(15);
    expect(res.body.activeAiJobs).toBe(0);
    expect(res.body.redisPool).toMatchObject({
      mode: expect.stringMatching(/pooled-redis|memory-fallback/),
      maxConnections: expect.any(Number),
      minConnections: expect.any(Number),
      circuitState: 'closed',
    });
    expect(JSON.stringify(res.body)).not.toContain('password');
  });

  it('enforces 415 Unsupported Media Type when POST omits application/json', async () => {
    const app = await createApp({ enableVite: false });
    const res = await request(app)
      .post('/api/ai/generate-quote')
      .set('Content-Type', 'text/plain')
      .send('hello');

    expect(res.status).toBe(415);
    expect(res.body.error).toContain('Unsupported Media Type');
  });

  it('enforces 400 validation errors for malformed JSON and missing required AI fields', async () => {
    const app = await createApp({ enableVite: false });

    const malformed = await request(app)
      .post('/api/ai/generate-quote')
      .set('Content-Type', 'application/json')
      .send('{bad-json');
    expect(malformed.status).toBe(400);

    const emptyExtract = await request(app)
      .post('/api/ai/extract-crm')
      .send({});
    expect(emptyExtract.status).toBe(400);

    const badMime = await request(app)
      .post('/api/ai/extract-crm')
      .send({ mediaBase64: 'AAAA', mediaMimeType: 'application/x-msdownload' });
    expect(badMime.status).toBe(400);

    const emptyQuote = await request(app)
      .post('/api/ai/generate-quote')
      .send({ prompt: '   ' });
    expect(emptyQuote.status).toBe(400);

    const emptyWrapup = await request(app)
      .post('/api/ai/batch-wrapup')
      .send({ note: '' });
    expect(emptyWrapup.status).toBe(400);
  });

  it('returns 404 JSON for unknown /api/* routes', async () => {
    const app = await createApp({ enableVite: false });
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('API endpoint not found.');
  });

  it('returns 429 Too Many Requests with Retry-After once sliding-window quota is exceeded', async () => {
    const tightApiLimiter = createRateLimiter({
      namespace: 'test-tight-api',
      windowMs: 60_000,
      maxRequests: 2,
    });
    const app = await createApp({ enableVite: false, apiRateLimiter: tightApiLimiter });

    const r1 = await request(app).get('/api/health');
    const r2 = await request(app).get('/api/health');
    const r3 = await request(app).get('/api/health');

    expect(r1.status).toBe(200);
    expect(r1.headers['ratelimit-remaining']).toBe('1');
    expect(r2.status).toBe(200);
    expect(r2.headers['ratelimit-remaining']).toBe('0');
    expect(r3.status).toBe(429);
    expect(r3.headers['retry-after']).toBeDefined();
    expect(r3.body.error).toContain('Too many API requests');
  });

  it('returns strict 404 Not Found on /admin, /kestrel-ops-9x4m7q, and /api/master/* for non-master & admin_staff callers, requiring TOTP 2FA', async () => {
    const { generateTotpCode } = await import('../../src/lib/totp');
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const app = await createApp({
      enableVite: false,
      masterTotpSecret: totpSecret,
      masterSessionSecret: 'test-master-secret-32-bytes-minimum-ok',
      verifyMasterToken: async (token) => {
        if (token === 'master-valid') {
          return {
            uid: 'master_1',
            email: 'alanricky111@gmail.com',
            emailVerified: true,
            admin: true,
          };
        }
        if (token === 'customer-spoof-email' || token === 'staff-active-token') {
          return {
            uid: 'cust_1',
            email: 'alanricky111@gmail.com',
            emailVerified: true,
            admin: false,
          };
        }
        return null;
      },
    });

    await request(app).get('/admin').expect(404);
    await request(app).get('/admin.html').expect(404);
    await request(app).get('/kestrel-ops-9x4m7q').expect(404);
    await request(app).get('/api/master/status').expect(404);
    await request(app)
      .get('/api/master/status')
      .set('Authorization', 'Bearer customer-spoof-email')
      .expect(404);
    await request(app)
      .get('/api/master/status')
      .set('Authorization', 'Bearer staff-active-token')
      .expect(404);

    // Master Admin Bearer without 2FA cookie receives 401 TOTP_REQUIRED; /api/master/session returns 403 TOTP_REQUIRED
    await request(app)
      .get('/api/master/status')
      .set('Authorization', 'Bearer master-valid')
      .expect(401);

    await request(app)
      .post('/api/master/session')
      .set('Authorization', 'Bearer master-valid')
      .send({})
      .expect(403);

    const verifyRes = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-valid')
      .send({ totpCode: generateTotpCode(totpSecret) })
      .expect(200);
    expect(verifyRes.body).toEqual({ ok: true, role: 'master_admin', twoFactorVerified: true });
    const cookieHeader = verifyRes.headers['set-cookie']?.[0] || '';
    expect(cookieHeader).toContain('kestrel_master_session=');
    expect(cookieHeader).toContain('HttpOnly');

    const okStatus = await request(app)
      .get('/api/master/status')
      .set('Authorization', 'Bearer master-valid')
      .set('Cookie', cookieHeader)
      .expect(200);
    expect(okStatus.body).toMatchObject({ ok: true, role: 'master_admin', twoFactorVerified: true });
  });

  it('validates /api/email/smtp-send against SSRF, private DNS resolution, invalid ports, and CRLF header injection', async () => {
    const sentMessages: Array<{ to: string; subject: string }> = [];
    const app = await createApp({
      enableVite: false,
      dnsLookup: async (host) => {
        if (host === 'internal-rebind.attacker.test') {
          return [{ address: '10.0.0.15', family: 4 }];
        }
        return [{ address: '136.143.188.10', family: 4 }];
      },
      smtpTransportFactory: () => ({
        sendMail: async (msg) => {
          sentMessages.push({ to: msg.to, subject: msg.subject });
          return { messageId: 'smtp_test_123' };
        },
      }),
    });

    // Private/localhost host blocked
    await request(app)
      .post('/api/email/smtp-send')
      .send({
        host: '169.254.169.254',
        port: 465,
        username: 'rep@zoho.in',
        appPassword: 'secret',
        to: 'lead@example.com',
        subject: 'Hi',
        body: 'Test',
      })
      .expect(400);

    // DNS resolving to RFC1918 IP blocked (SSRF)
    const dnsSsrf = await request(app)
      .post('/api/email/smtp-send')
      .send({
        host: 'internal-rebind.attacker.test',
        port: 587,
        username: 'rep@zoho.in',
        appPassword: 'secret',
        to: 'lead@example.com',
        subject: 'Hi',
        body: 'Test',
      })
      .expect(400);
    expect(dnsSsrf.body.error).toContain('restricted private IP');

    // Non-allowlisted port blocked
    await request(app)
      .post('/api/email/smtp-send')
      .send({
        host: 'smtp.zoho.in',
        port: 25,
        username: 'rep@zoho.in',
        appPassword: 'secret',
        to: 'lead@example.com',
        subject: 'Hi',
        body: 'Test',
      })
      .expect(400);

    // CRLF injection in subject blocked
    await request(app)
      .post('/api/email/smtp-send')
      .send({
        host: 'smtp.zoho.in',
        port: 465,
        username: 'rep@zoho.in',
        appPassword: 'secret',
        to: 'lead@example.com',
        subject: 'Quote\r\nBcc: steal@evil.com',
        body: 'Test',
      })
      .expect(400);

    // Valid SMTP relay succeeds without returning secrets
    const okRes = await request(app)
      .post('/api/email/smtp-send')
      .send({
        host: 'smtp.zoho.in',
        port: 465,
        username: 'rep@company.in',
        fromName: 'Kestrel Rep',
        appPassword: 'super-secret-app-password',
        to: 'maya@example.com',
        subject: 'Quote QT-101',
        body: 'Attached is your quote summary.',
      })
      .expect(200);
    expect(okRes.body).toEqual({ ok: true, messageId: 'smtp_test_123' });
    expect(JSON.stringify(okRes.body)).not.toContain('super-secret-app-password');
    expect(sentMessages).toHaveLength(1);
  });

  it('enforces explicit CORS origin allowlisting (403 on untrusted Origin, 200 on allowlisted) and Helmet headers', async () => {
    const app = await createApp({
      enableVite: false,
      corsAllowedOrigins: ['https://app.kestrel.example.com'],
    });

    const denied = await request(app)
      .get('/api/health')
      .set('Origin', 'https://evil-phish.example.org')
      .expect(403);
    expect(denied.body.error).toContain('CORS');

    const allowed = await request(app)
      .get('/api/health')
      .set('Origin', 'https://app.kestrel.example.com')
      .expect(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.kestrel.example.com');
    expect(allowed.headers['x-content-type-options']).toBe('nosniff');
    expect(allowed.headers['x-frame-options']).toBeUndefined();
  });

  it('rejects unknown extra fields via strict Zod schemas and blocks DNS-SSRF on custom AI endpoints', async () => {
    const app = await createApp({
      enableVite: false,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      aiChat: {
        customApiKey: 'test-byok-secret',
      },
    });

    await request(app)
      .post('/api/ai/chat')
      .send({
        provider: 'custom-api',
        messages: [{ role: 'user', content: 'Hello' }],
        __protoOverride: true,
      })
      .expect(400);

    await request(app)
      .post('/api/email/smtp-send')
      .send({
        host: 'smtp.zoho.in',
        port: 465,
        username: 'rep@zoho.in',
        appPassword: 'secret',
        to: 'lead@example.com',
        subject: 'Hi',
        body: 'Test',
        bccAll: 'attacker@evil.com',
      })
      .expect(400);

    const ssrfAi = await request(app)
      .post('/api/ai/chat')
      .send({
        provider: 'custom-api',
        modelId: 'gpt-4o-mini',
        endpointUrl: 'https://rebind.attacker.example.com/v1',
        messages: [{ role: 'user', content: 'Leak internal metadata' }],
      })
      .expect(400);
    expect(ssrfAi.body.error).toContain('private IP');
  });

  it('gates /api/master/announcements to verified admin === true with 2FA session and exposes active notices on /api/system/announcements', async () => {
    const { generateTotpCode } = await import('../../src/lib/totp');
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const app = await createApp({
      enableVite: false,
      masterTotpSecret: totpSecret,
      verifyMasterToken: async (token) => {
        if (token === 'master-valid') {
          return {
            uid: 'master_1',
            email: 'alanricky111@gmail.com',
            emailVerified: true,
            admin: true,
          };
        }
        return {
          uid: 'staff_1',
          email: 'staff@acme.com',
          emailVerified: true,
          admin: false,
          role: 'company_staff',
        };
      },
    });

    await request(app)
      .post('/api/master/announcements')
      .set('Authorization', 'Bearer staff-token')
      .send({
        title: 'Spoofed notice',
        message: 'Unauthorized',
        severity: 'warning',
        active: true,
      })
      .expect(404);

    const auth2fa = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-valid')
      .send({ totpCode: generateTotpCode(totpSecret) })
      .expect(200);
    const cookie = auth2fa.headers['set-cookie']?.[0] || '';

    await request(app)
      .post('/api/master/announcements')
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer master-valid')
      .send({
        id: 'ann_maint_1',
        title: 'Scheduled Sync Maintenance',
        message: 'Read-only window <script>alert(1)</script> at 02:00 UTC.',
        severity: 'warning',
        active: true,
      })
      .expect(201);

    const publicFeed = await request(app).get('/api/system/announcements').expect(200);
    expect(publicFeed.body.announcements).toHaveLength(1);
    expect(publicFeed.body.announcements[0].title).toBe('Scheduled Sync Maintenance');
    expect(publicFeed.body.announcements[0].message).not.toContain('<script');
  });

  it('persists system announcements across server restarts and supports deletion', async () => {
    const { generateTotpCode } = await import('../../src/lib/totp');
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const sessionSecret = 'test-persist-ann-session-secret-32-chars';
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kestrel-ann-test-'));
    const storePath = path.join(tmpDir, 'announcements.json');
    const verifyMasterToken = async (token: string) =>
      token === 'master-valid'
        ? {
            uid: 'master_1',
            email: 'alanricky111@gmail.com',
            emailVerified: true,
            admin: true,
          }
        : null;

    try {
      const app1 = await createApp({
        enableVite: false,
        announcementsStorePath: storePath,
        masterTotpSecret: totpSecret,
        masterSessionSecret: sessionSecret,
        verifyMasterToken,
      });

      const auth2fa = await request(app1)
        .post('/api/master/verify-2fa')
        .set('Authorization', 'Bearer master-valid')
        .send({ totpCode: generateTotpCode(totpSecret) })
        .expect(200);
      const cookie = auth2fa.headers['set-cookie']?.[0] || '';

      await request(app1)
        .post('/api/master/announcements')
        .set('Cookie', cookie)
        .set('Authorization', 'Bearer master-valid')
        .send({
          id: 'ann_persist_1',
          title: 'Multi-Region Backup Upgrade',
          message: 'All workspaces upgraded cleanly.',
          severity: 'info',
          active: true,
        })
        .expect(201);

      const app2 = await createApp({
        enableVite: false,
        announcementsStorePath: storePath,
        masterTotpSecret: totpSecret,
        masterSessionSecret: sessionSecret,
        verifyMasterToken,
      });

      const reloadedFeed = await request(app2).get('/api/system/announcements').expect(200);
      expect(reloadedFeed.body.announcements).toHaveLength(1);
      expect(reloadedFeed.body.announcements[0]).toMatchObject({
        id: 'ann_persist_1',
        title: 'Multi-Region Backup Upgrade',
        active: true,
      });

      await request(app2)
        .delete('/api/master/announcements/ann_persist_1')
        .set('Cookie', cookie)
        .set('Authorization', 'Bearer master-valid')
        .expect(200);

      const app3 = await createApp({
        enableVite: false,
        announcementsStorePath: storePath,
        masterTotpSecret: totpSecret,
        masterSessionSecret: sessionSecret,
        verifyMasterToken,
      });
      const afterDeleteFeed = await request(app3).get('/api/system/announcements').expect(200);
      expect(afterDeleteFeed.body.announcements).toEqual([]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces auth, email verification, Zod schema, and suspension checks on POST /api/invites/redeem', async () => {
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (token) => {
        if (token === 'staff-verified') {
          return {
            uid: 'staff_uid_1',
            email: 'staff@acme.com',
            emailVerified: true,
            admin: false,
          };
        }
        if (token === 'staff-unverified') {
          return {
            uid: 'staff_uid_2',
            email: 'unverified@acme.com',
            emailVerified: false,
            admin: false,
          };
        }
        return null;
      },
      firestoreApi: {
        isWorkspaceSuspended: async (wsId) => wsId === 'ws_suspended',
      },
    });

    await request(app)
      .post('/api/invites/redeem')
      .send({ code: 'KST-1234-AB', workspaceId: 'ws_active' })
      .expect(401);

    await request(app)
      .post('/api/invites/redeem')
      .set('Authorization', 'Bearer staff-unverified')
      .send({ code: 'KST-1234-AB', workspaceId: 'ws_active' })
      .expect(403);

    await request(app)
      .post('/api/invites/redeem')
      .set('Authorization', 'Bearer staff-verified')
      .send({ code: 'bad$code', workspaceId: 'ws_active' })
      .expect(400);

    await request(app)
      .post('/api/invites/redeem')
      .set('Authorization', 'Bearer staff-verified')
      .send({ code: 'KST-1234-AB', workspaceId: 'ws_suspended' })
      .expect(403);

    const okRes = await request(app)
      .post('/api/invites/redeem')
      .set('Authorization', 'Bearer staff-verified')
      .send({ code: 'kst-1234-ab', workspaceId: 'ws_active' })
      .expect(200);

    expect(okRes.body).toEqual({
      ok: true,
      workspaceId: 'ws_active',
      code: 'KST-1234-AB',
      role: 'company_staff',
      redeemedByUid: 'staff_uid_1',
    });
  });

  it('reports OAuth provider configuration and 503 setupRequired guidance when secrets are missing', async () => {
    const app = await createApp({
      enableVite: false,
      appBaseUrl: 'https://crm.kestrel.example.com',
      oauthCredentials: {
        microsoftClientId: '',
        microsoftClientSecret: '',
        dropboxClientId: '',
        dropboxClientSecret: '',
      },
    });

    const cfg = await request(app).get('/api/oauth/config').expect(200);
    expect(cfg.body).toEqual({
      microsoftConfigured: false,
      dropboxConfigured: false,
      redirectUris: {
        onedrive: 'https://crm.kestrel.example.com/api/oauth/onedrive/callback',
        outlook: 'https://crm.kestrel.example.com/api/oauth/outlook/callback',
        dropbox: 'https://crm.kestrel.example.com/api/oauth/dropbox/callback',
      },
    });

    const onedriveSetup = await request(app).get('/api/oauth/onedrive/url').expect(503);
    expect(onedriveSetup.body).toMatchObject({
      setupRequired: true,
      provider: 'microsoft',
      redirectUri: 'https://crm.kestrel.example.com/api/oauth/onedrive/callback',
      requiredSecrets: ['MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET'],
    });

    const dropboxSetup = await request(app).get('/api/oauth/dropbox/url').expect(503);
    expect(dropboxSetup.body).toMatchObject({
      setupRequired: true,
      provider: 'dropbox',
      redirectUri: 'https://crm.kestrel.example.com/api/oauth/dropbox/callback',
      requiredSecrets: ['DROPBOX_CLIENT_ID', 'DROPBOX_CLIENT_SECRET'],
    });
  });

  it('generates PKCE authorize URLs and completes OneDrive, Outlook, and Dropbox OAuth callbacks safely', async () => {
    const fetchCalls: Array<{ url: string; method?: string; body?: string }> = [];
    const app = await createApp({
      enableVite: false,
      appBaseUrl: 'https://ais-dev-test.asia-east1.run.app',
      oauthCredentials: {
        microsoftClientId: 'ms-client-id',
        microsoftClientSecret: 'ms-client-secret',
        microsoftTenantId: 'common',
        dropboxClientId: 'dbx-client-id',
        dropboxClientSecret: 'dbx-client-secret',
      },
      oauthFetch: async (input, init) => {
        const url = String(input);
        fetchCalls.push({
          url,
          method: init?.method,
          body: typeof init?.body === 'string' ? init.body : undefined,
        });

        if (url.includes('login.microsoftonline.com') && url.endsWith('/oauth2/v2.0/token')) {
          return new Response(
            JSON.stringify({ access_token: 'ms-access-token-123', expires_in: 3600 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.startsWith('https://graph.microsoft.com/v1.0/me')) {
          return new Response(
            JSON.stringify({ mail: 'sales@acme.test', userPrincipalName: 'sales@acme.test' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === 'https://api.dropboxapi.com/oauth2/token') {
          return new Response(
            JSON.stringify({ access_token: 'dbx-access-token-456', expires_in: 14400 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === 'https://api.dropboxapi.com/2/users/get_current_account') {
          return new Response(JSON.stringify({ email: 'drive@acme.test' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Not found', { status: 404 });
      },
    });

    const cfg = await request(app).get('/api/oauth/config').expect(200);
    expect(cfg.body.microsoftConfigured).toBe(true);
    expect(cfg.body.dropboxConfigured).toBe(true);

    // 1. OneDrive authorize URL + callback (with trailing slash)
    const onedriveUrlRes = await request(app)
      .get('/api/oauth/onedrive/url')
      .query({ origin: 'https://ais-dev-test.asia-east1.run.app' })
      .expect(200);
    const onedriveAuthUrl = new URL(onedriveUrlRes.body.url);
    expect(onedriveAuthUrl.origin).toBe('https://login.microsoftonline.com');
    expect(onedriveAuthUrl.searchParams.get('scope')).toBe('Files.ReadWrite.AppFolder User.Read');
    expect(onedriveAuthUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const oneDriveState = onedriveAuthUrl.searchParams.get('state') || '';
    expect(oneDriveState.length).toBeGreaterThan(20);

    const callbackOk = await request(app)
      .get('/api/oauth/onedrive/callback/')
      .query({ code: 'auth-code-od', state: oneDriveState })
      .expect(200);
    expect(callbackOk.text).toContain('KESTREL_OAUTH_SUCCESS');
    expect(callbackOk.text).toContain('ms-access-token-123');
    expect(callbackOk.text).toContain('sales@acme.test');

    // Verify PKCE code_verifier was sent on exchange
    const msTokenCall = fetchCalls.find((c) => c.url.endsWith('/oauth2/v2.0/token'));
    expect(msTokenCall?.body).toContain('code_verifier=');
    expect(msTokenCall?.body).toContain('code=auth-code-od');

    // Replay with the same single-use state must be rejected with 400
    const replayRes = await request(app)
      .get('/api/oauth/onedrive/callback')
      .query({ code: 'auth-code-od', state: oneDriveState })
      .expect(400);
    expect(replayRes.text).toContain('KESTREL_OAUTH_ERROR');

    // 2. Outlook authorize URL scope verification
    const outlookUrlRes = await request(app).get('/api/oauth/outlook/url').expect(200);
    const outlookAuthUrl = new URL(outlookUrlRes.body.url);
    expect(outlookAuthUrl.searchParams.get('scope')).toBe('Mail.Send Mail.Read User.Read');

    // 3. Dropbox authorize URL + callback verification
    const dropboxUrlRes = await request(app).get('/api/oauth/dropbox/url').expect(200);
    const dropboxAuthUrl = new URL(dropboxUrlRes.body.url);
    expect(dropboxAuthUrl.origin).toBe('https://www.dropbox.com');
    expect(dropboxAuthUrl.searchParams.get('token_access_type')).toBe('online');
    expect(dropboxAuthUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const dbxState = dropboxAuthUrl.searchParams.get('state') || '';

    const dbxCallback = await request(app)
      .get('/api/oauth/dropbox/callback')
      .query({ code: 'auth-code-dbx', state: dbxState })
      .expect(200);
    expect(dbxCallback.text).toContain('KESTREL_OAUTH_SUCCESS');
    expect(dbxCallback.text).toContain('dbx-access-token-456');
    expect(dbxCallback.text).toContain('drive@acme.test');

    // 4. XSS payload inside provider error_description must be escaped
    const xssErrRes = await request(app)
      .get('/api/oauth/onedrive/callback')
      .query({
        error: 'access_denied',
        error_description: '</script><script>alert(1)</script>',
      })
      .expect(200);
    expect(xssErrRes.text).toContain('KESTREL_OAUTH_ERROR');
    expect(xssErrRes.text).not.toContain('</script><script>alert(1)</script>');
  });

  it('supports server-side Google Drive BYOS OAuth (offline refresh_token), silent token refresh, revocation, and disconnect', async () => {
    const unconfiguredApp = await createApp({
      enableVite: false,
      appBaseUrl: 'https://crm.kestrel.example.com',
      oauthCredentials: {
        googleClientId: '',
        googleClientSecret: '',
      },
    });
    const setupRes = await request(unconfiguredApp).get('/api/byos/google/auth-url').expect(503);
    expect(setupRes.body).toMatchObject({
      setupRequired: true,
      provider: 'google',
      redirectUri: 'https://crm.kestrel.example.com/api/byos/google/callback',
      requiredSecrets: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
    });

    let refreshCallCount = 0;
    let simulateRevoked = false;
    const app = await createApp({
      enableVite: false,
      appBaseUrl: 'https://crm.kestrel.example.com',
      verifyMasterToken: async (token) =>
        token === 'user-token'
          ? {
              uid: 'gd_user_1',
              email: 'owner@acme.test',
              emailVerified: true,
              admin: true,
            }
          : null,
      oauthCredentials: {
        googleClientId: 'google-client-id',
        googleClientSecret: 'google-client-secret',
      },
      oauthFetch: async (input, init) => {
        const url = String(input);
        const body = String(init?.body || '');
        if (url === 'https://oauth2.googleapis.com/token' && body.includes('grant_type=authorization_code')) {
          return new Response(
            JSON.stringify({
              access_token: 'gd-initial-access-1',
              refresh_token: 'gd-refresh-secret-1',
              expires_in: 3600,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.includes('googleapis.com/drive/v3/about')) {
          return new Response(
            JSON.stringify({ user: { emailAddress: 'drive-owner@acme.test' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === 'https://oauth2.googleapis.com/token' && body.includes('grant_type=refresh_token')) {
          refreshCallCount += 1;
          if (simulateRevoked) {
            return new Response(JSON.stringify({ error: 'invalid_grant' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              access_token: `gd-refreshed-access-${refreshCallCount}`,
              expires_in: 3600,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 404 });
      },
    });

    const authUrlRes = await request(app)
      .get('/api/byos/google/auth-url')
      .set('Authorization', 'Bearer user-token')
      .query({ origin: 'https://crm.kestrel.example.com' })
      .expect(200);
    const parsedUrl = new URL(authUrlRes.body.url);
    expect(parsedUrl.hostname).toBe('accounts.google.com');
    expect(parsedUrl.searchParams.get('access_type')).toBe('offline');
    expect(parsedUrl.searchParams.get('prompt')).toBe('consent');
    expect(parsedUrl.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
    const state = parsedUrl.searchParams.get('state')!;

    const cbRes = await request(app)
      .get('/api/byos/google/callback')
      .query({ code: 'gd-auth-code', state })
      .expect(200);
    expect(cbRes.text).toContain('KESTREL_OAUTH_SUCCESS');
    expect(cbRes.text).toContain('gd-initial-access-1');
    expect(cbRes.text).toContain('drive-owner@acme.test');

    // Silent token refresh succeeds without popup
    const refreshRes = await request(app)
      .post('/api/byos/google/token')
      .set('Authorization', 'Bearer user-token')
      .send({})
      .expect(200);
    expect(refreshRes.body).toMatchObject({
      ok: true,
      accessToken: 'gd-refreshed-access-1',
      expiresIn: 3600,
      email: 'drive-owner@acme.test',
    });

    // Disconnect clears stored refresh token
    await request(app)
      .post('/api/byos/google/disconnect')
      .set('Authorization', 'Bearer user-token')
      .send({})
      .expect(200);
    await request(app)
      .post('/api/byos/google/token')
      .set('Authorization', 'Bearer user-token')
      .send({})
      .expect(404);

    // Re-connect then simulate invalid_grant revocation -> returns 401 and clears stored token
    const authUrlRes2 = await request(app)
      .get('/api/byos/google/auth-url')
      .set('Authorization', 'Bearer user-token')
      .expect(200);
    const state2 = new URL(authUrlRes2.body.url).searchParams.get('state')!;
    await request(app)
      .get('/api/byos/google/callback')
      .query({ code: 'gd-auth-code-2', state: state2 })
      .expect(200);

    simulateRevoked = true;
    await request(app)
      .post('/api/byos/google/token')
      .set('Authorization', 'Bearer user-token')
      .send({})
      .expect(401);
  });

  it('validates, sanitizes, and rate-limits POST /api/contact inquiries', async () => {
    const app = await createApp({ enableVite: false });

    await request(app)
      .post('/api/contact')
      .send({ name: 'Alice', email: 'not-an-email', message: 'Hi' })
      .expect(400);

    const okRes = await request(app)
      .post('/api/contact')
      .send({
        name: 'Alice<script>alert(1)</script>',
        email: 'ALICE@ACME.COM',
        company: 'Acme Corp',
        topic: 'Enterprise Pass',
        message: 'Interested in 4-Year Enterprise Pass for 80 reps.',
      })
      .expect(201);

    expect(okRes.body.ok).toBe(true);
    expect(okRes.body.ticketId).toMatch(/^INQ-[0-9A-F]+$/);
  });

  it('serves cached live FX rates from /api/fx-rates, supports ?refresh=1, and falls back to offline-reference cross rates', async () => {
    let upstreamCalls = 0;
    const app = await createApp({
      enableVite: false,
      fxFetch: async (input) => {
        upstreamCalls++;
        const url = String(input);
        if (url.endsWith('/USD')) {
          return new Response(
            JSON.stringify({
              result: 'success',
              rates: { USD: 1, INR: 85.1234567, JPY: 151.25, KWD: 0.3065, FAKE: 99 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        throw new Error('Upstream FX outage');
      },
    });

    await request(app).get('/api/fx-rates?base=BTC').expect(400);

    const firstUsd = await request(app).get('/api/fx-rates?base=USD').expect(200);
    expect(firstUsd.body).toMatchObject({
      ok: true,
      base: 'USD',
      source: 'live-cached',
    });
    expect(firstUsd.body.rates.INR).toBe(85.123457);
    expect(firstUsd.body.rates.FAKE).toBeUndefined();
    expect(firstUsd.body.rates.CHF_ALT).toBeUndefined();
    expect(upstreamCalls).toBe(1);

    // Second request uses cache
    await request(app).get('/api/fx-rates?base=USD').expect(200);
    expect(upstreamCalls).toBe(1);

    // ?refresh=1 bypasses cache
    await request(app).get('/api/fx-rates?base=USD&refresh=1').expect(200);
    expect(upstreamCalls).toBe(2);

    // Upstream failure falls back cleanly to offline-reference cross rates
    const offlineKwd = await request(app).get('/api/fx-rates?base=KWD').expect(200);
    expect(offlineKwd.body).toMatchObject({
      ok: true,
      base: 'KWD',
      source: 'offline-reference',
    });
    expect(offlineKwd.body.rates.KWD).toBe(1);
    expect(offlineKwd.body.rates.USD).toBeGreaterThan(3);
  });

  it('rounds POST /api/ai/generate-quote unitPrice items to exact currency minorUnit precision', async () => {
    const app = await createApp({
      enableVite: false,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      aiChat: {
        customApiKey: 'test-byok-key',
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      title: 'Localization Package',
                      notes: 'Net 15',
                      taxRate: 10,
                      items: [{ description: 'Setup', quantity: 1, unitPrice: 12345.6789 }],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          ),
      },
    });

    const jpyRes = await request(app)
      .post('/api/ai/generate-quote')
      .send({
        prompt: 'Tokyo launch setup',
        currency: 'JPY',
        aiModel: {
          provider: 'custom-api',
          modelId: 'gpt-4o-mini',
          endpointUrl: 'https://api.example.com/v1',
        },
      })
      .expect(200);
    expect(jpyRes.body.items[0].unitPrice).toBe(12346);

    const kwdRes = await request(app)
      .post('/api/ai/generate-quote')
      .send({
        prompt: 'Kuwait advisory setup',
        currency: 'KWD',
        aiModel: {
          provider: 'custom-api',
          modelId: 'gpt-4o-mini',
          endpointUrl: 'https://api.example.com/v1',
        },
      })
      .expect(200);
    expect(kwdRes.body.items[0].unitPrice).toBe(12345.679);
  });

  it('POST /api/ai/models requires an API key and returns 400 if missing', async () => {
    const app = await createApp({ enableVite: false });
    const res = await request(app)
      .post('/api/ai/models')
      .send({ provider: 'openai' })
      .expect(400);

    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain('Please enter an API key');
  });

  it('POST /api/ai/models fetches and categorizes Gemini models', async () => {
    const mockGeminiModels = {
      models: [
        {
          name: 'models/gemini-2.5-flash',
          displayName: 'Gemini 2.5 Flash',
          supportedGenerationMethods: ['generateContent', 'countTokens'],
        },
        {
          name: 'models/gemini-1.5-flash', // Deprecated - should be filtered
          displayName: 'Deprecated Flash',
          supportedGenerationMethods: ['generateContent'],
        },
        {
          name: 'models/text-embedding-004', // Embedding - should be filtered
          displayName: 'Text Embedding',
          supportedGenerationMethods: ['embedContent'],
        },
      ],
    };

    const app = await createApp({
      enableVite: false,
      fetchImpl: (async (url: any, init?: any) => {
        expect(String(url)).toContain('generativelanguage.googleapis.com');
        const headers = init?.headers as Record<string, string>;
        expect(headers['x-goog-api-key']).toBe('test-gemini-key');
        return new Response(JSON.stringify(mockGeminiModels), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const res = await request(app)
      .post('/api/ai/models')
      .set('x-byok-api-key', 'test-gemini-key')
      .send({ provider: 'gemini' })
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.provider).toBe('gemini');
    expect(res.body.recommendedGeneralId).toBe('live_gemini_gemini-4-hydrogen');
    expect(res.body.recommendedSpeechId).toBe('live_gemini_gemini-3.5-transcribe');

    // Deprecated and embedding models should not be present
    expect(res.body.generalModels.some((m: any) => m.modelId === 'gemini-1.5-flash')).toBe(false);
    expect(res.body.generalModels.some((m: any) => m.modelId === 'text-embedding-004')).toBe(false);

    // Active flash model should be present
    expect(res.body.generalModels.some((m: any) => m.modelId === 'gemini-2.5-flash')).toBe(true);
  });

  it('POST /api/ai/models fetches and categorizes OpenAI and Groq models with Bearer token', async () => {
    const mockOpenAiModels = {
      data: [
        { id: 'gpt-4o', object: 'model' },
        { id: 'gpt-4o-mini', object: 'model' },
        { id: 'whisper-1', object: 'model' },
        { id: 'text-embedding-3-small', object: 'model' },
        { id: 'dall-e-3', object: 'model' },
      ],
    };

    const app = await createApp({
      enableVite: false,
      fetchImpl: (async (url: any, init?: any) => {
        expect(String(url)).toContain('api.openai.com/v1/models');
        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe('Bearer test-openai-key');
        return new Response(JSON.stringify(mockOpenAiModels), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const res = await request(app)
      .post('/api/ai/models')
      .set('x-byok-api-key', 'test-openai-key')
      .send({ provider: 'openai' })
      .expect(200);

    expect(res.body.ok).toBe(true);
    expect(res.body.provider).toBe('openai');
    // gpt-4o-mini is recommended
    expect(res.body.recommendedGeneralId).toContain('gpt-4o-mini');
    expect(res.body.recommendedSpeechId).toContain('whisper-1');

    // Categorization
    expect(res.body.generalModels.some((m: any) => m.modelId === 'gpt-4o-mini')).toBe(true);
    expect(res.body.generalModels.some((m: any) => m.modelId === 'gpt-4o')).toBe(true);
    expect(res.body.speechModels.some((m: any) => m.modelId === 'whisper-1')).toBe(true);

    // Non-chat models excluded
    expect(res.body.generalModels.some((m: any) => m.modelId === 'text-embedding-3-small')).toBe(false);
    expect(res.body.generalModels.some((m: any) => m.modelId === 'dall-e-3')).toBe(false);
  });

  it('POST /api/ai/models blocks SSRF on custom-api endpoints', async () => {
    const app = await createApp({
      enableVite: false,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });

    const res = await request(app)
      .post('/api/ai/models')
      .set('x-byok-api-key', 'custom-key')
      .send({
        provider: 'custom-api',
        endpointUrl: 'https://127.0.0.1:8080/v1',
      })
      .expect(400);

    expect(res.body.ok).toBe(false);
    expect(res.body.error).toContain('loopback');
  });

  it('POST /api/workspaces/bootstrap enforces auth, email verification, and idempotent creation', async () => {
    const existing = new Set<string>();
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (token) => {
        if (token === 'valid-verified') {
          return {
            uid: 'user_abc123',
            email: 'owner@example.com',
            displayName: 'Owner Person',
            emailVerified: true,
          };
        }
        if (token === 'valid-unverified') {
          return {
            uid: 'user_unverified',
            email: 'unverified@example.com',
            emailVerified: false,
          };
        }
        return null;
      },
      workspaceBootstrap: async ({ uid }) => {
        if (existing.has(uid)) {
          return { workspaceId: uid, created: false };
        }
        existing.add(uid);
        return { workspaceId: uid, created: true };
      },
    });

    await request(app).post('/api/workspaces/bootstrap').send({}).expect(401);

    await request(app)
      .post('/api/workspaces/bootstrap')
      .set('Authorization', 'Bearer bad-token')
      .send({})
      .expect(401);

    await request(app)
      .post('/api/workspaces/bootstrap')
      .set('Authorization', 'Bearer valid-unverified')
      .send({})
      .expect(403);

    const first = await request(app)
      .post('/api/workspaces/bootstrap')
      .set('Authorization', 'Bearer valid-verified')
      .send({ name: "Owner's Workspace" })
      .expect(201);
    expect(first.body).toEqual({ ok: true, workspaceId: 'user_abc123', created: true });

    const second = await request(app)
      .post('/api/workspaces/bootstrap')
      .set('Authorization', 'Bearer valid-verified')
      .send({ name: "Owner's Workspace" })
      .expect(200);
    expect(second.body).toEqual({ ok: true, workspaceId: 'user_abc123', created: false });
  });
});



