import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  Check,
  CheckCircle2,
  Lock,
  Mail,
  Phone,
  Plus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { getActiveAiSelection } from '../lib/aiModels';
import { getAiAuthRequestHeaders } from '../lib/authHeaders';
import { useByokApiKey } from '../lib/byokKeyMemory';
import { WorkspaceBillingSummary } from '../lib/billingPlans';
import { ByokSessionKeyPanel } from './ByokSessionKeyPanel';
import {
  Activity,
  Contact,
  DEFAULT_PIPELINES,
  Deal,
  NavSection,
  Quote,
  Workspace,
} from '../types/crm';
import { convertToBaseCurrency } from '../utils/currency';
import {
  formatCurrency,
  formatShortDate,
  getInitials,
  isDueToday,
  isOverdue,
  offsetDaysISO,
  todayISO,
} from '../utils/formatters';
import { SelectedRecord } from './RecordDetailDrawer';
import { ExpiryWarningBanner } from './ExpiryWarningBanner';

interface SimpleWorkspaceViewProps {
  workspace: Workspace | null;
  contacts: Contact[];
  deals: Deal[];
  activities: Activity[];
  quotes: Quote[];
  actions: CrmActions;
  onNavigate: (section: NavSection) => void;
  onSelectRecord: (record: SelectedRecord) => void;
  onQuickCreate: (type: 'deal' | 'contact' | 'activity') => void;
  onOpenAiCopilot: () => void;
  aiLocked?: boolean;
  aiEnabled?: boolean;
  onOpenAiSettings?: () => void;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
  billingSummary?: WorkspaceBillingSummary;
  isCompanyAdmin?: boolean;
  isAuthenticated?: boolean;
  onOpenUpgradeModal?: () => void;
}

interface RadarAlert {
  id: string;
  kind: 'stale_deal' | 'closing_no_task' | 'overdue_invoice' | 'hot_lead' | 'won_onboarding';
  title: string;
  detail: string;
  actionLabel: string;
  onAction: () => void;
  onInspect?: () => void;
}

interface WrapupAiPlan {
  summary: string;
  tasksToComplete: Array<{ taskId: string; outcome: string }>;
  tasksToReschedule: Array<{ taskId: string; daysFromToday: number; reason: string }>;
  dealsToUpdate: Array<{ dealId: string; newStage: string; newValue: number; note: string }>;
  newTasks: Array<{ subject: string; daysFromToday: number; dealId: string }>;
}

export const SimpleWorkspaceView: React.FC<SimpleWorkspaceViewProps> = ({
  workspace,
  contacts,
  deals,
  activities,
  quotes,
  actions,
  onNavigate,
  onSelectRecord,
  onQuickCreate,
  onOpenAiCopilot,
  aiLocked = false,
  aiEnabled = true,
  onOpenAiSettings,
  isDemoMode = false,
  onRequireAuth,
  billingSummary,
  isCompanyAdmin = false,
  isAuthenticated = false,
  onOpenUpgradeModal,
}) => {
  const currency = workspace?.baseCurrency || workspace?.currency || 'USD';
  const pipelines = workspace?.pipelines || DEFAULT_PIPELINES;
  const { hasKey: hasByokKey } = useByokApiKey();
  const aiDisabledByOptIn = !isDemoMode && !aiEnabled;
  const effectiveSimpleAiLocked = isDemoMode ? false : aiDisabledByOptIn || (!hasByokKey && aiLocked);

  const [quickTaskTitle, setQuickTaskTitle] = useState('');
  const [addingTask, setAddingTask] = useState(false);
  const [contactSearch, setContactSearch] = useState('');
  const [radarDoneIds, setRadarDoneIds] = useState<string[]>([]);

  // 60-Second Wrap-Up Modal state
  const [wrapupOpen, setWrapupOpen] = useState(false);
  const [wrapupTab, setWrapupTab] = useState<'triage' | 'brain_dump'>('triage');
  const [triageSkippedIds, setTriageSkippedIds] = useState<string[]>([]);
  const [triageCompletedCount, setTriageCompletedCount] = useState(0);
  const [triagePushedCount, setTriagePushedCount] = useState(0);

  // AI Brain Dump state
  const [dumpText, setDumpText] = useState('');
  const [dumpLoading, setDumpLoading] = useState(false);
  const [dumpApplying, setDumpApplying] = useState(false);
  const [dumpError, setDumpError] = useState<string | null>(null);
  const [dumpPlan, setDumpPlan] = useState<WrapupAiPlan | null>(null);
  const [selectedCompleteIds, setSelectedCompleteIds] = useState<string[]>([]);
  const [selectedRescheduleIds, setSelectedRescheduleIds] = useState<string[]>([]);
  const [selectedDealIds, setSelectedDealIds] = useState<string[]>([]);
  const [selectedNewTaskIdx, setSelectedNewTaskIdx] = useState<number[]>([]);
  const [dumpAppliedNotice, setDumpAppliedNotice] = useState<string | null>(null);

  const openTasks = useMemo(
    () =>
      activities
        .filter((a) => a.status === 'Open')
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
    [activities]
  );

  const openDeals = useMemo(
    () =>
      deals
        .filter((d) => d.status === 'Open')
        .sort((a, b) => a.expectedCloseDate.localeCompare(b.expectedCloseDate)),
    [deals]
  );

  const triageQueue = useMemo(
    () => openTasks.filter((t) => !triageSkippedIds.includes(t.id)),
    [openTasks, triageSkippedIds]
  );
  const currentTriageTask = triageQueue[0] || null;

  const filteredContacts = useMemo(() => {
    const q = contactSearch.trim().toLowerCase();
    return contacts
      .filter((c) => {
        if (!q) return true;
        return `${c.firstName} ${c.lastName} ${c.email} ${c.phone} ${c.companyName}`
          .toLowerCase()
          .includes(q);
      })
      .slice(0, 7);
  }, [contacts, contactSearch]);

  const stats = useMemo(() => {
    const openVal = openDeals.reduce(
      (s, d) => s + convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount,
      0
    );
    const wonVal = deals
      .filter((d) => d.status === 'Won')
      .reduce(
        (s, d) =>
          s + convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency).baseAmount,
        0
      );
    const overdueCount = openTasks.filter((t) => isOverdue(t.dueDate)).length;
    return {
      openCount: openDeals.length,
      openVal,
      wonVal,
      tasksCount: openTasks.length,
      overdueCount,
    };
  }, [openDeals, deals, openTasks, currency]);

  const radarAlerts = useMemo<RadarAlert[]>(() => {
    const alerts: RadarAlert[] = [];
    const sevenDaysAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const sevenDaysAgoIso = offsetDaysISO(-7);
    const sevenDaysAheadIso = offsetDaysISO(7);

    // 1. Overdue Invoices / Quotes
    for (const q of quotes) {
      if (q.status === 'Overdue') {
        alerts.push({
          id: `inv_${q.id}`,
          kind: 'overdue_invoice',
          title: `Overdue ${q.kind}: ${q.number} (${formatCurrency(q.total, q.currencyCode || currency)})`,
          detail: `${q.companyName || q.contactName || q.title} · Due ${formatShortDate(q.dueDate)}`,
          actionLabel: 'Collect / View',
          onAction: () => onNavigate('quotes'),
          onInspect: q.dealId ? () => onSelectRecord({ kind: 'deal', id: q.dealId }) : undefined,
        });
      }
    }

    // 2. Closed-Won deals ready for Onboarding Handoff
    const onboardingPipeline =
      pipelines.find((p) => p.id === 'pipe_onboarding') || pipelines[1];
    if (onboardingPipeline) {
      const onboardingDeals = deals.filter((d) => d.pipelineId === onboardingPipeline.id);
      const wonSalesDeals = deals.filter(
        (d) => d.status === 'Won' && d.pipelineId !== onboardingPipeline.id
      );
      let handoffCount = 0;
      for (const wd of wonSalesDeals) {
        if (handoffCount >= 2) break;
        const alreadyHandedOff = onboardingDeals.some(
          (od) =>
            (wd.companyId && od.companyId === wd.companyId) ||
            od.title.toLowerCase().includes((wd.companyName || wd.title).toLowerCase())
        );
        if (!alreadyHandedOff) {
          handoffCount++;
          alerts.push({
            id: `onb_${wd.id}`,
            kind: 'won_onboarding',
            title: `Won deal ready for onboarding: ${wd.title}`,
            detail: `${wd.companyName || wd.contactName || 'Client'} · ${formatCurrency(wd.value, wd.currencyCode || currency)} → ${onboardingPipeline.name}`,
            actionLabel: 'Start Onboarding',
            onAction: async () => {
              await actions.sendDealToOnboarding(wd);
              setRadarDoneIds((prev) => [...prev, `onb_${wd.id}`]);
            },
            onInspect: () => onSelectRecord({ kind: 'deal', id: wd.id }),
          });
        }
      }
    }

    // 3. Open Deals closing within 7 days with no open task
    for (const d of openDeals) {
      const hasOpenTask = openTasks.some((t) => t.dealId === d.id);
      if (!hasOpenTask && d.expectedCloseDate && d.expectedCloseDate <= sevenDaysAheadIso) {
        alerts.push({
          id: `close_${d.id}`,
          kind: 'closing_no_task',
          title: `Closing soon with no next task: ${d.title}`,
          detail: `${formatCurrency(d.value, d.currencyCode || currency)} · Expected close ${formatShortDate(d.expectedCloseDate)}`,
          actionLabel: 'Add Follow-up',
          onAction: async () => {
            await actions.createActivity({
              type: 'Task',
              subject: `Follow up to close "${d.title}"`,
              body: 'Scheduled from Deal Health Radar.',
              status: 'Open',
              priority: 'High',
              dueDate: todayISO(),
              outcome: '',
              contactId: d.contactId,
              contactName: d.contactName,
              companyId: d.companyId,
              companyName: d.companyName,
              dealId: d.id,
              dealTitle: d.title,
            });
            setRadarDoneIds((prev) => [...prev, `close_${d.id}`]);
          },
          onInspect: () => onSelectRecord({ kind: 'deal', id: d.id }),
        });
      } else if (d.updatedAt.getTime() < sevenDaysAgoMs) {
        alerts.push({
          id: `stale_${d.id}`,
          kind: 'stale_deal',
          title: `Stale deal (7+ days untouched): ${d.title}`,
          detail: `${d.stage} · ${formatCurrency(d.value, d.currencyCode || currency)}`,
          actionLabel: 'Add Check-in',
          onAction: async () => {
            await actions.createActivity({
              type: 'Task',
              subject: `Re-engage ${d.contactName || d.companyName || d.title}`,
              body: 'Flagged as stale by Deal Health Radar.',
              status: 'Open',
              priority: 'Medium',
              dueDate: todayISO(),
              outcome: '',
              contactId: d.contactId,
              contactName: d.contactName,
              companyId: d.companyId,
              companyName: d.companyName,
              dealId: d.id,
              dealTitle: d.title,
            });
            setRadarDoneIds((prev) => [...prev, `stale_${d.id}`]);
          },
          onInspect: () => onSelectRecord({ kind: 'deal', id: d.id }),
        });
      }
    }

    // 4. Hot leads untouched > 7 days
    for (const c of contacts) {
      if (
        c.leadScore >= 65 &&
        c.lastContactedAt &&
        c.lastContactedAt < sevenDaysAgoIso &&
        c.lifecycleStage !== 'Customer'
      ) {
        alerts.push({
          id: `lead_${c.id}`,
          kind: 'hot_lead',
          title: `High-score lead needs outreach: ${c.firstName} ${c.lastName}`,
          detail: `Score ${c.leadScore}/100 · Last contacted ${formatShortDate(c.lastContactedAt)}`,
          actionLabel: 'Schedule Call',
          onAction: async () => {
            await actions.createActivity({
              type: 'Call',
              subject: `Follow-up call with ${c.firstName} ${c.lastName}`,
              body: `High-score lead (${c.leadScore}/100) untouched for 7+ days.`,
              status: 'Open',
              priority: 'High',
              dueDate: todayISO(),
              outcome: '',
              contactId: c.id,
              contactName: `${c.firstName} ${c.lastName}`,
              companyId: c.companyId,
              companyName: c.companyName,
              dealId: '',
              dealTitle: '',
            });
            setRadarDoneIds((prev) => [...prev, `lead_${c.id}`]);
          },
          onInspect: () => onSelectRecord({ kind: 'contact', id: c.id }),
        });
      }
    }

    return alerts.filter((a) => !radarDoneIds.includes(a.id)).slice(0, 6);
  }, [quotes, deals, pipelines, openDeals, openTasks, contacts, currency, actions, onNavigate, onSelectRecord, radarDoneIds]);

  const handleQuickAddTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickTaskTitle.trim()) return;
    setAddingTask(true);
    try {
      await actions.createActivity({
        type: 'Task',
        subject: quickTaskTitle.trim(),
        body: '',
        status: 'Open',
        priority: 'Medium',
        dueDate: todayISO(),
        outcome: '',
        contactId: '',
        contactName: '',
        companyId: '',
        companyName: '',
        dealId: '',
        dealTitle: '',
      });
      setQuickTaskTitle('');
    } finally {
      setAddingTask(false);
    }
  };

  const getNextStage = (deal: Deal): string | null => {
    const pipeline = pipelines.find((p) => p.id === deal.pipelineId) || pipelines[0];
    const stages = pipeline?.stages || [];
    const openStages = stages.filter((s) => s.kind === 'open');
    const wonStage = stages.find((s) => s.kind === 'won');
    const openIdx = openStages.findIndex((s) => s.stage === deal.stage);
    if (openIdx >= 0 && openIdx < openStages.length - 1) {
      return openStages[openIdx + 1].stage;
    }
    if (openIdx === openStages.length - 1 && wonStage) {
      return wonStage.stage;
    }
    return null;
  };

  const openWrapupModal = () => {
    setWrapupTab('triage');
    setTriageSkippedIds([]);
    setTriageCompletedCount(0);
    setTriagePushedCount(0);
    setDumpPlan(null);
    setDumpError(null);
    setDumpAppliedNotice(null);
    setWrapupOpen(true);
  };

  const loadSampleBrainDump = () => {
    const firstTask = openTasks[0];
    const secondTask = openTasks[1];
    const firstDeal = openDeals[0];
    const parts: string[] = [];
    if (firstTask) parts.push(`Finished "${firstTask.subject}" today.`);
    if (secondTask) parts.push(`Push "${secondTask.subject}" out 2 days.`);
    if (firstDeal) {
      const next = getNextStage(firstDeal);
      if (next) parts.push(`Move ${firstDeal.title} to ${next} after our call.`);
    }
    parts.push('Remind me tomorrow to send the final pricing PDF.');
    setDumpText(parts.join(' '));
  };

  const handleAnalyzeBrainDump = async () => {
    if (!dumpText.trim()) return;
    if (isDemoMode) {
      const sampleTaskDone = openTasks[0];
      const sampleTaskPush = openTasks[1];
      const sampleDeal = openDeals[0];
      const sampleNextStage = sampleDeal ? getNextStage(sampleDeal) : null;
      const samplePlan: WrapupAiPlan = {
        summary: 'Sample AI Demo Output — Previewed in memory without a live API key.',
        tasksToComplete: sampleTaskDone
          ? [{ taskId: sampleTaskDone.id, outcome: 'Completed during call recap (Sample Demo)' }]
          : [],
        tasksToReschedule: sampleTaskPush
          ? [{ taskId: sampleTaskPush.id, daysFromToday: 2, reason: 'Shifted +2d in Sample Demo' }]
          : [],
        dealsToUpdate:
          sampleDeal && sampleNextStage
            ? [
                {
                  dealId: sampleDeal.id,
                  newStage: sampleNextStage,
                  newValue: sampleDeal.value,
                  note: 'Sample AI stage suggestion',
                },
              ]
            : [],
        newTasks: [
          {
            subject: 'Send revised pricing PDF (Sample AI Task)',
            daysFromToday: 1,
            dealId: sampleDeal?.id || '',
          },
        ],
      };
      setDumpError(null);
      setDumpPlan(samplePlan);
      setSelectedCompleteIds(samplePlan.tasksToComplete.map((t) => t.taskId));
      setSelectedRescheduleIds(samplePlan.tasksToReschedule.map((t) => t.taskId));
      setSelectedDealIds(samplePlan.dealsToUpdate.map((d) => d.dealId));
      setSelectedNewTaskIdx(samplePlan.newTasks.map((_, i) => i));
      return;
    }
    if (effectiveSimpleAiLocked) return;
    setDumpLoading(true);
    setDumpError(null);
    setDumpAppliedNotice(null);
    try {
      const availableStages = Array.from(
        new Set(pipelines.flatMap((p) => p.stages.map((s) => s.stage)))
      );
      const headers = await getAiAuthRequestHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/ai/batch-wrapup', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          note: dumpText.trim(),
          openTasks: openTasks.slice(0, 25).map((t) => ({
            id: t.id,
            subject: t.subject,
            dueDate: t.dueDate,
            contactName: t.contactName,
            dealTitle: t.dealTitle,
          })),
          openDeals: openDeals.slice(0, 25).map((d) => ({
            id: d.id,
            title: d.title,
            stage: d.stage,
            value: d.value,
            companyName: d.companyName,
          })),
          availableStages,
          aiModel: getActiveAiSelection({ isDemoMode }),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setDumpError(data?.error || 'Unable to parse your daily wrap-up.');
        return;
      }

      const validTaskIds = new Set(openTasks.map((t) => t.id));
      const validDealIds = new Set(openDeals.map((d) => d.id));

      const plan: WrapupAiPlan = {
        summary: String(data.summary || 'Daily wrap-up parsed.'),
        tasksToComplete: Array.isArray(data.tasksToComplete)
          ? data.tasksToComplete.filter((x: { taskId: string }) => validTaskIds.has(x.taskId))
          : [],
        tasksToReschedule: Array.isArray(data.tasksToReschedule)
          ? data.tasksToReschedule.filter((x: { taskId: string }) => validTaskIds.has(x.taskId))
          : [],
        dealsToUpdate: Array.isArray(data.dealsToUpdate)
          ? data.dealsToUpdate.filter((x: { dealId: string }) => validDealIds.has(x.dealId))
          : [],
        newTasks: Array.isArray(data.newTasks) ? data.newTasks : [],
      };

      setDumpPlan(plan);
      setSelectedCompleteIds(plan.tasksToComplete.map((t) => t.taskId));
      setSelectedRescheduleIds(plan.tasksToReschedule.map((t) => t.taskId));
      setSelectedDealIds(plan.dealsToUpdate.map((d) => d.dealId));
      setSelectedNewTaskIdx(plan.newTasks.map((_, i) => i));
    } catch {
      setDumpError('Network error reaching AI wrap-up parser.');
    } finally {
      setDumpLoading(false);
    }
  };

  const handleApplyBrainDumpPlan = async () => {
    if (!dumpPlan) return;
    setDumpApplying(true);
    let appliedCount = 0;
    try {
      for (const item of dumpPlan.tasksToComplete) {
        if (selectedCompleteIds.includes(item.taskId)) {
          await actions.completeActivity(item.taskId, item.outcome || 'Completed in wrap-up');
          appliedCount++;
        }
      }
      for (const item of dumpPlan.tasksToReschedule) {
        if (selectedRescheduleIds.includes(item.taskId)) {
          const days = Math.max(1, Math.min(30, Math.round(Number(item.daysFromToday) || 2)));
          await actions.updateActivity(item.taskId, { dueDate: offsetDaysISO(days) });
          appliedCount++;
        }
      }
      for (const item of dumpPlan.dealsToUpdate) {
        if (selectedDealIds.includes(item.dealId)) {
          const existing = openDeals.find((d) => d.id === item.dealId);
          if (existing) {
            if (item.newStage && item.newStage !== existing.stage) {
              await actions.moveDealStage(existing.id, item.newStage);
            }
            if (item.newValue > 0 && item.newValue !== existing.value) {
              await actions.updateDeal(existing.id, { value: item.newValue });
            }
            appliedCount++;
          }
        }
      }
      for (let i = 0; i < dumpPlan.newTasks.length; i++) {
        if (selectedNewTaskIdx.includes(i)) {
          const nt = dumpPlan.newTasks[i];
          const linkedDeal = openDeals.find((d) => d.id === nt.dealId);
          if (nt.subject.trim()) {
            await actions.createActivity({
              type: 'Task',
              subject: nt.subject.trim(),
              body: 'Created from 60-Second Wrap-Up.',
              status: 'Open',
              priority: 'Medium',
              dueDate: offsetDaysISO(Math.max(0, Math.min(30, Number(nt.daysFromToday) || 1))),
              outcome: '',
              contactId: linkedDeal?.contactId || '',
              contactName: linkedDeal?.contactName || '',
              companyId: linkedDeal?.companyId || '',
              companyName: linkedDeal?.companyName || '',
              dealId: linkedDeal?.id || '',
              dealTitle: linkedDeal?.title || '',
            });
            appliedCount++;
          }
        }
      }
      setDumpAppliedNotice(`Applied ${appliedCount} CRM updates in 1 click.`);
      setDumpPlan(null);
      setDumpText('');
    } finally {
      setDumpApplying(false);
    }
  };

  return (
    <div className="space-y-6">
      <ExpiryWarningBanner
        workspaceId={workspace?.id}
        billingSummary={billingSummary}
        isCompanyAdmin={isCompanyAdmin}
        isDemoMode={isDemoMode}
        isAuthenticated={isAuthenticated}
        onOpenUpgradeModal={onOpenUpgradeModal}
      />
      {/* Simple Top Bar: 3 essential numbers + 1-click quick actions */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <div className="studio-card hover:border-[rgba(15,23,42,0.16)] dark:hover:border-slate-700 transition-colors p-5 flex items-center justify-between gap-4 min-w-0">
          <div className="min-w-0">
            <span className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">Tasks To Do</span>
            <p className="mt-1 text-[26px] leading-tight tracking-tight font-semibold text-[#0F172A] dark:text-slate-100 font-mono tabular-nums">
              {stats.tasksCount}
            </p>
            <p className="mt-0.5 text-xs text-[#64748B] dark:text-slate-400 tabular-nums">
              {stats.overdueCount > 0 ? (
                <span className="text-[#DC2626] dark:text-rose-400 font-medium">{stats.overdueCount} overdue</span>
              ) : (
                'All on schedule'
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onQuickCreate('activity')}
            className="h-9 px-3 text-xs font-medium text-[#334155] dark:text-slate-200 dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer studio-press focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Task</span>
          </button>
        </div>

        <div className="studio-card hover:border-[rgba(15,23,42,0.16)] dark:hover:border-slate-700 transition-colors p-5 flex items-center justify-between gap-4 min-w-0">
          <div className="min-w-0">
            <span className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">Active Deals</span>
            <p className="mt-1 text-[26px] leading-tight tracking-tight font-semibold text-[#0F172A] dark:text-slate-100 font-mono tabular-nums truncate">
              {formatCurrency(stats.openVal, currency)}
            </p>
            <p className="mt-0.5 text-xs text-[#64748B] dark:text-slate-400 tabular-nums truncate">
              {stats.openCount} open <span aria-hidden="true" className="text-[#94A3B8] dark:text-slate-500">·</span> {formatCurrency(stats.wonVal, currency)} won
            </p>
          </div>
          <button
            type="button"
            onClick={() => onQuickCreate('deal')}
            className="h-9 px-3 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer studio-press focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Deal</span>
          </button>
        </div>

        <div className="studio-card hover:border-[rgba(15,23,42,0.16)] dark:hover:border-slate-700 transition-colors p-5 flex items-center justify-between gap-4 min-w-0">
          <div className="min-w-0">
            <span className="text-[11px] font-medium text-[#64748B] dark:text-slate-400">People Directory</span>
            <p className="mt-1 text-[26px] leading-tight tracking-tight font-semibold text-[#0F172A] dark:text-slate-100 font-mono tabular-nums">
              {contacts.length}
            </p>
            <p className="mt-0.5 text-xs text-[#64748B] dark:text-slate-400">Saved contacts &amp; leads</p>
          </div>
          <button
            type="button"
            onClick={() => onQuickCreate('contact')}
            className="h-9 px-3 text-xs font-medium text-[#334155] dark:text-slate-200 dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer studio-press focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Contact</span>
          </button>
        </div>
      </section>

      {/* Deal Health Radar · Proactive Daily Focus */}
      <section className="studio-card p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-[#D97706] dark:text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                Deal Health Radar · Needs Attention Today
              </h2>
              <p className="text-xs text-[#64748B] dark:text-slate-400">
                Overdue invoices, won deals ready for onboarding, closing deals without next steps, and hot leads
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={openWrapupModal}
              className="h-8 px-3 text-xs font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer studio-press"
            >
              <CalendarClock className="w-3.5 h-3.5 text-[#059669] dark:text-emerald-400" />
              <span>60-Sec Wrap-Up</span>
            </button>

            <button
              type="button"
              onClick={onOpenAiCopilot}
              className="h-8 px-3 text-xs font-medium text-[#1D4ED8] dark:text-blue-300 bg-blue-50/70 dark:bg-slate-800 border border-blue-200/80 dark:border-blue-700/70 hover:bg-blue-50 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer studio-press"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>AI Paste Call Note</span>
            </button>
          </div>
        </div>

        {radarAlerts.length === 0 ? (
          <div className="p-3.5 bg-[#F4F7FA] dark:bg-slate-800/70 rounded-lg text-xs text-[#334155] dark:text-slate-300">
            All deals, invoices, onboarding handoffs, and high-score leads have active follow-ups scheduled.
          </div>
        ) : (
          <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-slate-800 border-t border-[rgba(15,23,42,0.08)] dark:border-slate-800">
            {radarAlerts.map((alert) => (
              <div
                key={alert.id}
                className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <button
                    type="button"
                    onClick={() => alert.onInspect?.()}
                    className={`text-sm font-medium text-left truncate block ${
                      alert.kind === 'overdue_invoice'
                        ? 'text-[#DC2626] dark:text-rose-400'
                        : alert.kind === 'won_onboarding'
                          ? 'text-[#059669] dark:text-emerald-400 hover:text-emerald-900 dark:hover:text-emerald-300'
                          : 'text-[#0F172A] dark:text-slate-100 hover:text-[#2563EB] dark:hover:text-blue-400'
                    } ${alert.onInspect ? 'cursor-pointer' : ''}`}
                  >
                    {alert.title}
                  </button>
                  <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5 truncate">{alert.detail}</p>
                </div>
                <button
                  type="button"
                  onClick={alert.onAction}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 self-start sm:self-auto cursor-pointer studio-press ${
                    alert.kind === 'won_onboarding'
                      ? 'text-white bg-[#059669] hover:bg-emerald-700'
                      : 'text-[#334155] dark:text-slate-200 dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 hover:bg-blue-50/70 dark:hover:bg-slate-700 hover:text-[#1D4ED8] dark:hover:text-blue-300 hover:border-blue-200 dark:hover:border-blue-600'
                  }`}
                >
                  {alert.actionLabel}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Main 2-column Simple Workspace */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: Today's Tasks with inline quick add */}
        <div className="lg:col-span-6 studio-card p-5 space-y-4 min-w-0">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                Today&apos;s Follow-Ups
              </h2>
              <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                Check off calls and reminders as you go
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('activities')}
              className="text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              All tasks
            </button>
          </div>

          <form onSubmit={handleQuickAddTask} className="flex gap-2">
            <input
              type="text"
              value={quickTaskTitle}
              onChange={(e) => setQuickTaskTitle(e.target.value)}
              placeholder="Add a quick follow-up for today..."
              className="studio-input flex-1 min-w-0 h-9 px-3 text-sm"
            />
            <button
              type="submit"
              disabled={addingTask || !quickTaskTitle.trim()}
              className="h-9 px-3.5 bg-[#0B1120] dark:bg-blue-600 hover:bg-[#111827] dark:hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-medium rounded-lg whitespace-nowrap shrink-0 cursor-pointer studio-press"
            >
              Add
            </button>
          </form>

          {openTasks.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-sm font-medium text-slate-900 dark:text-slate-100">Nothing pending right now</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Add a task above to keep your day organized.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {openTasks.slice(0, 8).map((task) => {
                const overdue = isOverdue(task.dueDate);
                const today = isDueToday(task.dueDate);
                return (
                  <div
                    key={task.id}
                    className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{task.subject}</p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
                        <span
                          className={`font-mono tabular-nums ${
                            overdue
                              ? 'text-red-700 dark:text-rose-400 font-medium'
                              : today
                                ? 'text-amber-700 dark:text-amber-400 font-medium'
                                : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {overdue ? 'Overdue · ' : today ? 'Today · ' : ''}
                          {formatShortDate(task.dueDate)}
                        </span>
                        {task.contactName && (
                          <>
                            <span aria-hidden="true">·</span>
                            <button
                              type="button"
                              onClick={() =>
                                onSelectRecord({ kind: 'contact', id: task.contactId })
                              }
                              className="text-blue-600 dark:text-blue-400 hover:underline truncate cursor-pointer"
                            >
                              {task.contactName}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => actions.completeActivity(task.id, 'Completed')}
                      className="px-2.5 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 dark:bg-slate-800 border border-slate-200 dark:border-emerald-700/70 hover:bg-emerald-50 dark:hover:bg-slate-700 hover:border-emerald-200 dark:hover:border-emerald-600 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 self-start sm:self-auto cursor-pointer"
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

        {/* Right: Active Deals with 1-click stage advance */}
        <div className="lg:col-span-6 studio-card p-5 space-y-4 min-w-0">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                Deals In Progress
              </h2>
              <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
                Click a deal for details or advance it to the next step
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('pipeline')}
              className="text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              Open board
            </button>
          </div>

          {openDeals.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-sm font-medium text-[#0F172A] dark:text-slate-100">No open deals</p>
              <button
                type="button"
                onClick={() => onQuickCreate('deal')}
                className="mt-3 px-4 py-2 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer studio-press"
              >
                Create Deal
              </button>
            </div>
          ) : (
            <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-slate-800">
              {openDeals.slice(0, 7).map((deal) => {
                const nextStage = getNextStage(deal);
                return (
                  <div
                    key={deal.id}
                    className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'deal', id: deal.id })}
                      className="min-w-0 text-left flex-1 cursor-pointer group"
                    >
                      <p className="text-sm font-medium text-[#0F172A] dark:text-slate-100 group-hover:text-[#1D4ED8] dark:group-hover:text-blue-400 truncate">
                        {deal.title}
                      </p>
                      <p className="mt-0.5 text-xs text-[#64748B] dark:text-slate-400 truncate">
                        {deal.companyName || deal.contactName || 'No contact'} · {deal.stage}
                      </p>
                    </button>

                    <div className="flex items-center gap-2.5 shrink-0 self-start sm:self-auto">
                      <span className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-mono tabular-nums">
                        {formatCurrency(deal.value, deal.currencyCode || currency)}
                      </span>
                      {nextStage && (
                        <button
                          type="button"
                          onClick={() => actions.moveDealStage(deal.id, nextStage)}
                          title={`Move to ${nextStage}`}
                          className="px-2.5 py-1.5 text-xs font-medium text-[#334155] dark:text-slate-200 dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 hover:bg-blue-50/70 dark:hover:bg-slate-700 hover:text-[#1D4ED8] dark:hover:text-blue-300 hover:border-blue-200 dark:hover:border-blue-600 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer studio-press"
                        >
                          <span className="max-w-[90px] truncate">{nextStage}</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Bottom: Quick Contacts Directory */}
      <section className="studio-card p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#0F172A] dark:text-slate-100 font-display">
              Quick Contacts
            </h2>
            <p className="text-xs text-[#64748B] dark:text-slate-400 mt-0.5">
              Reach out or click any person to log notes and see history
            </p>
          </div>
          <div className="flex items-center gap-3 w-full sm:w-auto">
            <div className="relative flex-1 sm:flex-initial min-w-0">
              <Search className="w-4 h-4 text-[#94A3B8] dark:text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={contactSearch}
                onChange={(e) => setContactSearch(e.target.value)}
                placeholder="Find person..."
                className="studio-input h-9 pl-8 pr-3 text-sm w-full sm:w-52"
              />
            </div>
            <button
              type="button"
              onClick={() => onNavigate('contacts')}
              className="text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              All contacts
            </button>
          </div>
        </div>

        {filteredContacts.length === 0 ? (
          <div className="py-8 text-center border border-dashed border-[rgba(15,23,42,0.12)] dark:border-slate-700 rounded-xl space-y-2.5">
            <p className="text-sm font-medium text-[#0F172A] dark:text-slate-100">
              {contacts.length === 0 ? 'No contacts saved yet' : 'No contacts match your search'}
            </p>
            <p className="text-xs text-[#64748B] dark:text-slate-400">
              {contacts.length === 0
                ? 'Add your first lead or client to start tracking outreach and calls.'
                : 'Clear or adjust your search term above.'}
            </p>
            {contacts.length === 0 && (
              <button
                type="button"
                onClick={() => onQuickCreate('contact')}
                className="h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 cursor-pointer studio-press"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add First Contact</span>
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
            {filteredContacts.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => onSelectRecord({ kind: 'contact', id: c.id })}
                className="p-3.5 text-left bg-[#F4F7FA] dark:bg-slate-800/70 border border-[rgba(15,23,42,0.06)] dark:border-slate-700 hover:border-blue-400 dark:hover:border-blue-500 hover:bg-white dark:hover:bg-slate-800 rounded-xl transition-colors flex items-start gap-3 cursor-pointer"
              >
                <div className="w-9 h-9 rounded-lg bg-white dark:bg-slate-900 border border-[rgba(15,23,42,0.08)] dark:border-slate-700 flex items-center justify-center text-xs font-semibold text-[#334155] dark:text-slate-200 shrink-0">
                  {getInitials(`${c.firstName} ${c.lastName}`)}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 truncate">
                    {c.firstName} {c.lastName}
                  </p>
                  <p className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                    {c.companyName || c.jobTitle || c.lifecycleStage}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-[#334155] dark:text-slate-300">
                    <span className="inline-flex items-center gap-1 truncate">
                      <Mail className="w-3 h-3 text-[#94A3B8] dark:text-slate-500 shrink-0" />
                      <span className="truncate">{c.email}</span>
                    </span>
                    {c.phone && (
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                        <Phone className="w-3 h-3 text-[#94A3B8] dark:text-slate-500 shrink-0" />
                        <span>{c.phone}</span>
                      </span>
                    )}
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* 60-Second Daily Wrap-Up Modal */}
      {wrapupOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={() => setWrapupOpen(false)}
            aria-hidden="true"
          />
          <div className="studio-modal relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-2xl bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh] studio-animate-in">
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-4">
              <div className="flex items-center gap-2 min-w-0">
                <CalendarClock className="w-4 h-4 text-[#059669] dark:text-emerald-400 shrink-0" />
                <h3 className="text-base font-semibold text-[#0F172A] dark:text-slate-100 font-display truncate">
                  60-Second Daily Wrap-Up
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setWrapupOpen(false)}
                aria-label="Close wrap-up modal"
                className="p-1.5 text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-white hover:bg-[#F1F5F9] dark:hover:bg-slate-800 rounded-lg shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5 bg-white dark:bg-slate-900">
              <div className="studio-segmented inline-flex items-center gap-1 w-fit">
                <button
                  type="button"
                  onClick={() => setWrapupTab('triage')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-[6px] cursor-pointer ${
                    wrapupTab === 'triage'
                      ? 'bg-white dark:bg-slate-800 text-[#0F172A] dark:text-slate-100 border border-[rgba(15,23,42,0.08)] dark:border-slate-700'
                      : 'text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
                  }`}
                >
                  Rapid-Fire Triage ({triageQueue.length})
                </button>
                <button
                  type="button"
                  onClick={() => setWrapupTab('brain_dump')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-[6px] inline-flex items-center gap-1.5 cursor-pointer ${
                    wrapupTab === 'brain_dump'
                      ? 'bg-white dark:bg-slate-800 text-[#0F172A] dark:text-slate-100 border border-[rgba(15,23,42,0.08)] dark:border-slate-700'
                      : 'text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 text-[#2563EB] dark:text-blue-400" />
                  <span>AI Evening Brain Dump</span>
                </button>
              </div>

              {wrapupTab === 'triage' ? (
                <div className="space-y-4">
                  <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                    <span>
                      Knock out open follow-ups one card at a time without clicking into records.
                    </span>
                    <span className="font-mono tabular-nums">
                      {triageCompletedCount} done · {triagePushedCount} pushed
                    </span>
                  </div>

                  {currentTriageTask ? (
                    <div className="p-5 border border-slate-200 dark:border-slate-700 rounded-xl bg-slate-50/70 dark:bg-slate-800/70 space-y-4">
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1">
                          <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {currentTriageTask.type} · Due {formatShortDate(currentTriageTask.dueDate)}
                            {isOverdue(currentTriageTask.dueDate) ? ' (Overdue)' : ''}
                          </span>
                          <h4 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                            {currentTriageTask.subject}
                          </h4>
                          <p className="text-xs text-slate-600 dark:text-slate-300">
                            {[
                              currentTriageTask.contactName,
                              currentTriageTask.companyName,
                              currentTriageTask.dealTitle,
                            ]
                              .filter(Boolean)
                              .join(' · ') || 'General follow-up'}
                          </p>
                        </div>
                        <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                          {triageQueue.length} left
                        </span>
                      </div>

                      {currentTriageTask.body && (
                        <p className="text-xs text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg p-3">
                          {currentTriageTask.body}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center gap-2.5 pt-1">
                        <button
                          type="button"
                          onClick={async () => {
                            await actions.completeActivity(
                              currentTriageTask.id,
                              'Completed in 60-sec wrap-up'
                            );
                            setTriageCompletedCount((c) => c + 1);
                          }}
                          className="h-9 px-4 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          <span>Mark Done</span>
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await actions.updateActivity(currentTriageTask.id, {
                              dueDate: offsetDaysISO(2),
                            });
                            setTriageSkippedIds((prev) => [...prev, currentTriageTask.id]);
                            setTriagePushedCount((c) => c + 1);
                          }}
                          className="h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
                        >
                          Push +2 Days
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setTriageSkippedIds((prev) => [...prev, currentTriageTask.id])
                          }
                          className="h-9 px-3 text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
                        >
                          Skip for now
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="p-8 border border-slate-200 dark:border-slate-800 rounded-xl bg-emerald-50/50 dark:bg-emerald-950/30 text-center space-y-2">
                      <CheckCircle2 className="w-7 h-7 text-emerald-600 dark:text-emerald-400 mx-auto" />
                      <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Daily queue cleared!
                      </p>
                      <p className="text-xs text-slate-600 dark:text-slate-300">
                        You completed {triageCompletedCount} and rescheduled {triagePushedCount}{' '}
                        {triagePushedCount === 1 ? 'task' : 'tasks'}.
                      </p>
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      Write a 2-sentence recap of your day — Gemini updates tasks &amp; deals for you
                    </label>
                    <button
                      type="button"
                      onClick={loadSampleBrainDump}
                      className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      Load sample using my open items
                    </button>
                  </div>

                  <textarea
                    rows={4}
                    value={dumpText}
                    onChange={(e) => setDumpText(e.target.value)}
                    placeholder="e.g. Called Maya and she loved the proposal—move Harbor Roasters to Negotiation. Finished sending the Northstar contract, push onboarding call out 2 days, and remind me tomorrow to follow up on invoice."
                    className="w-full p-3 text-sm bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:border-blue-600"
                  />

                  {isDemoMode ? (
                    <div
                      data-testid="simple-ai-demo-notice"
                      className="p-3 bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 rounded-lg text-xs text-blue-900 dark:text-blue-200 flex flex-wrap items-center justify-between gap-2"
                    >
                      <span>
                        <strong>Sample AI Demo Mode:</strong> Preview CRM updates from a sample note without an API key.
                      </span>
                      <button
                        type="button"
                        onClick={() => onRequireAuth?.('BYOK AI Copilot API Keys')}
                        className="font-semibold underline text-blue-700 dark:text-blue-300 hover:text-blue-900 dark:hover:text-blue-100 cursor-pointer"
                      >
                        Sign up to use your own API key
                      </button>
                    </div>
                  ) : aiDisabledByOptIn ? (
                    <div className="p-3 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg text-xs text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
                      <span>AI Wrap-Up is turned off. Enable BYOK AI &amp; data sharing in Settings to parse notes.</span>
                      {onOpenAiSettings && (
                        <button
                          type="button"
                          onClick={onOpenAiSettings}
                          className="font-semibold underline text-amber-900 dark:text-amber-300 cursor-pointer"
                        >
                          Enable in Settings
                        </button>
                      )}
                    </div>
                  ) : (
                    effectiveSimpleAiLocked && (
                      <div data-testid="simple-ai-byok-lock">
                        <ByokSessionKeyPanel compact providerLabel="Gemini / Custom AI" />
                      </div>
                    )
                  )}

                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={(!isDemoMode && effectiveSimpleAiLocked) || dumpLoading || !dumpText.trim()}
                      onClick={handleAnalyzeBrainDump}
                      className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      {!isDemoMode && effectiveSimpleAiLocked ? <Lock className="w-3.5 h-3.5" /> : <Sparkles className="w-3.5 h-3.5" />}
                      <span>
                        {!isDemoMode && effectiveSimpleAiLocked
                          ? 'AI Locked (BYOK Required)'
                          : dumpLoading
                            ? 'Parsing Updates...'
                            : isDemoMode
                              ? 'Preview Sample AI Updates'
                              : 'Preview CRM Updates'}
                      </span>
                    </button>
                  </div>

                  {dumpError && (
                    <div className="p-3 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300">
                      {dumpError}
                    </div>
                  )}

                  {dumpAppliedNotice && (
                    <div className="p-3 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-300">
                      {dumpAppliedNotice}
                    </div>
                  )}

                  {dumpPlan && (
                    <div className="border border-slate-200 dark:border-slate-700 rounded-xl p-4 space-y-4 bg-slate-50 dark:bg-slate-800/70">
                      <p className="text-xs font-medium text-slate-800 dark:text-slate-100">{dumpPlan.summary}</p>

                      {dumpPlan.tasksToComplete.length > 0 && (
                        <div className="space-y-1.5">
                          <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">
                            Mark Tasks Completed
                          </span>
                          {dumpPlan.tasksToComplete.map((item) => {
                            const task = openTasks.find((t) => t.id === item.taskId);
                            const checked = selectedCompleteIds.includes(item.taskId);
                            return (
                              <label
                                key={item.taskId}
                                className="flex items-center gap-2 text-xs text-slate-800 dark:text-slate-200 cursor-pointer"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    setSelectedCompleteIds((prev) =>
                                      checked
                                        ? prev.filter((id) => id !== item.taskId)
                                        : [...prev, item.taskId]
                                    )
                                  }
                                />
                                <span>
                                  {task?.subject || item.taskId} ·{' '}
                                  <span className="text-slate-500 dark:text-slate-400">{item.outcome}</span>
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      )}

                      {dumpPlan.tasksToReschedule.length > 0 && (
                        <div className="space-y-1.5">
                          <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">
                            Reschedule Tasks
                          </span>
                          {dumpPlan.tasksToReschedule.map((item) => {
                            const task = openTasks.find((t) => t.id === item.taskId);
                            const checked = selectedRescheduleIds.includes(item.taskId);
                            return (
                              <label
                                key={item.taskId}
                                className="flex items-center gap-2 text-xs text-slate-800 dark:text-slate-200 cursor-pointer"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    setSelectedRescheduleIds((prev) =>
                                      checked
                                        ? prev.filter((id) => id !== item.taskId)
                                        : [...prev, item.taskId]
                                    )
                                  }
                                />
                                <span>
                                  {task?.subject || item.taskId} → +{item.daysFromToday}d (
                                  {item.reason})
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      )}

                      {dumpPlan.dealsToUpdate.length > 0 && (
                        <div className="space-y-1.5">
                          <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">
                            Update Deals
                          </span>
                          {dumpPlan.dealsToUpdate.map((item) => {
                            const deal = openDeals.find((d) => d.id === item.dealId);
                            const checked = selectedDealIds.includes(item.dealId);
                            return (
                              <label
                                key={item.dealId}
                                className="flex items-center gap-2 text-xs text-slate-800 dark:text-slate-200 cursor-pointer"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    setSelectedDealIds((prev) =>
                                      checked
                                        ? prev.filter((id) => id !== item.dealId)
                                        : [...prev, item.dealId]
                                    )
                                  }
                                />
                                <span>
                                  {deal?.title || item.dealId}
                                  {item.newStage ? ` → Stage: ${item.newStage}` : ''}
                                  {item.newValue > 0
                                    ? ` · Value: ${formatCurrency(item.newValue, deal?.currencyCode || currency)}`
                                    : ''}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      )}

                      {dumpPlan.newTasks.length > 0 && (
                        <div className="space-y-1.5">
                          <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">
                            New Follow-Up Tasks
                          </span>
                          {dumpPlan.newTasks.map((nt, idx) => {
                            const checked = selectedNewTaskIdx.includes(idx);
                            return (
                              <label
                                key={idx}
                                className="flex items-center gap-2 text-xs text-slate-800 dark:text-slate-200 cursor-pointer"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    setSelectedNewTaskIdx((prev) =>
                                      checked ? prev.filter((i) => i !== idx) : [...prev, idx]
                                    )
                                  }
                                />
                                <span>
                                  {nt.subject} · Due in {nt.daysFromToday}d
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      )}

                      <div className="pt-2 border-t border-slate-200 dark:border-slate-700 flex justify-end">
                        <button
                          type="button"
                          disabled={dumpApplying}
                          onClick={handleApplyBrainDumpPlan}
                          className="h-9 px-4 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg cursor-pointer"
                        >
                          {dumpApplying ? 'Applying Updates...' : 'Apply Selected Updates'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex items-center justify-between gap-3">
              <span className="text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                {triageCompletedCount} completed · {triagePushedCount} pushed
              </span>
              <button
                type="button"
                onClick={() => setWrapupOpen(false)}
                className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-700 rounded-lg cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
