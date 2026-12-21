import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Eye,
  FilePlus2,
  History,
  Loader2,
  Mail,
  MessageCircle,
  RotateCcw,
  Search,
  Send,
  Settings2,
  Sparkles,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { WhatsAppOutreachView } from './WhatsAppOutreachView';
import {
  OUTREACH_HISTORY_CAMPAIGN_NAME,
  type BackgroundJobRecord,
  type OutreachBatchJobPayload,
} from '../hooks/useBackgroundJobs';
import type { CrmActions } from '../hooks/useCrmData';
import { listEmailSenders, sendEmailWithSender } from '../lib/emailSendersClient';
import {
  OUTREACH_EMAIL_CATEGORIES,
  OUTREACH_EMAIL_TEMPLATES,
  buildMergeFieldCatalog,
  extractMergeTokens,
  renderCanonicalMergeFields,
  validateMergeFieldsForRecipients,
  type EmailOutreachCategoryId,
  type OutreachTemplate,
} from '../lib/outreachTemplates';
import {
  Campaign,
  Company,
  Contact,
  CustomFieldDefinition,
  EmailProviderId,
  EmailSenderAccountPublic,
  OutreachCampaignRunRecord,
} from '../types/crm';
import { todayISO } from '../utils/formatters';
import {
  MergeFieldChipEditor,
  type MergeFieldChipEditorHandle,
} from './MergeFieldChipEditor';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';

type RecipientSelectionMode = 'all' | 'leads' | 'select' | 'filter';

interface OutreachViewProps {
  contacts: Contact[];
  companies: Company[];
  campaigns?: Campaign[];
  customFields?: CustomFieldDefinition[];
  actions?: CrmActions;
  workspaceId?: string;
  defaultSenderName?: string;
  defaultBookingUrl?: string;
  pendingBookingSnippet?: string | null;
  onConsumeBookingSnippet?: () => void;
  outreachJobs?: BackgroundJobRecord[];
  onEnqueueOutreachBatch?: (payload: OutreachBatchJobPayload, label: string) => Promise<void>;
  onJumpToContact?: (contactId: string) => void;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
  activeEmailProvider?: EmailProviderId;
  emailSenders?: EmailSenderAccountPublic[];
  onOpenEmailSettings?: () => void;
}

const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function formatContactName(contact: Contact): string {
  const full = `${contact.firstName} ${contact.lastName}`.trim();
  return full || contact.email || 'Unnamed Contact';
}

function getFriendlyStatus(status: string): {
  label: string;
  className: string;
} {
  switch (status) {
    case 'sent':
      return {
        label: 'Sent',
        className:
          'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70',
      };
    case 'failed':
      return {
        label: 'Failed',
        className:
          'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800/70',
      };
    case 'skipped':
      return {
        label: 'Skipped',
        className:
          'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70',
      };
    case 'delivery_unknown':
      return {
        label: 'Needs Check',
        className:
          'bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-200 border-amber-300 dark:border-amber-700',
      };
    case 'cancelled':
      return {
        label: 'Cancelled',
        className:
          'bg-slate-100 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700',
      };
    case 'queued':
      return {
        label: 'Queued',
        className:
          'bg-slate-100 dark:bg-slate-800/60 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700',
      };
    default:
      return {
        label: 'Sending',
        className:
          'bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border-blue-200 dark:border-blue-800/70',
      };
  }
}

export const OutreachView: React.FC<OutreachViewProps> = ({
  contacts,
  companies,
  campaigns = [],
  customFields = [],
  actions,
  workspaceId = 'demo-workspace',
  defaultSenderName = '',
  defaultBookingUrl = '',
  pendingBookingSnippet,
  onConsumeBookingSnippet,
  outreachJobs = [],
  onEnqueueOutreachBatch,
  onJumpToContact,
  isDemoMode = false,
  onRequireAuth,
  emailSenders: propEmailSenders,
  onOpenEmailSettings,
}) => {
  const [viewMode, setViewMode] = useState<'compose' | 'history'>('compose');
  const [outreachTab, setOutreachTab] = useState<'email' | 'whatsapp'>('email');

  // Connected sender accounts (reuses Gmail, Outlook, SMTP backend)
  const [fetchedSenders, setFetchedSenders] = useState<EmailSenderAccountPublic[]>([]);
  const [loadingSenders, setLoadingSenders] = useState(false);
  const emailSenders = propEmailSenders ?? fetchedSenders;
  const connectedSenders = useMemo(
    () => emailSenders.filter((s) => s.status === 'connected'),
    [emailSenders]
  );
  const [selectedSenderId, setSelectedSenderId] = useState<string>('');

  useEffect(() => {
    if (propEmailSenders !== undefined || isDemoMode) return;
    let cancelled = false;
    setLoadingSenders(true);
    listEmailSenders(workspaceId)
      .then((list) => {
        if (!cancelled) setFetchedSenders(list);
      })
      .catch(() => {
        if (!cancelled) setFetchedSenders([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingSenders(false);
      });
    return () => {
      cancelled = true;
    };
  }, [propEmailSenders, workspaceId, isDemoMode]);

  useEffect(() => {
    if (connectedSenders.length === 0) {
      setSelectedSenderId('');
      return;
    }
    const stillValid = connectedSenders.some((s) => s.id === selectedSenderId);
    if (!stillValid) {
      const preferred = connectedSenders.find((s) => s.isDefault) || connectedSenders[0];
      setSelectedSenderId(preferred.id);
    }
  }, [connectedSenders, selectedSenderId]);

  const activeSender = useMemo(
    () => connectedSenders.find((s) => s.id === selectedSenderId) || null,
    [connectedSenders, selectedSenderId]
  );

  // Step 1 — Recipients
  const [selectionMode, setSelectionMode] = useState<RecipientSelectionMode>('select');
  const [recipientSearch, setRecipientSearch] = useState('');
  const [selectedContactIds, setSelectedContactIds] = useState<string[]>([]);
  const [deselectedContactIds, setDeselectedContactIds] = useState<string[]>([]);
  const [filterLifecycle, setFilterLifecycle] = useState<string>('all');
  const [filterLeadStatus, setFilterLeadStatus] = useState<string>('all');
  const [filterCompany, setFilterCompany] = useState<string>('all');
  const [filterTag, setFilterTag] = useState<string>('all');
  const [filterOptStatus, setFilterOptStatus] = useState<'all' | 'subscribed' | 'opted_out'>('all');

  // Step 2 — Template (Email-only)
  const [templateCategory, setTemplateCategory] = useState<'all' | EmailOutreachCategoryId>('all');
  const [templateSearch, setTemplateSearch] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    OUTREACH_EMAIL_TEMPLATES[0]?.id || 'blank'
  );
  const [subject, setSubject] = useState<string>(OUTREACH_EMAIL_TEMPLATES[0]?.subject || '');
  const [body, setBody] = useState<string>(OUTREACH_EMAIL_TEMPLATES[0]?.body || '');

  // Step 3 — Personalize & Preview
  const [senderName, setSenderName] = useState(defaultSenderName);
  const [bookingLink, setBookingLink] = useState(defaultBookingUrl);
  const [previewContactId, setPreviewContactId] = useState<string>('');
  const [activeEditorTarget, setActiveEditorTarget] = useState<'subject' | 'body'>('body');
  const subjectEditorRef = useRef<MergeFieldChipEditorHandle>(null);
  const bodyEditorRef = useRef<MergeFieldChipEditorHandle>(null);

  useEffect(() => {
    if (!senderName && defaultSenderName) setSenderName(defaultSenderName);
  }, [defaultSenderName, senderName]);

  useEffect(() => {
    if (!bookingLink && defaultBookingUrl) setBookingLink(defaultBookingUrl);
  }, [defaultBookingUrl, bookingLink]);

  useEffect(() => {
    if (!pendingBookingSnippet) return;
    setBookingLink(pendingBookingSnippet);
    if (!body.includes('{{booking_link}}')) {
      setBody((prev) =>
        prev.trim()
          ? `${prev.trim()}\n\nBook a time directly: {{booking_link}}`
          : 'Book a time directly: {{booking_link}}'
      );
    }
    onConsumeBookingSnippet?.();
  }, [pendingBookingSnippet, body, onConsumeBookingSnippet]);

  // Step 4 & 5 — Confirm, Send, Results
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sendingSingle, setSendingSingle] = useState(false);
  const [sendingBatch, setSendingBatch] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [latestSingleResult, setLatestSingleResult] = useState<{
    contactId: string;
    contactName: string;
    email: string;
    subject: string;
    status: 'sent' | 'failed';
    error?: string;
    sentAt: string;
  } | null>(null);
  const [selectedHistoryRunId, setSelectedHistoryRunId] = useState<string | null>(null);
  const [pendingRetry, setPendingRetry] = useState<{
    sourceLabel: string;
    targetRecipients: Contact[];
    alreadySentCount: number;
    skippedCount: number;
    excludedOptOutCount: number;
    unknownCount: number;
    originalSubject?: string;
    originalBody?: string;
    originalSenderAccountId?: string;
    originalSenderEmail?: string;
    hasOriginalSnapshot: boolean;
    useEditorContent: boolean;
    acknowledgeDuplicateRisk: boolean;
    includesUnknown: boolean;
  } | null>(null);
  const [retryError, setRetryError] = useState<string | null>(null);

  const confirmDialogRef = useAccessibleDialog<HTMLDivElement>({
    isOpen: confirmOpen,
    onClose: () => {
      if (!sendingSingle && !sendingBatch) setConfirmOpen(false);
    },
    returnFocusOnClose: true,
  });

  const retryDialogRef = useAccessibleDialog<HTMLDivElement>({
    isOpen: pendingRetry !== null,
    onClose: () => {
      if (!sendingBatch) {
        setPendingRetry(null);
        setRetryError(null);
      }
    },
    returnFocusOnClose: true,
  });

  // Available filter values
  const availableCompanies = useMemo(() => {
    const names = new Set<string>();
    for (const c of contacts) {
      if (c.companyName?.trim()) names.add(c.companyName.trim());
    }
    for (const co of companies) {
      if (co.name?.trim()) names.add(co.name.trim());
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [contacts, companies]);

  const availableTags = useMemo(() => {
    const tags = new Set<string>();
    for (const c of contacts) {
      for (const t of c.tags || []) {
        if (t.trim()) tags.add(t.trim());
      }
    }
    return Array.from(tags).sort((a, b) => a.localeCompare(b));
  }, [contacts]);

  // Filtered candidate list according to mode + search
  const candidateContacts = useMemo(() => {
    const q = recipientSearch.trim().toLowerCase();
    return contacts.filter((c) => {
      if (selectionMode === 'leads' && c.lifecycleStage !== 'Lead') {
        return false;
      }
      if (selectionMode === 'filter') {
        if (filterLifecycle !== 'all' && c.lifecycleStage !== filterLifecycle) return false;
        if (filterLeadStatus !== 'all' && c.leadStatus !== filterLeadStatus) return false;
        if (
          filterCompany !== 'all' &&
          (c.companyName || '').trim().toLowerCase() !== filterCompany.toLowerCase()
        ) {
          return false;
        }
        if (filterTag !== 'all' && !(c.tags || []).includes(filterTag)) return false;
        if (filterOptStatus === 'subscribed' && c.emailOptOut) return false;
        if (filterOptStatus === 'opted_out' && !c.emailOptOut) return false;
      }
      if (q) {
        const hay = `${c.firstName} ${c.lastName} ${c.email} ${c.companyName} ${(c.tags || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    contacts,
    selectionMode,
    recipientSearch,
    filterLifecycle,
    filterLeadStatus,
    filterCompany,
    filterTag,
    filterOptStatus,
  ]);

  // Effective selected contacts before eligibility check
  const rawSelectedContacts = useMemo(() => {
    if (selectionMode === 'select') {
      const idSet = new Set(selectedContactIds);
      return contacts.filter((c) => idSet.has(c.id));
    }
    const deselectedSet = new Set(deselectedContactIds);
    return candidateContacts.filter((c) => !deselectedSet.has(c.id));
  }, [selectionMode, selectedContactIds, deselectedContactIds, contacts, candidateContacts]);

  // Deduplicate & exclude invalid / unsubscribed emails cleanly
  const { eligibleRecipients, excludedRecipients } = useMemo(() => {
    const eligible: Contact[] = [];
    const excluded: Array<{ contact: Contact; reason: 'Missing email' | 'Invalid email' | 'Unsubscribed' | 'Duplicate email' }> = [];
    const seenEmails = new Set<string>();

    for (const contact of rawSelectedContacts) {
      const email = String(contact.email || '').trim().toLowerCase();
      if (!email) {
        excluded.push({ contact, reason: 'Missing email' });
        continue;
      }
      if (!SIMPLE_EMAIL_REGEX.test(email)) {
        excluded.push({ contact, reason: 'Invalid email' });
        continue;
      }
      if (contact.emailOptOut) {
        excluded.push({ contact, reason: 'Unsubscribed' });
        continue;
      }
      if (seenEmails.has(email)) {
        excluded.push({ contact, reason: 'Duplicate email' });
        continue;
      }
      seenEmails.add(email);
      eligible.push(contact);
    }

    return { eligibleRecipients: eligible, excludedRecipients: excluded };
  }, [rawSelectedContacts]);

  // Keep preview recipient aligned
  const previewContact = useMemo(() => {
    const match = eligibleRecipients.find((c) => c.id === previewContactId);
    if (match) return match;
    if (eligibleRecipients.length > 0) return eligibleRecipients[0];
    return contacts[0] || null;
  }, [eligibleRecipients, previewContactId, contacts]);

  const mergeFieldCatalog = useMemo(
    () => buildMergeFieldCatalog(customFields),
    [customFields]
  );

  const usedTokens = useMemo(
    () => Array.from(new Set([...extractMergeTokens(subject), ...extractMergeTokens(body)])),
    [subject, body]
  );

  const mergeContext = useMemo(
    () => ({
      senderName: senderName.trim() || activeSender?.label || '',
      bookingLink: bookingLink.trim(),
    }),
    [senderName, bookingLink, activeSender]
  );

  const previewSubject = useMemo(
    () => renderCanonicalMergeFields(subject, previewContact, mergeContext, customFields).text,
    [subject, previewContact, mergeContext, customFields]
  );

  const previewBody = useMemo(
    () => renderCanonicalMergeFields(body, previewContact, mergeContext, customFields).text,
    [body, previewContact, mergeContext, customFields]
  );

  const missingFieldIssues = useMemo(
    () =>
      eligibleRecipients.length > 0
        ? validateMergeFieldsForRecipients(
            subject,
            body,
            eligibleRecipients,
            mergeContext,
            customFields
          )
        : [],
    [subject, body, eligibleRecipients, mergeContext, customFields]
  );

  const filteredTemplates = useMemo(() => {
    const q = templateSearch.trim().toLowerCase();
    return OUTREACH_EMAIL_TEMPLATES.filter((t) => {
      if (templateCategory !== 'all' && t.category !== templateCategory) return false;
      if (q) {
        const hay = `${t.title} ${t.description} ${t.subject || ''} ${t.body}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [templateCategory, templateSearch]);

  // Sent history strictly from BYOS campaigns
  const historyRuns = useMemo(() => {
    const runs: OutreachCampaignRunRecord[] = [];
    for (const c of campaigns) {
      if (Array.isArray(c.outreachHistory)) {
        for (const run of c.outreachHistory) {
          if (run.channel === 'Email') runs.push(run);
        }
      }
    }
    return runs.sort(
      (a, b) => new Date(b.executedAt).getTime() - new Date(a.executedAt).getTime()
    );
  }, [campaigns]);

  const activeOutreachJob = useMemo(() => {
    if (outreachJobs.length === 0) return null;
    return outreachJobs[0];
  }, [outreachJobs]);

  const selectedHistoryRun = useMemo(
    () => historyRuns.find((r) => r.id === selectedHistoryRunId) || null,
    [historyRuns, selectedHistoryRunId]
  );

  const handleToggleRecipient = (contactId: string) => {
    if (selectionMode === 'select') {
      setSelectedContactIds((prev) =>
        prev.includes(contactId) ? prev.filter((id) => id !== contactId) : [...prev, contactId]
      );
      return;
    }
    setDeselectedContactIds((prev) =>
      prev.includes(contactId) ? prev.filter((id) => id !== contactId) : [...prev, contactId]
    );
  };

  const handleModeChange = (mode: RecipientSelectionMode) => {
    setSelectionMode(mode);
    setDeselectedContactIds([]);
    if (mode === 'select' && selectedContactIds.length === 0 && contacts.length > 0) {
      // Keep selection empty until user checks contacts
      setSelectedContactIds([]);
    }
  };

  const handleSelectAllVisible = () => {
    if (selectionMode === 'select') {
      const visibleIds = candidateContacts.map((c) => c.id);
      setSelectedContactIds((prev) => Array.from(new Set([...prev, ...visibleIds])));
    } else {
      setDeselectedContactIds([]);
    }
  };

  const handleClearSelection = () => {
    if (selectionMode === 'select') {
      setSelectedContactIds([]);
    } else {
      setDeselectedContactIds(candidateContacts.map((c) => c.id));
    }
  };

  const handleApplyTemplate = (template: OutreachTemplate) => {
    setSelectedTemplateId(template.id);
    setSubject(template.subject || '');
    setBody(template.body);
  };

  const handleStartBlank = () => {
    setSelectedTemplateId('blank');
    setSubject('');
    setBody('');
  };

  const handleInsertField = (tokenKey: string) => {
    if (activeEditorTarget === 'subject') {
      subjectEditorRef.current?.insertToken(tokenKey);
    } else {
      bodyEditorRef.current?.insertToken(tokenKey);
    }
  };

  const isRecipientChecked = (contactId: string): boolean => {
    if (selectionMode === 'select') {
      return selectedContactIds.includes(contactId);
    }
    return !deselectedContactIds.includes(contactId);
  };

  const isSingleSend = eligibleRecipients.length === 1;
  const canOpenConfirm =
    eligibleRecipients.length > 0 &&
    subject.trim().length > 0 &&
    body.trim().length > 0 &&
    missingFieldIssues.length === 0 &&
    Boolean(activeSender || isDemoMode);

  const primaryCtaLabel =
    eligibleRecipients.length === 0
      ? 'Select Recipients to Send'
      : isSingleSend
        ? 'Send Email'
        : `Send to ${eligibleRecipients.length} Contacts`;

  // Persist single-send history into BYOS "Outreach Email History" container
  const persistSingleRunToByos = async (record: {
    contact: Contact;
    emailSubject: string;
    status: 'sent' | 'failed';
    error?: string;
    sentAt: string;
  }) => {
    if (!actions) return;
    let targetCampaign = campaigns.find(
      (c) =>
        c.kind === 'Email Template' &&
        c.name.trim().toLowerCase() === OUTREACH_HISTORY_CAMPAIGN_NAME.toLowerCase()
    );
    let targetId = targetCampaign?.id || '';
    if (!targetCampaign) {
      targetId = await actions.createCampaign({
        kind: 'Email Template',
        name: OUTREACH_HISTORY_CAMPAIGN_NAME,
        subject: 'Sent Outreach Emails',
        body: 'Automatic BYOS history of sent single and bulk outreach emails.',
        status: 'Active',
        sentCount: 0,
        replyCount: 0,
        conversionCount: 0,
        mappedCustomFieldIds: [],
      });
    }
    const runRecord: OutreachCampaignRunRecord = {
      id: `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      campaignId: targetId,
      campaignName: record.emailSubject || OUTREACH_HISTORY_CAMPAIGN_NAME,
      channel: 'Email',
      subjectTemplate: subject,
      bodyTemplate: body,
      senderAccountId: activeSender?.id,
      senderEmail: activeSender?.email,
      executedAt: record.sentAt,
      totalRecipients: 1,
      sentCount: record.status === 'sent' ? 1 : 0,
      failedCount: record.status === 'failed' ? 1 : 0,
      skippedCount: 0,
      unknownCount: 0,
      recipientResults: [
        {
          contactId: record.contact.id,
          contactName: formatContactName(record.contact),
          email: record.contact.email,
          status: record.status,
          error: record.error,
          deliveredAt: record.status === 'sent' ? record.sentAt : undefined,
        },
      ],
    };
    const existingHistory = Array.isArray(targetCampaign?.outreachHistory)
      ? targetCampaign.outreachHistory
      : [];
    await actions.updateCampaign(targetId, {
      sentCount: (targetCampaign?.sentCount || 0) + (record.status === 'sent' ? 1 : 0),
      outreachHistory: [runRecord, ...existingHistory].slice(0, 100),
    });
  };

  const handleConfirmSend = async () => {
    setSendError(null);
    if (isDemoMode) {
      setConfirmOpen(false);
      onRequireAuth?.('Sending Real Outreach Emails');
      return;
    }
    if (!activeSender) {
      setSendError('Connect an email account to start sending.');
      return;
    }
    if (eligibleRecipients.length === 0) {
      setSendError('Select at least one valid recipient.');
      return;
    }

    if (isSingleSend) {
      const target = eligibleRecipients[0];
      const renderedSubject = renderCanonicalMergeFields(
        subject,
        target,
        mergeContext,
        customFields
      ).text;
      const renderedBody = renderCanonicalMergeFields(
        body,
        target,
        mergeContext,
        customFields
      ).text;

      setSendingSingle(true);
      try {
        const res = await sendEmailWithSender({
          workspaceId,
          senderId: activeSender.id,
          to: target.email.trim(),
          subject: renderedSubject,
          body: renderedBody,
          fromName: mergeContext.senderName || undefined,
        });
        const sentAt = res.sentAt || new Date().toISOString();

        // Log CRM activity strictly AFTER provider confirmed acceptance
        if (actions) {
          await actions.createActivity({
            type: 'Email',
            subject: renderedSubject,
            body: renderedBody,
            status: 'Completed',
            priority: 'Medium',
            dueDate: todayISO(),
            outcome: `Email sent via ${activeSender.email}`,
            contactId: target.id,
            contactName: formatContactName(target),
            companyId: target.companyId || '',
            companyName: target.companyName || '',
            dealId: '',
            dealTitle: '',
          });
          await actions.updateContact(target.id, {
            lastContactedAt: todayISO(),
            leadStatus: target.leadStatus === 'New' ? 'Attempted' : target.leadStatus,
          });
          await persistSingleRunToByos({
            contact: target,
            emailSubject: renderedSubject,
            status: 'sent',
            sentAt,
          });
        }

        setLatestSingleResult({
          contactId: target.id,
          contactName: formatContactName(target),
          email: target.email,
          subject: renderedSubject,
          status: 'sent',
          sentAt,
        });
        setConfirmOpen(false);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to send email.';
        setSendError(msg);
        setLatestSingleResult({
          contactId: target.id,
          contactName: formatContactName(target),
          email: target.email,
          subject: renderedSubject,
          status: 'failed',
          error: msg,
          sentAt: new Date().toISOString(),
        });
        if (actions) {
          await persistSingleRunToByos({
            contact: target,
            emailSubject: renderedSubject,
            status: 'failed',
            error: msg,
            sentAt: new Date().toISOString(),
          }).catch(() => undefined);
        }
      } finally {
        setSendingSingle(false);
      }
      return;
    }

    // Multiple recipients -> existing bulk personalized email path
    if (!onEnqueueOutreachBatch) {
      setSendError('Bulk email sending is unavailable right now.');
      return;
    }

    setSendingBatch(true);
    try {
      const existingHistoryCampaign = campaigns.find(
        (c) =>
          c.kind === 'Email Template' &&
          c.name.trim().toLowerCase() === OUTREACH_HISTORY_CAMPAIGN_NAME.toLowerCase()
      );
      const campaignId = existingHistoryCampaign?.id || 'outreach-email-history';
      const label = subject.trim().slice(0, 60) || 'Outreach Email';

      await onEnqueueOutreachBatch(
        {
          campaignId,
          campaignName: label,
          channel: 'Email',
          subjectTemplate: subject,
          bodyTemplate: body,
          senderAccountId: activeSender.id,
          senderName: mergeContext.senderName || undefined,
          bookingLink: mergeContext.bookingLink || undefined,
          recipients: eligibleRecipients.map((c) => ({
            contactId: c.id,
            firstName: c.firstName,
            lastName: c.lastName,
            email: c.email,
            phone: c.phone,
            companyName: c.companyName,
            customValues: c.customValues,
            emailOptOut: Boolean(c.emailOptOut),
          })),
        },
        label
      );
      setLatestSingleResult(null);
      setConfirmOpen(false);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Unable to start email send.');
    } finally {
      setSendingBatch(false);
    }
  };

  const openRetryConfirmation = (options: {
    failedIds: string[];
    run?: OutreachCampaignRunRecord;
    sourceLabel?: string;
    includesUnknown?: boolean;
  }) => {
    setRetryError(null);
    const { run, sourceLabel, includesUnknown = false } = options;

    if (isDemoMode) {
      onRequireAuth?.('Retrying Failed Emails');
      return;
    }

    // Never allow already-sent recipients from the run to be retried
    const sentIdSet = new Set(
      (run?.recipientResults || [])
        .filter((r) => r.status === 'sent')
        .map((r) => r.contactId)
    );
    const targetIdSet = new Set(
      options.failedIds.filter((id) => Boolean(id) && !sentIdSet.has(id))
    );

    const eligible: Contact[] = [];
    let excludedOptOutCount = 0;
    const seenEmails = new Set<string>();
    for (const c of contacts) {
      if (!targetIdSet.has(c.id)) continue;
      if (c.emailOptOut) {
        excludedOptOutCount += 1;
        continue;
      }
      const normEmail = c.email?.trim().toLowerCase() || '';
      if (!normEmail || !SIMPLE_EMAIL_REGEX.test(normEmail) || seenEmails.has(normEmail)) {
        continue;
      }
      seenEmails.add(normEmail);
      eligible.push(c);
    }

    if (eligible.length === 0) {
      return;
    }

    const originalSubject = run?.subjectTemplate?.trim() ? run.subjectTemplate : undefined;
    const originalBody = run?.bodyTemplate?.trim() ? run.bodyTemplate : undefined;
    const hasOriginalSnapshot = Boolean(originalSubject && originalBody);

    setPendingRetry({
      sourceLabel: sourceLabel || run?.campaignName || 'Previous Outreach Send',
      targetRecipients: eligible,
      alreadySentCount: run ? run.sentCount : 0,
      skippedCount: run ? run.skippedCount : 0,
      excludedOptOutCount,
      unknownCount: run
        ? run.unknownCount ?? run.recipientResults.filter((r) => r.status === 'delivery_unknown').length
        : 0,
      originalSubject,
      originalBody,
      originalSenderAccountId: run?.senderAccountId,
      originalSenderEmail: run?.senderEmail,
      hasOriginalSnapshot,
      useEditorContent: !hasOriginalSnapshot,
      acknowledgeDuplicateRisk: !includesUnknown,
      includesUnknown,
    });
  };

  const handleConfirmRetry = async () => {
    if (!pendingRetry) return;
    setRetryError(null);

    if (pendingRetry.includesUnknown && !pendingRetry.acknowledgeDuplicateRisk) {
      setRetryError('Please confirm that you understand the duplicate delivery risk before resending.');
      return;
    }

    const effectiveSubject = pendingRetry.useEditorContent
      ? subject
      : pendingRetry.originalSubject || '';
    const effectiveBody = pendingRetry.useEditorContent
      ? body
      : pendingRetry.originalBody || '';

    if (!effectiveSubject.trim() || !effectiveBody.trim()) {
      setRetryError('Subject and email body are required to retry.');
      return;
    }

    const preferredSender =
      !pendingRetry.useEditorContent && pendingRetry.originalSenderAccountId
        ? connectedSenders.find((s) => s.id === pendingRetry.originalSenderAccountId)
        : undefined;
    const retrySender = preferredSender || activeSender;

    if (!retrySender) {
      setRetryError('Connect an authorized email sender account before retrying.');
      return;
    }

    if (!onEnqueueOutreachBatch) {
      setRetryError('Background email sending is unavailable right now.');
      return;
    }

    setSendingBatch(true);
    try {
      const retryPrefix = pendingRetry.useEditorContent ? 'Modified Retry' : 'Retry';
      await onEnqueueOutreachBatch(
        {
          campaignId:
            campaigns.find(
              (c) =>
                c.kind === 'Email Template' &&
                c.name.trim().toLowerCase() === OUTREACH_HISTORY_CAMPAIGN_NAME.toLowerCase()
            )?.id || 'outreach-email-history',
          campaignName: `${retryPrefix}: ${effectiveSubject.trim().slice(0, 50) || 'Outreach Email'}`,
          channel: 'Email',
          subjectTemplate: effectiveSubject,
          bodyTemplate: effectiveBody,
          senderAccountId: retrySender.id,
          senderName: mergeContext.senderName || undefined,
          bookingLink: mergeContext.bookingLink || undefined,
          recipients: pendingRetry.targetRecipients.map((c) => ({
            contactId: c.id,
            firstName: c.firstName,
            lastName: c.lastName,
            email: c.email,
            phone: c.phone,
            companyName: c.companyName,
            customValues: c.customValues,
            emailOptOut: Boolean(c.emailOptOut),
          })),
        },
        `${retryPrefix}: ${effectiveSubject.trim().slice(0, 48)}`
      );
      setPendingRetry(null);
      setRetryError(null);
    } catch (err) {
      setRetryError(err instanceof Error ? err.message : 'Unable to start retry send.');
    } finally {
      setSendingBatch(false);
    }
  };

  const handleRetryFailedIds = async (failedIds: string[]) => {
    openRetryConfirmation({ failedIds });
  };

  const handleRetrySingleFailed = async () => {
    if (!latestSingleResult || latestSingleResult.status !== 'failed') return;
    openRetryConfirmation({
      failedIds: [latestSingleResult.contactId],
      sourceLabel: latestSingleResult.subject || 'Failed Email',
      run: {
        id: 'single_latest',
        campaignId: 'outreach-email-history',
        campaignName: latestSingleResult.subject || 'Failed Email',
        channel: 'Email',
        subjectTemplate: subject,
        bodyTemplate: body,
        senderAccountId: activeSender?.id,
        senderEmail: activeSender?.email,
        executedAt: latestSingleResult.sentAt,
        totalRecipients: 1,
        sentCount: 0,
        failedCount: 1,
        skippedCount: 0,
        unknownCount: 0,
        recipientResults: [
          {
            contactId: latestSingleResult.contactId,
            contactName: latestSingleResult.contactName,
            email: latestSingleResult.email,
            status: 'failed',
            error: latestSingleResult.error,
          },
        ],
      },
    });
  };

  const showSenderNameInput = usedTokens.includes('sender_name');
  const showBookingLinkInput = usedTokens.includes('booking_link');

  return (
    <div className="space-y-4 min-w-0" data-testid="outreach-page">
      {/* Unified Outreach Tabs */}
      <div className="flex items-center gap-2 border-b border-light-outline-variant dark:border-dark-outline-variant pb-3">
        <button
          type="button"
          role="tab"
          aria-selected={outreachTab === 'email'}
          data-testid="outreach-tab-email"
          onClick={() => setOutreachTab('email')}
          className={`px-4 py-2 text-xs font-semibold rounded-lg inline-flex items-center gap-2 transition-colors cursor-pointer ${
            outreachTab === 'email'
              ? 'bg-light-primary text-light-on-primary dark:bg-dark-primary dark:text-dark-on-primary'
              : 'bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-white'
          }`}
        >
          <Mail className="w-4 h-4" />
          <span>Email</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={outreachTab === 'whatsapp'}
          data-testid="outreach-tab-whatsapp"
          onClick={() => setOutreachTab('whatsapp')}
          className={`px-4 py-2 text-xs font-semibold rounded-lg inline-flex items-center gap-2 transition-colors cursor-pointer ${
            outreachTab === 'whatsapp'
              ? 'bg-light-primary text-light-on-primary dark:bg-dark-primary dark:text-dark-on-primary'
              : 'bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-white'
          }`}
        >
          <MessageCircle className="w-4 h-4" />
          <span>WhatsApp</span>
        </button>
      </div>

      {outreachTab === 'whatsapp' ? (
        <WhatsAppOutreachView
          contacts={contacts}
          defaultSenderName={defaultSenderName}
          actions={actions}
          onJumpToContact={onJumpToContact}
        />
      ) : (
        <div className="space-y-4 min-w-0">
          {/* Compact Header Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-light-outline-variant dark:border-dark-outline-variant">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Mail className="w-4 h-4 text-light-primary dark:text-dark-primary shrink-0" />
                <h2 className="text-base font-semibold text-light-on-surface dark:text-dark-on-surface font-headline truncate">
                  Email Outreach
                </h2>
              </div>
              <p className="text-xs text-light-on-surface-variant dark:text-light-on-surface-variant/75 mt-0.5">
                Select contacts, pick a template, personalize with CRM fields, and send.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
          {/* Sender Account Selector */}
          {connectedSenders.length > 0 ? (
            <label className="inline-flex items-center gap-1.5 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
              <span className="hidden sm:inline font-medium">From:</span>
              <select
                data-testid="outreach-sender-select"
                value={selectedSenderId}
                onChange={(e) => setSelectedSenderId(e.target.value)}
                className="h-8 px-2.5 text-xs rounded-lg bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface max-w-[240px]"
              >
                {connectedSenders.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.email} ({s.provider.toUpperCase()})
                  </option>
                ))}
              </select>
            </label>
          ) : loadingSenders ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant px-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Checking email accounts...
            </span>
          ) : (
            <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/40 text-xs text-amber-800 dark:text-amber-200">
              <span>Connect an email account to start sending.</span>
              {onOpenEmailSettings && (
                <button
                  type="button"
                  onClick={onOpenEmailSettings}
                  className="inline-flex items-center gap-1 font-semibold underline cursor-pointer whitespace-nowrap"
                >
                  <Settings2 className="w-3 h-3" />
                  Connect
                </button>
              )}
            </div>
          )}

          {/* Compose / Sent History Switch */}
          <div className="inline-flex items-center p-0.5 rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant">
            <button
              type="button"
              data-testid="outreach-tab-compose"
              onClick={() => setViewMode('compose')}
              className={`h-7 px-2.5 text-xs font-medium rounded-md inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                viewMode === 'compose'
                  ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant'
                  : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
              }`}
            >
              <Send className="w-3.5 h-3.5" />
              <span>Compose</span>
            </button>
            <button
              type="button"
              data-testid="outreach-tab-history"
              onClick={() => setViewMode('history')}
              className={`h-7 px-2.5 text-xs font-medium rounded-md inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                viewMode === 'history'
                  ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant'
                  : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>History</span>
              {historyRuns.length > 0 && (
                <span className="font-mono text-[10px] opacity-75">{historyRuns.length}</span>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Live Single Send Outcome Banner */}
      {viewMode === 'compose' && latestSingleResult && (
        <div
          data-testid="outreach-single-result"
          className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 rounded-lg border text-xs ${
            latestSingleResult.status === 'sent'
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800/70 text-emerald-800 dark:text-emerald-200'
              : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800/70 text-red-800 dark:text-red-200'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {latestSingleResult.status === 'sent' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <XCircle className="w-4 h-4 shrink-0" />
            )}
            <span className="truncate">
              <strong>{latestSingleResult.status === 'sent' ? 'Sent' : 'Failed'}:</strong>{' '}
              {latestSingleResult.contactName} ({latestSingleResult.email})
              {latestSingleResult.error ? ` — ${latestSingleResult.error}` : ''}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {latestSingleResult.status === 'failed' && (
              <button
                type="button"
                onClick={handleRetrySingleFailed}
                className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-300 dark:border-red-700 font-semibold hover:bg-red-100 dark:hover:bg-red-900/50 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                Retry
              </button>
            )}
            <button
              type="button"
              onClick={() => setLatestSingleResult(null)}
              className="p-1 opacity-70 hover:opacity-100 cursor-pointer"
              aria-label="Dismiss result"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Live Multi-Recipient Status Banner */}
      {viewMode === 'compose' && activeOutreachJob && (
        <div
          data-testid="outreach-live-job"
          className="px-3.5 py-2.5 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest flex flex-wrap items-center justify-between gap-2 text-xs"
        >
          <div className="flex items-center gap-2 min-w-0">
            {activeOutreachJob.status === 'queued' || activeOutreachJob.status === 'processing' ? (
              <Loader2 className="w-4 h-4 animate-spin text-light-primary dark:text-dark-primary shrink-0" />
            ) : activeOutreachJob.status === 'failed' ? (
              <XCircle className="w-4 h-4 text-red-500 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
            )}
            <div className="min-w-0">
              <p className="font-medium text-light-on-surface dark:text-dark-on-surface truncate">
                {activeOutreachJob.status === 'queued' || activeOutreachJob.status === 'processing'
                  ? `Sending "${activeOutreachJob.label}" (${activeOutreachJob.progress.processed}/${activeOutreachJob.progress.total})`
                  : `"${activeOutreachJob.label}" — ${activeOutreachJob.progress.succeeded} Sent, ${activeOutreachJob.progress.failed} Failed${activeOutreachJob.progress.unknown ? `, ${activeOutreachJob.progress.unknown} Needs Check` : ''}, ${activeOutreachJob.progress.skipped} Skipped`}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {activeOutreachJob.result?.kind === 'outreach_campaign_batch' &&
              activeOutreachJob.result.deliveries.some((d) => d.status === 'failed') && (
                <button
                  type="button"
                  onClick={() => {
                    if (activeOutreachJob.result?.kind !== 'outreach_campaign_batch') return;
                    const deliveries = activeOutreachJob.result.deliveries;
                    const failedIds = deliveries
                      .filter((d) => d.status === 'failed')
                      .map((d) => d.contactId);
                    const matchedHistory = historyRuns.find(
                      (r) => r.sourceJobId === activeOutreachJob.id
                    );
                    openRetryConfirmation({
                      failedIds,
                      run: matchedHistory,
                      sourceLabel: activeOutreachJob.label,
                    });
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 font-medium cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  Retry Failed
                </button>
              )}
            <button
              type="button"
              onClick={() => setViewMode('history')}
              className="text-light-primary dark:text-dark-primary font-medium hover:underline cursor-pointer"
            >
              View Results
            </button>
          </div>
        </div>
      )}

      {viewMode === 'history' ? (
        <div className="space-y-4">
          <div className="border border-light-outline-variant dark:border-dark-outline-variant rounded-xl bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest overflow-hidden">
            <div className="px-4 py-3 border-b border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                Sent Email History
              </h3>
              <span className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                {historyRuns.length} {historyRuns.length === 1 ? 'send' : 'sends'}
              </span>
            </div>

            {historyRuns.length === 0 ? (
              <div className="p-8 text-center space-y-2">
                <Mail className="w-7 h-7 text-light-on-surface-variant/50 dark:text-dark-on-surface-variant/50 mx-auto" />
                <p className="text-sm font-medium text-light-on-surface dark:text-dark-on-surface">
                  No emails sent yet
                </p>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Sent single and bulk emails will appear here with individual delivery results.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant border-b border-light-outline-variant dark:border-dark-outline-variant">
                    <tr>
                      <th className="py-2.5 px-4 font-medium">Subject</th>
                      <th className="py-2.5 px-3 font-medium whitespace-nowrap">Date Sent</th>
                      <th className="py-2.5 px-3 font-medium text-right">Recipients</th>
                      <th className="py-2.5 px-3 font-medium text-right">Sent</th>
                      <th className="py-2.5 px-3 font-medium text-right">Failed</th>
                      <th className="py-2.5 px-4 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
                    {historyRuns.map((run) => {
                      const failedIds = run.recipientResults
                        .filter((r) => r.status === 'failed')
                        .map((r) => r.contactId);
                      const isSelected = selectedHistoryRunId === run.id;
                      return (
                        <tr
                          key={run.id}
                          onClick={() => setSelectedHistoryRunId(isSelected ? null : run.id)}
                          className={`cursor-pointer transition-colors ${
                            isSelected
                              ? 'bg-light-primary-container/30 dark:bg-dark-primary-container/25'
                              : 'hover:bg-light-surface-container-low/60 dark:hover:bg-dark-surface-container-low/60'
                          }`}
                        >
                          <td className="py-2.5 px-4 font-medium text-light-on-surface dark:text-dark-on-surface max-w-[260px] truncate">
                            {run.campaignName}
                          </td>
                          <td className="py-2.5 px-3 text-light-on-surface-variant dark:text-dark-on-surface-variant whitespace-nowrap tabular-nums">
                            {new Date(run.executedAt).toLocaleString()}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-light-on-surface dark:text-dark-on-surface">
                            {run.totalRecipients}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-300">
                            {run.sentCount}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-red-700 dark:text-red-300">
                            {run.failedCount}
                          </td>
                          <td
                            className="py-2.5 px-4 text-right whitespace-nowrap"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="inline-flex items-center gap-2">
                              {failedIds.length > 0 && (
                                <button
                                  type="button"
                                  onClick={() => openRetryConfirmation({ failedIds, run })}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-[11px] font-medium cursor-pointer"
                                >
                                  <RotateCcw className="w-3 h-3" />
                                  Retry Failed
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setSelectedHistoryRunId(isSelected ? null : run.id)}
                                className="text-light-primary dark:text-dark-primary font-medium hover:underline cursor-pointer"
                              >
                                {isSelected ? 'Hide' : 'Details'}
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Per-recipient results detail card */}
          {selectedHistoryRun && (
            <div className="border border-light-outline-variant dark:border-dark-outline-variant rounded-xl bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest overflow-hidden">
              <div className="px-4 py-3 border-b border-light-outline-variant dark:border-dark-outline-variant flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                    {selectedHistoryRun.campaignName}
                  </h4>
                  <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    {selectedHistoryRun.sentCount} Sent · {selectedHistoryRun.failedCount} Failed
                    {(selectedHistoryRun.unknownCount || 0) > 0
                      ? ` · ${selectedHistoryRun.unknownCount} Needs Check`
                      : ''}{' '}
                    · {selectedHistoryRun.skippedCount} Skipped
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {selectedHistoryRun.recipientResults.some((r) => r.status === 'delivery_unknown') && (
                    <button
                      type="button"
                      onClick={() =>
                        openRetryConfirmation({
                          failedIds: selectedHistoryRun.recipientResults
                            .filter((r) => r.status === 'delivery_unknown')
                            .map((r) => r.contactId),
                          run: selectedHistoryRun,
                          includesUnknown: true,
                        })
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200 text-[11px] font-medium cursor-pointer"
                    >
                      <RotateCcw className="w-3 h-3" />
                      Resend Unconfirmed
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSelectedHistoryRunId(null)}
                    className="p-1.5 rounded-md text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer"
                    aria-label="Close run details"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>
              <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant max-h-80 overflow-y-auto">
                {selectedHistoryRun.recipientResults.map((item, idx) => {
                  const badge = getFriendlyStatus(item.status);
                  return (
                    <div
                      key={`${item.contactId}_${idx}`}
                      className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          {onJumpToContact && item.contactId ? (
                            <button
                              type="button"
                              onClick={() => onJumpToContact(item.contactId)}
                              className="font-medium text-light-primary dark:text-dark-primary hover:underline truncate cursor-pointer"
                            >
                              {item.contactName || item.email}
                            </button>
                          ) : (
                            <span className="font-medium text-light-on-surface dark:text-dark-on-surface truncate">
                              {item.contactName || item.email}
                            </span>
                          )}
                          <span className="text-light-on-surface-variant dark:text-dark-on-surface-variant truncate">
                            {item.email}
                          </span>
                        </div>
                        {item.error && (
                          <p className="text-[11px] text-red-600 dark:text-red-400 mt-0.5">
                            {item.error}
                          </p>
                        )}
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-md border text-[11px] font-medium shrink-0 ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      ) : (
        /* COMPOSE WORKFLOW: 3 Clean Steps + Adaptive Review & Send */
        <div className="space-y-4">
          {/* STEP 1 — Choose Recipients */}
          <section
            aria-label="Step 1: Choose Recipients"
            className="border border-light-outline-variant dark:border-dark-outline-variant rounded-xl bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest p-4 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="w-5 h-5 rounded-md bg-light-primary/10 dark:bg-dark-primary/20 text-light-primary dark:text-dark-primary text-[11px] font-semibold inline-flex items-center justify-center shrink-0">
                  1
                </span>
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                  Choose Recipients
                </h3>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span
                  data-testid="outreach-recipient-count"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container font-semibold tabular-nums"
                >
                  <Users className="w-3.5 h-3.5" />
                  {eligibleRecipients.length}{' '}
                  {eligibleRecipients.length === 1 ? 'person' : 'people'} selected
                </span>
                {excludedRecipients.length > 0 && (
                  <span className="text-[11px] text-amber-700 dark:text-amber-300 font-medium">
                    {excludedRecipients.length} excluded
                  </span>
                )}
              </div>
            </div>

            {/* Recipient Mode Tabs */}
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'all', label: 'All Contacts' },
                  { id: 'leads', label: 'Leads' },
                  { id: 'select', label: 'Select Contacts' },
                  { id: 'filter', label: 'Filter Contacts' },
                ] as const
              ).map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  data-testid={`outreach-mode-${mode.id}`}
                  onClick={() => handleModeChange(mode.id)}
                  className={`h-8 px-3 rounded-lg text-xs font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                    selectionMode === mode.id
                      ? 'bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary border-transparent'
                      : 'bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant border-light-outline-variant dark:border-dark-outline-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
                  }`}
                >
                  {mode.label}
                </button>
              ))}
            </div>

            {/* Simple Filters (when Filter Contacts is active) */}
            {selectionMode === 'filter' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2 p-2.5 rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant">
                <select
                  aria-label="Contact type"
                  value={filterLifecycle}
                  onChange={(e) => setFilterLifecycle(e.target.value)}
                  className="h-8 px-2 text-xs rounded-md bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface"
                >
                  <option value="all">All types</option>
                  <option value="Lead">Lead</option>
                  <option value="Qualified">Qualified</option>
                  <option value="Customer">Customer</option>
                  <option value="Subscriber">Subscriber</option>
                </select>
                <select
                  aria-label="Lead status"
                  value={filterLeadStatus}
                  onChange={(e) => setFilterLeadStatus(e.target.value)}
                  className="h-8 px-2 text-xs rounded-md bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface"
                >
                  <option value="all">All lead statuses</option>
                  <option value="New">New</option>
                  <option value="Attempted">Attempted</option>
                  <option value="Connected">Connected</option>
                  <option value="Qualified">Qualified</option>
                  <option value="Unqualified">Unqualified</option>
                </select>
                <select
                  aria-label="Company"
                  value={filterCompany}
                  onChange={(e) => setFilterCompany(e.target.value)}
                  className="h-8 px-2 text-xs rounded-md bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface"
                >
                  <option value="all">All companies</option>
                  {availableCompanies.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Tag"
                  value={filterTag}
                  onChange={(e) => setFilterTag(e.target.value)}
                  className="h-8 px-2 text-xs rounded-md bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface"
                >
                  <option value="all">All tags</option>
                  {availableTags.map((tag) => (
                    <option key={tag} value={tag}>
                      {tag}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Contact status"
                  value={filterOptStatus}
                  onChange={(e) =>
                    setFilterOptStatus(e.target.value as 'all' | 'subscribed' | 'opted_out')
                  }
                  className="h-8 px-2 text-xs rounded-md bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface"
                >
                  <option value="all">All email statuses</option>
                  <option value="subscribed">Subscribed only</option>
                  <option value="opted_out">Unsubscribed</option>
                </select>
              </div>
            )}

            {/* Search + Select All / Clear */}
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="w-3.5 h-3.5 text-light-on-surface-variant dark:text-dark-on-surface-variant absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={recipientSearch}
                  onChange={(e) => setRecipientSearch(e.target.value)}
                  placeholder="Search contacts by name, email, or company..."
                  className="w-full h-8 pl-8 pr-3 text-xs rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface placeholder:text-light-on-surface-variant/60"
                />
              </div>
              <button
                type="button"
                onClick={handleSelectAllVisible}
                className="h-8 px-2.5 text-xs font-medium rounded-lg border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer whitespace-nowrap"
              >
                Select All
              </button>
              <button
                type="button"
                onClick={handleClearSelection}
                className="h-8 px-2.5 text-xs font-medium rounded-lg border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer whitespace-nowrap"
              >
                Clear
              </button>
            </div>

            {/* Compact Contact Checkbox List */}
            <div className="max-h-48 overflow-y-auto border border-light-outline-variant dark:border-dark-outline-variant rounded-lg divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
              {candidateContacts.length === 0 ? (
                <div className="p-4 text-center text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  No contacts match this selection.
                </div>
              ) : (
                candidateContacts.slice(0, 120).map((contact) => {
                  const checked = isRecipientChecked(contact.id);
                  const hasValidEmail = SIMPLE_EMAIL_REGEX.test((contact.email || '').trim());
                  return (
                    <label
                      key={contact.id}
                      className="flex items-center justify-between gap-3 px-3 py-2 text-xs hover:bg-light-surface-container-low/70 dark:hover:bg-dark-surface-container-low/70 cursor-pointer"
                    >
                      <span className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleRecipient(contact.id)}
                          className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 shrink-0"
                        />
                        <span className="min-w-0">
                          <span className="font-medium text-light-on-surface dark:text-dark-on-surface block sm:inline truncate">
                            {formatContactName(contact)}
                          </span>
                          <span className="text-light-on-surface-variant dark:text-dark-on-surface-variant sm:ml-2 block sm:inline truncate">
                            {contact.email || 'No email'}
                            {contact.companyName ? ` · ${contact.companyName}` : ''}
                          </span>
                        </span>
                      </span>
                      <span className="shrink-0 text-[10px] font-medium">
                        {contact.emailOptOut ? (
                          <span className="text-amber-700 dark:text-amber-300">Unsubscribed</span>
                        ) : !hasValidEmail ? (
                          <span className="text-red-600 dark:text-red-400">No email</span>
                        ) : (
                          <span className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                            {contact.lifecycleStage}
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })
              )}
            </div>
            {excludedRecipients.length > 0 && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300">
                Excluded automatically before sending:{' '}
                {excludedRecipients
                  .slice(0, 3)
                  .map((e) => `${formatContactName(e.contact)} (${e.reason})`)
                  .join(', ')}
                {excludedRecipients.length > 3
                  ? ` and ${excludedRecipients.length - 3} more`
                  : ''}
                .
              </p>
            )}
          </section>

          {/* STEP 2 & 3 — Email Template + Personalize & Preview */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
            {/* Step 2: Template Picker (Email-only) */}
            <section
              aria-label="Step 2: Choose an Email Template"
              className="xl:col-span-4 border border-light-outline-variant dark:border-dark-outline-variant rounded-xl bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest p-4 space-y-3"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="w-5 h-5 rounded-md bg-light-primary/10 dark:bg-dark-primary/20 text-light-primary dark:text-dark-primary text-[11px] font-semibold inline-flex items-center justify-center shrink-0">
                    2
                  </span>
                  <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                    Choose Email Template
                  </h3>
                </div>
                <button
                  type="button"
                  data-testid="outreach-start-blank"
                  onClick={handleStartBlank}
                  className="inline-flex items-center gap-1 text-xs font-medium text-light-primary dark:text-dark-primary hover:underline cursor-pointer whitespace-nowrap"
                >
                  <FilePlus2 className="w-3.5 h-3.5" />
                  Start Blank
                </button>
              </div>

              <div className="relative">
                <Search className="w-3.5 h-3.5 text-light-on-surface-variant dark:text-dark-on-surface-variant absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={templateSearch}
                  onChange={(e) => setTemplateSearch(e.target.value)}
                  placeholder="Search email templates..."
                  className="w-full h-8 pl-8 pr-3 text-xs rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface placeholder:text-light-on-surface-variant/60"
                />
              </div>

              <div className="flex flex-wrap gap-1.5">
                {OUTREACH_EMAIL_CATEGORIES.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setTemplateCategory(cat.id)}
                    className={`px-2 py-1 text-[11px] font-medium rounded-md border cursor-pointer transition-colors ${
                      templateCategory === cat.id
                        ? 'bg-light-primary-container dark:bg-dark-primary-container text-light-on-primary-container dark:text-dark-on-primary-container border-light-primary/30'
                        : 'bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant border-light-outline-variant dark:border-dark-outline-variant'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>

              <div className="space-y-1.5 max-h-[380px] overflow-y-auto pr-0.5">
                {filteredTemplates.length === 0 ? (
                  <p className="py-6 text-center text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    No email templates match your search.
                  </p>
                ) : (
                  filteredTemplates.map((template) => {
                    const active = selectedTemplateId === template.id;
                    return (
                      <button
                        key={template.id}
                        type="button"
                        data-testid={`outreach-template-${template.id}`}
                        onClick={() => handleApplyTemplate(template)}
                        className={`w-full text-left p-2.5 rounded-lg border transition-colors cursor-pointer ${
                          active
                            ? 'border-light-primary dark:border-dark-primary bg-light-primary-container/35 dark:bg-dark-primary-container/25'
                            : 'border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low'
                        }`}
                      >
                        <p className="text-xs font-semibold text-light-on-surface dark:text-dark-on-surface">
                          {template.title}
                        </p>
                        <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5 line-clamp-2">
                          {template.description}
                        </p>
                      </button>
                    );
                  })
                )}
              </div>
            </section>

            {/* Step 3: Personalize & Live Preview */}
            <section
              aria-label="Step 3: Personalize and Preview"
              className="xl:col-span-8 border border-light-outline-variant dark:border-dark-outline-variant rounded-xl bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest p-4 space-y-3 min-w-0"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="w-5 h-5 rounded-md bg-light-primary/10 dark:bg-dark-primary/20 text-light-primary dark:text-dark-primary text-[11px] font-semibold inline-flex items-center justify-center shrink-0">
                    3
                  </span>
                  <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                    Personalize &amp; Preview
                  </h3>
                </div>
                <span className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  {eligibleRecipients.length > 1
                    ? 'Sent individually to each contact'
                    : 'Click a field below to insert'}
                </span>
              </div>

              {/* One-click merge field insert buttons */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant mr-1">
                  <Sparkles className="w-3 h-3 text-light-primary dark:text-dark-primary" />
                  Insert:
                </span>
                {mergeFieldCatalog.map((field) => (
                  <button
                    key={field.key}
                    type="button"
                    data-testid={`outreach-insert-${field.key}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => handleInsertField(field.key)}
                    className="px-2 py-1 text-[11px] font-medium rounded-md border border-light-primary/25 dark:border-dark-primary/35 bg-light-primary-container/35 dark:bg-dark-primary-container/30 text-light-primary dark:text-dark-primary hover:bg-light-primary-container dark:hover:bg-dark-primary-container cursor-pointer transition-colors"
                  >
                    + {field.label}
                  </button>
                ))}
              </div>

              {/* Optional inline values only when Sender Name or Booking Link chip is used */}
              {(showSenderNameInput || showBookingLinkInput) && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 p-2.5 rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant">
                  {showSenderNameInput && (
                    <label className="text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant space-y-1">
                      <span>Sender Name</span>
                      <input
                        type="text"
                        value={senderName}
                        onChange={(e) => setSenderName(e.target.value)}
                        placeholder="Your name"
                        className="w-full h-8 px-2.5 text-xs rounded-md bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface"
                      />
                    </label>
                  )}
                  {showBookingLinkInput && (
                    <label className="text-[11px] font-medium text-light-on-surface-variant dark:text-dark-on-surface-variant space-y-1">
                      <span>Booking Link</span>
                      <input
                        type="url"
                        value={bookingLink}
                        onChange={(e) => setBookingLink(e.target.value)}
                        placeholder="https://..."
                        className="w-full h-8 px-2.5 text-xs rounded-md bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface"
                      />
                    </label>
                  )}
                </div>
              )}

              {/* Editor + Live Preview Side-by-Side */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 min-w-0">
                <div className="space-y-2.5 min-w-0">
                  <div>
                    <label className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1">
                      Subject
                    </label>
                    <MergeFieldChipEditor
                      ref={subjectEditorRef}
                      value={subject}
                      onChange={setSubject}
                      customFields={customFields}
                      multiline={false}
                      placeholder="Write a clear subject line..."
                      ariaLabel="Email subject"
                      testId="outreach-subject-editor"
                      onFocus={() => setActiveEditorTarget('subject')}
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1">
                      Message
                    </label>
                    <MergeFieldChipEditor
                      ref={bodyEditorRef}
                      value={body}
                      onChange={setBody}
                      customFields={customFields}
                      multiline
                      placeholder="Write your email message..."
                      ariaLabel="Email message body"
                      testId="outreach-body-editor"
                      className="min-h-[200px]"
                      onFocus={() => setActiveEditorTarget('body')}
                    />
                  </div>
                </div>

                {/* Live Recipient Preview */}
                <div className="border border-light-outline-variant dark:border-dark-outline-variant rounded-lg bg-light-surface-container-low/60 dark:bg-dark-surface-container-low/50 p-3 flex flex-col min-w-0">
                  <div className="flex items-center justify-between gap-2 pb-2 mb-2 border-b border-light-outline-variant dark:border-dark-outline-variant">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-light-on-surface dark:text-dark-on-surface">
                      <Eye className="w-3.5 h-3.5 text-light-primary dark:text-dark-primary" />
                      Preview
                    </span>
                    {eligibleRecipients.length > 0 && (
                      <select
                        aria-label="Preview contact"
                        value={previewContact?.id || ''}
                        onChange={(e) => setPreviewContactId(e.target.value)}
                        className="h-7 px-2 text-[11px] rounded-md bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant text-light-on-surface dark:text-dark-on-surface max-w-[180px]"
                      >
                        {eligibleRecipients.map((c) => (
                          <option key={c.id} value={c.id}>
                            {formatContactName(c)}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div className="space-y-2 text-xs flex-1 min-w-0">
                    <div>
                      <span className="text-[10px] uppercase tracking-wide font-semibold text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        To:
                      </span>{' '}
                      <span className="text-light-on-surface dark:text-dark-on-surface">
                        {previewContact
                          ? `${formatContactName(previewContact)} <${previewContact.email || 'no email'}>`
                          : 'No contact selected'}
                      </span>
                    </div>
                    <div>
                      <span className="text-[10px] uppercase tracking-wide font-semibold text-light-on-surface-variant dark:text-dark-on-surface-variant">
                        Subject:
                      </span>{' '}
                      <span
                        data-testid="outreach-preview-subject"
                        className="font-semibold text-light-on-surface dark:text-dark-on-surface break-words"
                      >
                        {previewSubject || '(No subject)'}
                      </span>
                    </div>
                    <div
                      data-testid="outreach-preview-body"
                      className="pt-2 border-t border-light-outline-variant/70 dark:border-dark-outline-variant/70 whitespace-pre-wrap break-words text-[13px] text-light-on-surface dark:text-dark-on-surface leading-relaxed max-h-[420px] overflow-y-auto"
                    >
                      {previewBody || '(Empty message)'}
                    </div>
                  </div>
                </div>
              </div>

              {/* Missing field warning before sending */}
              {missingFieldIssues.length > 0 && (
                <div
                  data-testid="outreach-missing-fields-warning"
                  className="p-2.5 rounded-lg border border-amber-300 dark:border-amber-700/80 bg-amber-50 dark:bg-amber-950/40 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2"
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                  <div className="space-y-0.5">
                    <p className="font-semibold">Missing information before sending:</p>
                    <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                      {missingFieldIssues.map((issue) => (
                        <li key={issue.key}>
                          {issue.isSenderField
                            ? `Fill in ${issue.label} above before sending.`
                            : `${issue.label} is missing for ${issue.missingCount} ${issue.missingCount === 1 ? 'contact' : 'contacts'}${issue.sampleContactNames.length > 0 ? ` (${issue.sampleContactNames.join(', ')})` : ''}.`}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}

              {/* Bottom Action Row */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-light-outline-variant dark:border-dark-outline-variant">
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  {eligibleRecipients.length === 0
                    ? 'Choose at least one contact with a valid email.'
                    : isSingleSend
                      ? `Ready to send 1 email to ${formatContactName(eligibleRecipients[0])}.`
                      : `Each of the ${eligibleRecipients.length} contacts will receive a separate personalized email.`}
                </p>

                <button
                  type="button"
                  data-testid="outreach-primary-send-btn"
                  disabled={!canOpenConfirm}
                  onClick={() => {
                    setSendError(null);
                    setConfirmOpen(true);
                  }}
                  className="h-9 px-4 rounded-lg bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{primaryCtaLabel}</span>
                </button>
              </div>
            </section>
          </div>
        </div>
      )}

      {/* Confirmation Modal */}
      {confirmOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="outreach-confirm-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs"
        >
          <div
            ref={confirmDialogRef}
            tabIndex={-1}
            data-testid="outreach-confirm-modal"
            className="w-full max-w-lg rounded-xl border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest shadow-2xl overflow-hidden outline-none"
          >
            <div className="px-5 py-3.5 border-b border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between gap-2">
              <h3
                id="outreach-confirm-title"
                className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface"
              >
                {isSingleSend ? 'Confirm Email' : `Confirm Send to ${eligibleRecipients.length} Contacts`}
              </h3>
              <button
                type="button"
                disabled={sendingSingle || sendingBatch}
                onClick={() => setConfirmOpen(false)}
                className="p-1 rounded-md text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer"
                aria-label="Close confirmation"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs">
              <dl className="grid grid-cols-3 gap-2">
                <dt className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Recipients
                </dt>
                <dd className="col-span-2 font-semibold text-light-on-surface dark:text-dark-on-surface">
                  {eligibleRecipients.length}{' '}
                  {eligibleRecipients.length === 1 ? 'contact' : 'contacts'}
                  {eligibleRecipients.length > 1 && ' (sent individually)'}
                </dd>

                <dt className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Sender
                </dt>
                <dd className="col-span-2 text-light-on-surface dark:text-dark-on-surface truncate">
                  {activeSender ? `${activeSender.email} (${activeSender.provider.toUpperCase()})` : 'Not connected'}
                </dd>

                <dt className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Subject
                </dt>
                <dd className="col-span-2 font-medium text-light-on-surface dark:text-dark-on-surface break-words">
                  {previewSubject}
                </dd>
              </dl>

              {excludedRecipients.length > 0 && (
                <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 text-[11px] text-amber-800 dark:text-amber-200">
                  {excludedRecipients.length}{' '}
                  {excludedRecipients.length === 1 ? 'contact' : 'contacts'} excluded (missing/invalid email, unsubscribed, or duplicate).
                </div>
              )}

              <div className="p-3 rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-light-on-surface dark:text-dark-on-surface leading-relaxed">
                {previewBody}
              </div>

              {sendError && (
                <p className="text-xs text-red-600 dark:text-red-400 font-medium">{sendError}</p>
              )}

              {!isSingleSend && (
                <p className="text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  Recipient email addresses are never shared with other recipients.
                </p>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={sendingSingle || sendingBatch}
                onClick={() => setConfirmOpen(false)}
                className="h-8 px-3 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant text-xs font-medium text-light-on-surface dark:text-dark-on-surface cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="outreach-confirm-send-btn"
                disabled={sendingSingle || sendingBatch}
                onClick={() => void handleConfirmSend()}
                className="h-8 px-4 rounded-lg bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
              >
                {sendingSingle || sendingBatch ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Sending...</span>
                  </>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5" />
                    <span>{isSingleSend ? 'Send Email' : `Send to ${eligibleRecipients.length} Contacts`}</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Retry Confirmation Modal */}
      {pendingRetry && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="outreach-retry-confirm-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs"
        >
          <div
            ref={retryDialogRef}
            tabIndex={-1}
            data-testid="outreach-retry-confirm-modal"
            className="w-full max-w-lg rounded-xl border border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest shadow-2xl overflow-hidden outline-none"
          >
            <div className="px-5 py-3.5 border-b border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between gap-2">
              <h3
                id="outreach-retry-confirm-title"
                className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface"
              >
                {pendingRetry.includesUnknown
                  ? `Confirm Resend to ${pendingRetry.targetRecipients.length} Unconfirmed ${
                      pendingRetry.targetRecipients.length === 1 ? 'Recipient' : 'Recipients'
                    }`
                  : `Confirm Retry for ${pendingRetry.targetRecipients.length} Failed ${
                      pendingRetry.targetRecipients.length === 1 ? 'Recipient' : 'Recipients'
                    }`}
              </h3>
              <button
                type="button"
                disabled={sendingBatch}
                onClick={() => {
                  setPendingRetry(null);
                  setRetryError(null);
                }}
                className="p-1 rounded-md text-light-on-surface-variant dark:text-dark-on-surface-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low cursor-pointer"
                aria-label="Close retry confirmation"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs">
              <dl className="grid grid-cols-3 gap-2">
                <dt className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Source Run
                </dt>
                <dd className="col-span-2 font-medium text-light-on-surface dark:text-dark-on-surface break-words">
                  {pendingRetry.sourceLabel}
                </dd>

                <dt className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Will Retry
                </dt>
                <dd className="col-span-2 font-semibold text-light-on-surface dark:text-dark-on-surface">
                  {pendingRetry.targetRecipients.length}{' '}
                  {pendingRetry.targetRecipients.length === 1 ? 'recipient' : 'recipients'}
                </dd>

                <dt className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Sender
                </dt>
                <dd className="col-span-2 text-light-on-surface dark:text-dark-on-surface truncate">
                  {!pendingRetry.useEditorContent && pendingRetry.originalSenderEmail
                    ? pendingRetry.originalSenderEmail
                    : activeSender
                      ? `${activeSender.email} (${activeSender.provider.toUpperCase()})`
                      : 'No connected sender'}
                </dd>

                <dt className="text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Subject
                </dt>
                <dd className="col-span-2 font-medium text-light-on-surface dark:text-dark-on-surface break-words">
                  {(pendingRetry.useEditorContent
                    ? subject
                    : pendingRetry.originalSubject) || '(empty)'}
                </dd>
              </dl>

              <div className="p-2.5 rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Excluded from this retry: {pendingRetry.alreadySentCount} already sent ·{' '}
                {pendingRetry.skippedCount} skipped · {pendingRetry.excludedOptOutCount} unsubscribed
                {!pendingRetry.includesUnknown && pendingRetry.unknownCount > 0
                  ? ` · ${pendingRetry.unknownCount} unconfirmed (requires separate check)`
                  : ''}
              </div>

              {pendingRetry.includesUnknown && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700 space-y-2">
                  <p className="text-[11px] font-medium text-amber-900 dark:text-amber-100">
                    Possible duplicate delivery: these requests timed out after leaving Veylo. The
                    recipient may have already received the original email. Check your Sent folder
                    before resending.
                  </p>
                  <label className="flex items-start gap-2 text-[11px] text-amber-900 dark:text-amber-100 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={pendingRetry.acknowledgeDuplicateRisk}
                      onChange={(e) =>
                        setPendingRetry((prev) =>
                          prev ? { ...prev, acknowledgeDuplicateRisk: e.target.checked } : prev
                        )
                      }
                      className="mt-0.5 rounded border-amber-400"
                    />
                    <span>I understand this may send a duplicate email to these recipients.</span>
                  </label>
                </div>
              )}

              {pendingRetry.hasOriginalSnapshot ? (
                <label className="flex items-start gap-2 text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant cursor-pointer">
                  <input
                    type="checkbox"
                    checked={pendingRetry.useEditorContent}
                    onChange={(e) =>
                      setPendingRetry((prev) =>
                        prev ? { ...prev, useEditorContent: e.target.checked } : prev
                      )
                    }
                    className="mt-0.5 rounded border-light-outline-variant dark:border-dark-outline-variant"
                  />
                  <span>
                    Use current editor content instead of the original run snapshot (creates a
                    modified retry)
                  </span>
                </label>
              ) : (
                <p className="text-[11px] text-amber-700 dark:text-amber-300">
                  Original run template snapshot was not recorded. Confirming will use the current
                  subject and body from the composer editor.
                </p>
              )}

              <div className="p-3 rounded-lg bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant max-h-36 overflow-y-auto whitespace-pre-wrap break-words text-light-on-surface dark:text-dark-on-surface leading-relaxed">
                {(pendingRetry.useEditorContent ? body : pendingRetry.originalBody) || '(empty)'}
              </div>

              {retryError && (
                <p className="text-xs text-red-600 dark:text-red-400 font-medium">{retryError}</p>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={sendingBatch}
                onClick={() => {
                  setPendingRetry(null);
                  setRetryError(null);
                }}
                className="h-8 px-3 rounded-lg border border-light-outline-variant dark:border-dark-outline-variant text-xs font-medium text-light-on-surface dark:text-dark-on-surface cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="outreach-retry-confirm-btn"
                disabled={
                  sendingBatch ||
                  (pendingRetry.includesUnknown && !pendingRetry.acknowledgeDuplicateRisk)
                }
                onClick={() => void handleConfirmRetry()}
                className="h-8 px-4 rounded-lg bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60 cursor-pointer"
              >
                {sendingBatch ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Starting Retry...</span>
                  </>
                ) : (
                  <>
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>
                      {pendingRetry.includesUnknown
                        ? `Resend to ${pendingRetry.targetRecipients.length}`
                        : `Retry ${pendingRetry.targetRecipients.length} Failed`}
                    </span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
        </div>
      )}
    </div>
  );
};
