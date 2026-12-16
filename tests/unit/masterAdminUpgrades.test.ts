import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { getClientPlanCatalog, RawEntitlementInput } from '../../src/lib/billingPlans';
import {
  MasterUserDirectoryRow,
  buildMasterWorkspaceCategoryAndLines,
  computeMasterDirectorySummary,
} from '../../src/lib/masterAdminUsers';
import {
  DRIVE_FOLDER_NAME,
  DRIVE_WORKSPACE_FILE_NAME,
  createLocalFolderStorageProvider,
  createUnconfiguredStorageProvider,
} from '../../src/lib/storageProviders';
import { generateTotpCode } from '../../src/lib/totp';

function makeUserRow(overrides: Partial<MasterUserDirectoryRow>): MasterUserDirectoryRow {
  return {
    uid: 'u_1',
    email: 'owner@example.com',
    displayName: 'Owner',
    authDisabled: false,
    emailVerified: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    lastSignInAt: '2026-12-10T00:00:00.000Z',
    lastActiveAt: '2026-12-10T00:00:00.000Z',
    hasWorkspace: true,
    workspaceId: 'ws_1',
    workspaceName: 'Veylo Business CRM',
    membershipRole: 'company_admin',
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
    ...overrides,
  };
}

describe('Veylo 7-Upgrade Guarantees', () => {
  it('separates Auth logins from BYOS storage, defaults to unconfigured none, and uses Veylo folder/file names', () => {
    expect(DRIVE_FOLDER_NAME).toBe('Veylo_CRM_Data');
    expect(DRIVE_WORKSPACE_FILE_NAME).toBe('veylo_workspace.json');

    const unconfigured = createUnconfiguredStorageProvider();
    expect(unconfigured.id).toBe('none');
    expect(unconfigured.isConnected()).toBe(false);
    expect(unconfigured.getSyncStatus()).toBe('idle');

    // Local folder provider stays disconnected until explicitly connected in BYOS settings
    const localFolder = createLocalFolderStorageProvider();
    expect(localFolder.isConnected()).toBe(false);
  });

  it('computes total verified accounts across all dates separately from rolling 7-day verified count and Not Connected BYOS count', () => {
    const nowMs = new Date('2026-12-15T12:00:00.000Z').getTime();
    const rows: MasterUserDirectoryRow[] = [
      // Verified on Dec 5 (> 7 days before Dec 15) with NO BYOS connected
      makeUserRow({
        uid: 'u_dec5',
        workspaceId: 'ws_dec5',
        emailVerified: true,
        createdAt: '2026-12-05T10:00:00.000Z',
        storageProvider: 'google-drive',
        storageConnected: false,
      }),
      // Verified on Dec 12 (within 7 days) with OneDrive explicitly connected
      makeUserRow({
        uid: 'u_dec12',
        workspaceId: 'ws_dec12',
        emailVerified: true,
        createdAt: '2026-12-12T10:00:00.000Z',
        storageProvider: 'onedrive',
        storageConnected: true,
        planId: 'custom',
        effectiveStatus: 'active',
        isPlanActive: true,
        baseSeats: 5,
        totalAllowedStaff: 5,
        daysRemaining: 28,
      }),
      // Unverified account
      makeUserRow({
        uid: 'u_unverified',
        workspaceId: 'ws_unverified',
        emailVerified: false,
        createdAt: '2026-12-14T10:00:00.000Z',
        storageProvider: 'none',
        storageConnected: false,
      }),
    ];

    const summary = computeMasterDirectorySummary(rows, nowMs);
    expect(summary.totalUsers).toBe(3);
    expect(summary.verifiedTotal).toBe(2);
    expect(summary.verified7d).toBe(1);
    expect(summary.storageBreakdown).toEqual({
      notConnected: 2,
      googleDrive: 0,
      oneDrive: 1,
      dropbox: 0,
      localFolder: 0,
    });
    expect(summary.subscriberPackCounts).toEqual({
      monthly30d: 1,
      starter: 0,
      team: 0,
      growth: 0,
      enterprise: 0,
      freeGiveaways: 0,
    });
  });

  it('configures custom 30-Day Pass tier for a full 30 days rather than 7 days', () => {
    const { plans } = getClientPlanCatalog({});
    const customTier = plans.find((p) => p.id === 'custom');
    expect(customTier?.name).toBe('30-Day Pass');
    expect(customTier?.durationDays).toBe(30);
  });

  it('builds workspace category filter flags and orders active/queued entitlements ahead of historical ones', () => {
    const now = new Date('2026-12-10T00:00:00.000Z');
    const rawEntitlements: RawEntitlementInput[] = [
      {
        entitlementId: 'ent_hist_refunded',
        paymentId: 'pay_refunded',
        kind: 'pass',
        planKey: 'starter',
        billingCategory: 'multi_year',
        seats: 3,
        durationDays: 365,
        startsAt: new Date('2026-12-01T00:00:00.000Z'),
        expiresAt: new Date('2027-12-01T00:00:00.000Z'),
        status: 'refunded',
        refundedAt: new Date('2026-12-02T00:00:00.000Z'),
        amountCents: 3900,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
      },
      {
        entitlementId: 'ent_active_monthly',
        paymentId: 'pay_m1',
        kind: 'pass',
        planKey: 'custom',
        billingCategory: 'monthly',
        seats: 5,
        durationDays: 30,
        startsAt: new Date('2026-12-05T00:00:00.000Z'),
        expiresAt: new Date('2027-01-04T00:00:00.000Z'),
        status: 'active',
        amountCents: 900,
        createdAt: new Date('2026-12-05T00:00:00.000Z'),
      },
      {
        entitlementId: 'ent_extra_monthly',
        paymentId: 'pay_seat_1',
        kind: 'extra_seats',
        planKey: 'custom',
        billingCategory: 'monthly',
        seats: 5,
        durationDays: 30,
        startsAt: new Date('2026-12-05T00:00:00.000Z'),
        expiresAt: new Date('2027-01-04T00:00:00.000Z'),
        linkedPassEntitlementId: 'ent_active_monthly',
        status: 'active',
        amountCents: 350,
        createdAt: new Date('2026-12-06T00:00:00.000Z'),
      },
      {
        entitlementId: 'ent_queued_giveaway',
        paymentId: 'admin_grant_123',
        kind: 'admin_grant',
        planKey: 'team',
        billingCategory: 'multi_year',
        seats: 10,
        durationDays: 730,
        startsAt: new Date('2027-01-04T00:00:00.000Z'),
        expiresAt: new Date('2029-01-03T00:00:00.000Z'),
        status: 'scheduled',
        amountCents: 0,
        reason: 'VIP courtesy pass',
        createdAt: new Date('2026-12-07T00:00:00.000Z'),
      },
    ];

    const built = buildMasterWorkspaceCategoryAndLines({
      rawEntitlements,
      now,
    });

    expect(built.categoryFlags).toEqual({
      hasMonthlyPass: true,
      hasMultiYearPass: true,
      hasExtraSeats: true,
      hasFreeGiveaway: true,
    });
    expect(built.entitlementLines.map((l) => [l.entitlementId, l.status])).toEqual([
      ['ent_extra_monthly', 'active'],
      ['ent_active_monthly', 'active'],
      ['ent_queued_giveaway', 'scheduled'],
      ['ent_hist_refunded', 'refunded'],
    ]);
    expect(built.entitlementLines[2]).toMatchObject({
      origin: 'giveaway',
      amountCents: 0,
      reason: 'VIP courtesy pass',
    });
  });

  it('publishes and serves active Master Console announcements to /api/system/announcements', async () => {
    const totpSecret = 'JBSWY3DPEHPK3PXP';
    const sessionSecret = 'test-master-session-secret-32-bytes-min';
    const app = await createApp({
      enableVite: false,
      masterTotpSecret: totpSecret,
      masterSessionSecret: sessionSecret,
      verifyMasterToken: async (tok) =>
        tok === 'master-valid'
          ? {
              uid: 'master_1',
              email: 'alanricky111@gmail.com',
              emailVerified: true,
              admin: true,
            }
          : null,
    });

    const code = generateTotpCode(totpSecret, Date.now());
    const verifyRes = await request(app)
      .post('/api/master/verify-2fa')
      .set('Authorization', 'Bearer master-valid')
      .send({ totpCode: code })
      .expect(200);
    const cookie = verifyRes.headers['set-cookie']?.[0] || '';

    const created = await request(app)
      .post('/api/master/announcements')
      .set('Cookie', cookie)
      .send({
        id: 'notice_test_1',
        title: 'Scheduled Cloud Sync Maintenance',
        message: 'Google Drive sync remains operational with zero downtime.',
        severity: 'warning',
        active: true,
      })
      .expect(201);
    expect(created.body.ok).toBe(true);

    const publicFeed = await request(app).get('/api/system/announcements').expect(200);
    expect(publicFeed.body.announcements).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'notice_test_1',
          title: 'Scheduled Cloud Sync Maintenance',
          severity: 'warning',
          active: true,
        }),
      ])
    );

    await request(app)
      .delete('/api/master/announcements/notice_test_1')
      .set('Cookie', cookie)
      .expect(200);
  });
});
