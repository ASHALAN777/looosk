import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import {
  MasterAdminDirectoryService,
  MasterUserDirectoryRow,
  computeMasterDirectorySummary,
} from '../../src/lib/masterAdminUsers';
import { createRateLimiter } from '../../src/lib/rateLimiter';
import { generateTotpCode } from '../../src/lib/totp';

const TEST_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
const TEST_SESSION_SECRET = 'test-master-session-secret-32-bytes-min';

function createMockTokenVerifier() {
  return async (token: string) => {
    if (token === 'master-valid') {
      return {
        uid: 'master_uid_1',
        email: 'alanricky111@gmail.com',
        emailVerified: true,
        admin: true,
      };
    }
    if (token === 'admin-staff') {
      return {
        uid: 'staff_admin_1',
        email: 'ops@kestrel.test',
        emailVerified: true,
        admin: false,
      };
    }
    if (token === 'customer-valid') {
      return {
        uid: 'cust_1',
        email: 'customer@acme.com',
        emailVerified: true,
        admin: false,
      };
    }
    return null;
  };
}

function createInMemoryDirectoryService(): {
  service: MasterAdminDirectoryService;
  users: MasterUserDirectoryRow[];
  actionsExecuted: Array<{ workspaceId: string; action: string; actorUid: string }>;
} {
  const users: MasterUserDirectoryRow[] = [
    {
      uid: 'cust_1',
      email: 'alice@acme.com',
      displayName: 'Alice Founder',
      authDisabled: false,
      emailVerified: true,
      createdAt: '2026-01-10T00:00:00.000Z',
      lastSignInAt: '2026-12-01T00:00:00.000Z',
      lastActiveAt: '2026-12-01T00:00:00.000Z',
      hasWorkspace: true,
      workspaceId: 'ws_acme',
      workspaceName: 'Acme Corp',
      membershipRole: 'company_admin',
      planId: 'starter',
      planName: 'Starter Pass',
      effectiveStatus: 'active',
      rawStatus: 'active',
      suspended: false,
      isPlanActive: true,
      licenseExpiresAt: new Date(Date.now() + 4 * 86_400_000).toISOString(),
      daysRemaining: 4,
      activatedAt: '2026-01-11T00:00:00.000Z',
      baseSeats: 3,
      extraSeats: 0,
      totalAllowedStaff: 3,
      activeStaffCount: 1,
      pendingInvitesCount: 0,
      remainingInviteSlots: 2,
      storageProvider: 'none',
      storageConnected: false,
    },
    {
      uid: 'auth_only_1',
      email: 'newsignup@example.com',
      displayName: 'New Signup',
      authDisabled: false,
      emailVerified: false,
      createdAt: '2026-12-10T00:00:00.000Z',
      lastSignInAt: null,
      lastActiveAt: '2026-12-10T00:00:00.000Z',
      hasWorkspace: false,
      workspaceId: null,
      workspaceName: null,
      membershipRole: 'none',
      planId: 'unactivated',
      planName: 'Unactivated',
      effectiveStatus: 'unactivated',
      rawStatus: 'unactivated',
      suspended: false,
      isPlanActive: false,
      licenseExpiresAt: null,
      daysRemaining: null,
      activatedAt: null,
      baseSeats: 0,
      extraSeats: 0,
      totalAllowedStaff: 0,
      activeStaffCount: 0,
      pendingInvitesCount: 0,
      remainingInviteSlots: 0,
      storageProvider: 'none',
      storageConnected: false,
    },
  ];
  const actionsExecuted: Array<{ workspaceId: string; action: string; actorUid: string }> = [];

  const service: MasterAdminDirectoryService = {
    async listUsers() {
      return {
        users,
        summary: computeMasterDirectorySummary(users),
      };
    },
    async executePlanAction({ workspaceId, actorUid, payload }) {
      const target = users.find((u) => u.workspaceId === workspaceId || u.uid === workspaceId);
      if (!target) {
        throw new Error('User not found');
      }
      if (
        (payload.action === 'suspend_auth' || payload.action === 'reactivate_auth') &&
        target.uid === actorUid
      ) {
        const { BillingHttpError } = await import('../../src/lib/dodoBilling');
        throw new BillingHttpError(400, 'Cannot suspend your own Auth account.');
      }
      actionsExecuted.push({ workspaceId, action: payload.action, actorUid });

      if (payload.action === 'add_days') {
        const days = payload.durationDays ?? 30;
        const nextExp = new Date(Date.now() + days * 86_400_000);
        target.licenseExpiresAt = nextExp.toISOString();
        target.daysRemaining = days;
        target.effectiveStatus = 'active';
        target.isPlanActive = true;
      } else if (payload.action === 'grant_plan') {
        target.planId = payload.tier || 'team';
        target.planName = payload.tier === 'enterprise' ? 'Enterprise Pass' : 'Small Team Pass';
        target.baseSeats = payload.baseSeats ?? 10;
        target.extraSeats = payload.extraSeats ?? 0;
        target.totalAllowedStaff = target.baseSeats + target.extraSeats;
        target.effectiveStatus = 'active';
        target.isPlanActive = true;
      } else if (payload.action === 'revoke_plan') {
        target.effectiveStatus = 'suspended';
        target.isPlanActive = false;
      } else if (payload.action === 'reactivate_plan') {
        target.effectiveStatus = 'active';
        target.isPlanActive = true;
      } else if (payload.action === 'suspend_auth') {
        target.authDisabled = true;
        target.suspended = true;
      } else if (payload.action === 'reactivate_auth') {
        target.authDisabled = false;
        target.suspended = false;
      }

      return {
        workspaceId,
        ownerUid: target.uid,
        action: payload.action,
        planId: target.planId,
        licenseStatus: target.effectiveStatus,
        suspended: target.suspended,
        authDisabled: target.authDisabled,
        baseSeats: target.baseSeats,
        extraSeats: target.extraSeats,
        licenseExpiresAt: target.licenseExpiresAt,
      };
    },
  };

  return { service, users, actionsExecuted };
}

describe('Master Admin Subdomain Zero-Trust Routing, TOTP 2FA Gate & User/Plan Control Center', () => {
  it('routes masteradmin subdomain strictly, returns 404 on / without 2FA cookie, and rejects ?masteradmin=1 on app domain', async () => {
    const app = await createApp({
      enableVite: false,
      masterTotpSecret: TEST_TOTP_SECRET,
      masterSessionSecret: TEST_SESSION_SECRET,
      verifyMasterToken: createMockTokenVerifier(),
    });

    // Legacy admin URLs strictly return 404 on every host
    await request(app).get('/admin').expect(404);
    await request(app).get('/admin.html').expect(404);
    await request(app).get('/kestrel-ops-9x4m7q').expect(404);
    await request(app)
      .get('/kestrel-ops-9x4m7q')
      .set('Host', 'app.veylocrm.com')
      .expect(404);

    // Master Admin subdomain: / returns strict 404 without verified 2FA cookie; /login serves HTML
    await request(app)
      .get('/')
      .set('Host', 'masteradmin.veylocrm.com')
      .expect(404);

    const loginSubdomainRes = await request(app)
      .get('/login')
      .set('Host', 'masteradmin.veylocrm.com')
      .expect(200);
    expect(loginSubdomainRes.text).toContain('Veylo');

    // Preview host with ?masteradmin=1 follows identical gate: / -> 404, /login -> 200
    await request(app)
      .get('/?masteradmin=1')
      .set('Host', 'ais-dev-preview.asia-east1.run.app')
      .expect(404);

    const previewLoginRes = await request(app)
      .get('/login?masteradmin=1')
      .set('Host', 'ais-dev-preview.asia-east1.run.app')
      .expect(200);
    expect(previewLoginRes.text).toContain('Veylo');

    // Customer production host NEVER activates Master Admin via ?masteradmin=1
    await request(app)
      .get('/login?masteradmin=1')
      .set('Host', 'app.veylocrm.com')
      .expect((res) => {
        expect(res.status).not.toBe(200);
      });
  });

  it('enforces TOTP 2FA setup/verification, single-use replay protection, and 5-attempt lockout on /api/master/*', async () => {
    const { service } = createInMemoryDirectoryService();
    const tight2faLimiter = createRateLimiter({
      namespace: 'test-2fa-lockout',
      windowMs: 60_000,
      maxRequests: 5,
    });

    // 1. Bootstrap mode (MASTER_TOTP_SECRET unset) returns QR & suggestedSecret + session fallback flag
    const bootstrapApp = await createApp({
      enableVite: false,
      masterTotpSecret: '',
      masterSessionSecret: TEST_SESSION_SECRET,
      verifyMasterToken: createMockTokenVerifier(),
      masterDirectoryService: service,
    });

    await request(bootstrapApp)
      .get('/api/master/2fa-setup')
      .set('Authorization', 'Bearer admin-staff')
      .expect(404);

    const setupBootstrapRes = await request(bootstrapApp)
      .get('/api/master/2fa-setup')
      .set('Authorization', 'Bearer master-valid')
      .expect(200);
    expect(setupBootstrapRes.body.configured).toBe(false);
    expect(setupBootstrapRes.body.fallbackAllowed).toBe(true);
    expect(setupBootstrapRes.body.suggestedSecret).toMatch(/^[A-Z2-7]+$/);
    expect(setupBootstrapRes.body.qrDataUrl).toContain('data:image/png;base64,');

    // 2. Strict mode (MASTER_TOTP_SECRET configured) never leaks secret
    const app = await createApp({
      enableVite: false,
      masterTotpSecret: TEST_TOTP_SECRET,
      masterSessionSecret: TEST_SESSION_SECRET,
      verifyMasterToken: createMockTokenVerifier(),
      masterDirectoryService: service,
      master2faRateLimiter: tight2faLimiter,
    });

    const strictSetupRes = await request(app)
      .get('/api/master/2fa-setup')
      .set('Authorization', 'Bearer master-valid')
      .expect(200);
    expect(strictSetupRes.body).toEqual({ configured: true, fallbackAllowed: false });
    expect(strictSetupRes.body.suggestedSecret).toBeUndefined();

    // Legacy /api/master/session is permanently gated by TOTP
    const legacySession = await request(app)
      .post('/api/master/session')
      .set('Authorization', 'Bearer master-valid')
      .send({})
      .expect(403);
    expect(legacySession.body.code).toBe('TOTP_REQUIRED');

    // Accessing /api/master/users without 2FA cookie yields 401 TOTP_REQUIRED
    const unverifiedUsers = await request(app)
      .get('/api/master/users')
      .set('Authorization', 'Bearer master-valid')
      .expect(401);
    expect(unverifiedUsers.body.code).toBe('TOTP_REQUIRED');

    // Valid TOTP succeeds and issues HttpOnly cookie
    const nowMs = Date.now();
    const loginTotp = generateTotpCode(TEST_TOTP_SECRET, nowMs);
    const verifyRes = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-valid')
      .send({ totpCode: loginTotp })
      .expect(200);
    expect(verifyRes.body).toEqual({ ok: true, role: 'master_admin', twoFactorVerified: true });
    const masterCookie = verifyRes.headers['set-cookie']?.[0] || '';
    expect(masterCookie).toContain('kestrel_master_session=');
    expect(masterCookie).toContain('HttpOnly');

    // Replaying the exact same TOTP code fails (attempt #1 recorded)
    await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-valid')
      .send({ totpCode: loginTotp })
      .expect(401);

    // Master Admin subdomain / now serves 200 with verified 2FA cookie
    await request(app)
      .get('/')
      .set('Host', 'masteradmin.veylocrm.com')
      .set('Cookie', masterCookie)
      .expect(200);

    // Next 4 wrong TOTP attempts hit 5 total failures, triggering 429 lockout on the 6th
    for (let i = 0; i < 4; i += 1) {
      await request(app)
        .post('/api/master/verify-2fa')
        .set('Authorization', 'Bearer master-valid')
        .send({ totpCode: '000000' })
        .expect(401);
    }

    const lockedRes = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-valid')
      .send({ totpCode: '000000' })
      .expect(429);
    expect(lockedRes.headers['retry-after']).toBeDefined();
  });

  it('lists merged users/workspaces and requires fresh TOTP 2FA on every plan lifecycle action', async () => {
    const { service, users, actionsExecuted } = createInMemoryDirectoryService();
    const app = await createApp({
      enableVite: false,
      masterTotpSecret: TEST_TOTP_SECRET,
      masterSessionSecret: TEST_SESSION_SECRET,
      verifyMasterToken: createMockTokenVerifier(),
      masterDirectoryService: service,
    });

    const nowMs = Date.now();
    // Use previous step for login so current & next step codes are distinct for plan action
    const loginCode = generateTotpCode(TEST_TOTP_SECRET, nowMs - 30_000);
    const loginRes = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-valid')
      .send({ totpCode: loginCode })
      .expect(200);
    const cookie = loginRes.headers['set-cookie']?.[0] || '';

    const dirRes = await request(app)
      .get('/api/master/users')
      .set('Cookie', cookie)
      .set('Authorization', 'Bearer master-valid')
      .expect(200);
    expect(dirRes.body.users).toHaveLength(2);
    expect(dirRes.body.summary).toMatchObject({
      totalUsers: 2,
      activePaidWorkspaces: 1,
      expiringSoonWorkspaces: 1,
      totalSeatsAllocated: 3,
    });

    // Missing or invalid fresh TOTP on plan-action returns 401
    await request(app)
      .post('/api/master/workspaces/ws_acme/plan-action')
      .set('Cookie', cookie)
      .send({ action: 'add_days', durationDays: 30, totpCode: '000000' })
      .expect(401);

    // Valid current-step TOTP executes add_days
    const actionCode1 = generateTotpCode(TEST_TOTP_SECRET, nowMs);
    const addDaysRes = await request(app)
      .post('/api/master/workspaces/ws_acme/plan-action')
      .set('Cookie', cookie)
      .send({
        action: 'add_days',
        durationDays: 60,
        reason: 'Manual renewal test',
        totpCode: actionCode1,
      })
      .expect(200);
    expect(addDaysRes.body.ok).toBe(true);
    expect(users[0].daysRemaining).toBe(60);

    // Next-step TOTP executes grant_plan on Auth-only user without workspace yet
    const actionCode2 = generateTotpCode(TEST_TOTP_SECRET, nowMs + 30_000);
    const grantRes = await request(app)
      .post('/api/master/workspaces/auth_only_1/plan-action')
      .set('Cookie', cookie)
      .send({
        action: 'grant_plan',
        tier: 'enterprise',
        baseSeats: 100,
        extraSeats: 20,
        durationDays: 0,
        totpCode: actionCode2,
      })
      .expect(200);
    expect(grantRes.body).toMatchObject({
      ok: true,
      planId: 'enterprise',
      baseSeats: 100,
      extraSeats: 20,
    });
    expect(actionsExecuted).toHaveLength(2);
  });
});
