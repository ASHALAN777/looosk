import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  calculateExtraSeatsBreakdown,
  computeWorkspaceBillingSummary,
  evaluateDowngradeSeatRequirement,
  formatCombinedPlanAndSeatsTotal,
  getClientPlanCatalog,
  getPlanAwareExtraSeatPacks,
  getServerPlanConfig,
  normalizeLegacyOrTierPlan,
  PASS_GRACE_PERIOD_MS,
  RawEntitlementInput,
  recalculateEntitlementsPure,
  resolveEntitlementBillingCategory,
  resolvePlanSeatBillingCycle,
} from '../../src/lib/billingPlans';
import {
  resolveDodoBaseUrl,
  resolvePackUsdCents,
  syncDodoProductPrices,
  verifyStandardWebhookSignature,
} from '../../src/lib/dodoBilling';

describe('billingPlans catalog and owner-excluded billing summaries', () => {
  it('returns 5 default plans with 30-Day Pass first and falls back to default prices when .env price keys are blank or invalid', () => {
    const { plans, extraSeats } = getClientPlanCatalog({});
    expect(plans.map((p) => p.id)).toEqual([
      'custom',
      'starter',
      'team',
      'growth',
      'enterprise',
    ]);
    expect(plans[0]).toMatchObject({
      id: 'custom',
      name: '30-Day Pass',
      price: '9',
      billingLabel: '30 Days (No Auto-Renew)',
      seats: 5,
      durationDays: 30,
    });
    expect(plans[1]).toMatchObject({
      id: 'starter',
      name: 'Starter Pass',
      price: '39',
      billingLabel: '1 Year',
      seats: 3,
      durationDays: 365,
    });
    expect(plans[2]).toMatchObject({
      id: 'team',
      name: 'Small Team Pass',
      price: '79',
      billingLabel: '2 Years',
      seats: 10,
      durationDays: 730,
      popular: true,
    });
    expect(plans[3]).toMatchObject({
      id: 'growth',
      name: 'Growing Company Pass',
      price: '149',
      monthlyEquiv: '$6.21/mo',
      billingLabel: '2 Years',
      seats: 30,
      durationDays: 730,
    });
    expect(plans[4]).toMatchObject({
      id: 'enterprise',
      name: 'Enterprise Pass',
      price: '499',
      monthlyEquiv: '$20.79/mo',
      billingLabel: '2 Years',
      seats: 100,
      durationDays: 730,
    });
    expect(extraSeats).toMatchObject({ count: 5, price: '14.99' });

    const fallbackCatalog = getClientPlanCatalog({
      VITE_PRICE_30_DAY: '',
      VITE_PRICE_STARTER_1Y: '-5',
    });
    expect(fallbackCatalog.plans.map((p) => p.id)).toEqual([
      'custom',
      'starter',
      'team',
      'growth',
      'enterprise',
    ]);
    expect(fallbackCatalog.plans[0].price).toBe('9');
    expect(fallbackCatalog.plans[1].price).toBe('39');
  });

  it('provides plan-aware 30-Day vs Multi-Year extra seat packs (+1/+5/+10) and cycle resolution', () => {
    const pass30d = getPlanAwareExtraSeatPacks('30d', {});
    expect(pass30d.map((p) => ({ count: p.count, price: p.price }))).toEqual([
      { count: 1, price: '1.00' },
      { count: 5, price: '3.50' },
      { count: 10, price: '6.00' },
    ]);

    const multiYear = getPlanAwareExtraSeatPacks('multi-year', {});
    expect(multiYear.map((p) => ({ count: p.count, price: p.price }))).toEqual([
      { count: 1, price: '3.99' },
      { count: 5, price: '14.99' },
      { count: 10, price: '26.99' },
    ]);

    expect(resolvePlanSeatBillingCycle({ id: 'custom', durationDays: 30 })).toBe('30d');
    expect(resolvePlanSeatBillingCycle({ id: 'team', durationDays: 730, expiresAt: null })).toBe(
      'multi-year'
    );
    expect(
      resolvePlanSeatBillingCycle({
        id: 'unactivated',
        expiresAt: new Date('2026-08-01T00:00:00Z'),
      })
    ).toBe('30d');
  });

  it('respects .env dynamic VITE_PRICE_* and tier metadata overrides cleanly', () => {
    const env = {
      VITE_PLAN_TEAM_NAME: 'Growth Pro',
      VITE_PRICE_TEAM_2Y: '99',
      VITE_PLAN_TEAM_SEATS: '15',
      DODO_DAYS_TEAM: '730',
      VITE_PLAN_CUSTOM_NAME: '30-Day Flex',
      VITE_PRICE_30_DAY: '29',
      VITE_PLAN_CUSTOM_BILLING: '30 Days',
      VITE_PLAN_CUSTOM_SEATS: '12',
      DODO_DAYS_CUSTOM: '30',
      DODO_PRODUCT_CUSTOM: 'pdt_custom_123',
      VITE_ADDON_SEATS_COUNT: '10',
      VITE_PRICE_SEAT_MULTI_5: '19.99',
    };

    const { plans, extraSeats } = getClientPlanCatalog(env);
    expect(plans.map((p) => p.id)).toEqual([
      'custom',
      'starter',
      'team',
      'growth',
      'enterprise',
    ]);
    expect(plans[0]).toMatchObject({
      id: 'custom',
      name: '30-Day Flex',
      price: '29',
      billingLabel: '30 Days',
      seats: 12,
      durationDays: 30,
      dodoProductId: 'pdt_custom_123',
    });
    expect(plans[2]).toMatchObject({
      name: 'Growth Pro',
      price: '99',
      seats: 15,
      durationDays: 730,
    });
    expect(extraSeats).toMatchObject({ count: 10, price: '19.99' });
    expect(getServerPlanConfig('custom', env)?.dodoProductId).toBe('pdt_custom_123');
  });

  it('normalizes legacy pro/free tiers cleanly', () => {
    expect(normalizeLegacyOrTierPlan('pro')).toBe('team');
    expect(normalizeLegacyOrTierPlan('free')).toBe('unactivated');
    expect(normalizeLegacyOrTierPlan('growth')).toBe('growth');
    expect(normalizeLegacyOrTierPlan('unknown')).toBe('unactivated');
  });

  it('computes active seat allowance excluding owner, handles timed expiry, and gates 14-day self-serve refund to Multi-Year passes only', () => {
    const now = new Date('2026-06-10T12:00:00Z');
    const activeMultiYearRecent = computeWorkspaceBillingSummary(
      {
        plan: 'team',
        licenseStatus: 'active',
        baseSeats: 10,
        extraSeats: 5,
        licenseExpiresAt: new Date('2028-06-05T12:00:00Z'),
        activatedAt: new Date('2026-06-05T12:00:00Z'),
        lastPaymentId: 'pay_multi_1',
      },
      4,
      2,
      now
    );

    expect(activeMultiYearRecent).toMatchObject({
      planId: 'team',
      planName: 'Small Team Pass',
      effectiveStatus: 'active',
      isPlanActive: true,
      isMultiYearPass: true,
      totalAllowedStaff: 15,
      remainingInviteSlots: 9,
      refundEligible: true,
      refundDaysRemaining: 9,
    });

    const multiYearExpiredRefundWindow = computeWorkspaceBillingSummary(
      {
        plan: 'team',
        licenseStatus: 'active',
        baseSeats: 10,
        extraSeats: 0,
        licenseExpiresAt: new Date('2028-05-01T12:00:00Z'),
        activatedAt: new Date('2026-05-01T12:00:00Z'),
        lastPaymentId: 'pay_multi_old',
      },
      0,
      0,
      now
    );
    expect(multiYearExpiredRefundWindow.refundEligible).toBe(false);

    const thirtyDayPassRecent = computeWorkspaceBillingSummary(
      {
        plan: 'custom',
        licenseStatus: 'active',
        baseSeats: 5,
        extraSeats: 1,
        licenseExpiresAt: new Date('2026-07-05T12:00:00Z'),
        activatedAt: new Date('2026-06-05T12:00:00Z'),
        lastPaymentId: 'pay_30d_1',
      },
      0,
      0,
      now
    );
    expect(thirtyDayPassRecent.isMultiYearPass).toBe(false);
    expect(thirtyDayPassRecent.refundEligible).toBe(false);
    expect(thirtyDayPassRecent.refundDeadline).toBeNull();

    const futureTimed = computeWorkspaceBillingSummary(
      {
        plan: 'starter',
        licenseStatus: 'active',
        baseSeats: 3,
        extraSeats: 5,
        licenseExpiresAt: new Date('2026-06-20T12:00:00Z'),
      },
      1,
      0,
      now
    );
    expect(futureTimed.isMultiYearPass).toBe(true);
    expect(futureTimed.isPlanActive).toBe(true);
    expect(futureTimed.daysRemaining).toBe(10);
    expect(futureTimed.totalAllowedStaff).toBe(8);
    expect(futureTimed.refundEligible).toBe(false);

    const pastExpired = computeWorkspaceBillingSummary(
      {
        plan: 'starter',
        licenseStatus: 'active',
        baseSeats: 3,
        extraSeats: 5,
        licenseExpiresAt: new Date('2026-06-03T12:00:00Z'),
      },
      1,
      0,
      now
    );
    expect(pastExpired.effectiveStatus).toBe('expired');
    expect(pastExpired.isPlanActive).toBe(false);
    expect(pastExpired.effectiveExtraSeats).toBe(0);
    expect(pastExpired.totalAllowedStaff).toBe(0);
    expect(pastExpired.daysRemaining).toBe(-7);
  });

  it('verifies Standard Webhooks HMAC-SHA256 signatures and rejects stale or tampered payloads', () => {
    const rawKey = crypto.randomBytes(32);
    const whsecSecret = `whsec_${rawKey.toString('base64')}`;
    const rawBody = JSON.stringify({ type: 'payment.succeeded', data: { payment_id: 'pay_1' } });
    const webhookId = 'msg_test_123';
    const nowMs = 1_780_000_000_000;
    const tsSeconds = String(Math.floor(nowMs / 1000));

    const sig = crypto
      .createHmac('sha256', rawKey)
      .update(`${webhookId}.${tsSeconds}.${rawBody}`, 'utf8')
      .digest('base64');

    expect(
      verifyStandardWebhookSignature({
        rawBody,
        webhookId,
        webhookTimestamp: tsSeconds,
        webhookSignature: `v1,${sig}`,
        secret: whsecSecret,
        nowMs,
      })
    ).toEqual({ valid: true });

    expect(
      verifyStandardWebhookSignature({
        rawBody: `${rawBody} `,
        webhookId,
        webhookTimestamp: tsSeconds,
        webhookSignature: `v1,${sig}`,
        secret: whsecSecret,
        nowMs,
      }).valid
    ).toBe(false);

    expect(
      verifyStandardWebhookSignature({
        rawBody,
        webhookId,
        webhookTimestamp: String(Math.floor(nowMs / 1000) - 600),
        webhookSignature: `v1,${sig}`,
        secret: whsecSecret,
        nowMs,
      }).valid
    ).toBe(false);

    expect(resolveDodoBaseUrl('test')).toBe('https://test.dodopayments.com');
    expect(resolveDodoBaseUrl('live')).toBe('https://live.dodopayments.com');
  });

  it('syncs configured .env prices including 30-Day and Multi-Year extra seat packs in integer cents without leaking secrets', async () => {
    const noKeyCalls: string[] = [];
    const skipped = await syncDodoProductPrices({
      envOverride: { DODO_PAYMENTS_API_KEY: '', DODO_PRODUCT_STARTER: 'pdt_s' },
      dodoFetch: async (url) => {
        noKeyCalls.push(String(url));
        return new Response('{}', { status: 200 });
      },
    });
    expect(skipped).toEqual({ syncedCount: 0, skippedCount: 0, failedCount: 0 });
    expect(noKeyCalls).toHaveLength(0);

    const requests: Array<{ url: string; method?: string; auth?: string; body: Record<string, unknown> }> = [];
    const logs: string[] = [];
    const warns: string[] = [];

    const result = await syncDodoProductPrices({
      envOverride: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_super_secret_key_xyz',
        VITE_PLAN_STARTER_NAME: 'Starter Pass',
        VITE_PRICE_STARTER_1Y: '39',
        DODO_PRODUCT_STARTER: 'pdt_starter',
        VITE_PLAN_TEAM_NAME: 'Small Team Pass',
        VITE_PRICE_TEAM_2Y: '79.50',
        DODO_PRODUCT_TEAM: 'pdt_team',
        DODO_PRODUCT_GROWTH: 'pdt_growth',
        DODO_PRODUCT_ENTERPRISE: 'pdt_enterprise',
        DODO_PRODUCT_CUSTOM: 'pdt_custom',
        VITE_PRICE_SEAT_MULTI_5: '19.99',
        DODO_PRODUCT_EXTRA_SEATS: 'pdt_seats',
        DODO_PRODUCT_SEAT_30D_5: 'pdt_m5',
        DODO_PRODUCT_SEAT_MULTI_10: 'pdt_l10',
      },
      dodoFetch: async (url, init) => {
        const headers = (init?.headers || {}) as Record<string, string>;
        requests.push({
          url: String(url),
          method: init?.method,
          auth: headers.Authorization,
          body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
        });
        if (String(url).includes('pdt_enterprise')) {
          throw new Error('Network error with dodo_super_secret_key_xyz');
        }
        return new Response('{}', { status: 200 });
      },
      logger: {
        log: (msg: string) => logs.push(msg),
        warn: (msg: string) => warns.push(msg),
      },
    });

    expect(result).toEqual({ syncedCount: 7, skippedCount: 0, failedCount: 1 });
    expect(requests).toHaveLength(8);
    expect(requests[0]).toMatchObject({
      url: 'https://live.dodopayments.com/products/pdt_custom',
      method: 'PATCH',
      body: {
        name: '30-Day Pass',
        price: {
          price: 900,
          currency: 'USD',
          discount: 0,
          purchasing_power_parity: false,
        },
      },
    });
    expect(requests[1]).toMatchObject({
      url: 'https://live.dodopayments.com/products/pdt_starter',
      method: 'PATCH',
      body: {
        name: 'Starter Pass',
        price: {
          price: 3900,
          currency: 'USD',
          discount: 0,
          purchasing_power_parity: false,
        },
      },
    });
    expect(requests[2].body).toMatchObject({
      name: 'Small Team Pass',
      price: { price: 7950, currency: 'USD', discount: 0, purchasing_power_parity: false },
    });
    expect(requests[5].body).toMatchObject({
      name: '+5 Extra Staff Seats',
      price: { price: 1999, currency: 'USD', discount: 0, purchasing_power_parity: false },
    });
    expect(requests[6]).toMatchObject({
      url: 'https://live.dodopayments.com/products/pdt_m5',
      body: {
        name: '30-Day +5 Extra Staff Seats',
        price: { price: 350, currency: 'USD', discount: 0, purchasing_power_parity: false },
      },
    });
    expect(requests[7]).toMatchObject({
      url: 'https://live.dodopayments.com/products/pdt_l10',
      body: {
        name: 'Multi-Year +10 Extra Staff Seats',
        price: { price: 2699, currency: 'USD', discount: 0, purchasing_power_parity: false },
      },
    });
    expect(logs).toEqual(['[billing] Synced 7 product prices to Dodo Payments']);
    expect(warns.join(' ')).not.toContain('dodo_super_secret_key_xyz');
  });

  it('computes optimal multi-pack extra seat bundles, auto-upgrades when cheaper, and caps at 500 seats', () => {
    const zeroMultiYear = calculateExtraSeatsBreakdown(0, 'multi-year', {});
    expect(zeroMultiYear).toMatchObject({
      requestedSeats: 0,
      grantedSeats: 0,
      totalCents: 0,
      formattedTotal: '0.00',
      packs: [],
    });

    const twoMultiYear = calculateExtraSeatsBreakdown(2, 'multi-year', {});
    expect(twoMultiYear).toMatchObject({
      requestedSeats: 2,
      grantedSeats: 2,
      q10: 0,
      q5: 0,
      q1: 2,
      totalCents: 798,
      formattedTotal: '7.98',
      autoUpgraded: false,
    });

    const two30d = calculateExtraSeatsBreakdown(2, '30d', {});
    expect(two30d).toMatchObject({
      requestedSeats: 2,
      grantedSeats: 2,
      q1: 2,
      totalCents: 200,
      formattedTotal: '2.00',
      autoUpgraded: false,
    });

    const sevenMultiYear = calculateExtraSeatsBreakdown(7, 'multi-year', {});
    expect(sevenMultiYear).toMatchObject({
      requestedSeats: 7,
      grantedSeats: 7,
      q10: 0,
      q5: 1,
      q1: 2,
      totalCents: 2297,
      formattedTotal: '22.97',
      autoUpgraded: false,
    });

    // 9 Multi-Year seats ($30.95 exact) auto-upgrades to 10-pack ($26.99)
    const nineMultiYear = calculateExtraSeatsBreakdown(9, 'multi-year', {});
    expect(nineMultiYear).toMatchObject({
      requestedSeats: 9,
      grantedSeats: 10,
      q10: 1,
      q5: 0,
      q1: 0,
      totalCents: 2699,
      formattedTotal: '26.99',
      autoUpgraded: true,
      bonusSeats: 1,
      autoUpgradeSavingsCents: 396,
      formattedAutoUpgradeSavings: '3.96',
    });

    // 8 30-Day seats ($6.50 exact) auto-upgrades to 10-pack ($6.00)
    const eight30d = calculateExtraSeatsBreakdown(8, '30d', {});
    expect(eight30d).toMatchObject({
      requestedSeats: 8,
      grantedSeats: 10,
      q10: 1,
      q5: 0,
      q1: 0,
      totalCents: 600,
      formattedTotal: '6.00',
      autoUpgraded: true,
    });

    // 15 Multi-Year seats -> 1x10 + 1x5 ($41.98)
    const fifteenMultiYear = calculateExtraSeatsBreakdown(15, 'multi-year', {});
    expect(fifteenMultiYear).toMatchObject({
      requestedSeats: 15,
      grantedSeats: 15,
      q10: 1,
      q5: 1,
      q1: 0,
      totalCents: 4198,
      formattedTotal: '41.98',
    });

    // Clamps above 500 cleanly
    const overCap = calculateExtraSeatsBreakdown(999, 'multi-year', {});
    expect(overCap).toMatchObject({
      requestedSeats: 500,
      grantedSeats: 500,
      q10: 50,
      q5: 0,
      q1: 0,
    });

    expect(formatCombinedPlanAndSeatsTotal('79', twoMultiYear.totalCents)).toBe('86.98');
    expect(formatCombinedPlanAndSeatsTotal('9', two30d.totalCents)).toBe('11');
  });

  it('blocks downgrades when active staff + pending invites exceed target pass seats unless covered by extra seat packs', () => {
    const blocked = evaluateDowngradeSeatRequirement({
      activeStaffCount: 4,
      pendingInvitesCount: 1,
      planSeats: 3,
      bundledExtraSeats: 0,
    });
    expect(blocked).toMatchObject({
      invitedMembersCount: 5,
      planSeatsLimit: 3,
      totalEffectiveSeats: 3,
      shortfall: 2,
      blocked: true,
      warningMessage:
        'You currently have 5 invited members, but your selected pass supports only 3 invites',
    });

    const unblockedWithAddon = evaluateDowngradeSeatRequirement({
      activeStaffCount: 4,
      pendingInvitesCount: 1,
      planSeats: 3,
      bundledExtraSeats: 5,
    });
    expect(unblockedWithAddon).toMatchObject({
      invitedMembersCount: 5,
      planSeatsLimit: 3,
      bundledExtraSeats: 5,
      totalEffectiveSeats: 8,
      shortfall: 0,
      blocked: false,
      warningMessage: null,
    });
  });
});

describe('Subscription Queue, Per-Pass Seat Isolation, Category-Scoped Extra Seats & 5-Day Grace Engine', () => {
  const DAY_MS = 86_400_000;
  const baseNow = new Date('2026-06-01T00:00:00Z');
  const addDays = (d: Date, days: number) => new Date(d.getTime() + days * DAY_MS);

  it('stacks pass days sequentially without ever doubling base seats and strictly isolates scheduled pass seats', () => {
    // 1) Active 30-Day Pass (5 seats, days 0..30) + Scheduled 30-Day Pass (5 seats, days 30..60)
    //    + Scheduled Small Team Pass (10 seats, days 60..790)
    const entitlements: RawEntitlementInput[] = [
      {
        entitlementId: 'ent_m1',
        paymentId: 'pay_m1',
        kind: 'pass',
        planKey: 'custom',
        billingCategory: 'monthly',
        seats: 5,
        durationDays: 30,
        startsAt: baseNow,
        expiresAt: addDays(baseNow, 30),
        status: 'active',
        createdAt: baseNow,
      },
      {
        entitlementId: 'ent_m2',
        paymentId: 'pay_m2',
        kind: 'pass',
        planKey: 'custom',
        billingCategory: 'monthly',
        seats: 5,
        durationDays: 30,
        startsAt: addDays(baseNow, 30),
        expiresAt: addDays(baseNow, 60),
        status: 'scheduled',
        createdAt: addDays(baseNow, 1),
      },
      {
        entitlementId: 'ent_team',
        paymentId: 'pay_team',
        kind: 'pass',
        planKey: 'team',
        billingCategory: 'multi_year',
        seats: 10,
        durationDays: 730,
        startsAt: addDays(baseNow, 60),
        expiresAt: addDays(baseNow, 790),
        status: 'scheduled',
        createdAt: addDays(baseNow, 2),
      },
    ];

    // Day 5: Only ent_m1 is active -> strictly 5 base seats (not 5+5=10, not 10 from scheduled team pass)
    const day5Summary = computeWorkspaceBillingSummary(
      { plan: 'custom', licenseStatus: 'active' },
      2,
      0,
      addDays(baseNow, 5),
      undefined,
      entitlements
    );
    expect(day5Summary).toMatchObject({
      planId: 'custom',
      isPlanActive: true,
      baseSeats: 5,
      extraSeats: 0,
      totalAllowedStaff: 5,
      activeEntitlementId: 'ent_m1',
      hasQueuedPasses: true,
    });
    expect(day5Summary.scheduledQueue.map((q) => q.entitlementId)).toEqual(['ent_m2', 'ent_team']);
    expect(day5Summary.scheduledQueue[1].baseSeats).toBe(10);

    // Day 35: ent_m1 expired cleanly (no grace wait since ent_m2 was queued), ent_m2 active -> still 5 seats
    const day35Summary = computeWorkspaceBillingSummary(
      { plan: 'custom', licenseStatus: 'active' },
      2,
      0,
      addDays(baseNow, 35),
      undefined,
      entitlements
    );
    expect(day35Summary.activeEntitlementId).toBe('ent_m2');
    expect(day35Summary.baseSeats).toBe(5);
    expect(day35Summary.scheduledQueue.map((q) => q.entitlementId)).toEqual(['ent_team']);

    // Day 65: ent_m2 finished, ent_team auto-promoted -> unlocks 10 base seats
    const day65Summary = computeWorkspaceBillingSummary(
      { plan: 'custom', licenseStatus: 'active' },
      2,
      0,
      addDays(baseNow, 65),
      undefined,
      entitlements
    );
    expect(day65Summary.activeEntitlementId).toBe('ent_team');
    expect(day65Summary.planId).toBe('team');
    expect(day65Summary.baseSeats).toBe(10);
    expect(day65Summary.totalAllowedStaff).toBe(10);
    expect(day65Summary.scheduledQueue).toHaveLength(0);
  });

  it('scopes extra seats strictly by billingCategory, enforces monthly zero-carryover, and supports dual-category pools', () => {
    const entitlements: RawEntitlementInput[] = [
      {
        entitlementId: 'ent_m1',
        paymentId: 'pay_m1',
        kind: 'pass',
        planKey: 'custom',
        billingCategory: 'monthly',
        seats: 5,
        durationDays: 30,
        startsAt: baseNow,
        expiresAt: addDays(baseNow, 30),
        status: 'active',
        createdAt: baseNow,
      },
      {
        entitlementId: 'ent_seat_monthly',
        paymentId: 'pay_seat_m',
        kind: 'extra_seats',
        planKey: 'custom',
        billingCategory: 'monthly',
        seats: 5,
        durationDays: 30,
        startsAt: baseNow,
        expiresAt: addDays(baseNow, 30),
        linkedPassEntitlementId: 'ent_m1',
        status: 'active',
        createdAt: addDays(baseNow, 1),
      },
      {
        entitlementId: 'ent_team',
        paymentId: 'pay_team',
        kind: 'pass',
        planKey: 'team',
        billingCategory: 'multi_year',
        seats: 10,
        durationDays: 730,
        startsAt: addDays(baseNow, 30),
        expiresAt: addDays(baseNow, 760),
        status: 'scheduled',
        createdAt: addDays(baseNow, 2),
      },
      {
        entitlementId: 'ent_seat_multi',
        paymentId: 'pay_seat_my',
        kind: 'extra_seats',
        planKey: 'team',
        billingCategory: 'multi_year',
        seats: 3,
        durationDays: 730,
        startsAt: addDays(baseNow, 30),
        expiresAt: addDays(baseNow, 760),
        linkedPassEntitlementId: 'ent_team',
        status: 'scheduled',
        createdAt: addDays(baseNow, 3),
      },
    ];

    // During 30-Day Pass: ONLY the 5 monthly extra seats apply (5 base + 5 monthly = 10; 3 multi-year stay locked)
    const duringMonthly = computeWorkspaceBillingSummary(
      { plan: 'custom', licenseStatus: 'active' },
      0,
      0,
      addDays(baseNow, 10),
      undefined,
      entitlements
    );
    expect(duringMonthly).toMatchObject({
      activeEntitlementId: 'ent_m1',
      baseSeats: 5,
      extraSeats: 5,
      totalAllowedStaff: 10,
      activeBillingCategory: 'monthly',
      availableExtraSeatCategories: ['monthly', 'multi_year'],
    });
    expect(duringMonthly.scheduledQueue[0]).toMatchObject({
      entitlementId: 'ent_team',
      baseSeats: 10,
      extraSeats: 3,
      totalSeats: 13,
    });

    // After Day 30 when Team Pass activates: monthly 5 extra seats are EXPIRED with zero carryover!
    // Team Pass gets 10 base + 3 multi_year = 13 seats (NOT 10 + 5 + 3 = 18).
    const duringTeam = computeWorkspaceBillingSummary(
      { plan: 'custom', licenseStatus: 'active' },
      0,
      0,
      addDays(baseNow, 31),
      undefined,
      entitlements
    );
    expect(duringTeam).toMatchObject({
      activeEntitlementId: 'ent_team',
      planId: 'team',
      baseSeats: 10,
      extraSeats: 3,
      totalAllowedStaff: 13,
      activeBillingCategory: 'multi_year',
    });
    const expiredMonthlySeat = duringTeam.allEntitlements.find(
      (e) => e.entitlementId === 'ent_seat_monthly'
    );
    expect(expiredMonthlySeat?.status).toBe('expired');
  });

  it('surgically refunds one pass while stitching the queue and preserving standalone extra seats, and supports immediate 5-day grace vs post-grace expiration + excess seats', () => {
    const teamQueuedStart = addDays(baseNow, 1);
    const entitlements: RawEntitlementInput[] = [
      {
        entitlementId: 'ent_starter',
        paymentId: 'pay_starter_1',
        kind: 'pass',
        planKey: 'starter',
        billingCategory: 'multi_year',
        seats: 3,
        durationDays: 365,
        startsAt: baseNow,
        expiresAt: addDays(baseNow, 365),
        status: 'refunded',
        refundedAt: addDays(baseNow, 2),
        createdAt: baseNow,
      },
      // Separate standalone multi_year extra seats originally linked to ent_starter
      {
        entitlementId: 'ent_extra_standalone',
        paymentId: 'pay_extra_standalone',
        kind: 'extra_seats',
        planKey: 'starter',
        billingCategory: 'multi_year',
        seats: 5,
        durationDays: 365,
        startsAt: baseNow,
        expiresAt: addDays(baseNow, 365),
        linkedPassEntitlementId: 'ent_starter',
        status: 'active',
        createdAt: addDays(baseNow, 1),
      },
      // Second multi-year pass that shifts forward seamlessly when starter is refunded
      {
        entitlementId: 'ent_team_next',
        paymentId: 'pay_team_2',
        kind: 'pass',
        planKey: 'team',
        billingCategory: 'multi_year',
        seats: 10,
        durationDays: 730,
        startsAt: addDays(baseNow, 365),
        expiresAt: addDays(baseNow, 1095),
        status: 'scheduled',
        createdAt: teamQueuedStart,
      },
    ];

    const stitched = recalculateEntitlementsPure(entitlements, addDays(baseNow, 2));
    expect(stitched.activePass?.entitlementId).toBe('ent_team_next');
    expect(stitched.activePass?.startsAt.getTime()).toBe(addDays(baseNow, 2).getTime());
    expect(stitched.baseSeats).toBe(10);
    // Preserved standalone multi_year extra seats attach to remaining multi_year pass
    expect(stitched.extraSeats).toBe(5);
    expect(stitched.scheduledQueue).toHaveLength(0);

    // 5-Day Grace Period & Excess Seat continuity check
    const singleMonthly: RawEntitlementInput[] = [
      {
        entitlementId: 'ent_m_only',
        paymentId: 'pay_m_only',
        kind: 'pass',
        planKey: 'custom',
        billingCategory: 'monthly',
        seats: 5,
        durationDays: 30,
        startsAt: baseNow,
        expiresAt: addDays(baseNow, 30),
        graceEndsAt: new Date(addDays(baseNow, 30).getTime() + PASS_GRACE_PERIOD_MS),
        status: 'active',
        createdAt: baseNow,
      },
    ];

    // Day 32 (2 days past nominal expiry, within 5-day grace): full operational access & 8 active staff preserved -> excessSeatsCount = 3
    const day32Grace = computeWorkspaceBillingSummary(
      { plan: 'custom', licenseStatus: 'active' },
      8,
      0,
      addDays(baseNow, 32),
      undefined,
      singleMonthly
    );
    expect(day32Grace).toMatchObject({
      isPlanActive: true,
      effectiveStatus: 'active',
      inGracePeriod: true,
      graceDaysRemaining: 3,
      totalAllowedStaff: 5,
      excessSeatsCount: 3,
      remainingInviteSlots: 0,
    });

    // Day 35 (exact grace end): transitions to expired, isPlanActive = false
    const day35Locked = computeWorkspaceBillingSummary(
      { plan: 'custom', licenseStatus: 'active' },
      8,
      0,
      addDays(baseNow, 35),
      undefined,
      singleMonthly
    );
    expect(day35Locked).toMatchObject({
      isPlanActive: false,
      effectiveStatus: 'expired',
      inGracePeriod: false,
      totalAllowedStaff: 0,
    });
  });

  it('enforces Top-of-Queue refund lock and unlock cascade, and starts new unpaid workspaces unactivated with no initial free trial', () => {
    const newUnpaid = computeWorkspaceBillingSummary(null, 0, 0, addDays(baseNow, 0));
    expect(newUnpaid).toMatchObject({
      planId: 'unactivated',
      effectiveStatus: 'unactivated',
      isPlanActive: false,
      inGracePeriod: false,
      totalAllowedStaff: 0,
      activePass: null,
      scheduledQueue: [],
    });

    const stackedQueue: RawEntitlementInput[] = [
      {
        entitlementId: 'ent_older_team',
        paymentId: 'pay_older_team',
        kind: 'pass',
        planKey: 'team',
        billingCategory: 'multi_year',
        seats: 10,
        durationDays: 730,
        startsAt: baseNow,
        expiresAt: addDays(baseNow, 730),
        status: 'active',
        createdAt: baseNow,
      },
      {
        entitlementId: 'ent_newer_starter',
        paymentId: 'pay_newer_starter',
        kind: 'pass',
        planKey: 'starter',
        billingCategory: 'multi_year',
        seats: 3,
        durationDays: 365,
        startsAt: addDays(baseNow, 730),
        expiresAt: addDays(baseNow, 1095),
        status: 'scheduled',
        createdAt: addDays(baseNow, 1),
      },
    ];

    const checkDay3 = recalculateEntitlementsPure(stackedQueue, addDays(baseNow, 3));
    expect(checkDay3.activePass?.refundEligible).toBe(false);
    expect(checkDay3.activePass?.refundBlockedReason).toBe(
      'Refund unavailable while newer pass is queued'
    );
    expect(checkDay3.scheduledQueue[0]?.refundEligible).toBe(true);
    expect(checkDay3.scheduledQueue[0]?.refundBlockedReason).toBeNull();

    // After refunding the newest queued pass, the prior active Multi-Year pass regains refund eligibility
    const afterTopRefund = recalculateEntitlementsPure(
      [
        stackedQueue[0],
        { ...stackedQueue[1], status: 'refunded', refundedAt: addDays(baseNow, 4) },
      ],
      addDays(baseNow, 4)
    );
    expect(afterTopRefund.activePass?.refundEligible).toBe(true);
    expect(afterTopRefund.activePass?.refundBlockedReason).toBeNull();

    // Standalone extra_seats must respect explicit billingCategory even when tier metadata says 'team'
    expect(
      resolvePackUsdCents(
        'team',
        'extra_seats',
        { extraSeatsToAdd: '5', billingCategory: 'monthly' },
        0
      )
    ).toBe(350);
    expect(
      resolvePackUsdCents(
        'custom',
        'extra_seats',
        { extraSeatsToAdd: '5', billingCategory: 'multi_year' },
        0
      )
    ).toBe(1499);
  });

  it('pools Multi-Year and Monthly extra seats across category queues, re-anchors on refund and override, and expires immediately when category ends', () => {
    const ent39: RawEntitlementInput = {
      entitlementId: 'ent_39',
      paymentId: 'pay_39',
      kind: 'pass',
      planKey: 'starter',
      billingCategory: 'multi_year',
      seats: 3,
      durationDays: 365,
      startsAt: baseNow,
      expiresAt: addDays(baseNow, 365),
      status: 'active',
      createdAt: baseNow,
    };
    const entSeat10: RawEntitlementInput = {
      entitlementId: 'ent_seat_10',
      paymentId: 'pay_seat_10',
      kind: 'extra_seats',
      planKey: 'starter',
      billingCategory: 'multi_year',
      seats: 10,
      durationDays: 365,
      startsAt: baseNow,
      expiresAt: addDays(baseNow, 365),
      linkedPassEntitlementId: 'ent_39',
      status: 'active',
      createdAt: addDays(baseNow, 1),
    };
    const ent79: RawEntitlementInput = {
      entitlementId: 'ent_79',
      paymentId: 'pay_79',
      kind: 'pass',
      planKey: 'team',
      billingCategory: 'multi_year',
      seats: 10,
      durationDays: 730,
      startsAt: addDays(baseNow, 365),
      expiresAt: addDays(baseNow, 1095),
      status: 'scheduled',
      createdAt: addDays(baseNow, 2),
    };
    const entSeat20: RawEntitlementInput = {
      entitlementId: 'ent_seat_20',
      paymentId: 'pay_seat_20',
      kind: 'extra_seats',
      planKey: 'team',
      billingCategory: 'multi_year',
      seats: 20,
      durationDays: 730,
      startsAt: addDays(baseNow, 365),
      expiresAt: addDays(baseNow, 1095),
      linkedPassEntitlementId: 'ent_79',
      status: 'scheduled',
      createdAt: addDays(baseNow, 3),
    };

    // 1) Pooled across active $39 (1Y) + queued $79 (2Y) = 30 extra seats until Day 1095 (3 years total)
    const pooled = recalculateEntitlementsPure(
      [ent39, entSeat10, ent79, entSeat20],
      addDays(baseNow, 5)
    );
    expect(pooled.activePass?.entitlementId).toBe('ent_39');
    expect(pooled.extraSeats).toBe(30);
    expect(pooled.activePass?.totalSeats).toBe(33);
    expect(
      pooled.entitlements.find((e) => e.entitlementId === 'ent_seat_10')?.expiresAt?.getTime()
    ).toBe(addDays(baseNow, 1095).getTime());
    expect(
      pooled.entitlements.find((e) => e.entitlementId === 'ent_seat_20')?.status
    ).toBe('active');

    // 2) Refund $79 -> 20 extra seats re-anchor to remaining $39 pass (30 seats active until Day 365)
    const afterRefund79 = recalculateEntitlementsPure(
      [
        ent39,
        entSeat10,
        { ...ent79, status: 'refunded', refundedAt: addDays(baseNow, 6) },
        entSeat20,
      ],
      addDays(baseNow, 6)
    );
    expect(afterRefund79.activePass?.entitlementId).toBe('ent_39');
    expect(afterRefund79.extraSeats).toBe(30);
    expect(
      afterRefund79.entitlements.find((e) => e.entitlementId === 'ent_seat_20')?.expiresAt?.getTime()
    ).toBe(addDays(baseNow, 365).getTime());

    // 3) Override $79 with queued $39 -> $79 overridden, while BOTH multi_year extra seat packs (10 + 20 = 30) pool onto remaining $39 pass
    const bundledSeat20: RawEntitlementInput = {
      ...entSeat20,
      paymentId: 'pay_79_active',
      linkedPassEntitlementId: 'ent_79_active',
    };
    const afterOverride = recalculateEntitlementsPure(
      [
        {
          ...ent79,
          entitlementId: 'ent_79_active',
          paymentId: 'pay_79_active',
          startsAt: baseNow,
          expiresAt: addDays(baseNow, 730),
          status: 'overridden',
          overriddenAt: addDays(baseNow, 7),
        },
        bundledSeat20,
        {
          ...ent39,
          startsAt: addDays(baseNow, 7),
          expiresAt: addDays(baseNow, 372),
          status: 'active',
        },
        entSeat10,
      ],
      addDays(baseNow, 7)
    );
    expect(afterOverride.activePass?.entitlementId).toBe('ent_39');
    expect(afterOverride.extraSeats).toBe(30);
    expect(
      afterOverride.entitlements.find((e) => e.entitlementId === 'ent_seat_20')?.status
    ).toBe('active');
    expect(
      afterOverride.entitlements.find((e) => e.entitlementId === 'ent_seat_10')?.expiresAt?.getTime()
    ).toBe(addDays(baseNow, 372).getTime());

    // 4) Zero Multi-Year passes remaining (only Monthly pass left) -> all Multi-Year extra seats expire immediately (0 carryover)
    const monthlyFallback: RawEntitlementInput = {
      entitlementId: 'ent_m_only',
      paymentId: 'pay_m_only',
      kind: 'pass',
      planKey: 'custom',
      billingCategory: 'monthly',
      seats: 5,
      durationDays: 30,
      startsAt: addDays(baseNow, 8),
      expiresAt: addDays(baseNow, 38),
      status: 'active',
      createdAt: addDays(baseNow, 8),
    };
    const zeroMultiYear = recalculateEntitlementsPure(
      [
        { ...ent39, status: 'overridden', overriddenAt: addDays(baseNow, 8) },
        entSeat10,
        entSeat20,
        monthlyFallback,
      ],
      addDays(baseNow, 8)
    );
    expect(zeroMultiYear.activePass?.entitlementId).toBe('ent_m_only');
    expect(zeroMultiYear.extraSeats).toBe(0);
    expect(
      zeroMultiYear.entitlements.find((e) => e.entitlementId === 'ent_seat_10')?.status
    ).toBe('expired');
    expect(
      zeroMultiYear.entitlements.find((e) => e.entitlementId === 'ent_seat_20')?.status
    ).toBe('expired');

    // 5) Monthly pooling + re-anchoring strictly within monthly category (Monthly #1 + Starter $39 in middle + Monthly #2 -> Monthly #2 gets all 10 Monthly seats)
    const monthlyPool = recalculateEntitlementsPure(
      [
        monthlyFallback,
        {
          entitlementId: 'ent_m_seat_5a',
          paymentId: 'pay_m_seat_5a',
          kind: 'extra_seats',
          planKey: 'custom',
          billingCategory: 'monthly',
          seats: 5,
          durationDays: 30,
          startsAt: addDays(baseNow, 8),
          expiresAt: addDays(baseNow, 38),
          linkedPassEntitlementId: 'ent_m_only',
          status: 'active',
          createdAt: addDays(baseNow, 9),
        },
        {
          entitlementId: 'ent_mid_starter',
          paymentId: 'pay_mid_starter',
          kind: 'pass',
          planKey: 'starter',
          billingCategory: 'multi_year',
          seats: 3,
          durationDays: 365,
          startsAt: addDays(baseNow, 38),
          expiresAt: addDays(baseNow, 403),
          status: 'scheduled',
          createdAt: addDays(baseNow, 10),
        },
        {
          entitlementId: 'ent_m_2',
          paymentId: 'pay_m_2',
          kind: 'pass',
          planKey: 'custom',
          billingCategory: 'monthly',
          seats: 5,
          durationDays: 30,
          startsAt: addDays(baseNow, 403),
          expiresAt: addDays(baseNow, 433),
          status: 'scheduled',
          createdAt: addDays(baseNow, 11),
        },
        {
          entitlementId: 'ent_m_seat_5b',
          paymentId: 'pay_m_seat_5b',
          kind: 'extra_seats',
          planKey: 'custom',
          billingCategory: 'monthly',
          seats: 5,
          durationDays: 30,
          startsAt: addDays(baseNow, 403),
          expiresAt: addDays(baseNow, 433),
          linkedPassEntitlementId: 'ent_m_2',
          status: 'scheduled',
          createdAt: addDays(baseNow, 12),
        },
      ],
      addDays(baseNow, 12)
    );
    expect(monthlyPool.activePass?.entitlementId).toBe('ent_m_only');
    expect(monthlyPool.extraSeats).toBe(10);
    expect(
      monthlyPool.entitlements.find((e) => e.entitlementId === 'ent_m_seat_5a')?.expiresAt?.getTime()
    ).toBe(addDays(baseNow, 433).getTime());

    // When Starter $39 is active in the middle, active Monthly pool pauses (0 extraSeats on Starter)
    const duringMiddleStarter = recalculateEntitlementsPure(
      [
        { ...monthlyFallback, status: 'expired' },
        {
          entitlementId: 'ent_m_seat_5a',
          paymentId: 'pay_m_seat_5a',
          kind: 'extra_seats',
          planKey: 'custom',
          billingCategory: 'monthly',
          seats: 5,
          durationDays: 30,
          startsAt: addDays(baseNow, 8),
          expiresAt: addDays(baseNow, 38),
          linkedPassEntitlementId: 'ent_m_only',
          status: 'active',
          createdAt: addDays(baseNow, 9),
        },
        {
          entitlementId: 'ent_mid_starter',
          paymentId: 'pay_mid_starter',
          kind: 'pass',
          planKey: 'starter',
          billingCategory: 'multi_year',
          seats: 3,
          durationDays: 365,
          startsAt: addDays(baseNow, 38),
          expiresAt: addDays(baseNow, 403),
          status: 'scheduled',
          createdAt: addDays(baseNow, 10),
        },
        {
          entitlementId: 'ent_m_2',
          paymentId: 'pay_m_2',
          kind: 'pass',
          planKey: 'custom',
          billingCategory: 'monthly',
          seats: 5,
          durationDays: 30,
          startsAt: addDays(baseNow, 403),
          expiresAt: addDays(baseNow, 433),
          status: 'scheduled',
          createdAt: addDays(baseNow, 11),
        },
        {
          entitlementId: 'ent_m_seat_5b',
          paymentId: 'pay_m_seat_5b',
          kind: 'extra_seats',
          planKey: 'custom',
          billingCategory: 'monthly',
          seats: 5,
          durationDays: 30,
          startsAt: addDays(baseNow, 403),
          expiresAt: addDays(baseNow, 433),
          linkedPassEntitlementId: 'ent_m_2',
          status: 'scheduled',
          createdAt: addDays(baseNow, 12),
        },
      ],
      addDays(baseNow, 100)
    );
    expect(duringMiddleStarter.activePass?.entitlementId).toBe('ent_mid_starter');
    expect(duringMiddleStarter.extraSeats).toBe(0);

    // When Monthly #2 activates at Day 403+, Monthly #2 gets all 10 pooled Monthly extra seats!
    const whenMonthly2Active = recalculateEntitlementsPure(
      duringMiddleStarter.entitlements.map((e) => ({
        ...e,
        status: e.entitlementId === 'ent_mid_starter' ? 'expired' : e.status,
      })),
      addDays(baseNow, 410)
    );
    expect(whenMonthly2Active.activePass?.entitlementId).toBe('ent_m_2');
    expect(whenMonthly2Active.extraSeats).toBe(10);
  });

  it('excludes cancelled and overridden queued packs from queue and preserves category-pooled extra seats on remaining live passes', () => {
    const pass1: RawEntitlementInput = {
      entitlementId: 'ent_p1',
      paymentId: 'pay_p1',
      kind: 'pass',
      planKey: 'starter',
      billingCategory: 'multi_year',
      seats: 3,
      durationDays: 365,
      startsAt: baseNow,
      expiresAt: addDays(baseNow, 365),
      status: 'active',
      createdAt: baseNow,
    };
    const pass2Cancelled: RawEntitlementInput = {
      entitlementId: 'ent_p2_cancel',
      paymentId: 'pay_p2',
      kind: 'pass',
      planKey: 'team',
      billingCategory: 'multi_year',
      seats: 10,
      durationDays: 730,
      startsAt: addDays(baseNow, 365),
      expiresAt: addDays(baseNow, 1095),
      status: 'cancelled',
      createdAt: addDays(baseNow, 1),
    };
    const seat2Pooled: RawEntitlementInput = {
      entitlementId: 'ent_s2_pooled',
      paymentId: 'pay_s2',
      kind: 'extra_seats',
      planKey: 'team',
      billingCategory: 'multi_year',
      seats: 16,
      durationDays: 730,
      linkedPassEntitlementId: 'ent_p2_cancel',
      startsAt: addDays(baseNow, 365),
      expiresAt: addDays(baseNow, 1095),
      status: 'scheduled',
      createdAt: addDays(baseNow, 2),
    };
    const pass3Queued: RawEntitlementInput = {
      entitlementId: 'ent_p3',
      paymentId: 'pay_p3',
      kind: 'pass',
      planKey: 'enterprise',
      billingCategory: 'multi_year',
      seats: 100,
      durationDays: 730,
      startsAt: addDays(baseNow, 1095),
      expiresAt: addDays(baseNow, 1825),
      status: 'scheduled',
      createdAt: addDays(baseNow, 3),
    };

    const res = recalculateEntitlementsPure(
      [pass1, pass2Cancelled, seat2Pooled, pass3Queued],
      addDays(baseNow, 5)
    );
    expect(res.activePass?.entitlementId).toBe('ent_p1');
    expect(res.extraSeats).toBe(16);
    expect(res.baseSeats).toBe(3);
    expect(res.scheduledQueue.map((q) => q.entitlementId)).toEqual(['ent_p3']);
    // Queued pass 3 restitches cleanly behind pass 1 (starts Day 365 -> ends Day 1095)
    expect(res.scheduledQueue[0]?.startsAt.getTime()).toBe(addDays(baseNow, 365).getTime());
    expect(res.scheduledQueue[0]?.expiresAt?.getTime()).toBe(addDays(baseNow, 1095).getTime());
    expect(res.entitlements.find((e) => e.entitlementId === 'ent_s2_pooled')?.status).toBe('active');
  });

  it('enforces permanent backward refundSuperseded lock and classifies +30d/+365d/+730d Admin Giveaways by duration', () => {
    const passA: RawEntitlementInput = {
      entitlementId: 'ent_pass_a',
      paymentId: 'pay_pass_a',
      kind: 'pass',
      planKey: 'starter',
      billingCategory: 'multi_year',
      seats: 3,
      durationDays: 365,
      startsAt: baseNow,
      expiresAt: addDays(baseNow, 365),
      status: 'active',
      refundSuperseded: true,
      refundSupersededAt: addDays(baseNow, 2),
      createdAt: baseNow,
    };
    const passBRefunded: RawEntitlementInput = {
      entitlementId: 'ent_pass_b',
      paymentId: 'pay_pass_b',
      kind: 'pass',
      planKey: 'team',
      billingCategory: 'multi_year',
      seats: 10,
      durationDays: 730,
      startsAt: addDays(baseNow, 365),
      expiresAt: addDays(baseNow, 1095),
      status: 'refunded',
      refundedAt: addDays(baseNow, 4),
      createdAt: addDays(baseNow, 2),
    };

    // Even after Pass B is refunded and Pass A is the only live pass, Pass A stays permanently un-refundable
    const afterBRefunded = recalculateEntitlementsPure([passA, passBRefunded], addDays(baseNow, 5));
    expect(afterBRefunded.activePass?.entitlementId).toBe('ent_pass_a');
    expect(afterBRefunded.activePass?.refundEligible).toBe(false);
    expect(afterBRefunded.activePass?.refundSuperseded).toBe(true);
    expect(afterBRefunded.activePass?.refundBlockedReason).toBe(
      'Refund unavailable — superseded by newer pass'
    );

    // Admin Giveaways classify strictly by duration: +30d => monthly (even on team/starter planKey), +365d/+730d => multi_year
    expect(
      resolveEntitlementBillingCategory({
        kind: 'admin_grant',
        planKey: 'team',
        durationDays: 30,
      })
    ).toBe('monthly');
    expect(
      resolveEntitlementBillingCategory({
        kind: 'admin_grant',
        planKey: 'starter',
        durationDays: 30,
      })
    ).toBe('monthly');
    expect(
      resolveEntitlementBillingCategory({
        kind: 'admin_grant',
        planKey: 'custom',
        durationDays: 365,
      })
    ).toBe('multi_year');
    expect(
      resolveEntitlementBillingCategory({
        kind: 'admin_grant',
        planKey: 'team',
        durationDays: 730,
      })
    ).toBe('multi_year');
  });
});





