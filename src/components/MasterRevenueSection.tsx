import React, { useMemo, useState } from 'react';
import { DollarSign, RotateCcw, TrendingDown, TrendingUp, Users } from 'lucide-react';
import type {
  MasterRevenueAnalytics,
  RevenuePeriodMetrics,
  RevenueTimelinePoint,
} from '../lib/masterRevenue';

type RevenueChartRange = '7d_daily' | '30d_daily' | 'all_weekly' | 'all_monthly';

interface MasterRevenueSectionProps {
  revenue: MasterRevenueAnalytics | null;
  loading?: boolean;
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

function formatGrowthLabel(growthPct: number | null, comparisonSuffix: string): {
  text: string;
  tone: 'positive' | 'negative' | 'neutral';
} {
  if (growthPct === null) {
    return { text: comparisonSuffix, tone: 'neutral' };
  }
  if (growthPct > 0) {
    return { text: `+${growthPct.toFixed(1)}% ${comparisonSuffix}`, tone: 'positive' };
  }
  if (growthPct < 0) {
    return { text: `${growthPct.toFixed(1)}% ${comparisonSuffix}`, tone: 'negative' };
  }
  return { text: `0.0% ${comparisonSuffix}`, tone: 'neutral' };
}

export const MasterRevenueSection: React.FC<MasterRevenueSectionProps> = ({
  revenue,
  loading = false,
}) => {
  const [chartRange, setChartRange] = useState<RevenueChartRange>('30d_daily');
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);

  const timelinePoints: RevenueTimelinePoint[] = useMemo(() => {
    if (!revenue) return [];
    switch (chartRange) {
      case '7d_daily':
        return revenue.timelines.daily7d;
      case '30d_daily':
        return revenue.timelines.daily30d;
      case 'all_weekly':
        return revenue.timelines.weeklyAllTime;
      case 'all_monthly':
        return revenue.timelines.monthlyAllTime;
      default:
        return revenue.timelines.daily30d;
    }
  }, [revenue, chartRange]);

  const maxNetCents = useMemo(() => {
    const max = Math.max(0, ...timelinePoints.map((p) => Math.max(0, p.netCents)));
    return max > 0 ? max : 100;
  }, [timelinePoints]);

  const maxSignups = useMemo(() => {
    const max = Math.max(0, ...timelinePoints.map((p) => p.signups));
    return max > 0 ? max : 1;
  }, [timelinePoints]);

  const activePoint =
    selectedIndex !== null && timelinePoints[selectedIndex]
      ? timelinePoints[selectedIndex]
      : timelinePoints[timelinePoints.length - 1] || null;

  const periodCards: Array<{
    id: string;
    title: string;
    metrics: RevenuePeriodMetrics | null;
    compareLabel: string;
    accentClass: string;
  }> = [
    {
      id: '7d',
      title: 'Last 7 Days Net Revenue',
      metrics: revenue?.last7d ?? null,
      compareLabel: 'vs prev 7d',
      accentClass: 'border-t-emerald-600',
    },
    {
      id: '30d',
      title: 'Last 30 Days Net Revenue',
      metrics: revenue?.last30d ?? null,
      compareLabel: 'vs prev 30d',
      accentClass: 'border-t-blue-600',
    },
    {
      id: 'all',
      title: 'All-Time Net Revenue',
      metrics: revenue?.allTime ?? null,
      compareLabel: 'settled Dodo passes & seats',
      accentClass: 'border-t-slate-900',
    },
  ];

  const periodTotals = useMemo(() => {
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

  return (
    <section
      aria-label="Revenue and Growth Analytics"
      data-testid="master-revenue-section"
      className="space-y-4"
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {periodCards.map((card) => {
          const m = card.metrics;
          const growth = formatGrowthLabel(m ? m.growthPct : null, card.compareLabel);
          return (
            <div
              key={card.id}
              className={`bg-white border border-slate-200/90 border-t-2 ${card.accentClass} rounded-xl p-3.5 shadow-xs`}
            >
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-slate-600 truncate">{card.title}</p>
                <span className="w-6 h-6 rounded-md bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
                  <DollarSign className="w-3.5 h-3.5" />
                </span>
              </div>

              <div className="mt-1.5 flex items-baseline justify-between gap-1.5 flex-wrap">
                <p
                  data-testid={`revenue-net-${card.id}`}
                  className="text-xl font-bold text-slate-900 font-mono tabular-nums"
                >
                  {loading && !revenue ? '—' : formatUsdFromCents(m?.netCents ?? 0)}
                </p>
                <span
                  className={`inline-flex items-center gap-1 text-[11px] font-mono tabular-nums font-semibold ${
                    growth.tone === 'positive'
                      ? 'text-emerald-700'
                      : growth.tone === 'negative'
                        ? 'text-rose-700'
                        : 'text-slate-500'
                  }`}
                >
                  {growth.tone === 'positive' && <TrendingUp className="w-3 h-3" />}
                  {growth.tone === 'negative' && <TrendingDown className="w-3 h-3" />}
                  <span>{growth.text}</span>
                </span>
              </div>

              <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px] text-slate-500 font-mono tabular-nums">
                <span>
                  {m?.paidCount ?? 0} paid ·{' '}
                  {m && m.refundedCents > 0
                    ? `${formatUsdFromCents(m.refundedCents)} refunded`
                    : '$0.00 refunded'}
                </span>
                <span className="inline-flex items-center gap-1 text-slate-700 font-medium">
                  <Users className="w-3 h-3 text-slate-400" />
                  <span>{m?.signupsCount ?? 0} signups</span>
                </span>
              </div>
            </div>
          );
        })}

        <div
          data-testid="revenue-refunded-card"
          className="bg-white border border-slate-200/90 border-t-2 border-t-rose-600 rounded-xl p-3.5 shadow-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-slate-600 truncate">Refunded Passes</p>
            <span className="w-6 h-6 rounded-md bg-rose-50 text-rose-700 flex items-center justify-center shrink-0">
              <RotateCcw className="w-3.5 h-3.5" />
            </span>
          </div>

          <div className="mt-1.5 flex items-baseline justify-between gap-1.5 flex-wrap">
            <p
              data-testid="revenue-refunded-passes"
              className="text-xl font-bold text-rose-700 font-mono tabular-nums"
            >
              {loading && !revenue
                ? '—'
                : `${revenue?.allTime.refundCount ?? 0} refunded · ${formatUsdFromCents(
                    revenue?.allTime.refundedCents ?? 0
                  )}`}
            </p>
          </div>

          <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px] text-slate-500 font-mono tabular-nums">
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
      </div>

      <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-xs space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Revenue &amp; Workspace Growth Timeline
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Real paid Dodo checkouts minus refunds (excludes $0 admin pass grants).
            </p>
          </div>

          <div
            role="tablist"
            aria-label="Revenue timeline interval"
            className="inline-flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg self-start"
          >
            {(
              [
                { id: '7d_daily', label: '7d · Daily' },
                { id: '30d_daily', label: '30d · Daily' },
                { id: 'all_weekly', label: 'All-Time · Weekly' },
                { id: 'all_monthly', label: 'All-Time · Monthly' },
              ] as { id: RevenueChartRange; label: string }[]
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={chartRange === opt.id}
                onClick={() => {
                  setChartRange(opt.id);
                  setSelectedIndex(null);
                }}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  chartRange === opt.id
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 bg-slate-50 border border-slate-200/80 rounded-lg text-xs">
          <div className="flex flex-wrap items-center gap-4 font-mono tabular-nums">
            <span className="text-slate-700">
              <span className="text-slate-500 font-sans">Window Net: </span>
              <strong className="text-slate-900">{formatUsdFromCents(periodTotals.netCents)}</strong>
            </span>
            <span className="text-slate-700">
              <span className="text-slate-500 font-sans">Paid Orders: </span>
              <strong className="text-slate-900">{periodTotals.paidCount}</strong>
            </span>
            <span className="text-slate-700">
              <span className="text-slate-500 font-sans">New Workspaces: </span>
              <strong className="text-slate-900">{periodTotals.signups}</strong>
            </span>
          </div>

          {activePoint && (
            <div className="font-mono tabular-nums text-[11px] text-slate-700">
              <span className="font-semibold text-slate-900">{activePoint.label}</span>
              {' · '}
              <span className="text-emerald-700 font-semibold">
                {formatUsdFromCents(activePoint.netCents)} net
              </span>
              {' · '}
              <span>{activePoint.signups} signups</span>
              {activePoint.refundedCents > 0 ? (
                <span className="text-rose-700">
                  {' '}
                  · {formatUsdFromCents(activePoint.refundedCents)} refunded
                </span>
              ) : null}
            </div>
          )}
        </div>

        <div className="w-full overflow-x-auto pb-1">
          {timelinePoints.length === 0 ? (
            <div className="h-44 flex items-center justify-center text-xs text-slate-500">
              {loading ? 'Calculating revenue timeline...' : 'No billing timeline data available yet.'}
            </div>
          ) : (
            <div
              className="min-w-[540px] h-44 flex items-end gap-1.5 pt-4 px-1 border-b border-slate-200"
              data-testid="revenue-timeline-chart"
            >
              {timelinePoints.map((pt, idx) => {
                const revenueRatio = Math.max(0, pt.netCents) / maxNetCents;
                const signupRatio = pt.signups / maxSignups;
                const barHeightPct = pt.netCents > 0 ? Math.max(8, Math.round(revenueRatio * 100)) : 2;
                const signupHeightPct = pt.signups > 0 ? Math.max(10, Math.round(signupRatio * 65)) : 0;
                const isSelected =
                  selectedIndex !== null
                    ? selectedIndex === idx
                    : idx === timelinePoints.length - 1;
                const showLabel =
                  timelinePoints.length <= 12 ||
                  idx === 0 ||
                  idx === timelinePoints.length - 1 ||
                  idx % Math.ceil(timelinePoints.length / 6) === 0;

                return (
                  <button
                    key={pt.key}
                    type="button"
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onFocus={() => setSelectedIndex(idx)}
                    onClick={() => setSelectedIndex(idx)}
                    title={`${pt.label}: ${formatUsdFromCents(pt.netCents)} net (${pt.paidCount} paid) · ${pt.signups} workspace signups`}
                    className={`flex-1 min-w-[10px] h-full flex flex-col justify-end items-center group cursor-pointer focus:outline-none ${
                      isSelected ? 'opacity-100' : 'opacity-85 hover:opacity-100'
                    }`}
                  >
                    <span className="text-[9px] font-mono tabular-nums text-slate-400 group-hover:text-slate-700 mb-1 h-3 leading-none">
                      {pt.netCents > 0 ? formatCompactUsdFromCents(pt.netCents) : ''}
                    </span>
                    <div className="w-full flex-1 flex items-end justify-center gap-0.5 px-0.5">
                      <div
                        className={`w-full max-w-[14px] rounded-t transition-all ${
                          isSelected
                            ? 'bg-slate-900'
                            : pt.netCents > 0
                              ? 'bg-blue-600 group-hover:bg-blue-700'
                              : 'bg-slate-200'
                        }`}
                        style={{ height: `${barHeightPct}%` }}
                      />
                      {signupHeightPct > 0 && (
                        <div
                          className="w-1.5 rounded-t bg-emerald-500/90 shrink-0"
                          style={{ height: `${signupHeightPct}%` }}
                        />
                      )}
                    </div>
                    <span className="mt-1.5 text-[10px] font-mono tabular-nums text-slate-500 h-4 truncate max-w-full">
                      {showLabel ? pt.label : ''}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
          <div className="flex items-center gap-4">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-xs bg-blue-600 inline-block" />
              <span>Net Paid Revenue (USD)</span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-xs bg-emerald-500 inline-block" />
              <span>Workspace Signups</span>
            </span>
          </div>
          <span className="font-mono tabular-nums">
            Last updated: {revenue ? new Date(revenue.generatedAt).toLocaleTimeString() : '—'}
          </span>
        </div>
      </div>
    </section>
  );
};
