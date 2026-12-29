import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Building2,
  CheckCircle2,
  Layers,
  LayoutDashboard,
  Plus,
  Users,
  Verified,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { WorkspaceBillingSummary } from '../lib/billingPlans';
import {
  Activity,
  Company,
  Contact,
  Deal,
  NavSection,
  Workspace,
} from '../types/crm';
import { computeDashboardMetrics } from '../utils/dashboardMetrics';
import {
  formatCompactCurrency,
  formatCurrency,
  formatShortDate,
  isDueToday,
  isOverdue,
} from '../utils/formatters';
import { ActivityActionPopover } from './ActivityActionPopover';
import { ExpiryWarningBanner } from './ExpiryWarningBanner';
import { SelectedRecord } from './RecordDetailDrawer';
import { SectionHeader } from './SectionHeader';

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
  canCreateLeads?: boolean;
  canCreateContacts?: boolean;
  canCreateCompanies?: boolean;
  canManageDeals?: boolean;
  canViewCompanyRevenue?: boolean;
  isHydrating?: boolean;
  hydrationError?: string | null;
  onRetryHydration?: () => void;
  onNotify?: (message: string, tone?: 'success' | 'error') => void;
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
  canCreateLeads = true,
  canCreateContacts = true,
  canCreateCompanies: _canCreateCompanies = true,
  canManageDeals = true,
  canViewCompanyRevenue = true,
  isHydrating = false,
  hydrationError = null,
  onRetryHydration,
  onNotify,
}) => {
  const canCreateContactOrLead = canCreateLeads || canCreateContacts;
  const currency = workspace?.baseCurrency || workspace?.currency || 'USD';
  const [selectedMonthIndex, setSelectedMonthIndex] = useState<number>(5);
  const [openActivityMenuId, setOpenActivityMenuId] = useState<string | null>(null);

  const handleOpenActivityDetails = (act: Activity) => {
    if (act.dealId) {
      onSelectRecord({ kind: 'deal', id: act.dealId });
      return;
    }
    if (act.contactId) {
      onSelectRecord({ kind: 'contact', id: act.contactId });
      return;
    }
    if (act.companyId) {
      onSelectRecord({ kind: 'company', id: act.companyId });
      return;
    }
    onNavigate('activities');
  };

  const handleCompleteActivity = async (activityId: string) => {
    await actions.completeActivity(activityId, 'Completed from dashboard');
    onNotify?.('Activity marked as completed.');
  };

  const handleRescheduleActivity = async (
    activityId: string,
    patch: { dueDate: string; meetingTime?: string }
  ) => {
    await actions.updateActivity(activityId, patch);
    onNotify?.(
      patch.meetingTime
        ? `Activity rescheduled to ${patch.dueDate} at ${patch.meetingTime}.`
        : `Activity rescheduled to ${patch.dueDate}.`
    );
  };

  const metrics = useMemo(
    () =>
      computeDashboardMetrics({
        workspace,
        contacts,
        companies,
        deals,
        activities,
      }),
    [workspace, contacts, companies, deals, activities]
  );

  const activeMonth =
    metrics.monthlyRevenueSeries[selectedMonthIndex] ||
    metrics.monthlyRevenueSeries[metrics.monthlyRevenueSeries.length - 1];

  return (
    <div className="space-y-4 sm:space-y-5">
      <SectionHeader
        flushTop
        icon={LayoutDashboard}
        title="Dashboard"
        subtitle="Pipeline velocity, revenue performance, and priority follow-ups across your workspace"
        rightContent={
          <>
            <button
              type="button"
              disabled={!canCreateContactOrLead}
              title={!canCreateContactOrLead ? 'Permission required: Create Leads or Create Contacts' : undefined}
              onClick={() => canCreateContactOrLead && onQuickCreate('contact')}
              className="studio-press h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Contact</span>
            </button>
            <button
              type="button"
              disabled={!canManageDeals}
              title={!canManageDeals ? 'Permission required: Manage Deals' : undefined}
              onClick={() => canManageDeals && onQuickCreate('deal')}
              className="studio-press h-8 px-3.5 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Deal</span>
            </button>
          </>
        }
      />

      <ExpiryWarningBanner
        workspaceId={workspace?.id}
        billingSummary={billingSummary}
        isCompanyAdmin={isCompanyAdmin}
        isDemoMode={isDemoMode}
        isAuthenticated={isAuthenticated}
        onOpenUpgradeModal={onOpenUpgradeModal}
      />

      {/* Hydration Error State */}
      {!isHydrating && hydrationError && (
        <div
          role="alert"
          data-testid="dashboard-hydration-error"
          className={`${CARD_SURFACE_CLASS} p-4 flex flex-wrap items-center justify-between gap-3 border-rose-200 dark:border-rose-800/80 bg-rose-50/70 dark:bg-rose-950/40`}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-rose-900 dark:text-rose-100">
                Unable to load workspace counts
              </p>
              <p className="text-[11px] text-rose-700 dark:text-rose-200 mt-0.5">
                {hydrationError}
              </p>
            </div>
          </div>
          {onRetryHydration && (
            <button
              type="button"
              onClick={onRetryHydration}
              className="h-8 px-3 text-xs font-semibold text-white bg-rose-700 hover:bg-rose-800 rounded-lg cursor-pointer shrink-0"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {/* Empty Workspace Quick Start Prompt (suppressed while hydrating or errored) */}
      {!isHydrating &&
        !hydrationError &&
        metrics.totalContacts === 0 &&
        metrics.totalCompanies === 0 &&
        metrics.openCount === 0 &&
        metrics.wonCount === 0 &&
        metrics.lostCount === 0 &&
        activities.filter((a) => !a.deletedAt).length === 0 && (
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
                disabled={!canCreateContactOrLead}
                title={!canCreateContactOrLead ? 'Permission required: Create Leads or Create Contacts' : undefined}
                onClick={() => canCreateContactOrLead && onQuickCreate('contact')}
                className="h-8 sm:h-9 px-3.5 text-xs font-semibold text-light-on-primary dark:text-dark-on-primary bg-light-primary dark:bg-dark-primary hover:brightness-110 rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add First Contact</span>
              </button>
              <button
                type="button"
                disabled={!canManageDeals}
                title={!canManageDeals ? 'Permission required: Manage Deals' : undefined}
                onClick={() => canManageDeals && onQuickCreate('deal')}
                className="h-8 sm:h-9 px-3.5 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container dark:hover:bg-dark-surface-container rounded-sm inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Create First Deal</span>
              </button>
            </div>
          </div>
        )}

      {/* Top KPI Strip (Single elevation, real BYOS calculations) */}
      <section
        aria-label="Key Performance Metrics"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4"
      >
        {/* KPI 1: Open Pipeline Value */}
        <article className={`${CARD_SURFACE_CLASS} p-4 sm:p-5 flex flex-col justify-between gap-2`}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant font-label">
              Open Pipeline Value
            </span>
            <span className="w-6 h-6 rounded-sm bg-light-primary-container dark:bg-dark-primary-container inline-flex items-center justify-center text-light-primary dark:text-dark-primary shrink-0">
              <ArrowUpRight className="w-3.5 h-3.5" />
            </span>
          </div>
          <div>
            {isHydrating ? (
              <div data-testid="kpi-skeleton-pipeline" className="space-y-2 py-0.5">
                <div className="h-7 w-28 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                <div className="h-3.5 w-36 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
              </div>
            ) : (
              <>
                <p className="text-2xl font-bold font-mono text-light-on-surface dark:text-dark-on-surface tabular-nums">
                  {hydrationError ? '—' : formatCurrency(metrics.totalOpenValue, currency)}
                </p>
                <p className="mt-1 text-xs font-mono text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
                  {hydrationError
                    ? 'Data unavailable'
                    : `${metrics.openCount} active deal${metrics.openCount === 1 ? '' : 's'} · weighted ${formatCompactCurrency(metrics.weightedForecast, currency)}`}
                </p>
              </>
            )}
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
            {isHydrating ? (
              <div className="space-y-2 py-0.5">
                <div className="h-7 w-28 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                <div className="h-3.5 w-32 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
              </div>
            ) : (
              <>
                <p className="text-2xl font-bold font-mono text-light-on-surface dark:text-dark-on-surface tabular-nums">
                  {!canViewCompanyRevenue
                    ? 'Restricted'
                    : hydrationError
                      ? '—'
                      : formatCurrency(metrics.wonRevenue, currency)}
                </p>
                <p className="mt-1 text-xs font-mono text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
                  {!canViewCompanyRevenue ? (
                    'Requires View Company Revenue permission'
                  ) : hydrationError ? (
                    'Data unavailable'
                  ) : metrics.monthlyGoal !== null && metrics.goalProgress !== null ? (
                    <>
                      {metrics.goalProgress}% of {formatCompactCurrency(metrics.monthlyGoal, currency)} goal
                    </>
                  ) : (
                    'No monthly goal set'
                  )}
                </p>
              </>
            )}
          </div>
        </article>

        {/* KPI 3: Active Deals & Records */}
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
            {isHydrating ? (
              <div className="space-y-2 py-0.5">
                <div className="h-7 w-16 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                <div className="h-3.5 w-36 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
              </div>
            ) : (
              <>
                <p className="text-2xl font-bold font-mono text-light-on-surface dark:text-dark-on-surface tabular-nums">
                  {hydrationError ? '—' : metrics.openCount}
                </p>
                <p className="mt-1 text-xs font-mono text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
                  {hydrationError
                    ? 'Data unavailable'
                    : `${metrics.closingThisWeekCount} closing this week · ${metrics.wonCount} won / ${metrics.lostCount} lost`}
                </p>
              </>
            )}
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
            {isHydrating ? (
              <div className="space-y-2 py-0.5">
                <div className="h-7 w-16 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                <div className="h-3.5 w-28 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
              </div>
            ) : (
              <>
                <p className="text-2xl font-bold font-mono text-light-on-surface dark:text-dark-on-surface tabular-nums">
                  {hydrationError ? '—' : metrics.winRate !== null ? `${metrics.winRate}%` : '—'}
                </p>
                <p className="mt-1 text-xs font-mono text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
                  {hydrationError
                    ? 'Data unavailable'
                    : metrics.winRate !== null
                      ? metrics.avgCycleDays !== null
                        ? `avg cycle ${metrics.avgCycleDays}d · ${metrics.wonCount + metrics.lostCount} closed`
                        : `${metrics.wonCount + metrics.lostCount} closed deal${metrics.wonCount + metrics.lostCount === 1 ? '' : 's'}`
                      : 'No closed deals yet'}
                </p>
              </>
            )}
          </div>
        </article>
      </section>

      {/* Workspace Record Totals Strip */}
      <section
        aria-label="CRM Record Totals"
        className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs"
      >
        <button
          type="button"
          onClick={() => onNavigate('contacts')}
          className={`${CARD_SURFACE_CLASS} px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low transition-colors cursor-pointer`}
        >
          <span className="flex items-center gap-2 text-light-on-surface-variant dark:text-dark-on-surface-variant">
            <Users className="w-3.5 h-3.5 shrink-0" />
            <span>Total Contacts</span>
          </span>
          <span className="font-mono font-semibold tabular-nums text-light-on-surface dark:text-dark-on-surface">
            {isHydrating ? (
              <span className="inline-block w-7 h-4 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse align-middle" />
            ) : hydrationError ? (
              '—'
            ) : (
              metrics.totalContacts
            )}
          </span>
        </button>
        <button
          type="button"
          onClick={() => onNavigate('companies')}
          className={`${CARD_SURFACE_CLASS} px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low transition-colors cursor-pointer`}
        >
          <span className="flex items-center gap-2 text-light-on-surface-variant dark:text-dark-on-surface-variant">
            <Building2 className="w-3.5 h-3.5 shrink-0" />
            <span>Total Companies</span>
          </span>
          <span className="font-mono font-semibold tabular-nums text-light-on-surface dark:text-dark-on-surface">
            {isHydrating ? (
              <span className="inline-block w-7 h-4 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse align-middle" />
            ) : hydrationError ? (
              '—'
            ) : (
              metrics.totalCompanies
            )}
          </span>
        </button>
        <div className={`${CARD_SURFACE_CLASS} px-3.5 py-2.5 flex items-center justify-between gap-2`}>
          <span className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
            Won Deals
          </span>
          <span className="font-mono font-semibold tabular-nums text-emerald">
            {isHydrating ? (
              <span className="inline-block w-7 h-4 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse align-middle" />
            ) : hydrationError ? (
              '—'
            ) : (
              metrics.wonCount
            )}
          </span>
        </div>
        <div className={`${CARD_SURFACE_CLASS} px-3.5 py-2.5 flex items-center justify-between gap-2`}>
          <span className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
            Lost Deals
          </span>
          <span className="font-mono font-semibold tabular-nums text-light-on-surface dark:text-dark-on-surface">
            {isHydrating ? (
              <span className="inline-block w-7 h-4 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse align-middle" />
            ) : hydrationError ? (
              '—'
            ) : (
              metrics.lostCount
            )}
          </span>
        </div>
      </section>

      {/* Middle Row: Monthly Closed Revenue Bar Chart (7 cols) + Priority Follow-Up Tasks (5 cols) */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
        {/* Left: Monthly Closed Revenue Bar Chart (7 cols) */}
        <article className={`lg:col-span-7 ${CARD_SURFACE_CLASS} p-4 sm:p-5 flex flex-col justify-between gap-4`}>
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-light-outline-variant dark:border-dark-outline-variant pb-3">
            <div>
              <h2 className="text-sm sm:text-base font-semibold text-light-on-surface dark:text-dark-on-surface font-headline">
                Monthly Closed Revenue
              </h2>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant font-body mt-0.5">
                Last 6 UTC months from won deals
              </p>
            </div>
            {canViewCompanyRevenue && activeMonth && (
              <span className="font-mono text-xs sm:text-sm font-semibold text-light-primary dark:text-dark-primary tabular-nums">
                {activeMonth.month} · {formatCurrency(activeMonth.raw, currency)} ({activeMonth.dealsCount}{' '}
                {activeMonth.dealsCount === 1 ? 'deal' : 'deals'})
              </span>
            )}
          </header>

          {isHydrating ? (
            <div className="h-48 sm:h-56 grid grid-cols-6 gap-2 sm:gap-3 items-end pt-4 border-b border-light-outline-variant dark:border-dark-outline-variant pb-2">
              {[35, 55, 42, 70, 48, 62].map((pct, idx) => (
                <div
                  key={idx}
                  style={{ height: `${pct}%` }}
                  className="w-full max-w-[42px] mx-auto rounded-t-sm bg-light-surface-container dark:bg-dark-surface-container animate-pulse"
                />
              ))}
            </div>
          ) : !canViewCompanyRevenue ? (
            <div
              data-testid="dashboard-monthly-revenue-restricted"
              className="h-48 sm:h-56 flex flex-col items-center justify-center text-center px-4 border-b border-light-outline-variant dark:border-dark-outline-variant"
            >
              <p className="text-xs font-medium text-light-on-surface dark:text-dark-on-surface">
                Company revenue metrics restricted
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                Ask your Company Admin for the View Company Revenue permission to view closed revenue totals.
              </p>
            </div>
          ) : !metrics.hasAny6MonthWonRevenue ? (
            <div
              data-testid="dashboard-monthly-revenue-empty"
              className="h-48 sm:h-56 flex flex-col items-center justify-center text-center px-4 border-b border-light-outline-variant dark:border-dark-outline-variant"
            >
              <p className="text-xs font-medium text-light-on-surface dark:text-dark-on-surface">
                No closed-won revenue recorded in the last 6 months
              </p>
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1">
                Won deals appear in their UTC close month once marked Closed Won.
              </p>
            </div>
          ) : (
            <div
              className="h-48 sm:h-56 grid grid-cols-6 gap-2 sm:gap-3 items-end pt-4 border-b border-light-outline-variant dark:border-dark-outline-variant pb-2"
              role="group"
              aria-label="Monthly Revenue Bars"
            >
              {metrics.monthlyRevenueSeries.map((item, idx) => {
                const isSelected = selectedMonthIndex === idx;
                return (
                  <button
                    key={item.monthKey}
                    type="button"
                    onClick={() => setSelectedMonthIndex(idx)}
                    aria-label={`${item.month}: ${formatCurrency(item.raw, currency)} (${item.dealsCount} won deals)`}
                    className="group flex flex-col items-center gap-2 h-full justify-end cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded"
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
                          item.heightPct === 0
                            ? 'bg-transparent'
                            : isSelected
                              ? 'bg-light-primary dark:bg-dark-primary ring-2 ring-light-primary/30 dark:ring-dark-primary/30'
                              : 'bg-light-surface-container dark:bg-dark-surface-container group-hover:bg-light-primary/70 dark:group-hover:bg-dark-primary/70'
                        }`}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          )}

          <div className="grid grid-cols-6 gap-2 sm:gap-3 text-center pt-1">
            {metrics.monthlyRevenueSeries.map((item, idx) => {
              const isSelected = selectedMonthIndex === idx;
              return (
                <span
                  key={item.monthKey}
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
              {isHydrating ? (
                <span className="inline-block w-14 h-3.5 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse align-middle" />
              ) : hydrationError ? (
                '—'
              ) : (
                `${metrics.openTasksCount} open${metrics.overdueCount > 0 ? ` · ${metrics.overdueCount} overdue` : ''}`
              )}
            </span>
          </header>

          <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant flex-1 overflow-visible">
            {isHydrating ? (
              <div className="space-y-3 py-2">
                {[1, 2, 3].map((i) => (
                  <div key={i} className="space-y-1.5">
                    <div className="h-3.5 w-3/4 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                    <div className="h-3 w-1/2 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                  </div>
                ))}
              </div>
            ) : metrics.actionQueue.length === 0 ? (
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
              metrics.actionQueue.map((act) => {
                const overdue = isOverdue(act.dueDate);
                const today = isDueToday(act.dueDate);
                const menuKey = `queue:${act.id}`;
                return (
                  <div key={act.id} className="py-0.5">
                    <ActivityActionPopover
                      activity={act}
                      isOpen={openActivityMenuId === menuKey}
                      onToggle={() =>
                        setOpenActivityMenuId((prev) => (prev === menuKey ? null : menuKey))
                      }
                      onClose={() => setOpenActivityMenuId(null)}
                      onComplete={handleCompleteActivity}
                      onReschedule={handleRescheduleActivity}
                      onViewDetails={handleOpenActivityDetails}
                      onEdit={() => onNavigate('activities')}
                      canEdit={true}
                    >
                      <div className="flex items-start justify-between gap-2.5 min-w-0">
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
                    </ActivityActionPopover>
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

          {isHydrating ? (
            <div className="p-4 space-y-2.5">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-8 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
              ))}
            </div>
          ) : metrics.recentDeals.length === 0 ? (
            <div className="p-8 text-center text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
              {hydrationError ? 'Deal data is temporarily unavailable.' : 'No active deals yet. Create your first deal to begin forecasting.'}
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
                  {metrics.recentDeals.map((d) => {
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
              disabled={!canManageDeals}
              onClick={() => canManageDeals && onQuickCreate('deal')}
              className="p-1 rounded text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              title={!canManageDeals ? 'Permission required: Manage Deals' : 'Add Deal'}
              aria-label="Add Deal"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </header>

          {isHydrating ? (
            <div className="space-y-3 py-2">
              {[1, 2, 3].map((i) => (
                <div key={i} className="space-y-1">
                  <div className="h-3 w-2/3 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                  <div className="h-2 w-full rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                </div>
              ))}
            </div>
          ) : metrics.openCount === 0 && metrics.wonCount === 0 ? (
            <div className="py-6 text-center text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
              {hydrationError ? 'Stage data unavailable.' : 'No deal stage data available yet.'}
            </div>
          ) : (
            <div className="space-y-2.5 flex-1">
              {metrics.stageBreakdown.map((row) => (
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
          )}

          <div
            data-testid="dashboard-widget-recent-activity"
            className="pt-3 border-t border-light-outline-variant dark:border-dark-outline-variant space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface">
                Recent Activities
              </h3>
              <button
                type="button"
                onClick={() => onNavigate('activities')}
                className="text-[11px] text-light-primary dark:text-dark-primary hover:underline cursor-pointer"
              >
                {isHydrating
                  ? 'All (...)'
                  : hydrationError
                    ? 'All (—)'
                    : `All (${activities.filter((a) => !a.deletedAt).length})`}
              </button>
            </div>
            {isHydrating ? (
              <div className="space-y-1.5">
                {[1, 2].map((i) => (
                  <div key={i} className="h-4 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                ))}
              </div>
            ) : metrics.recentActivities.length === 0 ? (
              <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                {hydrationError ? 'Activity data unavailable.' : 'No recent activities logged yet.'}
              </p>
            ) : (
              <ul className="space-y-0.5">
                {metrics.recentActivities.slice(0, 3).map((act) => {
                  const menuKey = `recent:${act.id}`;
                  return (
                    <li key={act.id}>
                      <ActivityActionPopover
                        activity={act}
                        isOpen={openActivityMenuId === menuKey}
                        onToggle={() =>
                          setOpenActivityMenuId((prev) => (prev === menuKey ? null : menuKey))
                        }
                        onClose={() => setOpenActivityMenuId(null)}
                        onComplete={handleCompleteActivity}
                        onReschedule={handleRescheduleActivity}
                        onViewDetails={handleOpenActivityDetails}
                        onEdit={() => onNavigate('activities')}
                        canEdit={true}
                        compact
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant min-w-0">
                          <span className="truncate text-light-on-surface dark:text-dark-on-surface">
                            {act.type} · {act.subject}
                          </span>
                          <span className="font-mono shrink-0 tabular-nums">
                            {formatShortDate(act.dueDate)}
                          </span>
                        </div>
                      </ActivityActionPopover>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </article>
      </section>
    </div>
  );
};
