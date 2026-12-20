import {
  Activity,
  Company,
  Contact,
  CurrencyCode,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  PipelineStageConfig,
  Workspace,
} from '../types/crm';
import { convertToBaseCurrency, roundCurrencyAmount } from './currency';
import { formatCompactCurrency, getStageStatus } from './formatters';

export interface DashboardMonthlyBucket {
  monthKey: string;
  month: string;
  label: string;
  raw: number;
  heightPct: number;
  dealsCount: number;
}

export interface DashboardStageRow {
  stage: string;
  kind: PipelineStageConfig['kind'];
  probability: number;
  count: number;
  rawValue: number;
  weighted: number;
  widthPct: number;
}

export interface DashboardMetricsResult {
  totalContacts: number;
  totalCompanies: number;
  openCount: number;
  wonCount: number;
  lostCount: number;
  closingThisWeekCount: number;
  totalOpenValue: number;
  weightedForecast: number;
  wonRevenue: number;
  winRate: number | null;
  avgCycleDays: number | null;
  monthlyGoal: number | null;
  goalProgress: number | null;
  openTasksCount: number;
  overdueCount: number;
  recentDeals: Deal[];
  recentActivities: Activity[];
  actionQueue: Activity[];
  monthlyRevenueSeries: DashboardMonthlyBucket[];
  hasAny6MonthWonRevenue: boolean;
  stageBreakdown: DashboardStageRow[];
}

const UTC_MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

export function parseUtcDateKey(raw: unknown): string | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw.toISOString().slice(0, 10);
  }
  if (typeof raw === 'object' && raw !== null && 'toDate' in raw) {
    const fn = (raw as { toDate?: () => Date }).toDate;
    if (typeof fn === 'function') {
      try {
        const d = fn();
        return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : null;
      } catch {
        return null;
      }
    }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const check = new Date(`${trimmed}T00:00:00.000Z`);
      return Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== trimmed
        ? null
        : trimmed;
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
  }
  return null;
}

export function addUtcDaysKey(dateKey: string, days: number): string {
  const base = new Date(`${dateKey}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

function parseTimestampMs(raw: unknown): number {
  if (!raw) return NaN;
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === 'object' && raw !== null && 'toDate' in raw) {
    const fn = (raw as { toDate?: () => Date }).toDate;
    if (typeof fn === 'function') {
      try {
        return fn().getTime();
      } catch {
        return NaN;
      }
    }
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return NaN;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return new Date(`${trimmed}T12:00:00.000Z`).getTime();
    }
    return new Date(trimmed).getTime();
  }
  return NaN;
}

function isRecordDeletedOrArchived(rec: unknown): boolean {
  if (!rec || typeof rec !== 'object') return true;
  const typed = rec as {
    deletedAt?: string | null;
    archived?: boolean;
    isArchived?: boolean;
  };
  return Boolean(typed.deletedAt) || typed.archived === true || typed.isArchived === true;
}

function isMarkedHistoricalDeal(deal: Deal): boolean {
  const typed = deal as Deal & { isHistorical?: boolean; historical?: boolean };
  return typed.isHistorical === true || typed.historical === true;
}

export function resolveEffectiveDealStatus(
  deal: Deal,
  stages: PipelineStageConfig[]
): 'Open' | 'Won' | 'Lost' | 'Historical' {
  const stageStatus = getStageStatus(deal.stage, stages);
  if (deal.status === 'Won' || stageStatus === 'Won') {
    // Preserve Lost if explicitly Marked Lost and not Closed Won, otherwise Closed Won stage never counts as active Open
    if (deal.status === 'Lost' && stageStatus !== 'Won') return 'Lost';
    return 'Won';
  }
  if (deal.status === 'Lost' || stageStatus === 'Lost') {
    return 'Lost';
  }
  if (isMarkedHistoricalDeal(deal)) {
    return 'Historical';
  }
  return 'Open';
}

function safeBaseAmount(deal: Deal, baseCurrency: CurrencyCode): number {
  const numericValue =
    typeof deal.value === 'number' && Number.isFinite(deal.value) && deal.value > 0
      ? deal.value
      : 0;
  return convertToBaseCurrency(
    numericValue,
    deal.currencyCode,
    deal.exchangeRateSnapshot,
    baseCurrency
  ).baseAmount;
}

function safeProbability(deal: Deal): number {
  const p = typeof deal.probability === 'number' && Number.isFinite(deal.probability) ? deal.probability : 0;
  return Math.max(0, Math.min(100, p));
}

export function computeDashboardMetrics(params: {
  workspace: Workspace | null;
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  activities: Activity[];
  referenceDate?: Date;
}): DashboardMetricsResult {
  const referenceDate = params.referenceDate ?? new Date();
  const todayUtcKey = referenceDate.toISOString().slice(0, 10);
  const weekEndUtcKey = addUtcDaysKey(todayUtcKey, 6);

  const currency = params.workspace?.baseCurrency || params.workspace?.currency || 'USD';
  const stages =
    params.workspace?.customStages && params.workspace.customStages.length > 0
      ? params.workspace.customStages
      : DEFAULT_PIPELINE_STAGES;

  const activeContacts = params.contacts.filter((c) => !isRecordDeletedOrArchived(c));
  const activeCompanies = params.companies.filter((c) => !isRecordDeletedOrArchived(c));
  const nonDeletedDeals = params.deals.filter((d) => !isRecordDeletedOrArchived(d));
  const nonDeletedActivities = params.activities.filter((a) => !isRecordDeletedOrArchived(a));

  const openDeals: Deal[] = [];
  const wonDeals: Deal[] = [];
  const lostDeals: Deal[] = [];

  for (const deal of nonDeletedDeals) {
    const effStatus = resolveEffectiveDealStatus(deal, stages);
    if (effStatus === 'Open') {
      openDeals.push(deal);
    } else if (effStatus === 'Won') {
      wonDeals.push(deal);
    } else if (effStatus === 'Lost') {
      lostDeals.push(deal);
    }
  }

  const totalOpenValue = roundCurrencyAmount(
    openDeals.reduce((sum, d) => sum + safeBaseAmount(d, currency), 0),
    currency
  );

  const weightedForecast = roundCurrencyAmount(
    openDeals.reduce((sum, d) => sum + (safeBaseAmount(d, currency) * safeProbability(d)) / 100, 0),
    currency
  );

  const wonRevenue = roundCurrencyAmount(
    wonDeals.reduce((sum, d) => sum + safeBaseAmount(d, currency), 0),
    currency
  );

  const closingThisWeekCount = openDeals.filter((d) => {
    const closeKey = parseUtcDateKey(d.expectedCloseDate);
    return closeKey !== null && closeKey >= todayUtcKey && closeKey <= weekEndUtcKey;
  }).length;

  const closedTotal = wonDeals.length + lostDeals.length;
  const winRate = closedTotal > 0 ? Math.round((wonDeals.length / closedTotal) * 100) : null;

  const cycleDays: number[] = [];
  for (const w of wonDeals) {
    const startMs = parseTimestampMs(w.createdAt);
    const endMs = parseTimestampMs(w.closedAt || w.expectedCloseDate || w.updatedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      const diffDays = Math.max(1, Math.round((endMs - startMs) / 86_400_000));
      cycleDays.push(diffDays);
    }
  }
  const avgCycleDays =
    cycleDays.length > 0
      ? Math.round(cycleDays.reduce((s, d) => s + d, 0) / cycleDays.length)
      : null;

  const rawGoal = params.workspace?.monthlyGoal;
  const monthlyGoal =
    typeof rawGoal === 'number' && Number.isFinite(rawGoal) && rawGoal > 0 ? rawGoal : null;
  const goalProgress =
    monthlyGoal !== null ? Math.min(100, Math.round((wonRevenue / monthlyGoal) * 100)) : null;

  const openTasks = nonDeletedActivities.filter((a) => a.status === 'Open');
  const overdueTasks = openTasks.filter((a) => {
    const dueKey = parseUtcDateKey(a.dueDate);
    return dueKey !== null && dueKey < todayUtcKey;
  });

  // Trailing 6 UTC calendar months including referenceDate's UTC month
  const refYear = referenceDate.getUTCFullYear();
  const refMonth = referenceDate.getUTCMonth();
  const rawBuckets: Array<{ monthKey: string; month: string; raw: number; dealsCount: number }> = [];
  for (let i = -5; i <= 0; i++) {
    const d = new Date(Date.UTC(refYear, refMonth + i, 1));
    const y = d.getUTCFullYear();
    const mIdx = d.getUTCMonth();
    const monthKey = `${y}-${String(mIdx + 1).padStart(2, '0')}`;
    rawBuckets.push({
      monthKey,
      month: UTC_MONTH_NAMES[mIdx],
      raw: 0,
      dealsCount: 0,
    });
  }
  const bucketMap = new Map(rawBuckets.map((b) => [b.monthKey, b]));

  for (const w of wonDeals) {
    const dateKey =
      parseUtcDateKey(w.closedAt) ||
      parseUtcDateKey(w.expectedCloseDate) ||
      parseUtcDateKey(w.updatedAt);
    if (!dateKey) continue;
    const monthKey = dateKey.slice(0, 7);
    const target = bucketMap.get(monthKey);
    if (!target) continue;
    target.raw = roundCurrencyAmount(target.raw + safeBaseAmount(w, currency), currency);
    target.dealsCount += 1;
  }

  const maxMonthlyRaw = Math.max(0, ...rawBuckets.map((b) => b.raw));
  const hasAny6MonthWonRevenue = maxMonthlyRaw > 0 || rawBuckets.some((b) => b.dealsCount > 0);

  const monthlyRevenueSeries: DashboardMonthlyBucket[] = rawBuckets.map((b) => ({
    monthKey: b.monthKey,
    month: b.month,
    label: b.raw > 0 ? formatCompactCurrency(b.raw, currency) : formatCompactCurrency(0, currency),
    raw: b.raw,
    heightPct: maxMonthlyRaw > 0 && b.raw > 0 ? Math.max(8, Math.round((b.raw / maxMonthlyRaw) * 100)) : 0,
    dealsCount: b.dealsCount,
  }));

  const activeStages = stages.filter((s) => s.kind !== 'lost');
  const stageRowsRaw = activeStages.map((s) => {
    const stageDeals = nonDeletedDeals.filter((d) => {
      if (d.stage !== s.stage) return false;
      const effStatus = resolveEffectiveDealStatus(d, stages);
      if (s.kind === 'won') return effStatus === 'Won';
      return effStatus === 'Open';
    });
    const rawValue = roundCurrencyAmount(
      stageDeals.reduce((sum, d) => sum + safeBaseAmount(d, currency), 0),
      currency
    );
    const weighted = roundCurrencyAmount(
      stageDeals.reduce((sum, d) => sum + (safeBaseAmount(d, currency) * safeProbability(d)) / 100, 0),
      currency
    );
    return {
      stage: s.stage,
      kind: s.kind,
      probability: s.defaultProbability,
      count: stageDeals.length,
      rawValue,
      weighted,
    };
  });
  const maxStageVal = Math.max(0, ...stageRowsRaw.map((r) => r.rawValue));
  const stageBreakdown: DashboardStageRow[] = stageRowsRaw.map((r) => ({
    ...r,
    widthPct:
      maxStageVal > 0 && r.rawValue > 0
        ? Math.max(6, Math.round((r.rawValue / maxStageVal) * 100))
        : r.count > 0
          ? 6
          : 0,
  }));

  const actionQueue = [...openTasks]
    .sort((a, b) => (parseUtcDateKey(a.dueDate) || '9999-99-99').localeCompare(parseUtcDateKey(b.dueDate) || '9999-99-99'))
    .slice(0, 5);

  const recentDeals = [...openDeals]
    .sort((a, b) => {
      const tA = parseTimestampMs(a.updatedAt) || 0;
      const tB = parseTimestampMs(b.updatedAt) || 0;
      return tB - tA || (b.expectedCloseDate || '').localeCompare(a.expectedCloseDate || '');
    })
    .slice(0, 6);

  const recentActivities = [...nonDeletedActivities]
    .sort((a, b) => {
      const tA = parseTimestampMs(a.createdAt) || 0;
      const tB = parseTimestampMs(b.createdAt) || 0;
      return tB - tA || (b.dueDate || '').localeCompare(a.dueDate || '');
    })
    .slice(0, 5);

  return {
    totalContacts: activeContacts.length,
    totalCompanies: activeCompanies.length,
    openCount: openDeals.length,
    wonCount: wonDeals.length,
    lostCount: lostDeals.length,
    closingThisWeekCount,
    totalOpenValue,
    weightedForecast,
    wonRevenue,
    winRate,
    avgCycleDays,
    monthlyGoal,
    goalProgress,
    openTasksCount: openTasks.length,
    overdueCount: overdueTasks.length,
    recentDeals,
    recentActivities,
    actionQueue,
    monthlyRevenueSeries,
    hasAny6MonthWonRevenue,
    stageBreakdown,
  };
}
