import React, { useMemo, useState } from 'react';
import { Download, FileText, Printer } from 'lucide-react';
import { csvMatrixToFile } from '../lib/byosUniversalPersistence';
import { downloadExecutiveReportPdf } from '../lib/pdfExport';
import {
  Activity,
  Company,
  Contact,
  CurrencyCode,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  PipelineStageConfig,
  TeamMember,
} from '../types/crm';
import { convertToBaseCurrency, roundCurrencyAmount } from '../utils/currency';
import {
  downloadCSV,
  formatCompactCurrency,
  formatCurrency,
  formatShortDate,
  todayISO,
} from '../utils/formatters';
import {
  computeLeadSourceRows,
  computeMonthlyRevenueSeries,
  computeRepLeaderboard,
  computeStageConversionFunnel,
} from '../utils/reportsAnalytics';

interface ReportsViewProps {
  deals: Deal[];
  stages?: PipelineStageConfig[];
  contacts: Contact[];
  companies: Company[];
  activities: Activity[];
  teamMembers: TeamMember[];
  currency: CurrencyCode;
  workspaceName?: string;
  onPersistExport?: (file: File) => void;
}

type ReportType = 'executive' | 'pipeline' | 'winloss' | 'sources' | 'team';

const CARD_SURFACE_CLASS = 'studio-card';

export const ReportsView: React.FC<ReportsViewProps> = ({
  deals,
  stages = DEFAULT_PIPELINE_STAGES,
  contacts,
  activities,
  teamMembers,
  currency,
  workspaceName = 'Veylo CRM',
  onPersistExport,
}) => {
  const [report, setReport] = useState<ReportType>('executive');
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [hoveredStage, setHoveredStage] = useState<string | null>(null);
  const [selectedStage, setSelectedStage] = useState<string | null>(null);
  const [hoveredMonthKey, setHoveredMonthKey] = useState<string | null>(null);
  const [selectedMonthKey, setSelectedMonthKey] = useState<string | null>(null);
  const [hoveredSource, setHoveredSource] = useState<string | null>(null);
  const [selectedSource, setSelectedSource] = useState<string | null>(null);

  const stageFunnel = useMemo(
    () => computeStageConversionFunnel(deals, stages, currency),
    [deals, stages, currency]
  );

  const monthlySeries = useMemo(
    () => computeMonthlyRevenueSeries(deals, currency, new Date(), 6),
    [deals, currency]
  );

  const sourceRows = useMemo(
    () => computeLeadSourceRows(contacts, deals, currency),
    [contacts, deals, currency]
  );

  const repLeaderboard = useMemo(
    () => computeRepLeaderboard(deals, teamMembers, currency),
    [deals, teamMembers, currency]
  );

  const winLossSummary = useMemo(() => {
    const toBase = (d: Deal) =>
      convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount;
    const won = deals.filter((d) => d.status === 'Won');
    const lost = deals.filter((d) => d.status === 'Lost');
    const open = deals.filter((d) => d.status === 'Open');
    const wonVal = roundCurrencyAmount(
      won.reduce((s, d) => s + toBase(d), 0),
      currency
    );
    const lostVal = roundCurrencyAmount(
      lost.reduce((s, d) => s + toBase(d), 0),
      currency
    );
    const openWeightedVal = roundCurrencyAmount(
      open.reduce((s, d) => s + (toBase(d) * (d.probability || 0)) / 100, 0),
      currency
    );
    const closedCount = won.length + lost.length;
    const winRate = closedCount > 0 ? Math.round((won.length / closedCount) * 100) : 0;
    const avgDealSize = won.length > 0 ? roundCurrencyAmount(wonVal / won.length, currency) : 0;
    return { won, lost, open, wonVal, lostVal, openWeightedVal, winRate, avgDealSize };
  }, [deals, currency]);

  const emitReportCsv = (filename: string, headers: string[], rows: (string | number)[][]) => {
    downloadCSV(filename, headers, rows);
    onPersistExport?.(csvMatrixToFile(filename, headers, rows));
  };

  const handleDownloadReport = () => {
    if (report === 'executive') {
      const rows: (string | number)[][] = [
        ...stageFunnel.map((r) => [
          'Pipeline Stage',
          r.stage,
          `${r.probability}% prob`,
          r.count,
          r.total,
          r.weighted,
          r.conversionPct !== null ? `${r.conversionPct}%` : '—',
        ]),
        ...repLeaderboard.map((rep) => [
          'Rep Leaderboard',
          rep.repName,
          rep.role,
          rep.wonCount,
          rep.wonRevenue,
          `${rep.winRate}% win rate`,
          rep.avgDaysToClose !== null ? `${rep.avgDaysToClose}d avg close` : '—',
        ]),
      ];
      emitReportCsv(
        `report-executive-summary-${todayISO()}.csv`,
        ['Section', 'Name', 'Detail', 'Count', `Primary Value (${currency})`, 'Secondary Metric', 'Conversion / Cycle'],
        rows
      );
    } else if (report === 'pipeline') {
      emitReportCsv(
        `report-pipeline-forecast-${todayISO()}.csv`,
        [
          'Stage',
          'Probability %',
          'Deal Count',
          `Total Value (${currency})`,
          `Weighted Forecast (${currency})`,
          `Average Deal (${currency})`,
          'Stage Conversion %',
        ],
        stageFunnel.map((r) => [
          r.stage,
          r.probability,
          r.count,
          r.total,
          r.weighted,
          r.avg,
          r.conversionPct !== null ? `${r.conversionPct}%` : '—',
        ])
      );
    } else if (report === 'sources') {
      emitReportCsv(
        `report-lead-sources-${todayISO()}.csv`,
        [
          'Source',
          'Contacts',
          'Avg Lead Score',
          'Deals',
          `Open Pipeline (${currency})`,
          `Won Revenue (${currency})`,
        ],
        sourceRows.map((r) => [r.source, r.contacts, r.avgScore, r.deals, r.openVal, r.wonVal])
      );
    } else if (report === 'winloss') {
      emitReportCsv(
        `report-win-loss-${todayISO()}.csv`,
        [
          'Deal Title',
          'Company',
          'Status',
          'Currency',
          'Original Value',
          `Converted (${currency})`,
          'Source',
          'Lost Reason',
        ],
        deals
          .filter((d) => d.status !== 'Open')
          .map((d) => {
            const conv = convertToBaseCurrency(
              d.value,
              d.currencyCode,
              d.exchangeRateSnapshot,
              currency
            );
            return [
              d.title,
              d.companyName,
              d.status,
              d.currencyCode || currency,
              d.value,
              conv.baseAmount,
              d.source,
              d.lostReason,
            ];
          })
      );
    } else {
      emitReportCsv(
        `report-rep-leaderboard-${todayISO()}.csv`,
        [
          'Rep Name',
          'Email',
          'Role',
          `Monthly Quota (${currency})`,
          'Deals Won',
          'Win Rate %',
          `Avg Deal Size (${currency})`,
          'Avg Days to Close',
          `Won Revenue (${currency})`,
          'Status',
        ],
        repLeaderboard.map((m) => [
          m.repName,
          m.email,
          m.role,
          m.monthlyQuota,
          m.wonCount,
          m.winRate,
          m.avgDealSize,
          m.avgDaysToClose ?? '—',
          m.wonRevenue,
          m.active ? 'Active' : 'Inactive',
        ])
      );
    }
  };

  const handleDownloadPdfReport = async () => {
    if (downloadingPdf) return;
    setDownloadingPdf(true);
    try {
      const result = await downloadExecutiveReportPdf({
        reportType: report,
        workspaceName,
        currency,
        deals,
        stages,
        contacts,
        activities,
        teamMembers,
      });
      onPersistExport?.(result.file);
    } finally {
      setDownloadingPdf(false);
    }
  };

  const handlePrintPdf = () => {
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  // Derived SVG layout geometry for Stage Funnel
  const maxStageTotal = useMemo(
    () => Math.max(1, ...stageFunnel.map((s) => s.total)),
    [stageFunnel]
  );

  // Derived SVG geometry for Monthly Revenue Won vs Weighted Forecast
  const monthlyChart = useMemo(() => {
    const width = 640;
    const height = 260;
    const padLeft = 56;
    const padRight = 56;
    const padTop = 26;
    const padBottom = 32;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;
    const maxVal = Math.max(
      100,
      ...monthlySeries.map((b) => Math.max(b.wonRevenue, b.weightedForecast))
    );
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
      ratio,
      value: roundCurrencyAmount(maxVal * ratio, currency),
      y: padTop + plotH - ratio * plotH,
    }));
    const groupW = plotW / Math.max(1, monthlySeries.length);
    const barW = Math.min(22, Math.max(12, groupW * 0.26));

    const trendPoints = monthlySeries.map((b, i) => {
      const cx = padLeft + groupW * i + groupW / 2;
      const combined = Math.min(maxVal, b.wonRevenue + b.weightedForecast * 0.5);
      const cy = padTop + plotH - (combined / maxVal) * plotH;
      return { cx, cy };
    });
    const areaPath =
      trendPoints.length > 0
        ? `M ${trendPoints[0].cx} ${padTop + plotH} ` +
          trendPoints.map((p) => `L ${p.cx} ${p.cy}`).join(' ') +
          ` L ${trendPoints[trendPoints.length - 1].cx} ${padTop + plotH} Z`
        : '';
    const linePath =
      trendPoints.length > 0
        ? `M ${trendPoints.map((p) => `${p.cx} ${p.cy}`).join(' L ')}`
        : '';

    return {
      width,
      height,
      padLeft,
      padRight,
      padTop,
      padBottom,
      plotW,
      plotH,
      maxVal,
      ticks,
      groupW,
      barW,
      areaPath,
      linePath,
    };
  }, [monthlySeries, currency]);

  const maxSourceTotal = useMemo(
    () => Math.max(1, ...sourceRows.map((r) => r.wonVal + r.openVal)),
    [sourceRows]
  );

  const activeStage = useMemo(
    () => stageFunnel.find((s) => s.stage === (hoveredStage || selectedStage)) || null,
    [stageFunnel, hoveredStage, selectedStage]
  );

  const activeHoveredMonth = useMemo(
    () => monthlySeries.find((m) => m.monthKey === (hoveredMonthKey || selectedMonthKey)) || null,
    [monthlySeries, hoveredMonthKey, selectedMonthKey]
  );

  const activeSrc = useMemo(
    () => sourceRows.find((s) => s.source === (hoveredSource || selectedSource)) || null,
    [sourceRows, hoveredSource, selectedSource]
  );

  const getStageBadgeStyle = (stage: string, isWon: boolean) => {
    if (isWon) {
      return 'text-emerald-700 dark:text-emerald-400';
    }
    const s = stage.toLowerCase();
    if (s.includes('discovery')) {
      return 'text-[#1D4ED8] dark:text-blue-400';
    }
    if (s.includes('qualif')) {
      return 'text-indigo-700 dark:text-indigo-400';
    }
    if (s.includes('propos')) {
      return 'text-violet-700 dark:text-violet-400';
    }
    if (s.includes('negot')) {
      return 'text-amber-700 dark:text-amber-400';
    }
    return 'text-[#475569] dark:text-slate-300';
  };

  const renderStageFunnelCard = () => {
    return (
      <div className={`${CARD_SURFACE_CLASS} p-5 sm:p-6 min-w-0 flex flex-col justify-between h-full`}>
        <div>
          <div className="mb-3">
            <h2 className="text-base font-semibold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em]">
              Pipeline Stage Conversion Funnel
            </h2>
            <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
              Base currency ({currency}) volume, weighted forecast, and stage-to-stage progression
            </p>
          </div>

          {/* Invariant-height inspection strip */}
          <div className="h-8 mb-3 flex items-center justify-between px-3 py-1 bg-[#F4F7FA] dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-lg text-xs font-mono tabular-nums transition-all duration-150 overflow-hidden">
            {activeStage ? (
              <div className="flex items-center justify-between w-full gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">{activeStage.stage}</span>
                  <span className="text-slate-400">·</span>
                  <span className="text-blue-700 dark:text-blue-400 font-medium whitespace-nowrap">
                    {activeStage.count} {activeStage.count === 1 ? 'deal' : 'deals'} ({activeStage.probability}% prob)
                  </span>
                </div>
                <div className="flex items-center gap-2 text-slate-900 dark:text-slate-100 font-semibold shrink-0">
                  <span>Total: {formatCurrency(activeStage.total, currency)}</span>
                  <span className="text-slate-300 dark:text-slate-600 font-normal">|</span>
                  <span className="text-slate-600 dark:text-slate-300 font-normal">Wtd: {formatCompactCurrency(activeStage.weighted, currency)}</span>
                </div>
              </div>
            ) : (
              <span className="text-slate-500 dark:text-slate-400 text-[11px] truncate">
                Click or hover any pipeline stage to inspect stage-to-stage volume & conversion
              </span>
            )}
          </div>
        </div>

        {stageFunnel.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400 py-6">No pipeline stages configured.</p>
        ) : (
          <div className="space-y-2 flex-1 flex flex-col justify-around">
            {stageFunnel.map((row) => {
              const barPct = row.total > 0 ? Math.max(8, Math.round((row.total / maxStageTotal) * 100)) : 2;
              const isWon = row.kind === 'won';
              const isSelected = selectedStage === row.stage;
              const isHover = hoveredStage === row.stage;
              const isActive = isSelected || isHover;

              return (
                <div
                  key={row.stage}
                  role="button"
                  tabIndex={0}
                  onClick={() =>
                    setSelectedStage((prev) => (prev === row.stage ? null : row.stage))
                  }
                  onMouseEnter={() => setHoveredStage(row.stage)}
                  onMouseLeave={() => setHoveredStage(null)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedStage((prev) => (prev === row.stage ? null : row.stage));
                    }
                  }}
                  className={`group p-2.5 rounded-lg transition-colors duration-150 cursor-pointer grid grid-cols-[110px_1fr_auto] sm:grid-cols-[130px_1fr_auto] items-center gap-3 ${
                    isActive
                      ? isWon
                        ? 'bg-emerald-50/80 dark:bg-emerald-950/40 ring-1 ring-emerald-500/30'
                        : 'bg-blue-50/80 dark:bg-blue-950/40 ring-1 ring-blue-500/30'
                      : 'hover:bg-slate-50/80 dark:hover:bg-[#161F30]'
                  }`}
                >
                  {/* Column 1 (130px fixed): Clean unboxed stage name & deal count/prob */}
                  <div className="w-[110px] sm:w-[130px] shrink-0 min-w-0">
                    <span
                      className={`block text-xs font-semibold truncate max-w-full ${getStageBadgeStyle(
                        row.stage,
                        isWon
                      )}`}
                      title={row.stage}
                    >
                      {row.stage}
                    </span>
                    <p className="text-[10px] font-mono tabular-nums text-[#64748B] dark:text-slate-400 mt-0.5 truncate">
                      {row.count} {row.count === 1 ? 'deal' : 'deals'} · {row.probability}% prob
                    </p>
                  </div>

                  {/* Column 2 (1fr): Progress Bar & Conversion Indicator */}
                  <div className="min-w-0 flex items-center gap-2">
                    <div className="flex-1 h-6 bg-[#F1F5F9] dark:bg-[#161F30] rounded-md overflow-hidden relative">
                      <div
                        className={`h-full rounded-md transition-colors duration-150 ${
                          isWon
                            ? 'bg-emerald-600'
                            : isActive
                            ? 'bg-[#1D4ED8]'
                            : 'bg-[#2563EB]'
                        }`}
                        style={{ width: `${barPct}%` }}
                      />
                    </div>
                    {row.conversionPct !== null ? (
                      <span className="text-[11px] font-mono tabular-nums font-medium text-[#1D4ED8] dark:text-blue-400 px-1.5 py-0.5 whitespace-nowrap shrink-0">
                        {row.conversionPct}% conv
                      </span>
                    ) : (
                      <span className="text-[11px] font-mono text-slate-300 dark:text-slate-600 px-1.5 py-0.5 whitespace-nowrap shrink-0">
                        —
                      </span>
                    )}
                  </div>

                  {/* Column 3 (auto): Stage Volume & Weighted Amount */}
                  <div className="text-right font-mono tabular-nums shrink-0 min-w-[84px] sm:min-w-[100px]">
                    <div className="font-semibold text-xs text-slate-900 dark:text-slate-100">
                      {formatCurrency(row.total, currency)}
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                      Wtd {formatCompactCurrency(row.weighted, currency)}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderMonthlyRevenueCard = () => (
    <div className={`${CARD_SURFACE_CLASS} p-5 sm:p-6 min-w-0 flex flex-col justify-between h-full`}>
      <div>
        <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
              Monthly Revenue Won vs. Open Weighted Forecast
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Closed-won actuals compared against stage-weighted open pipeline ({currency})
            </p>
          </div>
          <div className="flex items-center gap-4 text-xs shrink-0">
            <span className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-medium">
              <span className="w-2.5 h-2.5 rounded-xs bg-emerald-600 inline-block" aria-hidden="true" />
              Won Revenue
            </span>
            <span className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 font-medium">
              <span className="w-2.5 h-2.5 rounded-xs bg-blue-600 inline-block" aria-hidden="true" />
              Weighted Forecast
            </span>
          </div>
        </div>

        {/* Stable inspection strip */}
        <div className="h-8 mb-2 flex items-center justify-between px-3 py-1 bg-[#F4F7FA] dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-lg text-xs font-mono tabular-nums pointer-events-none transition-all duration-150 ease-out">
          {activeHoveredMonth ? (
            <div className="flex items-center justify-between w-full transition-opacity duration-150 opacity-100">
              <span className="font-semibold text-slate-900 dark:text-slate-100">{activeHoveredMonth.label}</span>
              <div className="flex items-center gap-3">
                <span className="text-emerald-700 dark:text-emerald-400 font-medium">
                  Won: {formatCurrency(activeHoveredMonth.wonRevenue, currency)} ({activeHoveredMonth.wonCount})
                </span>
                <span className="text-blue-700 dark:text-blue-400 font-medium">
                  Forecast: {formatCurrency(activeHoveredMonth.weightedForecast, currency)} ({activeHoveredMonth.openCount})
                </span>
              </div>
            </div>
          ) : (
            <span className="text-slate-500 dark:text-slate-400 text-[11px] transition-opacity duration-150 truncate">
              Click or hover any month bar to inspect revenue vs weighted forecast
            </span>
          )}
        </div>
      </div>

      {/* Chart container - pushed down to fill the bottom of the card comfortably */}
      <div className="flex-1 flex flex-col justify-end pt-3 min-h-[250px]">
        <svg
          viewBox={`0 0 ${monthlyChart.width} ${monthlyChart.height}`}
          className="w-full h-64 sm:h-72 block overflow-visible mt-auto"
          role="img"
          aria-label="Monthly Revenue Won vs Open Weighted Forecast chart"
        >
          <defs>
            <linearGradient id="veyloForecastArea" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#2563EB" stopOpacity="0.12" />
              <stop offset="100%" stopColor="#2563EB" stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {/* Horizontal Y-axis Gridlines & Labels */}
          {monthlyChart.ticks.map((t) => (
            <g key={t.ratio}>
              <line
                x1={monthlyChart.padLeft}
                x2={monthlyChart.width - monthlyChart.padRight}
                y1={t.y}
                y2={t.y}
                stroke="#E2E8F0"
                strokeWidth="1"
                strokeDasharray={t.ratio === 0 ? undefined : '3 3'}
              />
              <text
                x={monthlyChart.padLeft - 8}
                y={t.y + 4}
                textAnchor="end"
                className="fill-slate-400 text-[10px] font-mono tabular-nums"
              >
                {formatCompactCurrency(t.value, currency)}
              </text>
            </g>
          ))}

          {/* Subtle combined trajectory area & stroke */}
          {monthlyChart.areaPath && (
            <path d={monthlyChart.areaPath} fill="url(#veyloForecastArea)" />
          )}
          {monthlyChart.linePath && (
            <path
              d={monthlyChart.linePath}
              fill="none"
              stroke="#93C5FD"
              strokeWidth="1.5"
              strokeDasharray="4 3"
            />
          )}

          {/* Monthly Grouped Bars */}
          {monthlySeries.map((bucket, idx) => {
            const groupStart = monthlyChart.padLeft + idx * monthlyChart.groupW;
            const cx = groupStart + monthlyChart.groupW / 2;
            const wonH = Math.max(
              bucket.wonRevenue > 0 ? 4 : 0,
              (bucket.wonRevenue / monthlyChart.maxVal) * monthlyChart.plotH
            );
            const forecastH = Math.max(
              bucket.weightedForecast > 0 ? 4 : 0,
              (bucket.weightedForecast / monthlyChart.maxVal) * monthlyChart.plotH
            );
            const isSelected = selectedMonthKey === bucket.monthKey;
            const isHover = hoveredMonthKey === bucket.monthKey;
            const isActive = isSelected || isHover;

            return (
              <g
                key={bucket.monthKey}
                role="button"
                tabIndex={0}
                onClick={() =>
                  setSelectedMonthKey((prev) =>
                    prev === bucket.monthKey ? null : bucket.monthKey
                  )
                }
                onMouseEnter={() => setHoveredMonthKey(bucket.monthKey)}
                onMouseLeave={() => setHoveredMonthKey(null)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelectedMonthKey((prev) =>
                      prev === bucket.monthKey ? null : bucket.monthKey
                    );
                  }
                }}
                className="cursor-pointer focus:outline-none transition-opacity duration-150"
              >
                {isActive && (
                  <rect
                    x={groupStart + 4}
                    y={monthlyChart.padTop}
                    width={monthlyChart.groupW - 8}
                    height={monthlyChart.plotH}
                    rx="6"
                    className="fill-slate-100/70 dark:fill-slate-800/50"
                  />
                )}
                <rect
                  x={cx - monthlyChart.barW - 2}
                  y={monthlyChart.padTop + monthlyChart.plotH - wonH}
                  width={monthlyChart.barW}
                  height={wonH}
                  rx="3"
                  fill={isActive ? '#047857' : '#059669'}
                />
                <rect
                  x={cx + 2}
                  y={monthlyChart.padTop + monthlyChart.plotH - forecastH}
                  width={monthlyChart.barW}
                  height={forecastH}
                  rx="3"
                  fill={isActive ? '#1D4ED8' : '#2563EB'}
                />
                <text
                  x={cx}
                  y={monthlyChart.height - 8}
                  textAnchor="middle"
                  className={`text-[11px] font-mono tabular-nums ${
                    isActive
                      ? 'fill-slate-900 dark:fill-slate-100 font-semibold'
                      : 'fill-slate-500 dark:fill-slate-400'
                  }`}
                >
                  {bucket.label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );

  const renderLeadSourceChartCard = () => {
    return (
      <div className={`${CARD_SURFACE_CLASS} p-5 sm:p-6 min-w-0`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-4">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
              Lead Source Breakdown
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Won revenue and open pipeline attributed per acquisition channel
            </p>
          </div>
          <div className="h-7 flex items-center justify-start sm:justify-end shrink-0">
            {activeSrc ? (
              <span className="text-[11px] font-mono tabular-nums px-2.5 py-1 rounded-md bg-[#0B1120] dark:bg-blue-600 text-white whitespace-nowrap">
                {activeSrc.source}: {activeSrc.contacts} contacts · Avg score {activeSrc.avgScore}
              </span>
            ) : (
              <span className="text-[11px] text-[#94A3B8] dark:text-slate-400 font-mono hidden sm:inline">
                Click or hover source for detail
              </span>
            )}
          </div>
        </div>

        {sourceRows.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400 py-8 text-center">
            No lead source attribution recorded yet.
          </p>
        ) : (
          <div className="space-y-2.5">
            {sourceRows.map((row) => {
              const wonPct = Math.round((row.wonVal / maxSourceTotal) * 100);
              const openPct = Math.round((row.openVal / maxSourceTotal) * 100);
              const isSelected = selectedSource === row.source;
              const isHover = hoveredSource === row.source;
              const isActive = isSelected || isHover;
              return (
                <div
                  key={row.source}
                  role="button"
                  tabIndex={0}
                  onClick={() =>
                    setSelectedSource((prev) => (prev === row.source ? null : row.source))
                  }
                  onMouseEnter={() => setHoveredSource(row.source)}
                  onMouseLeave={() => setHoveredSource(null)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedSource((prev) => (prev === row.source ? null : row.source));
                    }
                  }}
                  className={`p-2.5 rounded-lg transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-blue-50/70 dark:bg-blue-950/40 ring-1 ring-blue-500/20'
                      : 'hover:bg-slate-50/80 dark:hover:bg-[#161F30]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs mb-1.5">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">{row.source}</span>
                      <span className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums whitespace-nowrap">
                        {row.deals} {row.deals === 1 ? 'deal' : 'deals'} · {row.contacts} {row.contacts === 1 ? 'contact' : 'contacts'}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 font-mono tabular-nums shrink-0 text-xs">
                      <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
                        {formatCompactCurrency(row.wonVal, currency)} won
                      </span>
                      <span className="text-slate-300 dark:text-slate-600">/</span>
                      <span className="text-slate-600 dark:text-slate-300 font-medium">
                        {formatCompactCurrency(row.openVal, currency)} open
                      </span>
                    </div>
                  </div>
                  <div className="w-full h-5 bg-slate-100 dark:bg-[#161F30] rounded-md overflow-hidden flex">
                    <div
                      className="h-full bg-emerald-600 transition-all duration-300"
                      style={{ width: `${wonPct}%` }}
                    />
                    <div
                      className="h-full bg-blue-500 transition-all duration-300"
                      style={{ width: `${openPct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderRepLeaderboardCard = () => (
    <div className={`${CARD_SURFACE_CLASS} min-w-0 overflow-hidden`}>
      <div className="p-5 sm:p-6 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em]">
            Rep Win-Rate Leaderboard
          </h2>
          <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
            Deals won, win rate, average deal size, and sales cycle velocity ({activities.filter((a) => a.status === 'Completed').length} completed activities)
          </p>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[700px] text-left border-collapse">
          <thead>
            <tr className="bg-[#F4F7FA] dark:bg-[#161F30] shadow-[inset_0_-1px_0_0_rgba(15,23,42,0.08)] dark:shadow-[inset_0_-1px_0_0_#1E293B] text-[11px] font-medium text-[#64748B] dark:text-slate-400">
              <th className="py-3 px-4 sticky left-0 bg-[#F4F7FA] dark:bg-[#161F30] z-10 shadow-[2px_0_5px_-2px_rgba(15,23,42,0.05)]">
                Rep
              </th>
              <th className="py-3 px-4 text-right">Deals Won</th>
              <th className="py-3 px-4 text-right">Win Rate %</th>
              <th className="py-3 px-4 text-right">Avg Deal Size</th>
              <th className="py-3 px-4 text-right">Avg Days to Close</th>
              <th className="py-3 px-4 text-right">Won Revenue</th>
              <th className="py-3 px-4 text-right pr-6">Monthly Quota</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B] text-sm">
            {repLeaderboard.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-8 px-4 text-center text-xs text-[#64748B] dark:text-slate-400">
                  No rep performance records yet. Assign deals to team members to populate the leaderboard.
                </td>
              </tr>
            ) : (
              repLeaderboard.map((rep, idx) => (
                <tr key={`${rep.repName}-${idx}`} className="h-12 hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] group transition-colors">
                  <td className="py-2.5 px-4 sticky left-0 bg-white dark:bg-[#0F1623] group-hover:bg-[#F4F7FA] dark:group-hover:bg-[#161F30] z-10 shadow-[2px_0_5px_-2px_rgba(15,23,42,0.05)] transition-colors">
                    <div className="flex items-center gap-2.5 min-w-[160px]">
                      <span className="w-5 h-5 rounded-md bg-slate-100 dark:bg-[#161F30] text-slate-700 dark:text-slate-200 border border-slate-200/70 dark:border-[#1E293B] text-[11px] font-mono tabular-nums font-semibold inline-flex items-center justify-center shrink-0">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <p className="font-semibold text-xs text-slate-900 dark:text-slate-100 truncate">{rep.repName}</p>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                          {rep.role}
                          {rep.email ? ` · ${rep.email}` : ''}
                        </p>
                      </div>
                    </div>
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-xs text-slate-900 dark:text-slate-100">
                    {rep.wonCount}
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs">
                    <span
                      className={
                        rep.winRate >= 50
                          ? 'text-emerald-700 dark:text-emerald-400 font-semibold'
                          : 'text-slate-700 dark:text-slate-300 font-medium'
                      }
                    >
                      {rep.winRate}%
                    </span>
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs text-slate-700 dark:text-slate-200">
                    {formatCurrency(rep.avgDealSize, currency)}
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs text-slate-600 dark:text-slate-300">
                    {rep.avgDaysToClose !== null ? `${rep.avgDaysToClose}d` : '—'}
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                    {formatCurrency(rep.wonRevenue, currency)}
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-xs text-slate-500 dark:text-slate-400 pr-6">
                    {rep.monthlyQuota > 0 ? formatCurrency(rep.monthlyQuota, currency) : '—'}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );

  return (
    <div className="space-y-6">
      {/* Top Action & View Switcher Bar */}
      <div
        className={`${CARD_SURFACE_CLASS} p-4 flex flex-col xl:flex-row xl:items-center justify-between gap-4 print:hidden`}
      >
        <div className="studio-segmented flex-wrap self-start">
          {(
            [
              { id: 'executive', label: 'Executive Summary' },
              { id: 'pipeline', label: 'Pipeline Forecast' },
              { id: 'winloss', label: 'Win / Loss & Monthly' },
              { id: 'sources', label: 'Lead Source ROI' },
              { id: 'team', label: 'Rep Leaderboard' },
            ] as { id: ReportType; label: string }[]
          ).map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => setReport(r.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-[6px] transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                report === r.id
                  ? 'bg-white dark:bg-slate-800 text-[#0F172A] dark:text-slate-100 shadow-[0_1px_2px_rgba(15,23,42,0.06)]'
                  : 'text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start xl:self-auto">
          <button
            type="button"
            data-testid="reports-export-csv"
            onClick={handleDownloadReport}
            className="studio-press h-9 px-3.5 text-xs font-medium text-[#475569] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.1)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export CSV</span>
          </button>
          <button
            type="button"
            data-testid="reports-download-pdf"
            disabled={downloadingPdf}
            onClick={() => void handleDownloadPdfReport()}
            className="studio-press h-9 px-3.5 text-xs font-semibold text-white bg-[#0B1120] dark:bg-blue-600 hover:bg-[#1E293B] dark:hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileText className="w-3.5 h-3.5" />
            <span>{downloadingPdf ? 'Generating PDF...' : 'Download Executive PDF'}</span>
          </button>
          <button
            type="button"
            data-testid="reports-print-pdf"
            onClick={handlePrintPdf}
            className="studio-press h-9 px-3 text-xs font-medium text-[#475569] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.1)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer print:hidden"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print</span>
          </button>
        </div>
      </div>

      {/* Printable Report Canvas */}
      <div className="printable-report-content space-y-6">
        <div className="hidden print:flex items-center justify-between border-b border-slate-300 pb-4 mb-2">
          <div>
            <h1 className="text-xl font-bold text-slate-900 font-display">
              Veylo CRM — Executive Revenue Report
            </h1>
            <p className="text-xs text-slate-600 mt-0.5 tabular-nums">
              Base Currency: {currency} · Generated {formatShortDate(todayISO())}
            </p>
          </div>
          <div className="text-right text-xs font-mono tabular-nums text-slate-600">
            <p>Win Rate: {winLossSummary.winRate}%</p>
            <p>Closed Won: {formatCurrency(winLossSummary.wonVal, currency)}</p>
          </div>
        </div>

        {/* Executive KPI Strip */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className={`${CARD_SURFACE_CLASS} p-5 min-w-0`}>
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Closed Won Revenue</span>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400 truncate">
              {formatCurrency(winLossSummary.wonVal, currency)}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              {winLossSummary.won.length} won deals
            </p>
          </div>
          <div className={`${CARD_SURFACE_CLASS} p-5 min-w-0`}>
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Open Weighted Forecast</span>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-blue-700 dark:text-blue-400 truncate">
              {formatCurrency(winLossSummary.openWeightedVal, currency)}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              {winLossSummary.open.length} open deals
            </p>
          </div>
          <div className={`${CARD_SURFACE_CLASS} p-5 min-w-0`}>
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Overall Win Rate</span>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {winLossSummary.winRate}%
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              {winLossSummary.won.length} won · {winLossSummary.lost.length} lost
            </p>
          </div>
          <div className={`${CARD_SURFACE_CLASS} p-5 min-w-0`}>
            <span className="text-xs font-medium text-slate-500 dark:text-slate-400">Avg. Won Deal Size</span>
            <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100 truncate">
              {formatCurrency(winLossSummary.avgDealSize, currency)}
            </p>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
              Closed Lost: {formatCompactCurrency(winLossSummary.lostVal, currency)}
            </p>
          </div>
        </div>

        {report === 'executive' && (
          <div className="space-y-6">
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
              {renderStageFunnelCard()}
              {renderMonthlyRevenueCard()}
            </div>
            {renderLeadSourceChartCard()}
            {renderRepLeaderboardCard()}
          </div>
        )}

        {report === 'pipeline' && (
          <div className="space-y-6">
            {renderStageFunnelCard()}
            <div className={`${CARD_SURFACE_CLASS} overflow-hidden`}>
              <div className="p-5 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]">
                <h2 className="text-base font-semibold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em]">
                  Stage-by-Stage Forecast Breakdown
                </h2>
                <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                  Expected deal revenue weighted by stage close probability ({currency})
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[640px] text-left border-collapse">
                  <thead>
                    <tr className="bg-[#F4F7FA] dark:bg-[#161F30] shadow-[inset_0_-1px_0_0_rgba(15,23,42,0.08)] dark:shadow-[inset_0_-1px_0_0_#1E293B] text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                      <th className="py-2.5 px-4">Stage</th>
                      <th className="py-2.5 px-4 text-right">Probability</th>
                      <th className="py-2.5 px-4 text-right">Deals</th>
                      <th className="py-2.5 px-4 text-right">Stage Conv.</th>
                      <th className="py-2.5 px-4 text-right">Gross Value</th>
                      <th className="py-2.5 px-4 text-right">Weighted Forecast</th>
                      <th className="py-2.5 px-4 text-right">Avg. Deal Size</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B] text-sm">
                    {stageFunnel.map((row) => (
                      <tr key={row.stage} className="h-11 hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] transition-colors">
                        <td className="py-2.5 px-4 font-medium text-[#0F172A] dark:text-slate-100">{row.stage}</td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#64748B] dark:text-slate-400">
                          {row.probability}%
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#475569] dark:text-slate-300">
                          {row.count}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#1D4ED8] dark:text-blue-400">
                          {row.conversionPct !== null ? `${row.conversionPct}%` : '—'}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#0F172A] dark:text-slate-100">
                          {formatCurrency(row.total, currency)}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-[#1D4ED8] dark:text-blue-400">
                          {formatCurrency(row.weighted, currency)}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#64748B] dark:text-slate-400">
                          {formatCurrency(row.avg, currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {report === 'winloss' && (
          <div className="space-y-6">
            {renderMonthlyRevenueCard()}

            <div className={`${CARD_SURFACE_CLASS} overflow-hidden`}>
              <div className="p-5 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]">
                <h3 className="text-base font-semibold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em]">
                  Closed Outcomes Audit Log
                </h3>
                <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                  Historical deals showing original transaction currency and frozen exchange-rate snapshot
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-left border-collapse">
                  <thead>
                    <tr className="bg-[#F4F7FA] dark:bg-[#161F30] shadow-[inset_0_-1px_0_0_rgba(15,23,42,0.08)] dark:shadow-[inset_0_-1px_0_0_#1E293B] text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                      <th className="py-2.5 px-4">Deal</th>
                      <th className="py-2.5 px-4">Account</th>
                      <th className="py-2.5 px-4">Outcome</th>
                      <th className="py-2.5 px-4 text-right">Value</th>
                      <th className="py-2.5 px-4">Notes / Loss Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B] text-sm">
                    {[...winLossSummary.won, ...winLossSummary.lost].map((d) => {
                      const dealCurr = d.currencyCode || currency;
                      const conv = convertToBaseCurrency(
                        d.value,
                        dealCurr,
                        d.exchangeRateSnapshot,
                        currency
                      );
                      return (
                        <tr key={d.id} className="h-11 hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] transition-colors">
                          <td className="py-2.5 px-4 font-medium text-[#0F172A] dark:text-slate-100">{d.title}</td>
                          <td className="py-2.5 px-4 text-[#475569] dark:text-slate-300">{d.companyName || '—'}</td>
                          <td className="py-2.5 px-4">
                            <span
                              className={
                                d.status === 'Won'
                                  ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                                  : 'text-red-700 dark:text-red-400 font-medium'
                              }
                            >
                              {d.status}
                            </span>
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#0F172A] dark:text-slate-100">
                            <span className="font-semibold block">
                              {formatCurrency(d.value, dealCurr)}
                            </span>
                            {(conv.convertedFromForeign || conv.isLegacyBase) && (
                              <span className="block text-[11px] text-[#64748B] dark:text-slate-400 font-normal">
                                ≈ {formatCurrency(conv.baseAmount, conv.snapshotBaseCurrency || currency)}
                                {conv.isLegacyBase ? ` · Legacy (${conv.snapshotBaseCurrency})` : ''}
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-xs text-[#475569] dark:text-slate-300">
                            {d.lostReason || d.notes || '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {report === 'sources' && (
          <div className="space-y-6">
            {renderLeadSourceChartCard()}
            <div className={`${CARD_SURFACE_CLASS} overflow-hidden`}>
              <div className="p-5 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]">
                <h2 className="text-base font-semibold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em]">
                  Lead Source &amp; Channel Performance
                </h2>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-left border-collapse">
                  <thead>
                    <tr className="bg-[#F4F7FA] dark:bg-[#161F30] shadow-[inset_0_-1px_0_0_rgba(15,23,42,0.08)] dark:shadow-[inset_0_-1px_0_0_#1E293B] text-[11px] font-medium text-[#64748B] dark:text-slate-400">
                      <th className="py-2.5 px-4">Channel Source</th>
                      <th className="py-2.5 px-4 text-right">Contacts</th>
                      <th className="py-2.5 px-4 text-right">Avg. Lead Score</th>
                      <th className="py-2.5 px-4 text-right">Deals</th>
                      <th className="py-2.5 px-4 text-right">Open Pipeline</th>
                      <th className="py-2.5 px-4 text-right">Won Revenue</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B] text-sm">
                    {sourceRows.map((row) => (
                      <tr key={row.source} className="h-11 hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] transition-colors">
                        <td className="py-2.5 px-4 font-medium text-[#0F172A] dark:text-slate-100">{row.source}</td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#475569] dark:text-slate-300">
                          {row.contacts}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#475569] dark:text-slate-300">
                          {row.avgScore}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#475569] dark:text-slate-300">
                          {row.deals}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#0F172A] dark:text-slate-100">
                          {formatCurrency(row.openVal, currency)}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-emerald-700 dark:text-emerald-400">
                          {formatCurrency(row.wonVal, currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {report === 'team' && (
          <div className="space-y-6">
            {renderRepLeaderboardCard()}
          </div>
        )}
      </div>
    </div>
  );
};
