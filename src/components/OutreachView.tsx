import React, { Suspense, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Layers,
  Mail,
  MessageSquare,
  RotateCcw,
  Search,
  Send,
  UserCheck,
} from 'lucide-react';
import type { OutreachBatchJobPayload } from '../hooks/useBackgroundJobs';
import type { CrmActions } from '../hooks/useCrmData';
import { listEmailSenders, sendEmailWithSender } from '../lib/emailSendersClient';
import { lazyWithRetry } from '../utils/lazyWithRetry';
import {
  Campaign,
  Company,
  Contact,
  CustomFieldDefinition,
  EmailProviderId,
  EmailSenderAccountPublic,
} from '../types/crm';
import {
  OUTREACH_CATEGORIES,
  OUTREACH_TEMPLATES,
  OutreachCategoryId,
  OutreachTemplate,
  OutreachVariables,
  interpolateOutreachText,
} from '../lib/outreachTemplates';
import {
  WHATSAPP_MANUAL_SEND_NOTICE,
  buildWhatsAppLaunchUrl,
  formatWhatsAppContactDetails,
  formatWhatsAppDisplayPhone,
} from '../lib/whatsapp';

const CampaignsView = lazyWithRetry(() =>
  import('./CampaignsView').then((m) => ({ default: m.CampaignsView }))
);
import { BulkOutreachStudio } from './BulkOutreachStudio';

export type OutreachHubTab = 'templates' | 'forms';

interface OutreachViewProps {
  contacts: Contact[];
  companies: Company[];
  campaigns?: Campaign[];
  customFields?: CustomFieldDefinition[];
  actions?: CrmActions;
  workspaceId?: string;
  defaultSenderName?: string;
  defaultBookingUrl?: string;
  defaultCountryCode?: string;
  pendingBookingSnippet?: string | null;
  onConsumeBookingSnippet?: () => void;
  onEnqueueOutreachBatch?: (payload: OutreachBatchJobPayload, label: string) => Promise<void>;
  onJumpToContact?: (contactId: string) => void;
  onJumpToDeal?: (dealId: string) => void;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
  initialTab?: OutreachHubTab;
  activeEmailProvider?: EmailProviderId;
  emailSenders?: EmailSenderAccountPublic[];
  onOpenEmailSettings?: () => void;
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
  defaultCountryCode = '+1',
  pendingBookingSnippet,
  onConsumeBookingSnippet,
  onEnqueueOutreachBatch,
  onJumpToContact,
  onJumpToDeal,
  isDemoMode = false,
  onRequireAuth,
  initialTab = 'templates',
  activeEmailProvider = 'gmail',
  emailSenders: propEmailSenders,
  onOpenEmailSettings,
}) => {
  const [hubTab, setHubTab] = useState<OutreachHubTab>(initialTab);
  const [outreachMode, setOutreachMode] = useState<'single' | 'multiple'>('single');
  const [activeCategory, setActiveCategory] = useState<'all' | OutreachCategoryId>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(OUTREACH_TEMPLATES[0].id);
  const [selectedContactId, setSelectedContactId] = useState<string>('');
  const [prospectPhone, setProspectPhone] = useState<string>('');
  const [copiedKey, setCopiedKey] = useState<'all' | 'subject' | 'phone' | 'details' | null>(null);
  const [customSubjectMap, setCustomSubjectMap] = useState<Record<string, string>>({});
  const [customBodyMap, setCustomBodyMap] = useState<Record<string, string>>({});
  const [batchScope, setBatchScope] = useState<'all' | 'leads' | 'custom'>('all');
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>([]);
  const [queueingBatch, setQueueingBatch] = useState(false);
  const [batchFeedback, setBatchFeedback] = useState<string | null>(null);
  const [fetchedSenders, setFetchedSenders] = useState<EmailSenderAccountPublic[]>([]);
  const [selectedSenderId, setSelectedSenderId] = useState<string>('');
  const [confirmSingleSend, setConfirmSingleSend] = useState(false);
  const [sendingSingleEmail, setSendingSingleEmail] = useState(false);
  const [singleSendNotice, setSingleSendNotice] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (propEmailSenders || isDemoMode || !workspaceId || workspaceId === 'demo-workspace') return;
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

  const activeSender = useMemo(
    () => usableEmailSenders.find((s) => s.id === selectedSenderId) || null,
    [usableEmailSenders, selectedSenderId]
  );

  const [vars, setVars] = useState<OutreachVariables>({
    firstName: '',
    company: '',
    painPoint: 'manual pipeline follow-ups',
    senderName: defaultSenderName,
    bookingLink: defaultBookingUrl || 'https://cal.example.com/15min',
    prospectEmail: '',
  });

  useEffect(() => {
    setHubTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (pendingBookingSnippet) {
      setHubTab('templates');
      setVars((prev) => ({ ...prev, bookingLink: pendingBookingSnippet }));
      setBatchFeedback('Inserted booking link into your Outreach Templates.');
      onConsumeBookingSnippet?.();
      const timer = window.setTimeout(() => setBatchFeedback(null), 3500);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [pendingBookingSnippet, onConsumeBookingSnippet]);

  const companyNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of companies) {
      map.set(c.id, c.name);
    }
    return map;
  }, [companies]);

  const getContactDisplayName = (c: Contact): string =>
    [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || c.email || 'Unnamed Contact';

  const sortedContacts = useMemo(() => {
    return [...contacts].sort((a, b) =>
      getContactDisplayName(a).localeCompare(getContactDisplayName(b))
    );
  }, [contacts]);

  const filteredTemplates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return OUTREACH_TEMPLATES.filter((t) => {
      if (activeCategory !== 'all' && t.category !== activeCategory) return false;
      if (q) {
        const hay = `${t.title} ${t.description} ${t.channel} ${t.subject || ''} ${t.body}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeCategory, searchQuery]);

  const selectedTemplate: OutreachTemplate = useMemo(() => {
    return (
      filteredTemplates.find((t) => t.id === selectedTemplateId) ||
      filteredTemplates[0] ||
      OUTREACH_TEMPLATES.find((t) => t.id === selectedTemplateId) ||
      OUTREACH_TEMPLATES[0]
    );
  }, [filteredTemplates, selectedTemplateId]);

  const activeTemplateSubjectSource =
    customSubjectMap[selectedTemplate.id] ?? selectedTemplate.subject ?? '';
  const activeTemplateBodySource =
    customBodyMap[selectedTemplate.id] ?? selectedTemplate.body;
  const hasTemplateOverrides =
    selectedTemplate.id in customSubjectMap || selectedTemplate.id in customBodyMap;

  const renderedSubject = useMemo(() => {
    return activeTemplateSubjectSource
      ? interpolateOutreachText(activeTemplateSubjectSource, vars)
      : '';
  }, [activeTemplateSubjectSource, vars]);

  const renderedBody = useMemo(() => {
    return interpolateOutreachText(activeTemplateBodySource, vars);
  }, [activeTemplateBodySource, vars]);

  const bodyCharCount = renderedBody.length;
  const isOverCharLimit =
    typeof selectedTemplate.charLimit === 'number' && bodyCharCount > selectedTemplate.charLimit;

  const handleSelectContact = (contactId: string) => {
    setSelectedContactId(contactId);
    if (!contactId) return;
    const contact = contacts.find((c) => c.id === contactId);
    if (!contact) return;
    const fullName = getContactDisplayName(contact);
    const firstName = contact.firstName?.trim() || fullName.split(/\s+/)[0] || fullName;
    const companyName =
      (contact.companyId ? companyNameById.get(contact.companyId) : '') ||
      contact.companyName ||
      '';
    setVars((prev) => ({
      ...prev,
      firstName,
      company: companyName || prev.company,
      prospectEmail: contact.email || prev.prospectEmail,
    }));
    setProspectPhone(contact.phone || '');
  };

  const handleCopyFull = async () => {
    const fullText = renderedSubject
      ? `Subject: ${renderedSubject}\n\n${renderedBody}`
      : renderedBody;
    try {
      await navigator.clipboard.writeText(fullText);
      setCopiedKey('all');
      window.setTimeout(() => setCopiedKey((curr) => (curr === 'all' ? null : curr)), 2200);
    } catch {
      // Fallback ignored silently if clipboard blocked
    }
  };

  const handleResetTemplateDraft = () => {
    setCustomSubjectMap((prev) => {
      if (!(selectedTemplate.id in prev)) return prev;
      const next = { ...prev };
      delete next[selectedTemplate.id];
      return next;
    });
    setCustomBodyMap((prev) => {
      if (!(selectedTemplate.id in prev)) return prev;
      const next = { ...prev };
      delete next[selectedTemplate.id];
      return next;
    });
  };

  const mailtoHref = useMemo(() => {
    const to = encodeURIComponent(vars.prospectEmail.trim());
    const subject = encodeURIComponent(renderedSubject || selectedTemplate.title);
    const body = encodeURIComponent(renderedBody);
    return `mailto:${to}?subject=${subject}&body=${body}`;
  }, [vars.prospectEmail, renderedSubject, renderedBody, selectedTemplate.title]);

  const gmailHref = useMemo(() => {
    const params = new URLSearchParams({
      view: 'cm',
      fs: '1',
      ...(vars.prospectEmail.trim() ? { to: vars.prospectEmail.trim() } : {}),
      su: renderedSubject || selectedTemplate.title,
      body: renderedBody,
    });
    return `https://mail.google.com/mail/?${params.toString()}`;
  }, [vars.prospectEmail, renderedSubject, renderedBody, selectedTemplate.title]);

  const handleConfirmedSingleEmailSend = async () => {
    if (isDemoMode) {
      onRequireAuth?.('Live Email & WhatsApp Outreach');
      return;
    }
    const to = vars.prospectEmail.trim();
    if (!to || !activeSender) return;
    setSendingSingleEmail(true);
    setSingleSendNotice(null);
    try {
      const subjectLine = renderedSubject || selectedTemplate.title;
      const sent = await sendEmailWithSender({
        workspaceId: workspaceId === 'demo-workspace' ? undefined : workspaceId,
        senderId: activeSender.id,
        to,
        subject: subjectLine,
        body: renderedBody,
        fromName: vars.senderName || defaultSenderName || undefined,
      });
      const matchedContact =
        contacts.find((c) => c.id === selectedContactId) ||
        contacts.find((c) => (c.email || '').trim().toLowerCase() === to.toLowerCase());
      if (actions && matchedContact) {
        await actions.createActivity({
          type: 'Email',
          subject: subjectLine,
          body: renderedBody,
          status: 'Completed',
          priority: 'Medium',
          dueDate: new Date().toISOString().slice(0, 10),
          outcome: `Sent via ${activeSender.label} (${sent.senderEmail})`,
          contactId: matchedContact.id,
          contactName: `${matchedContact.firstName} ${matchedContact.lastName}`.trim(),
          companyId: matchedContact.companyId,
          companyName: matchedContact.companyName,
          dealId: '',
          dealTitle: '',
        });
      }
      setConfirmSingleSend(false);
      setSingleSendNotice({
        ok: true,
        message: `Sent to ${to} via ${activeSender.label} (${sent.senderEmail}).`,
      });
    } catch (err) {
      setSingleSendNotice({
        ok: false,
        message: err instanceof Error ? err.message : 'Unable to send email.',
      });
    } finally {
      setSendingSingleEmail(false);
    }
  };

  const batchTargetContacts = useMemo(() => {
    if (batchScope === 'leads') {
      return contacts
        .filter(
          (c) =>
            c.lifecycleStage === 'Lead' ||
            c.lifecycleStage === 'MQL' ||
            c.lifecycleStage === 'SQL'
        )
        .slice(0, 500);
    }
    if (batchScope === 'custom') {
      const idSet = new Set(selectedBatchIds);
      return contacts.filter((c) => idSet.has(c.id)).slice(0, 500);
    }
    return contacts.slice(0, 500);
  }, [contacts, batchScope, selectedBatchIds]);

  const handleQueueBatchOutreach = async () => {
    if (!onEnqueueOutreachBatch || batchTargetContacts.length === 0) return;
    if (isDemoMode) {
      onRequireAuth?.('Live Email & WhatsApp Outreach');
      return;
    }

    const prepareBatchTokens = (raw: string): string => {
      const partial = interpolateOutreachText(raw, {
        ...vars,
        firstName: '{{first_name}}',
        company: '{{company_name}}',
      });
      return partial;
    };

    setQueueingBatch(true);
    try {
      await onEnqueueOutreachBatch(
        {
          campaignId: selectedTemplate.id,
          campaignName: selectedTemplate.title,
          channel: 'Email',
          subjectTemplate: prepareBatchTokens(activeTemplateSubjectSource || selectedTemplate.title),
          bodyTemplate: prepareBatchTokens(activeTemplateBodySource),
          recipients: batchTargetContacts.map((c) => ({
            contactId: c.id,
            firstName: c.firstName,
            lastName: c.lastName,
            email: c.email,
            phone: c.phone,
            companyName: c.companyName,
          })),
        },
        `Email batch: ${selectedTemplate.title} (${batchTargetContacts.length})`
      );
      setBatchFeedback(
        `Queued ${batchTargetContacts.length} outreach messages in the background queue.`
      );
      window.setTimeout(() => setBatchFeedback(null), 4000);
    } catch (err) {
      setBatchFeedback(err instanceof Error ? err.message : 'Unable to queue outreach batch.');
    } finally {
      setQueueingBatch(false);
    }
  };

  return (
    <div data-testid="outreach-unified-hub" className="space-y-4">
      {/* Unified Outreach & Forms Header */}
      <div className="bg-light-surface-container-lowest dark:bg-[#0F1623] border border-light-outline-variant dark:border-[#1E293B] rounded-xl px-4 py-3.5">
        <h2 className="text-base font-semibold text-light-on-surface dark:text-slate-100 font-headline">
          Outreach &amp; Forms Hub
        </h2>
        <p className="text-xs text-light-on-surface-variant dark:text-slate-400 mt-0.5 font-body">
          Tweak outreach templates, queue bulk outreach, and configure website lead capture forms from one workspace.
        </p>
      </div>

      {/* Flush Sticky Equal-Width Outreach & Forms Tabs */}
      <div
        role="tablist"
        aria-label="Outreach and Forms sections"
        className="sticky top-14 sm:top-16 z-20 -mx-4 sm:-mx-5 lg:-mx-6 flex items-stretch overflow-x-auto no-scrollbar bg-white dark:bg-[#0F1623] border-y border-slate-200 dark:border-[#1E293B]"
      >
        <button
          type="button"
          role="tab"
          aria-selected={hubTab === 'templates'}
          data-testid="outreach-tab-templates"
          onClick={() => setHubTab('templates')}
          className={`min-h-[44px] flex-1 px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors inline-flex items-center justify-center text-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
            hubTab === 'templates'
              ? 'border-blue-600 dark:border-blue-400 text-blue-700 dark:text-blue-400 bg-blue-50/40 dark:bg-[#161F30]'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-50 dark:hover:bg-[#161F30]/60'
          }`}
        >
          <Send className="w-3.5 h-3.5 shrink-0" />
          <span>Outreach Templates</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={hubTab === 'forms'}
          data-testid="outreach-tab-forms"
          onClick={() => setHubTab('forms')}
          className={`min-h-[44px] flex-1 px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors inline-flex items-center justify-center text-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
            hubTab === 'forms'
              ? 'border-blue-600 dark:border-blue-400 text-blue-700 dark:text-blue-400 bg-blue-50/40 dark:bg-[#161F30]'
              : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-50 dark:hover:bg-[#161F30]/60'
          }`}
        >
          <Layers className="w-3.5 h-3.5 shrink-0" />
          <span>Lead Forms</span>
        </button>
      </div>

      {hubTab === 'templates' ? (
        <div data-testid="outreach-templates-view" className="space-y-4">
          {/* Outreach Submode Toggle: Single Email vs Multiple Emails */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-3">
            <div className="flex items-center gap-2">
              <Send className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <div>
                <h3 className="text-xs font-bold text-slate-900 dark:text-slate-100 uppercase tracking-wider">
                  Outreach Mode
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Switch between 1:1 direct message composing and bulk targeted email campaigns.
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-[#161F30] rounded-lg">
              <button
                type="button"
                onClick={() => setOutreachMode('single')}
                data-testid="outreach-mode-single"
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-all cursor-pointer ${
                  outreachMode === 'single'
                    ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Single Email &amp; WhatsApp
              </button>
              <button
                type="button"
                onClick={() => setOutreachMode('multiple')}
                data-testid="outreach-mode-multiple"
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-all cursor-pointer ${
                  outreachMode === 'multiple'
                    ? 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Multiple Emails (Bulk Campaign)
              </button>
            </div>
          </div>

          {outreachMode === 'multiple' ? (
            <BulkOutreachStudio
              contacts={contacts}
              companies={companies}
              campaigns={campaigns}
              customFields={customFields}
              usableEmailSenders={usableEmailSenders}
              selectedSenderId={selectedSenderId}
              onSelectSenderId={setSelectedSenderId}
              onOpenEmailSettings={onOpenEmailSettings}
              onEnqueueOutreachBatch={onEnqueueOutreachBatch}
              actions={actions}
              isDemoMode={isDemoMode}
              onRequireAuth={onRequireAuth}
              defaultTemplate={selectedTemplate}
            />
          ) : (
            <>
              {/* Category Filters & Search Header */}
              <div className="bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md p-4 space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface font-headline">
                  Ready-to-Tweak B2B Outreach Templates
                </h3>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5 font-body">
                  Personalize merge tags or edit copy inline for Cold Email, LinkedIn DM, Follow-Ups, and Proposals.
                </p>
              </div>

              <div className="relative w-full lg:w-72">
                <Search className="w-3.5 h-3.5 text-light-on-surface-variant dark:text-dark-on-surface-variant absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  data-testid="outreach-template-search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search cold emails, LinkedIn, follow-ups..."
                  className="w-full h-8 sm:h-9 pl-8 pr-3 text-xs text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md placeholder:text-light-on-surface-variant/60 dark:placeholder:text-dark-on-surface-variant/60 focus:outline-none focus:bg-light-surface-container-lowest dark:focus:bg-dark-surface-container-lowest focus:border-blue-500"
                />
              </div>
            </div>

            <div
              role="tablist"
              aria-label="Outreach template categories"
              className="flex flex-wrap items-center gap-1 p-0.5 sm:p-1 bg-light-surface-container-low dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant rounded-md"
            >
              {OUTREACH_CATEGORIES.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={activeCategory === cat.id}
                  data-testid={`outreach-category-${cat.id}`}
                  onClick={() => setActiveCategory(cat.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-sm transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    activeCategory === cat.id
                      ? 'bg-light-primary dark:bg-dark-primary text-light-on-primary dark:text-dark-on-primary shadow-xs'
                      : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>
          </div>

          {/* Main 2-Column Split: Template Library (Left) + Merge Form & Live Preview (Right) */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
            {/* Left: Template Picker List */}
            <div className="xl:col-span-5 bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest border border-light-outline-variant dark:border-dark-outline-variant rounded-md overflow-hidden">
              <div className="px-4 py-3 border-b border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between gap-2 bg-light-surface-container-low dark:bg-dark-surface-container-low">
                <span className="text-xs font-semibold uppercase tracking-wide text-light-on-surface-variant dark:text-dark-on-surface-variant font-headline">
                  Templates ({filteredTemplates.length})
                </span>
                <span className="text-[11px] font-mono tabular-nums text-light-on-surface-variant dark:text-dark-on-surface-variant">
                  Instant Merge Preview
                </span>
              </div>

              {filteredTemplates.length === 0 ? (
                <div className="p-8 text-center space-y-2">
                  <p className="text-sm font-medium text-slate-900 dark:text-slate-100">No matching templates</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Try clearing the search query or switching to All Templates.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveCategory('all');
                      setSearchQuery('');
                    }}
                    className="mt-2 px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
                  >
                    Reset Filters
                  </button>
                </div>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-[#1E293B] max-h-[640px] overflow-y-auto">
                  {filteredTemplates.map((tpl) => {
                    const isSelected = tpl.id === selectedTemplate.id;
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        data-testid={`outreach-template-item-${tpl.id}`}
                        onClick={() => setSelectedTemplateId(tpl.id)}
                        className={`w-full text-left p-4 transition-colors cursor-pointer space-y-1.5 ${
                          isSelected
                            ? 'bg-blue-50/70 dark:bg-blue-950/40'
                            : 'bg-transparent hover:bg-slate-50 dark:hover:bg-[#161F30]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={`text-sm font-semibold truncate ${
                              isSelected
                                ? 'text-blue-700 dark:text-blue-400'
                                : 'text-slate-900 dark:text-slate-100'
                            }`}
                          >
                            {tpl.title}
                          </span>
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 dark:text-slate-400 shrink-0">
                            {tpl.channel === 'LinkedIn' ? (
                              <MessageSquare className="w-3 h-3 text-blue-600 dark:text-blue-400" />
                            ) : tpl.channel === 'WhatsApp' ? (
                              <MessageSquare className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                            ) : (
                              <Mail className="w-3 h-3 text-slate-400" />
                            )}
                            <span>{tpl.channel}</span>
                            {tpl.charLimit ? (
                              <span className="font-mono tabular-nums text-slate-400">
                                · &le;{tpl.charLimit}c
                              </span>
                            ) : null}
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-400 line-clamp-2">{tpl.description}</p>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Right: Merge Form + Real-Time Message Preview & Actions */}
            <div className="xl:col-span-7 space-y-4">
              {/* Interactive Personalization Form */}
              <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <UserCheck className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      Personalization &amp; Merge Fields
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedContactId('');
                      setProspectPhone('');
                      setVars({
                        firstName: '',
                        company: '',
                        painPoint: 'manual pipeline follow-ups',
                        senderName: defaultSenderName,
                        bookingLink: defaultBookingUrl || 'https://cal.example.com/15min',
                        prospectEmail: '',
                      });
                    }}
                    className="text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 inline-flex items-center gap-1 cursor-pointer"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Reset Fields</span>
                  </button>
                </div>

                {/* Optional Pre-fill from Loaded In-Memory CRM Contacts */}
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Optional Pre-fill from Loaded CRM Contacts ({sortedContacts.length} in memory)
                  </label>
                  <select
                    aria-label="Pre-fill from CRM contact"
                    data-testid="outreach-contact-prefill"
                    value={selectedContactId}
                    onChange={(e) => handleSelectContact(e.target.value)}
                    className="w-full h-9 px-3 text-xs text-slate-900 dark:text-slate-100 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#161F30] focus:border-blue-600"
                  >
                    <option value="">Manual entry (select a loaded contact to pre-fill...)</option>
                    {sortedContacts.map((c) => {
                      const companyLabel =
                        (c.companyId ? companyNameById.get(c.companyId) : '') || c.companyName || '';
                      return (
                        <option key={c.id} value={c.id}>
                          {getContactDisplayName(c)}
                          {companyLabel ? ` — ${companyLabel}` : ''}
                          {c.email ? ` (${c.email})` : ''}
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Prospect First Name <span className="font-mono text-slate-400">{'{{firstName}}'}</span>
                    </label>
                    <input
                      type="text"
                      data-testid="outreach-input-firstName"
                      value={vars.firstName}
                      onChange={(e) => setVars((prev) => ({ ...prev, firstName: e.target.value }))}
                      placeholder="Alex"
                      className="w-full h-9 px-3 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#161F30] focus:border-blue-600"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Company Name <span className="font-mono text-slate-400">{'{{company}}'}</span>
                    </label>
                    <input
                      type="text"
                      data-testid="outreach-input-company"
                      value={vars.company}
                      onChange={(e) => setVars((prev) => ({ ...prev, company: e.target.value }))}
                      placeholder="Acme Logistics"
                      className="w-full h-9 px-3 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#161F30] focus:border-blue-600"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Pain Point / Goal <span className="font-mono text-slate-400">{'{{painPoint}}'}</span>
                    </label>
                    <input
                      type="text"
                      data-testid="outreach-input-painPoint"
                      value={vars.painPoint}
                      onChange={(e) => setVars((prev) => ({ ...prev, painPoint: e.target.value }))}
                      placeholder="slow quote turnarounds"
                      className="w-full h-9 px-3 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#161F30] focus:border-blue-600"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Your Name / Role <span className="font-mono text-slate-400">{'{{senderName}}'}</span>
                    </label>
                    <input
                      type="text"
                      data-testid="outreach-input-senderName"
                      value={vars.senderName}
                      onChange={(e) => setVars((prev) => ({ ...prev, senderName: e.target.value }))}
                      placeholder="Jordan, Head of Growth"
                      className="w-full h-9 px-3 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#161F30] focus:border-blue-600"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Booking Link <span className="font-mono text-slate-400">{'{{bookingLink}}'}</span>
                    </label>
                    <input
                      type="text"
                      data-testid="outreach-input-bookingLink"
                      value={vars.bookingLink}
                      onChange={(e) => setVars((prev) => ({ ...prev, bookingLink: e.target.value }))}
                      placeholder="https://cal.example.com/15min"
                      className="w-full h-9 px-3 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#161F30] focus:border-blue-600"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Prospect Email <span className="text-slate-400">(for Mail / Gmail)</span>
                    </label>
                    <input
                      type="email"
                      data-testid="outreach-input-prospectEmail"
                      value={vars.prospectEmail}
                      onChange={(e) => setVars((prev) => ({ ...prev, prospectEmail: e.target.value }))}
                      placeholder="alex@acme.com"
                      className="w-full h-9 px-3 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#161F30] focus:border-blue-600"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Prospect Phone <span className="text-slate-400">(for WhatsApp)</span>
                    </label>
                    <input
                      type="tel"
                      data-testid="outreach-input-prospectPhone"
                      value={prospectPhone}
                      onChange={(e) => setProspectPhone(e.target.value)}
                      placeholder="+91 98765 43210"
                      className="w-full h-9 px-3 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#161F30] focus:border-blue-600"
                    />
                  </div>
                </div>
              </div>

              {/* Editable Template Source + Live Rendered Preview & 1-Click Actions */}
              <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Send className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {selectedTemplate.title}
                    </h3>
                  </div>

                  <div className="flex items-center gap-3 font-mono tabular-nums text-xs">
                    {hasTemplateOverrides && (
                      <button
                        type="button"
                        onClick={handleResetTemplateDraft}
                        className="text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 inline-flex items-center gap-1 font-sans cursor-pointer"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Restore Original</span>
                      </button>
                    )}
                    {selectedTemplate.charLimit ? (
                      <span
                        data-testid="outreach-char-counter"
                        className={`font-semibold ${
                          isOverCharLimit
                            ? 'text-rose-700 dark:text-rose-400'
                            : bodyCharCount >= selectedTemplate.charLimit - 30
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-emerald-700 dark:text-emerald-400'
                        }`}
                      >
                        {bodyCharCount} / {selectedTemplate.charLimit} chars
                      </span>
                    ) : (
                      <span className="text-slate-500 dark:text-slate-400">{bodyCharCount} chars</span>
                    )}
                  </div>
                </div>

                {(selectedTemplate.subject !== undefined || activeTemplateSubjectSource) && (
                  <div className="space-y-1">
                    <label className="block font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide text-[10px]">
                      Customize Subject Template
                    </label>
                    <input
                      type="text"
                      value={activeTemplateSubjectSource}
                      onChange={(e) =>
                        setCustomSubjectMap((prev) => ({
                          ...prev,
                          [selectedTemplate.id]: e.target.value,
                        }))
                      }
                      className="w-full h-9 px-3 text-xs text-slate-900 dark:text-slate-100 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#161F30] focus:border-blue-600"
                    />
                  </div>
                )}

                <div className="space-y-1">
                  <label className="block font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide text-[10px]">
                    Customize Message Template
                  </label>
                  <textarea
                    rows={6}
                    value={activeTemplateBodySource}
                    onChange={(e) =>
                      setCustomBodyMap((prev) => ({
                        ...prev,
                        [selectedTemplate.id]: e.target.value,
                      }))
                    }
                    className="w-full p-3 text-xs text-slate-800 dark:text-slate-100 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#161F30] focus:border-blue-600 leading-relaxed"
                  />
                </div>

                {renderedSubject && (
                  <div className="px-3.5 py-2.5 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-xs">
                    <span className="font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide text-[10px] block mb-0.5">
                      Live Rendered Subject
                    </span>
                    <p data-testid="outreach-preview-subject" className="font-medium text-slate-900 dark:text-slate-100">
                      {renderedSubject}
                    </p>
                  </div>
                )}

                <div className="p-4 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg">
                  <span className="font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide text-[10px] block mb-1.5">
                    Live Rendered Preview
                  </span>
                  <pre
                    data-testid="outreach-preview-body"
                    className="text-xs text-slate-800 dark:text-slate-200 whitespace-pre-wrap font-sans leading-relaxed"
                  >
                    {renderedBody}
                  </pre>
                </div>

                {isOverCharLimit && (
                  <p className="text-xs font-medium text-rose-700 dark:text-rose-400">
                    LinkedIn connection notes must be {selectedTemplate.charLimit} characters or fewer. Shorten your text or pain point above by {bodyCharCount - selectedTemplate.charLimit!} chars.
                  </p>
                )}

                <div className="space-y-2 pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-testid="outreach-copy-btn"
                        onClick={() => void handleCopyFull()}
                        className="h-9 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {copiedKey === 'all' ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            <span>Copied Message</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            <span>Copy {renderedSubject ? 'Subject & Body' : 'Message'}</span>
                          </>
                        )}
                      </button>

                      {selectedTemplate.channel === 'WhatsApp' && (() => {
                        const formattedPhone = formatWhatsAppDisplayPhone(
                          prospectPhone,
                          defaultCountryCode
                        );
                        const selectedContact = contacts.find((c) => c.id === selectedContactId);
                        const detailsText = formatWhatsAppContactDetails({
                          firstName: selectedContact?.firstName || vars.firstName,
                          lastName: selectedContact?.lastName || '',
                          companyName: vars.company || selectedContact?.companyName,
                          jobTitle: selectedContact?.jobTitle,
                          email: vars.prospectEmail || selectedContact?.email,
                          phone: prospectPhone,
                          defaultCountryCode,
                        });
                        return (
                          <>
                            {formattedPhone && (
                              <button
                                type="button"
                                data-testid="outreach-copy-phone-btn"
                                onClick={async () => {
                                  await navigator.clipboard?.writeText(formattedPhone);
                                  setCopiedKey('phone');
                                  window.setTimeout(
                                    () => setCopiedKey((curr) => (curr === 'phone' ? null : curr)),
                                    2000
                                  );
                                }}
                                className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#161F30] hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-[#1E293B] rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                              >
                                {copiedKey === 'phone' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                                <span>{copiedKey === 'phone' ? 'Copied Phone' : `Copy Phone (${formattedPhone})`}</span>
                              </button>
                            )}
                            {detailsText && (
                              <button
                                type="button"
                                data-testid="outreach-copy-details-btn"
                                onClick={async () => {
                                  await navigator.clipboard?.writeText(detailsText);
                                  setCopiedKey('details');
                                  window.setTimeout(
                                    () => setCopiedKey((curr) => (curr === 'details' ? null : curr)),
                                    2000
                                  );
                                }}
                                className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#161F30] hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-[#1E293B] rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                              >
                                {copiedKey === 'details' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                                <span>{copiedKey === 'details' ? 'Copied Contact' : 'Copy Contact Details'}</span>
                              </button>
                            )}
                          </>
                        );
                      })()}
                    </div>

                    {selectedTemplate.channel === 'Email' && (
                      <div className="flex flex-wrap items-center gap-2">
                        {usableEmailSenders.length > 0 && (
                          <>
                            <select
                              aria-label="Outreach email sender account"
                              data-testid="outreach-sender-select"
                              value={selectedSenderId}
                              onChange={(e) => setSelectedSenderId(e.target.value)}
                              className="h-9 px-2.5 text-xs text-slate-800 dark:text-slate-100 bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg max-w-[220px]"
                            >
                              {usableEmailSenders.map((s) => (
                                <option key={s.id} value={s.id}>
                                  {s.label} · {s.email}
                                  {s.isDefault ? ' (Default)' : ''}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              disabled={!vars.prospectEmail.trim() || sendingSingleEmail}
                              data-testid="outreach-send-direct-btn"
                              onClick={() => {
                                if (isDemoMode) {
                                  onRequireAuth?.('Live Email & WhatsApp Outreach');
                                  return;
                                }
                                setSingleSendNotice(null);
                                setConfirmSingleSend(true);
                              }}
                              className="h-9 px-3.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <Send className="w-3.5 h-3.5" />
                              <span>Send Direct Email</span>
                            </button>
                          </>
                        )}
                        {usableEmailSenders.length === 0 && !isDemoMode && onOpenEmailSettings && (
                          <button
                            type="button"
                            onClick={onOpenEmailSettings}
                            className="h-9 px-3 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <Mail className="w-3.5 h-3.5" />
                            <span>Connect Sender ({activeEmailProvider.toUpperCase()})</span>
                          </button>
                        )}
                        <a
                          href={mailtoHref}
                          data-testid="outreach-mailto-link"
                          className="h-9 px-3.5 text-xs font-semibold text-slate-700 dark:text-slate-200 bg-white dark:bg-[#161F30] hover:bg-slate-50 dark:hover:bg-slate-800 border border-slate-200 dark:border-[#1E293B] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                        >
                          <Mail className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
                          <span>Open in Mail</span>
                        </a>
                        <a
                          href={gmailHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          data-testid="outreach-gmail-link"
                          className="h-9 px-3.5 text-xs font-semibold text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/50 hover:bg-blue-100 dark:hover:bg-blue-900/60 border border-blue-200 dark:border-blue-800 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>Open in Gmail</span>
                        </a>
                      </div>
                    )}

                    {selectedTemplate.channel === 'WhatsApp' && (() => {
                      const waUrl = buildWhatsAppLaunchUrl({
                        phone: prospectPhone,
                        message: renderedBody,
                        defaultCountryCode,
                      });
                      return waUrl ? (
                        <a
                          href={isDemoMode ? '#demo-locked' : waUrl}
                          target={isDemoMode ? undefined : '_blank'}
                          rel="noopener noreferrer"
                          data-testid="outreach-whatsapp-link"
                          onClick={(e) => {
                            if (isDemoMode) {
                              e.preventDefault();
                              onRequireAuth?.('Live Email & WhatsApp Outreach');
                            }
                          }}
                          className="h-9 px-3.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 dark:hover:bg-emerald-900/60 border border-emerald-200 dark:border-emerald-800 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                        >
                          <MessageSquare className="w-3.5 h-3.5" />
                          <span>Open in WhatsApp (Manual)</span>
                        </a>
                      ) : (
                        <span className="text-xs text-slate-500 dark:text-slate-400">
                          Enter a phone number above to launch WhatsApp manually
                        </span>
                      );
                    })()}
                  </div>

                  {confirmSingleSend && activeSender && vars.prospectEmail.trim() && (
                    <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-emerald-900 dark:text-emerald-200 font-medium">
                        Send this email to <span className="font-mono">{vars.prospectEmail.trim()}</span> via {activeSender.label} ({activeSender.email})?
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmSingleSend(false)}
                          className="px-2.5 py-1 rounded border border-emerald-300 dark:border-emerald-700 cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={sendingSingleEmail}
                          onClick={() => void handleConfirmedSingleEmailSend()}
                          className="px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-700 text-white font-semibold disabled:opacity-50 cursor-pointer"
                        >
                          {sendingSingleEmail ? 'Sending...' : 'Confirm & Send'}
                        </button>
                      </div>
                    </div>
                  )}

                  {singleSendNotice && (
                    <div
                      className={`p-2.5 rounded-lg border text-xs ${
                        singleSendNotice.ok
                          ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                          : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
                      }`}
                    >
                      {singleSendNotice.message}
                    </div>
                  )}

                  {selectedTemplate.channel === 'WhatsApp' && (
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {WHATSAPP_MANUAL_SEND_NOTICE}
                    </p>
                  )}
                </div>
              </div>

              {/* Async Batch Outreach Queue (in Outreach Templates tab) */}
              {onEnqueueOutreachBatch && (
                <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                      <div>
                        <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                          Async Batch Outreach Queue
                        </h4>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          Personalize and log this template across up to 500 contacts asynchronously in the background queue.
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid="campaigns-queue-batch-outreach"
                      disabled={queueingBatch || batchTargetContacts.length === 0}
                      onClick={() => void handleQueueBatchOutreach()}
                      className="h-9 px-3.5 text-xs font-semibold text-white bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Layers className="w-3.5 h-3.5" />
                      <span>
                        {queueingBatch
                          ? 'Queueing...'
                          : `Queue Batch (${batchTargetContacts.length} contacts)`}
                      </span>
                    </button>
                  </div>

                  {batchFeedback && (
                    <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-200">
                      {batchFeedback}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={() => setBatchScope('all')}
                      className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer ${
                        batchScope === 'all'
                          ? 'bg-slate-50 dark:bg-blue-950/50 border-blue-600 dark:border-blue-400 text-blue-700 dark:text-blue-300'
                          : 'bg-white dark:bg-[#161F30] border-slate-200 dark:border-[#1E293B] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      All Contacts ({Math.min(contacts.length, 500)})
                    </button>
                    <button
                      type="button"
                      onClick={() => setBatchScope('leads')}
                      className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer ${
                        batchScope === 'leads'
                          ? 'bg-slate-50 dark:bg-blue-950/50 border-blue-600 dark:border-blue-400 text-blue-700 dark:text-blue-300'
                          : 'bg-white dark:bg-[#161F30] border-slate-200 dark:border-[#1E293B] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Leads &amp; Qualified Only
                    </button>
                    <button
                      type="button"
                      onClick={() => setBatchScope('custom')}
                      className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer ${
                        batchScope === 'custom'
                          ? 'bg-slate-50 dark:bg-blue-950/50 border-blue-600 dark:border-blue-400 text-blue-700 dark:text-blue-300'
                          : 'bg-white dark:bg-[#161F30] border-slate-200 dark:border-[#1E293B] text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Select Contacts ({selectedBatchIds.length})
                    </button>
                  </div>

                  {batchScope === 'custom' && (
                    <div className="max-h-36 overflow-y-auto bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg divide-y divide-slate-100 dark:divide-[#1E293B]">
                      {contacts.slice(0, 100).map((c) => {
                        const checked = selectedBatchIds.includes(c.id);
                        return (
                          <label
                            key={c.id}
                            className="px-3 py-2 flex items-center justify-between gap-2 text-xs hover:bg-white dark:hover:bg-[#0F1623] cursor-pointer"
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  setSelectedBatchIds((prev) =>
                                    checked
                                      ? prev.filter((id) => id !== c.id)
                                      : [...prev, c.id]
                                  )
                                }
                                className="rounded border-slate-300 dark:border-slate-600"
                              />
                              <span className="font-medium text-slate-800 dark:text-slate-100 truncate">
                                {getContactDisplayName(c)}
                              </span>
                            </span>
                            <span className="text-slate-500 dark:text-slate-400 truncate">{c.email}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
            </>
          )}
        </div>
      ) : (
        <div data-testid="outreach-lead-forms-view">
          {actions ? (
            <Suspense
              fallback={
                <div className="h-64 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 text-xs text-slate-500 dark:text-slate-400">
                  Loading Lead Forms...
                </div>
              }
            >
              <CampaignsView
                campaigns={campaigns}
                contacts={contacts}
                customFields={customFields}
                actions={actions}
                workspaceId={workspaceId}
                onJumpToContact={onJumpToContact || (() => undefined)}
                onJumpToDeal={onJumpToDeal}
                isDemoMode={isDemoMode}
                onRequireAuth={onRequireAuth}
              />
            </Suspense>
          ) : (
            <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-6 text-xs text-slate-600 dark:text-slate-400">
              Lead Forms require an active workspace session.
            </div>
          )}
        </div>
      )}
    </div>
  );
};
