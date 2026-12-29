import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRightLeft,
  Building2,
  Calendar,
  Check,
  Copy,
  Edit3,
  FileText,
  FolderOpen,
  Inbox,
  Lock,
  Mail,
  MessageSquare,
  Phone,
  Plus,
  RefreshCw,
  Send,
  Share2,
  Sparkles,
  Trash2,
  User,
  UsersRound,
  X,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import {
  AiJobError,
  AiJobStatusResponse,
  submitAndPollAiJob,
} from '../lib/aiJobClient';
import { getAuthRequestHeaders } from '../lib/authHeaders';
import { AiProgressPanel } from './AiProgressPanel';
import { HistoricalDealIntelligencePanel } from './HistoricalDealIntelligencePanel';
import { ByosConnectionState, getProviderDisplayLabel } from '../lib/byosFiles';
import { SyncedEmailItem, createEmailProvider } from '../lib/emailProviders';
import {
  listEmailSenders,
  sendEmailWithSender,
  syncContactEmailsWithSender,
} from '../lib/emailSendersClient';
import { canReopenDeal, resolveReopenStage } from '../lib/dealLockSecurity';
import { UserAccessContext } from '../lib/rbac';
import {
  WHATSAPP_MANUAL_SEND_NOTICE,
  buildWhatsAppLaunchUrl,
  formatWhatsAppContactDetails,
  formatWhatsAppDisplayPhone,
} from '../lib/whatsapp';
import { ReopenDealModal } from './ReopenDealModal';
import {
  Activity,
  ActivityType,
  AttachmentOrphanRecoveryRecord,
  Company,
  Contact,
  CrmFileLink,
  CurrencyCode,
  CustomFieldDefinition,
  DEFAULT_PIPELINES,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  EmailProviderId,
  EmailSenderAccountPublic,
  FIELD_LIMITS,
  LEAD_STATUSES,
  LIFECYCLE_STAGES,
  OwnershipTransferCoordination,
  PipelineDefinition,
  PipelineStageConfig,
  Quote,
  ScopedShareCoordination,
  StorageProviderId,
  TeamMemberDirectoryEntry,
} from '../types/crm';
import { LeadScoreBreakdownCard } from './LeadScorePanel';
import { resolveContactLeadScoreDisplay } from '../lib/leadScoring';
import { RecordAttachmentsPanel } from './RecordAttachmentsPanel';
import {
  convertToBaseCurrency,
  getCurrencyPlaceholder,
  getCurrencyStep,
  roundCurrencyAmount,
} from '../utils/currency';
import {
  formatCurrency,
  formatShortDate,
  getInitials,
  isOverdue,
  normalizeDateInputValue,
  todayISO,
} from '../utils/formatters';

export type SelectedRecord =
  | { kind: 'contact'; id: string }
  | { kind: 'company'; id: string }
  | { kind: 'deal'; id: string }
  | null;

interface RecordDetailDrawerProps {
  selected: SelectedRecord;
  onSelectRecord: (next: SelectedRecord) => void;
  onClose: () => void;
  currency: CurrencyCode;
  pipelines?: PipelineDefinition[];
  customFields?: CustomFieldDefinition[];
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  activities: Activity[];
  quotes?: Quote[];
  actions: CrmActions;
  onEditContact: (contact: Contact) => void;
  onEditCompany: (company: Company) => void;
  onEditDeal: (deal: Deal) => void;
  onNewDealForContext: (ctx: { contactId?: string; companyId?: string }) => void;
  onCreateQuoteForDeal?: (dealId: string) => void;
  activeEmailProvider?: EmailProviderId;
  workspaceId?: string;
  emailSenders?: EmailSenderAccountPublic[];
  activeStorageProvider?: StorageProviderId;
  fileLinks?: CrmFileLink[];
  aiLocked?: boolean;
  aiEnabled?: boolean;
  onOpenAiSettings?: () => void;
  isDemoMode?: boolean;
  readOnly?: boolean;
  onOpenUpgrade?: () => void;
  onRequireAuth?: (featureName: string) => void;
  teamDirectoryMembers?: TeamMemberDirectoryEntry[];
  teamShares?: ScopedShareCoordination[];
  ownershipTransfers?: OwnershipTransferCoordination[];
  currentUid?: string;
  isCompanyAdmin?: boolean;
  accessContext?: UserAccessContext;
  staffVisibilityMode?: 'all' | 'assigned';
  onOpenVeyloAi?: () => void;
  byosConnectionState?: ByosConnectionState;
  attachmentOrphans?: AttachmentOrphanRecoveryRecord[];
  onNavigateSettings?: () => void;
  canShareRecords?: boolean;
  canTransferRecords?: boolean;
  canAcceptAssignments?: boolean;
  canManageDeals?: boolean;
}

export const RecordDetailDrawer: React.FC<RecordDetailDrawerProps> = ({
  selected,
  onSelectRecord,
  onClose,
  currency,
  pipelines = DEFAULT_PIPELINES,
  customFields = [],
  contacts,
  companies,
  deals,
  activities,
  quotes = [],
  actions,
  onEditContact,
  onEditCompany,
  onEditDeal,
  onNewDealForContext,
  onCreateQuoteForDeal,
  activeEmailProvider = 'gmail',
  workspaceId,
  emailSenders: propEmailSenders,
  activeStorageProvider = 'google-drive',
  fileLinks = [],
  aiLocked = false,
  aiEnabled = true,
  onOpenAiSettings,
  isDemoMode = false,
  readOnly = false,
  onOpenUpgrade,
  onRequireAuth,
  teamDirectoryMembers = [],
  teamShares = [],
  ownershipTransfers = [],
  currentUid = 'local',
  isCompanyAdmin = true,
  accessContext,
  staffVisibilityMode,
  onOpenVeyloAi,
  byosConnectionState,
  attachmentOrphans = [],
  onNavigateSettings,
  canShareRecords = true,
  canTransferRecords = true,
  canAcceptAssignments = true,
  canManageDeals = true,
}) => {
  const aiDisabledByOptIn = !isDemoMode && !aiEnabled;
  const effectiveDrawerAiLocked = isDemoMode ? false : aiDisabledByOptIn;
  const [aiJobProgress, setAiJobProgress] = useState<AiJobStatusResponse | null>(null);
  const [drawerTab, setDrawerTab] = useState<'overview' | 'files'>('overview');
  const [composerType, setComposerType] = useState<ActivityType>('Note');
  const [composerSubject, setComposerSubject] = useState('');
  const [composerBody, setComposerBody] = useState('');
  const [composerDueDate, setComposerDueDate] = useState(todayISO());
  const [submittingLog, setSubmittingLog] = useState(false);
  const [pendingReopenDeal, setPendingReopenDeal] = useState<Deal | null>(null);
  const [lostPromptStage, setLostPromptStage] = useState<string | null>(null);
  const [lostReasonInput, setLostReasonInput] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Veylo AI Deal Coach & Outreach Drafter state
  const [coachLoading, setCoachLoading] = useState(false);
  const [coachError, setCoachError] = useState<string | null>(null);
  const [coachResult, setCoachResult] = useState<{
    riskLevel: string;
    summary: string;
    riskFactors: string[];
    recommendedActions: string[];
  } | null>(null);

  const [draftChannel, setDraftChannel] = useState<'Email' | 'WhatsApp' | 'SMS'>('Email');
  const [draftGoal, setDraftGoal] = useState('');
  const [draftLoading, setDraftLoading] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftResult, setDraftResult] = useState<{
    subject: string;
    body: string;
    nextBestStep: string;
  } | null>(null);
  const [draftSavedNotice, setDraftSavedNotice] = useState<string | null>(null);
  const [draftLaunchHref, setDraftLaunchHref] = useState<string | null>(null);

  // Email Sync & Direct Send state
  const [syncedEmails, setSyncedEmails] = useState<SyncedEmailItem[]>([]);
  const [syncingEmails, setSyncingEmails] = useState(false);
  const [syncEmailError, setSyncEmailError] = useState<string | null>(null);
  const [emailComposerOpen, setEmailComposerOpen] = useState(false);
  const [emailSubject, setEmailSubject] = useState('');
  const [emailBody, setEmailBody] = useState('');
  const [confirmEmailSend, setConfirmEmailSend] = useState(false);
  const [sendingDirectEmail, setSendingDirectEmail] = useState(false);
  const [emailSendNotice, setEmailSendNotice] = useState<string | null>(null);
  const [fetchedSenders, setFetchedSenders] = useState<EmailSenderAccountPublic[]>([]);
  const [selectedSenderId, setSelectedSenderId] = useState<string>('');

  useEffect(() => {
    if (propEmailSenders || isDemoMode || !workspaceId) return;
    let active = true;
    void listEmailSenders(workspaceId)
      .then((rows) => {
        if (active) setFetchedSenders(rows);
      })
      .catch(() => {
        // Non-fatal fallback
      });
    return () => {
      active = false;
    };
  }, [propEmailSenders, isDemoMode, workspaceId]);

  const emailSenders = propEmailSenders ?? fetchedSenders;
  const usableEmailSenders = useMemo(
    () => emailSenders.filter((s) => s.status === 'connected'),
    [emailSenders]
  );

  useEffect(() => {
    if (selectedSenderId && usableEmailSenders.some((s) => s.id === selectedSenderId)) return;
    const def = usableEmailSenders.find((s) => s.isDefault) || usableEmailSenders[0];
    setSelectedSenderId(def ? def.id : '');
  }, [usableEmailSenders, selectedSenderId]);

  const activeSenderAccount = useMemo(
    () => usableEmailSenders.find((s) => s.id === selectedSenderId) || null,
    [usableEmailSenders, selectedSenderId]
  );

  // Team Collaboration (Share & Transfer) state
  const [collabRecipientUid, setCollabRecipientUid] = useState('');
  const [collabPermission, setCollabPermission] = useState<'view' | 'edit'>('edit');
  const [collabBusy, setCollabBusy] = useState<string | null>(null);
  const [collabNotice, setCollabNotice] = useState<string | null>(null);
  const [collabError, setCollabError] = useState<string | null>(null);
  const [waCopiedKind, setWaCopiedKind] = useState<'message' | 'phone' | 'details' | null>(null);
  const [recalculatingScore, setRecalculatingScore] = useState(false);

  useEffect(() => {
    setLostPromptStage(null);
    setLostReasonInput('');
    setConfirmDelete(false);
    setComposerSubject('');
    setComposerBody('');
    setCoachResult(null);
    setCoachError(null);
    setDraftResult(null);
    setDraftError(null);
    setDraftSavedNotice(null);
    setDraftLaunchHref(null);
    setWaCopiedKind(null);
    setSyncedEmails([]);
    setSyncEmailError(null);
    setEmailComposerOpen(false);
    setEmailSubject('');
    setEmailBody('');
    setConfirmEmailSend(false);
    setEmailSendNotice(null);
    setDrawerTab('overview');
    setCollabNotice(null);
    setCollabError(null);
    setCollabBusy(null);
  }, [selected?.kind, selected?.id]);

  const drawerRef = useAccessibleDialog<HTMLElement>({
    isOpen: Boolean(selected),
    onClose,
    returnFocusOnClose: true,
  });

  const contact = useMemo(
    () => (selected?.kind === 'contact' ? contacts.find((c) => c.id === selected.id) || null : null),
    [selected, contacts]
  );
  const company = useMemo(
    () => (selected?.kind === 'company' ? companies.find((c) => c.id === selected.id) || null : null),
    [selected, companies]
  );
  const deal = useMemo(
    () => (selected?.kind === 'deal' ? deals.find((d) => d.id === selected.id) || null : null),
    [selected, deals]
  );

  if (!selected || (!contact && !company && !deal)) return null;

  const entityFields = customFields.filter((f) => f.entity === selected.kind);
  const currentCustomValues =
    (contact?.customValues || company?.customValues || deal?.customValues || {}) as Record<
      string,
      string
    >;

  const handleCustomFieldChange = async (fieldId: string, val: string) => {
    if ((currentCustomValues[fieldId] ?? '') === val) return;
    const nextValues = { ...currentCustomValues, [fieldId]: val };
    if (contact) await actions.updateContact(contact.id, { customValues: nextValues });
    if (company) await actions.updateCompany(company.id, { customValues: nextValues });
    if (deal && deal.status === 'Open') await actions.updateDeal(deal.id, { customValues: nextValues });
  };

  const relatedActivities = activities
    .filter((a) => {
      if (contact) return a.contactId === contact.id;
      if (company) return a.companyId === company.id;
      if (deal) return a.dealId === deal.id;
      return false;
    })
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  const relatedDeals = deals.filter((d) => {
    if (contact) return d.contactId === contact.id;
    if (company) return d.companyId === company.id;
    return false;
  });

  const relatedContacts = company
    ? contacts.filter((c) => c.companyId === company.id)
    : [];

  const relatedQuotes = deal
    ? quotes.filter((q) => q.dealId === deal.id)
    : contact
      ? quotes.filter((q) => q.contactId === contact.id)
      : company
        ? quotes.filter((q) => q.companyId === company.id)
        : [];

  const linkedFiles = fileLinks.filter(
    (item) => item.linkedEntityType === selected.kind && item.linkedEntityId === selected.id
  );

  const currentRecordDisplayName = contact
    ? `${contact.firstName} ${contact.lastName}`.trim()
    : company
      ? company.name
      : deal?.title || '';

  const fallbackConnectionState: ByosConnectionState = byosConnectionState || {
    mode: isDemoMode
      ? 'demo'
      : activeStorageProvider === 'none'
        ? 'disconnected'
        : activeStorageProvider === 'local-folder'
          ? 'local-folder'
          : 'cloud-direct',
    provider: isDemoMode ? 'demo-vault' : activeStorageProvider,
    label: isDemoMode
      ? 'Sample Demo Vault (In-Memory)'
      : getProviderDisplayLabel(activeStorageProvider),
    isSingleDevice: isDemoMode || activeStorageProvider === 'local-folder',
    canUpload: isDemoMode || activeStorageProvider !== 'none',
  };

  const dealStages: PipelineStageConfig[] = deal
    ? pipelines.find((p) => p.id === deal.pipelineId)?.stages ||
      pipelines[0]?.stages ||
      DEFAULT_PIPELINE_STAGES
    : DEFAULT_PIPELINE_STAGES;

  const targetContactForOutreach: Contact | null = contact
    ? contact
    : deal?.contactId
      ? contacts.find((c) => c.id === deal.contactId) || null
      : relatedContacts[0] || null;

  const handleRunDealCoach = async () => {
    if (!deal) return;
    if (isDemoMode) {
      setCoachError(null);
      setCoachResult({
        riskLevel: 'Medium',
        summary: `Sample AI Demo Output for "${deal.title}" — Sign up to enter your own API key for live deal coaching.`,
        riskFactors: [
          relatedActivities.length === 0
            ? 'No recent activities logged on this deal.'
            : `${relatedActivities.length} activities logged — confirm next executive sponsor check-in.`,
          `Stage "${deal.stage}" probability is ${deal.probability}% with close date ${formatShortDate(deal.expectedCloseDate)}.`,
        ],
        recommendedActions: [
          `Send tailored proposal recap to ${targetContactForOutreach?.firstName || deal.contactName || 'the client'}.`,
          'Schedule a 15-minute implementation alignment call this week.',
        ],
      });
      return;
    }
    if (effectiveDrawerAiLocked) return;
    setCoachLoading(true);
    setCoachError(null);
    try {
      const outcome = await submitAndPollAiJob<{
        riskLevel: string;
        summary: string;
        riskFactors: string[];
        recommendedActions: string[];
      }>({
        endpoint: '/api/ai/deal-coach',
        body: {
          deal,
          contact: targetContactForOutreach,
          company: companies.find((c) => c.id === deal.companyId) || null,
          activities: relatedActivities.slice(0, 8),
        },
        onProgress: (st) => setAiJobProgress(st),
      });
      setAiJobProgress(null);
      setCoachResult(outcome.result);
    } catch (err) {
      if (err instanceof AiJobError) {
        setCoachError(err.message);
        if (err.job) setAiJobProgress(err.job);
      } else {
        setCoachError(err instanceof Error ? err.message : 'Unable to run Veylo AI deal coach.');
      }
    } finally {
      setCoachLoading(false);
    }
  };

  const handleDraftOutreach = async () => {
    if (!targetContactForOutreach && !deal) return;
    if (isDemoMode) {
      const recipientName = targetContactForOutreach?.firstName || deal?.contactName || 'there';
      setDraftError(null);
      setDraftSavedNotice(null);
      setDraftResult({
        subject: `Next steps for ${deal?.title || 'our upcoming rollout'}`,
        body:
          draftChannel === 'Email'
            ? `Hi ${recipientName},\n\nGreat speaking with you! Sharing a quick recap and next steps${draftGoal.trim() ? ` (${draftGoal.trim()})` : ''}. Let me know if Thursday works for a quick sign-off review.\n\nBest,\nVeylo CRM Demo`
            : `Hi ${recipientName} — quick follow-up from Veylo CRM${draftGoal.trim() ? ` re: ${draftGoal.trim()}` : ''}. Happy to walk through any questions this week!`,
        nextBestStep: 'Sample AI Demo Draft — Sign up to enter your own API key.',
      });
      return;
    }
    if (effectiveDrawerAiLocked) return;
    setDraftLoading(true);
    setDraftError(null);
    setDraftSavedNotice(null);
    try {
      const outcome = await submitAndPollAiJob<{
        subject: string;
        body: string;
        nextBestStep: string;
      }>({
        endpoint: '/api/ai/draft-outreach',
        body: {
          channel: draftChannel,
          customInstruction: draftGoal.trim(),
          contact: targetContactForOutreach || {
            firstName: deal?.contactName || company?.name || 'Client',
          },
          deal,
          recentActivities: relatedActivities.slice(0, 5).map((a) => ({
            type: a.type,
            subject: a.subject,
            dueDate: a.dueDate,
            status: a.status,
          })),
        },
        onProgress: (st) => setAiJobProgress(st),
      });
      setAiJobProgress(null);
      setDraftResult(outcome.result);
    } catch (err) {
      if (err instanceof AiJobError) {
        setDraftError(err.message);
        if (err.job) setAiJobProgress(err.job);
      } else {
        setDraftError(err instanceof Error ? err.message : 'Unable to generate outreach draft.');
      }
    } finally {
      setDraftLoading(false);
    }
  };

  const handleLogAndLaunchDraft = async () => {
    if (!draftResult) return;
    const c = targetContactForOutreach;
    await actions.createActivity({
      type: draftChannel,
      subject: draftResult.subject || `${draftChannel} follow-up`,
      body: draftResult.body,
      status: 'Completed',
      priority: 'Medium',
      dueDate: todayISO(),
      outcome: `AI-drafted ${draftChannel} logged`,
      contactId: c?.id || deal?.contactId || '',
      contactName: c ? `${c.firstName} ${c.lastName}` : deal?.contactName || '',
      companyId: company?.id || c?.companyId || deal?.companyId || '',
      companyName: company?.name || c?.companyName || deal?.companyName || '',
      dealId: deal?.id || '',
      dealTitle: deal?.title || '',
    });
    if (c && c.lastContactedAt !== todayISO()) {
      await actions.updateContact(c.id, { lastContactedAt: todayISO() });
    }
    try {
      await navigator.clipboard?.writeText(
        draftChannel === 'Email' && draftResult.subject
          ? `${draftResult.subject}\n\n${draftResult.body}`
          : draftResult.body
      );
    } catch {
      // Clipboard optional inside restricted contexts
    }

    const digits = (c?.phone || '').replace(/[^0-9]/g, '');
    let href: string | null = null;
    if (draftChannel === 'WhatsApp') {
      href = buildWhatsAppLaunchUrl({
        phone: c?.phone,
        message: draftResult.body,
      });
    } else if (draftChannel === 'SMS' && digits) {
      href = `sms:${digits}?body=${encodeURIComponent(draftResult.body)}`;
    } else if (draftChannel === 'Email' && c?.email) {
      href = `mailto:${c.email}?subject=${encodeURIComponent(
        draftResult.subject
      )}&body=${encodeURIComponent(draftResult.body)}`;
    }
    setDraftLaunchHref(href);
    setDraftSavedNotice(`${draftChannel} logged to timeline & copied.`);
  };

  const handleSyncRecentEmails = async () => {
    if (isDemoMode) {
      onRequireAuth?.('Live Email & WhatsApp Outreach');
      return;
    }
    const targetEmail = targetContactForOutreach?.email;
    if (!targetEmail) return;
    setSyncingEmails(true);
    setSyncEmailError(null);
    try {
      let items: SyncedEmailItem[] = [];
      let providerType = activeEmailProvider;
      if (activeSenderAccount) {
        providerType = activeSenderAccount.provider;
        items = await syncContactEmailsWithSender(
          activeSenderAccount.id,
          targetEmail,
          workspaceId
        );
      } else {
        const provider = createEmailProvider(activeEmailProvider);
        items = await provider.syncContactEmails(targetEmail);
      }
      setSyncedEmails(items);
      if (items.length === 0) {
        setSyncEmailError(
          providerType === 'smtp'
            ? 'SMTP mode is outbound-only. Select or connect a Gmail sender for inbox thread sync.'
            : `No recent threads found for ${targetEmail}.`
        );
      }
    } catch (err) {
      setSyncEmailError(
        err instanceof Error ? err.message : 'Unable to sync emails for this contact.'
      );
    } finally {
      setSyncingEmails(false);
    }
  };

  const handleConfirmedDirectEmailSend = async () => {
    if (isDemoMode) {
      onRequireAuth?.('Live Email & WhatsApp Outreach');
      return;
    }
    const targetEmail = targetContactForOutreach?.email;
    if (!targetEmail || !emailSubject.trim() || !emailBody.trim()) return;
    setSendingDirectEmail(true);
    setEmailSendNotice(null);
    try {
      let viaLabel = '';
      if (activeSenderAccount) {
        const result = await sendEmailWithSender({
          workspaceId,
          senderId: activeSenderAccount.id,
          to: targetEmail,
          subject: emailSubject.trim(),
          body: emailBody.trim(),
        });
        viaLabel = `${activeSenderAccount.label} (${result.senderEmail})`;
      } else {
        const provider = createEmailProvider(activeEmailProvider);
        await provider.sendEmail({
          to: targetEmail,
          subject: emailSubject.trim(),
          body: emailBody.trim(),
        });
        viaLabel = provider.label;
      }
      await actions.createActivity({
        type: 'Email',
        subject: emailSubject.trim(),
        body: emailBody.trim(),
        status: 'Completed',
        priority: 'Medium',
        dueDate: todayISO(),
        outcome: `Sent via ${viaLabel}`,
        contactId: targetContactForOutreach?.id || deal?.contactId || '',
        contactName: targetContactForOutreach
          ? `${targetContactForOutreach.firstName} ${targetContactForOutreach.lastName}`
          : deal?.contactName || '',
        companyId: company?.id || targetContactForOutreach?.companyId || deal?.companyId || '',
        companyName:
          company?.name || targetContactForOutreach?.companyName || deal?.companyName || '',
        dealId: deal?.id || '',
        dealTitle: deal?.title || '',
      });
      if (targetContactForOutreach && targetContactForOutreach.lastContactedAt !== todayISO()) {
        await actions.updateContact(targetContactForOutreach.id, {
          lastContactedAt: todayISO(),
        });
      }
      setConfirmEmailSend(false);
      setEmailComposerOpen(false);
      setEmailSubject('');
      setEmailBody('');
      setEmailSendNotice(`Sent via ${viaLabel} and logged to timeline.`);
    } catch (err) {
      setEmailSendNotice(
        err instanceof Error ? err.message : 'Unable to send email through active provider.'
      );
    } finally {
      setSendingDirectEmail(false);
    }
  };

  const handleLogSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!composerSubject.trim()) return;
    setSubmittingLog(true);
    try {
      await actions.createActivity({
        type: composerType,
        subject: composerSubject.trim(),
        body: composerBody.trim(),
        status: composerType === 'Task' ? 'Open' : 'Completed',
        priority: 'Medium',
        dueDate: composerDueDate || todayISO(),
        outcome: composerType === 'Task' ? '' : 'Logged in timeline',
        contactId: contact?.id || deal?.contactId || '',
        contactName: contact
          ? `${contact.firstName} ${contact.lastName}`
          : deal?.contactName || '',
        companyId: company?.id || contact?.companyId || deal?.companyId || '',
        companyName: company?.name || contact?.companyName || deal?.companyName || '',
        dealId: deal?.id || '',
        dealTitle: deal?.title || '',
      });
      if (contact && composerType !== 'Task' && contact.lastContactedAt !== todayISO()) {
        await actions.updateContact(contact.id, { lastContactedAt: todayISO() });
      }
      setComposerSubject('');
      setComposerBody('');
    } finally {
      setSubmittingLog(false);
    }
  };

  const handleDealStageClick = async (stageConfig: PipelineStageConfig) => {
    if (!deal || deal.status !== 'Open' || stageConfig.stage === deal.stage) return;
    if (stageConfig.kind === 'lost') {
      setLostPromptStage(stageConfig.stage);
      return;
    }
    await actions.moveDealStage(deal.id, stageConfig.stage);
  };

  const handleConfirmLost = async () => {
    if (!deal || !lostPromptStage) return;
    await actions.moveDealStage(
      deal.id,
      lostPromptStage,
      lostReasonInput.trim() || 'Marked closed lost'
    );
    setLostPromptStage(null);
  };

  const handleDeleteRecord = async () => {
    if (contact) await actions.deleteContact(contact.id);
    if (company) await actions.deleteCompany(company.id);
    if (deal) await actions.deleteDeal(deal.id);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end overflow-hidden" role="dialog" aria-modal="true" aria-label="Record Details">
      <div className="fixed inset-0 bg-black/70" onClick={onClose} aria-hidden="true" />
      <aside
        ref={drawerRef}
        tabIndex={-1}
        aria-label="Record Details Drawer"
        className="relative z-10 w-full max-w-full sm:max-w-2xl bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] h-full border-l border-slate-200 dark:border-[#1E293B] shadow-2xl flex flex-col overflow-hidden outline-none"
      >
        {/* Drawer Header */}
        <div className="px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-[#1E293B] flex items-start justify-between gap-4 shrink-0 bg-white dark:bg-[#0F1623]">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-[#94A3B8]">
              <span>
                {contact ? 'Contact 360°' : company ? 'Company Account 360°' : 'Deal Record 360°'}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Owner: {contact?.ownerName || company?.ownerName || deal?.ownerName}
              </span>
            </div>
            <h2 className="mt-1 text-lg font-bold text-slate-900 dark:text-[#F8FAFC] font-display tracking-[-0.02em] truncate">
              {contact
                ? `${contact.firstName} ${contact.lastName}`
                : company
                  ? company.name
                  : deal?.title}
            </h2>
            <p className="text-sm text-slate-500 dark:text-slate-400 truncate">
              {contact && `${contact.jobTitle || 'No title'}${contact.companyName ? ` at ${contact.companyName}` : ''}`}
              {company && `${company.industry} · ${company.size} employees · ${company.accountType}`}
              {deal && (() => {
                const dCurr = deal.currencyCode || currency;
                return `${formatCurrency(deal.value, dCurr)} · ${deal.stage} (${deal.probability}%)`;
              })()}
            </p>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {!readOnly && ((contact) || (company) || (deal && deal.status === 'Open' && canManageDeals)) && (
              <button
                type="button"
                onClick={() => {
                  if (contact) onEditContact(contact);
                  if (company) onEditCompany(company);
                  if (deal) onEditDeal(deal);
                }}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1.5 cursor-pointer studio-press"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Edit</span>
              </button>
            )}
            {!readOnly &&
              !(deal && !canManageDeals) &&
              (!confirmDelete ? (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  aria-label="Delete record"
                  className="p-1.5 text-slate-400 hover:text-red-600 rounded-lg cursor-pointer studio-press"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleDeleteRecord}
                  className="px-2.5 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg cursor-pointer studio-press"
                >
                  Confirm delete
                </button>
              ))}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close drawer"
              className="p-1.5 text-slate-400 hover:text-slate-900 dark:hover:text-white rounded-lg cursor-pointer studio-press"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Drawer Tab Switcher */}
        <div
          role="tablist"
          aria-label="Record detail sections"
          className="px-5 sm:px-6 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center shrink-0"
        >
          <div className="studio-segmented flex items-center gap-1">
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === 'overview'}
              onClick={() => setDrawerTab('overview')}
              className={`px-3 py-1.5 text-xs font-medium rounded-[6px] transition-colors cursor-pointer studio-press ${
                drawerTab === 'overview'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Overview &amp; Timeline
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={drawerTab === 'files'}
              onClick={() => setDrawerTab('files')}
              className={`px-3 py-1.5 text-xs font-medium rounded-[6px] inline-flex items-center gap-1.5 transition-colors cursor-pointer studio-press ${
                drawerTab === 'files'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              <FolderOpen className="w-3.5 h-3.5" />
              <span>Files</span>
              <span className="font-mono tabular-nums text-slate-400">({linkedFiles.length})</span>
            </button>
          </div>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5">
          {drawerTab === 'files' && (
            <RecordAttachmentsPanel
              entityType={selected.kind}
              entityId={selected.id}
              entityName={currentRecordDisplayName || 'Record'}
              fileLinks={fileLinks}
              actions={actions}
              byosConnectionState={fallbackConnectionState}
              attachmentOrphans={attachmentOrphans}
              currentUid={currentUid}
              isCompanyAdmin={isCompanyAdmin}
              readOnly={readOnly}
              isDemoMode={isDemoMode}
              onNavigateSettings={onNavigateSettings}
              onRequireAuth={onRequireAuth}
            />
          )}

          {drawerTab === 'overview' && (
          <>
          {/* Deal Stage Stepper (Salesforce Path) */}
          {deal && (
            <section className="studio-card-subtle p-4">
              <div className="flex items-center justify-between gap-3 mb-3">
                <span className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                  Sales Path &amp; Outcome
                </span>
                {deal.status !== 'Open' ? (
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant">
                      <Lock className="w-3.5 h-3.5" />
                      <span>Locked ({deal.status === 'Won' ? 'Closed Won' : 'Closed Lost'})</span>
                    </span>
                    {!readOnly && canManageDeals && canReopenDeal({ uid: currentUid, isCompanyAdmin }, deal) && (
                      <button
                        type="button"
                        data-testid="drawer-reopen-deal-button"
                        onClick={() => setPendingReopenDeal(deal)}
                        className="studio-press inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant hover:border-light-primary dark:hover:border-dark-primary rounded-lg cursor-pointer"
                      >
                        <Lock className="w-3 h-3" />
                        <span>Reopen Deal</span>
                      </button>
                    )}
                    {!readOnly && canManageDeals && (
                      <button
                        type="button"
                        onClick={async () => {
                          const newId = await actions.cloneDeal(deal);
                          onSelectRecord({ kind: 'deal', id: newId });
                        }}
                        className="studio-press inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-light-primary dark:text-dark-primary bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low rounded-lg cursor-pointer"
                      >
                        <Copy className="w-3 h-3" />
                        <span>Clone as Renewal</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <span className="text-xs text-[#64748B] dark:text-slate-400">
                    {readOnly || !canManageDeals ? 'Read-only preview' : 'Click any stage to advance deal'}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-1.5">
                {dealStages.map((s) => {
                  const isCurrent = deal.stage === s.stage;
                  const disabled = readOnly || !canManageDeals || deal.status !== 'Open';
                  return (
                    <button
                      key={s.id}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleDealStageClick(s)}
                      className={`studio-press px-2.5 py-2 rounded-lg text-xs font-medium text-left transition-colors border ${
                        isCurrent
                          ? s.kind === 'won'
                            ? 'bg-[#059669] text-white border-[#059669]'
                            : s.kind === 'lost'
                              ? 'bg-[#DC2626] text-white border-[#DC2626]'
                              : 'bg-[#2563EB] text-white border-[#2563EB]'
                          : disabled
                            ? 'bg-white dark:bg-slate-800/60 text-[#94A3B8] dark:text-slate-500 border-[rgba(15,23,42,0.08)] dark:border-slate-800 cursor-not-allowed'
                            : 'bg-white dark:bg-slate-800 text-[#334155] dark:text-slate-200 border-[rgba(15,23,42,0.08)] dark:border-slate-700 hover:border-[#2563EB] dark:hover:border-blue-500 hover:text-[#2563EB] dark:hover:text-blue-400 cursor-pointer'
                      }`}
                    >
                      <div className="truncate">{s.stage}</div>
                      <div
                        className={`text-[11px] font-mono tabular-nums ${
                          isCurrent ? 'text-white/85' : 'text-[#94A3B8] dark:text-slate-400'
                        }`}
                      >
                        {s.defaultProbability}%
                      </div>
                    </button>
                  );
                })}
              </div>

              {Array.isArray(deal.outcomeHistory) && deal.outcomeHistory.length > 0 && (
                <div
                  data-testid="deal-outcome-history"
                  className="mt-3 pt-3 border-t border-light-outline-variant dark:border-dark-outline-variant space-y-1.5"
                >
                  <p className="text-[11px] font-semibold text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    Outcome History ({deal.outcomeHistory.length})
                  </p>
                  <div className="space-y-1 max-h-36 overflow-y-auto pr-1">
                    {[...deal.outcomeHistory].reverse().map((ev) => (
                      <div
                        key={ev.id}
                        className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant flex flex-wrap items-baseline justify-between gap-2"
                      >
                        <span className="min-w-0">
                          <span className="font-medium text-light-on-surface dark:text-dark-on-surface">
                            {ev.action === 'closed'
                              ? ev.outcome === 'Won'
                                ? 'Closed Won'
                                : 'Closed Lost'
                              : `Reopened to ${ev.stage}`}
                          </span>
                          {ev.action === 'closed' && ev.previousOpenStage && (
                            <span> · from {ev.previousOpenStage}</span>
                          )}
                          <span> · {ev.actorName || 'Team Member'}</span>
                          {ev.note && <span> · &ldquo;{ev.note}&rdquo;</span>}
                        </span>
                        <span className="font-mono tabular-nums text-[10px] shrink-0">
                          {new Date(ev.timestamp).toLocaleString()}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {lostPromptStage && (
                <div className="mt-3 p-3 bg-white dark:bg-slate-900 border border-[rgba(15,23,42,0.08)] dark:border-slate-700 rounded-lg flex flex-col sm:flex-row gap-2 items-stretch sm:items-center">
                  <input
                    type="text"
                    placeholder="Reason lost (e.g. timing, budget, competitor)..."
                    maxLength={FIELD_LIMITS.lostReason}
                    value={lostReasonInput}
                    onChange={(e) => setLostReasonInput(e.target.value)}
                    className="studio-input flex-1 h-8 px-2.5 text-xs text-[#0F172A] dark:text-slate-100"
                  />
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setLostPromptStage(null)}
                      className="studio-press px-2.5 py-1.5 text-xs text-[#64748B] dark:text-slate-300 hover:bg-[#F4F7FA] dark:hover:bg-slate-800 rounded-md cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleConfirmLost}
                      className="studio-press px-3 py-1.5 text-xs font-medium text-white bg-[#DC2626] hover:bg-[#B91C1C] rounded-md cursor-pointer"
                    >
                      Confirm {lostPromptStage}
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Properties Grid */}
          <section className="studio-card p-5">
            <h3 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100 mb-4">Record Properties</h3>

            {contact && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Email</span>
                  <a
                    href={`mailto:${contact.email}`}
                    className="mt-0.5 inline-flex items-center gap-1.5 text-[#2563EB] dark:text-blue-400 hover:underline break-all"
                  >
                    <Mail className="w-3.5 h-3.5 shrink-0" />
                    <span>{contact.email}</span>
                  </a>
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Phone</span>
                  <span className="mt-0.5 inline-flex items-center gap-1.5 text-[#0F172A] dark:text-slate-100 font-mono tabular-nums">
                    <Phone className="w-3.5 h-3.5 text-[#94A3B8] dark:text-slate-500 shrink-0" />
                    <span>{contact.phone || '—'}</span>
                  </span>
                </div>
                <div>
                  <label className="block text-xs text-[#64748B] dark:text-slate-400 mb-1">Lifecycle Stage</label>
                  <select
                    disabled={readOnly}
                    value={contact.lifecycleStage}
                    onChange={(e) => {
                      const nextStage = e.target.value as Contact['lifecycleStage'];
                      if (nextStage === contact.lifecycleStage) return;
                      void actions.updateContact(contact.id, { lifecycleStage: nextStage });
                    }}
                    className="studio-input w-full h-8 px-2.5 text-xs text-[#0F172A] dark:text-slate-100 disabled:bg-[#F1F5F9] dark:disabled:bg-slate-800/60 disabled:text-[#64748B] dark:disabled:text-slate-400"
                  >
                    {LIFECYCLE_STAGES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-[#64748B] dark:text-slate-400 mb-1">Lead Status</label>
                  <select
                    disabled={readOnly}
                    value={contact.leadStatus}
                    onChange={(e) => {
                      const nextStatus = e.target.value as Contact['leadStatus'];
                      if (nextStatus === contact.leadStatus) return;
                      void actions.updateContact(contact.id, { leadStatus: nextStatus });
                    }}
                    className="studio-input w-full h-8 px-2.5 text-xs text-[#0F172A] dark:text-slate-100 disabled:bg-[#F1F5F9] dark:disabled:bg-slate-800/60 disabled:text-[#64748B] dark:disabled:text-slate-400"
                  >
                    {LEAD_STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs text-[#64748B] dark:text-slate-400 mb-1.5">
                    Lead Score Breakdown
                  </label>
                  <LeadScoreBreakdownCard
                    contact={contact}
                    readOnly={readOnly}
                    compact
                    recalculating={recalculatingScore}
                    onRecalculate={async () => {
                      setRecalculatingScore(true);
                      try {
                        await actions.recalculateContactLeadScore(contact.id);
                      } finally {
                        setRecalculatingScore(false);
                      }
                    }}
                  />
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Company</span>
                  {contact.companyId ? (
                    <button
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'company', id: contact.companyId })}
                      className="mt-1 inline-flex items-center gap-1.5 text-sm font-medium text-[#2563EB] dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      <Building2 className="w-3.5 h-3.5" />
                      <span>{contact.companyName}</span>
                    </button>
                  ) : (
                    <span className="mt-1 block text-[#94A3B8] dark:text-slate-500">—</span>
                  )}
                </div>
                <div className="sm:col-span-2 pt-2 border-t border-[rgba(15,23,42,0.06)] dark:border-slate-800 flex flex-wrap items-center gap-2 text-xs text-[#64748B] dark:text-slate-400">
                  <span>Source: {contact.source}</span>
                  <span aria-hidden="true">·</span>
                  <span>Last contacted: {formatShortDate(contact.lastContactedAt)}</span>
                  {contact.tags.length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Tags: {contact.tags.join(', ')}</span>
                    </>
                  )}
                </div>
                {contact.notes && (
                  <div className="sm:col-span-2 text-xs text-[#334155] dark:text-slate-300 studio-card-subtle p-3">
                    {contact.notes}
                  </div>
                )}
              </div>
            )}

            {company && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Website</span>
                  <span className="mt-0.5 block text-[#0F172A] dark:text-slate-100">{company.domain || '—'}</span>
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Phone</span>
                  <span className="mt-0.5 block text-[#0F172A] dark:text-slate-100 font-mono tabular-nums">
                    {company.phone || '—'}
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Annual Revenue</span>
                  <span className="mt-0.5 block text-[#0F172A] dark:text-slate-100 font-semibold font-mono tabular-nums">
                    {formatCurrency(company.annualRevenue, currency)}
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Location</span>
                  <span className="mt-0.5 block text-[#0F172A] dark:text-slate-100">
                    {[company.city, company.country].filter(Boolean).join(', ') || '—'}
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Open Pipeline Value</span>
                  <span className="mt-0.5 block text-[#2563EB] dark:text-blue-400 font-semibold font-mono tabular-nums">
                    {formatCurrency(
                      relatedDeals
                        .filter((d) => d.status === 'Open')
                        .reduce(
                          (sum, d) =>
                            sum +
                            convertToBaseCurrency(
                              d.value,
                              d.currencyCode,
                              d.exchangeRateSnapshot,
                              currency
                            ).baseAmount,
                          0
                        ),
                      currency
                    )}
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Total Won Value</span>
                  <span className="mt-0.5 block text-[#059669] dark:text-emerald-400 font-semibold font-mono tabular-nums">
                    {formatCurrency(
                      relatedDeals
                        .filter((d) => d.status === 'Won')
                        .reduce(
                          (sum, d) =>
                            sum +
                            convertToBaseCurrency(
                              d.value,
                              d.currencyCode,
                              d.exchangeRateSnapshot,
                              currency
                            ).baseAmount,
                          0
                        ),
                      currency
                    )}
                  </span>
                </div>
                {company.notes && (
                  <div className="sm:col-span-2 text-xs text-[#334155] dark:text-slate-300 studio-card-subtle p-3">
                    {company.notes}
                  </div>
                )}
              </div>
            )}

            {deal && (() => {
              const dealCurr = deal.currencyCode || currency;
              const conv = convertToBaseCurrency(
                deal.value,
                dealCurr,
                deal.exchangeRateSnapshot,
                currency
              );
              const weightedVal = roundCurrencyAmount(
                (deal.value * deal.probability) / 100,
                dealCurr
              );
              return (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">
                    Deal Value ({dealCurr})
                  </span>
                  <span className="mt-0.5 block text-base font-bold text-[#0F172A] dark:text-slate-100 font-mono tabular-nums">
                    {formatCurrency(deal.value, dealCurr)}
                  </span>
                  {(conv.convertedFromForeign || conv.isLegacyBase) && (
                    <span className="mt-0.5 block text-[11px] font-mono tabular-nums text-[#64748B] dark:text-slate-400">
                      ≈ {formatCurrency(conv.baseAmount, conv.snapshotBaseCurrency || currency)}
                      {deal.exchangeRateSnapshot
                        ? ` (1 ${dealCurr} = ${deal.exchangeRateSnapshot.rateToBase} ${deal.exchangeRateSnapshot.baseCurrency})`
                        : ''}
                      {conv.isLegacyBase ? ' · Legacy Base' : ''}
                    </span>
                  )}
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Weighted Forecast</span>
                  <span className="mt-0.5 block text-base font-semibold text-[#2563EB] dark:text-blue-400 font-mono tabular-nums">
                    {formatCurrency(weightedVal, dealCurr)}
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Company</span>
                  {deal.companyId ? (
                    <button
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'company', id: deal.companyId })}
                      className="mt-0.5 inline-flex items-center gap-1.5 text-[#2563EB] dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      <Building2 className="w-3.5 h-3.5" />
                      <span>{deal.companyName}</span>
                    </button>
                  ) : (
                    <span className="mt-0.5 block text-[#94A3B8] dark:text-slate-500">—</span>
                  )}
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Primary Contact</span>
                  {deal.contactId ? (
                    <button
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'contact', id: deal.contactId })}
                      className="mt-0.5 inline-flex items-center gap-1.5 text-[#2563EB] dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      <User className="w-3.5 h-3.5" />
                      <span>{deal.contactName}</span>
                    </button>
                  ) : (
                    <span className="mt-0.5 block text-[#94A3B8] dark:text-slate-500">—</span>
                  )}
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Expected Close Date</span>
                  <span className="mt-0.5 inline-flex items-center gap-1.5 text-[#0F172A] dark:text-slate-100 font-mono tabular-nums">
                    <Calendar className="w-3.5 h-3.5 text-[#94A3B8] dark:text-slate-500" />
                    <span>{formatShortDate(deal.expectedCloseDate)}</span>
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-[#64748B] dark:text-slate-400">Priority &amp; Source</span>
                  <span className="mt-0.5 block text-[#0F172A] dark:text-slate-100">
                    {deal.priority} priority · {deal.source}
                  </span>
                </div>
                {deal.lostReason && (
                  <div className="sm:col-span-2 text-xs text-[#DC2626] dark:text-rose-300 bg-[#FEF2F2] dark:bg-rose-950/50 p-3 rounded-lg border border-[#FCA5A5]/40 dark:border-rose-800">
                    Lost Reason: {deal.lostReason}
                  </div>
                )}
                {deal.notes && (
                  <div className="sm:col-span-2 text-xs text-[#334155] dark:text-slate-300 studio-card-subtle p-3">
                    {deal.notes}
                  </div>
                )}
              </div>
              );
            })()}

            {/* Dynamic Custom Properties (editable inline when unlocked) */}
            {entityFields.length > 0 && (
              <div className="mt-4 pt-4 border-t border-[rgba(15,23,42,0.06)] dark:border-slate-800">
                <p className="text-xs font-semibold text-[#0F172A] dark:text-slate-100 mb-3">Custom Properties</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                  {entityFields.map((field) => {
                    const val = currentCustomValues[field.id] || '';
                    const isReadOnly = readOnly || Boolean(deal && (deal.status !== 'Open' || !canManageDeals));
                    return (
                      <div key={field.id}>
                        <label className="block text-xs text-[#64748B] dark:text-slate-400 mb-1">{field.label}</label>
                        {field.type === 'select' ? (
                          <select
                            disabled={isReadOnly}
                            value={val}
                            onChange={(e) => handleCustomFieldChange(field.id, e.target.value)}
                            className="studio-input w-full h-8 px-2.5 text-xs text-[#0F172A] dark:text-slate-100 disabled:bg-[#F1F5F9] dark:disabled:bg-slate-800/60"
                          >
                            <option value="">Not set</option>
                            {field.options.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type={
                              field.type === 'number' || field.type === 'currency'
                                ? 'number'
                                : field.type === 'date'
                                  ? 'date'
                                  : field.type === 'email'
                                    ? 'email'
                                    : field.type === 'phone'
                                      ? 'tel'
                                      : 'text'
                            }
                            step={field.type === 'currency' ? getCurrencyStep(currency) : undefined}
                            min={field.type === 'currency' ? '0' : undefined}
                            disabled={isReadOnly}
                            value={
                              field.type === 'date'
                                ? normalizeDateInputValue(val)
                                : val
                            }
                            placeholder={
                              field.type === 'currency'
                                ? `${getCurrencyPlaceholder(currency)} (${currency})`
                                : field.type === 'email'
                                  ? 'name@company.com'
                                  : field.type === 'phone'
                                    ? '+1 555-0100'
                                    : '—'
                            }
                            onChange={(e) => handleCustomFieldChange(field.id, e.target.value)}
                            className={`studio-input w-full h-8 px-2.5 text-xs text-[#0F172A] dark:text-slate-100 disabled:bg-[#F1F5F9] dark:disabled:bg-slate-800/60 ${
                              field.type === 'number' ||
                              field.type === 'currency' ||
                              field.type === 'date' ||
                              field.type === 'phone'
                                ? 'font-mono tabular-nums'
                                : ''
                            }`}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </section>

          {/* Team Collaboration (Share Co-Access & Ownership Transfer) */}
          {(contact || deal) && (() => {
            const activeRecord = contact || deal!;
            const recordPayload = activeRecord as unknown as Record<string, unknown>;
            const recordCollaborators = activeRecord.collaborators || [];
            const recordShares = teamShares.filter(
              (s) => s.entityType === selected.kind && s.entityId === activeRecord.id
            );
            const recordTransfers = ownershipTransfers.filter(
              (t) => t.entityType === selected.kind && t.entityId === activeRecord.id
            );
            const candidateMembers = teamDirectoryMembers.filter(
              (m) => m.status === 'active' && m.uid !== currentUid && m.uid !== activeRecord.ownerId
            );
            const staffShareCandidates = candidateMembers.filter(
              (m) => m.systemRole === 'company_staff'
            );
            const shareTargets = staffShareCandidates.length > 0 ? staffShareCandidates : candidateMembers;
            const transferTargets = teamDirectoryMembers.filter(
              (m) => m.status === 'active' && m.uid !== currentUid
            );
            const activeTargetUid =
              collabRecipientUid ||
              (isCompanyAdmin ? shareTargets[0]?.uid : transferTargets[0]?.uid) ||
              '';

            return (
              <section
                data-testid="drawer-collaboration-section"
                className="studio-card p-5 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <UsersRound className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      Team Collaboration · Share &amp; Transfer
                    </h3>
                  </div>
                  <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                    Owner: {activeRecord.ownerName || 'Workspace Owner'}
                  </span>
                </div>

                {recordCollaborators.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 mr-1">
                      Shared access:
                    </span>
                    {recordCollaborators.map((collab) => (
                      <span
                        key={collab.uid}
                        className="px-2 py-0.5 text-[11px] font-medium rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800"
                      >
                        {collab.displayName || collab.email} · {collab.permission === 'view' ? 'View only' : 'Can edit'}
                      </span>
                    ))}
                  </div>
                )}

                {collabNotice && (
                  <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs text-emerald-800 dark:text-emerald-300">
                    {collabNotice}
                  </div>
                )}

                {collabError && (
                  <div className="p-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300">
                    {collabError}
                  </div>
                )}

                {!readOnly && (shareTargets.length > 0 || transferTargets.length > 0) && (
                  <div className="p-3 studio-card-subtle space-y-2">
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                      <select
                        aria-label="Select teammate for share or transfer"
                        value={activeTargetUid}
                        onChange={(e) => setCollabRecipientUid(e.target.value)}
                        className="studio-input flex-1 h-8 px-2.5 text-xs"
                      >
                        {(transferTargets.length > 0 ? transferTargets : shareTargets).map((m) => (
                          <option key={m.uid} value={m.uid}>
                            {m.displayName || m.email} ({m.systemRole === 'company_admin' ? 'Admin' : 'Staff'})
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Access level when granting access"
                        value={collabPermission}
                        onChange={(e) => setCollabPermission(e.target.value === 'view' ? 'view' : 'edit')}
                        className="studio-input h-8 px-2 text-xs sm:w-28"
                      >
                        <option value="view">View only</option>
                        <option value="edit">Can edit</option>
                      </select>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Grant Access keeps the current owner. Transfer Owner reassigns ownership and keeps the previous owner View only.
                      </p>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={Boolean(collabBusy) || !activeTargetUid || !canShareRecords}
                          title={
                            !canShareRecords
                              ? 'Your custom role does not allow sharing records.'
                              : undefined
                          }
                          onClick={async () => {
                            if (!activeTargetUid || !canShareRecords) return;
                            setCollabBusy('share');
                            setCollabError(null);
                            setCollabNotice(null);
                            try {
                              await actions.createTeamShare({
                                entityType: selected.kind,
                                entityId: activeRecord.id,
                                entityLabel: currentRecordDisplayName,
                                scope: 'selected',
                                permission: collabPermission,
                                recipientUids: [activeTargetUid],
                                recordPayload,
                              });
                              setCollabNotice(
                                `Grant Access request sent (${collabPermission === 'view' ? 'View only' : 'Can edit'}). Ownership unchanged.`
                              );
                            } catch (err) {
                              setCollabError(err instanceof Error ? err.message : 'Unable to grant access.');
                            } finally {
                              setCollabBusy(null);
                            }
                          }}
                          className="studio-press h-8 px-2.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Share2 className="w-3 h-3" />
                          <span>{collabBusy === 'share' ? 'Granting...' : 'Grant Access'}</span>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(collabBusy) || !activeTargetUid || !canTransferRecords}
                          title={
                            !canTransferRecords
                              ? 'Your custom role does not allow transferring record ownership.'
                              : undefined
                          }
                          onClick={async () => {
                            if (!activeTargetUid || !canTransferRecords) return;
                            setCollabBusy('transfer');
                            setCollabError(null);
                            setCollabNotice(null);
                            try {
                              await actions.initiateOwnershipTransfer({
                                entityType: selected.kind,
                                entityId: activeRecord.id,
                                entityLabel: currentRecordDisplayName,
                                newOwnerUid: activeTargetUid,
                                recordPayload,
                              });
                              setCollabNotice(
                                'Ownership transfer pending recipient acceptance. Previous owner will keep View only access.'
                              );
                            } catch (err) {
                              setCollabError(err instanceof Error ? err.message : 'Unable to stage transfer.');
                            } finally {
                              setCollabBusy(null);
                            }
                          }}
                          className="studio-press h-8 px-2.5 text-xs font-medium text-slate-800 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg inline-flex items-center gap-1 cursor-pointer"
                        >
                          <ArrowRightLeft className="w-3 h-3" />
                          <span>{collabBusy === 'transfer' ? 'Staging...' : 'Transfer Owner'}</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {(recordShares.length > 0 || recordTransfers.length > 0) && (
                  <div className="divide-y divide-slate-200/70 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg">
                    {recordShares.map((sh) => {
                      const targetMember = teamDirectoryMembers.find((m) => m.uid === sh.recipientUid);
                      const senderMember = teamDirectoryMembers.find((m) => m.uid === sh.senderUid);
                      const recipientName = targetMember?.displayName || sh.recipientEmail;
                      const isPending = sh.status === 'pending';
                      const isAccepted = sh.status === 'accepted';
                      const isRecipient = isDemoMode || currentUid === sh.recipientUid;
                      const canManageShare = isDemoMode || isCompanyAdmin || currentUid === sh.senderUid;
                      return (
                        <div key={sh.id} className="p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <span className="font-semibold text-slate-900 dark:text-slate-100">
                              Access → {recipientName}
                            </span>
                            <span className="text-slate-400 mx-1.5">·</span>
                            <span className="text-slate-500 dark:text-slate-400">
                              from {senderMember?.displayName || sh.senderEmail}
                            </span>
                            <span
                              className={`ml-2 px-1.5 py-0.5 text-[10px] font-medium rounded ${
                                isAccepted
                                  ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                                  : isPending
                                    ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                              }`}
                            >
                              {sh.status}
                            </span>
                            <span className="ml-1.5 px-1.5 py-0.5 text-[10px] font-medium rounded border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                              {sh.permission === 'view' ? 'View only' : 'Can edit'}
                            </span>
                          </div>
                          {!readOnly && (isPending || isAccepted) && (
                            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                              {isPending && isRecipient && (
                                <>
                                  <button
                                    type="button"
                                    disabled={collabBusy === sh.id || !canAcceptAssignments}
                                    title={
                                      !canAcceptAssignments
                                        ? 'Your custom role does not allow accepting shared assignments.'
                                        : undefined
                                    }
                                    onClick={async () => {
                                      if (!canAcceptAssignments) return;
                                      setCollabBusy(sh.id);
                                      setCollabError(null);
                                      try {
                                        await actions.actOnTeamShare(sh.id, 'accept');
                                        setCollabNotice('Access accepted — record is now visible in your Contacts & Leads.');
                                      } catch (err) {
                                        setCollabError(err instanceof Error ? err.message : 'Accept failed.');
                                      } finally {
                                        setCollabBusy(null);
                                      }
                                    }}
                                    className="px-2 py-1 text-[11px] font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed rounded cursor-pointer"
                                  >
                                    Accept
                                  </button>
                                  <button
                                    type="button"
                                    disabled={collabBusy === sh.id}
                                    onClick={async () => {
                                      setCollabBusy(sh.id);
                                      setCollabError(null);
                                      try {
                                        await actions.actOnTeamShare(sh.id, 'reject');
                                        setCollabNotice('Access request declined.');
                                      } catch (err) {
                                        setCollabError(err instanceof Error ? err.message : 'Decline failed.');
                                      } finally {
                                        setCollabBusy(null);
                                      }
                                    }}
                                    className="px-2 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 rounded cursor-pointer"
                                  >
                                    Decline
                                  </button>
                                </>
                              )}
                              {isPending && !isRecipient && (
                                <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
                                  Pending {recipientName}
                                </span>
                              )}
                              {canManageShare && (
                                <>
                                  <select
                                    aria-label={`Change access level for ${recipientName}`}
                                    disabled={collabBusy === sh.id}
                                    value={sh.permission === 'view' ? 'view' : 'edit'}
                                    onChange={async (e) => {
                                      const nextPerm = e.target.value === 'view' ? 'view' : 'edit';
                                      setCollabBusy(sh.id);
                                      setCollabError(null);
                                      try {
                                        await actions.actOnTeamShare(sh.id, 'update_permission', nextPerm);
                                        setCollabNotice(
                                          `Updated access to ${nextPerm === 'view' ? 'View only' : 'Can edit'}. Ownership unchanged.`
                                        );
                                      } catch (err) {
                                        setCollabError(err instanceof Error ? err.message : 'Update failed.');
                                      } finally {
                                        setCollabBusy(null);
                                      }
                                    }}
                                    className="h-6 px-1.5 text-[10px] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded cursor-pointer"
                                  >
                                    <option value="view">View only</option>
                                    <option value="edit">Can edit</option>
                                  </select>
                                  <button
                                    type="button"
                                    disabled={collabBusy === sh.id}
                                    onClick={async () => {
                                      setCollabBusy(sh.id);
                                      setCollabError(null);
                                      try {
                                        await actions.actOnTeamShare(sh.id, 'revoke');
                                        setCollabNotice('Access revoked. Ownership unchanged.');
                                      } catch (err) {
                                        setCollabError(err instanceof Error ? err.message : 'Revoke failed.');
                                      } finally {
                                        setCollabBusy(null);
                                      }
                                    }}
                                    className="px-2 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 rounded cursor-pointer"
                                  >
                                    Revoke Access
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {recordTransfers.map((xf) => {
                      const fromMember = teamDirectoryMembers.find((m) => m.uid === xf.previousOwnerUid);
                      const toMember = teamDirectoryMembers.find((m) => m.uid === xf.newOwnerUid);
                      const recipientName = toMember?.displayName || xf.newOwnerEmail;
                      const isPending =
                        xf.status === 'staged' ||
                        xf.status === 'initiated' ||
                        xf.status === 'awaiting_destination_ack' ||
                        xf.status === 'destination_verified';
                      const isRecipient = isDemoMode || currentUid === xf.newOwnerUid;
                      const isSender = currentUid === xf.previousOwnerUid;
                      const storageReady =
                        isDemoMode ||
                        fallbackConnectionState.mode === 'demo' ||
                        fallbackConnectionState.mode === 'cloud-brokered' ||
                        fallbackConnectionState.mode === 'cloud-direct' ||
                        fallbackConnectionState.mode === 'local-folder';
                      return (
                        <div key={xf.id} className="p-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <span className="font-semibold text-slate-900 dark:text-slate-100">
                              Transfer: {fromMember?.displayName || fromMember?.email || xf.previousOwnerUid} →{' '}
                              {recipientName}
                            </span>
                            <span
                              className={`ml-2 px-1.5 py-0.5 text-[10px] font-medium rounded ${
                                xf.status === 'completed'
                                  ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                                  : isPending
                                    ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
                              }`}
                            >
                              {xf.status === 'staged' || xf.status === 'initiated' || xf.status === 'awaiting_destination_ack'
                                ? 'Pending Acceptance'
                                : xf.status === 'destination_verified'
                                  ? 'Verified · Ready'
                                  : xf.status === 'completed'
                                    ? 'Transferred (Prev. Owner: View only)'
                                    : xf.status}
                            </span>
                            {isPending && isRecipient && !storageReady && (
                              <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-1">
                                Connect your CRM storage before accepting this Lead.
                              </p>
                            )}
                          </div>
                          {!readOnly && isPending && (
                            isRecipient ? (
                              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  disabled={collabBusy === xf.id || !storageReady || !canAcceptAssignments}
                                  title={
                                    !canAcceptAssignments
                                      ? 'Your custom role does not allow accepting transferred assignments.'
                                      : !storageReady
                                        ? 'Connect your CRM storage before accepting this Lead.'
                                        : undefined
                                  }
                                  onClick={async () => {
                                    if (!canAcceptAssignments) return;
                                    setCollabBusy(xf.id);
                                    setCollabError(null);
                                    try {
                                      const pulled = await actions.pullAndVerifyTransfer(xf.id);
                                      await actions.commitOwnershipTransfer(
                                        xf.id,
                                        pulled.computedSha256,
                                        undefined,
                                        {
                                          operationId: pulled.transfer.operationId,
                                          recordPayload: pulled.payload,
                                        }
                                      );
                                      setCollabNotice(
                                        'Transfer accepted. Ownership reassigned and previous owner keeps View only access.'
                                      );
                                    } catch (err) {
                                      setCollabError(err instanceof Error ? err.message : 'Unable to accept transfer.');
                                    } finally {
                                      setCollabBusy(null);
                                    }
                                  }}
                                  className="px-2 py-1 text-[11px] font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed rounded cursor-pointer"
                                >
                                  Accept
                                </button>
                                {!storageReady && onNavigateSettings && (
                                  <button
                                    type="button"
                                    onClick={onNavigateSettings}
                                    className="px-2 py-1 text-[11px] font-semibold text-white bg-amber-600 hover:bg-amber-700 rounded cursor-pointer"
                                  >
                                    Connect Storage
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={collabBusy === xf.id}
                                  onClick={async () => {
                                    setCollabBusy(xf.id);
                                    setCollabError(null);
                                    try {
                                      await actions.cancelOwnershipTransfer(xf.id);
                                      setCollabNotice('Ownership transfer declined/cancelled.');
                                    } catch (err) {
                                      setCollabError(err instanceof Error ? err.message : 'Unable to decline transfer.');
                                    } finally {
                                      setCollabBusy(null);
                                    }
                                  }}
                                  className="px-2 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 rounded cursor-pointer"
                                >
                                  Decline
                                </button>
                              </div>
                            ) : (
                              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800">
                                  Pending acceptance by {recipientName}
                                </span>
                                {isSender && (
                                  <button
                                    type="button"
                                    disabled={collabBusy === xf.id}
                                    onClick={async () => {
                                      setCollabBusy(xf.id);
                                      setCollabError(null);
                                      try {
                                        await actions.cancelOwnershipTransfer(xf.id);
                                        setCollabNotice('Transfer request cancelled.');
                                      } catch (err) {
                                        setCollabError(err instanceof Error ? err.message : 'Cancel failed.');
                                      } finally {
                                        setCollabBusy(null);
                                      }
                                    }}
                                    className="px-2 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 rounded cursor-pointer"
                                  >
                                    Cancel Request
                                  </button>
                                )}
                              </div>
                            )
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })()}

          {/* Associated Contacts (on Company view) */}
          {company && (
            <section className="studio-card p-5">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                  Associated Contacts ({relatedContacts.length})
                </h3>
              </div>
              {relatedContacts.length === 0 ? (
                <p className="text-xs text-[#64748B] dark:text-slate-400">No contacts linked to this company yet.</p>
              ) : (
                <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-slate-800">
                  {relatedContacts.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'contact', id: c.id })}
                      className="studio-press w-full py-2.5 flex items-center justify-between gap-3 text-left hover:bg-[#F4F7FA] dark:hover:bg-slate-800/60 px-2 rounded-lg cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-7 h-7 rounded-md bg-[#F4F7FA] dark:bg-slate-800 border border-[rgba(15,23,42,0.08)] dark:border-slate-700 flex items-center justify-center text-xs font-semibold text-[#0F172A] dark:text-slate-100 shrink-0">
                          {getInitials(`${c.firstName} ${c.lastName}`)}
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-[#0F172A] dark:text-slate-100 truncate">
                            {c.firstName} {c.lastName}
                          </p>
                          <p className="text-xs text-[#64748B] dark:text-slate-400 truncate">
                            {c.jobTitle || c.email}
                          </p>
                        </div>
                      </div>
                      <span className="text-xs text-[#64748B] dark:text-slate-400 shrink-0">
                        {c.lifecycleStage} ·{' '}
                        <span className="font-mono tabular-nums">
                          {(() => {
                            const d = resolveContactLeadScoreDisplay(c);
                            return d.mode === 'insufficient_data'
                              ? 'Not enough data'
                              : `${d.totalScore} ${d.classification}`;
                          })()}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Associated Deals (on Contact & Company views) */}
          {(contact || company) && (
            <section className="studio-card p-5">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                  Associated Deals ({relatedDeals.length})
                </h3>
                {!readOnly && canManageDeals && (
                  <button
                    type="button"
                    onClick={() =>
                      onNewDealForContext({
                        contactId: contact?.id,
                        companyId: company?.id || contact?.companyId,
                      })
                    }
                    className="studio-press inline-flex items-center gap-1 text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:text-[#1D4ED8] dark:hover:text-blue-300 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Deal</span>
                  </button>
                )}
              </div>
              {relatedDeals.length === 0 ? (
                <p className="text-xs text-[#64748B] dark:text-slate-400">No deals linked yet.</p>
              ) : (
                <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-slate-800">
                  {relatedDeals.map((d) => {
                    const dCurr = d.currencyCode || currency;
                    const dConv = convertToBaseCurrency(
                      d.value,
                      dCurr,
                      d.exchangeRateSnapshot,
                      currency
                    );
                    return (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'deal', id: d.id })}
                      className="studio-press w-full py-2.5 flex items-center justify-between gap-3 text-left hover:bg-[#F4F7FA] dark:hover:bg-slate-800/60 px-2 rounded-lg cursor-pointer"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-[#0F172A] dark:text-slate-100 truncate">{d.title}</p>
                        <p className="text-xs text-[#64748B] dark:text-slate-400">
                          {d.stage} · Close {formatShortDate(d.expectedCloseDate)}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <span className="block text-sm font-semibold font-mono tabular-nums text-[#0F172A] dark:text-slate-100">
                          {formatCurrency(d.value, dCurr)}
                        </span>
                        {(dConv.convertedFromForeign || dConv.isLegacyBase) && (
                          <span className="block text-[11px] font-mono tabular-nums text-[#64748B] dark:text-slate-400">
                            ≈ {formatCurrency(dConv.baseAmount, dConv.snapshotBaseCurrency || currency)}
                            {dConv.isLegacyBase ? ' (Legacy)' : ''}
                          </span>
                        )}
                      </div>
                    </button>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Quotes & Invoices Section (on Deal, Contact, or Company) */}
          <section className="studio-card p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100 flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-[#64748B] dark:text-slate-400" />
                <span>Quotes &amp; Invoices ({relatedQuotes.length})</span>
              </h3>
              {!readOnly && deal && onCreateQuoteForDeal && (
                <button
                  type="button"
                  onClick={() => {
                    onCreateQuoteForDeal(deal.id);
                    onClose();
                  }}
                  className="studio-press inline-flex items-center gap-1 text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:text-[#1D4ED8] dark:hover:text-blue-300 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Create Quote from Deal</span>
                </button>
              )}
            </div>
            {relatedQuotes.length === 0 ? (
              <p className="text-xs text-[#64748B] dark:text-slate-400">No quotes or invoices linked to this record yet.</p>
            ) : (
              <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-slate-800">
                {relatedQuotes.map((q) => {
                  const qCurr = q.currencyCode || currency;
                  const qConv = convertToBaseCurrency(
                    q.total,
                    qCurr,
                    q.exchangeRateSnapshot,
                    currency
                  );
                  return (
                  <div key={q.id} className="py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-[#0F172A] dark:text-slate-100 truncate">
                        {q.number} · {q.title}
                      </p>
                      <p className="text-xs text-[#64748B] dark:text-slate-400">
                        {q.kind} ·{' '}
                        <span
                          className={
                            q.status === 'Paid'
                              ? 'text-[#059669] dark:text-emerald-400 font-medium'
                              : q.status === 'Overdue'
                                ? 'text-[#DC2626] dark:text-rose-400 font-medium'
                                : 'text-[#64748B] dark:text-slate-400'
                          }
                        >
                          {q.status}
                        </span>{' '}
                        · Due {formatShortDate(q.dueDate)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <div className="text-right">
                        <span className="block text-xs font-mono tabular-nums font-semibold text-[#0F172A] dark:text-slate-100">
                          {formatCurrency(q.total, qCurr)}
                        </span>
                        {(qConv.convertedFromForeign || qConv.isLegacyBase) && (
                          <span className="block text-[10px] font-mono tabular-nums text-[#64748B] dark:text-slate-400">
                            ≈ {formatCurrency(qConv.baseAmount, qConv.snapshotBaseCurrency || currency)}
                            {qConv.isLegacyBase ? ' (Legacy)' : ''}
                          </span>
                        )}
                      </div>
                      {!readOnly && q.kind === 'Quote' && q.status !== 'Paid' && (
                        <button
                          type="button"
                          onClick={() => actions.convertQuoteToInvoice(q.id)}
                          className="studio-press px-2 py-1 text-[11px] font-medium text-[#2563EB] dark:text-blue-300 dark:bg-slate-800 border border-[#BFDBFE] dark:border-blue-700/70 hover:bg-[#EFF6FF] dark:hover:bg-slate-700 rounded-md cursor-pointer"
                        >
                          To Invoice
                        </button>
                      )}
                      {!readOnly && q.status !== 'Paid' && (
                        <button
                          type="button"
                          onClick={() => actions.updateQuoteStatus(q.id, 'Paid')}
                          className="studio-press px-2 py-1 text-[11px] font-medium text-[#059669] dark:text-emerald-300 dark:bg-slate-800 border border-[#A7F3D0] dark:border-emerald-700/70 hover:bg-[#ECFDF5] dark:hover:bg-slate-700 rounded-md cursor-pointer"
                        >
                          Mark Paid
                        </button>
                      )}
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Historical Deal Intelligence (0-credit deterministic stats, Entry Point 2) */}
          {deal && (
            <HistoricalDealIntelligencePanel
              compact
              target={{
                id: deal.id,
                title: deal.title,
                pipelineId: deal.pipelineId,
                companyId: deal.companyId,
                currencyCode: deal.currencyCode,
                value: deal.value,
                source: deal.source,
                ownerId: deal.ownerId,
              }}
              deals={deals}
              companies={companies}
              defaultCurrency={currency}
              accessContext={
                accessContext || {
                  uid: currentUid,
                  email: null,
                  emailVerified: false,
                  systemRole: isCompanyAdmin ? 'company_admin' : 'company_staff',
                  companyId: null,
                  isMasterAdmin: false,
                  isAdminStaff: false,
                  isCompanyAdmin,
                  isCompanyStaff: !isCompanyAdmin,
                }
              }
              staffVisibilityMode={staffVisibilityMode}
              onConfirmSuggestedAction={
                readOnly
                  ? undefined
                  : (label, detail) => {
                      void actions.createActivity({
                        type: 'Task',
                        subject: label.slice(0, 160),
                        body: detail,
                        status: 'Open',
                        priority: 'Medium',
                        dueDate: todayISO(),
                        outcome: '',
                        contactId: deal.contactId || '',
                        contactName: deal.contactName || '',
                        companyId: deal.companyId || '',
                        companyName: deal.companyName || '',
                        dealId: deal.id,
                        dealTitle: deal.title,
                      });
                    }
              }
            />
          )}
          {deal && onOpenVeyloAi && (
            <div className="flex justify-end -mt-2">
              <button
                type="button"
                onClick={onOpenVeyloAi}
                className="text-[11px] font-medium text-[#2563EB] dark:text-[#93C5FD] hover:underline cursor-pointer"
              >
                Open full analysis in Veylo AI Workspace →
              </button>
            </div>
          )}

          {/* AI Deal Coach & Quick Outreach Drafter */}
          {!readOnly && (
          <section className="studio-card-subtle p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-blue-400" />
                <h3 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                  AI Deal Copilot &amp; Outreach
                </h3>
              </div>
              {deal && (
                <button
                  type="button"
                  disabled={coachLoading || (!isDemoMode && effectiveDrawerAiLocked)}
                  onClick={handleRunDealCoach}
                  className="studio-press px-3 py-1.5 text-xs font-medium text-[#0F172A] dark:text-slate-100 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.08)] dark:border-slate-700 hover:border-[#2563EB] dark:hover:border-blue-500 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {!isDemoMode && effectiveDrawerAiLocked ? (
                    <Lock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5 text-[#2563EB] dark:text-blue-400" />
                  )}
                  <span>
                    {!isDemoMode && effectiveDrawerAiLocked
                      ? 'Veylo AI Locked'
                      : coachLoading
                        ? 'Analyzing Deal...'
                        : isDemoMode
                          ? 'Preview Sample AI Coach'
                          : 'AI Deal Coach'}
                  </span>
                </button>
              )}
            </div>

            {isDemoMode ? (
              <div className="p-2.5 bg-[#EFF6FF] dark:bg-blue-950/50 border border-[#BFDBFE] dark:border-blue-800 rounded-lg text-xs text-[#1E40AF] dark:text-blue-200 flex flex-wrap items-center justify-between gap-2">
                <span>
                  <strong>Sample AI Demo Mode:</strong> Preview sample AI coaching &amp; outreach drafts before signing in.
                </span>
                <button
                  type="button"
                  onClick={() => onRequireAuth?.('Veylo AI Copilot')}
                  className="font-semibold underline text-[#2563EB] dark:text-blue-300 hover:text-[#1D4ED8] dark:hover:text-blue-100 cursor-pointer"
                >
                  Sign up to unlock Veylo AI
                </button>
              </div>
            ) : aiDisabledByOptIn ? (
              <div className="p-2.5 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg text-xs text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2">
                <span>AI access is disabled for your account by your Company Admin. Your CRM access and wallet credits remain intact.</span>
              </div>
            ) : null}

            {aiJobProgress && (
              <AiProgressPanel status={aiJobProgress} taskLabel="Veylo AI" compact />
            )}

            {coachError && (
              <div className="p-2.5 bg-[#FEF2F2] dark:bg-rose-950/50 border border-[#FCA5A5]/40 dark:border-rose-800 rounded-lg text-xs text-[#DC2626] dark:text-rose-300">
                {coachError}
              </div>
            )}

            {coachResult && (
              <div className="p-3.5 studio-card space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[#0F172A] dark:text-slate-100">Executive Deal Health</span>
                  <span
                    className={`font-semibold ${
                      coachResult.riskLevel === 'High'
                        ? 'text-[#DC2626] dark:text-rose-400'
                        : coachResult.riskLevel === 'Medium'
                          ? 'text-amber-700 dark:text-amber-400'
                          : 'text-[#059669] dark:text-emerald-400'
                    }`}
                  >
                    {coachResult.riskLevel} Risk
                  </span>
                </div>
                <p className="text-[#334155] dark:text-slate-300 leading-relaxed">{coachResult.summary}</p>
                {coachResult.riskFactors?.length > 0 && (
                  <div>
                    <span className="font-semibold text-[#0F172A] dark:text-slate-100 block mb-1">Risk Factors:</span>
                    <ul className="list-disc pl-4 space-y-0.5 text-[#64748B] dark:text-slate-400">
                      {coachResult.riskFactors.map((rf, i) => (
                        <li key={i}>{rf}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {coachResult.recommendedActions?.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    <span className="font-semibold text-[#0F172A] dark:text-slate-100 block">
                      Recommended Next Steps:
                    </span>
                    {coachResult.recommendedActions.map((actText, i) => (
                      <div
                        key={i}
                        className="flex items-center justify-between gap-2 p-2 bg-[#F4F7FA] dark:bg-slate-800/70 rounded-lg border border-[rgba(15,23,42,0.06)] dark:border-slate-700"
                      >
                        <span className="text-[#334155] dark:text-slate-200">{actText}</span>
                        <button
                          type="button"
                          onClick={() =>
                            actions.createActivity({
                              type: 'Task',
                              subject: actText.slice(0, 160),
                              body: 'Added from AI Deal Coach.',
                              status: 'Open',
                              priority: 'High',
                              dueDate: todayISO(),
                              outcome: '',
                              contactId: deal?.contactId || '',
                              contactName: deal?.contactName || '',
                              companyId: deal?.companyId || '',
                              companyName: deal?.companyName || '',
                              dealId: deal?.id || '',
                              dealTitle: deal?.title || '',
                            })
                          }
                          className="studio-press px-2 py-1 text-[11px] font-medium text-[#2563EB] dark:text-blue-300 bg-white dark:bg-slate-800 border border-[#BFDBFE] dark:border-blue-700/70 hover:bg-[#EFF6FF] dark:hover:bg-slate-700 rounded-md shrink-0 cursor-pointer"
                        >
                          + Task
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* 1-Click AI Outreach Drafter */}
            <div className="p-3.5 studio-card space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                  1-Click AI Follow-Up Drafter
                </span>
                <div className="studio-segmented p-0.5 inline-flex gap-1">
                  {(['Email', 'WhatsApp', 'SMS'] as const).map((ch) => (
                    <button
                      key={ch}
                      type="button"
                      onClick={() => setDraftChannel(ch)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-[6px] transition-colors cursor-pointer ${
                        draftChannel === ch
                          ? 'bg-white dark:bg-slate-800 text-[#0B1120] dark:text-slate-100 shadow-sm font-semibold'
                          : 'text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
                      }`}
                    >
                      {ch}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  disabled={!isDemoMode && effectiveDrawerAiLocked}
                  value={draftGoal}
                  onChange={(e) => setDraftGoal(e.target.value)}
                  placeholder={`Optional goal (e.g. nudge on ${draftChannel} for contract signature)...`}
                  className="studio-input flex-1 h-8 px-2.5 text-xs text-[#0F172A] dark:text-slate-100 disabled:opacity-60"
                />
                <button
                  type="button"
                  disabled={draftLoading || (!isDemoMode && effectiveDrawerAiLocked)}
                  onClick={handleDraftOutreach}
                  className="studio-press h-8 px-3 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {!isDemoMode && effectiveDrawerAiLocked
                    ? 'Veylo AI Locked'
                    : draftLoading
                      ? 'Drafting...'
                      : isDemoMode
                        ? 'Preview Sample Draft'
                        : 'Draft with AI'}
                </button>
              </div>

              {draftError && (
                <div className="p-2 bg-[#FEF2F2] dark:bg-rose-950/50 border border-[#FCA5A5]/40 dark:border-rose-800 rounded-lg text-xs text-[#DC2626] dark:text-rose-300">
                  {draftError}
                </div>
              )}

              {draftResult && (
                <div className="space-y-2 pt-1">
                  {draftChannel === 'Email' && (
                    <input
                      type="text"
                      value={draftResult.subject}
                      onChange={(e) =>
                        setDraftResult({ ...draftResult, subject: e.target.value })
                      }
                      className="studio-input w-full h-8 px-2.5 text-xs font-medium text-[#0F172A] dark:text-slate-100"
                    />
                  )}
                  <textarea
                    rows={4}
                    value={draftResult.body}
                    onChange={(e) => setDraftResult({ ...draftResult, body: e.target.value })}
                    className="studio-input w-full p-2.5 text-xs text-[#0F172A] dark:text-slate-100 leading-relaxed"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-[#059669] dark:text-emerald-400 font-medium">
                      {draftSavedNotice || `Tip: ${draftResult.nextBestStep}`}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={async () => {
                          const text =
                            draftChannel === 'Email' && draftResult.subject
                              ? `${draftResult.subject}\n\n${draftResult.body}`
                              : draftResult.body;
                          await navigator.clipboard?.writeText(text);
                          setWaCopiedKind('message');
                          window.setTimeout(() => setWaCopiedKind(null), 1600);
                        }}
                        className="studio-press px-2 py-1 text-[11px] font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 cursor-pointer"
                      >
                        {waCopiedKind === 'message' ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                        <span>{waCopiedKind === 'message' ? 'Copied Message' : 'Copy Message'}</span>
                      </button>
                      {draftChannel === 'WhatsApp' && (() => {
                        const formattedPhone = formatWhatsAppDisplayPhone(
                          targetContactForOutreach?.phone
                        );
                        const contactDetails = targetContactForOutreach
                          ? formatWhatsAppContactDetails({
                              firstName: targetContactForOutreach.firstName,
                              lastName: targetContactForOutreach.lastName,
                              companyName: targetContactForOutreach.companyName,
                              jobTitle: targetContactForOutreach.jobTitle,
                              email: targetContactForOutreach.email,
                              phone: targetContactForOutreach.phone,
                            })
                          : '';
                        return (
                          <>
                            {formattedPhone && (
                              <button
                                type="button"
                                onClick={async () => {
                                  await navigator.clipboard?.writeText(formattedPhone);
                                  setWaCopiedKind('phone');
                                  window.setTimeout(() => setWaCopiedKind(null), 1600);
                                }}
                                className="studio-press px-2 py-1 text-[11px] font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 cursor-pointer"
                              >
                                {waCopiedKind === 'phone' ? <Check className="w-3 h-3 text-emerald-600" /> : <Phone className="w-3 h-3" />}
                                <span>{waCopiedKind === 'phone' ? 'Copied Phone' : 'Copy Phone'}</span>
                              </button>
                            )}
                            {contactDetails && (
                              <button
                                type="button"
                                onClick={async () => {
                                  await navigator.clipboard?.writeText(contactDetails);
                                  setWaCopiedKind('details');
                                  window.setTimeout(() => setWaCopiedKind(null), 1600);
                                }}
                                className="studio-press px-2 py-1 text-[11px] font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 cursor-pointer"
                              >
                                {waCopiedKind === 'details' ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                                <span>{waCopiedKind === 'details' ? 'Copied Contact' : 'Copy Contact Details'}</span>
                              </button>
                            )}
                          </>
                        );
                      })()}
                      {draftLaunchHref && (
                        <a
                          href={isDemoMode ? '#demo-locked' : draftLaunchHref}
                          target={isDemoMode ? undefined : '_blank'}
                          rel="noopener noreferrer"
                          onClick={(e) => {
                            if (isDemoMode) {
                              e.preventDefault();
                              onRequireAuth?.('Live Email & WhatsApp Outreach');
                            }
                          }}
                          className="studio-press px-2.5 py-1.5 text-xs font-medium text-[#2563EB] dark:text-blue-300 bg-[#EFF6FF] dark:bg-slate-800 border border-[#BFDBFE] dark:border-blue-700/70 hover:bg-[#DBEAFE] dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1"
                        >
                          <span>{draftChannel === 'WhatsApp' ? 'Open WhatsApp' : `Launch ${draftChannel}`}</span>
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={handleLogAndLaunchDraft}
                        className="studio-press px-3 py-1.5 text-xs font-medium text-white bg-[#0B1120] dark:bg-blue-600 hover:bg-[#1E293B] dark:hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Send className="w-3 h-3" />
                        <span>Log &amp; Copy {draftChannel}</span>
                      </button>
                    </div>
                  </div>
                  {draftChannel === 'WhatsApp' && (
                    <p className="text-[11px] text-[#64748B] dark:text-slate-400">
                      {buildWhatsAppLaunchUrl({ phone: targetContactForOutreach?.phone, message: draftResult.body })
                        ? WHATSAPP_MANUAL_SEND_NOTICE
                        : 'No valid phone number on this contact — add a phone number to launch WhatsApp, or copy the message & contact details manually.'}
                    </p>
                  )}
                </div>
              )}
            </div>
          </section>
          )}

          {/* Live Email Sync & Confirmed Send */}
          {!readOnly && targetContactForOutreach?.email && (
            <section className="studio-card p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Inbox className="w-4 h-4 text-[#2563EB] dark:text-blue-400" />
                  <h3 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                    Email Sync &amp; Send (
                    {activeSenderAccount
                      ? `${activeSenderAccount.label} · ${activeSenderAccount.email}`
                      : activeEmailProvider.toUpperCase()}
                    )
                  </h3>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={syncingEmails}
                    onClick={() => void handleSyncRecentEmails()}
                    className="studio-press px-2.5 py-1 text-xs font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.08)] dark:border-slate-700 hover:bg-[#F4F7FA] dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${syncingEmails ? 'animate-spin' : ''}`} />
                    <span>{syncingEmails ? 'Syncing...' : 'Sync Recent Emails'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (isDemoMode) {
                        onRequireAuth?.('Live Email & WhatsApp Outreach');
                        return;
                      }
                      setEmailComposerOpen((prev) => !prev);
                      setConfirmEmailSend(false);
                    }}
                    className="studio-press px-2.5 py-1 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Mail className="w-3 h-3" />
                    <span>Compose Email</span>
                  </button>
                </div>
              </div>

              {usableEmailSenders.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <label
                    htmlFor="drawer-sender-select"
                    className="text-[11px] font-medium text-[#64748B] dark:text-slate-400"
                  >
                    Sender Account:
                  </label>
                  <select
                    id="drawer-sender-select"
                    data-testid="drawer-email-sender-select"
                    value={selectedSenderId}
                    onChange={(e) => setSelectedSenderId(e.target.value)}
                    className="studio-input h-7 px-2 text-xs text-[#0F172A] dark:text-slate-100 max-w-xs"
                  >
                    {usableEmailSenders.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label} · {s.email}
                        {s.isDefault ? ' (Default)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {emailSendNotice && (
                <div className="p-2.5 studio-card-subtle text-xs text-[#334155] dark:text-slate-300">
                  {emailSendNotice}
                </div>
              )}

              {emailComposerOpen && (
                <div className="p-3.5 studio-card-subtle space-y-2.5">
                  <p className="text-[11px] text-[#64748B] dark:text-slate-400">
                    To: <span className="font-mono text-[#0F172A] dark:text-slate-100">{targetContactForOutreach.email}</span>
                  </p>
                  <input
                    type="text"
                    value={emailSubject}
                    onChange={(e) => setEmailSubject(e.target.value)}
                    placeholder="Email subject..."
                    className="studio-input w-full h-8 px-2.5 text-xs text-[#0F172A] dark:text-slate-100"
                  />
                  <textarea
                    rows={4}
                    value={emailBody}
                    onChange={(e) => setEmailBody(e.target.value)}
                    placeholder="Write your email message..."
                    className="studio-input w-full p-2.5 text-xs text-[#0F172A] dark:text-slate-100"
                  />
                  {!confirmEmailSend ? (
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEmailComposerOpen(false)}
                        className="studio-press px-3 py-1.5 text-xs text-[#64748B] dark:text-slate-400 hover:bg-[#F4F7FA] dark:hover:bg-slate-800 rounded-lg cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={!emailSubject.trim() || !emailBody.trim()}
                        onClick={() => setConfirmEmailSend(true)}
                        className="studio-press px-3 py-1.5 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg cursor-pointer"
                      >
                        Review &amp; Confirm Send
                      </button>
                    </div>
                  ) : (
                    <div className="p-2.5 bg-[#EFF6FF] dark:bg-blue-950/50 border border-[#BFDBFE] dark:border-blue-800 rounded-lg flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-[#1E3A8A] dark:text-blue-200">
                        Send email to {targetContactForOutreach.email} now?
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmEmailSend(false)}
                          className="studio-press px-2.5 py-1 text-[#334155] dark:text-slate-200 hover:bg-[#DBEAFE] dark:hover:bg-slate-800 rounded-md cursor-pointer"
                        >
                          Back
                        </button>
                        <button
                          type="button"
                          disabled={sendingDirectEmail}
                          onClick={() => void handleConfirmedDirectEmailSend()}
                          className="studio-press px-3 py-1 bg-[#2563EB] hover:bg-[#1D4ED8] text-white font-medium rounded-md disabled:opacity-50 cursor-pointer"
                        >
                          {sendingDirectEmail ? 'Sending...' : 'Confirm & Send'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {syncEmailError && (
                <p className="text-xs text-[#64748B] dark:text-slate-400">{syncEmailError}</p>
              )}

              {syncedEmails.length > 0 && (
                <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-slate-800 border border-[rgba(15,23,42,0.08)] dark:border-slate-800 rounded-lg bg-white dark:bg-slate-900">
                  {syncedEmails.map((item) => (
                    <div key={item.id} className="p-3 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[#0F172A] dark:text-slate-100 truncate">{item.subject}</span>
                        <span className="text-[11px] font-mono text-[#94A3B8] dark:text-slate-500 shrink-0">
                          {item.date}
                        </span>
                      </div>
                      <p className="text-[11px] text-[#64748B] dark:text-slate-400 truncate">From: {item.from}</p>
                      {item.snippet && (
                        <p className="text-[#334155] dark:text-slate-300 line-clamp-2">{item.snippet}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Inline Timeline Composer + Activity History */}
          <section className="studio-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <h3 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                Activity Timeline &amp; Quick Logger
              </h3>
              {!readOnly && targetContactForOutreach && (() => {
                const formattedPhone = formatWhatsAppDisplayPhone(
                  targetContactForOutreach.phone
                );
                const waQuickUrl = buildWhatsAppLaunchUrl({
                  phone: targetContactForOutreach.phone,
                  message: `Hi ${targetContactForOutreach.firstName || 'there'}, following up from Veylo CRM.`,
                });
                const contactDetailsText = formatWhatsAppContactDetails({
                  firstName: targetContactForOutreach.firstName,
                  lastName: targetContactForOutreach.lastName,
                  companyName: targetContactForOutreach.companyName,
                  jobTitle: targetContactForOutreach.jobTitle,
                  email: targetContactForOutreach.email,
                  phone: targetContactForOutreach.phone,
                });
                return (
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    {formattedPhone && (
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard?.writeText(formattedPhone);
                          setWaCopiedKind('phone');
                          window.setTimeout(() => setWaCopiedKind(null), 1600);
                        }}
                        title={`Copy phone (${formattedPhone})`}
                        className="studio-press px-2 py-1 text-slate-700 dark:text-slate-200 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 cursor-pointer"
                      >
                        {waCopiedKind === 'phone' ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                        <span>{waCopiedKind === 'phone' ? 'Phone Copied' : `Copy Phone (${formattedPhone})`}</span>
                      </button>
                    )}
                    {contactDetailsText && (
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard?.writeText(contactDetailsText);
                          setWaCopiedKind('details');
                          window.setTimeout(() => setWaCopiedKind(null), 1600);
                        }}
                        className="studio-press px-2 py-1 text-slate-700 dark:text-slate-200 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 cursor-pointer"
                      >
                        {waCopiedKind === 'details' ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                        <span>{waCopiedKind === 'details' ? 'Details Copied' : 'Copy Contact Details'}</span>
                      </button>
                    )}
                    {waQuickUrl ? (
                      <a
                        href={isDemoMode ? '#demo-locked' : waQuickUrl}
                        target={isDemoMode ? undefined : '_blank'}
                        rel="noopener noreferrer"
                        title={WHATSAPP_MANUAL_SEND_NOTICE}
                        onClick={(e) => {
                          if (isDemoMode) {
                            e.preventDefault();
                            onRequireAuth?.('Live Email & WhatsApp Outreach');
                          }
                        }}
                        className="studio-press px-2 py-1 text-[#059669] dark:text-emerald-300 dark:bg-slate-800 border border-[#A7F3D0] dark:border-emerald-700/70 hover:bg-[#ECFDF5] dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1"
                      >
                        <MessageSquare className="w-3 h-3" />
                        <span>Open WhatsApp (Manual)</span>
                      </a>
                    ) : (
                      <span className="px-2 py-1 text-[11px] text-slate-500 dark:text-slate-400">
                        Add phone for WhatsApp
                      </span>
                    )}
                    {targetContactForOutreach.phone && (
                      <a
                        href={
                          isDemoMode
                            ? '#demo-locked'
                            : `sms:${targetContactForOutreach.phone.replace(/[^0-9+]/g, '')}`
                        }
                        onClick={(e) => {
                          if (isDemoMode) {
                            e.preventDefault();
                            onRequireAuth?.('Live Email & WhatsApp Outreach');
                          }
                        }}
                        className="studio-press px-2 py-1 text-[#2563EB] dark:text-blue-300 dark:bg-slate-800 border border-[#BFDBFE] dark:border-blue-700/70 hover:bg-[#EFF6FF] dark:hover:bg-slate-700 rounded-md"
                      >
                        SMS
                      </a>
                    )}
                  </div>
                );
              })()}
            </div>

            {!readOnly && (
            <form onSubmit={handleLogSubmit} className="studio-card-subtle p-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="studio-segmented p-0.5 inline-flex flex-wrap gap-1 border border-[rgba(15,23,42,0.08)] dark:border-slate-700 bg-white dark:bg-slate-900">
                  {(['Note', 'Call', 'Email', 'WhatsApp', 'SMS', 'Task'] as ActivityType[]).map(
                    (t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setComposerType(t)}
                        className={`px-2.5 py-1 text-xs font-medium rounded-[6px] transition-colors cursor-pointer ${
                          composerType === t
                            ? 'bg-[#0B1120] dark:bg-blue-600 text-white shadow-sm'
                            : 'text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
                        }`}
                      >
                        {t}
                      </button>
                    )
                  )}
                </div>
                {composerType === 'Task' && (
                  <input
                    type="date"
                    value={normalizeDateInputValue(composerDueDate)}
                    onChange={(e) => setComposerDueDate(e.target.value)}
                    className="studio-input h-7 px-2 text-xs font-mono tabular-nums text-[#0F172A] dark:text-slate-100"
                  />
                )}
              </div>

              <input
                type="text"
                required
                maxLength={FIELD_LIMITS.subject}
                value={composerSubject}
                onChange={(e) => setComposerSubject(e.target.value)}
                placeholder={
                  composerType === 'Task'
                    ? 'Follow-up task title...'
                    : `Log ${composerType} summary...`
                }
                className="studio-input w-full h-8 px-2.5 text-sm text-[#0F172A] dark:text-slate-100"
              />
              <textarea
                rows={2}
                maxLength={FIELD_LIMITS.activityBody}
                value={composerBody}
                onChange={(e) => setComposerBody(e.target.value)}
                placeholder="Notes, call takeaways, or next steps..."
                className="studio-input w-full p-2.5 text-xs text-[#0F172A] dark:text-slate-100"
              />
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={submittingLog || !composerSubject.trim()}
                  className="studio-press px-3 py-1.5 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {submittingLog ? 'Saving...' : `Save ${composerType}`}
                </button>
              </div>
            </form>
            )}

            <div className="mt-4 divide-y divide-[rgba(15,23,42,0.06)] dark:divide-slate-800">
              {relatedActivities.length === 0 ? (
                <p className="py-4 text-xs text-[#64748B] dark:text-slate-400 text-center">
                  No logged activities for this record yet.
                </p>
              ) : (
                relatedActivities.map((act) => {
                  const overdue = act.status === 'Open' && isOverdue(act.dueDate);
                  return (
                    <div key={act.id} className="py-3 flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <MessageSquare className="w-4 h-4 text-[#94A3B8] dark:text-slate-500 shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#64748B] dark:text-slate-400">
                            <span className="font-medium text-[#0F172A] dark:text-slate-100">{act.type}</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {formatShortDate(act.dueDate)}
                            </span>
                            {act.status === 'Completed' ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="text-[#059669] dark:text-emerald-400 font-medium">
                                  Completed{act.outcome ? ` (${act.outcome})` : ''}
                                </span>
                              </>
                            ) : overdue ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="text-[#DC2626] dark:text-rose-400 font-medium">Overdue</span>
                              </>
                            ) : (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="text-amber-700 dark:text-amber-400 font-medium">Open</span>
                              </>
                            )}
                          </div>
                          <p className="mt-0.5 text-sm font-medium text-[#0F172A] dark:text-slate-100">
                            {act.subject}
                          </p>
                          {act.body && (
                            <p className="mt-1 text-xs text-[#334155] dark:text-slate-300 whitespace-pre-line">
                              {act.body}
                            </p>
                          )}
                        </div>
                      </div>
                      {!readOnly && act.status === 'Open' && (
                        <button
                          type="button"
                          onClick={() => actions.completeActivity(act.id, 'Completed')}
                          title="Mark completed"
                          className="studio-press px-2 py-1 text-xs font-medium text-[#059669] dark:text-emerald-300 dark:bg-slate-800 border border-[#A7F3D0] dark:border-emerald-700/70 hover:bg-[#ECFDF5] dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 shrink-0 cursor-pointer"
                        >
                          <Check className="w-3 h-3" />
                          <span>Done</span>
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </section>
          </>
          )}
        </div>

        {/* Sticky Drawer Footer */}
        <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/80 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {!readOnly && (contact || company) && (
              <button
                type="button"
                onClick={() =>
                  onNewDealForContext({
                    contactId: contact?.id,
                    companyId: company?.id || contact?.companyId,
                  })
                }
                className="studio-press h-9 px-3 text-xs font-medium text-blue-600 dark:text-blue-400 bg-white dark:bg-slate-900 border border-blue-200 dark:border-blue-800 hover:bg-blue-50 dark:hover:bg-blue-950/40 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New Deal</span>
              </button>
            )}
            {!readOnly && deal && onCreateQuoteForDeal && (
              <button
                type="button"
                onClick={() => {
                  onCreateQuoteForDeal(deal.id);
                  onClose();
                }}
                className="studio-press h-9 px-3 text-xs font-medium text-blue-600 dark:text-blue-400 bg-white dark:bg-slate-900 border border-blue-200 dark:border-blue-800 hover:bg-blue-50 dark:hover:bg-blue-950/40 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5" />
                <span>Create Quote</span>
              </button>
            )}
            {readOnly && onOpenUpgrade && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenUpgrade();
                }}
                className="studio-press h-9 px-3.5 text-xs font-semibold text-amber-950 bg-amber-100 border border-amber-300 hover:bg-amber-200 rounded-lg whitespace-nowrap cursor-pointer"
              >
                Activate Pass to Edit
              </button>
            )}
          </div>

          <div className="flex items-center gap-2 ml-auto">
            {!readOnly && ((contact) || (company) || (deal && deal.status === 'Open')) && (
              <button
                type="button"
                onClick={() => {
                  if (contact) onEditContact(contact);
                  if (company) onEditCompany(company);
                  if (deal) onEditDeal(deal);
                }}
                className="studio-press h-9 px-3.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Edit</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="studio-press h-9 px-4 text-xs font-semibold text-white bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-700 rounded-lg whitespace-nowrap cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      </aside>

      <ReopenDealModal
        deal={pendingReopenDeal}
        targetStageLabel={
          pendingReopenDeal
            ? resolveReopenStage(pendingReopenDeal, pipelines)?.stage ?? null
            : null
        }
        onConfirm={async () => {
          if (!pendingReopenDeal) return;
          await actions.reopenDeal(pendingReopenDeal.id);
        }}
        onClose={() => setPendingReopenDeal(null)}
      />
    </div>
  );
};
