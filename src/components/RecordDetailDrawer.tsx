import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Building2,
  Calendar,
  Check,
  Copy,
  Download,
  Edit3,
  Eye,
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
  Sparkles,
  Trash2,
  Upload,
  User,
  X,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { getActiveAiSelection } from '../lib/aiModels';
import { getAiAuthRequestHeaders, getAuthRequestHeaders } from '../lib/authHeaders';
import { useByokApiKey } from '../lib/byokKeyMemory';
import { ByokSessionKeyPanel } from './ByokSessionKeyPanel';
import {
  deleteCrmFileRemote,
  fetchCrmFileBlob,
  formatFileSize,
  getProviderDisplayLabel,
  uploadCrmFile,
} from '../lib/byosFiles';
import { SyncedEmailItem, createEmailProvider } from '../lib/emailProviders';
import { buildWhatsAppLaunchUrl } from '../lib/whatsapp';
import {
  Activity,
  ActivityType,
  Company,
  Contact,
  CrmFileLink,
  CurrencyCode,
  CustomFieldDefinition,
  DEFAULT_PIPELINES,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  EmailProviderId,
  FIELD_LIMITS,
  LEAD_STATUSES,
  LIFECYCLE_STAGES,
  PipelineDefinition,
  PipelineStageConfig,
  Quote,
  StorageProviderId,
} from '../types/crm';
import { FilePreviewModal } from './FilePreviewModal';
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
  defaultCountryCode?: string;
  activeEmailProvider?: EmailProviderId;
  activeStorageProvider?: StorageProviderId;
  fileLinks?: CrmFileLink[];
  aiLocked?: boolean;
  aiEnabled?: boolean;
  onOpenAiSettings?: () => void;
  isDemoMode?: boolean;
  readOnly?: boolean;
  onOpenUpgrade?: () => void;
  onRequireAuth?: (featureName: string) => void;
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
  defaultCountryCode = '+1',
  activeEmailProvider = 'gmail',
  activeStorageProvider = 'google-drive',
  fileLinks = [],
  aiLocked = false,
  aiEnabled = true,
  onOpenAiSettings,
  isDemoMode = false,
  readOnly = false,
  onOpenUpgrade,
  onRequireAuth,
}) => {
  const { hasKey: hasByokKey } = useByokApiKey();
  const aiDisabledByOptIn = !isDemoMode && !aiEnabled;
  const effectiveDrawerAiLocked = isDemoMode ? false : aiDisabledByOptIn || (!hasByokKey && aiLocked);
  const [drawerTab, setDrawerTab] = useState<'overview' | 'files'>('overview');
  const [uploadingFile, setUploadingFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<CrmFileLink | null>(null);
  const [confirmDeleteFileId, setConfirmDeleteFileId] = useState<string | null>(null);
  const drawerFileInputRef = useRef<HTMLInputElement>(null);
  const [composerType, setComposerType] = useState<ActivityType>('Note');
  const [composerSubject, setComposerSubject] = useState('');
  const [composerBody, setComposerBody] = useState('');
  const [composerDueDate, setComposerDueDate] = useState(todayISO());
  const [submittingLog, setSubmittingLog] = useState(false);
  const [lostPromptStage, setLostPromptStage] = useState<string | null>(null);
  const [lostReasonInput, setLostReasonInput] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Gemini AI Deal Coach & Outreach Drafter state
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
    setSyncedEmails([]);
    setSyncEmailError(null);
    setEmailComposerOpen(false);
    setEmailSubject('');
    setEmailBody('');
    setConfirmEmailSend(false);
    setEmailSendNotice(null);
    setDrawerTab('overview');
    setFileError(null);
    setConfirmDeleteFileId(null);
  }, [selected?.kind, selected?.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selected) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, onClose]);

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
  const unlinkedFiles = fileLinks.filter(
    (item) => item.linkedEntityId !== selected.id || item.linkedEntityType !== selected.kind
  );

  const currentRecordDisplayName = contact
    ? `${contact.firstName} ${contact.lastName}`.trim()
    : company
      ? company.name
      : deal?.title || '';

  const handleUploadDrawerFile = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setUploadingFile(true);
    setFileError(null);
    try {
      const uploaded: CrmFileLink[] = [];
      for (const f of Array.from(files)) {
        const link = await uploadCrmFile({
          file: f,
          activeProviderId: activeStorageProvider,
          linkedEntityType: selected.kind,
          linkedEntityId: selected.id,
          linkedEntityName: currentRecordDisplayName,
          isDemoMode,
        });
        uploaded.push(link);
      }
      await actions.updateFileLinks([...uploaded, ...fileLinks]);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : 'Unable to upload file.');
    } finally {
      setUploadingFile(false);
      if (drawerFileInputRef.current) drawerFileInputRef.current.value = '';
    }
  };

  const handleAttachExistingFile = async (fileId: string) => {
    if (!fileId) return;
    const next = fileLinks.map((item) =>
      item.id === fileId
        ? {
            ...item,
            linkedEntityType: selected.kind,
            linkedEntityId: selected.id,
            linkedEntityName: currentRecordDisplayName,
          }
        : item
    );
    await actions.updateFileLinks(next);
  };

  const handleUnlinkFile = async (fileId: string) => {
    const next = fileLinks.map((item) =>
      item.id === fileId
        ? {
            ...item,
            linkedEntityType: 'workspace' as const,
            linkedEntityId: undefined,
            linkedEntityName: undefined,
          }
        : item
    );
    await actions.updateFileLinks(next);
  };

  const handleDownloadDrawerFile = async (link: CrmFileLink) => {
    setFileError(null);
    try {
      const blob = await fetchCrmFileBlob(link);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = link.name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : 'Unable to download file.');
    }
  };

  const handleConfirmDeleteDrawerFile = async (link: CrmFileLink) => {
    setFileError(null);
    try {
      await deleteCrmFileRemote(link);
      await actions.updateFileLinks(fileLinks.filter((item) => item.id !== link.id));
      setConfirmDeleteFileId(null);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : 'Unable to delete file.');
    }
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
      const headers = await getAiAuthRequestHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/ai/deal-coach', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          deal,
          contact: targetContactForOutreach,
          company: companies.find((c) => c.id === deal.companyId) || null,
          activities: relatedActivities.slice(0, 8),
          aiModel: getActiveAiSelection({ isDemoMode }),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setCoachError(data?.error || 'Unable to run AI deal coach.');
        return;
      }
      setCoachResult(data);
    } catch {
      setCoachError('Network error contacting AI deal coach.');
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
      const headers = await getAiAuthRequestHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/ai/draft-outreach', {
        method: 'POST',
        headers,
        body: JSON.stringify({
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
          aiModel: getActiveAiSelection({ isDemoMode }),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setDraftError(data?.error || 'Unable to generate outreach draft.');
        return;
      }
      setDraftResult(data);
    } catch {
      setDraftError('Network error contacting AI outreach drafter.');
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
    if (c) {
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
        defaultCountryCode,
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
      const provider = createEmailProvider(activeEmailProvider);
      const items = await provider.syncContactEmails(targetEmail);
      setSyncedEmails(items);
      if (items.length === 0) {
        setSyncEmailError(
          activeEmailProvider === 'smtp'
            ? 'SMTP mode is outbound-only. Connect Gmail or Outlook for inbox thread sync.'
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
      const provider = createEmailProvider(activeEmailProvider);
      await provider.sendEmail({
        to: targetEmail,
        subject: emailSubject.trim(),
        body: emailBody.trim(),
      });
      await actions.createActivity({
        type: 'Email',
        subject: emailSubject.trim(),
        body: emailBody.trim(),
        status: 'Completed',
        priority: 'Medium',
        dueDate: todayISO(),
        outcome: `Sent via ${provider.label}`,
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
      if (targetContactForOutreach) {
        await actions.updateContact(targetContactForOutreach.id, {
          lastContactedAt: todayISO(),
        });
      }
      setConfirmEmailSend(false);
      setEmailComposerOpen(false);
      setEmailSubject('');
      setEmailBody('');
      setEmailSendNotice(`Sent via ${provider.label} and logged to timeline.`);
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
      if (contact && composerType !== 'Task') {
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
    <div className="fixed inset-0 z-50 flex justify-end overflow-hidden">
      <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs" onClick={onClose} aria-hidden="true" />
      <aside className="relative z-10 w-full max-w-full sm:max-w-2xl bg-white h-full border-l border-slate-200 shadow-2xl flex flex-col overflow-hidden">
        {/* Drawer Header */}
        <div className="px-5 sm:px-6 py-4 border-b border-slate-200 flex items-start justify-between gap-4 shrink-0 bg-white">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <span>
                {contact ? 'Contact 360°' : company ? 'Company Account 360°' : 'Deal Record 360°'}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Owner: {contact?.ownerName || company?.ownerName || deal?.ownerName}
              </span>
            </div>
            <h2 className="mt-1 text-lg font-bold text-slate-900 font-display truncate">
              {contact
                ? `${contact.firstName} ${contact.lastName}`
                : company
                  ? company.name
                  : deal?.title}
            </h2>
            <p className="text-sm text-slate-600 truncate">
              {contact && `${contact.jobTitle || 'No title'}${contact.companyName ? ` at ${contact.companyName}` : ''}`}
              {company && `${company.industry} · ${company.size} employees · ${company.accountType}`}
              {deal && (() => {
                const dCurr = deal.currencyCode || currency;
                return `${formatCurrency(deal.value, dCurr)} · ${deal.stage} (${deal.probability}%)`;
              })()}
            </p>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {!readOnly && ((contact) || (company) || (deal && deal.status === 'Open')) && (
              <button
                type="button"
                onClick={() => {
                  if (contact) onEditContact(contact);
                  if (company) onEditCompany(company);
                  if (deal) onEditDeal(deal);
                }}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Edit</span>
              </button>
            )}
            {!readOnly &&
              (!confirmDelete ? (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  aria-label="Delete record"
                  className="p-1.5 text-slate-400 hover:text-red-600 rounded-lg cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleDeleteRecord}
                  className="px-2.5 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-lg cursor-pointer"
                >
                  Confirm delete
                </button>
              ))}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close drawer"
              className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Drawer Tab Switcher */}
        <div
          role="tablist"
          aria-label="Record detail sections"
          className="px-5 sm:px-6 py-2 border-b border-slate-200 bg-slate-50 flex items-center gap-2 shrink-0"
        >
          <button
            type="button"
            role="tab"
            aria-selected={drawerTab === 'overview'}
            onClick={() => setDrawerTab('overview')}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer ${
              drawerTab === 'overview'
                ? 'bg-white text-slate-900 border border-slate-200 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Overview &amp; Timeline
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={drawerTab === 'files'}
            onClick={() => setDrawerTab('files')}
            className={`px-3 py-1.5 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
              drawerTab === 'files'
                ? 'bg-white text-slate-900 border border-slate-200 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>Files</span>
            <span className="font-mono tabular-nums text-slate-500">({linkedFiles.length})</span>
          </button>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5">
          {drawerTab === 'files' && (
            <section className="space-y-4">
              <div className="border border-slate-200 rounded-xl p-4 bg-slate-50/70 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold text-slate-800">
                      Attached Contracts &amp; Documents
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Uploads go to your active BYOS folder or Local Demo Vault.
                    </p>
                  </div>
                  {!readOnly && (
                    <div>
                      <input
                        ref={drawerFileInputRef}
                        type="file"
                        multiple
                        className="hidden"
                        onChange={(e) => void handleUploadDrawerFile(e.target.files)}
                      />
                      <button
                        type="button"
                        disabled={uploadingFile}
                        onClick={() => drawerFileInputRef.current?.click()}
                        className="h-8 px-3 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>{uploadingFile ? 'Uploading...' : 'Upload File'}</span>
                      </button>
                    </div>
                  )}
                </div>

                {!readOnly && unlinkedFiles.length > 0 && (
                  <div className="pt-2 border-t border-slate-200/80 flex items-center gap-2">
                    <select
                      aria-label="Attach existing workspace file"
                      defaultValue=""
                      onChange={(e) => {
                        if (e.target.value) {
                          void handleAttachExistingFile(e.target.value);
                          e.target.value = '';
                        }
                      }}
                      className="flex-1 h-8 px-2.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-800 focus:outline-none focus:border-blue-600"
                    >
                      <option value="">Attach an existing workspace file...</option>
                      {unlinkedFiles.map((uf) => (
                        <option key={uf.id} value={uf.id}>
                          {uf.name} ({formatFileSize(uf.sizeBytes)})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {fileError && (
                  <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                    {fileError}
                  </div>
                )}
              </div>

              {linkedFiles.length === 0 ? (
                <div className="border border-slate-200 rounded-xl p-8 text-center text-xs text-slate-500">
                  No files attached to {currentRecordDisplayName || 'this record'} yet.
                </div>
              ) : (
                <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 bg-white">
                  {linkedFiles.map((item) => (
                    <div key={item.id} className="p-3.5 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <button
                          type="button"
                          onClick={() => setPreviewFile(item)}
                          className="text-sm font-medium text-slate-900 hover:text-blue-600 truncate block text-left cursor-pointer"
                        >
                          {item.name}
                        </button>
                        <p className="text-xs text-slate-500 mt-0.5 flex flex-wrap items-center gap-2">
                          <span>{getProviderDisplayLabel(item.provider)}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            {formatFileSize(item.sizeBytes)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            {formatShortDate(item.uploadedAt)}
                          </span>
                        </p>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => setPreviewFile(item)}
                          title="Preview"
                          className="p-1.5 text-slate-500 hover:text-blue-600 hover:bg-blue-50 rounded-md cursor-pointer"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDownloadDrawerFile(item)}
                          title="Download"
                          className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md cursor-pointer"
                        >
                          <Download className="w-4 h-4" />
                        </button>
                        {!readOnly && (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleUnlinkFile(item.id)}
                              className="px-2 py-1 text-[11px] font-medium text-slate-600 border border-slate-200 hover:bg-slate-50 rounded cursor-pointer"
                            >
                              Unlink
                            </button>
                            {confirmDeleteFileId === item.id ? (
                              <button
                                type="button"
                                onClick={() => void handleConfirmDeleteDrawerFile(item)}
                                className="px-2 py-1 text-[11px] font-semibold text-white bg-red-600 hover:bg-red-700 rounded cursor-pointer"
                              >
                                Confirm
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteFileId(item.id)}
                                title="Delete file"
                                className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-md cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {drawerTab === 'overview' && (
          <>
          {/* Deal Stage Stepper (Salesforce Path) */}
          {deal && (
            <section className="bg-slate-50 border border-slate-200 rounded-xl p-4">
              <div className="flex items-center justify-between gap-3 mb-3">
                <span className="text-xs font-semibold text-slate-700">
                  Sales Path &amp; Outcome
                </span>
                {deal.status !== 'Open' ? (
                  <div className="flex items-center gap-3">
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-600">
                      <Lock className="w-3.5 h-3.5" />
                      <span>Locked outcome ({deal.status})</span>
                    </span>
                    {!readOnly && (
                      <button
                        type="button"
                        onClick={async () => {
                          const newId = await actions.cloneDeal(deal);
                          onSelectRecord({ kind: 'deal', id: newId });
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-white border border-slate-200 hover:bg-blue-50 rounded-md cursor-pointer"
                      >
                        <Copy className="w-3 h-3" />
                        <span>Clone as Renewal</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <span className="text-xs text-slate-500">
                    {readOnly ? 'Read-only preview' : 'Click any stage to advance deal'}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-1.5">
                {dealStages.map((s) => {
                  const isCurrent = deal.stage === s.stage;
                  const disabled = readOnly || deal.status !== 'Open';
                  return (
                    <button
                      key={s.id}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleDealStageClick(s)}
                      className={`px-2 py-2 rounded-lg text-xs font-medium text-left transition-colors border ${
                        isCurrent
                          ? s.kind === 'won'
                            ? 'bg-emerald-600 text-white border-emerald-600'
                            : s.kind === 'lost'
                              ? 'bg-red-600 text-white border-red-600'
                              : 'bg-blue-600 text-white border-blue-600'
                          : disabled
                            ? 'bg-white text-slate-400 border-slate-200 cursor-not-allowed'
                            : 'bg-white text-slate-700 border-slate-200 hover:border-blue-400 hover:text-blue-700 cursor-pointer'
                      }`}
                    >
                      <div className="truncate">{s.stage}</div>
                      <div
                        className={`text-[11px] font-mono tabular-nums ${
                          isCurrent ? 'text-white/85' : 'text-slate-400'
                        }`}
                      >
                        {s.defaultProbability}%
                      </div>
                    </button>
                  );
                })}
              </div>

              {lostPromptStage && (
                <div className="mt-3 p-3 bg-white border border-slate-200 rounded-lg flex flex-col sm:flex-row gap-2 items-stretch sm:items-center">
                  <input
                    type="text"
                    placeholder="Reason lost (e.g. timing, budget, competitor)..."
                    maxLength={FIELD_LIMITS.lostReason}
                    value={lostReasonInput}
                    onChange={(e) => setLostReasonInput(e.target.value)}
                    className="flex-1 h-8 px-2.5 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                  />
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setLostPromptStage(null)}
                      className="px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-100 rounded-md cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleConfirmLost}
                      className="px-3 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 rounded-md cursor-pointer"
                    >
                      Confirm {lostPromptStage}
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Properties Grid */}
          <section className="border border-slate-200 rounded-xl p-5">
            <h3 className="text-xs font-semibold text-slate-700 mb-4">Record Properties</h3>

            {contact && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                <div>
                  <span className="block text-xs text-slate-500">Email</span>
                  <a
                    href={`mailto:${contact.email}`}
                    className="mt-0.5 inline-flex items-center gap-1.5 text-blue-600 hover:underline break-all"
                  >
                    <Mail className="w-3.5 h-3.5 shrink-0" />
                    <span>{contact.email}</span>
                  </a>
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Phone</span>
                  <span className="mt-0.5 inline-flex items-center gap-1.5 text-slate-900 font-mono tabular-nums">
                    <Phone className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    <span>{contact.phone || '—'}</span>
                  </span>
                </div>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">Lifecycle Stage</label>
                  <select
                    disabled={readOnly}
                    value={contact.lifecycleStage}
                    onChange={(e) =>
                      actions.updateContact(contact.id, {
                        lifecycleStage: e.target.value as Contact['lifecycleStage'],
                      })
                    }
                    className="w-full h-8 px-2.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-900 focus:outline-none focus:border-blue-600 disabled:bg-slate-50 disabled:text-slate-600"
                  >
                    {LIFECYCLE_STAGES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">Lead Status</label>
                  <select
                    disabled={readOnly}
                    value={contact.leadStatus}
                    onChange={(e) =>
                      actions.updateContact(contact.id, {
                        leadStatus: e.target.value as Contact['leadStatus'],
                      })
                    }
                    className="w-full h-8 px-2.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-900 focus:outline-none focus:border-blue-600 disabled:bg-slate-50 disabled:text-slate-600"
                  >
                    {LEAD_STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-500 mb-1">
                    Lead Score (<span className="font-mono tabular-nums">{contact.leadScore}/100</span>)
                  </label>
                  <input
                    type="range"
                    disabled={readOnly}
                    min={0}
                    max={100}
                    value={contact.leadScore}
                    onChange={(e) =>
                      actions.updateContact(contact.id, {
                        leadScore: Number(e.target.value),
                      })
                    }
                    className="w-full accent-blue-600 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                  />
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Company</span>
                  {contact.companyId ? (
                    <button
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'company', id: contact.companyId })}
                      className="mt-1 inline-flex items-center gap-1.5 text-sm font-medium text-blue-600 hover:underline cursor-pointer"
                    >
                      <Building2 className="w-3.5 h-3.5" />
                      <span>{contact.companyName}</span>
                    </button>
                  ) : (
                    <span className="mt-1 block text-slate-500">—</span>
                  )}
                </div>
                <div className="sm:col-span-2 pt-2 border-t border-slate-100 flex flex-wrap items-center gap-2 text-xs text-slate-500">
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
                  <div className="sm:col-span-2 text-xs text-slate-600 bg-slate-50 p-3 rounded-lg border border-slate-100">
                    {contact.notes}
                  </div>
                )}
              </div>
            )}

            {company && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
                <div>
                  <span className="block text-xs text-slate-500">Website</span>
                  <span className="mt-0.5 block text-slate-900">{company.domain || '—'}</span>
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Phone</span>
                  <span className="mt-0.5 block text-slate-900 font-mono tabular-nums">
                    {company.phone || '—'}
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Annual Revenue</span>
                  <span className="mt-0.5 block text-slate-900 font-semibold font-mono tabular-nums">
                    {formatCurrency(company.annualRevenue, currency)}
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Location</span>
                  <span className="mt-0.5 block text-slate-900">
                    {[company.city, company.country].filter(Boolean).join(', ') || '—'}
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Open Pipeline Value</span>
                  <span className="mt-0.5 block text-blue-700 font-semibold font-mono tabular-nums">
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
                  <span className="block text-xs text-slate-500">Total Won Value</span>
                  <span className="mt-0.5 block text-emerald-700 font-semibold font-mono tabular-nums">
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
                  <div className="sm:col-span-2 text-xs text-slate-600 bg-slate-50 p-3 rounded-lg border border-slate-100">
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
                  <span className="block text-xs text-slate-500">
                    Deal Value ({dealCurr})
                  </span>
                  <span className="mt-0.5 block text-base font-bold text-slate-900 font-mono tabular-nums">
                    {formatCurrency(deal.value, dealCurr)}
                  </span>
                  {(conv.convertedFromForeign || conv.isLegacyBase) && (
                    <span className="mt-0.5 block text-[11px] font-mono tabular-nums text-slate-500">
                      ≈ {formatCurrency(conv.baseAmount, conv.snapshotBaseCurrency || currency)}
                      {deal.exchangeRateSnapshot
                        ? ` (1 ${dealCurr} = ${deal.exchangeRateSnapshot.rateToBase} ${deal.exchangeRateSnapshot.baseCurrency})`
                        : ''}
                      {conv.isLegacyBase ? ' · Legacy Base' : ''}
                    </span>
                  )}
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Weighted Forecast</span>
                  <span className="mt-0.5 block text-base font-semibold text-blue-700 font-mono tabular-nums">
                    {formatCurrency(weightedVal, dealCurr)}
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Company</span>
                  {deal.companyId ? (
                    <button
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'company', id: deal.companyId })}
                      className="mt-0.5 inline-flex items-center gap-1.5 text-blue-600 hover:underline cursor-pointer"
                    >
                      <Building2 className="w-3.5 h-3.5" />
                      <span>{deal.companyName}</span>
                    </button>
                  ) : (
                    <span className="mt-0.5 block text-slate-500">—</span>
                  )}
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Primary Contact</span>
                  {deal.contactId ? (
                    <button
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'contact', id: deal.contactId })}
                      className="mt-0.5 inline-flex items-center gap-1.5 text-blue-600 hover:underline cursor-pointer"
                    >
                      <User className="w-3.5 h-3.5" />
                      <span>{deal.contactName}</span>
                    </button>
                  ) : (
                    <span className="mt-0.5 block text-slate-500">—</span>
                  )}
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Expected Close Date</span>
                  <span className="mt-0.5 inline-flex items-center gap-1.5 text-slate-900 font-mono tabular-nums">
                    <Calendar className="w-3.5 h-3.5 text-slate-400" />
                    <span>{formatShortDate(deal.expectedCloseDate)}</span>
                  </span>
                </div>
                <div>
                  <span className="block text-xs text-slate-500">Priority &amp; Source</span>
                  <span className="mt-0.5 block text-slate-900">
                    {deal.priority} priority · {deal.source}
                  </span>
                </div>
                {deal.lostReason && (
                  <div className="sm:col-span-2 text-xs text-red-700 bg-red-50 p-3 rounded-lg border border-red-200">
                    Lost Reason: {deal.lostReason}
                  </div>
                )}
                {deal.notes && (
                  <div className="sm:col-span-2 text-xs text-slate-600 bg-slate-50 p-3 rounded-lg border border-slate-100">
                    {deal.notes}
                  </div>
                )}
              </div>
              );
            })()}

            {/* Dynamic Custom Properties (editable inline when unlocked) */}
            {entityFields.length > 0 && (
              <div className="mt-4 pt-4 border-t border-slate-100">
                <p className="text-xs font-semibold text-slate-700 mb-3">Custom Properties</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                  {entityFields.map((field) => {
                    const val = currentCustomValues[field.id] || '';
                    const isReadOnly = readOnly || Boolean(deal && deal.status !== 'Open');
                    return (
                      <div key={field.id}>
                        <label className="block text-xs text-slate-500 mb-1">{field.label}</label>
                        {field.type === 'select' ? (
                          <select
                            disabled={isReadOnly}
                            value={val}
                            onChange={(e) => handleCustomFieldChange(field.id, e.target.value)}
                            className="w-full h-8 px-2.5 text-xs border border-slate-200 rounded-lg bg-white text-slate-900 focus:outline-none focus:border-blue-600 disabled:bg-slate-50"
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
                            value={val}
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
                            className={`w-full h-8 px-2.5 text-xs border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 disabled:bg-slate-50 ${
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

          {/* Associated Contacts (on Company view) */}
          {company && (
            <section className="border border-slate-200 rounded-xl p-5">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-xs font-semibold text-slate-700">
                  Associated Contacts ({relatedContacts.length})
                </h3>
              </div>
              {relatedContacts.length === 0 ? (
                <p className="text-xs text-slate-500">No contacts linked to this company yet.</p>
              ) : (
                <div className="divide-y divide-slate-100">
                  {relatedContacts.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => onSelectRecord({ kind: 'contact', id: c.id })}
                      className="w-full py-2.5 flex items-center justify-between gap-3 text-left hover:bg-slate-50 px-2 rounded-lg cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-7 h-7 rounded-md bg-slate-100 border border-slate-200 flex items-center justify-center text-xs font-semibold text-slate-700 shrink-0">
                          {getInitials(`${c.firstName} ${c.lastName}`)}
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-slate-900 truncate">
                            {c.firstName} {c.lastName}
                          </p>
                          <p className="text-xs text-slate-500 truncate">
                            {c.jobTitle || c.email}
                          </p>
                        </div>
                      </div>
                      <span className="text-xs text-slate-600 shrink-0">
                        {c.lifecycleStage} · <span className="font-mono tabular-nums">{c.leadScore}</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Associated Deals (on Contact & Company views) */}
          {(contact || company) && (
            <section className="border border-slate-200 rounded-xl p-5">
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-xs font-semibold text-slate-700">
                  Associated Deals ({relatedDeals.length})
                </h3>
                {!readOnly && (
                  <button
                    type="button"
                    onClick={() =>
                      onNewDealForContext({
                        contactId: contact?.id,
                        companyId: company?.id || contact?.companyId,
                      })
                    }
                    className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add Deal</span>
                  </button>
                )}
              </div>
              {relatedDeals.length === 0 ? (
                <p className="text-xs text-slate-500">No deals linked yet.</p>
              ) : (
                <div className="divide-y divide-slate-100">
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
                      className="w-full py-2.5 flex items-center justify-between gap-3 text-left hover:bg-slate-50 px-2 rounded-lg cursor-pointer"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900 truncate">{d.title}</p>
                        <p className="text-xs text-slate-500">
                          {d.stage} · Close {formatShortDate(d.expectedCloseDate)}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <span className="block text-sm font-semibold font-mono tabular-nums text-slate-900">
                          {formatCurrency(d.value, dCurr)}
                        </span>
                        {(dConv.convertedFromForeign || dConv.isLegacyBase) && (
                          <span className="block text-[11px] font-mono tabular-nums text-slate-500">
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
          <section className="border border-slate-200 rounded-xl p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-slate-500" />
                <span>Quotes &amp; Invoices ({relatedQuotes.length})</span>
              </h3>
              {!readOnly && deal && onCreateQuoteForDeal && (
                <button
                  type="button"
                  onClick={() => {
                    onCreateQuoteForDeal(deal.id);
                    onClose();
                  }}
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Create Quote from Deal</span>
                </button>
              )}
            </div>
            {relatedQuotes.length === 0 ? (
              <p className="text-xs text-slate-500">No quotes or invoices linked to this record yet.</p>
            ) : (
              <div className="divide-y divide-slate-100">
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
                      <p className="text-xs font-semibold text-slate-900 truncate">
                        {q.number} · {q.title}
                      </p>
                      <p className="text-xs text-slate-500">
                        {q.kind} ·{' '}
                        <span
                          className={
                            q.status === 'Paid'
                              ? 'text-emerald-700 font-medium'
                              : q.status === 'Overdue'
                                ? 'text-red-700 font-medium'
                                : 'text-slate-600'
                          }
                        >
                          {q.status}
                        </span>{' '}
                        · Due {formatShortDate(q.dueDate)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <div className="text-right">
                        <span className="block text-xs font-mono tabular-nums font-semibold text-slate-900">
                          {formatCurrency(q.total, qCurr)}
                        </span>
                        {(qConv.convertedFromForeign || qConv.isLegacyBase) && (
                          <span className="block text-[10px] font-mono tabular-nums text-slate-500">
                            ≈ {formatCurrency(qConv.baseAmount, qConv.snapshotBaseCurrency || currency)}
                            {qConv.isLegacyBase ? ' (Legacy)' : ''}
                          </span>
                        )}
                      </div>
                      {!readOnly && q.kind === 'Quote' && q.status !== 'Paid' && (
                        <button
                          type="button"
                          onClick={() => actions.convertQuoteToInvoice(q.id)}
                          className="px-2 py-1 text-[11px] font-medium text-blue-700 border border-blue-200 hover:bg-blue-50 rounded cursor-pointer"
                        >
                          To Invoice
                        </button>
                      )}
                      {!readOnly && q.status !== 'Paid' && (
                        <button
                          type="button"
                          onClick={() => actions.updateQuoteStatus(q.id, 'Paid')}
                          className="px-2 py-1 text-[11px] font-medium text-emerald-700 border border-emerald-200 hover:bg-emerald-50 rounded cursor-pointer"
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

          {/* AI Deal Coach & Quick Outreach Drafter */}
          {!readOnly && (
          <section className="border border-slate-200 rounded-xl p-5 space-y-4 bg-slate-50/60">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-blue-600" />
                <h3 className="text-xs font-semibold text-slate-800">
                  AI Deal Copilot &amp; Outreach
                </h3>
              </div>
              {deal && (
                <button
                  type="button"
                  disabled={coachLoading || (!isDemoMode && effectiveDrawerAiLocked)}
                  onClick={handleRunDealCoach}
                  className="px-3 py-1.5 text-xs font-medium text-slate-800 bg-white border border-slate-200 hover:border-blue-400 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {!isDemoMode && effectiveDrawerAiLocked ? (
                    <Lock className="w-3.5 h-3.5 text-amber-600" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5 text-blue-600" />
                  )}
                  <span>
                    {!isDemoMode && effectiveDrawerAiLocked
                      ? 'AI Locked (BYOK)'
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
              <div className="p-2.5 bg-blue-50 border border-blue-200 rounded-lg text-xs text-blue-900 flex flex-wrap items-center justify-between gap-2">
                <span>
                  <strong>Sample AI Demo Mode:</strong> Preview sample AI coaching &amp; outreach drafts without an API key.
                </span>
                <button
                  type="button"
                  onClick={() => onRequireAuth?.('BYOK AI Copilot')}
                  className="font-semibold underline text-blue-700 hover:text-blue-900 cursor-pointer"
                >
                  Sign up to enter your own API key
                </button>
              </div>
            ) : aiDisabledByOptIn ? (
              <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2">
                <span>AI features are disabled. Enable BYOK AI in Settings to analyze deals or draft outreach.</span>
                {onOpenAiSettings && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenAiSettings();
                    }}
                    className="font-semibold underline text-amber-900 cursor-pointer"
                  >
                    Enable in Settings
                  </button>
                )}
              </div>
            ) : (
              effectiveDrawerAiLocked && (
                <ByokSessionKeyPanel compact providerLabel="Gemini / Custom AI" />
              )
            )}

            {coachError && (
              <div className="p-2.5 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700">
                {coachError}
              </div>
            )}

            {coachResult && (
              <div className="p-3.5 bg-white border border-slate-200 rounded-lg space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-900">Executive Deal Health</span>
                  <span
                    className={`font-semibold ${
                      coachResult.riskLevel === 'High'
                        ? 'text-red-700'
                        : coachResult.riskLevel === 'Medium'
                          ? 'text-amber-700'
                          : 'text-emerald-700'
                    }`}
                  >
                    {coachResult.riskLevel} Risk
                  </span>
                </div>
                <p className="text-slate-700 leading-relaxed">{coachResult.summary}</p>
                {coachResult.riskFactors?.length > 0 && (
                  <div>
                    <span className="font-semibold text-slate-700 block mb-1">Risk Factors:</span>
                    <ul className="list-disc pl-4 space-y-0.5 text-slate-600">
                      {coachResult.riskFactors.map((rf, i) => (
                        <li key={i}>{rf}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {coachResult.recommendedActions?.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    <span className="font-semibold text-slate-700 block">
                      Recommended Next Steps:
                    </span>
                    {coachResult.recommendedActions.map((actText, i) => (
                      <div
                        key={i}
                        className="flex items-center justify-between gap-2 p-2 bg-slate-50 rounded border border-slate-200"
                      >
                        <span className="text-slate-800">{actText}</span>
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
                          className="px-2 py-1 text-[11px] font-medium text-blue-700 bg-white border border-blue-200 hover:bg-blue-50 rounded shrink-0 cursor-pointer"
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
            <div className="p-3.5 bg-white border border-slate-200 rounded-lg space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-800">
                  1-Click AI Follow-Up Drafter
                </span>
                <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-md">
                  {(['Email', 'WhatsApp', 'SMS'] as const).map((ch) => (
                    <button
                      key={ch}
                      type="button"
                      onClick={() => setDraftChannel(ch)}
                      className={`px-2 py-1 text-xs font-medium rounded cursor-pointer ${
                        draftChannel === ch
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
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
                  className="flex-1 h-8 px-2.5 text-xs bg-slate-50 border border-slate-200 rounded-md disabled:opacity-60"
                />
                <button
                  type="button"
                  disabled={draftLoading || (!isDemoMode && effectiveDrawerAiLocked)}
                  onClick={handleDraftOutreach}
                  className="h-8 px-3 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {!isDemoMode && effectiveDrawerAiLocked
                    ? 'BYOK Required'
                    : draftLoading
                      ? 'Drafting...'
                      : isDemoMode
                        ? 'Preview Sample Draft'
                        : 'Draft with AI'}
                </button>
              </div>

              {draftError && (
                <div className="p-2 bg-red-50 border border-red-200 rounded text-xs text-red-700">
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
                      className="w-full h-8 px-2.5 text-xs font-medium border border-slate-200 rounded-md"
                    />
                  )}
                  <textarea
                    rows={4}
                    value={draftResult.body}
                    onChange={(e) => setDraftResult({ ...draftResult, body: e.target.value })}
                    className="w-full p-2.5 text-xs border border-slate-200 rounded-md leading-relaxed"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-emerald-700 font-medium">
                      {draftSavedNotice || `Tip: ${draftResult.nextBestStep}`}
                    </span>
                    <div className="flex items-center gap-2 shrink-0">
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
                          className="px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-md inline-flex items-center gap-1"
                        >
                          <span>Launch {draftChannel}</span>
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={handleLogAndLaunchDraft}
                        className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Send className="w-3 h-3" />
                        <span>Log &amp; Copy {draftChannel}</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </section>
          )}

          {/* Live Email Sync & Confirmed Send */}
          {!readOnly && targetContactForOutreach?.email && (
            <section className="border border-slate-200 rounded-xl p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <Inbox className="w-4 h-4 text-blue-600" />
                  <h3 className="text-xs font-semibold text-slate-800">
                    Email Sync &amp; Send ({activeEmailProvider.toUpperCase()})
                  </h3>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={syncingEmails}
                    onClick={() => void handleSyncRecentEmails()}
                    className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-md inline-flex items-center gap-1 cursor-pointer"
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
                    className="px-2.5 py-1 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Mail className="w-3 h-3" />
                    <span>Compose Email</span>
                  </button>
                </div>
              </div>

              {emailSendNotice && (
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-xs text-slate-700">
                  {emailSendNotice}
                </div>
              )}

              {emailComposerOpen && (
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2.5">
                  <p className="text-[11px] text-slate-500">
                    To: <span className="font-mono text-slate-800">{targetContactForOutreach.email}</span>
                  </p>
                  <input
                    type="text"
                    value={emailSubject}
                    onChange={(e) => setEmailSubject(e.target.value)}
                    placeholder="Email subject..."
                    className="w-full h-8 px-2.5 text-xs bg-white border border-slate-200 rounded-md"
                  />
                  <textarea
                    rows={4}
                    value={emailBody}
                    onChange={(e) => setEmailBody(e.target.value)}
                    placeholder="Write your email message..."
                    className="w-full p-2.5 text-xs bg-white border border-slate-200 rounded-md"
                  />
                  {!confirmEmailSend ? (
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEmailComposerOpen(false)}
                        className="px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-200 rounded-md cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={!emailSubject.trim() || !emailBody.trim()}
                        onClick={() => setConfirmEmailSend(true)}
                        className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md cursor-pointer"
                      >
                        Review &amp; Confirm Send
                      </button>
                    </div>
                  ) : (
                    <div className="p-2.5 bg-blue-50 border border-blue-200 rounded-md flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-blue-950">
                        Send email to {targetContactForOutreach.email} now?
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmEmailSend(false)}
                          className="px-2.5 py-1 text-slate-700 hover:bg-blue-100 rounded cursor-pointer"
                        >
                          Back
                        </button>
                        <button
                          type="button"
                          disabled={sendingDirectEmail}
                          onClick={() => void handleConfirmedDirectEmailSend()}
                          className="px-3 py-1 bg-blue-600 hover:bg-blue-700 text-white font-medium rounded disabled:opacity-50 cursor-pointer"
                        >
                          {sendingDirectEmail ? 'Sending...' : 'Confirm & Send'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {syncEmailError && (
                <p className="text-xs text-slate-500">{syncEmailError}</p>
              )}

              {syncedEmails.length > 0 && (
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg bg-white">
                  {syncedEmails.map((item) => (
                    <div key={item.id} className="p-3 text-xs space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900 truncate">{item.subject}</span>
                        <span className="text-[11px] font-mono text-slate-400 shrink-0">
                          {item.date}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-500 truncate">From: {item.from}</p>
                      {item.snippet && (
                        <p className="text-slate-600 line-clamp-2">{item.snippet}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Inline Timeline Composer + Activity History */}
          <section className="border border-slate-200 rounded-xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <h3 className="text-xs font-semibold text-slate-700">
                Activity Timeline &amp; Quick Logger
              </h3>
              {!readOnly && targetContactForOutreach?.phone && (() => {
                const waQuickUrl = buildWhatsAppLaunchUrl({
                  phone: targetContactForOutreach.phone,
                  message: `Hi ${targetContactForOutreach.firstName || 'there'}, following up from Veylo CRM.`,
                  defaultCountryCode,
                });
                return (
                  <div className="flex items-center gap-2 text-xs">
                    {waQuickUrl && (
                      <a
                        href={isDemoMode ? '#demo-locked' : waQuickUrl}
                        target={isDemoMode ? undefined : '_blank'}
                        rel="noopener noreferrer"
                        onClick={(e) => {
                          if (isDemoMode) {
                            e.preventDefault();
                            onRequireAuth?.('Live Email & WhatsApp Outreach');
                          }
                        }}
                        className="px-2 py-1 text-emerald-700 border border-emerald-200 hover:bg-emerald-50 rounded-md"
                      >
                        Send via WhatsApp
                      </a>
                    )}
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
                      className="px-2 py-1 text-blue-700 border border-blue-200 hover:bg-blue-50 rounded-md"
                    >
                      SMS
                    </a>
                  </div>
                );
              })()}
            </div>

            {!readOnly && (
            <form onSubmit={handleLogSubmit} className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1 p-0.5 bg-white border border-slate-200 rounded-lg">
                  {(['Note', 'Call', 'Email', 'WhatsApp', 'SMS', 'Task'] as ActivityType[]).map(
                    (t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setComposerType(t)}
                        className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                          composerType === t
                            ? 'bg-slate-900 text-white'
                            : 'text-slate-600 hover:text-slate-900'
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
                    value={composerDueDate}
                    onChange={(e) => setComposerDueDate(e.target.value)}
                    className="h-7 px-2 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded-md"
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
                className="w-full h-8 px-2.5 text-sm bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
              />
              <textarea
                rows={2}
                maxLength={FIELD_LIMITS.activityBody}
                value={composerBody}
                onChange={(e) => setComposerBody(e.target.value)}
                placeholder="Notes, call takeaways, or next steps..."
                className="w-full p-2.5 text-xs bg-white border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
              />
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={submittingLog || !composerSubject.trim()}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-md cursor-pointer"
                >
                  {submittingLog ? 'Saving...' : `Save ${composerType}`}
                </button>
              </div>
            </form>
            )}

            <div className="mt-4 divide-y divide-slate-100">
              {relatedActivities.length === 0 ? (
                <p className="py-4 text-xs text-slate-500 text-center">
                  No logged activities for this record yet.
                </p>
              ) : (
                relatedActivities.map((act) => {
                  const overdue = act.status === 'Open' && isOverdue(act.dueDate);
                  return (
                    <div key={act.id} className="py-3 flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <MessageSquare className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                            <span className="font-medium text-slate-700">{act.type}</span>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {formatShortDate(act.dueDate)}
                            </span>
                            {act.status === 'Completed' ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="text-emerald-700 font-medium">
                                  Completed{act.outcome ? ` (${act.outcome})` : ''}
                                </span>
                              </>
                            ) : overdue ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="text-red-700 font-medium">Overdue</span>
                              </>
                            ) : (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="text-amber-700 font-medium">Open</span>
                              </>
                            )}
                          </div>
                          <p className="mt-0.5 text-sm font-medium text-slate-900">
                            {act.subject}
                          </p>
                          {act.body && (
                            <p className="mt-1 text-xs text-slate-600 whitespace-pre-line">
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
                          className="px-2 py-1 text-xs font-medium text-emerald-700 border border-slate-200 hover:bg-emerald-50 rounded-md inline-flex items-center gap-1 shrink-0 cursor-pointer"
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

        <FilePreviewModal file={previewFile} onClose={() => setPreviewFile(null)} />

        {/* Sticky Drawer Footer */}
        <div className="shrink-0 px-5 sm:px-6 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-3">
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
                className="h-9 px-3 text-xs font-medium text-blue-700 bg-white border border-blue-200 hover:bg-blue-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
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
                className="h-9 px-3 text-xs font-medium text-blue-700 bg-white border border-blue-200 hover:bg-blue-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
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
                className="h-9 px-3.5 text-xs font-semibold text-amber-950 bg-amber-100 border border-amber-300 hover:bg-amber-200 rounded-lg whitespace-nowrap cursor-pointer"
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
                className="h-9 px-3.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Edit3 className="w-3.5 h-3.5" />
                <span>Edit</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="h-9 px-4 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg whitespace-nowrap cursor-pointer"
            >
              Done
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
};
