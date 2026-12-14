import {
  Contact,
  CurrencyCode,
  Deal,
  LEAD_SOURCES,
  PipelineStageConfig,
  TeamMember,
} from '../types/crm';
import { convertToBaseCurrency, roundCurrencyAmount } from './currency';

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
  label: string;    // e.g. Oct 2026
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

function dealBaseAmount(deal: Deal, baseCurrency: CurrencyCode): number {
  return convertToBaseCurrency(
    deal.value,
    deal.currencyCode,
    deal.exchangeRateSnapshot,
    baseCurrency
  ).baseAmount;
}

export function computeStageConversionFunnel(
  deals: Deal[],
  stages: PipelineStageConfig[],
  baseCurrency: CurrencyCode
): StageConversionRow[] {
  const activeStages = stages.filter((s) => s.kind !== 'lost');
  return activeStages.map((s, idx) => {
    const subset = deals.filter((d) => d.stage === s.stage);
    const total = roundCurrencyAmount(
      subset.reduce((acc, d) => acc + dealBaseAmount(d, baseCurrency), 0),
      baseCurrency
    );
    const weighted = roundCurrencyAmount(
      subset.reduce((acc, d) => acc + (dealBaseAmount(d, baseCurrency) * d.probability) / 100, 0),
      baseCurrency
    );
    const avg = subset.length > 0 ? roundCurrencyAmount(total / subset.length, baseCurrency) : 0;

    // Stage-to-stage conversion: deals reaching stage i or later vs stage i-1 or later
    let conversionPct: number | null = null;
    if (idx > 0) {
      const prevStages = new Set(activeStages.slice(idx - 1).map((st) => st.stage));
      const currStages = new Set(activeStages.slice(idx).map((st) => st.stage));
      const prevReach = deals.filter((d) => prevStages.has(d.stage)).length;
      const currReach = deals.filter((d) => currStages.has(d.stage)).length;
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
  monthCount = 6
): MonthlyRevenueBucket[] {
  const buckets: MonthlyRevenueBucket[] = [];
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // Build rolling window centered around recent/upcoming months so both won history & upcoming forecast are visible
  const startOffset = -(monthCount - 2); // e.g., -4..+1 for 6 months
  for (let i = 0; i < monthCount; i++) {
    const d = new Date(referenceDate.getFullYear(), referenceDate.getMonth() + startOffset + i, 1);
    const year = d.getFullYear();
    const month = d.getMonth() + 1;
    const key = `${year}-${String(month).padStart(2, '0')}`;
    buckets.push({
      monthKey: key,
      label: `${monthNames[d.getMonth()]} '${String(year).slice(-2)}`,
      wonRevenue: 0,
      weightedForecast: 0,
      wonCount: 0,
      openCount: 0,
    });
  }

  const bucketMap = new Map(buckets.map((b) => [b.monthKey, b]));

  for (const deal of deals) {
    if (deal.status === 'Lost') continue;
    const rawDate =
      deal.status === 'Won'
        ? (deal.expectedCloseDate || (deal.updatedAt ? new Date(deal.updatedAt).toISOString().slice(0, 10) : ''))
        : deal.expectedCloseDate;
    const monthKey = typeof rawDate === 'string' && rawDate.length >= 7 ? rawDate.slice(0, 7) : '';

    // Fallback to current month bucket if date falls outside window or is missing
    const currentMonthKey = `${referenceDate.getFullYear()}-${String(referenceDate.getMonth() + 1).padStart(2, '0')}`;
    const target = bucketMap.get(monthKey) || bucketMap.get(currentMonthKey);
    if (!target) continue;

    const val = dealBaseAmount(deal, baseCurrency);
    if (deal.status === 'Won') {
      target.wonRevenue = roundCurrencyAmount(target.wonRevenue + val, baseCurrency);
      target.wonCount += 1;
    } else if (deal.status === 'Open') {
      const wtd = (val * (deal.probability || 0)) / 100;
      target.weightedForecast = roundCurrencyAmount(target.weightedForecast + wtd, baseCurrency);
      target.openCount += 1;
    }
  }

  return buckets;
}

export function computeLeadSourceRows(
  contacts: Contact[],
  deals: Deal[],
  baseCurrency: CurrencyCode
): SourcePerformanceRow[] {
  return LEAD_SOURCES.map((src) => {
    const srcContacts = contacts.filter((c) => c.source === src);
    const srcDeals = deals.filter((d) => d.source === src);
    const wonVal = roundCurrencyAmount(
      srcDeals
        .filter((d) => d.status === 'Won')
        .reduce((s, d) => s + dealBaseAmount(d, baseCurrency), 0),
      baseCurrency
    );
    const openVal = roundCurrencyAmount(
      srcDeals
        .filter((d) => d.status === 'Open')
        .reduce((s, d) => s + dealBaseAmount(d, baseCurrency), 0),
      baseCurrency
    );
    const avgScore =
      srcContacts.length > 0
        ? Math.round(srcContacts.reduce((s, c) => s + c.leadScore, 0) / srcContacts.length)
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
  baseCurrency: CurrencyCode
): RepLeaderboardRow[] {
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

  for (const deal of deals) {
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
    const won = entry.deals.filter((d) => d.status === 'Won');
    const lost = entry.deals.filter((d) => d.status === 'Lost');
    const open = entry.deals.filter((d) => d.status === 'Open');

    const wonRevenue = roundCurrencyAmount(
      won.reduce((sum, d) => sum + dealBaseAmount(d, baseCurrency), 0),
      baseCurrency
    );
    const closedCount = won.length + lost.length;
    const winRate = closedCount > 0 ? Math.round((won.length / closedCount) * 100) : 0;
    const avgDealSize = won.length > 0 ? roundCurrencyAmount(wonRevenue / won.length, baseCurrency) : 0;

    // Calculate Avg Days to Close across won deals with valid createdAt & close/updatedAt dates
    const cycleDays: number[] = [];
    for (const w of won) {
      const startMs = w.createdAt ? new Date(w.createdAt).getTime() : NaN;
      const endDate = w.expectedCloseDate
        ? new Date(`${w.expectedCloseDate.slice(0, 10)}T12:00:00`).getTime()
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
