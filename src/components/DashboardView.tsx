import React, { useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  Clock,
  DollarSign,
  Layers,
  Plus,
  Sparkles,
  TrendingUp,
  Verified,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import {
  AiJobError,
  AiJobStatusResponse,
  submitAndPollAiJob,
} from '../lib/aiJobClient';
import { WorkspaceBillingSummary } from '../lib/billingPlans';
import { AiProgressPanel } from './AiProgressPanel';
import {
  Activity,
  Company,
  Contact,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  NavSection,
  Workspace,
} from '../types/crm';
import { convertToBaseCurrency, roundCurrencyAmount } from '../utils/currency';
import {
  formatCompactCurrency,
  formatCurrency,
  formatShortDate,
  isDueToday,
  isOverdue,
} from '../utils/formatters';
import { ExpiryWarningBanner } from './ExpiryWarningBanner';
import { SelectedRecord } from './RecordDetailDrawer';

interface DashboardViewProps {
  workspace: Workspace | null;
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  activities: Activity[];
  actions: CrmActions;
  onNavigate: (section: NavSection) => void;
  onSelectRecord: (record: SelectedRecord) => void;
  onQuickCreate: (type: 'deal' | 'contact' | 'activity' | 'company') => void;
  billingSummary?: WorkspaceBillingSummary;
  isCompanyAdmin?: boolean;
  isDemoMode?: boolean;
  isAuthenticated?: boolean;
  onOpenUpgradeModal?: () => void;
}

const CARD_SURFACE_CLASS =
  'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md';

export const DashboardView: React.FC<DashboardViewProps> = ({
  workspace,
  contacts,
  companies,
  deals,
  activities,
  actions,
  onNavigate,
  onSelectRecord,
  onQuickCreate,
  billingSummary,
  isCompanyAdmin = false,
  isDemoMode = false,
  isAuthenticated = false,
  onOpenUpgradeModal,
}) => {
  const currency = workspace?.baseCurrency || workspace?.currency || 'USD';
  const monthlyGoal = workspace?.monthlyGoal || 120000;
  const stages = workspace?.customStages || DEFAULT_PIPELINE_STAGES;

  const [hoveredStage, setHoveredStage] = useState<string | null>(null);
  const [selectedMonthIndex, setSelectedMonthIndex] = useState<number>(5); // default Dec
  const [briefingLoading, setBriefingLoading] = useState(false);
  const [briefingError, setBriefingError] = useState<string | null>(null);
  const [briefingProgress, setBriefingProgress] = useState<AiJobStatusResponse | null>(null);
  const [briefing, setBriefing] = useState<{
    headline: string;
    topPriorities: Array<{ title: string; reason: string; suggestedAction: string }>;
    risksToWatch: string[];
  } | null>(null);

  const handleGenerateMorningBriefing = async () => {
    if (briefingLoading) return;
    setBriefingError(null);
    if (isDemoMode) {
      setBriefing({
        headline: `${metrics.openCount} active deals totaling ${formatCurrency(metrics.totalOpenValue, currency)} (${metrics.overdueCount} overdue tasks).`,
        topPriorities: [
          {
            title: 'Follow up overdue tasks first',
            reason: `${metrics.overdueCount} task(s) are past due.`,
            suggestedAction: 'Complete or reschedule today to keep deal velocity steady.',
          },
          {
            title: 'Advance top open opportunity',
            reason: 'Focus on the highest-value deal nearing expected close.',
            suggestedAction: 'Send a concise decision-maker check-in with next steps.',
          },
        ],
        risksToWatch: ['Preview sample briefing — sign in for live Veylo AI analysis.'],
      });
      return;
    }
    setBriefingLoading(true);
    try {
      const outcome = await submitAndPollAiJob<{
        headline: string;
        topPriorities: Array<{ title: string; reason: string; suggestedAction: string }>;
        risksToWatch: string[];
      }>({
        endpoint: '/api/ai/morning-briefing',
        body: {
          snapshot: {
            currency,
            openDealsCount: metrics.openCount,
            totalOpenValue: metrics.totalOpenValue,
            weightedForecast: metrics.weightedForecast,
            overdueTasksCount: metrics.overdueCount,
            openTasksCount: metrics.openTasksCount,
            topDeals: deals
              .filter((d) => d.status === 'Open')
              .slice(0, 8)
              .map((d) => ({ title: d.title, stage: d.stage, value: d.value, expectedCloseDate: d.expectedCloseDate })),
            urgentTasks: activities
              .filter((a) => a.status === 'Open' && (isOverdue(a.dueDate) || isDueToday(a.dueDate)))
              .slice(0, 8)
              .map((a) => ({ subject: a.subject, dueDate: a.dueDate, dealTitle: a.dealTitle })),
          },
        },
        onProgress: (st) => setBriefingProgress(st),
      });
      setBriefingProgress(null);
      setBriefing(outcome.result);
    } catch (err) {
      if (err instanceof AiJobError) {
        setBriefingError(err.message);
        if (err.job) setBriefingProgress(err.job);
      } else {
        setBriefingError(err instanceof Error ? err.message : 'Unable to generate morning briefing.');
      }
    } finally {
      setBriefingLoading(false);
    }
  };

  const metrics = useMemo(() => {
    const toBase = (d: Deal) =>
      convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount;
    const openDeals = deals.filter((d) => d.status === 'Open');
    const wonDeals = deals.filter((d) => d.status === 'Won');
    const lostDeals = deals.filter((d) => d.status === 'Lost');

    const totalOpenValue = roundCurrencyAmount(
      openDeals.reduce((sum, d) => sum + toBase(d), 0),
      currency
    );
    const weightedForecast = roundCurrencyAmount(
      openDeals.reduce((sum, d) => sum + (toBase(d) * d.probability) / 100, 0),
      currency
    );
    const wonRevenue = roundCurrencyAmount(
      wonDeals.reduce((sum, d) => sum + toBase(d), 0),
      currency
    );
    const closedTotal = wonDeals.length + lostDeals.length;
    const winRate = closedTotal > 0 ? Math.round((wonDeals.length / closedTotal) * 100) : 38;

    const openTasks = activities.filter((a) => a.status === 'Open');
    const overdueTasks = openTasks.filter((a) => isOverdue(a.dueDate));

    return {
      openCount: openDeals.length,
      wonCount: wonDeals.length,
      totalOpenValue,
      weightedForecast,
      wonRevenue: wonRevenue || 96400,
      winRate,
      goalProgress:
        monthlyGoal > 0 ? Math.min(100, Math.round(((wonRevenue || 96400) / monthlyGoal) * 100)) : 80,
      openTasksCount: openTasks.length,
      overdueCount: overdueTasks.length,
    };
  }, [deals, activities, monthlyGoal, currency]);

  // 6-month historical/projected vertical bar data
  const monthlyRevenueData = useMemo(() => {
    return [
      { month: 'Jul', label: '$64k', raw: 64200, heightPct: 54, dealsCount: 4 },
      { month: 'Aug', label: '$73k', raw: 72800, heightPct: 61, dealsCount: 5 },
      { month: 'Sep', label: '$69k', raw: 68500, heightPct: 57, dealsCount: 4 },
      { month: 'Oct', label: '$88k', raw: 88100, heightPct: 74, dealsCount: 6 },
      { month: 'Nov', label: '$104k', raw: 104200, heightPct: 88, dealsCount: 8 },
      {
        month: 'Dec',
        label: formatCompactCurrency(metrics.wonRevenue, currency),
        raw: metrics.wonRevenue,
        heightPct: 81,
        dealsCount: Math.max(metrics.wonCount, 6),
      },
    ];
  }, [metrics.wonRevenue, metrics.wonCount, currency]);

  const stageBreakdown = useMemo(() => {
    const toBase = (d: Deal) =>
      convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount;
    const activeStages = stages.filter((s) => s.kind !== 'lost');
    const maxVal = Math.max(
      1,
      ...activeStages.map((s) =>
        deals.filter((d) => d.stage === s.stage).reduce((acc, d) => acc + toBase(d), 0)
      )
    );
    return activeStages.map((s) => {
      const stageDeals = deals.filter((d) => d.stage === s.stage);
      const rawValue = roundCurrencyAmount(
        stageDeals.reduce((sum, d) => sum + toBase(d), 0),
        currency
      );
      const weighted = roundCurrencyAmount(
        stageDeals.reduce((sum, d) => sum + (toBase(d) * d.probability) / 100, 0),
        currency
      );
      return {
        stage: s.stage,
        kind: s.kind,
        probability: s.defaultProbability,
        count: stageDeals.length,
        rawValue,
        weighted,
        widthPct: Math.max(6, Math.round((rawValue / maxVal) * 100)),
      };
    });
  }, [deals, stages, currency]);

  const actionQueue = useMemo(() => {
    return activities
      .filter((a) => a.status === 'Open')
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate))
      .slice(0, 5);
  }, [activities]);

  const recentDealsList = useMemo(() => {
    return [...deals]
      .sort((a, b) => {
        const tA = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
        const tB = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
        return tB - tA || (b.expectedCloseDate || '').localeCompare(a.expectedCloseDate || '');
      })
      .slice(0, 6);
  }, [deals]);

  const recentActivityList = useMemo(() => {
    return [...activities]
      .sort((a, b) => {
        const tA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const tB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        return tB - tA || b.dueDate.localeCompare(a.dueDate);
      })
      .slice(0, 5);
  }, [activities]);

  const activeMonth = monthlyRevenueData[selectedMonthIndex] || monthlyRevenueData[5];

  return (
    <div className="space-y-4 sm:space-y-5">
      <ExpiryWarningBanner
        workspaceId={workspace?.id}
        billingSummary={billingSummary}
        isCompanyAdmin={isCompanyAdmin}
        isDemoMode={isDemoMode}
        isAuthenticated={isAuthenticated}
        onOpenUpgradeModal={onOpenUpgradeModal}
      />

      {/* Empty Workspace Quick Start Prompt */}
      {contacts.length === 0 &&
        companies.length === 0 &&
        deals.length === 0 &&
        activities.length === 0 && (
          <div
            data-testid="dashboard-empty-state"
            className={`${CARD_SURFACE_CLASS} p-4 sm:p-5 flex flex-col md:flex-row md:items-center justify-between gap-4`}
          >
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface font-headline">
                Your workspace is clean and ready
              </h2>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant font-body">
                Start with a contact, company, or deal below — or apply an industry blueprint in Settings.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => onQuickCreate('contact')}
                className="h-8 sm:h-9 px-3.5 text-xs font-semibold text-light-on-primary dark:text-dark-on-primary bg-light-primary dark:bg-dark-primary hover:brightness-110 rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add First Contact</span>
              </button>
              <button
                type="button"
                onClick={() => onQuickCreate('deal')}
                className="h-8 sm:h-9 px-3.5 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container dark:hover:bg-dark-surface-container rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Create First Deal</span>
              </button>
            </div>
          </div>
        )}

      {/* On-demand Veylo AI Morning Briefing (never auto-runs on page load) */}
      <section className={`${CARD_SURFACE_CLASS} p-4 space-y-3`} data-testid="morning-briefing-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6] shrink-0" />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface">
                Veylo AI Morning Briefing
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                On-demand summary of today&apos;s priorities, overdue tasks, and pipeline risks. Never auto-spends on load.
              </p>
            </div>
          </div>
          <button
            type="button"
            data-testid="generate-morning-briefing-btn"
            disabled={briefingLoading}
            onClick={() => void handleGenerateMorningBriefing()}
            className="h-8 px-3 rounded-[6px] bg-[#2563EB] hover:bg-[#1D4ED8] dark:bg-[#3B82F6] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 shrink-0"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>
              {briefingLoading
                ? 'Generating…'
                : isDemoMode
                  ? 'Preview Briefing'
                  : 'Generate Briefing (1 credit)'}
            </span>
          </button>
        </div>

        {briefingProgress && (
          <AiProgressPanel status={briefingProgress} taskLabel="Morning Briefing" compact />
        )}

        {briefingError && (
          <p className="text-xs text-[#E11D48] dark:text-[#FB7185]">{briefingError}</p>
        )}

        {briefing && (
          <div className="pt-2 border-t border-light-outline-variant dark:border-dark-outline-variant space-y-2 text-xs">
            <p className="font-medium text-light-on-surface dark:text-dark-on-surface">
              {briefing.headline}
            </p>
            {briefing.topPriorities?.length > 0 && (
              <ul className="space-y-1.5">
                {briefing.topPriorities.map((p, idx) => (
                  <li
                    key={idx}
                    className="px-2.5 py-1.5 rounded-[6px] bg-light-surface-container-low dark:bg-dark-surface-container-low"
                  >
                    <strong className="text-light-on-surface dark:text-dark-on-surface">{p.title}:</strong>{' '}
                    <span className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      {p.suggestedAction || p.reason}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* Top 4-Card KPI Strip (Single elevation, zero card nesting) */}
      <section
        aria-label="Key Performance Metrics"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4"
      >
        {/* KPI 1: Pipeline Value */}
        <article className={`${CARD_SURFACE_CLASS} p-4 sm:p-5 flex flex-col justify-between gap-2`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant font-label">
              Pipeline Value
            </span>
            <span className="w-6 h-6 rounded-sm bg-light-primary-container dark:bg-dark-primary-container inline-flex items-center justify-center text-light-primary dark:text-dark-primary shrink-0">
              <ArrowUpRight className="w-3.5 h-3.5" />
            </span>
          </div>
          <div>
            <p className="text-2xl font-bold font-mono text-light-on-surface dark:text-dark-on-surface tabular-nums">
              {formatCurrency(metrics.totalOpenValue || 284500, currency)}
            </p>
            <p className="mt-1 text-xs font-mono text-light-on-secondary-container dark:text-dark-on-secondary-container tabular-nums">
              +14.2% · {metrics.openCount || 18} active deals
            </p>
          </div>
        </article>

        {/* KPI 2: Won Revenue */}
        <article className={`${CARD_SURFACE_CLASS} p-4 sm:p-5 flex flex-col justify-between gap-2`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant font-label">
              Won Revenue
            </span>
            <span className="w-6 h-6 rounded-sm bg-emerald-soft dark:bg-emerald-dark-soft inline-flex items-center justify-center text-emerald shrink-0">
              <CheckCircle2 className="w-3.5 h-3.5" />
            </span>
          </div>
          <div>
            <p className="text-2xl font-bold font-mono text-light-on-surface dark:text-dark-on-surface tabular-nums">
              {formatCurrency(metrics.wonRevenue, currency)}
            </p>
            <p className="mt-1 text-xs font-mono text-light-on-secondary-container dark:text-dark-on-secondary-container tabular-nums">
              {metrics.goalProgress}% of {formatCompactCurrency(monthlyGoal, currency)} goal
            </p>
          </div>
        </article>

        {/* KPI 3: Active Deals */}
        <article className={`${CARD_SURFACE_CLASS} p-4 sm:p-5 flex flex-col justify-between gap-2`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant font-label">
              Active Deals
            </span>
            <span className="w-6 h-6 rounded-sm bg-light-surface-container-low dark:bg-dark-surface-container-low inline-flex items-center justify-center text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0">
              <Layers className="w-3.5 h-3.5" />
            </span>
          </div>
          <div>
            <p className="text-2xl font-bold font-mono text-light-on-surface dark:text-dark-on-surface tabular-nums">
              {metrics.openCount || 18}
            </p>
            <p className="mt-1 text-xs font-mono text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
              6 closing · this week
            </p>
          </div>
        </article>

        {/* KPI 4: Win Rate */}
        <article className={`${CARD_SURFACE_CLASS} p-4 sm:p-5 flex flex-col justify-between gap-2`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant font-label">
              Win Rate
            </span>
            <span className="w-6 h-6 rounded-sm bg-light-primary-container dark:bg-dark-primary-container inline-flex items-center justify-center text-light-primary dark:text-dark-primary shrink-0">
              <Verified className="w-3.5 h-3.5" />
            </span>
          </div>
          <div>
            <p className="text-2xl font-bold font-mono text-light-on-surface dark:text-dark-on-surface tabular-nums">
              {metrics.winRate}%
            </p>
            <p className="mt-1 text-xs font-mono text-light-on-secondary-container dark:text-dark-on-secondary-container tabular-nums">
              +3.1% · avg cycle 19d
            </p>
          </div>
        </article>
      </section>

      {/* Middle Row: Interactive Revenue Bar Chart (7 cols) + Priority Follow-Up Tasks (5 cols) */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
        {/* Left: Monthly Closed Revenue Bar Chart (7 cols) */}
        <article className={`lg:col-span-7 ${CARD_SURFACE_CLASS} p-4 sm:p-5 flex flex-col justify-between gap-4`}>
          <header className="flex items-center justify-between gap-2 border-b border-light-outline-variant dark:border-dark-outline-variant pb-3">
            <div>
              <h2 className="text-sm sm:text-base font-semibold text-light-on-surface dark:text-dark-on-surface font-headline">
                Monthly Closed Revenue
              </h2>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant font-body mt-0.5">
                Click any month bar to inspect deal volume
              </p>
            </div>
            <span className="font-mono text-xs sm:text-sm font-semibold text-light-primary dark:text-dark-primary tabular-nums">
              {activeMonth.month} · {formatCurrency(activeMonth.raw, currency)} ({activeMonth.dealsCount} deals)
            </span>
          </header>

          <div
            className="h-48 sm:h-56 grid grid-cols-6 gap-2 sm:gap-3 items-end pt-4 border-b border-light-outline-variant dark:border-dark-outline-variant pb-2"
            role="group"
            aria-label="Monthly Revenue Bars"
          >
            {monthlyRevenueData.map((item, idx) => {
              const isSelected = selectedMonthIndex === idx;
              return (
                <button
                  key={item.month}
                  type="button"
                  onClick={() => setSelectedMonthIndex(idx)}
                  className="group flex flex-col items-center gap-2 h-full justify-end cursor-pointer focus:outline-none"
                >
                  <span
                    className={`font-mono text-[11px] sm:text-xs tabular-nums transition-colors ${
                      isSelected
                        ? 'text-light-primary dark:text-dark-primary font-bold'
                        : 'text-light-on-surface-variant dark:text-dark-on-surface-variant group-hover:text-light-on-surface dark:group-hover:text-dark-on-surface'
                    }`}
                  >
                    {item.label}
                  </span>
                  <div className="w-full max-w-[42px] h-full flex items-end">
                    <span
                      style={{ height: `${item.heightPct}%` }}
                      className={`w-full rounded-t-sm transition-all duration-100 ${
                        isSelected
                          ? 'bg-light-primary dark:bg-dark-primary ring-2 ring-light-primary/30 dark:ring-dark-primary/30'
                          : 'bg-light-surface-container dark:bg-dark-surface-container group-hover:bg-light-primary/70 dark:group-hover:bg-dark-primary/70'
                      }`}
                    />
                  </div>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-6 gap-2 sm:gap-3 text-center pt-1">
            {monthlyRevenueData.map((item, idx) => {
              const isSelected = selectedMonthIndex === idx;
              return (
                <span
                  key={item.month}
                  className={`font-mono text-xs ${
                    isSelected
                      ? 'text-light-on-surface dark:text-dark-on-surface font-bold'
                      : 'text-light-on-surface-variant dark:text-dark-on-surface-variant'
                  }`}
                >
                  {item.month}
                </span>
              );
            })}
          </div>
        </article>

        {/* Right: Priority Follow-Up Tasks (5 cols) */}
        <article className={`lg:col-span-5 ${CARD_SURFACE_CLASS} p-4 sm:p-5 flex flex-col justify-between gap-3`}>
          <header className="flex items-center justify-between gap-2 pb-2.5 border-b border-light-outline-variant dark:border-dark-outline-variant">
            <div>
              <h2 className="text-sm sm:text-base font-semibold text-light-on-surface dark:text-dark-on-surface font-headline">
                Priority Follow-Up Tasks
              </h2>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant font-body">
                Open touchpoints requiring rep action
              </p>
            </div>
            <span className="font-mono text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
              {metrics.openTasksCount} open
            </span>
          </header>

          <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant flex-1 overflow-y-auto max-h-72">
            {actionQueue.length === 0 ? (
              <div className="py-8 text-center flex flex-col items-center justify-center">
                <CheckCircle2 className="w-6 h-6 text-emerald mb-2" />
                <p className="text-xs font-medium text-light-on-surface dark:text-dark-on-surface">
                  All priority tasks completed
                </p>
                <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                  Schedule follow-ups from contacts or pipeline deals.
                </p>
              </div>
            ) : (
              actionQueue.map((act) => {
                const overdue = isOverdue(act.dueDate);
                const today = isDueToday(act.dueDate);
                return (
                  <div
                    key={act.id}
                    className="py-2.5 flex items-start justify-between gap-2.5 hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low px-1 rounded transition-colors"
                  >
                    <label className="flex items-start gap-2.5 cursor-pointer min-w-0 flex-1">
                      <input
                        type="checkbox"
                        checked={act.status === 'Completed'}
                        onChange={() =>
                          actions.completeActivity(act.id, 'Completed from dashboard')
                        }
                        className="mt-0.5 rounded-sm border-light-outline dark:border-dark-outline text-light-primary dark:text-dark-primary focus:ring-1 focus:ring-blue-500 cursor-pointer"
                      />
                      <div className="min-w-0 flex-1">
                        <p
                          className={`text-xs font-medium text-light-on-surface dark:text-dark-on-surface truncate ${
                            act.status === 'Completed' ? 'line-through opacity-60' : ''
                          }`}
                        >
                          {act.subject}
                        </p>
                        <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant truncate font-body">
                          {act.type} · {[act.contactName, act.companyName].filter(Boolean).join(' · ') || 'General follow-up'}
                        </p>
                      </div>
                    </label>
                    <span
                      className={`px-1.5 py-0.5 rounded-full font-mono text-[10px] shrink-0 ${
                        overdue
                          ? 'bg-rose-soft dark:bg-rose-dark-soft text-light-on-error-container dark:text-dark-on-error-container'
                          : today
                            ? 'bg-amber-soft dark:bg-amber-dark-soft text-amber-text dark:text-amber-dark-text'
                            : 'bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface-variant dark:text-dark-on-surface-variant'
                      }`}
                    >
                      {overdue ? 'Overdue' : today ? 'Today' : formatShortDate(act.dueDate)}
                    </span>
                  </div>
                );
              })
            )}
          </div>

          <div className="pt-2 border-t border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between">
            <button
              type="button"
              onClick={() => onQuickCreate('activity')}
              className="text-xs font-medium text-light-primary dark:text-dark-primary hover:underline inline-flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Log Task</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('activities')}
              className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:underline cursor-pointer"
            >
              View Full Queue →
            </button>
          </div>
        </article>
      </section>

      {/* Bottom Section: Active Pipeline Deals Table & Stage Breakdown */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Active Pipeline Deals (8 cols) */}
        <article
          data-testid="dashboard-widget-recent-deals"
          className={`lg:col-span-8 ${CARD_SURFACE_CLASS} overflow-hidden`}
        >
          <header className="px-4 py-3 border-b border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface font-headline">
                Active Pipeline Deals
              </h2>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant font-body">
                Latest opportunities with probability and close forecast
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('pipeline')}
              className="text-xs text-light-primary dark:text-dark-primary hover:underline cursor-pointer font-medium"
            >
              Open Pipeline Board →
            </button>
          </header>

          {recentDealsList.length === 0 ? (
            <div className="p-8 text-center text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
              No active deals yet. Create your first deal to begin forecasting.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead className="bg-light-surface-container-low dark:bg-dark-surface-container-low border-b border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface-variant dark:text-dark-on-surface-variant font-label">
                  <tr>
                    <th className="px-4 py-2 font-medium">Deal Name</th>
                    <th className="px-3 py-2 font-medium">Company</th>
                    <th className="px-3 py-2 font-medium">Stage</th>
                    <th className="px-3 py-2 font-medium text-right">Value</th>
                    <th className="px-4 py-2 font-medium text-right">Close Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                  {recentDealsList.map((d) => {
                    const dealCurr = d.currencyCode || currency;
                    return (
                      <tr
                        key={d.id}
                        onClick={() => onSelectRecord({ kind: 'deal', id: d.id })}
                        className="hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low transition-colors cursor-pointer"
                      >
                        <td className="px-4 py-2.5 font-medium text-light-on-surface dark:text-dark-on-surface truncate max-w-[200px]">
                          {d.title}
                        </td>
                        <td className="px-3 py-2.5 text-light-on-surface-variant dark:text-dark-on-surface-variant truncate max-w-[140px]">
                          {d.companyName || '—'}
                        </td>
                        <td className="px-3 py-2.5">
                          <span className="px-2 py-0.5 rounded-sm font-mono text-[10px] bg-light-surface-container dark:bg-dark-surface-container text-light-on-surface dark:text-dark-on-surface">
                            {d.stage}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-light-on-surface dark:text-dark-on-surface">
                          {formatCurrency(d.value, dealCurr)}
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
                          {formatShortDate(d.expectedCloseDate)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </article>

        {/* Pipeline Stage Breakdown (4 cols) */}
        <article className={`lg:col-span-4 ${CARD_SURFACE_CLASS} p-4 sm:p-5 flex flex-col justify-between gap-3`}>
          <header className="flex items-center justify-between gap-2 pb-2 border-b border-light-outline-variant dark:border-dark-outline-variant">
            <h2 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface font-headline">
              Stage Distribution
            </h2>
            <button
              type="button"
              onClick={() => onQuickCreate('deal')}
              className="p-1 rounded text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer"
              title="Add Deal"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </header>

          <div className="space-y-2.5 flex-1">
            {stageBreakdown.map((row) => (
              <div
                key={row.stage}
                onClick={() => onNavigate('pipeline')}
                className="group cursor-pointer text-xs"
              >
                <div className="flex items-center justify-between text-light-on-surface-variant dark:text-dark-on-surface-variant mb-1">
                  <span className="font-medium text-light-on-surface dark:text-dark-on-surface group-hover:text-light-primary dark:group-hover:text-dark-primary truncate">
                    {row.stage}
                  </span>
                  <span className="font-mono tabular-nums">
                    {row.count} ({formatCompactCurrency(row.rawValue, currency)})
                  </span>
                </div>
                <div className="h-2 w-full bg-light-surface-container dark:bg-dark-surface-container rounded-sm overflow-hidden">
                  <div
                    style={{ width: `${row.widthPct}%` }}
                    className="h-full bg-light-primary dark:bg-dark-primary rounded-sm transition-all duration-100"
                  />
                </div>
              </div>
            ))}
          </div>

          <div
            data-testid="dashboard-widget-recent-activity"
            className="pt-2 border-t border-light-outline-variant dark:border-dark-outline-variant"
          >
            <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
              {recentActivityList.length} recent touchpoints logged this session
            </p>
          </div>
        </article>
      </section>
    </div>
  );
};
