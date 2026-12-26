import {
  Contact,
  CurrencyCode,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  LEAD_SOURCES,
  PipelineStageConfig,
  TeamMember,
} from '../types/crm';
import { convertToBaseCurrency, roundCurrencyAmount } from './currency';
import { parseUtcDateKey, resolveEffectiveDealStatus } from './dashboardMetrics';

export interface StageConversionRow {
  stage: string;
  kind: PipelineStageConfig['kind'];
  probability: number;
  count: number;
  total: number;
  weighted: number;
  avg: number;
  conversionPct: number | null;
}

export interface MonthlyRevenueBucket {
  monthKey: string; // YYYY-MM
  label: string;    // e.g. Oct '26
  wonRevenue: number;
  weightedForecast: number;
  wonCount: number;
  openCount: number;
}

export interface SourcePerformanceRow {
  source: string;
  contacts: number;
  deals: number;
  openVal: number;
  wonVal: number;
  avgScore: number;
}

export interface RepLeaderboardRow {
  repName: string;
  email: string;
  role: string;
  monthlyQuota: number;
  active: boolean;
  totalDeals: number;
  wonCount: number;
  lostCount: number;
  openCount: number;
  wonRevenue: number;
  winRate: number;
  avgDealSize: number;
  avgDaysToClose: number | null;
}

function isDeletedOrArchived(rec: unknown): boolean {
  if (!rec || typeof rec !== 'object') return true;
  const typed = rec as {
    deletedAt?: string | null;
    archived?: boolean;
    isArchived?: boolean;
  };
  return Boolean(typed.deletedAt) || typed.archived === true || typed.isArchived === true;
}

function dealBaseAmount(deal: Deal, baseCurrency: CurrencyCode): number {
  const safeVal = typeof deal.value === 'number' && Number.isFinite(deal.value) && deal.value > 0 ? deal.value : 0;
  return convertToBaseCurrency(
    safeVal,
    deal.currencyCode,
    deal.exchangeRateSnapshot,
    baseCurrency
  ).baseAmount;
}

function dealProbability(deal: Deal): number {
  const p = typeof deal.probability === 'number' && Number.isFinite(deal.probability) ? deal.probability : 0;
  return Math.max(0, Math.min(100, p));
}

export function computeStageConversionFunnel(
  deals: Deal[],
  stages: PipelineStageConfig[],
  baseCurrency: CurrencyCode
): StageConversionRow[] {
  const liveDeals = deals.filter((d) => !isDeletedOrArchived(d));
  const activeStages = stages.filter((s) => s.kind !== 'lost');
  return activeStages.map((s, idx) => {
    const subset = liveDeals.filter((d) => {
      if (d.stage !== s.stage) return false;
      const effStatus = resolveEffectiveDealStatus(d, stages);
      if (s.kind === 'won') return effStatus === 'Won';
      return effStatus === 'Open';
    });
    const total = roundCurrencyAmount(
      subset.reduce((acc, d) => acc + dealBaseAmount(d, baseCurrency), 0),
      baseCurrency
    );
    const weighted = roundCurrencyAmount(
      subset.reduce((acc, d) => acc + (dealBaseAmount(d, baseCurrency) * dealProbability(d)) / 100, 0),
      baseCurrency
    );
    const avg = subset.length > 0 ? roundCurrencyAmount(total / subset.length, baseCurrency) : 0;

    let conversionPct: number | null = null;
    if (idx > 0) {
      const prevStages = new Set(activeStages.slice(idx - 1).map((st) => st.stage));
      const currStages = new Set(activeStages.slice(idx).map((st) => st.stage));
      const prevReach = liveDeals.filter(
        (d) => prevStages.has(d.stage) && resolveEffectiveDealStatus(d, stages) !== 'Historical'
      ).length;
      const currReach = liveDeals.filter(
        (d) => currStages.has(d.stage) && resolveEffectiveDealStatus(d, stages) !== 'Historical'
      ).length;
      conversionPct = prevReach > 0 ? Math.min(100, Math.round((currReach / prevReach) * 100)) : 0;
    }

    return {
      stage: s.stage,
      kind: s.kind,
      probability: s.defaultProbability,
      count: subset.length,
      total,
      weighted,
      avg,
      conversionPct,
    };
  });
}

export function computeMonthlyRevenueSeries(
  deals: Deal[],
  baseCurrency: CurrencyCode,
  referenceDate: Date = new Date(),
  monthCount = 6,
  stages: PipelineStageConfig[] = DEFAULT_PIPELINE_STAGES
): MonthlyRevenueBucket[] {
  const buckets: MonthlyRevenueBucket[] = [];
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const refYear = referenceDate.getUTCFullYear();
  const refMonth = referenceDate.getUTCMonth();
  const startOffset = -(monthCount - 2); // e.g. -4..+1 for 6 months in UTC
  for (let i = 0; i < monthCount; i++) {
    const d = new Date(Date.UTC(refYear, refMonth + startOffset + i, 1));
    const year = d.getUTCFullYear();
    const monthIdx = d.getUTCMonth();
    const key = `${year}-${String(monthIdx + 1).padStart(2, '0')}`;
    buckets.push({
      monthKey: key,
      label: `${monthNames[monthIdx]} '${String(year).slice(-2)}`,
      wonRevenue: 0,
      weightedForecast: 0,
      wonCount: 0,
      openCount: 0,
    });
  }

  const bucketMap = new Map(buckets.map((b) => [b.monthKey, b]));
  const currentMonthKey = `${refYear}-${String(refMonth + 1).padStart(2, '0')}`;

  for (const deal of deals) {
    if (isDeletedOrArchived(deal)) continue;
    const effStatus = resolveEffectiveDealStatus(deal, stages);
    if (effStatus === 'Lost' || effStatus === 'Historical') continue;

    const rawDateKey =
      effStatus === 'Won'
        ? parseUtcDateKey(deal.closedAt) ||
          parseUtcDateKey(deal.expectedCloseDate) ||
          parseUtcDateKey(deal.updatedAt)
        : parseUtcDateKey(deal.expectedCloseDate);

    // Only default to current UTC month if the deal has NO close date at all; never pull historical outside-window dates into current month
    const monthKey = rawDateKey ? rawDateKey.slice(0, 7) : currentMonthKey;
    const target = bucketMap.get(monthKey);
    if (!target) continue;

    const val = dealBaseAmount(deal, baseCurrency);
    if (effStatus === 'Won') {
      target.wonRevenue = roundCurrencyAmount(target.wonRevenue + val, baseCurrency);
      target.wonCount += 1;
    } else if (effStatus === 'Open') {
      const wtd = (val * dealProbability(deal)) / 100;
      target.weightedForecast = roundCurrencyAmount(target.weightedForecast + wtd, baseCurrency);
      target.openCount += 1;
    }
  }

  return buckets;
}

export function computeLeadSourceRows(
  contacts: Contact[],
  deals: Deal[],
  baseCurrency: CurrencyCode,
  stages: PipelineStageConfig[] = DEFAULT_PIPELINE_STAGES
): SourcePerformanceRow[] {
  const liveContacts = contacts.filter((c) => !isDeletedOrArchived(c));
  const liveDeals = deals.filter((d) => !isDeletedOrArchived(d));
  return LEAD_SOURCES.map((src) => {
    const srcContacts = liveContacts.filter((c) => c.source === src);
    const srcDeals = liveDeals.filter((d) => d.source === src);
    const wonVal = roundCurrencyAmount(
      srcDeals
        .filter((d) => resolveEffectiveDealStatus(d, stages) === 'Won')
        .reduce((s, d) => s + dealBaseAmount(d, baseCurrency), 0),
      baseCurrency
    );
    const openVal = roundCurrencyAmount(
      srcDeals
        .filter((d) => resolveEffectiveDealStatus(d, stages) === 'Open')
        .reduce((s, d) => s + dealBaseAmount(d, baseCurrency), 0),
      baseCurrency
    );
    const avgScore =
      srcContacts.length > 0
        ? Math.round(srcContacts.reduce((s, c) => s + (Number.isFinite(c.leadScore) ? c.leadScore : 0), 0) / srcContacts.length)
        : 0;

    return {
      source: src,
      contacts: srcContacts.length,
      deals: srcDeals.length,
      openVal,
      wonVal,
      avgScore,
    };
  })
    .filter((r) => r.contacts > 0 || r.deals > 0)
    .sort((a, b) => b.wonVal + b.openVal - (a.wonVal + a.openVal));
}

export function computeRepLeaderboard(
  deals: Deal[],
  teamMembers: TeamMember[],
  baseCurrency: CurrencyCode,
  stages: PipelineStageConfig[] = DEFAULT_PIPELINE_STAGES
): RepLeaderboardRow[] {
  const liveDeals = deals.filter((d) => !isDeletedOrArchived(d));
  const repMap = new Map<
    string,
    {
      repName: string;
      email: string;
      role: string;
      monthlyQuota: number;
      active: boolean;
      deals: Deal[];
    }
  >();

  for (const m of teamMembers) {
    const key = m.name.trim().toLowerCase() || m.id;
    repMap.set(key, {
      repName: m.name,
      email: m.email,
      role: m.role,
      monthlyQuota: m.monthlyQuota,
      active: m.active,
      deals: [],
    });
  }

  for (const deal of liveDeals) {
    const effStatus = resolveEffectiveDealStatus(deal, stages);
    if (effStatus === 'Historical') continue;
    const name = (deal.ownerName || 'Workspace Owner').trim();
    const key = name.toLowerCase();
    const existing = repMap.get(key);
    if (existing) {
      existing.deals.push(deal);
    } else {
      repMap.set(key, {
        repName: name,
        email: '',
        role: 'Account Owner',
        monthlyQuota: 0,
        active: true,
        deals: [deal],
      });
    }
  }

  const rows: RepLeaderboardRow[] = Array.from(repMap.values()).map((entry) => {
    const won = entry.deals.filter((d) => resolveEffectiveDealStatus(d, stages) === 'Won');
    const lost = entry.deals.filter((d) => resolveEffectiveDealStatus(d, stages) === 'Lost');
    const open = entry.deals.filter((d) => resolveEffectiveDealStatus(d, stages) === 'Open');

    const wonRevenue = roundCurrencyAmount(
      won.reduce((sum, d) => sum + dealBaseAmount(d, baseCurrency), 0),
      baseCurrency
    );
    const closedCount = won.length + lost.length;
    const winRate = closedCount > 0 ? Math.round((won.length / closedCount) * 100) : 0;
    const avgDealSize = won.length > 0 ? roundCurrencyAmount(wonRevenue / won.length, baseCurrency) : 0;

    const cycleDays: number[] = [];
    for (const w of won) {
      const startMs = w.createdAt ? new Date(w.createdAt).getTime() : NaN;
      const closeKey = parseUtcDateKey(w.closedAt) || parseUtcDateKey(w.expectedCloseDate);
      const endDate = closeKey
        ? new Date(`${closeKey}T12:00:00.000Z`).getTime()
        : w.updatedAt
          ? new Date(w.updatedAt).getTime()
          : NaN;
      if (Number.isFinite(startMs) && Number.isFinite(endDate)) {
        const diffDays = Math.max(1, Math.round(Math.abs(endDate - startMs) / 86_400_000));
        cycleDays.push(diffDays);
      }
    }
    const avgDaysToClose =
      cycleDays.length > 0
        ? Math.round(cycleDays.reduce((s, d) => s + d, 0) / cycleDays.length)
        : null;

    return {
      repName: entry.repName,
      email: entry.email,
      role: entry.role,
      monthlyQuota: entry.monthlyQuota,
      active: entry.active,
      totalDeals: entry.deals.length,
      wonCount: won.length,
      lostCount: lost.length,
      openCount: open.length,
      wonRevenue,
      winRate,
      avgDealSize,
      avgDaysToClose,
    };
  });

  return rows.sort((a, b) => b.wonRevenue - a.wonRevenue || b.winRate - a.winRate || b.wonCount - a.wonCount);
}
