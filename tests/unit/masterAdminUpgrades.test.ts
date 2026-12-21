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
  LEGACY_WORKSPACE_FILE_NAME,
  createLocalFolderStorageProvider,
  createUnconfiguredStorageProvider,
} from '../../src/lib/storageProviders';
import {
  OUTREACH_CATEGORIES,
  OUTREACH_TEMPLATES,
  interpolateOutreachText,
} from '../../src/lib/outreachTemplates';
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
    expect(DRIVE_WORKSPACE_FILE_NAME).toBe('veylo-crm-data.json');
    expect(LEGACY_WORKSPACE_FILE_NAME).toBe('veylo_workspace.json');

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

  it('classifies +30d Admin Giveaways as monthly and +365d/+730d Admin Giveaways as multi_year', () => {
    const now = new Date('2026-12-10T00:00:00.000Z');
    const bugBounty30d: RawEntitlementInput = {
      entitlementId: 'ent_bug_bounty_30',
      paymentId: 'bug_bounty_1',
      kind: 'admin_grant',
      planKey: 'team',
      seats: 10,
      durationDays: 30,
      startsAt: now,
      expiresAt: new Date(now.getTime() + 30 * 86_400_000),
      status: 'active',
      amountCents: 0,
      reason: 'Bug Bounty +30d reward',
      createdAt: now,
    };
    const gift365d: RawEntitlementInput = {
      entitlementId: 'ent_gift_365',
      paymentId: 'admin_grant_365',
      kind: 'admin_grant',
      planKey: 'starter',
      seats: 3,
      durationDays: 365,
      startsAt: new Date(now.getTime() + 30 * 86_400_000),
      expiresAt: new Date(now.getTime() + 395 * 86_400_000),
      status: 'scheduled',
      amountCents: 0,
      reason: '1-Year Courtesy Gift',
      createdAt: new Date(now.getTime() + 1000),
    };

    const built30 = buildMasterWorkspaceCategoryAndLines({
      rawEntitlements: [bugBounty30d],
      now,
    });
    expect(built30.categoryFlags).toMatchObject({
      hasMonthlyPass: true,
      hasMultiYearPass: false,
      hasFreeGiveaway: true,
    });

    const builtBoth = buildMasterWorkspaceCategoryAndLines({
      rawEntitlements: [bugBounty30d, gift365d],
      now,
    });
    expect(builtBoth.categoryFlags).toMatchObject({
      hasMonthlyPass: true,
      hasMultiYearPass: true,
      hasFreeGiveaway: true,
    });
    expect(builtBoth.entitlementLines.find((l) => l.entitlementId === 'ent_bug_bounty_30')?.billingCategory).toBe('monthly');
    expect(builtBoth.entitlementLines.find((l) => l.entitlementId === 'ent_gift_365')?.billingCategory).toBe('multi_year');

    const summary = computeMasterDirectorySummary([
      makeUserRow({
        uid: 'u_bounty',
        workspaceId: 'ws_bounty',
        planId: 'team',
        effectiveStatus: 'active',
        isPlanActive: true,
        workspaceCategoryFlags: built30.categoryFlags,
        entitlementLines: built30.entitlementLines,
      }),
    ]);
    expect(summary.subscriberPackCounts?.monthly30d).toBe(1);
    expect(summary.subscriberPackCounts?.freeGiveaways).toBe(1);
    expect(summary.subscriberPackCounts?.team).toBe(0);
  });

  it('separates subscriptionPasses from extraSeatAddons and produces newest-first chronological lifecycleTimeline events', () => {
    const now = new Date('2026-12-15T12:00:00.000Z');
    const rawEntitlements: RawEntitlementInput[] = [
      {
        entitlementId: 'ent_pass_overridden',
        paymentId: 'pay_old_1',
        kind: 'pass',
        planKey: 'custom',
        billingCategory: 'monthly',
        seats: 5,
        durationDays: 30,
        startsAt: new Date('2026-12-01T08:00:00.000Z'),
        expiresAt: new Date('2026-12-31T08:00:00.000Z'),
        status: 'overridden',
        overriddenAt: new Date('2026-12-05T10:00:00.000Z'),
        amountCents: 900,
        createdAt: new Date('2026-12-01T08:00:00.000Z'),
      },
      {
        entitlementId: 'ent_pass_active',
        paymentId: 'pay_starter_1',
        kind: 'pass',
        planKey: 'starter',
        billingCategory: 'multi_year',
        seats: 3,
        durationDays: 365,
        startsAt: new Date('2026-12-05T10:00:00.000Z'),
        expiresAt: new Date('2027-12-05T10:00:00.000Z'),
        status: 'active',
        amountCents: 3900,
        createdAt: new Date('2026-12-05T10:00:00.000Z'),
      },
      {
        entitlementId: 'ent_seat_addon_1',
        paymentId: 'pay_seats_20',
        kind: 'extra_seats',
        planKey: 'starter',
        billingCategory: 'multi_year',
        seats: 20,
        durationDays: 365,
        startsAt: new Date('2026-12-05T10:00:00.000Z'),
        expiresAt: new Date('2027-12-05T10:00:00.000Z'),
        linkedPassEntitlementId: 'ent_pass_active',
        status: 'active',
        amountCents: 1800,
        createdAt: new Date('2026-12-06T09:15:00.000Z'),
      },
      {
        entitlementId: 'ent_queued_gift',
        paymentId: 'admin_grant_99',
        kind: 'admin_grant',
        planKey: 'team',
        billingCategory: 'multi_year',
        seats: 10,
        durationDays: 730,
        startsAt: new Date('2027-12-05T10:00:00.000Z'),
        expiresAt: new Date('2029-12-04T10:00:00.000Z'),
        status: 'scheduled',
        amountCents: 0,
        reason: 'Partner giveaway',
        createdAt: new Date('2026-12-10T14:30:00.000Z'),
      },
      {
        entitlementId: 'ent_cancelled_queued',
        paymentId: 'pay_cancelled_2',
        kind: 'pass',
        planKey: 'growth',
        billingCategory: 'multi_year',
        seats: 20,
        durationDays: 730,
        startsAt: new Date('2029-12-04T10:00:00.000Z'),
        expiresAt: new Date('2031-12-04T10:00:00.000Z'),
        status: 'cancelled',
        updatedAt: new Date('2026-12-12T16:45:00.000Z'),
        amountCents: 14900,
        createdAt: new Date('2026-12-11T11:00:00.000Z'),
      },
    ];

    const built = buildMasterWorkspaceCategoryAndLines({
      rawEntitlements,
      now,
    });

    expect(built.subscriptionPasses.map((p) => p.entitlementId)).toEqual([
      'ent_pass_active',
      'ent_queued_gift',
      'ent_pass_overridden',
      'ent_cancelled_queued',
    ]);
    expect(built.extraSeatAddons.map((a) => a.entitlementId)).toEqual(['ent_seat_addon_1']);
    expect(built.activePassesCount).toBe(1);
    expect(built.queuedPassesCount).toBe(1);
    expect(built.activeExtraSeatsCount).toBe(20);

    // Ensure lifecycleTimeline is sorted newest-first and includes both initial and transition events
    const timestamps = built.lifecycleTimeline.map((e) => new Date(e.timestampIso).getTime());
    for (let i = 1; i < timestamps.length; i += 1) {
      expect(Number.isFinite(timestamps[i - 1])).toBe(true);
      expect(timestamps[i - 1]).toBeGreaterThanOrEqual(timestamps[i]);
    }
    expect(built.lifecycleTimeline.map((e) => e.eventType)).toEqual(
      expect.arrayContaining([
        'pass_cancelled',
        'giveaway_granted',
        'extra_seats_purchased',
        'plan_overridden',
        'pass_purchased',
      ])
    );
  });

  it('provides categorized B2B outreach templates and interpolates CRM contact merge variables cleanly', () => {
    expect(OUTREACH_CATEGORIES.map((c) => c.id)).toEqual([
      'all',
      'cold_email',
      'linkedin_dm',
      'follow_up',
      'proposal_quote',
    ]);
    expect(OUTREACH_TEMPLATES.length).toBeGreaterThanOrEqual(12);

    const connectionTpl = OUTREACH_TEMPLATES.find((t) => t.id === 'linkedin-connection-note');
    expect(connectionTpl?.charLimit).toBe(300);

    const rendered = interpolateOutreachText(connectionTpl!.body, {
      firstName: 'Maya',
      company: 'Northstar Logistics',
      painPoint: 'manual pipeline follow-ups',
      senderName: 'Alex',
      bookingLink: 'https://calendar.app.google/alex-15min',
      prospectEmail: 'maya@northstar.io',
    });

    expect(rendered).toContain('Maya');
    expect(rendered).toContain('Northstar Logistics');
    expect(rendered.length).toBeLessThanOrEqual(300);
  });
});
