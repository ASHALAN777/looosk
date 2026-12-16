import { coerceDateOrNull } from './billingPlans.ts';

export interface RawMasterPaymentRecord {
  id?: string;
  amountCents?: unknown;
  status?: unknown;
  kind?: unknown;
  currency?: unknown;
  createdAt?: unknown;
  refundedAt?: unknown;
  tier?: unknown;
  planKey?: unknown;
  planName?: unknown;
}

export interface RevenuePeriodMetrics {
  grossCents: number;
  refundedCents: number;
  netCents: number;
  paidCount: number;
  refundCount: number;
  previousNetCents: number;
  growthPct: number | null;
  signupsCount: number;
  previousSignupsCount: number;
  signupsGrowthPct: number | null;
}

export interface RevenueTimelinePoint {
  key: string;
  label: string;
  grossCents: number;
  refundedCents: number;
  netCents: number;
  paidCount: number;
  refundCount: number;
  signups: number;
}

export interface MasterRevenueAnalytics {
  currency: 'USD';
  generatedAt: string;
  last7d: RevenuePeriodMetrics;
  last30d: RevenuePeriodMetrics;
  allTime: RevenuePeriodMetrics;
  timelines: {
    daily7d: RevenueTimelinePoint[];
    daily30d: RevenueTimelinePoint[];
    weeklyAllTime: RevenueTimelinePoint[];
    monthlyAllTime: RevenueTimelinePoint[];
  };
}

interface NormalizedPaidEvent {
  createdAtMs: number;
  refundedAtMs: number | null;
  amountCents: number;
  isRefunded: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function toUtcDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatUtcDayLabel(ms: number): string {
  const d = new Date(ms);
  return `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function startOfUtcDayMs(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0);
}

function startOfUtcWeekMs(ms: number): number {
  const dayStart = startOfUtcDayMs(ms);
  const d = new Date(dayStart);
  const dow = d.getUTCDay(); // 0=Sun..6=Sat
  const offsetToMonday = (dow + 6) % 7;
  return dayStart - offsetToMonday * DAY_MS;
}

function toUtcMonthKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function formatUtcMonthLabel(ms: number): string {
  const d = new Date(ms);
  return `${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function computeGrowthPct(current: number, previous: number): number | null {
  if (previous === 0) {
    if (current > 0) return 100;
    if (current < 0) return -100;
    return 0;
  }
  const raw = ((current - previous) / Math.abs(previous)) * 100;
  return Math.round(raw * 10) / 10;
}

function normalizePaidEvents(payments: RawMasterPaymentRecord[], fallbackNowMs: number): NormalizedPaidEvent[] {
  const events: NormalizedPaidEvent[] = [];
  for (const p of payments) {
    if (!p || typeof p !== 'object') continue;
    const status = typeof p.status === 'string' ? p.status.trim().toLowerCase() : '';
    const kind = typeof p.kind === 'string' ? p.kind.trim().toLowerCase() : '';
    if (
      kind === 'admin_grant' ||
      kind === 'license' ||
      kind === 'refund' ||
      kind === 'override' ||
      status === 'granted' ||
      status === 'overridden'
    ) {
      continue;
    }
    if (status !== 'succeeded' && status !== 'refunded') continue;

    let amount = Number(p.amountCents);
    const tier =
      typeof p.tier === 'string' && p.tier.trim()
        ? p.tier.trim().toLowerCase()
        : typeof p.planKey === 'string'
          ? p.planKey.trim().toLowerCase()
          : '';
    const planName = typeof p.planName === 'string' ? p.planName.trim().toLowerCase() : '';
    const currency = typeof p.currency === 'string' ? p.currency.trim().toUpperCase() : '';

    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000 || currency === 'INR') {
      if (tier === 'custom' || planName.includes('30-day')) amount = 900;
      else if (tier === 'starter' || planName.includes('starter')) amount = 3900;
      else if (tier === 'team' || planName.includes('team')) amount = 7900;
      else if (tier === 'growth' || planName.includes('growing')) amount = 14900;
      else if (tier === 'enterprise' || planName.includes('enterprise')) amount = 49900;
      else if (kind === 'extra_seats' || planName.includes('extra')) amount = 399;
      else amount = 100;
    }

    const createdAt = coerceDateOrNull(p.createdAt);
    if (!createdAt) continue;
    const createdAtMs = createdAt.getTime();
    if (!Number.isFinite(createdAtMs) || createdAtMs > fallbackNowMs + 7 * DAY_MS) continue;

    const isRefunded = status === 'refunded';
    const refundedDate = isRefunded ? coerceDateOrNull(p.refundedAt) || createdAt : null;
    events.push({
      createdAtMs,
      refundedAtMs: refundedDate ? refundedDate.getTime() : null,
      amountCents: Math.round(amount),
      isRefunded,
    });
  }
  return events;
}

function summarizeWindow(
  events: NormalizedPaidEvent[],
  signupMsList: number[],
  startMs: number | null,
  endMs: number
): {
  grossCents: number;
  refundedCents: number;
  netCents: number;
  paidCount: number;
  refundCount: number;
  signupsCount: number;
} {
  let grossCents = 0;
  let refundedCents = 0;
  let paidCount = 0;
  let refundCount = 0;

  for (const ev of events) {
    const inCreated =
      (startMs === null || ev.createdAtMs >= startMs) && ev.createdAtMs <= endMs;
    if (inCreated) {
      grossCents += ev.amountCents;
      paidCount += 1;
    }
    if (ev.isRefunded && ev.refundedAtMs !== null) {
      const inRefund =
        (startMs === null || ev.refundedAtMs >= startMs) && ev.refundedAtMs <= endMs;
      if (inRefund) {
        refundedCents += ev.amountCents;
        refundCount += 1;
      }
    }
  }

  let signupsCount = 0;
  for (const ts of signupMsList) {
    if ((startMs === null || ts >= startMs) && ts <= endMs) {
      signupsCount += 1;
    }
  }

  return {
    grossCents,
    refundedCents,
    netCents: grossCents - refundedCents,
    paidCount,
    refundCount,
    signupsCount,
  };
}

function buildPeriodMetrics(
  events: NormalizedPaidEvent[],
  signupMsList: number[],
  nowMs: number,
  windowDays: number | null
): RevenuePeriodMetrics {
  if (windowDays === null) {
    const all = summarizeWindow(events, signupMsList, null, nowMs);
    return {
      ...all,
      previousNetCents: 0,
      growthPct: null,
      previousSignupsCount: 0,
      signupsGrowthPct: null,
    };
  }
  const spanMs = windowDays * DAY_MS;
  const currentStart = nowMs - spanMs;
  const prevStart = currentStart - spanMs;
  const curr = summarizeWindow(events, signupMsList, currentStart, nowMs);
  const prev = summarizeWindow(events, signupMsList, prevStart, currentStart - 1);
  return {
    ...curr,
    previousNetCents: prev.netCents,
    growthPct: computeGrowthPct(curr.netCents, prev.netCents),
    previousSignupsCount: prev.signupsCount,
    signupsGrowthPct: computeGrowthPct(curr.signupsCount, prev.signupsCount),
  };
}

function buildDailyTimeline(
  events: NormalizedPaidEvent[],
  signupMsList: number[],
  todayStartMs: number,
  days: number
): RevenueTimelinePoint[] {
  const buckets = new Map<string, RevenueTimelinePoint>();
  const orderedKeys: string[] = [];

  for (let i = days - 1; i >= 0; i -= 1) {
    const dayMs = todayStartMs - i * DAY_MS;
    const key = toUtcDayKey(dayMs);
    orderedKeys.push(key);
    buckets.set(key, {
      key,
      label: formatUtcDayLabel(dayMs),
      grossCents: 0,
      refundedCents: 0,
      netCents: 0,
      paidCount: 0,
      refundCount: 0,
      signups: 0,
    });
  }

  for (const ev of events) {
    const chargeKey = toUtcDayKey(ev.createdAtMs);
    const chargeBucket = buckets.get(chargeKey);
    if (chargeBucket) {
      chargeBucket.grossCents += ev.amountCents;
      chargeBucket.netCents += ev.amountCents;
      chargeBucket.paidCount += 1;
    }
    if (ev.isRefunded && ev.refundedAtMs !== null) {
      const refundKey = toUtcDayKey(ev.refundedAtMs);
      const refundBucket = buckets.get(refundKey);
      if (refundBucket) {
        refundBucket.refundedCents += ev.amountCents;
        refundBucket.netCents -= ev.amountCents;
        refundBucket.refundCount += 1;
      }
    }
  }

  for (const ts of signupMsList) {
    const bucket = buckets.get(toUtcDayKey(ts));
    if (bucket) {
      bucket.signups += 1;
    }
  }

  return orderedKeys.map((k) => buckets.get(k)!);
}

function buildWeeklyAllTimeTimeline(
  events: NormalizedPaidEvent[],
  signupMsList: number[],
  nowMs: number
): RevenueTimelinePoint[] {
  const currentWeekMs = startOfUtcWeekMs(nowMs);
  const allTimestamps = [
    ...events.map((e) => e.createdAtMs),
    ...events.map((e) => e.refundedAtMs).filter((v): v is number => v !== null),
    ...signupMsList,
  ];
  const minRawMs = allTimestamps.length > 0 ? Math.min(...allTimestamps) : currentWeekMs;
  const earliestWeekMs = Math.max(
    startOfUtcWeekMs(minRawMs),
    currentWeekMs - 51 * 7 * DAY_MS
  );
  const defaultMinWeekMs = currentWeekMs - 7 * 7 * DAY_MS; // minimum 8 weeks
  const startWeekMs = Math.min(earliestWeekMs, defaultMinWeekMs);

  const buckets = new Map<string, RevenueTimelinePoint>();
  const orderedKeys: string[] = [];
  for (let wMs = startWeekMs; wMs <= currentWeekMs; wMs += 7 * DAY_MS) {
    const key = toUtcDayKey(wMs);
    orderedKeys.push(key);
    buckets.set(key, {
      key,
      label: formatUtcDayLabel(wMs),
      grossCents: 0,
      refundedCents: 0,
      netCents: 0,
      paidCount: 0,
      refundCount: 0,
      signups: 0,
    });
  }

  for (const ev of events) {
    const chargeKey = toUtcDayKey(startOfUtcWeekMs(ev.createdAtMs));
    const chargeBucket = buckets.get(chargeKey);
    if (chargeBucket) {
      chargeBucket.grossCents += ev.amountCents;
      chargeBucket.netCents += ev.amountCents;
      chargeBucket.paidCount += 1;
    }
    if (ev.isRefunded && ev.refundedAtMs !== null) {
      const refundKey = toUtcDayKey(startOfUtcWeekMs(ev.refundedAtMs));
      const refundBucket = buckets.get(refundKey);
      if (refundBucket) {
        refundBucket.refundedCents += ev.amountCents;
        refundBucket.netCents -= ev.amountCents;
        refundBucket.refundCount += 1;
      }
    }
  }

  for (const ts of signupMsList) {
    const key = toUtcDayKey(startOfUtcWeekMs(ts));
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.signups += 1;
    }
  }

  return orderedKeys.map((k) => buckets.get(k)!);
}

function buildMonthlyAllTimeTimeline(
  events: NormalizedPaidEvent[],
  signupMsList: number[],
  nowMs: number
): RevenueTimelinePoint[] {
  const nowDate = new Date(nowMs);
  const endYear = nowDate.getUTCFullYear();
  const endMonth = nowDate.getUTCMonth();

  const allTimestamps = [
    ...events.map((e) => e.createdAtMs),
    ...events.map((e) => e.refundedAtMs).filter((v): v is number => v !== null),
    ...signupMsList,
  ];
  const minRawMs = allTimestamps.length > 0 ? Math.min(...allTimestamps) : nowMs;
  const minDate = new Date(minRawMs);

  let startYear = minDate.getUTCFullYear();
  let startMonth = minDate.getUTCMonth();

  // Ensure at least 6 months, capped at 36 months
  const monthsSpan = (endYear - startYear) * 12 + (endMonth - startMonth) + 1;
  if (monthsSpan < 6) {
    const adjusted = new Date(Date.UTC(endYear, endMonth - 5, 1));
    startYear = adjusted.getUTCFullYear();
    startMonth = adjusted.getUTCMonth();
  } else if (monthsSpan > 36) {
    const adjusted = new Date(Date.UTC(endYear, endMonth - 35, 1));
    startYear = adjusted.getUTCFullYear();
    startMonth = adjusted.getUTCMonth();
  }

  const buckets = new Map<string, RevenueTimelinePoint>();
  const orderedKeys: string[] = [];

  let cursor = new Date(Date.UTC(startYear, startMonth, 1));
  const endLimit = Date.UTC(endYear, endMonth, 1);
  while (cursor.getTime() <= endLimit) {
    const ms = cursor.getTime();
    const key = toUtcMonthKey(ms);
    orderedKeys.push(key);
    buckets.set(key, {
      key,
      label: formatUtcMonthLabel(ms),
      grossCents: 0,
      refundedCents: 0,
      netCents: 0,
      paidCount: 0,
      refundCount: 0,
      signups: 0,
    });
    cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
  }

  for (const ev of events) {
    const chargeBucket = buckets.get(toUtcMonthKey(ev.createdAtMs));
    if (chargeBucket) {
      chargeBucket.grossCents += ev.amountCents;
      chargeBucket.netCents += ev.amountCents;
      chargeBucket.paidCount += 1;
    }
    if (ev.isRefunded && ev.refundedAtMs !== null) {
      const refundBucket = buckets.get(toUtcMonthKey(ev.refundedAtMs));
      if (refundBucket) {
        refundBucket.refundedCents += ev.amountCents;
        refundBucket.netCents -= ev.amountCents;
        refundBucket.refundCount += 1;
      }
    }
  }

  for (const ts of signupMsList) {
    const bucket = buckets.get(toUtcMonthKey(ts));
    if (bucket) {
      bucket.signups += 1;
    }
  }

  return orderedKeys.map((k) => buckets.get(k)!);
}

export function computeMasterRevenueAnalytics(params: {
  payments: RawMasterPaymentRecord[];
  signupDates?: Array<string | Date | number | null | undefined>;
  now?: Date;
}): MasterRevenueAnalytics {
  const nowDate = params.now || new Date();
  const nowMs = nowDate.getTime();
  const todayStartMs = startOfUtcDayMs(nowMs);
  const events = normalizePaidEvents(params.payments || [], nowMs);

  const signupMsList: number[] = [];
  for (const rawDate of params.signupDates || []) {
    const parsed = coerceDateOrNull(rawDate);
    if (parsed && Number.isFinite(parsed.getTime()) && parsed.getTime() <= nowMs + 7 * DAY_MS) {
      signupMsList.push(parsed.getTime());
    }
  }

  return {
    currency: 'USD',
    generatedAt: nowDate.toISOString(),
    last7d: buildPeriodMetrics(events, signupMsList, nowMs, 7),
    last30d: buildPeriodMetrics(events, signupMsList, nowMs, 30),
    allTime: buildPeriodMetrics(events, signupMsList, nowMs, null),
    timelines: {
      daily7d: buildDailyTimeline(events, signupMsList, todayStartMs, 7),
      daily30d: buildDailyTimeline(events, signupMsList, todayStartMs, 30),
      weeklyAllTime: buildWeeklyAllTimeTimeline(events, signupMsList, nowMs),
      monthlyAllTime: buildMonthlyAllTimeTimeline(events, signupMsList, nowMs),
    },
  };
}
