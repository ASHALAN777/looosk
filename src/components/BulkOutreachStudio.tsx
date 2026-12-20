import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Filter,
  History,
  Layers,
  Mail,
  Play,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import type { OutreachBatchJobPayload } from '../hooks/useBackgroundJobs';
import type { CrmActions } from '../hooks/useCrmData';
import {
  Campaign,
  Company,
  Contact,
  CustomFieldDefinition,
  EmailSenderAccountPublic,
  OutreachCampaignRunRecord,
} from '../types/crm';
import { OUTREACH_TEMPLATES, OutreachTemplate } from '../lib/outreachTemplates';

export interface BulkOutreachStudioProps {
  contacts: Contact[];
  companies: Company[];
  campaigns: Campaign[];
  customFields?: CustomFieldDefinition[];
  usableEmailSenders: EmailSenderAccountPublic[];
  selectedSenderId: string;
  onSelectSenderId: (id: string) => void;
  onOpenEmailSettings?: () => void;
  onEnqueueOutreachBatch?: (payload: OutreachBatchJobPayload, label: string) => Promise<void>;
  actions?: CrmActions;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
  defaultTemplate?: OutreachTemplate;
}

export const BulkOutreachStudio: React.FC<BulkOutreachStudioProps> = ({
  contacts,
  companies,
  campaigns,
  customFields = [],
  usableEmailSenders,
  selectedSenderId,
  onSelectSenderId,
  onOpenEmailSettings,
  onEnqueueOutreachBatch,
  actions,
  isDemoMode = false,
  onRequireAuth,
  defaultTemplate,
}) => {
  // Campaign & Template selection
  const [selectedCampaignId, setSelectedCampaignId] = useState<string>(
    campaigns[0]?.id || 'new_campaign'
  );
  const [customCampaignName, setCustomCampaignName] = useState<string>('Q4 Executive Outreach');

  const selectedTemplate = defaultTemplate || OUTREACH_TEMPLATES[0];
  const [subjectTemplate, setSubjectTemplate] = useState<string>(
    selectedTemplate.subject || 'Quick question regarding your growth plans at {{company_name}}'
  );
  const [bodyTemplate, setBodyTemplate] = useState<string>(selectedTemplate.body);

  // Audience Targeting
  const [targetingScope, setTargetingScope] = useState<'all' | 'leads' | 'filtered' | 'selected'>('leads');
  const [stageFilter, setStageFilter] = useState<string>('All');
  const [tagFilter, setTagFilter] = useState<string>('All');
  const [selectedContactIds, setSelectedContactIds] = useState<Set<string>>(new Set());
  const [contactSearch, setContactSearch] = useState<string>('');

  // Throttle (ms)
  const [throttleMs, setThrottleMs] = useState<number>(100);

  // Modal & UI States
  const [showConfirmModal, setShowConfirmModal] = useState<boolean>(false);
  const [queueing, setQueueing] = useState<boolean>(false);
  const [feedbackNotice, setFeedbackNotice] = useState<{ ok: boolean; msg: string } | null>(null);
  const [activeHistoryRun, setActiveHistoryRun] = useState<OutreachCampaignRunRecord | null>(null);

  // Available tags & stages for filtering
  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const c of contacts) {
      for (const t of c.tags || []) set.add(t);
    }
    return Array.from(set).sort();
  }, [contacts]);

  // Compute targeted contacts before deduplication/opt-out analysis
  const rawTargetContacts = useMemo(() => {
    if (targetingScope === 'leads') {
      return contacts.filter(
        (c) =>
          c.lifecycleStage === 'Lead' ||
          c.lifecycleStage === 'MQL' ||
          c.lifecycleStage === 'SQL' ||
          c.leadStatus === 'New' ||
          c.leadStatus === 'Attempted'
      );
    }
    if (targetingScope === 'selected') {
      return contacts.filter((c) => selectedContactIds.has(c.id));
    }
    if (targetingScope === 'filtered') {
      return contacts.filter((c) => {
        if (stageFilter !== 'All' && c.lifecycleStage !== stageFilter) return false;
        if (tagFilter !== 'All' && !(c.tags || []).includes(tagFilter)) return false;
        return true;
      });
    }
    return contacts;
  }, [contacts, targetingScope, selectedContactIds, stageFilter, tagFilter]);

  // Perform opt-out & duplicate email suppression analysis
  const analysis = useMemo(() => {
    const seenEmails = new Set<string>();
    const qualified: Contact[] = [];
    const optedOut: Contact[] = [];
    const duplicates: Contact[] = [];
    const missingEmail: Contact[] = [];

    for (const c of rawTargetContacts) {
      const email = (c.email || '').trim().toLowerCase();
      if (!email || !email.includes('@') || email.includes('example.com')) {
        missingEmail.push(c);
        continue;
      }
      if (c.emailOptOut) {
        optedOut.push(c);
        continue;
      }
      if (seenEmails.has(email)) {
        duplicates.push(c);
        continue;
      }
      seenEmails.add(email);
      qualified.push(c);
    }

    return {
      total: rawTargetContacts.length,
      qualified,
      optedOut,
      duplicates,
      missingEmail,
    };
  }, [rawTargetContacts]);

  // Active sender info
  const activeSender = useMemo(
    () => usableEmailSenders.find((s) => s.id === selectedSenderId) || usableEmailSenders[0] || null,
    [usableEmailSenders, selectedSenderId]
  );

  // Quick insert token helper
  const insertToken = (token: string, target: 'subject' | 'body') => {
    if (target === 'subject') {
      setSubjectTemplate((prev) => `${prev} ${token}`);
    } else {
      setBodyTemplate((prev) => `${prev} ${token}`);
    }
  };

  // Sample render for first qualified recipient
  const sampleRecipient = analysis.qualified[0] || contacts[0];
  const sampleSubject = useMemo(() => {
    if (!sampleRecipient) return subjectTemplate;
    return subjectTemplate
      .replace(/\{\{first_name\}\}/gi, sampleRecipient.firstName || 'there')
      .replace(/\{\{last_name\}\}/gi, sampleRecipient.lastName || '')
      .replace(/\{\{company_name\}\}/gi, sampleRecipient.companyName || 'your team')
      .replace(/\{\{email\}\}/gi, sampleRecipient.email || '');
  }, [subjectTemplate, sampleRecipient]);

  const sampleBody = useMemo(() => {
    if (!sampleRecipient) return bodyTemplate;
    let rendered = bodyTemplate
      .replace(/\{\{first_name\}\}/gi, sampleRecipient.firstName || 'there')
      .replace(/\{\{last_name\}\}/gi, sampleRecipient.lastName || '')
      .replace(/\{\{company_name\}\}/gi, sampleRecipient.companyName || 'your team')
      .replace(/\{\{email\}\}/gi, sampleRecipient.email || '');

    if (sampleRecipient.customValues) {
      for (const [k, v] of Object.entries(sampleRecipient.customValues)) {
        rendered = rendered.replace(new RegExp(`\\{\\{custom\\.${k}\\}\\}`, 'gi'), String(v));
      }
    }
    return rendered;
  }, [bodyTemplate, sampleRecipient]);

  // Handle launch batch
  const handleLaunchBatch = async () => {
    if (!onEnqueueOutreachBatch) return;
    if (isDemoMode) {
      onRequireAuth?.('Bulk Email Outreach');
      return;
    }
    if (analysis.qualified.length === 0) {
      setFeedbackNotice({ ok: false, msg: 'No qualified recipients available to receive email.' });
      return;
    }
    if (!activeSender) {
      setFeedbackNotice({ ok: false, msg: 'Please connect and select an email sender account first.' });
      return;
    }

    setQueueing(true);
    setFeedbackNotice(null);

    const campaignTitle =
      selectedCampaignId === 'new_campaign'
        ? customCampaignName.trim() || 'Bulk Campaign'
        : campaigns.find((c) => c.id === selectedCampaignId)?.name || 'Bulk Campaign';

    // Ensure campaign exists in BYOS
    let effectiveCampaignId = selectedCampaignId;
    if (effectiveCampaignId === 'new_campaign' && actions) {
      try {
        effectiveCampaignId = await actions.createCampaign({
          name: campaignTitle,
          kind: 'Email Template',
          status: 'Active',
          subject: subjectTemplate,
          body: bodyTemplate,
          sentCount: 0,
          replyCount: 0,
          conversionCount: 0,
          outreachHistory: [],
          mappedCustomFieldIds: [],
        });
      } catch {
        effectiveCampaignId = `camp_${Date.now()}`;
      }
    }

    try {
      const payload: OutreachBatchJobPayload = {
        campaignId: effectiveCampaignId,
        campaignName: campaignTitle,
        channel: 'Email',
        subjectTemplate,
        bodyTemplate,
        senderAccountId: activeSender.id,
        throttleMs,
        recipients: analysis.qualified.map((c) => ({
          contactId: c.id,
          firstName: c.firstName,
          lastName: c.lastName,
          email: c.email,
          phone: c.phone,
          companyName: c.companyName,
          customValues: c.customValues,
          emailOptOut: c.emailOptOut,
        })),
      };

      await onEnqueueOutreachBatch(
        payload,
        `Outreach Batch: "${campaignTitle}" (${analysis.qualified.length} emails)`
      );

      setShowConfirmModal(false);
      setFeedbackNotice({
        ok: true,
        msg: `Successfully enqueued ${analysis.qualified.length} emails to the background worker pool!`,
      });
      setTimeout(() => setFeedbackNotice(null), 6000);
    } catch (err) {
      setFeedbackNotice({
        ok: false,
        msg: err instanceof Error ? err.message : 'Failed to launch background outreach batch.',
      });
    } finally {
      setQueueing(false);
    }
  };

  // Compile all campaign outreach run records from BYOS
  const allOutreachHistory = useMemo(() => {
    const list: OutreachCampaignRunRecord[] = [];
    for (const c of campaigns) {
      if (Array.isArray(c.outreachHistory)) {
        list.push(...c.outreachHistory);
      }
    }
    return list.sort((a, b) => new Date(b.executedAt).getTime() - new Date(a.executedAt).getTime());
  }, [campaigns]);

  return (
    <div data-testid="bulk-outreach-studio" className="space-y-6">
      {/* Feedback banner */}
      {feedbackNotice && (
        <div
          className={`p-3.5 rounded-xl border flex items-center gap-2 text-xs font-medium ${
            feedbackNotice.ok
              ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
              : 'bg-rose-50 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200'
          }`}
        >
          {feedbackNotice.ok ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
          )}
          <span>{feedbackNotice.msg}</span>
        </div>
      )}

      {/* Configuration Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left Column: Targeting & Sender */}
        <div className="lg:col-span-5 space-y-4">
          {/* Sender Account Card */}
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Mail className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100 uppercase tracking-wider">
                  Connected Sender Account
                </h4>
              </div>
              {onOpenEmailSettings && (
                <button
                  type="button"
                  onClick={onOpenEmailSettings}
                  className="text-xs text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  Manage Senders
                </button>
              )}
            </div>

            {usableEmailSenders.length === 0 ? (
              <div className="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-lg text-xs text-amber-800 dark:text-amber-200 space-y-2">
                <p>No verified email accounts connected yet.</p>
                {onOpenEmailSettings && (
                  <button
                    type="button"
                    onClick={onOpenEmailSettings}
                    className="px-2.5 py-1 text-xs font-semibold bg-amber-600 hover:bg-amber-700 text-white rounded cursor-pointer"
                  >
                    Connect Gmail / Outlook / SMTP
                  </button>
                )}
              </div>
            ) : (
              <select
                value={activeSender?.id || ''}
                onChange={(e) => onSelectSenderId(e.target.value)}
                className="w-full h-9 px-3 text-xs bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-slate-800 dark:text-slate-200 font-medium"
              >
                {usableEmailSenders.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.label} ({s.email}) — {s.provider.toUpperCase()} {s.isDefault ? '· Default' : ''}
                  </option>
                ))}
              </select>
            )}

            {/* Campaign Definition */}
            <div className="pt-2 border-t border-slate-100 dark:border-[#1E293B] space-y-2">
              <label className="text-xs font-medium text-slate-700 dark:text-slate-300 block">
                BYOS Campaign Destination
              </label>
              <select
                value={selectedCampaignId}
                onChange={(e) => setSelectedCampaignId(e.target.value)}
                className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-slate-800 dark:text-slate-200"
              >
                <option value="new_campaign">+ Create New Campaign Record</option>
                {campaigns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.sentCount || 0} sent previously)
                  </option>
                ))}
              </select>
              {selectedCampaignId === 'new_campaign' && (
                <input
                  type="text"
                  value={customCampaignName}
                  onChange={(e) => setCustomCampaignName(e.target.value)}
                  placeholder="Campaign Title..."
                  className="w-full h-8 px-3 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-800 dark:text-slate-200"
                />
              )}
            </div>
          </div>

          {/* Audience Targeting Card */}
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-4 space-y-3">
            <div className="flex items-center gap-2">
              <Users className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100 uppercase tracking-wider">
                Audience Targeting
              </h4>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs font-medium">
              <button
                type="button"
                onClick={() => setTargetingScope('leads')}
                className={`p-2.5 rounded-lg border text-left cursor-pointer transition-colors ${
                  targetingScope === 'leads'
                    ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                    : 'border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#161F30] text-slate-700 dark:text-slate-300'
                }`}
              >
                <p className="font-semibold">Leads &amp; Inbound</p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">Prospects &amp; unqualified</p>
              </button>

              <button
                type="button"
                onClick={() => setTargetingScope('all')}
                className={`p-2.5 rounded-lg border text-left cursor-pointer transition-colors ${
                  targetingScope === 'all'
                    ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                    : 'border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#161F30] text-slate-700 dark:text-slate-300'
                }`}
              >
                <p className="font-semibold">All Contacts</p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">{contacts.length} total</p>
              </button>

              <button
                type="button"
                onClick={() => setTargetingScope('filtered')}
                className={`p-2.5 rounded-lg border text-left cursor-pointer transition-colors ${
                  targetingScope === 'filtered'
                    ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                    : 'border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#161F30] text-slate-700 dark:text-slate-300'
                }`}
              >
                <p className="font-semibold">By Tag / Stage</p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">Filtered criteria</p>
              </button>

              <button
                type="button"
                onClick={() => setTargetingScope('selected')}
                className={`p-2.5 rounded-lg border text-left cursor-pointer transition-colors ${
                  targetingScope === 'selected'
                    ? 'border-blue-600 bg-blue-50/60 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                    : 'border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#161F30] text-slate-700 dark:text-slate-300'
                }`}
              >
                <p className="font-semibold">Custom Selected</p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">{selectedContactIds.size} checked</p>
              </button>
            </div>

            {/* Filter controls */}
            {targetingScope === 'filtered' && (
              <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 dark:border-[#1E293B]">
                <div>
                  <label className="text-[11px] text-slate-500 dark:text-slate-400 block mb-1">Tag</label>
                  <select
                    value={tagFilter}
                    onChange={(e) => setTagFilter(e.target.value)}
                    className="w-full h-8 px-2 text-xs bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded"
                  >
                    <option value="All">All Tags</option>
                    {allTags.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="text-[11px] text-slate-500 dark:text-slate-400 block mb-1">Stage</label>
                  <select
                    value={stageFilter}
                    onChange={(e) => setStageFilter(e.target.value)}
                    className="w-full h-8 px-2 text-xs bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded"
                  >
                    <option value="All">All Stages</option>
                    <option value="Lead">Lead</option>
                    <option value="MQL">MQL</option>
                    <option value="SQL">SQL</option>
                    <option value="Opportunity">Opportunity</option>
                    <option value="Customer">Customer</option>
                  </select>
                </div>
              </div>
            )}

            {/* Selected contacts checklist */}
            {targetingScope === 'selected' && (
              <div className="pt-2 border-t border-slate-100 dark:border-[#1E293B] space-y-2">
                <input
                  type="text"
                  value={contactSearch}
                  onChange={(e) => setContactSearch(e.target.value)}
                  placeholder="Filter contacts..."
                  className="w-full h-7 px-2.5 text-xs bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded"
                />
                <div className="max-h-40 overflow-y-auto divide-y divide-slate-100 dark:divide-[#1E293B] bg-slate-50 dark:bg-[#161F30] rounded border border-slate-200 dark:border-[#1E293B]">
                  {contacts
                    .filter((c) => {
                      if (!contactSearch) return true;
                      const q = contactSearch.toLowerCase();
                      return `${c.firstName} ${c.lastName} ${c.email}`.toLowerCase().includes(q);
                    })
                    .slice(0, 100)
                    .map((c) => {
                      const checked = selectedContactIds.has(c.id);
                      return (
                        <label
                          key={c.id}
                          className="px-2.5 py-1.5 flex items-center justify-between text-xs hover:bg-white dark:hover:bg-slate-900 cursor-pointer"
                        >
                          <span className="flex items-center gap-2 truncate">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                const next = new Set(selectedContactIds);
                                if (checked) next.delete(c.id);
                                else next.add(c.id);
                                setSelectedContactIds(next);
                              }}
                            />
                            <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                              {c.firstName} {c.lastName}
                            </span>
                          </span>
                          <span className="text-[11px] text-slate-400 truncate">{c.email}</span>
                        </label>
                      );
                    })}
                </div>
              </div>
            )}
          </div>

          {/* Suppression & Delivery Breakdown Card */}
          <div className="bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-xl p-4 space-y-2.5">
            <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100 uppercase tracking-wider flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
              <span>Recipient &amp; Suppression Breakdown</span>
            </h4>

            <div className="space-y-1.5 text-xs">
              <div className="flex items-center justify-between py-1 border-b border-slate-200/60 dark:border-[#1E293B]">
                <span className="text-slate-600 dark:text-slate-400">Target Audience Matched:</span>
                <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                  {analysis.total} contacts
                </span>
              </div>
              <div className="flex items-center justify-between py-1 border-b border-slate-200/60 dark:border-[#1E293B] text-emerald-700 dark:text-emerald-300">
                <span className="font-medium flex items-center gap-1">
                  <Check className="w-3.5 h-3.5" /> Qualified to Receive:
                </span>
                <span className="font-mono font-bold">{analysis.qualified.length} recipients</span>
              </div>
              {analysis.optedOut.length > 0 && (
                <div className="flex items-center justify-between py-1 border-b border-slate-200/60 dark:border-[#1E293B] text-amber-700 dark:text-amber-300">
                  <span>Suppressed (Marketing Opt-Out):</span>
                  <span className="font-mono">{analysis.optedOut.length} contacts</span>
                </div>
              )}
              {analysis.duplicates.length > 0 && (
                <div className="flex items-center justify-between py-1 border-b border-slate-200/60 dark:border-[#1E293B] text-amber-700 dark:text-amber-300">
                  <span>Suppressed (Duplicate Emails):</span>
                  <span className="font-mono">{analysis.duplicates.length} duplicate</span>
                </div>
              )}
              {analysis.missingEmail.length > 0 && (
                <div className="flex items-center justify-between py-1 text-slate-500 dark:text-slate-400">
                  <span>Excluded (Missing/Invalid Email):</span>
                  <span className="font-mono">{analysis.missingEmail.length} contacts</span>
                </div>
              )}
            </div>

            {/* Throttle selection */}
            <div className="pt-2 border-t border-slate-200 dark:border-[#1E293B]">
              <label className="text-[11px] font-medium text-slate-600 dark:text-slate-400 block mb-1">
                Dispatch Throttle Delay (Per Recipient)
              </label>
              <div className="grid grid-cols-3 gap-1.5 text-xs">
                <button
                  type="button"
                  onClick={() => setThrottleMs(150)}
                  className={`py-1 px-2 rounded border font-medium cursor-pointer ${
                    throttleMs === 150
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  Safe (150ms)
                </button>
                <button
                  type="button"
                  onClick={() => setThrottleMs(80)}
                  className={`py-1 px-2 rounded border font-medium cursor-pointer ${
                    throttleMs === 80
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  Normal (80ms)
                </button>
                <button
                  type="button"
                  onClick={() => setThrottleMs(30)}
                  className={`py-1 px-2 rounded border font-medium cursor-pointer ${
                    throttleMs === 30
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  Fast (30ms)
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Right Column: Template Composer & Merge Variable Insertion */}
        <div className="lg:col-span-7 space-y-4">
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100 uppercase tracking-wider">
                Outreach Message &amp; Merge Fields
              </h4>
              <span className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                Throttled Background Worker
              </span>
            </div>

            {/* Merge variable insertion pills */}
            <div className="space-y-1.5">
              <label className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
                Click to Insert Merge Tag
              </label>
              <div className="flex flex-wrap gap-1.5 text-xs">
                <button
                  type="button"
                  onClick={() => insertToken('{{first_name}}', 'body')}
                  className="px-2 py-0.5 rounded bg-slate-100 dark:bg-[#161F30] hover:bg-blue-50 dark:hover:bg-blue-950/40 text-slate-700 dark:text-slate-300 font-mono text-[11px] border border-slate-200 dark:border-[#1E293B] cursor-pointer"
                >
                  + &#123;&#123;first_name&#125;&#125;
                </button>
                <button
                  type="button"
                  onClick={() => insertToken('{{last_name}}', 'body')}
                  className="px-2 py-0.5 rounded bg-slate-100 dark:bg-[#161F30] hover:bg-blue-50 dark:hover:bg-blue-950/40 text-slate-700 dark:text-slate-300 font-mono text-[11px] border border-slate-200 dark:border-[#1E293B] cursor-pointer"
                >
                  + &#123;&#123;last_name&#125;&#125;
                </button>
                <button
                  type="button"
                  onClick={() => insertToken('{{company_name}}', 'body')}
                  className="px-2 py-0.5 rounded bg-slate-100 dark:bg-[#161F30] hover:bg-blue-50 dark:hover:bg-blue-950/40 text-slate-700 dark:text-slate-300 font-mono text-[11px] border border-slate-200 dark:border-[#1E293B] cursor-pointer"
                >
                  + &#123;&#123;company_name&#125;&#125;
                </button>
                <button
                  type="button"
                  onClick={() => insertToken('{{email}}', 'body')}
                  className="px-2 py-0.5 rounded bg-slate-100 dark:bg-[#161F30] hover:bg-blue-50 dark:hover:bg-blue-950/40 text-slate-700 dark:text-slate-300 font-mono text-[11px] border border-slate-200 dark:border-[#1E293B] cursor-pointer"
                >
                  + &#123;&#123;email&#125;&#125;
                </button>
                {customFields.map((cf) => (
                  <button
                    key={cf.id}
                    type="button"
                    onClick={() => insertToken(`{{custom.${cf.id}}}`, 'body')}
                    className="px-2 py-0.5 rounded bg-purple-50 dark:bg-purple-950/40 hover:bg-purple-100 text-purple-700 dark:text-purple-300 font-mono text-[11px] border border-purple-200 dark:border-purple-800 cursor-pointer"
                  >
                    + &#123;&#123;custom.{cf.id}&#125;&#125;
                  </button>
                ))}
              </div>
            </div>

            {/* Subject Template */}
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                  Subject Line Template
                </label>
                <button
                  type="button"
                  onClick={() => insertToken('{{first_name}}', 'subject')}
                  className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  + Add &#123;&#123;first_name&#125;&#125;
                </button>
              </div>
              <input
                type="text"
                value={subjectTemplate}
                onChange={(e) => setSubjectTemplate(e.target.value)}
                className="w-full h-9 px-3 text-xs bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-slate-900 dark:text-slate-100 font-mono"
              />
            </div>

            {/* Body Template */}
            <div className="space-y-1">
              <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                Email Body Template
              </label>
              <textarea
                rows={9}
                value={bodyTemplate}
                onChange={(e) => setBodyTemplate(e.target.value)}
                className="w-full p-3 text-xs bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg text-slate-900 dark:text-slate-100 font-mono leading-relaxed"
              />
            </div>

            {/* Live Sample Preview */}
            <div className="p-3 bg-slate-50 dark:bg-[#161F30]/60 border border-slate-200 dark:border-[#1E293B] rounded-lg space-y-2">
              <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                <span className="font-semibold uppercase tracking-wider">Live Sample Preview:</span>
                <span>Recipient: {sampleRecipient ? `${sampleRecipient.firstName} (${sampleRecipient.email})` : 'Sample'}</span>
              </div>
              <div className="text-xs space-y-1">
                <p className="font-semibold text-slate-800 dark:text-slate-200">
                  Subject: <span className="font-normal font-sans">{sampleSubject}</span>
                </p>
                <div className="p-2.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-[#1E293B] rounded text-slate-700 dark:text-slate-300 whitespace-pre-wrap font-sans text-xs max-h-36 overflow-y-auto">
                  {sampleBody}
                </div>
              </div>
            </div>

            {/* Action Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
              <div className="text-xs text-slate-500 dark:text-slate-400">
                <span>Sender: </span>
                <span className="font-semibold text-slate-800 dark:text-slate-200">
                  {activeSender ? `${activeSender.label} (${activeSender.email})` : 'None connected'}
                </span>
              </div>

              <button
                type="button"
                data-testid="launch-bulk-outreach-btn"
                disabled={analysis.qualified.length === 0 || !activeSender}
                onClick={() => setShowConfirmModal(true)}
                className="h-9 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer shadow-xs"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Review &amp; Launch Batch ({analysis.qualified.length} Emails)</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Campaign Outreach Run History & Delivery Results (BYOS Persistence) */}
      <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <History className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100 uppercase tracking-wider">
              Campaign Delivery History &amp; Recipient Audit (BYOS)
            </h4>
          </div>
          <span className="text-xs text-slate-500 dark:text-slate-400 font-mono">
            {allOutreachHistory.length} recorded runs
          </span>
        </div>

        {allOutreachHistory.length === 0 ? (
          <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-[#161F30] rounded-lg">
            No batch outreach runs recorded yet. Enqueue a campaign above to view permanent delivery results.
          </div>
        ) : (
          <div className="space-y-3">
            <div className="divide-y divide-slate-100 dark:divide-[#1E293B] border border-slate-200 dark:border-[#1E293B] rounded-lg overflow-hidden">
              {allOutreachHistory.slice(0, 10).map((run) => (
                <div key={run.id} className="p-3.5 bg-white dark:bg-[#0F1623] space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <p className="text-xs font-bold text-slate-900 dark:text-slate-100">
                        {run.campaignName}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        Executed: {new Date(run.executedAt).toLocaleString()} · Channel: {run.channel}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 text-xs">
                      <span className="px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 font-medium">
                        {run.sentCount} Sent
                      </span>
                      {run.failedCount > 0 && (
                        <span className="px-2 py-0.5 rounded bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 font-medium">
                          {run.failedCount} Failed
                        </span>
                      )}
                      {run.skippedCount > 0 && (
                        <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 font-medium">
                          {run.skippedCount} Skipped
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => setActiveHistoryRun(activeHistoryRun?.id === run.id ? null : run)}
                        className="px-2.5 py-1 text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                      >
                        {activeHistoryRun?.id === run.id ? 'Hide Details' : 'View Recipients'}
                      </button>
                    </div>
                  </div>

                  {/* Expanded Recipient Results Drawer */}
                  {activeHistoryRun?.id === run.id && (
                    <div className="mt-3 p-3 bg-slate-50 dark:bg-[#161F30] rounded-lg border border-slate-200 dark:border-[#1E293B] space-y-2">
                      <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 block uppercase">
                        Recipient Results ({run.recipientResults.length})
                      </span>
                      <div className="max-h-48 overflow-y-auto divide-y divide-slate-200/60 dark:divide-[#1E293B]">
                        {run.recipientResults.map((rec, idx) => (
                          <div key={idx} className="py-1.5 flex items-center justify-between text-xs">
                            <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                              {rec.contactName || rec.email}
                              <span className="ml-1 text-[11px] text-slate-400 font-mono">({rec.email})</span>
                            </span>
                            <div className="flex items-center gap-2 shrink-0">
                              {rec.status === 'sent' && (
                                <span className="px-2 py-0.5 text-[10px] font-semibold bg-emerald-100 dark:bg-emerald-950/80 text-emerald-800 dark:text-emerald-200 rounded">
                                  Sent
                                </span>
                              )}
                              {rec.status === 'failed' && (
                                <span className="px-2 py-0.5 text-[10px] font-semibold bg-rose-100 dark:bg-rose-950/80 text-rose-800 dark:text-rose-200 rounded" title={rec.error}>
                                  Failed: {rec.error || 'Delivery failed'}
                                </span>
                              )}
                              {rec.status === 'skipped' && (
                                <span className="px-2 py-0.5 text-[10px] font-semibold bg-amber-100 dark:bg-amber-950/80 text-amber-800 dark:text-amber-200 rounded">
                                  Skipped: {rec.error || 'Opted out or duplicate'}
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Pre-flight Confirmation Dialog */}
      {showConfirmModal && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-2xl max-w-lg w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-[#1E293B]">
              <div className="flex items-center gap-2">
                <Send className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                  Confirm Bulk Outreach Launch
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowConfirmModal(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs text-slate-600 dark:text-slate-300">
              <p>
                You are about to queue real emails to <strong className="text-slate-900 dark:text-slate-100">{analysis.qualified.length} qualified recipients</strong> using your connected sender account.
              </p>

              <div className="p-3 bg-slate-50 dark:bg-[#161F30] rounded-xl space-y-1.5 text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-500">Sender Account:</span>
                  <span className="font-semibold text-slate-900 dark:text-slate-100">{activeSender?.email}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Total Enqueued:</span>
                  <span className="font-semibold font-mono text-emerald-600">{analysis.qualified.length} recipients</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Suppressed Opt-Out:</span>
                  <span className="font-mono text-amber-600">{analysis.optedOut.length} contacts</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Suppressed Duplicates:</span>
                  <span className="font-mono text-amber-600">{analysis.duplicates.length} emails</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Dispatch Throttle:</span>
                  <span className="font-mono">{throttleMs}ms per email</span>
                </div>
              </div>

              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                Emails will be processed in the background by the worker pool. CRM activities will be logged strictly for successfully delivered emails, and definitions/results will be persisted to your customer BYOS.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setShowConfirmModal(false)}
                className="px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={queueing}
                onClick={() => void handleLaunchBatch()}
                className="px-4 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 cursor-pointer shadow-xs"
              >
                {queueing ? (
                  <span>Queueing...</span>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5" />
                    <span>Launch Batch Now</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
