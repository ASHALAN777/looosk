import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  CreditCard,
  DollarSign,
  RotateCcw,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import type {
  MasterRevenueAnalytics,
  RevenueTimelinePoint,
} from '../lib/masterRevenue';

type ChartMetricMode = 'revenue' | 'signups';
type ChartTimeframe = '7d' | '30d' | 'all';

interface MasterRevenueSectionProps {
  revenue: MasterRevenueAnalytics | null;
  loading?: boolean;
  activePaidWorkspaces?: number;
  totalSeatsAllocated?: number;
  verifiedTotal?: number;
  verified7d?: number;
  byosConnectedTotal?: number;
  totalUsers?: number;
}

function formatUsdFromCents(cents: number): string {
  const absDollars = (Math.abs(cents) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return cents < 0 ? `-$${absDollars}` : `$${absDollars}`;
}

function formatCompactUsdFromCents(cents: number): string {
  const dollars = cents / 100;
  if (Math.abs(dollars) >= 1000) {
    return `${dollars < 0 ? '-' : ''}$${(Math.abs(dollars) / 1000).toFixed(1)}k`;
  }
  return `${dollars < 0 ? '-' : ''}$${Math.round(Math.abs(dollars))}`;
}

function formatGrowthText(growthPct: number | null, suffix: string): {
  text: string;
  tone: 'positive' | 'negative' | 'neutral';
} {
  if (growthPct === null) {
    return { text: suffix, tone: 'neutral' };
  }
  if (growthPct > 0) {
    return { text: `+${growthPct.toFixed(1)}% ${suffix}`, tone: 'positive' };
  }
  if (growthPct < 0) {
    return { text: `${growthPct.toFixed(1)}% ${suffix}`, tone: 'negative' };
  }
  return { text: `0.0% ${suffix}`, tone: 'neutral' };
}

export const MasterRevenueSection: React.FC<MasterRevenueSectionProps> = ({
  revenue,
  loading = false,
  activePaidWorkspaces = 0,
  totalSeatsAllocated = 0,
  verifiedTotal = 0,
  verified7d = 0,
  byosConnectedTotal = 0,
  totalUsers = 0,
}) => {
  const [metricMode, setMetricMode] = useState<ChartMetricMode>('revenue');
  const [timeframe, setTimeframe] = useState<ChartTimeframe>('30d');
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);

  const timelinePoints: RevenueTimelinePoint[] = useMemo(() => {
    if (!revenue) return [];
    switch (timeframe) {
      case '7d':
        return revenue.timelines.daily7d;
      case '30d':
        return revenue.timelines.daily30d;
      case 'all':
        return revenue.timelines.monthlyAllTime;
      default:
        return revenue.timelines.daily30d;
    }
  }, [revenue, timeframe]);

  const maxMetricValue = useMemo(() => {
    if (metricMode === 'signups') {
      const max = Math.max(0, ...timelinePoints.map((p) => p.signups));
      return max > 0 ? max : 1;
    }
    const max = Math.max(0, ...timelinePoints.map((p) => Math.max(0, p.netCents)));
    return max > 0 ? max : 100;
  }, [timelinePoints, metricMode]);

  const resolvedActiveIndex = useMemo(() => {
    if (timelinePoints.length === 0) return -1;
    if (selectedIndex !== null && timelinePoints[selectedIndex]) {
      return selectedIndex;
    }
    for (let i = timelinePoints.length - 1; i >= 0; i -= 1) {
      const val = metricMode === 'signups' ? timelinePoints[i].signups : timelinePoints[i].netCents;
      if (val > 0) return i;
    }
    return timelinePoints.length - 1;
  }, [timelinePoints, selectedIndex, metricMode]);

  const activePoint =
    resolvedActiveIndex >= 0 && timelinePoints[resolvedActiveIndex]
      ? timelinePoints[resolvedActiveIndex]
      : null;

  const windowTotals = useMemo(() => {
    return timelinePoints.reduce(
      (acc, p) => {
        acc.netCents += p.netCents;
        acc.refundedCents += p.refundedCents;
        acc.paidCount += p.paidCount;
        acc.signups += p.signups;
        return acc;
      },
      { netCents: 0, refundedCents: 0, paidCount: 0, signups: 0 }
    );
  }, [timelinePoints]);

  const growth30d = formatGrowthText(revenue?.last30d.growthPct ?? null, 'vs prev 30d');
  const growthSignups30d = formatGrowthText(
    revenue?.last30d.signupsGrowthPct ?? null,
    'signups 30d'
  );

  return (
    <section
      aria-label="Revenue and Growth Analytics"
      data-testid="master-revenue-section"
      className="grid grid-cols-1 xl:grid-cols-12 gap-4"
    >
      {/* Left Column: Featured Interactive Vertical Bar Chart */}
      <div className="xl:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col justify-between gap-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <div
                role="tablist"
                aria-label="Hero chart metric"
                className="inline-flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 rounded-lg"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={metricMode === 'revenue'}
                  onClick={() => {
                    setMetricMode('revenue');
                    setSelectedIndex(null);
                  }}
                  className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    metricMode === 'revenue'
                      ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  Net Revenue
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={metricMode === 'signups'}
                  onClick={() => {
                    setMetricMode('signups');
                    setSelectedIndex(null);
                  }}
                  className={`px-3 py-1 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    metricMode === 'signups'
                      ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  Workspace Signups
                </button>
              </div>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-2">
              {metricMode === 'revenue'
                ? 'Settled Dodo checkouts minus refunds in USD (excludes $0 giveaway grants).'
                : 'New verified customer workspaces provisioned across the selected window.'}
            </p>
          </div>

          <div
            role="tablist"
            aria-label="Chart timeframe"
            className="inline-flex items-center gap-0.5 p-0.5 bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 rounded-lg self-start shrink-0"
          >
            {(
              [
                { id: '7d', label: 'Last 7 Days' },
                { id: '30d', label: 'Last 30 Days' },
                { id: 'all', label: 'All-Time' },
              ] as { id: ChartTimeframe; label: string }[]
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={timeframe === opt.id}
                onClick={() => {
                  setTimeframe(opt.id);
                  setSelectedIndex(null);
                }}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  timeframe === opt.id
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Highlighted Headline Summary */}
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="flex items-baseline gap-3">
            <span className="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums tracking-tight">
              {loading && !revenue
                ? '—'
                : metricMode === 'revenue'
                  ? formatUsdFromCents(windowTotals.netCents)
                  : `${windowTotals.signups} workspaces`}
            </span>
            <span className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
              {metricMode === 'revenue'
                ? `${windowTotals.paidCount} paid orders`
                : `${windowTotals.paidCount} paid checkouts`}
            </span>
          </div>

          {activePoint && (
            <div
              data-testid="hero-chart-active-summary"
              className="text-xs font-mono tabular-nums text-slate-700 dark:text-slate-300"
            >
              <span className="font-semibold text-slate-900 dark:text-slate-100">{activePoint.label}</span>
              {' · '}
              <span className="font-semibold text-blue-600 dark:text-blue-400">
                {metricMode === 'revenue'
                  ? formatUsdFromCents(activePoint.netCents)
                  : `${activePoint.signups} signups`}
              </span>
            </div>
          )}
        </div>

        {/* Interactive Vertical Bar Chart with Floating Value Tooltip */}
        <div className="w-full overflow-x-auto pt-8 pb-1">
          {timelinePoints.length === 0 ? (
            <div className="h-44 flex items-center justify-center text-xs text-slate-500 border border-dashed border-slate-200 rounded-lg">
              {loading ? 'Loading executive analytics...' : 'No billing or signup events recorded yet.'}
            </div>
          ) : (
            <div className="min-w-[460px] flex items-stretch gap-2">
              {/* Clean Left Y-Axis Labels */}
              <div className="flex flex-col justify-between items-end pr-2 pb-6 text-[10px] font-mono tabular-nums text-slate-400 select-none shrink-0 w-12">
                <span>
                  {metricMode === 'revenue'
                    ? formatCompactUsdFromCents(maxMetricValue)
                    : maxMetricValue}
                </span>
                <span>
                  {metricMode === 'revenue'
                    ? formatCompactUsdFromCents(Math.round(maxMetricValue / 2))
                    : Math.round(maxMetricValue / 2)}
                </span>
                <span>{metricMode === 'revenue' ? '$0' : '0'}</span>
              </div>

              <div
                className="flex-1 h-44 flex items-end gap-1.5 border-b border-slate-200 relative"
                data-testid="revenue-timeline-chart"
              >
                {timelinePoints.map((pt, idx) => {
                  const val = metricMode === 'signups' ? pt.signups : Math.max(0, pt.netCents);
                  const ratio = val / maxMetricValue;
                  const barHeightPct = val > 0 ? Math.max(8, Math.round(ratio * 100)) : 3;
                  const isSelected = idx === resolvedActiveIndex;
                  const showLabel =
                    timelinePoints.length <= 10 ||
                    idx === 0 ||
                    idx === timelinePoints.length - 1 ||
                    idx % Math.ceil(timelinePoints.length / 6) === 0;

                  const tooltipText =
                    metricMode === 'revenue'
                      ? formatUsdFromCents(pt.netCents)
                      : `${pt.signups}`;

                  return (
                    <button
                      key={pt.key}
                      type="button"
                      onMouseEnter={() => setSelectedIndex(idx)}
                      onFocus={() => setSelectedIndex(idx)}
                      onClick={() => setSelectedIndex(idx)}
                      title={`${pt.label}: ${formatUsdFromCents(pt.netCents)} net · ${pt.signups} signups`}
                      className="flex-1 min-w-[10px] h-full flex flex-col justify-end items-center group cursor-pointer focus:outline-none relative"
                    >
                      {isSelected && (
                        <div
                          data-testid="chart-floating-tooltip"
                          className="absolute -top-7 left-1/2 -translate-x-1/2 z-10 px-2 py-0.5 rounded-md bg-slate-900 text-white text-[10px] font-mono tabular-nums font-semibold whitespace-nowrap shadow-xs pointer-events-none"
                        >
                          {tooltipText}
                        </div>
                      )}
                      <div className="w-full flex-1 flex items-end justify-center px-0.5">
                        <div
                          className={`w-full max-w-[22px] rounded-t transition-all ${
                            isSelected
                              ? 'bg-blue-600'
                              : val > 0
                                ? 'bg-blue-200 group-hover:bg-blue-400'
                                : 'bg-slate-200/80'
                          }`}
                          style={{ height: `${barHeightPct}%` }}
                        />
                      </div>
                      <span
                        className={`mt-1.5 text-[10px] font-mono tabular-nums h-4 leading-none truncate max-w-full ${
                          isSelected ? 'text-blue-700 font-semibold' : 'text-slate-500'
                        }`}
                      >
                        {showLabel ? pt.label : ''}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 border-t border-slate-100 pt-3">
          <div className="flex items-center gap-4">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-xs bg-blue-600 inline-block" />
              <span>
                {metricMode === 'revenue' ? 'Selected Window Bar (USD)' : 'Workspace Signups'}
              </span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-xs bg-blue-200 inline-block" />
              <span>Baseline Intervals</span>
            </span>
          </div>
          <span className="font-mono tabular-nums">
            Updated {revenue ? new Date(revenue.generatedAt).toLocaleTimeString() : '—'}
          </span>
        </div>
      </div>

      {/* Right Column: 2x2 KPI Grid */}
      {/* Right Column: 2x2 KPI Grid */}
      <div className="xl:col-span-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
        {/* KPI 1: Total Net Revenue (USD) */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">Total Net Revenue (USD)</p>
            <span className="w-8 h-8 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
              <DollarSign className="w-4 h-4" />
            </span>
          </div>
          <div>
            <p
              data-testid="revenue-net-all"
              className="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums tracking-tight"
            >
              {loading && !revenue ? '—' : formatUsdFromCents(revenue?.allTime.netCents ?? 0)}
            </p>
            <div className="mt-1.5 flex items-center gap-1.5 text-xs font-mono tabular-nums">
              {growth30d.tone === 'positive' && (
                <TrendingUp className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              )}
              {growth30d.tone === 'negative' && (
                <TrendingDown className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
              )}
              <span
                className={
                  growth30d.tone === 'positive'
                    ? 'text-emerald-700 dark:text-emerald-300 font-semibold'
                    : growth30d.tone === 'negative'
                      ? 'text-rose-700 dark:text-rose-300 font-semibold'
                      : 'text-slate-500 dark:text-slate-400'
                }
              >
                {growth30d.text}
              </span>
            </div>
          </div>
          <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            <span>
              7d:{' '}
              <strong data-testid="revenue-net-7d" className="text-slate-800 dark:text-slate-200">
                {loading && !revenue ? '—' : formatUsdFromCents(revenue?.last7d.netCents ?? 0)}
              </strong>
            </span>
            <span>
              30d:{' '}
              <strong data-testid="revenue-net-30d" className="text-slate-800 dark:text-slate-200">
                {loading && !revenue ? '—' : formatUsdFromCents(revenue?.last30d.netCents ?? 0)}
              </strong>
            </span>
          </div>
        </div>

        {/* KPI 2: Active Paid Passes */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">Active Paid Passes</p>
            <span className="w-8 h-8 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <CreditCard className="w-4 h-4" />
            </span>
          </div>
          <div>
            <p
              data-testid="kpi-active-paid-passes"
              className="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums tracking-tight"
            >
              {loading && !revenue && activePaidWorkspaces === 0 ? '—' : activePaidWorkspaces}
            </p>
            <p className="mt-1.5 text-xs font-mono tabular-nums text-emerald-700 dark:text-emerald-300 font-semibold">
              {totalSeatsAllocated} active seats allocated
            </p>
          </div>
          <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            <span>{revenue?.allTime.paidCount ?? 0} settled checkouts</span>
            <span>{totalUsers} users</span>
          </div>
        </div>

        {/* KPI 3: Refunded Passes */}
        <div
          data-testid="revenue-refunded-card"
          className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col justify-between gap-3"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">Refunded Passes</p>
            <span className="w-8 h-8 rounded-lg bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
              <RotateCcw className="w-4 h-4" />
            </span>
          </div>
          <div>
            <p
              data-testid="revenue-refunded-passes"
              className="text-2xl font-bold text-rose-700 dark:text-rose-400 font-mono tabular-nums tracking-tight"
            >
              {loading && !revenue ? '—' : revenue?.allTime.refundCount ?? 0}
            </p>
            <p className="mt-1.5 text-xs font-mono tabular-nums text-rose-700 dark:text-rose-300 font-semibold">
              {loading && !revenue
                ? '—'
                : `${formatUsdFromCents(revenue?.allTime.refundedCents ?? 0)} refunded total`}
            </p>
          </div>
          <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            <span>
              7d: {revenue?.last7d.refundCount ?? 0} (
              {formatUsdFromCents(revenue?.last7d.refundedCents ?? 0)})
            </span>
            <span>
              30d: {revenue?.last30d.refundCount ?? 0} (
              {formatUsdFromCents(revenue?.last30d.refundedCents ?? 0)})
            </span>
          </div>
        </div>

        {/* KPI 4: Verified Accounts */}
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-slate-600 dark:text-slate-300">Verified Accounts</p>
            <span className="w-8 h-8 rounded-lg bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <CheckCircle2 className="w-4 h-4" />
            </span>
          </div>
          <div>
            <p
              data-testid="kpi-verified-accounts"
              className="text-2xl font-bold text-slate-900 dark:text-slate-100 font-mono tabular-nums tracking-tight"
            >
              {loading && verifiedTotal === 0 ? '—' : verifiedTotal}
            </p>
            <p className="mt-1.5 text-xs font-mono tabular-nums text-slate-600 dark:text-slate-300 font-medium">
              <strong className="text-blue-600 dark:text-blue-400">{byosConnectedTotal}</strong> BYOS connected
            </p>
          </div>
          <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            <span>{verified7d} verified 7d</span>
            <span>{growthSignups30d.text}</span>
          </div>
        </div>
      </div>
    </section>
  );
};

