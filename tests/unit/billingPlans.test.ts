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
  resolvePlanSeatBillingCycle,
} from '../../src/lib/billingPlans';
import {
  resolveDodoBaseUrl,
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



