import { describe, expect, it } from 'vitest';
import { computeMasterRevenueAnalytics } from '../../src/lib/masterRevenue.ts';

describe('Master Console Revenue & Growth Analytics', () => {
  const now = new Date('2026-12-15T12:00:00.000Z');
  const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

  it('excludes $0 admin grants and license activations, and subtracts refunded payments', () => {
    const analytics = computeMasterRevenueAnalytics({
      now,
      payments: [
        // Last 7d settled Dodo payments: $79 + $149 = $228
        { amountCents: 7900, status: 'succeeded', kind: 'plan', createdAt: daysAgo(1) },
        { amountCents: 14900, status: 'succeeded', kind: 'plan', createdAt: daysAgo(3) },
        // Refunded payment inside last 7d ($39 charged & refunded => net $0)
        {
          amountCents: 3900,
          status: 'refunded',
          kind: 'plan',
          createdAt: daysAgo(2),
          refundedAt: daysAgo(1),
        },
        // Admin-gifted $0 pass (must never count as paid revenue)
        { amountCents: 0, status: 'granted', kind: 'admin_grant', createdAt: daysAgo(1) },
        // Edge guard: admin_grant even if malformed positive amountCents
        { amountCents: 7900, status: 'granted', kind: 'admin_grant', createdAt: daysAgo(1) },
        // License key ($0)
        { amountCents: 0, status: 'succeeded', kind: 'license', createdAt: daysAgo(2) },
        // Previous 7d window (day 10): $39 + $14.99 = $53.99
        { amountCents: 3900, status: 'succeeded', kind: 'plan', createdAt: daysAgo(10) },
        { amountCents: 1499, status: 'succeeded', kind: 'extra_seats', createdAt: daysAgo(11) },
        // Older than 30d (day 45): $499 Enterprise pass
        { amountCents: 49900, status: 'succeeded', kind: 'plan', createdAt: daysAgo(45) },
      ],
      signupDates: [daysAgo(1), daysAgo(1), daysAgo(10), daysAgo(45)],
    });

    // Last 7d: gross = 7900 + 14900 + 3900 = 26700; refunded = 3900; net = 22800 ($228.00)
    expect(analytics.last7d.grossCents).toBe(26700);
    expect(analytics.last7d.refundedCents).toBe(3900);
    expect(analytics.last7d.netCents).toBe(22800);
    expect(analytics.last7d.paidCount).toBe(3);
    expect(analytics.last7d.refundCount).toBe(1);
    expect(analytics.last7d.previousNetCents).toBe(5399);
    // Growth vs prev 7d: (22800 - 5399) / 5399 * 100 = 322.3%
    expect(analytics.last7d.growthPct).toBeCloseTo(322.3, 1);
    expect(analytics.last7d.signupsCount).toBe(2);

    // Last 30d: net = 22800 + 3900 + 1499 = 28199 ($281.99)
    expect(analytics.last30d.netCents).toBe(28199);
    expect(analytics.last30d.refundedCents).toBe(3900);
    expect(analytics.last30d.previousNetCents).toBe(49900);
    expect(analytics.last30d.signupsCount).toBe(3);

    // All-time: net = 28199 + 49900 = 78099 ($780.99)
    expect(analytics.allTime.netCents).toBe(78099);
    expect(analytics.allTime.refundedCents).toBe(3900);
    expect(analytics.allTime.growthPct).toBeNull();
    expect(analytics.allTime.signupsCount).toBe(4);
  });

  it('produces complete daily 7d/30d and weekly/monthly All-Time timeline buckets', () => {
    const analytics = computeMasterRevenueAnalytics({
      now,
      payments: [
        { amountCents: 900, status: 'succeeded', kind: 'plan', createdAt: now.toISOString() },
      ],
      signupDates: [now.toISOString(), daysAgo(5)],
    });

    expect(analytics.timelines.daily7d).toHaveLength(7);
    expect(analytics.timelines.daily30d).toHaveLength(30);
    expect(analytics.timelines.weeklyAllTime.length).toBeGreaterThanOrEqual(8);
    expect(analytics.timelines.monthlyAllTime.length).toBeGreaterThanOrEqual(6);

    const lastDay = analytics.timelines.daily7d[analytics.timelines.daily7d.length - 1];
    expect(lastDay.netCents).toBe(900);
    expect(lastDay.signups).toBe(1);

    const total7dSignups = analytics.timelines.daily7d.reduce((sum, p) => sum + p.signups, 0);
    expect(total7dSignups).toBe(2);
  });

  it('skips customer refund ledger mirror rows (kind: refund) so surgical refunds never double-deduct and normalizes pack USD prices', () => {
    const analytics = computeMasterRevenueAnalytics({
      now,
      payments: [
        // Legacy INR-inflated custom pass should normalize to $9.00 (900 cents)
        {
          amountCents: 936794,
          currency: 'INR',
          planKey: 'custom',
          status: 'succeeded',
          kind: 'plan',
          createdAt: daysAgo(2),
        },
        // Active Starter ($39) + Refunded Team ($79) with customer-visible mirror refund record
        {
          amountCents: 3900,
          planKey: 'starter',
          status: 'succeeded',
          kind: 'plan',
          createdAt: daysAgo(2),
        },
        {
          amountCents: 7900,
          planKey: 'team',
          status: 'refunded',
          kind: 'plan',
          createdAt: daysAgo(2),
          refundedAt: daysAgo(1),
        },
        {
          amountCents: 7900,
          planKey: 'team',
          status: 'refunded',
          kind: 'refund',
          createdAt: daysAgo(1),
          refundedAt: daysAgo(1),
        },
        // Standalone multi-year extra seats ($14.99) preserved after surgical refund
        {
          amountCents: 1499,
          status: 'succeeded',
          kind: 'extra_seats',
          createdAt: daysAgo(1),
        },
      ],
      signupDates: [daysAgo(2)],
    });

    // Gross: $9 + $39 + $79 + $14.99 = $141.99 (14199 cents)
    // Refunded: $79.00 (7900 cents, NOT 15800)
    // Net: $62.99 (6299 cents)
    expect(analytics.last7d.grossCents).toBe(14199);
    expect(analytics.last7d.refundedCents).toBe(7900);
    expect(analytics.last7d.netCents).toBe(6299);
    expect(analytics.last7d.refundCount).toBe(1);
    expect(analytics.allTime.netCents).toBe(6299);
  });
});

