import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server.ts';
import { createRateLimiter } from '../../src/lib/rateLimiter.ts';
import {
  createTallyConfigStore,
  isApprovedTallyHostname,
  resolveSupportWidgetConfig,
  validateTallySupportFormUrl,
} from '../../src/lib/tallySupport.ts';
import {
  buildClientTallyPrefillUrl,
  validateClientTallySupportUrl,
} from '../../src/components/SupportTallyWidget.tsx';

function createMockTokenVerifier() {
  return async (token: string) => {
    if (token === 'valid-user-1') {
      return {
        uid: 'uid_user_1',
        email: 'user1@acme.test',
        emailVerified: true,
        status: 'active',
      };
    }
    if (token === 'valid-user-2') {
      return {
        uid: 'uid_user_2',
        email: 'user2@acme.test',
        emailVerified: true,
        status: 'active',
      };
    }
    if (token === 'suspended-user') {
      return {
        uid: 'uid_suspended',
        email: 'blocked@acme.test',
        emailVerified: true,
        status: 'suspended',
      };
    }
    return null;
  };
}

describe('Floating Tally Support Widget — Domain Validation, Prefill Privacy, and GET /api/config/support-widget', () => {
  it('enforces strict tally.so and *.tally.so HTTPS allowlist and preserves query/hash parameters', () => {
    expect(isApprovedTallyHostname('tally.so')).toBe(true);
    expect(isApprovedTallyHostname('forms.tally.so')).toBe(true);
    expect(isApprovedTallyHostname('sub.forms.tally.so')).toBe(true);
    expect(isApprovedTallyHostname('TALLY.SO')).toBe(true);

    expect(isApprovedTallyHostname('nottally.so')).toBe(false);
    expect(isApprovedTallyHostname('tally.so.evil.com')).toBe(false);
    expect(isApprovedTallyHostname('bad..tally.so')).toBe(false);
    expect(isApprovedTallyHostname('.tally.so')).toBe(false);
    expect(isApprovedTallyHostname('tally.so.')).toBe(false);
    expect(isApprovedTallyHostname('')).toBe(false);

    const validUrl = 'https://tally.so/embed/abc123?alignLeft=1&hideTitle=1&dynamicHeight=1#top';
    expect(validateTallySupportFormUrl(validUrl)).toBe(validUrl);
    expect(validateClientTallySupportUrl(validUrl)).toBe(validUrl);

    const validSubdomain = 'https://forms.tally.so/r/xyz789?transparentBackground=1';
    expect(validateTallySupportFormUrl(validSubdomain)).toBe(validSubdomain);
    expect(validateClientTallySupportUrl(validSubdomain)).toBe(validSubdomain);

    const rejectedUrls = [
      '',
      '   ',
      'http://tally.so/r/abc123',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'https://user:pass@tally.so/r/abc123',
      'https://tally.so:8443/r/abc123',
      'https://evil.example.com/r/abc123',
      'https://tally.so.evil.example.com/r/abc123',
      'https://nottally.so/r/abc123',
      'not-a-url',
    ];
    for (const bad of rejectedUrls) {
      expect(validateTallySupportFormUrl(bad)).toBeNull();
      expect(validateClientTallySupportUrl(bad)).toBeNull();
    }

    expect(resolveSupportWidgetConfig('')).toEqual({
      ok: true,
      configured: false,
      status: 'unconfigured',
      formUrl: null,
    });
    expect(resolveSupportWidgetConfig('https://evil.example.com/r/123')).toEqual({
      ok: true,
      configured: false,
      status: 'invalid',
      formUrl: null,
    });
    expect(resolveSupportWidgetConfig(validUrl)).toEqual({
      ok: true,
      configured: true,
      status: 'ready',
      formUrl: validUrl,
    });
  });

  it('prefills ONLY editable customer_name and customer_email via URLSearchParams without leaking extra fields', () => {
    const result = buildClientTallyPrefillUrl({
      baseUrl: 'https://tally.so/embed/form99?hideTitle=1#support',
      customerName: 'Aarav Sharma & Co',
      customerEmail: 'aarav+support@acme.in',
    });

    expect(result).toBeTruthy();
    const parsed = new URL(result!);
    expect(parsed.origin + parsed.pathname).toBe('https://tally.so/embed/form99');
    expect(parsed.hash).toBe('#support');
    expect(Array.from(parsed.searchParams.keys()).sort()).toEqual([
      'customer_email',
      'customer_name',
      'hideTitle',
    ]);
    expect(parsed.searchParams.get('hideTitle')).toBe('1');
    expect(parsed.searchParams.get('customer_name')).toBe('Aarav Sharma & Co');
    expect(parsed.searchParams.get('customer_email')).toBe('aarav+support@acme.in');

    // Rejects invalid base URLs safely
    expect(
      buildClientTallyPrefillUrl({
        baseUrl: 'https://evil.example.com/r/phish',
        customerName: 'Test',
        customerEmail: 'test@acme.in',
      })
    ).toBeNull();
  });

  it('enforces auth, active status, env-only resolution, and minimal response payload on GET /api/config/support-widget', async () => {
    const tallyConfigStore = createTallyConfigStore({ useFirestore: false, storeFilePath: null });
    await tallyConfigStore.saveOverride({
      tallySupportFormUrl: 'https://tally.so/r/adminOverrideShouldBeIgnored',
      tallyContactFormUrl: 'https://tally.so/r/contactShouldNotLeak',
      nameFieldKey: 'custom_name',
      emailFieldKey: 'custom_email',
      embedHeightPx: 500,
      updatedAt: new Date().toISOString(),
      updatedByEmail: 'admin@example.com',
    });

    const app = await createApp({
      enableVite: false,
      tallyConfigStore,
      tallyConfig: {
        supportFormUrl: 'https://tally.so/embed/envOnlyForm?alignLeft=1',
        contactFormUrl: 'https://tally.so/embed/envContactSecret',
        webhookSecret: 'super-secret-webhook-never-returned',
        appVersion: '9.9.9',
      },
      verifyMasterToken: createMockTokenVerifier(),
    });

    // Missing token -> 401
    await request(app).get('/api/config/support-widget').expect(401);

    // Invalid/expired token -> 401
    await request(app)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer expired-token')
      .expect(401);

    // Suspended account -> 403
    await request(app)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer suspended-user')
      .expect(403);

    // Authenticated active user -> minimal env-only payload, ignores Master Admin override
    const okRes = await request(app)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer valid-user-1')
      .expect(200);

    expect(okRes.headers['cache-control']).toContain('no-store');
    expect(okRes.body).toEqual({
      ok: true,
      configured: true,
      status: 'ready',
      formUrl: 'https://tally.so/embed/envOnlyForm?alignLeft=1',
    });
    const rawJson = JSON.stringify(okRes.body);
    expect(rawJson).not.toContain('adminOverrideShouldBeIgnored');
    expect(rawJson).not.toContain('envContactSecret');
    expect(rawJson).not.toContain('super-secret-webhook-never-returned');
    expect(rawJson).not.toContain('9.9.9');
  });

  it('returns controlled unconfigured and invalid states when env var is missing or disallowed', async () => {
    const unconfiguredApp = await createApp({
      enableVite: false,
      tallyConfig: { supportFormUrl: '' },
      verifyMasterToken: createMockTokenVerifier(),
    });
    const uncfgRes = await request(unconfiguredApp)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer valid-user-1')
      .expect(200);
    expect(uncfgRes.body).toEqual({
      ok: true,
      configured: false,
      status: 'unconfigured',
      formUrl: null,
    });

    const invalidApp = await createApp({
      enableVite: false,
      tallyConfig: { supportFormUrl: 'https://evil.example.com/r/not-tally' },
      verifyMasterToken: createMockTokenVerifier(),
    });
    const invRes = await request(invalidApp)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer valid-user-1')
      .expect(200);
    expect(invRes.body).toEqual({
      ok: true,
      configured: false,
      status: 'invalid',
      formUrl: null,
    });
  });

  it('applies per-UID and per-IP rate limiting independently on GET /api/config/support-widget', async () => {
    // 1. Per-UID limit: user 1 hits 429 on 3rd call, user 2 still gets 200
    const uidTestApp = await createApp({
      enableVite: false,
      tallyConfig: { supportFormUrl: 'https://tally.so/r/rateTest' },
      verifyMasterToken: createMockTokenVerifier(),
      supportWidgetIpRateLimiter: createRateLimiter({
        namespace: 'test-sw-ip-open',
        windowMs: 60_000,
        maxRequests: 100,
      }),
      supportWidgetUidRateLimiter: createRateLimiter({
        namespace: 'test-sw-uid-tight',
        windowMs: 60_000,
        maxRequests: 2,
      }),
    });

    await request(uidTestApp)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer valid-user-1')
      .expect(200);
    await request(uidTestApp)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer valid-user-1')
      .expect(200);
    await request(uidTestApp)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer valid-user-1')
      .expect(429);

    // Separate UID is unaffected
    await request(uidTestApp)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer valid-user-2')
      .expect(200);

    // 2. Per-IP limit: 3rd request from same IP hits 429 even across different tokens
    const ipTestApp = await createApp({
      enableVite: false,
      tallyConfig: { supportFormUrl: 'https://tally.so/r/rateTest' },
      verifyMasterToken: createMockTokenVerifier(),
      supportWidgetIpRateLimiter: createRateLimiter({
        namespace: 'test-sw-ip-tight',
        windowMs: 60_000,
        maxRequests: 2,
      }),
      supportWidgetUidRateLimiter: createRateLimiter({
        namespace: 'test-sw-uid-open',
        windowMs: 60_000,
        maxRequests: 100,
      }),
    });

    await request(ipTestApp)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer valid-user-1')
      .expect(200);
    await request(ipTestApp)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer valid-user-2')
      .expect(200);
    await request(ipTestApp)
      .get('/api/config/support-widget')
      .set('Authorization', 'Bearer valid-user-2')
      .expect(429);
  });
});
