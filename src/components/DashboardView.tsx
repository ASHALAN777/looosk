import React, { useMemo, useState } from 'react';
import { ArrowUpRight, Check, Plus } from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { WorkspaceBillingSummary } from '../lib/billingPlans';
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
  'bg-white border border-slate-200/80 shadow-xs rounded-xl';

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
  const monthlyGoal = workspace?.monthlyGoal || 35000;
  const stages = workspace?.customStages || DEFAULT_PIPELINE_STAGES;

  const [hoveredStage, setHoveredStage] = useState<string | null>(null);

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
    const winRate = closedTotal > 0 ? Math.round((wonDeals.length / closedTotal) * 100) : 0;

    const openTasks = activities.filter((a) => a.status === 'Open');
    const overdueTasks = openTasks.filter((a) => isOverdue(a.dueDate));

    return {
      openCount: openDeals.length,
      wonCount: wonDeals.length,
      totalOpenValue,
      weightedForecast,
      wonRevenue,
      winRate,
      goalProgress: monthlyGoal > 0 ? Math.min(100, Math.round((wonRevenue / monthlyGoal) * 100)) : 0,
      openTasksCount: openTasks.length,
      overdueCount: overdueTasks.length,
    };
  }, [deals, activities, monthlyGoal, currency]);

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
      .slice(0, 6);
  }, [activities]);

  const recentDealsList = useMemo(() => {
    return [...deals]
      .sort((a, b) => {
        const tA = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
        const tB = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
        return tB - tA || (b.expectedCloseDate || '').localeCompare(a.expectedCloseDate || '');
      })
      .slice(0, 5);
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

  return (
    <div className="space-y-5">
      <ExpiryWarningBanner
        workspaceId={workspace?.id}
        billingSummary={billingSummary}
        isCompanyAdmin={isCompanyAdmin}
        isDemoMode={isDemoMode}
        isAuthenticated={isAuthenticated}
        onOpenUpgradeModal={onOpenUpgradeModal}
      />

      {(staleDeals.length > 0 || staleSweepFeedback) && (
        <div
          data-testid="dashboard-stale-deal-banner"
          className={`rounded-xl border px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
            staleDeals.length > 0
              ? 'bg-amber-50/90 border-amber-200 text-amber-950'
              : 'bg-emerald-50 border-emerald-200 text-emerald-900'
          }`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle
              className={`w-4 h-4 mt-0.5 shrink-0 ${
                staleDeals.length > 0 ? 'text-amber-600' : 'text-emerald-600'
              }`}
            />
            <div className="min-w-0">
              <p className="text-xs font-semibold tabular-nums">
                {staleDeals.length > 0
                  ? `${staleDeals.length} open ${staleDeals.length === 1 ? 'deal has' : 'deals have'} had no activity in 5+ days`
                  : 'Follow-Up Sweep Complete'}
              </p>
              <p className="text-xs opacity-85 mt-0.5 truncate tabular-nums">
                {staleSweepFeedback ||
                  staleDeals
                    .slice(0, 3)
                    .map((item) => `${item.deal.title} (${item.daysInactive}d inactive)`)
                    .join(' · ')}
              </p>
            </div>
          </div>
          {staleDeals.length > 0 && (
            <button
              type="button"
              data-testid="dashboard-stale-sweep-btn"
              disabled={sweepingStale}
              onClick={() => void handleRunStaleSweep()}
              className="px-3.5 py-1.5 text-xs font-semibold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-60 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
            >
              {sweepingStale ? 'Creating Tasks...' : 'Auto-Create Follow-Up Tasks'}
            </button>
          )}
        </div>
      )}

      {/* Empty Workspace Quick Start Prompt */}
      {contacts.length === 0 &&
        companies.length === 0 &&
        deals.length === 0 &&
        activities.length === 0 && (
          <div
            data-testid="dashboard-empty-state"
            className={`${CARD_SURFACE_CLASS} p-5 flex flex-col md:flex-row md:items-center justify-between gap-4`}
          >
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-slate-900 font-display">
                Your workspace is clean and ready
              </h2>
              <p className="text-xs text-slate-600">
                Start with a contact, company, or deal below — or apply an industry blueprint in Settings.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => onQuickCreate('contact')}
                className="h-9 px-3.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add First Contact</span>
              </button>
              <button
                type="button"
                onClick={() => onQuickCreate('deal')}
                className="h-9 px-3.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Create First Deal</span>
              </button>
            </div>
          </div>
        )}

      {/* Fixed, Balanced 3-Row Executive Grid (Zero Empty Gaps) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        {/* Row 1 (Full Width): Revenue & Pipeline KPIs */}
        <section
          aria-label="Revenue and Pipeline KPIs"
          className="col-span-full grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4"
        >
          <div className={`${CARD_SURFACE_CLASS} hover:border-slate-300 transition-colors p-5 min-w-0`}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-500">Open Pipeline</span>
              <button
                type="button"
                onClick={() => onNavigate('pipeline')}
                className="text-xs text-blue-600 hover:underline inline-flex items-center gap-0.5 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
              >
                <span>Board</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </div>
            <p className="mt-2 text-2xl font-bold text-slate-900 font-mono tabular-nums truncate">
              {formatCurrency(metrics.totalOpenValue, currency)}
            </p>
            <p className="mt-1.5 text-xs text-slate-500 tabular-nums">
              {metrics.openCount} active deals · {companies.length} companies
            </p>
          </div>

          <div className={`${CARD_SURFACE_CLASS} hover:border-slate-300 transition-colors p-5 min-w-0`}>
            <span className="text-xs font-medium text-slate-500">Weighted Forecast</span>
            <p className="mt-2 text-2xl font-bold text-slate-900 font-mono tabular-nums truncate">
              {formatCurrency(metrics.weightedForecast, currency)}
            </p>
            <p className="mt-1.5 text-xs text-slate-500 tabular-nums">
              Stage-weighted expected revenue · {metrics.winRate}% win rate
            </p>
          </div>

          <div className={`${CARD_SURFACE_CLASS} hover:border-slate-300 transition-colors p-5 min-w-0`}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-500">Closed Won vs. Goal</span>
              <span className="text-xs font-mono tabular-nums text-emerald-700 font-medium shrink-0">
                {metrics.goalProgress}%
              </span>
            </div>
            <p className="mt-2 text-2xl font-bold text-slate-900 font-mono tabular-nums truncate">
              {formatCurrency(metrics.wonRevenue, currency)}
            </p>
            <div className="mt-2.5 h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
              <svg
                className="w-full h-full block"
                viewBox="0 0 100 6"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <rect width="100" height="6" fill="#f1f5f9" />
                <rect width={metrics.goalProgress} height="6" fill="#059669" />
              </svg>
            </div>
            <p className="mt-1.5 text-xs text-slate-500 font-mono tabular-nums truncate">
              Target {formatCompactCurrency(monthlyGoal, currency)} · {metrics.wonCount} won
            </p>
          </div>

          <div className={`${CARD_SURFACE_CLASS} hover:border-slate-300 transition-colors p-5 min-w-0`}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-slate-500">Follow-up Queue</span>
              <button
                type="button"
                onClick={() => onNavigate('activities')}
                className="text-xs text-blue-600 hover:underline inline-flex items-center gap-0.5 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
              >
                <span>Queue</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </div>
            <p className="mt-2 text-2xl font-bold text-slate-900 font-mono tabular-nums">
              {metrics.openTasksCount}
            </p>
            <p className="mt-1.5 text-xs tabular-nums">
              <span className={metrics.overdueCount > 0 ? 'text-red-700 font-medium' : 'text-slate-500'}>
                {metrics.overdueCount} overdue
              </span>
              <span className="text-slate-400"> · </span>
              <span className="text-slate-500">{contacts.length} total contacts</span>
            </p>
          </div>
        </section>

        {/* Row 2 Left (50%): Pipeline Stage Breakdown */}
        <div className="lg:col-span-6 min-w-0 flex flex-col">
          <div className={`${CARD_SURFACE_CLASS} p-5 sm:p-6 flex flex-col h-full min-w-0`}>
            <div className="flex items-start sm:items-center justify-between gap-4 mb-5">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-slate-900 font-display">
                  Pipeline Stage Breakdown
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Deal volume and probability-weighted contribution across active stages
                </p>
              </div>
              <button
                type="button"
                onClick={() => onQuickCreate('deal')}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Deal</span>
              </button>
            </div>

            <div className="space-y-3.5 flex-1">
              {stageBreakdown.map((row) => {
                const isHovered = hoveredStage === row.stage;
                return (
                  <div
                    key={row.stage}
                    onMouseEnter={() => setHoveredStage(row.stage)}
                    onMouseLeave={() => setHoveredStage(null)}
                    onClick={() => onNavigate('pipeline')}
                    className="group cursor-pointer"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-xs mb-1.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
                        <span className="font-medium text-slate-900 group-hover:text-blue-700 truncate">
                          {row.stage}
                        </span>
                        <span className="text-slate-400 font-mono tabular-nums whitespace-nowrap">
                          {row.probability}% prob · {row.count} {row.count === 1 ? 'deal' : 'deals'}
                        </span>
                      </div>
                      <div className="flex items-center gap-3 font-mono tabular-nums shrink-0">
                        <span className="text-slate-500 hidden sm:inline">
                          Wtd: {formatCompactCurrency(row.weighted, currency)}
                        </span>
                        <span className="font-semibold text-slate-900">
                          {formatCurrency(row.rawValue, currency)}
                        </span>
                      </div>
                    </div>
                    <div className="h-7 w-full bg-slate-100 rounded-md overflow-hidden flex items-center">
                      <svg
                        className="w-full h-full block"
                        viewBox="0 0 100 28"
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        <rect
                          width={row.rawValue > 0 ? row.widthPct : 0}
                          height="28"
                          fill={
                            row.kind === 'won'
                              ? '#059669'
                              : isHovered
                                ? '#1d4ed8'
                                : '#2563eb'
                          }
                        />
                      </svg>
                    </div>
                  </div>
                );
              })}
              {deals.length === 0 && (
                <p className="text-xs text-slate-500 pt-1">
                  No deals in pipeline yet — create your first deal to populate stage totals.
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Row 2 Right (50%): Today's Tasks & Follow-Ups */}
        <div className="lg:col-span-6 min-w-0 flex flex-col">
          <div className={`${CARD_SURFACE_CLASS} p-5 sm:p-6 flex flex-col h-full min-w-0`}>
            <div className="flex items-start sm:items-center justify-between gap-3 mb-4">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-slate-900 font-display">
                  Today&apos;s Tasks &amp; Follow-Ups
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Prioritized calls, tasks, and meetings
                </p>
              </div>
              <button
                type="button"
                onClick={() => onQuickCreate('activity')}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New Task</span>
              </button>
            </div>

            {actionQueue.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center py-8 text-center">
                <p className="text-sm font-medium text-slate-900">All caught up</p>
                <p className="text-xs text-slate-500 mt-1">
                  Schedule a call or follow-up task to keep deals moving.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 flex-1">
                {actionQueue.map((act) => {
                  const overdue = isOverdue(act.dueDate);
                  const today = isDueToday(act.dueDate);
                  return (
                    <div
                      key={act.id}
                      className="py-3 flex flex-col sm:flex-row sm:items-start justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-xs">
                          <span className="font-medium text-slate-700">{act.type}</span>
                          <span className="text-slate-300" aria-hidden="true">·</span>
                          <span
                            className={`font-mono tabular-nums font-medium ${
                              overdue
                                ? 'text-red-700'
                                : today
                                  ? 'text-amber-700'
                                  : 'text-slate-500'
                            }`}
                          >
                            {overdue ? 'Overdue · ' : today ? 'Today · ' : ''}
                            {formatShortDate(act.dueDate)}
                          </span>
                        </div>
                        <p className="mt-0.5 text-sm font-medium text-slate-900 truncate">
                          {act.subject}
                        </p>
                        {(act.contactName || act.companyName) && (
                          <button
                            type="button"
                            onClick={() => {
                              if (act.contactId) {
                                onSelectRecord({ kind: 'contact', id: act.contactId });
                              } else if (act.companyId) {
                                onSelectRecord({ kind: 'company', id: act.companyId });
                              }
                            }}
                            className="mt-0.5 text-xs text-blue-600 hover:underline truncate max-w-full block text-left cursor-pointer"
                          >
                            {[act.contactName, act.companyName].filter(Boolean).join(' · ')}
                          </button>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => actions.completeActivity(act.id, 'Completed from dashboard')}
                        className="px-2.5 py-1 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-emerald-50 hover:text-emerald-700 hover:border-emerald-200 rounded-md inline-flex items-center gap-1 shrink-0 self-start sm:self-auto cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>Done</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Row 3 Left (50%): Recent Deals */}
        <div className="lg:col-span-6 min-w-0 flex flex-col">
          <div
            data-testid="dashboard-widget-recent-deals"
            className={`${CARD_SURFACE_CLASS} p-5 sm:p-6 flex flex-col h-full min-w-0`}
          >
            <div className="flex items-start sm:items-center justify-between gap-3 mb-4">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-slate-900 font-display">
                  Recent Deals
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Latest pipeline opportunities with original and base currency totals
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('pipeline')}
                className="text-xs text-blue-600 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
              >
                All Deals
              </button>
            </div>

            {recentDealsList.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center py-8 text-center border border-dashed border-slate-200 rounded-xl space-y-1.5">
                <p className="text-xs font-medium text-slate-700">No deals recorded yet</p>
                <p className="text-xs text-slate-500">
                  Create a deal to track stage progress and expected close dates here.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 flex-1">
                {recentDealsList.map((d) => {
                  const dealCurr = d.currencyCode || currency;
                  const conv = convertToBaseCurrency(
                    d.value,
                    dealCurr,
                    d.exchangeRateSnapshot,
                    currency
                  );
                  return (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'deal', id: d.id })}
                      className="w-full py-2.5 flex items-center justify-between gap-3 text-left hover:bg-slate-50/70 -mx-2 px-2 rounded-lg transition-colors cursor-pointer"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-slate-900 truncate">{d.title}</p>
                        <p className="text-xs text-slate-500 truncate tabular-nums">
                          {d.companyName || 'No company'} · {d.stage} · Close{' '}
                          {formatShortDate(d.expectedCloseDate)}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-sm font-semibold font-mono tabular-nums text-slate-900">
                          {formatCurrency(d.value, dealCurr)}
                        </p>
                        {conv.convertedFromForeign && (
                          <p className="text-[11px] font-mono tabular-nums text-slate-500">
                            ≈ {formatCurrency(conv.baseAmount, conv.snapshotBaseCurrency || currency)}
                          </p>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Row 3 Right (50%): Recent Activity */}
        <div className="lg:col-span-6 min-w-0 flex flex-col">
          <div
            data-testid="dashboard-widget-recent-activity"
            className={`${CARD_SURFACE_CLASS} p-5 sm:p-6 flex flex-col h-full min-w-0`}
          >
            <div className="flex items-start sm:items-center justify-between gap-3 mb-4">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-slate-900 font-display">
                  Recent Activity
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Latest calls, emails, meetings, and completed touchpoints
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('activities')}
                className="text-xs text-blue-600 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
              >
                Activity Log
              </button>
            </div>

            {recentActivityList.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center py-8 text-center border border-dashed border-slate-200 rounded-xl space-y-1.5">
                <p className="text-xs font-medium text-slate-700">No recent activity</p>
                <p className="text-xs text-slate-500">
                  Log calls, meetings, or outreach messages to build your timeline.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-slate-100 flex-1">
                {recentActivityList.map((act) => (
                  <div
                    key={act.id}
                    className="py-2.5 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-slate-500">
                        <span className="font-medium text-slate-700">{act.type}</span>
                        <span aria-hidden="true">·</span>
                        <span
                          className={
                            act.status === 'Completed'
                              ? 'text-emerald-700 font-medium'
                              : 'text-blue-600 font-medium'
                          }
                        >
                          {act.status}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{formatShortDate(act.dueDate)}</span>
                      </div>
                      <p className="mt-0.5 text-sm font-medium text-slate-900 truncate">
                        {act.subject}
                      </p>
                    </div>
                    {(act.contactId || act.companyId) && (
                      <button
                        type="button"
                        onClick={() => {
                          if (act.contactId) {
                            onSelectRecord({ kind: 'contact', id: act.contactId });
                          } else if (act.companyId) {
                            onSelectRecord({ kind: 'company', id: act.companyId });
                          }
                        }}
                        className="text-xs text-blue-600 hover:underline shrink-0 cursor-pointer"
                      >
                        Open
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
