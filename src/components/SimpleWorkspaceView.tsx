import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Lock,
  Mail,
  Phone,
  Plus,
  Search,
  Sparkles,
  Video,
  X,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import {
  AiJobError,
  AiJobStatusResponse,
  submitAndPollAiJob,
} from '../lib/aiJobClient';
import { WorkspaceBillingSummary } from '../lib/billingPlans';
import { sanitizeMeetingUrl } from '../lib/dealLockSecurity';
import { resolveContactLeadScoreDisplay } from '../lib/leadScoring';
import { AccessibleDialog } from './AccessibleDialog';
import { AiProgressPanel } from './AiProgressPanel';
import {
  Activity,
  Contact,
  DEFAULT_PIPELINES,
  Deal,
  NavSection,
  Quote,
  TeamMember,
  TeamMemberDirectoryEntry,
  Workspace,
} from '../types/crm';
import { convertToBaseCurrency } from '../utils/currency';
import {
  formatCurrency,
  formatShortDate,
  getInitials,
  isDueToday,
  isOverdue,
  normalizeDateInputValue,
  offsetDaysISO,
  todayISO,
} from '../utils/formatters';
import { SelectedRecord } from './RecordDetailDrawer';
import { ExpiryWarningBanner } from './ExpiryWarningBanner';
import { SectionHeader } from './SectionHeader';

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
  currentUid?: string;
  teamMembers?: TeamMember[];
  teamDirectoryMembers?: TeamMemberDirectoryEntry[];
  canCreateLeads?: boolean;
  canCreateContacts?: boolean;
  canManageDeals?: boolean;
  canViewCompanyRevenue?: boolean;
  isHydrating?: boolean;
  hydrationError?: string | null;
  onRetryHydration?: () => void;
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

interface AssignableMemberOption {
  uid: string;
  name: string;
}

function getStageBadgeClass(stage: string, kind?: 'open' | 'won' | 'lost'): string {
  if (kind === 'won') {
    return 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/70';
  }
  if (kind === 'lost') {
    return 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800/70';
  }
  const lower = stage.toLowerCase();
  if (lower.includes('negotiat') || lower.includes('closing') || lower.includes('contract')) {
    return 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800/70';
  }
  if (lower.includes('proposal') || lower.includes('quote')) {
    return 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800/70';
  }
  if (lower.includes('demo') || lower.includes('qualif') || lower.includes('discovery')) {
    return 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-800/70';
  }
  return 'bg-light-surface-container-low text-light-on-surface-variant border-light-outline-variant dark:bg-dark-surface-container-low dark:text-dark-on-surface-variant dark:border-dark-outline-variant';
}

function makeClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `qb_${crypto.randomUUID()}`;
  }
  return `qb_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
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
  aiLocked: _aiLocked = false,
  aiEnabled = true,
  onOpenAiSettings,
  isDemoMode = false,
  onRequireAuth,
  billingSummary,
  isCompanyAdmin = false,
  isAuthenticated = false,
  onOpenUpgradeModal,
  currentUid = 'local',
  teamMembers = [],
  teamDirectoryMembers = [],
  canCreateLeads = true,
  canCreateContacts = true,
  canManageDeals = true,
  canViewCompanyRevenue = true,
  isHydrating = false,
  hydrationError = null,
  onRetryHydration,
}) => {
  const canCreateContactOrLead = canCreateLeads || canCreateContacts;
  const currency = workspace?.baseCurrency || workspace?.currency || 'USD';
  const pipelines = workspace?.pipelines || DEFAULT_PIPELINES;
  const aiDisabledByOptIn = !isDemoMode && !aiEnabled;
  const effectiveSimpleAiLocked = isDemoMode ? false : aiDisabledByOptIn;
  const [dumpProgress, setDumpProgress] = useState<AiJobStatusResponse | null>(null);

  const [quickTaskTitle, setQuickTaskTitle] = useState('');
  const [addingTask, setAddingTask] = useState(false);
  const [taskScopeFilter, setTaskScopeFilter] = useState<'my' | 'all'>('my');
  const [contactSearch, setContactSearch] = useState('');
  const [radarDoneIds, setRadarDoneIds] = useState<string[]>([]);

  // Today's Schedule & Quick Book state
  const [quickBookOpen, setQuickBookOpen] = useState(false);
  const [qbTitle, setQbTitle] = useState('');
  const [qbContactId, setQbContactId] = useState('');
  const [qbDate, setQbDate] = useState(() => todayISO());
  const [qbTime, setQbTime] = useState('10:00');
  const [qbAssigneeUid, setQbAssigneeUid] = useState(currentUid);
  const [qbMeetingLink, setQbMeetingLink] = useState('');
  const [qbNotes, setQbNotes] = useState('');
  const [qbClientRequestId, setQbClientRequestId] = useState(() => makeClientRequestId());
  const [qbSubmitting, setQbSubmitting] = useState(false);
  const [qbError, setQbError] = useState<string | null>(null);
  const [scheduleNotice, setScheduleNotice] = useState<string | null>(null);

  // Inline Log Call outcome state for today's meetings
  const [loggingMeetingId, setLoggingMeetingId] = useState<string | null>(null);
  const [meetingOutcomeText, setMeetingOutcomeText] = useState('');
  const [savingOutcomeId, setSavingOutcomeId] = useState<string | null>(null);
  const [meetingActionError, setMeetingActionError] = useState<string | null>(null);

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

  const assignableMembers = useMemo<AssignableMemberOption[]>(() => {
    const map = new Map<string, string>();
    for (const m of teamDirectoryMembers) {
      if (m.status === 'active' && m.uid) {
        map.set(m.uid, m.displayName || m.email || 'Team member');
      }
    }
    for (const tm of teamMembers) {
      if (tm.active && tm.ownerId && !map.has(tm.ownerId)) {
        map.set(tm.ownerId, tm.name || tm.email || 'Team member');
      }
    }
    if (!map.has(currentUid)) {
      map.set(currentUid, isDemoMode ? 'Workspace Owner' : 'Me');
    }
    return Array.from(map.entries()).map(([uid, name]) => ({ uid, name }));
  }, [teamDirectoryMembers, teamMembers, currentUid, isDemoMode]);

  const canAssignOthers = isCompanyAdmin || isDemoMode;

  const openTasks = useMemo(
    () =>
      activities
        .filter((a) => !a.deletedAt && a.status === 'Open')
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
    [activities]
  );

  const myOpenTasksCount = useMemo(
    () => openTasks.filter((t) => t.ownerId === currentUid).length,
    [openTasks, currentUid]
  );

  const visibleTasks = useMemo(() => {
    if (taskScopeFilter === 'all') return openTasks;
    return openTasks.filter((t) => t.ownerId === currentUid);
  }, [openTasks, taskScopeFilter, currentUid]);

  const todaysMeetings = useMemo(() => {
    const today = todayISO();
    return activities
      .filter((a) => !a.deletedAt && a.type === 'Meeting' && a.dueDate === today)
      .sort((a, b) => {
        const at = a.meetingTime || '23:59';
        const bt = b.meetingTime || '23:59';
        if (at !== bt) return at.localeCompare(bt);
        return a.subject.localeCompare(b.subject);
      });
  }, [activities]);

  const openDeals = useMemo(
    () =>
      deals
        .filter((d) => !d.deletedAt && !d.isHistorical && d.status === 'Open')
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
      (s, d) =>
        s +
        convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency)
          .baseAmount,
      0
    );
    const wonVal = deals
      .filter((d) => !d.deletedAt && !d.isHistorical && d.status === 'Won')
      .reduce(
        (s, d) =>
          s +
          convertToBaseCurrency(d.value, d.currencyCode, d.exchangeRateSnapshot, currency)
            .baseAmount,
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

    // 4. Hot/Warm leads untouched > 7 days
    for (const c of contacts) {
      const scoreDisplay = resolveContactLeadScoreDisplay(c);
      const isQualifiedHotOrWarm =
        scoreDisplay.mode !== 'insufficient_data' &&
        (scoreDisplay.classification === 'Hot' || scoreDisplay.totalScore >= 65);
      if (
        isQualifiedHotOrWarm &&
        c.lastContactedAt &&
        c.lastContactedAt < sevenDaysAgoIso &&
        c.lifecycleStage !== 'Customer'
      ) {
        alerts.push({
          id: `lead_${c.id}`,
          kind: 'hot_lead',
          title: `High-score lead needs outreach: ${c.firstName} ${c.lastName}`,
          detail: `Score ${scoreDisplay.totalScore}/100 (${scoreDisplay.classification}) · Last contacted ${formatShortDate(c.lastContactedAt)}`,
          actionLabel: 'Schedule Call',
          onAction: async () => {
            await actions.createActivity({
              type: 'Call',
              subject: `Follow-up call with ${c.firstName} ${c.lastName}`,
              body: `High-score lead (${scoreDisplay.totalScore}/100 ${scoreDisplay.classification}) untouched for 7+ days.`,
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
  }, [
    quotes,
    deals,
    pipelines,
    openDeals,
    openTasks,
    contacts,
    currency,
    actions,
    onNavigate,
    onSelectRecord,
    radarDoneIds,
  ]);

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

  const openQuickBookModal = () => {
    setQbTitle('');
    setQbContactId(contacts[0]?.id || '');
    setQbDate(todayISO());
    setQbTime('10:00');
    setQbAssigneeUid(currentUid);
    setQbMeetingLink('');
    setQbNotes('');
    setQbError(null);
    setQbClientRequestId(makeClientRequestId());
    setQuickBookOpen(true);
  };

  const handleQuickBookSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (qbSubmitting) return;
    const trimmedTitle = qbTitle.trim();
    if (!trimmedTitle) {
      setQbError('Enter a title for this call or meeting.');
      return;
    }
    const selectedContact = contacts.find((c) => c.id === qbContactId);
    if (contacts.length > 0 && !selectedContact) {
      setQbError('Choose a lead or contact for this meeting.');
      return;
    }
    if (!qbDate || !/^\d{4}-\d{2}-\d{2}$/.test(qbDate)) {
      setQbError('Choose a valid date.');
      return;
    }
    if (!qbTime || !/^\d{2}:\d{2}$/.test(qbTime)) {
      setQbError('Choose a valid time.');
      return;
    }
    const linkCheck = sanitizeMeetingUrl(qbMeetingLink);
    if (!linkCheck.valid) {
      setQbError(linkCheck.reason || 'Enter a valid https:// or http:// meeting link.');
      return;
    }

    const chosenMember =
      assignableMembers.find((m) => m.uid === (canAssignOthers ? qbAssigneeUid : currentUid)) ||
      assignableMembers[0];

    setQbSubmitting(true);
    setQbError(null);
    try {
      await actions.createActivity({
        type: 'Meeting',
        subject: trimmedTitle,
        body: qbNotes.trim(),
        status: 'Open',
        priority: 'Medium',
        dueDate: qbDate,
        meetingTime: qbTime,
        ...(linkCheck.normalizedUrl ? { meetingLink: linkCheck.normalizedUrl } : {}),
        clientRequestId: qbClientRequestId,
        outcome: '',
        contactId: selectedContact?.id || '',
        contactName: selectedContact
          ? `${selectedContact.firstName} ${selectedContact.lastName}`.trim()
          : '',
        companyId: selectedContact?.companyId || '',
        companyName: selectedContact?.companyName || '',
        dealId: '',
        dealTitle: '',
        assigneeOwnerId: canAssignOthers ? chosenMember?.uid : currentUid,
        assigneeOwnerName: canAssignOthers ? chosenMember?.name : undefined,
      });
      setQuickBookOpen(false);
      setScheduleNotice(
        qbDate === todayISO()
          ? `Scheduled "${trimmedTitle}" for today at ${qbTime}.`
          : `Scheduled "${trimmedTitle}" for ${formatShortDate(qbDate)} at ${qbTime}.`
      );
      window.setTimeout(() => setScheduleNotice(null), 5000);
    } catch (err) {
      setQbError(err instanceof Error ? err.message : 'Unable to save this meeting right now.');
    } finally {
      setQbSubmitting(false);
    }
  };

  const handleSaveMeetingOutcome = async (meetingId: string) => {
    const outcome = meetingOutcomeText.trim() || 'Call completed';
    setSavingOutcomeId(meetingId);
    setMeetingActionError(null);
    try {
      await actions.completeActivity(meetingId, outcome);
      setLoggingMeetingId(null);
      setMeetingOutcomeText('');
      setScheduleNotice('Call outcome logged.');
      window.setTimeout(() => setScheduleNotice(null), 4000);
    } catch (err) {
      setMeetingActionError(
        err instanceof Error ? err.message : 'Unable to log call outcome.'
      );
    } finally {
      setSavingOutcomeId(null);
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

  const getStageKind = (deal: Deal): 'open' | 'won' | 'lost' | undefined => {
    const pipeline = pipelines.find((p) => p.id === deal.pipelineId) || pipelines[0];
    return pipeline?.stages.find((s) => s.stage === deal.stage)?.kind;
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
      const outcome = await submitAndPollAiJob<Record<string, unknown>>({
        endpoint: '/api/ai/batch-wrapup',
        body: {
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
        },
        onProgress: (st) => setDumpProgress(st),
      });
      const data = outcome.result || {};
      setDumpProgress(null);

      const validTaskIds = new Set(openTasks.map((t) => t.id));
      const validDealIds = new Set(openDeals.map((d) => d.id));

      const plan: WrapupAiPlan = {
        summary: String(data.summary || 'Daily wrap-up parsed.'),
        tasksToComplete: Array.isArray(data.tasksToComplete)
          ? (data.tasksToComplete as WrapupAiPlan['tasksToComplete']).filter((x) =>
              validTaskIds.has(x.taskId)
            )
          : [],
        tasksToReschedule: Array.isArray(data.tasksToReschedule)
          ? (data.tasksToReschedule as WrapupAiPlan['tasksToReschedule']).filter((x) =>
              validTaskIds.has(x.taskId)
            )
          : [],
        dealsToUpdate: Array.isArray(data.dealsToUpdate)
          ? (data.dealsToUpdate as WrapupAiPlan['dealsToUpdate']).filter((x) =>
              validDealIds.has(x.dealId)
            )
          : [],
        newTasks: Array.isArray(data.newTasks)
          ? (data.newTasks as WrapupAiPlan['newTasks'])
          : [],
      };

      setDumpPlan(plan);
      setSelectedCompleteIds(plan.tasksToComplete.map((t) => t.taskId));
      setSelectedRescheduleIds(plan.tasksToReschedule.map((t) => t.taskId));
      setSelectedDealIds(plan.dealsToUpdate.map((d) => d.dealId));
      setSelectedNewTaskIdx(plan.newTasks.map((_, i) => i));
    } catch (err) {
      if (err instanceof AiJobError) {
        setDumpError(err.message);
        if (err.job) setDumpProgress(err.job);
      } else {
        setDumpError(
          err instanceof Error ? err.message : 'Unable to parse your daily wrap-up.'
        );
      }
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
              dueDate: offsetDaysISO(
                Math.max(0, Math.min(30, Number(nt.daysFromToday) || 1))
              ),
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
    <div className="space-y-5">
      <SectionHeader
        flushTop
        icon={CalendarClock}
        title="Today"
        subtitle="Your daily focus for tasks, scheduled meetings, active deals, and quick follow-ups"
        rightContent={
          <>
            <button
              type="button"
              onClick={() => onQuickCreate('activity')}
              className="studio-press h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Task</span>
            </button>
            <button
              type="button"
              disabled={!canManageDeals}
              title={!canManageDeals ? 'Permission required: Manage Deals' : undefined}
              onClick={() => canManageDeals && onQuickCreate('deal')}
              className="studio-press h-8 px-3.5 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Deal</span>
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
          data-testid="simple-hydration-error"
          className="studio-card p-4 flex flex-wrap items-center justify-between gap-3 border-rose-200 dark:border-rose-800/80 bg-rose-50/70 dark:bg-rose-950/40"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-rose-900 dark:text-rose-100">
                Unable to load today&apos;s workspace counts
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

      {/* Simple Top Bar: 3 essential numbers + 1-click quick actions */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <div className="studio-card hover:border-light-outline/30 dark:hover:border-slate-700 p-5 flex items-center justify-between gap-4 min-w-0">
          <div className="min-w-0">
            <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
              Tasks To Do
            </span>
            {isHydrating ? (
              <div className="space-y-2 mt-1.5">
                <div className="h-7 w-14 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                <div className="h-3.5 w-24 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
              </div>
            ) : (
              <>
                <p className="mt-1 text-[26px] leading-tight tracking-tight font-semibold text-light-on-surface dark:text-dark-on-surface font-mono tabular-nums">
                  {hydrationError ? '—' : stats.tasksCount}
                </p>
                <p className="mt-0.5 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
                  {hydrationError ? (
                    'Data unavailable'
                  ) : stats.overdueCount > 0 ? (
                    <span className="text-light-error dark:text-dark-error font-medium">
                      {stats.overdueCount} overdue
                    </span>
                  ) : (
                    'All on schedule'
                  )}
                </p>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={() => onQuickCreate('activity')}
            className="h-9 px-3 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer studio-press focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-light-primary dark:focus-visible:ring-dark-primary"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Task</span>
          </button>
        </div>

        <div className="studio-card hover:border-light-outline/30 dark:hover:border-slate-700 p-5 flex items-center justify-between gap-4 min-w-0">
          <div className="min-w-0">
            <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
              Active Deals
            </span>
            {isHydrating ? (
              <div className="space-y-2 mt-1.5">
                <div className="h-7 w-28 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                <div className="h-3.5 w-32 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
              </div>
            ) : (
              <>
                <p className="mt-1 text-[26px] leading-tight tracking-tight font-semibold text-light-on-surface dark:text-dark-on-surface font-mono tabular-nums truncate">
                  {hydrationError ? '—' : formatCurrency(stats.openVal, currency)}
                </p>
                <p className="mt-0.5 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums truncate">
                  {hydrationError ? (
                    'Data unavailable'
                  ) : (
                    <>
                      {stats.openCount} open{' '}
                      <span aria-hidden="true" className="opacity-60">
                        ·
                      </span>{' '}
                      {canViewCompanyRevenue ? `${formatCurrency(stats.wonVal, currency)} won` : 'Revenue restricted'}
                    </>
                  )}
                </p>
              </>
            )}
          </div>
          <button
            type="button"
            disabled={!canManageDeals}
            title={!canManageDeals ? 'Permission required: Manage Deals' : undefined}
            onClick={() => canManageDeals && onQuickCreate('deal')}
            className="h-9 px-3 text-xs font-medium text-white bg-light-primary hover:opacity-95 dark:bg-blue-600 dark:hover:bg-blue-500 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer studio-press focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-light-primary dark:focus-visible:ring-dark-primary disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Deal</span>
          </button>
        </div>

        <div className="studio-card hover:border-light-outline/30 dark:hover:border-slate-700 p-5 flex items-center justify-between gap-4 min-w-0 sm:col-span-2 lg:col-span-1">
          <div className="min-w-0">
            <span className="text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
              People Directory
            </span>
            {isHydrating ? (
              <div className="space-y-2 mt-1.5">
                <div className="h-7 w-14 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
                <div className="h-3.5 w-28 rounded bg-light-surface-container dark:bg-dark-surface-container animate-pulse" />
              </div>
            ) : (
              <>
                <p className="mt-1 text-[26px] leading-tight tracking-tight font-semibold text-light-on-surface dark:text-dark-on-surface font-mono tabular-nums">
                  {hydrationError ? '—' : contacts.length}
                </p>
                <p className="mt-0.5 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  {hydrationError ? 'Data unavailable' : 'Saved contacts & leads'}
                </p>
              </>
            )}
          </div>
          <button
            type="button"
            disabled={!canCreateContactOrLead}
            title={!canCreateContactOrLead ? 'Permission required: Create Leads or Create Contacts' : undefined}
            onClick={() => canCreateContactOrLead && onQuickCreate('contact')}
            className="h-9 px-3 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer studio-press focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-light-primary dark:focus-visible:ring-dark-primary disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Contact</span>
          </button>
        </div>
      </section>

      {/* Today's Schedule & Quick Book (compact today-only bar) */}
      <section
        data-testid="today-schedule-bar"
        className="studio-card p-4 sm:p-5 space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <CalendarClock className="w-4 h-4 text-light-primary dark:text-dark-primary shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface font-display">
                Today&apos;s Schedule &amp; Quick Book
              </h2>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant tabular-nums">
                {todaysMeetings.length > 0
                  ? `${todaysMeetings.length} ${todaysMeetings.length === 1 ? 'meeting' : 'meetings'} scheduled today`
                  : 'Keep calls and meetings booked right from Today'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={openWrapupModal}
              className="h-8 px-3 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer studio-press"
            >
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>60-Sec Wrap-Up</span>
            </button>

            <button
              type="button"
              onClick={onOpenAiCopilot}
              className="h-8 px-3 text-xs font-medium text-light-on-primary-container dark:text-dark-on-primary-container bg-light-primary-container dark:bg-dark-primary-container/60 border border-blue-200/80 dark:border-blue-800/70 hover:opacity-90 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer studio-press"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>AI Paste Call Note</span>
            </button>

            <button
              type="button"
              data-testid="quick-book-button"
              onClick={openQuickBookModal}
              className="h-8 px-3 text-xs font-medium text-white bg-light-primary hover:opacity-95 dark:bg-blue-600 dark:hover:bg-blue-500 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer studio-press"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Schedule Call / Meeting</span>
            </button>
          </div>
        </div>

        {scheduleNotice && (
          <div
            role="status"
            className="px-3 py-2 text-xs font-medium text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-lg"
          >
            {scheduleNotice}
          </div>
        )}

        {meetingActionError && (
          <div
            role="alert"
            className="px-3 py-2 text-xs font-medium text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/70 rounded-lg"
          >
            {meetingActionError}
          </div>
        )}

        {todaysMeetings.length === 0 ? (
          <div className="px-4 py-3.5 bg-light-surface-container-low dark:bg-dark-surface-container-low rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
              No calls or meetings scheduled for today.
            </p>
            <button
              type="button"
              onClick={openQuickBookModal}
              className="h-8 px-3 text-xs font-medium text-light-primary dark:text-dark-primary bg-light-surface-container-lowest dark:bg-dark-surface-container border border-light-outline-variant dark:border-dark-outline-variant hover:border-light-primary dark:hover:border-dark-primary rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 self-start sm:self-auto cursor-pointer studio-press"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Schedule Call / Meeting</span>
            </button>
          </div>
        ) : (
          <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant border-t border-light-outline-variant dark:border-dark-outline-variant">
            {todaysMeetings.map((meeting) => {
              const linkInfo = sanitizeMeetingUrl(meeting.meetingLink);
              const safeJoinUrl = linkInfo.valid ? linkInfo.normalizedUrl : '';
              const isCompleted = meeting.status === 'Completed';
              const isLogging = loggingMeetingId === meeting.id;
              return (
                <div key={meeting.id} className="py-2.5 space-y-2">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <div className="flex items-start sm:items-center gap-3 min-w-0">
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant px-2 py-1 rounded-md shrink-0">
                        <Clock className="w-3 h-3 text-light-on-surface-variant dark:text-dark-on-surface-variant" />
                        {meeting.meetingTime || 'Anytime'}
                      </span>
                      <div className="min-w-0">
                        <p
                          className={`text-sm font-medium truncate ${
                            isCompleted
                              ? 'text-light-on-surface-variant dark:text-dark-on-surface-variant line-through'
                              : 'text-light-on-surface dark:text-dark-on-surface'
                          }`}
                        >
                          {meeting.subject}
                        </p>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                          {meeting.contactName && (
                            meeting.contactId ? (
                              <button
                                type="button"
                                onClick={() =>
                                  onSelectRecord({ kind: 'contact', id: meeting.contactId })
                                }
                                className="text-light-primary dark:text-dark-primary hover:underline truncate cursor-pointer"
                              >
                                {meeting.contactName}
                              </button>
                            ) : (
                              <span className="truncate">{meeting.contactName}</span>
                            )
                          )}
                          {meeting.contactName && meeting.ownerName && (
                            <span aria-hidden="true">·</span>
                          )}
                          {meeting.ownerName && (
                            <span className="truncate">{meeting.ownerName}</span>
                          )}
                          {isCompleted && meeting.outcome && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="text-emerald-700 dark:text-emerald-400 truncate">
                                Logged: {meeting.outcome}
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 self-start sm:self-auto">
                      {safeJoinUrl && (
                        <a
                          href={safeJoinUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="h-7 px-2.5 text-xs font-medium text-light-on-primary-container dark:text-dark-on-primary-container bg-light-primary-container dark:bg-dark-primary-container/60 border border-blue-200/80 dark:border-blue-800/70 hover:opacity-90 rounded-md inline-flex items-center gap-1 whitespace-nowrap"
                        >
                          <Video className="w-3 h-3" />
                          <span>Join</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                      {isCompleted ? (
                        <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1 px-2">
                          <Check className="w-3.5 h-3.5" />
                          <span>Logged</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setLoggingMeetingId(isLogging ? null : meeting.id);
                            setMeetingOutcomeText('');
                            setMeetingActionError(null);
                          }}
                          className="h-7 px-2.5 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container rounded-md whitespace-nowrap cursor-pointer"
                        >
                          Log Call
                        </button>
                      )}
                    </div>
                  </div>

                  {isLogging && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleSaveMeetingOutcome(meeting.id);
                      }}
                      className="flex flex-col sm:flex-row gap-2 pl-0 sm:pl-16 pt-1"
                    >
                      <input
                        type="text"
                        value={meetingOutcomeText}
                        onChange={(e) => setMeetingOutcomeText(e.target.value)}
                        placeholder="Quick outcome (e.g. Sent proposal, booked follow-up)..."
                        className="studio-input flex-1 min-w-0 h-8 px-2.5 text-xs"
                        autoFocus
                      />
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="submit"
                          disabled={savingOutcomeId === meeting.id}
                          className="h-8 px-3 text-xs font-medium text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg cursor-pointer"
                        >
                          {savingOutcomeId === meeting.id ? 'Saving...' : 'Save Outcome'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setLoggingMeetingId(null)}
                          className="h-8 px-2.5 text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Main 3-Column Equal-Height Simple Workspace */}
      <section
        data-testid="simple-today-columns"
        className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-stretch"
      >
        {/* Col 1: Deal Health Radar */}
        <div className="studio-card p-5 flex flex-col min-w-0">
          <div className="flex items-start justify-between gap-2 pb-3 border-b border-light-outline-variant dark:border-dark-outline-variant shrink-0">
            <div className="flex items-start gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface font-display">
                  Deal Health Radar
                </h2>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                  Deals, invoices, and leads needing action
                </p>
              </div>
            </div>
            <span className="text-xs font-mono tabular-nums text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0">
              {radarAlerts.length}
            </span>
          </div>

          <div className="flex-1 min-h-0 lg:max-h-[460px] lg:overflow-y-auto pt-1">
            {radarAlerts.length === 0 ? (
              <div className="py-10 text-center space-y-1.5">
                <CheckCircle2 className="w-6 h-6 text-emerald-600 dark:text-emerald-400 mx-auto" />
                <p className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface">
                  All clear today
                </p>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Deals, invoices, and leads all have next steps.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                {radarAlerts.map((alert) => (
                  <div key={alert.id} className="py-3 space-y-2">
                    <div className="min-w-0">
                      <button
                        type="button"
                        onClick={() => alert.onInspect?.()}
                        className={`text-sm font-medium text-left line-clamp-2 block ${
                          alert.kind === 'overdue_invoice'
                            ? 'text-light-error dark:text-dark-error'
                            : alert.kind === 'won_onboarding'
                              ? 'text-emerald-700 dark:text-emerald-400 hover:underline'
                              : 'text-light-on-surface dark:text-dark-on-surface hover:text-light-primary dark:hover:text-dark-primary'
                        } ${alert.onInspect ? 'cursor-pointer' : ''}`}
                      >
                        {alert.title}
                      </button>
                      <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5 truncate">
                        {alert.detail}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={alert.onAction}
                      className={`h-7 px-2.5 text-xs font-medium rounded-md whitespace-nowrap cursor-pointer studio-press ${
                        alert.kind === 'won_onboarding'
                          ? 'text-white bg-emerald-600 hover:bg-emerald-700'
                          : 'text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:border-light-primary dark:hover:border-dark-primary hover:text-light-primary dark:hover:text-dark-primary'
                      }`}
                    >
                      {alert.actionLabel}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Col 2: Today's Follow-Ups & Tasks with My Tasks / All Team filter */}
        <div className="studio-card p-5 flex flex-col min-w-0">
          <div className="flex items-start justify-between gap-2 pb-3 border-b border-light-outline-variant dark:border-dark-outline-variant shrink-0">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface font-display">
                Today&apos;s Follow-Ups
              </h2>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                Check off calls and tasks as you go
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('activities')}
              className="text-xs font-medium text-light-primary dark:text-dark-primary hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              All tasks
            </button>
          </div>

          <div className="pt-3 space-y-2.5 shrink-0">
            <div
              className="studio-segmented inline-flex items-center gap-1 w-full"
              role="group"
              aria-label="Filter follow-up tasks"
            >
              <button
                type="button"
                data-testid="tasks-filter-my"
                onClick={() => setTaskScopeFilter('my')}
                className={`flex-1 py-1 px-2 text-xs font-medium studio-segmented-item cursor-pointer tabular-nums ${
                  taskScopeFilter === 'my'
                    ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant'
                    : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
                }`}
              >
                My Tasks ({myOpenTasksCount})
              </button>
              <button
                type="button"
                data-testid="tasks-filter-all"
                onClick={() => setTaskScopeFilter('all')}
                className={`flex-1 py-1 px-2 text-xs font-medium studio-segmented-item cursor-pointer tabular-nums ${
                  taskScopeFilter === 'all'
                    ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant'
                    : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
                }`}
              >
                All Team ({openTasks.length})
              </button>
            </div>

            <form onSubmit={handleQuickAddTask} className="flex gap-2">
              <input
                type="text"
                value={quickTaskTitle}
                onChange={(e) => setQuickTaskTitle(e.target.value)}
                placeholder="Add a quick follow-up..."
                className="studio-input flex-1 min-w-0 h-8 px-2.5 text-xs"
              />
              <button
                type="submit"
                disabled={addingTask || !quickTaskTitle.trim()}
                className="h-8 px-3 bg-light-on-surface dark:bg-blue-600 hover:opacity-90 disabled:opacity-50 text-white text-xs font-medium rounded-lg whitespace-nowrap shrink-0 cursor-pointer studio-press"
              >
                Add
              </button>
            </form>
          </div>

          <div className="flex-1 min-h-0 lg:max-h-[400px] lg:overflow-y-auto mt-2">
            {visibleTasks.length === 0 ? (
              <div className="py-10 text-center space-y-1.5">
                <p className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface">
                  {taskScopeFilter === 'my' ? 'No tasks assigned to you' : 'Nothing pending right now'}
                </p>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  {taskScopeFilter === 'my' && openTasks.length > 0
                    ? 'Switch to All Team to view everyone’s open tasks.'
                    : 'Add a task above to keep your day organized.'}
                </p>
              </div>
            ) : (
              <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                {visibleTasks.slice(0, 12).map((task) => {
                  const overdue = isOverdue(task.dueDate);
                  const today = isDueToday(task.dueDate);
                  return (
                    <div
                      key={task.id}
                      className="py-2.5 flex items-start justify-between gap-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface truncate">
                          {task.subject}
                        </p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                          <span
                            className={`font-mono tabular-nums ${
                              overdue
                                ? 'text-light-error dark:text-dark-error font-medium'
                                : today
                                  ? 'text-amber-700 dark:text-amber-400 font-medium'
                                  : ''
                            }`}
                          >
                            {overdue ? 'Overdue · ' : today ? 'Today · ' : ''}
                            {formatShortDate(task.dueDate)}
                          </span>
                          {task.ownerName && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="truncate">{task.ownerName}</span>
                            </>
                          )}
                          {task.contactName && task.contactId && (
                            <>
                              <span aria-hidden="true">·</span>
                              <button
                                type="button"
                                onClick={() =>
                                  onSelectRecord({ kind: 'contact', id: task.contactId })
                                }
                                className="text-light-primary dark:text-dark-primary hover:underline truncate cursor-pointer"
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
                        className="h-7 px-2 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-light-surface-container-lowest dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-emerald-800/70 hover:bg-emerald-50 dark:hover:bg-emerald-950/50 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Check className="w-3 h-3" />
                        <span>Done</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Col 3: Deals In Progress */}
        <div className="studio-card p-5 flex flex-col min-w-0">
          <div className="flex items-start justify-between gap-2 pb-3 border-b border-light-outline-variant dark:border-dark-outline-variant shrink-0">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface font-display">
                Deals In Progress
              </h2>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
                Inspect deals or advance to the next stage
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('pipeline')}
              className="text-xs font-medium text-light-primary dark:text-dark-primary hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              Open board
            </button>
          </div>

          <div className="flex-1 min-h-0 lg:max-h-[460px] lg:overflow-y-auto pt-1">
            {openDeals.length === 0 ? (
              <div className="py-10 text-center space-y-2.5">
                <p className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface">
                  No open deals
                </p>
                <button
                  type="button"
                  disabled={!canManageDeals}
                  title={!canManageDeals ? 'Permission required: Manage Deals' : undefined}
                  onClick={() => canManageDeals && onQuickCreate('deal')}
                  className="h-8 px-3.5 text-xs font-medium text-white bg-light-primary dark:bg-blue-600 hover:opacity-95 rounded-lg cursor-pointer studio-press disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Create Deal
                </button>
              </div>
            ) : (
              <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                {openDeals.slice(0, 10).map((deal) => {
                  const nextStage = getNextStage(deal);
                  const stageKind = getStageKind(deal);
                  return (
                    <div key={deal.id} className="py-3 space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => onSelectRecord({ kind: 'deal', id: deal.id })}
                          className="min-w-0 text-left flex-1 cursor-pointer group"
                        >
                          <p className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface group-hover:text-light-primary dark:group-hover:text-dark-primary truncate">
                            {deal.title}
                          </p>
                          <p className="mt-0.5 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant truncate">
                            {deal.companyName || deal.contactName || 'No contact'}
                            {deal.ownerName ? ` · ${deal.ownerName}` : ''}
                          </p>
                        </button>
                        <span className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface font-mono tabular-nums shrink-0">
                          {formatCurrency(deal.value, deal.currencyCode || currency)}
                        </span>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 text-[11px] font-medium border studio-tag truncate max-w-[55%] ${getStageBadgeClass(deal.stage, stageKind)}`}
                        >
                          {deal.stage}
                        </span>
                        {nextStage && (
                          <button
                            type="button"
                            disabled={!canManageDeals}
                            title={!canManageDeals ? 'Permission required: Manage Deals' : `Move to ${nextStage}`}
                            onClick={() => canManageDeals && actions.moveDealStage(deal.id, nextStage)}
                            className="h-7 px-2 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:border-light-primary dark:hover:border-dark-primary hover:text-light-primary dark:hover:text-dark-primary rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer studio-press disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <span className="max-w-[84px] truncate">{nextStage}</span>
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
        </div>
      </section>

      {/* Bottom: Quick Contacts Directory */}
      <section className="studio-card p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-light-on-surface dark:text-dark-on-surface font-display">
              Quick Contacts
            </h2>
            <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
              Reach out or click any person to log notes and see history
            </p>
          </div>
          <div className="flex items-center gap-3 w-full sm:w-auto">
            <div className="relative flex-1 sm:flex-initial min-w-0">
              <Search className="w-4 h-4 text-light-on-surface-variant dark:text-dark-on-surface-variant absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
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
              className="text-xs font-medium text-light-primary dark:text-dark-primary hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              All contacts
            </button>
          </div>
        </div>

        {filteredContacts.length === 0 ? (
          <div className="py-8 text-center border border-dashed border-light-outline-variant dark:border-dark-outline-variant rounded-xl space-y-2.5">
            <p className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface">
              {contacts.length === 0 ? 'No contacts saved yet' : 'No contacts match your search'}
            </p>
            <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
              {contacts.length === 0
                ? 'Add your first lead or client to start tracking outreach and calls.'
                : 'Clear or adjust your search term above.'}
            </p>
            {contacts.length === 0 && (
              <button
                type="button"
                disabled={!canCreateContactOrLead}
                title={!canCreateContactOrLead ? 'Permission required: Create Leads or Create Contacts' : undefined}
                onClick={() => canCreateContactOrLead && onQuickCreate('contact')}
                className="h-9 px-4 text-xs font-semibold text-white bg-light-primary dark:bg-blue-600 hover:opacity-95 rounded-lg inline-flex items-center gap-1.5 cursor-pointer studio-press disabled:opacity-50 disabled:cursor-not-allowed"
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
                className="p-3.5 text-left bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:border-light-primary dark:hover:border-dark-primary hover:bg-light-surface-container-lowest dark:hover:bg-dark-surface-container rounded-xl transition-colors flex items-start gap-3 cursor-pointer"
              >
                <div className="w-9 h-9 rounded-lg bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-center text-xs font-semibold text-light-on-surface dark:text-dark-on-surface shrink-0">
                  {getInitials(`${c.firstName} ${c.lastName}`)}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface truncate">
                    {c.firstName} {c.lastName}
                  </p>
                  <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant truncate">
                    {c.companyName || c.jobTitle || c.lifecycleStage}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    <span className="inline-flex items-center gap-1 truncate">
                      <Mail className="w-3 h-3 shrink-0" />
                      <span className="truncate">{c.email}</span>
                    </span>
                    {c.phone && (
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                        <Phone className="w-3 h-3 shrink-0" />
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

      {/* Quick Book Call / Meeting Modal */}
      {quickBookOpen && (
        <AccessibleDialog
          onClose={() => !qbSubmitting && setQuickBookOpen(false)}
          closeOnEscape={!qbSubmitting}
          ariaLabelledBy="quick-book-modal-title"
          testId="quick-book-modal"
          panelClassName="studio-modal relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-lg overflow-hidden flex flex-col max-h-[90vh] studio-animate-in"
        >
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between gap-4">
              <div className="flex items-center gap-2 min-w-0">
                <CalendarClock className="w-4 h-4 text-light-primary dark:text-dark-primary shrink-0" />
                <h3
                  id="quick-book-modal-title"
                  className="text-base font-semibold text-light-on-surface dark:text-dark-on-surface font-display truncate"
                >
                  Schedule Call / Meeting
                </h3>
              </div>
              <button
                type="button"
                onClick={() => !qbSubmitting && setQuickBookOpen(false)}
                aria-label="Close quick book modal"
                className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form
              onSubmit={handleQuickBookSubmit}
              className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4"
            >
              <div>
                <label
                  htmlFor="qb-title"
                  className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1"
                >
                  Title <span className="text-light-error dark:text-dark-error">*</span>
                </label>
                <input
                  id="qb-title"
                  type="text"
                  required
                  value={qbTitle}
                  onChange={(e) => setQbTitle(e.target.value)}
                  placeholder="e.g. Discovery call with Harbor Roasters"
                  className="studio-input w-full h-9 px-3 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="qb-contact"
                  className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1"
                >
                  Lead / Contact{' '}
                  {contacts.length > 0 && (
                    <span className="text-light-error dark:text-dark-error">*</span>
                  )}
                </label>
                {contacts.length === 0 ? (
                  <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    No contacts yet — you can still save this call and link a contact later.
                  </p>
                ) : (
                  <select
                    id="qb-contact"
                    required
                    value={qbContactId}
                    onChange={(e) => setQbContactId(e.target.value)}
                    className="studio-input w-full h-9 px-3 text-sm"
                  >
                    <option value="">Select a lead or contact...</option>
                    {contacts.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.firstName} {c.lastName}
                        {c.companyName ? ` (${c.companyName})` : ''}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="qb-date"
                    className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1"
                  >
                    Date <span className="text-light-error dark:text-dark-error">*</span>
                  </label>
                  <input
                    id="qb-date"
                    type="date"
                    required
                    value={normalizeDateInputValue(qbDate)}
                    onChange={(e) => setQbDate(e.target.value)}
                    className="studio-input w-full h-9 px-3 text-sm font-mono tabular-nums"
                  />
                </div>
                <div>
                  <label
                    htmlFor="qb-time"
                    className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1"
                  >
                    Time <span className="text-light-error dark:text-dark-error">*</span>
                  </label>
                  <input
                    id="qb-time"
                    type="time"
                    required
                    value={qbTime}
                    onChange={(e) => setQbTime(e.target.value)}
                    className="studio-input w-full h-9 px-3 text-sm font-mono tabular-nums"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="qb-assignee"
                  className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1"
                >
                  Assigned Team Member{' '}
                  <span className="text-light-error dark:text-dark-error">*</span>
                </label>
                <select
                  id="qb-assignee"
                  required
                  value={canAssignOthers ? qbAssigneeUid : currentUid}
                  onChange={(e) => setQbAssigneeUid(e.target.value)}
                  disabled={!canAssignOthers}
                  className="studio-input w-full h-9 px-3 text-sm disabled:opacity-70"
                >
                  {assignableMembers.map((member) => (
                    <option key={member.uid} value={member.uid}>
                      {member.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="qb-link"
                  className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1"
                >
                  Meeting Link (optional)
                </label>
                <input
                  id="qb-link"
                  type="url"
                  value={qbMeetingLink}
                  onChange={(e) => setQbMeetingLink(e.target.value)}
                  placeholder="https://meet.google.com/..."
                  className="studio-input w-full h-9 px-3 text-sm"
                />
              </div>

              <div>
                <label
                  htmlFor="qb-notes"
                  className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1"
                >
                  Notes (optional)
                </label>
                <textarea
                  id="qb-notes"
                  rows={2}
                  value={qbNotes}
                  onChange={(e) => setQbNotes(e.target.value)}
                  placeholder="Agenda, goals, or questions for the call..."
                  className="studio-input w-full p-2.5 text-sm"
                />
              </div>

              {qbError && (
                <div
                  role="alert"
                  className="p-3 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 rounded-lg text-xs text-rose-700 dark:text-rose-300"
                >
                  {qbError}
                </div>
              )}

              <div className="pt-2 border-t border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={qbSubmitting}
                  onClick={() => setQuickBookOpen(false)}
                  className="h-9 px-4 text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface rounded-lg cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={qbSubmitting}
                  className="h-9 px-4 text-xs font-semibold text-white bg-light-primary dark:bg-blue-600 hover:opacity-95 disabled:opacity-50 rounded-lg cursor-pointer studio-press"
                >
                  {qbSubmitting ? 'Saving...' : 'Schedule Meeting'}
                </button>
              </div>
            </form>
        </AccessibleDialog>
      )}

      {/* 60-Second Daily Wrap-Up Modal */}
      {wrapupOpen && (
        <AccessibleDialog
          onClose={() => setWrapupOpen(false)}
          ariaLabelledBy="wrapup-modal-title"
          panelClassName="studio-modal relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-2xl overflow-hidden flex flex-col max-h-[90vh] studio-animate-in"
        >
            <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between gap-4">
              <div className="flex items-center gap-2 min-w-0">
                <CalendarClock className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <h3
                  id="wrapup-modal-title"
                  className="text-base font-semibold text-light-on-surface dark:text-dark-on-surface font-display truncate"
                >
                  60-Second Daily Wrap-Up
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setWrapupOpen(false)}
                aria-label="Close wrap-up modal"
                className="p-1.5 text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-lg shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5">
              <div className="studio-segmented inline-flex items-center gap-1 w-fit">
                <button
                  type="button"
                  onClick={() => setWrapupTab('triage')}
                  className={`px-3 py-1.5 text-xs font-medium studio-segmented-item cursor-pointer ${
                    wrapupTab === 'triage'
                      ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant'
                      : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
                  }`}
                >
                  Rapid-Fire Triage ({triageQueue.length})
                </button>
                <button
                  type="button"
                  onClick={() => setWrapupTab('brain_dump')}
                  className={`px-3 py-1.5 text-xs font-medium studio-segmented-item inline-flex items-center gap-1.5 cursor-pointer ${
                    wrapupTab === 'brain_dump'
                      ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant'
                      : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 text-light-primary dark:text-dark-primary" />
                  <span>AI Evening Brain Dump</span>
                </button>
              </div>

              {wrapupTab === 'triage' ? (
                <div className="space-y-4">
                  <div className="flex items-center justify-between text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    <span>
                      Knock out open follow-ups one card at a time without clicking into records.
                    </span>
                    <span className="font-mono tabular-nums">
                      {triageCompletedCount} done · {triagePushedCount} pushed
                    </span>
                  </div>

                  {currentTriageTask ? (
                    <div className="p-5 border border-light-outline-variant dark:border-dark-outline-variant rounded-xl bg-light-surface-container-low dark:bg-dark-surface-container-low space-y-4">
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1">
                          <span className="text-xs font-mono tabular-nums text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            {currentTriageTask.type} · Due {formatShortDate(currentTriageTask.dueDate)}
                            {isOverdue(currentTriageTask.dueDate) ? ' (Overdue)' : ''}
                          </span>
                          <h4 className="text-base font-semibold text-light-on-surface dark:text-dark-on-surface">
                            {currentTriageTask.subject}
                          </h4>
                          <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            {[
                              currentTriageTask.contactName,
                              currentTriageTask.companyName,
                              currentTriageTask.dealTitle,
                            ]
                              .filter(Boolean)
                              .join(' · ') || 'General follow-up'}
                          </p>
                        </div>
                        <span className="text-xs font-mono tabular-nums text-light-on-surface-variant dark:text-dark-on-surface-variant shrink-0">
                          {triageQueue.length} left
                        </span>
                      </div>

                      {currentTriageTask.body && (
                        <p className="text-xs text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-lg p-3">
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
                          className="h-9 px-3.5 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-slate-700 rounded-lg cursor-pointer"
                        >
                          Push +2 Days
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setTriageSkippedIds((prev) => [...prev, currentTriageTask.id])
                          }
                          className="h-9 px-3 text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface cursor-pointer"
                        >
                          Skip for now
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="p-8 border border-light-outline-variant dark:border-dark-outline-variant rounded-xl bg-emerald-50/50 dark:bg-emerald-950/30 text-center space-y-2">
                      <CheckCircle2 className="w-7 h-7 text-emerald-600 dark:text-emerald-400 mx-auto" />
                      <p className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                        Daily queue cleared!
                      </p>
                      <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        You completed {triageCompletedCount} and rescheduled {triagePushedCount}{' '}
                        {triagePushedCount === 1 ? 'task' : 'tasks'}.
                      </p>
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-medium text-light-on-surface dark:text-dark-on-surface">
                      Write a 2-sentence recap of your day — Veylo AI updates tasks &amp; deals for you
                    </label>
                    <button
                      type="button"
                      onClick={loadSampleBrainDump}
                      className="text-xs font-medium text-light-primary dark:text-dark-primary hover:underline cursor-pointer"
                    >
                      Load sample using my open items
                    </button>
                  </div>

                  <textarea
                    rows={4}
                    value={dumpText}
                    onChange={(e) => setDumpText(e.target.value)}
                    placeholder="e.g. Called Maya and she loved the proposal—move Harbor Roasters to Negotiation. Finished sending the Northstar contract, push onboarding call out 2 days, and remind me tomorrow to follow up on invoice."
                    className="studio-input w-full p-3 text-sm"
                  />

                  {isDemoMode ? (
                    <div
                      data-testid="simple-ai-demo-notice"
                      className="p-3 bg-light-primary-container dark:bg-dark-primary-container/50 border border-blue-200 dark:border-blue-800 rounded-lg text-xs text-blue-900 dark:text-blue-200 flex flex-wrap items-center justify-between gap-2"
                    >
                      <span>
                        <strong>Sample AI Demo Mode:</strong> Preview CRM updates from a sample note before signing in.
                      </span>
                      <button
                        type="button"
                        onClick={() => onRequireAuth?.('Veylo AI Copilot')}
                        className="font-semibold underline text-blue-700 dark:text-blue-300 hover:text-blue-900 dark:hover:text-blue-100 cursor-pointer"
                      >
                        Sign up to use Veylo AI
                      </button>
                    </div>
                  ) : aiDisabledByOptIn ? (
                    <div className="p-3 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg text-xs text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
                      <span>AI access is disabled for your account by your Company Admin.</span>
                    </div>
                  ) : null}

                  {dumpProgress && (
                    <AiProgressPanel status={dumpProgress} taskLabel="Daily Wrap-Up" compact />
                  )}

                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={(!isDemoMode && effectiveSimpleAiLocked) || dumpLoading || !dumpText.trim()}
                      onClick={handleAnalyzeBrainDump}
                      className="h-9 px-4 text-xs font-medium text-white bg-light-primary dark:bg-blue-600 hover:opacity-95 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      {!isDemoMode && effectiveSimpleAiLocked ? (
                        <Lock className="w-3.5 h-3.5" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {dumpLoading
                          ? 'Processing Wrap-Up…'
                          : isDemoMode
                            ? 'Preview Sample Updates'
                            : 'Preview CRM Updates (1 credit)'}
                      </span>
                    </button>
                  </div>

                  {dumpError && (
                    <div className="p-3 bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-800 rounded-lg text-xs text-rose-700 dark:text-rose-300">
                      {dumpError}
                    </div>
                  )}

                  {dumpAppliedNotice && (
                    <div className="p-3 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-300">
                      {dumpAppliedNotice}
                    </div>
                  )}

                  {dumpPlan && (
                    <div className="border border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-4 space-y-4 bg-light-surface-container-low dark:bg-dark-surface-container-low">
                      <p className="text-xs font-medium text-light-on-surface dark:text-dark-on-surface">
                        {dumpPlan.summary}
                      </p>

                      {dumpPlan.tasksToComplete.length > 0 && (
                        <div className="space-y-1.5">
                          <span className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface block">
                            Mark Tasks Completed
                          </span>
                          {dumpPlan.tasksToComplete.map((item) => {
                            const task = openTasks.find((t) => t.id === item.taskId);
                            const checked = selectedCompleteIds.includes(item.taskId);
                            return (
                              <label
                                key={item.taskId}
                                className="flex items-center gap-2 text-xs text-light-on-surface dark:text-dark-on-surface cursor-pointer"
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
                                  {task?.subject || 'Selected task'} ·{' '}
                                  <span className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                                    {item.outcome}
                                  </span>
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      )}

                      {dumpPlan.tasksToReschedule.length > 0 && (
                        <div className="space-y-1.5">
                          <span className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface block">
                            Reschedule Tasks
                          </span>
                          {dumpPlan.tasksToReschedule.map((item) => {
                            const task = openTasks.find((t) => t.id === item.taskId);
                            const checked = selectedRescheduleIds.includes(item.taskId);
                            return (
                              <label
                                key={item.taskId}
                                className="flex items-center gap-2 text-xs text-light-on-surface dark:text-dark-on-surface cursor-pointer"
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
                                  {task?.subject || 'Selected task'} → +{item.daysFromToday}d (
                                  {item.reason})
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      )}

                      {dumpPlan.dealsToUpdate.length > 0 && (
                        <div className="space-y-1.5">
                          <span className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface block">
                            Update Deals
                          </span>
                          {dumpPlan.dealsToUpdate.map((item) => {
                            const deal = openDeals.find((d) => d.id === item.dealId);
                            const checked = selectedDealIds.includes(item.dealId);
                            return (
                              <label
                                key={item.dealId}
                                className="flex items-center gap-2 text-xs text-light-on-surface dark:text-dark-on-surface cursor-pointer"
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
                                  {deal?.title || 'Selected deal'}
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
                          <span className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface block">
                            New Follow-Up Tasks
                          </span>
                          {dumpPlan.newTasks.map((nt, idx) => {
                            const checked = selectedNewTaskIdx.includes(idx);
                            return (
                              <label
                                key={idx}
                                className="flex items-center gap-2 text-xs text-light-on-surface dark:text-dark-on-surface cursor-pointer"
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

                      <div className="pt-2 border-t border-light-outline-variant dark:border-dark-outline-variant flex justify-end">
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

            <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container-low flex items-center justify-between gap-3">
              <span className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant font-mono tabular-nums">
                {triageCompletedCount} completed · {triagePushedCount} pushed
              </span>
              <button
                type="button"
                onClick={() => setWrapupOpen(false)}
                className="h-9 px-4 text-xs font-semibold text-white bg-light-on-surface dark:bg-blue-600 hover:opacity-90 rounded-lg cursor-pointer"
              >
                Done
              </button>
            </div>
        </AccessibleDialog>
      )}
    </div>
  );
};
