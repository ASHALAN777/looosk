import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  GripVertical,
  Layers,
  Link2,
  Mail,
  MessageCircle,
  Palette,
  PhoneCall,
  Plus,
  Save,
  Send,
  Trash2,
} from 'lucide-react';
import type { OutreachBatchJobPayload } from '../hooks/useBackgroundJobs';
import { CrmActions } from '../hooks/useCrmData';
import {
  FORM_FIELD_PALETTE,
  PUBLIC_APP_ORIGIN,
  buildAutoResizeIframeEmbedCode,
  buildPublicFormShareUrl,
  createDefaultLeadFormConfig,
  sanitizeHexColor,
  sanitizeLeadFormConfig,
  validateHttpsImageUrl,
} from '../lib/formConfig';
import { buildWhatsAppLaunchUrl } from '../lib/whatsapp';
import {
  CAMPAIGN_KINDS,
  CAMPAIGN_STATUSES,
  Campaign,
  CampaignKind,
  CampaignStatus,
  Contact,
  CustomFieldDefinition,
  FIELD_LIMITS,
  FormFieldConfig,
  FormFieldType,
  LeadFormConfig,
} from '../types/crm';

interface CampaignsViewProps {
  campaigns: Campaign[];
  contacts: Contact[];
  customFields: CustomFieldDefinition[];
  actions: CrmActions;
  workspaceId?: string;
  pendingBookingSnippet?: string | null;
  onConsumeBookingSnippet?: () => void;
  onEnqueueOutreachBatch?: (payload: OutreachBatchJobPayload, label: string) => Promise<void>;
  onJumpToContact: (contactId: string) => void;
  onJumpToDeal?: (dealId: string) => void;
  defaultCountryCode?: string;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
}

export const CampaignsView: React.FC<CampaignsViewProps> = ({
  campaigns,
  contacts,
  customFields,
  actions,
  workspaceId = 'demo-workspace',
  pendingBookingSnippet,
  onConsumeBookingSnippet,
  onEnqueueOutreachBatch,
  onJumpToContact,
  onJumpToDeal,
  defaultCountryCode = '+1',
  isDemoMode = false,
  onRequireAuth,
}) => {
  const contactCustomFields = customFields.filter((f) => f.entity === 'contact');

  const [selectedId, setSelectedId] = useState<string>(campaigns[0]?.id || '');
  const [creating, setCreating] = useState(false);

  const activeCampaign = useMemo(
    () => campaigns.find((c) => c.id === selectedId) || campaigns[0] || null,
    [campaigns, selectedId]
  );

  // Composer state
  const [newName, setNewName] = useState('');
  const [newKind, setNewKind] = useState<CampaignKind>('Email Template');
  const [newSubject, setNewSubject] = useState('');
  const [newBody, setNewBody] = useState('');
  const [newMappedFields, setNewMappedFields] = useState<string[]>([]);

  // Send template to contact state
  const [targetContactId, setTargetContactId] = useState<string>(contacts[0]?.id || '');
  const [sendFeedback, setSendFeedback] = useState<string | null>(null);
  const [batchScope, setBatchScope] = useState<'all' | 'leads' | 'custom'>('all');
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>([]);
  const [queueingBatch, setQueueingBatch] = useState(false);

  // Template inline edit state
  const [editingTemplate, setEditingTemplate] = useState(false);
  const [templateSubjectDraft, setTemplateSubjectDraft] = useState('');
  const [templateBodyDraft, setTemplateBodyDraft] = useState('');

  // Lead Form Builder state (zero-dependency DnD)
  const [draftFormConfig, setDraftFormConfig] = useState<LeadFormConfig>(() =>
    createDefaultLeadFormConfig(activeCampaign || undefined)
  );
  const [hasUnsavedFormChanges, setHasUnsavedFormChanges] = useState(false);
  const [savingFormConfig, setSavingFormConfig] = useState(false);
  const [formSaveNotice, setFormSaveNotice] = useState<string | null>(null);
  const [previewThankYou, setPreviewThankYou] = useState(false);
  const [draggedFieldId, setDraggedFieldId] = useState<string | null>(null);
  const [draggedPaletteType, setDraggedPaletteType] = useState<FormFieldType | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedEmbed, setCopiedEmbed] = useState(false);

  // Quick Walk-In / Phone Lead Intake Form state
  const [formFirst, setFormFirst] = useState('');
  const [formLast, setFormLast] = useState('');
  const [formEmail, setFormEmail] = useState('');
  const [formCompany, setFormCompany] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formNotes, setFormNotes] = useState('');
  const [formCustomValues, setFormCustomValues] = useState<Record<string, string>>({});
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [formCreatedResult, setFormCreatedResult] = useState<{
    contactId: string;
    dealId: string;
  } | null>(null);

  // Sync draft form config when switching active campaign
  useEffect(() => {
    if (!activeCampaign) return;
    if (activeCampaign.kind === 'Lead Form') {
      setDraftFormConfig(sanitizeLeadFormConfig(activeCampaign.formConfig, activeCampaign));
      setHasUnsavedFormChanges(false);
      setPreviewThankYou(false);
    } else {
      setEditingTemplate(false);
      setTemplateSubjectDraft(activeCampaign.subject || '');
      setTemplateBodyDraft(activeCampaign.body || '');
    }
  }, [activeCampaign?.id]);

  // Handle booking link snippet insertion triggered from Meeting Scheduler
  useEffect(() => {
    if (!pendingBookingSnippet) return;
    const templateTarget =
      (activeCampaign && activeCampaign.kind !== 'Lead Form' ? activeCampaign : null) ||
      campaigns.find((c) => c.kind !== 'Lead Form');
    if (templateTarget) {
      setCreating(false);
      setSelectedId(templateTarget.id);
      const separator = templateTarget.body.trim() ? '\n\n' : '';
      const updatedBody = `${templateTarget.body.trimEnd()}${separator}Book a time directly on my calendar: ${pendingBookingSnippet}`;
      void actions.updateCampaign(templateTarget.id, { body: updatedBody });
      setTemplateBodyDraft(updatedBody);
      setSendFeedback(`Inserted booking link into "${templateTarget.name}".`);
      setTimeout(() => setSendFeedback(null), 4000);
    }
    onConsumeBookingSnippet?.();
  }, [pendingBookingSnippet]);

  const selectedContact = useMemo(
    () => contacts.find((c) => c.id === targetContactId) || contacts[0] || null,
    [contacts, targetContactId]
  );

  const mappedFormFields = useMemo(() => {
    if (!activeCampaign) return [];
    const ids = activeCampaign.mappedCustomFieldIds || [];
    return contactCustomFields.filter((f) => ids.includes(f.id));
  }, [activeCampaign, contactCustomFields]);

  const renderTokens = (text: string, contact: Contact | null): string => {
    if (!contact) return text;
    return text
      .replace(/\{\{first_name\}\}/gi, contact.firstName)
      .replace(/\{\{last_name\}\}/gi, contact.lastName)
      .replace(/\{\{company_name\}\}/gi, contact.companyName || 'your team')
      .replace(/\{\{email\}\}/gi, contact.email);
  };

  const handleCreateCampaign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    const defaultFormConfig =
      newKind === 'Lead Form'
        ? createDefaultLeadFormConfig({
            name: newName.trim(),
            subject: newSubject.trim(),
            body: newBody.trim(),
          })
        : undefined;
    const id = await actions.createCampaign({
      kind: newKind,
      name: newName.trim(),
      subject: newSubject.trim(),
      body: newBody.trim(),
      status: 'Active',
      sentCount: 0,
      replyCount: 0,
      conversionCount: 0,
      mappedCustomFieldIds: newKind === 'Lead Form' ? newMappedFields : [],
      ...(defaultFormConfig ? { formConfig: defaultFormConfig } : {}),
    });
    setSelectedId(id);
    setCreating(false);
    setNewName('');
    setNewSubject('');
    setNewBody('');
    setNewMappedFields([]);
  };

  const handleSendAndLog = async () => {
    if (!activeCampaign || !selectedContact) return;
    if (isDemoMode) {
      onRequireAuth?.('Live Email & WhatsApp Outreach');
      return;
    }
    const subject = renderTokens(activeCampaign.subject, selectedContact);
    const body = renderTokens(activeCampaign.body, selectedContact);
    await actions.sendTemplateToContact(activeCampaign, selectedContact, subject, body);
    const channelLabel =
      activeCampaign.kind === 'WhatsApp Template'
        ? 'WhatsApp message'
        : activeCampaign.kind === 'SMS Template'
          ? 'SMS message'
          : 'outreach email';
    setSendFeedback(
      `Logged ${channelLabel} to ${selectedContact.firstName} ${selectedContact.lastName}`
    );
    setTimeout(() => setSendFeedback(null), 3500);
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
    if (!activeCampaign || !onEnqueueOutreachBatch || batchTargetContacts.length === 0) return;
    if (isDemoMode) {
      onRequireAuth?.('Live Email & WhatsApp Outreach');
      return;
    }
    const channel: 'Email' | 'WhatsApp' | 'SMS' =
      activeCampaign.kind === 'WhatsApp Template'
        ? 'WhatsApp'
        : activeCampaign.kind === 'SMS Template'
          ? 'SMS'
          : 'Email';
    setQueueingBatch(true);
    try {
      await onEnqueueOutreachBatch(
        {
          campaignId: activeCampaign.id,
          campaignName: activeCampaign.name,
          channel,
          subjectTemplate: activeCampaign.subject || activeCampaign.name,
          bodyTemplate: activeCampaign.body,
          recipients: batchTargetContacts.map((c) => ({
            contactId: c.id,
            firstName: c.firstName,
            lastName: c.lastName,
            email: c.email,
            phone: c.phone,
            companyName: c.companyName,
          })),
        },
        `${channel} batch: ${activeCampaign.name} (${batchTargetContacts.length})`
      );
      setSendFeedback(
        `Queued ${batchTargetContacts.length} ${channel} messages in the background queue.`
      );
      setTimeout(() => setSendFeedback(null), 4000);
    } catch (err) {
      setSendFeedback(
        err instanceof Error ? err.message : 'Unable to queue outreach batch.'
      );
    } finally {
      setQueueingBatch(false);
    }
  };

  // Drag-and-drop builder mutations
  const updateDraftBranding = (patch: Partial<LeadFormConfig['branding']>) => {
    setDraftFormConfig((prev) => ({
      ...prev,
      branding: { ...prev.branding, ...patch },
    }));
    setHasUnsavedFormChanges(true);
  };

  const appendPaletteField = (fieldType: FormFieldType, insertAtIndex?: number) => {
    const preset = FORM_FIELD_PALETTE.find((p) => p.type === fieldType) || FORM_FIELD_PALETTE[0];
    const newField: FormFieldConfig = {
      id: `fld_${fieldType}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      type: preset.type,
      label: preset.defaultLabel,
      placeholder: preset.defaultPlaceholder,
      required: preset.defaultRequired,
      ...(preset.defaultOptions ? { options: [...preset.defaultOptions] } : {}),
    };
    setDraftFormConfig((prev) => {
      if (prev.fields.length >= 20) return prev;
      const next = [...prev.fields];
      if (
        typeof insertAtIndex === 'number' &&
        insertAtIndex >= 0 &&
        insertAtIndex <= next.length
      ) {
        next.splice(insertAtIndex, 0, newField);
      } else {
        next.push(newField);
      }
      return { ...prev, fields: next };
    });
    setHasUnsavedFormChanges(true);
  };

  const updateField = (fieldId: string, patch: Partial<FormFieldConfig>) => {
    setDraftFormConfig((prev) => ({
      ...prev,
      fields: prev.fields.map((f) => (f.id === fieldId ? { ...f, ...patch } : f)),
    }));
    setHasUnsavedFormChanges(true);
  };

  const moveFieldByStep = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    setDraftFormConfig((prev) => {
      if (target < 0 || target >= prev.fields.length) return prev;
      const next = [...prev.fields];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      return { ...prev, fields: next };
    });
    setHasUnsavedFormChanges(true);
  };

  const reorderFieldToIndex = (sourceId: string, targetIndex: number) => {
    setDraftFormConfig((prev) => {
      const fromIndex = prev.fields.findIndex((f) => f.id === sourceId);
      if (fromIndex < 0 || fromIndex === targetIndex) return prev;
      const next = [...prev.fields];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(targetIndex, 0, moved);
      return { ...prev, fields: next };
    });
    setHasUnsavedFormChanges(true);
  };

  const removeField = (fieldId: string) => {
    setDraftFormConfig((prev) => {
      if (prev.fields.length <= 1) return prev;
      return {
        ...prev,
        fields: prev.fields.filter((f) => f.id !== fieldId),
      };
    });
    setHasUnsavedFormChanges(true);
  };

  const handleSaveFormConfig = async () => {
    if (!activeCampaign) return;
    setSavingFormConfig(true);
    try {
      const sanitized = sanitizeLeadFormConfig(draftFormConfig, activeCampaign);
      await actions.updateCampaign(activeCampaign.id, {
        subject: sanitized.branding.title,
        body: sanitized.branding.subtitle,
        formConfig: sanitized,
      });
      setDraftFormConfig(sanitized);
      setHasUnsavedFormChanges(false);
      setFormSaveNotice(
        isDemoMode
          ? 'Saved form design locally in Live Demo.'
          : 'Saved & published form design to your public Veylo link.'
      );
      setTimeout(() => setFormSaveNotice(null), 3500);
    } finally {
      setSavingFormConfig(false);
    }
  };

  const handleLeadFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeCampaign || !formFirst.trim() || !formLast.trim() || !formEmail.trim()) return;
    setFormSubmitting(true);
    try {
      const result = await actions.submitLeadForm(activeCampaign, {
        firstName: formFirst.trim(),
        lastName: formLast.trim(),
        email: formEmail.trim(),
        companyName: formCompany.trim(),
        phone: formPhone.trim(),
        notes: formNotes.trim(),
        customValues: formCustomValues,
      });
      setFormCreatedResult(result);
      setFormFirst('');
      setFormLast('');
      setFormEmail('');
      setFormCompany('');
      setFormPhone('');
      setFormNotes('');
      setFormCustomValues({});
    } finally {
      setFormSubmitting(false);
    }
  };

  const toggleMappedField = async (fieldId: string) => {
    if (!activeCampaign) return;
    const current = activeCampaign.mappedCustomFieldIds || [];
    const next = current.includes(fieldId)
      ? current.filter((id) => id !== fieldId)
      : [...current, fieldId];
    await actions.updateCampaign(activeCampaign.id, { mappedCustomFieldIds: next });
  };

  const effectiveWorkspaceId = workspaceId || 'demo-workspace';
  const publicShareUrl = activeCampaign
    ? buildPublicFormShareUrl(effectiveWorkspaceId, activeCampaign.id, PUBLIC_APP_ORIGIN)
    : '';
  const localPreviewUrl =
    activeCampaign && typeof window !== 'undefined'
      ? buildPublicFormShareUrl(effectiveWorkspaceId, activeCampaign.id, window.location.origin)
      : publicShareUrl;
  const iframeEmbedCode = activeCampaign
    ? buildAutoResizeIframeEmbedCode(
        effectiveWorkspaceId,
        activeCampaign.id,
        draftFormConfig.branding.title,
        PUBLIC_APP_ORIGIN
      )
    : '';

  const previewBrandColor = sanitizeHexColor(draftFormConfig.branding.brandColor, '#2563EB');
  const previewLogoUrl = validateHttpsImageUrl(draftFormConfig.branding.logoUrl);
  const logoUrlInputInvalid = Boolean(
    draftFormConfig.branding.logoUrl?.trim() && !previewLogoUrl
  );

  const cleanDigits = (phone: string) => phone.replace(/[^0-9]/g, '');

  const getLaunchHref = () => {
    if (!activeCampaign || !selectedContact) return null;
    const renderedBody = renderTokens(activeCampaign.body, selectedContact);
    const renderedSubject = renderTokens(activeCampaign.subject, selectedContact);
    if (activeCampaign.kind === 'WhatsApp Template') {
      return buildWhatsAppLaunchUrl({
        phone: selectedContact.phone,
        message: renderedBody,
        defaultCountryCode,
      });
    }
    const digits = cleanDigits(selectedContact.phone || '');
    if (activeCampaign.kind === 'SMS Template') {
      return digits ? `sms:${digits}?body=${encodeURIComponent(renderedBody)}` : null;
    }
    return `mailto:${selectedContact.email}?subject=${encodeURIComponent(
      renderedSubject
    )}&body=${encodeURIComponent(renderedBody)}`;
  };

  const launchHref = getLaunchHref();

  const handleSaveTemplateEdits = async () => {
    if (!activeCampaign) return;
    await actions.updateCampaign(activeCampaign.id, {
      subject: templateSubjectDraft.trim(),
      body: templateBodyDraft,
    });
    setEditingTemplate(false);
    setSendFeedback('Updated outreach template.');
    setTimeout(() => setSendFeedback(null), 3000);
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left List */}
      <div className="lg:col-span-4 min-w-0 bg-white border border-slate-200/80 shadow-xs rounded-xl overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 font-display">
              Outreach &amp; Lead Forms
            </h2>
            <p className="text-xs text-slate-500">
              Email, WhatsApp, SMS &amp; custom-branded forms
            </p>
          </div>
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="px-3 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Create</span>
          </button>
        </div>

        <div className="divide-y divide-slate-100">
          {campaigns.length === 0 ? (
            <div className="p-6 text-center text-xs text-slate-500">
              No templates or lead forms yet.
            </div>
          ) : (
            campaigns.map((camp) => {
              const isSelected = activeCampaign?.id === camp.id && !creating;
              const replyRate =
                camp.sentCount > 0 ? Math.round((camp.replyCount / camp.sentCount) * 100) : 0;
              return (
                <button
                  key={camp.id}
                  type="button"
                  onClick={() => {
                    setCreating(false);
                    setSelectedId(camp.id);
                    setFormCreatedResult(null);
                  }}
                  className={`w-full text-left p-4 transition-colors cursor-pointer ${
                    isSelected ? 'bg-blue-50/60' : 'hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs text-slate-500">
                    <span className="font-medium text-slate-700">{camp.kind}</span>
                    <span
                      className={
                        camp.status === 'Active'
                          ? 'text-emerald-700 font-medium'
                          : 'text-slate-500'
                      }
                    >
                      {camp.status}
                    </span>
                  </div>
                  <p className="mt-1 text-sm font-semibold text-slate-900 truncate">
                    {camp.name}
                  </p>
                  <div className="mt-1.5 flex items-center gap-2 text-xs text-slate-500 font-mono tabular-nums">
                    <span>
                      {camp.kind === 'Lead Form'
                        ? `${camp.conversionCount} submissions`
                        : `${camp.sentCount} sent`}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{replyRate}% response</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Right Workspace */}
      <div className="lg:col-span-8 min-w-0 bg-white border border-slate-200/80 shadow-xs rounded-xl p-5 sm:p-6">
        {creating ? (
          <form onSubmit={handleCreateCampaign} className="space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
              <h3 className="text-base font-semibold text-slate-900 font-display">
                New Outreach Asset
              </h3>
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                Cancel
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Asset Name *</label>
                <input
                  type="text"
                  required
                  maxLength={FIELD_LIMITS.title}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. Agency Discovery Intake Form"
                  className="w-full h-9 px-3 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Channel / Type</label>
                <select
                  value={newKind}
                  onChange={(e) => setNewKind(e.target.value as CampaignKind)}
                  className="w-full h-9 px-3 text-sm border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-blue-600"
                >
                  {CAMPAIGN_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {newKind === 'Lead Form'
                  ? 'Form Headline'
                  : newKind === 'WhatsApp Template' || newKind === 'SMS Template'
                    ? 'Internal Activity Label'
                    : 'Email Subject'}
              </label>
              <input
                type="text"
                maxLength={FIELD_LIMITS.campaignSubject}
                value={newSubject}
                onChange={(e) => setNewSubject(e.target.value)}
                placeholder={
                  newKind === 'Lead Form'
                    ? 'Request a Tailored Proposal'
                    : 'Supports {{first_name}} and {{company_name}}'
                }
                className="w-full h-9 px-3 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                {newKind === 'Lead Form' ? 'Form Subtitle / Description' : 'Message Body'}
              </label>
              <textarea
                rows={4}
                maxLength={FIELD_LIMITS.campaignBody}
                value={newBody}
                onChange={(e) => setNewBody(e.target.value)}
                placeholder={
                  newKind === 'Lead Form'
                    ? 'Tell us about your team and goals...'
                    : 'Hi {{first_name}}, ...'
                }
                className="w-full p-3 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>

            {newKind === 'Lead Form' && contactCustomFields.length > 0 && (
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
                <span className="text-xs font-semibold text-slate-700 block">
                  Map Custom Contact Fields onto Quick Intake
                </span>
                <div className="flex flex-wrap gap-3">
                  {contactCustomFields.map((cf) => (
                    <label key={cf.id} className="inline-flex items-center gap-1.5 text-xs text-slate-700">
                      <input
                        type="checkbox"
                        checked={newMappedFields.includes(cf.id)}
                        onChange={(e) =>
                          setNewMappedFields((prev) =>
                            e.target.checked ? [...prev, cf.id] : prev.filter((id) => id !== cf.id)
                          )
                        }
                      />
                      <span>{cf.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            <div className="flex justify-end">
              <button
                type="submit"
                className="px-4 py-2 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
              >
                Save Asset
              </button>
            </div>
          </form>
        ) : !activeCampaign ? (
          <div className="py-12 text-center text-sm text-slate-500">
            Select or create an outreach template or lead capture form.
          </div>
        ) : (
          <div className="space-y-6">
            {/* Asset Header */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200">
              <div>
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <span>{activeCampaign.kind}</span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {activeCampaign.sentCount} sent / views · {activeCampaign.conversionCount}{' '}
                    conversions
                  </span>
                </div>
                <h3 className="mt-1 text-lg font-bold text-slate-900 font-display">
                  {activeCampaign.name}
                </h3>
              </div>

              <div className="flex items-center gap-2">
                <select
                  value={activeCampaign.status}
                  onChange={(e) =>
                    actions.updateCampaign(activeCampaign.id, {
                      status: e.target.value as CampaignStatus,
                    })
                  }
                  aria-label="Campaign status"
                  className="h-8 px-2.5 text-xs border border-slate-200 rounded-lg bg-white focus:outline-none focus:border-blue-600"
                >
                  {CAMPAIGN_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => actions.deleteCampaign(activeCampaign.id)}
                  aria-label="Delete campaign"
                  className="p-1.5 text-slate-400 hover:text-red-600 rounded-lg cursor-pointer"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            {activeCampaign.kind === 'Lead Form' ? (
              <div className="space-y-6">
                {/* Direct Public Link & Auto-Resize Embed Bar */}
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="min-w-0">
                      <h4 className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                        <Link2 className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                        <span>Hosted Public Form Link &amp; Website Embed</span>
                      </h4>
                      <p className="text-[11px] text-slate-500 mt-0.5">
                        Visitors can submit without signing in — synced directly to Contacts and Open Inbound Deals.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        data-testid="copy-public-form-link"
                        onClick={() => {
                          navigator.clipboard?.writeText(publicShareUrl);
                          setCopiedLink(true);
                          setTimeout(() => setCopiedLink(false), 2000);
                        }}
                        className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        {copiedLink ? (
                          <Check className="w-3.5 h-3.5 text-emerald-600" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>{copiedLink ? 'Link Copied' : 'Copy Share Link'}</span>
                      </button>
                      {!isDemoMode && (
                        <a
                          href={localPreviewUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-2.5 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 rounded-lg inline-flex items-center gap-1"
                        >
                          <span>Open Form</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  </div>

                  <div className="px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs font-mono text-slate-700 truncate">
                    {publicShareUrl}
                  </div>

                  {isDemoMode && (
                    <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
                      Public form URLs publish to Firestore when signed in to a live workspace. Use the Split-Screen Preview or Walk-In Intake Form below to test locally.
                    </p>
                  )}

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-slate-700 inline-flex items-center gap-1">
                        <Code2 className="w-3.5 h-3.5 text-slate-500" />
                        <span>Auto-Resize &lt;iframe&gt; Website Embed</span>
                      </span>
                      <button
                        type="button"
                        data-testid="copy-iframe-embed"
                        onClick={() => {
                          navigator.clipboard?.writeText(iframeEmbedCode);
                          setCopiedEmbed(true);
                          setTimeout(() => setCopiedEmbed(false), 2000);
                        }}
                        className="px-2.5 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md inline-flex items-center gap-1 cursor-pointer"
                      >
                        {copiedEmbed ? (
                          <Check className="w-3 h-3 text-emerald-600" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                        <span>{copiedEmbed ? 'Embed Copied' : 'Copy Embed Code'}</span>
                      </button>
                    </div>
                    <pre className="p-3 bg-slate-900 text-slate-100 text-[11px] font-mono rounded-lg overflow-x-auto leading-relaxed">
                      {iframeEmbedCode}
                    </pre>
                  </div>
                </div>

                {/* Split-Screen Drag-and-Drop Form Builder + Live Preview */}
                <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
                  {/* Left: Builder Controls */}
                  <div className="xl:col-span-6 space-y-4">
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-sm font-semibold text-slate-900 font-display">
                        Drag-and-Drop Form Builder
                      </h4>
                      <button
                        type="button"
                        data-testid="save-form-design-btn"
                        disabled={savingFormConfig}
                        onClick={() => void handleSaveFormConfig()}
                        className={`px-3 py-1.5 text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 cursor-pointer ${
                          hasUnsavedFormChanges
                            ? 'bg-blue-600 hover:bg-blue-700 text-white'
                            : 'bg-slate-900 hover:bg-slate-800 text-white'
                        } disabled:opacity-60`}
                      >
                        <Save className="w-3.5 h-3.5" />
                        <span>
                          {savingFormConfig
                            ? 'Saving...'
                            : hasUnsavedFormChanges
                              ? 'Save Form Design'
                              : 'Publish Form'}
                        </span>
                      </button>
                    </div>

                    {formSaveNotice && (
                      <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
                        {formSaveNotice}
                      </div>
                    )}

                    {/* Field Palette */}
                    <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-2">
                      <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 block">
                        Field Palette (Drag or Click to Add)
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {FORM_FIELD_PALETTE.map((item) => (
                          <button
                            key={item.type}
                            type="button"
                            draggable
                            onDragStart={() => {
                              setDraggedPaletteType(item.type);
                              setDraggedFieldId(null);
                            }}
                            onDragEnd={() => setDraggedPaletteType(null)}
                            onClick={() => appendPaletteField(item.type)}
                            className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:border-blue-400 hover:text-blue-700 rounded-md inline-flex items-center gap-1 cursor-grab active:cursor-grabbing"
                          >
                            <Plus className="w-3 h-3 text-blue-600" />
                            <span>{item.paletteLabel}</span>
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Reorderable Fields Stack */}
                    <div
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (draggedPaletteType) {
                          appendPaletteField(draggedPaletteType);
                          setDraggedPaletteType(null);
                        }
                      }}
                      className="space-y-2.5"
                    >
                      {draftFormConfig.fields.map((field, index) => (
                        <div
                          key={field.id}
                          draggable
                          onDragStart={() => {
                            setDraggedFieldId(field.id);
                            setDraggedPaletteType(null);
                          }}
                          onDragOver={(e) => e.preventDefault()}
                          onDrop={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            if (draggedPaletteType) {
                              appendPaletteField(draggedPaletteType, index);
                              setDraggedPaletteType(null);
                              return;
                            }
                            if (draggedFieldId && draggedFieldId !== field.id) {
                              reorderFieldToIndex(draggedFieldId, index);
                              setDraggedFieldId(null);
                            }
                          }}
                          onDragEnd={() => setDraggedFieldId(null)}
                          className={`p-3 bg-white border rounded-xl space-y-2.5 transition-colors ${
                            draggedFieldId === field.id
                              ? 'border-blue-500 bg-blue-50/30'
                              : 'border-slate-200'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <GripVertical
                                className="w-4 h-4 text-slate-400 shrink-0 cursor-grab"
                                aria-hidden="true"
                              />
                              <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 truncate">
                                {FORM_FIELD_PALETTE.find((p) => p.type === field.type)
                                  ?.paletteLabel || field.type}
                              </span>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <label className="inline-flex items-center gap-1 text-[11px] text-slate-600 mr-1.5 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={field.required}
                                  onChange={(e) =>
                                    updateField(field.id, { required: e.target.checked })
                                  }
                                  className="rounded border-slate-300"
                                />
                                <span>Required</span>
                              </label>
                              <button
                                type="button"
                                disabled={index === 0}
                                onClick={() => moveFieldByStep(index, -1)}
                                aria-label={`Move ${field.label} up`}
                                className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-30 cursor-pointer"
                              >
                                <ArrowUp className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={index === draftFormConfig.fields.length - 1}
                                onClick={() => moveFieldByStep(index, 1)}
                                aria-label={`Move ${field.label} down`}
                                className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-30 cursor-pointer"
                              >
                                <ArrowDown className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={draftFormConfig.fields.length <= 1}
                                onClick={() => removeField(field.id)}
                                aria-label={`Remove ${field.label}`}
                                className="p-1 text-slate-400 hover:text-red-600 disabled:opacity-30 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <input
                              type="text"
                              value={field.label}
                              onChange={(e) => updateField(field.id, { label: e.target.value })}
                              placeholder="Field label"
                              aria-label="Field label"
                              className="h-8 px-2.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:border-blue-600"
                            />
                            {field.type !== 'checkbox' && (
                              <input
                                type="text"
                                value={field.placeholder}
                                onChange={(e) =>
                                  updateField(field.id, { placeholder: e.target.value })
                                }
                                placeholder="Placeholder hint"
                                aria-label="Field placeholder"
                                className="h-8 px-2.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:border-blue-600"
                              />
                            )}
                          </div>

                          {field.type === 'dropdown' && (
                            <div>
                              <label className="block text-[11px] text-slate-500 mb-1">
                                Dropdown Options (comma-separated)
                              </label>
                              <input
                                type="text"
                                value={(field.options || []).join(', ')}
                                onChange={(e) =>
                                  updateField(field.id, {
                                    options: e.target.value
                                      .split(',')
                                      .map((s) => s.trim())
                                      .filter(Boolean),
                                  })
                                }
                                placeholder="Option A, Option B, Option C"
                                className="w-full h-8 px-2.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:border-blue-600"
                              />
                            </div>
                          )}
                        </div>
                      ))}
                    </div>

                    {/* Client Branding Panel */}
                    <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-4">
                      <div className="flex items-center justify-between gap-2 border-b border-slate-200/80 pb-2.5">
                        <h5 className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                          <Palette className="w-3.5 h-3.5 text-blue-600" />
                          <span>Client Branding &amp; Copy</span>
                        </h5>
                        <span className="text-[11px] text-slate-400 font-mono">Custom Theme</span>
                      </div>

                      {/* Brand Accent Color & Quick Presets */}
                      <div className="space-y-1.5">
                        <label className="block text-[11px] font-semibold text-slate-700">
                          Brand Accent Color
                        </label>
                        <div className="flex flex-wrap items-center gap-2">
                          <div
                            className="relative w-9 h-9 rounded-lg border border-slate-300 shadow-2xs overflow-hidden shrink-0 cursor-pointer transition-transform hover:scale-105"
                            style={{ backgroundColor: previewBrandColor }}
                            title="Click to pick a custom accent color"
                          >
                            <input
                              type="color"
                              value={previewBrandColor}
                              onChange={(e) =>
                                updateDraftBranding({ brandColor: e.target.value.toUpperCase() })
                              }
                              aria-label="Brand accent color picker"
                              className="absolute inset-0 opacity-0 w-full h-full cursor-pointer"
                            />
                          </div>
                          <input
                            type="text"
                            value={draftFormConfig.branding.brandColor}
                            onChange={(e) =>
                              updateDraftBranding({ brandColor: e.target.value })
                            }
                            placeholder="#2563EB"
                            aria-label="Hex color code"
                            className="w-24 h-9 px-2.5 text-xs font-mono font-medium text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 uppercase"
                          />
                          <div className="flex items-center gap-1.5 pl-1">
                            {[
                              { label: 'Veylo Blue', hex: '#2563EB' },
                              { label: 'Indigo', hex: '#4F46E5' },
                              { label: 'Emerald', hex: '#059669' },
                              { label: 'Amber', hex: '#D97706' },
                              { label: 'Slate', hex: '#0F172A' },
                            ].map((preset) => (
                              <button
                                key={preset.hex}
                                type="button"
                                title={preset.label}
                                onClick={() => updateDraftBranding({ brandColor: preset.hex })}
                                className={`w-6 h-6 rounded-md border transition-transform hover:scale-110 cursor-pointer ${
                                  previewBrandColor === preset.hex
                                    ? 'ring-2 ring-blue-500 ring-offset-1 border-white'
                                    : 'border-slate-300/80'
                                }`}
                                style={{ backgroundColor: preset.hex }}
                              />
                            ))}
                          </div>
                        </div>
                      </div>

                      {/* Company Logo URL (HTTPS) */}
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <label className="block text-[11px] font-semibold text-slate-700">
                            Company Logo URL (HTTPS)
                          </label>
                          {previewLogoUrl && (
                            <span className="text-[10px] font-medium text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200 inline-flex items-center gap-1">
                              <Check className="w-2.5 h-2.5" />
                              <span>HTTPS Logo</span>
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          {previewLogoUrl && (
                            <div className="w-9 h-9 p-1 bg-white border border-slate-200 rounded-lg flex items-center justify-center shrink-0 overflow-hidden">
                              <img
                                src={previewLogoUrl}
                                alt="Logo preview"
                                referrerPolicy="no-referrer"
                                className="max-h-full max-w-full object-contain"
                              />
                            </div>
                          )}
                          <input
                            type="url"
                            value={draftFormConfig.branding.logoUrl || ''}
                            onChange={(e) => updateDraftBranding({ logoUrl: e.target.value })}
                            placeholder="https://company.com/logo.png"
                            className="flex-1 h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 font-mono"
                          />
                        </div>
                        {logoUrlInputInvalid && (
                          <p className="text-[11px] font-medium text-amber-700">
                            Logo URL must start with https://
                          </p>
                        )}
                      </div>

                      {/* Form Title & Submit Button Text */}
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <label className="block text-[11px] font-semibold text-slate-700">
                            Form Title / Headline
                          </label>
                          <input
                            type="text"
                            value={draftFormConfig.branding.title}
                            onChange={(e) => updateDraftBranding({ title: e.target.value })}
                            placeholder="Request a Tailored Quote"
                            className="w-full h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="block text-[11px] font-semibold text-slate-700">
                            Submit Button Text
                          </label>
                          <input
                            type="text"
                            value={draftFormConfig.branding.buttonText}
                            onChange={(e) =>
                              updateDraftBranding({ buttonText: e.target.value })
                            }
                            placeholder="Submit Inquiry"
                            className="w-full h-9 px-3 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
                          />
                        </div>
                      </div>

                      {/* Form Subtitle */}
                      <div className="space-y-1">
                        <label className="block text-[11px] font-semibold text-slate-700">
                          Form Subtitle
                        </label>
                        <textarea
                          rows={2}
                          value={draftFormConfig.branding.subtitle}
                          onChange={(e) => updateDraftBranding({ subtitle: e.target.value })}
                          placeholder="Tell us about your team and goals—we reply within one business day."
                          className="w-full p-2.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 leading-relaxed"
                        />
                      </div>

                      {/* Thank-You Confirmation Message */}
                      <div className="space-y-1">
                        <label className="block text-[11px] font-semibold text-slate-700">
                          Thank-You Confirmation Message
                        </label>
                        <textarea
                          rows={2}
                          value={draftFormConfig.branding.thankYouMessage}
                          onChange={(e) =>
                            updateDraftBranding({ thankYouMessage: e.target.value })
                          }
                          placeholder="Thanks for reaching out! Our team has received your inquiry and will follow up shortly."
                          className="w-full p-2.5 text-xs bg-white border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600 leading-relaxed"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Right: Live Split-Screen Preview */}
                  <div className="xl:col-span-6 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5">
                        <Eye className="w-3.5 h-3.5 text-blue-600" />
                        <span>Live Visitor Preview</span>
                      </span>
                      <button
                        type="button"
                        onClick={() => setPreviewThankYou((v) => !v)}
                        className="px-2.5 py-1 text-[11px] font-medium text-slate-600 border border-slate-200 hover:bg-slate-50 rounded-md cursor-pointer"
                      >
                        {previewThankYou ? 'Show Form View' : 'Preview Thank-You'}
                      </button>
                    </div>

                    <div className="p-4 sm:p-5 bg-[#F8FAFC] border border-slate-200 rounded-xl">
                      <div className="bg-white border border-slate-200/80 shadow-xs rounded-xl overflow-hidden">
                        <div className="h-1.5 w-full" style={{ backgroundColor: previewBrandColor }} />
                        {previewThankYou ? (
                          <div className="p-6 text-center space-y-3">
                            {previewLogoUrl && (
                              <img
                                src={previewLogoUrl}
                                alt=""
                                referrerPolicy="no-referrer"
                                className="h-8 max-w-[140px] object-contain mx-auto"
                              />
                            )}
                            <div className="w-9 h-9 rounded-full bg-emerald-50 border border-emerald-200 flex items-center justify-center mx-auto">
                              <Check className="w-4 h-4 text-emerald-600" />
                            </div>
                            <h4 className="text-base font-bold text-slate-900 font-display">
                              {draftFormConfig.branding.title}
                            </h4>
                            <p className="text-xs text-slate-600 leading-relaxed">
                              {draftFormConfig.branding.thankYouMessage}
                            </p>
                          </div>
                        ) : (
                          <div className="p-5 space-y-4">
                            <div>
                              {previewLogoUrl && (
                                <img
                                  src={previewLogoUrl}
                                  alt=""
                                  referrerPolicy="no-referrer"
                                  className="h-8 max-w-[150px] object-contain mb-2.5"
                                />
                              )}
                              <h4 className="text-base font-bold text-slate-900 font-display">
                                {draftFormConfig.branding.title || 'Contact Us'}
                              </h4>
                              {draftFormConfig.branding.subtitle && (
                                <p className="text-xs text-slate-600 mt-1">
                                  {draftFormConfig.branding.subtitle}
                                </p>
                              )}
                            </div>

                            <div className="space-y-3">
                              {draftFormConfig.fields.map((f) =>
                                f.type === 'checkbox' ? (
                                  <div
                                    key={f.id}
                                    className="flex items-start gap-2 text-xs text-slate-700"
                                  >
                                    <input type="checkbox" disabled className="mt-0.5" />
                                    <span>
                                      {f.label}
                                      {f.required && <span className="text-red-600 ml-0.5">*</span>}
                                    </span>
                                  </div>
                                ) : (
                                  <div key={f.id}>
                                    <span className="block text-[11px] font-semibold text-slate-700 mb-1">
                                      {f.label}
                                      {f.required && <span className="text-red-600 ml-0.5">*</span>}
                                    </span>
                                    {f.type === 'textarea' ? (
                                      <div className="h-16 px-2.5 py-2 text-xs text-slate-400 bg-slate-50 border border-slate-200 rounded-lg">
                                        {f.placeholder}
                                      </div>
                                    ) : f.type === 'dropdown' ? (
                                      <div className="h-8 px-2.5 flex items-center justify-between text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg">
                                        <span>{f.options?.[0] || f.placeholder || 'Select...'}</span>
                                        <span aria-hidden="true">▾</span>
                                      </div>
                                    ) : (
                                      <div className="h-8 px-2.5 flex items-center text-xs text-slate-400 bg-slate-50 border border-slate-200 rounded-lg">
                                        {f.placeholder}
                                      </div>
                                    )}
                                  </div>
                                )
                              )}
                            </div>

                            <button
                              type="button"
                              style={{ backgroundColor: previewBrandColor }}
                              className="w-full h-9 text-xs font-semibold text-white rounded-lg"
                            >
                              {draftFormConfig.branding.buttonText || 'Submit'}
                            </button>
                          </div>
                        )}
                      </div>
                      <p className="mt-2.5 text-center text-[10px] text-slate-400">
                        Powered by Veylo
                      </p>
                    </div>
                  </div>
                </div>

                {/* Quick Walk-In / Phone Lead Intake Form (In-Workspace) */}
                <form
                  onSubmit={handleLeadFormSubmit}
                  className="bg-slate-50 border border-slate-200 rounded-xl p-5 space-y-3.5"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <h4 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                        <PhoneCall className="w-4 h-4 text-blue-600 shrink-0" />
                        <span>Quick Walk-In / Phone Lead Intake Form</span>
                      </h4>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Log an inquiry right from a phone call or front desk — creates Contact, Open Inbound Deal, and High-Priority Follow-Up Task.
                      </p>
                    </div>
                  </div>

                  {contactCustomFields.length > 0 && (
                    <div className="p-3 bg-white border border-slate-200 rounded-lg flex flex-wrap items-center gap-3">
                      <span className="text-[11px] font-semibold text-slate-600">
                        Mapped Custom Fields:
                      </span>
                      {contactCustomFields.map((cf) => {
                        const active = (activeCampaign.mappedCustomFieldIds || []).includes(cf.id);
                        return (
                          <label
                            key={cf.id}
                            className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer"
                          >
                            <input
                              type="checkbox"
                              checked={active}
                              onChange={() => toggleMappedField(cf.id)}
                            />
                            <span>{cf.label}</span>
                          </label>
                        );
                      })}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <input
                      type="text"
                      required
                      placeholder="First Name *"
                      value={formFirst}
                      onChange={(e) => setFormFirst(e.target.value)}
                      className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg min-w-0"
                    />
                    <input
                      type="text"
                      required
                      placeholder="Last Name *"
                      value={formLast}
                      onChange={(e) => setFormLast(e.target.value)}
                      className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg min-w-0"
                    />
                    <input
                      type="email"
                      required
                      placeholder="Work Email *"
                      value={formEmail}
                      onChange={(e) => setFormEmail(e.target.value)}
                      className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg min-w-0"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <input
                      type="text"
                      placeholder="Company Name"
                      value={formCompany}
                      onChange={(e) => setFormCompany(e.target.value)}
                      className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg min-w-0"
                    />
                    <input
                      type="text"
                      placeholder="Phone"
                      value={formPhone}
                      onChange={(e) => setFormPhone(e.target.value)}
                      className="h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg min-w-0"
                    />
                  </div>

                  {mappedFormFields.map((cf) => (
                    <div key={cf.id}>
                      <label className="block text-xs font-medium text-slate-600 mb-1">
                        {cf.label}
                      </label>
                      {cf.type === 'select' ? (
                        <select
                          value={formCustomValues[cf.id] || ''}
                          onChange={(e) =>
                            setFormCustomValues((prev) => ({ ...prev, [cf.id]: e.target.value }))
                          }
                          className="w-full h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg"
                        >
                          <option value="">Select {cf.label}...</option>
                          {cf.options.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          type={cf.type === 'number' ? 'number' : cf.type === 'date' ? 'date' : 'text'}
                          value={formCustomValues[cf.id] || ''}
                          onChange={(e) =>
                            setFormCustomValues((prev) => ({ ...prev, [cf.id]: e.target.value }))
                          }
                          className="w-full h-9 px-3 text-sm bg-white border border-slate-200 rounded-lg"
                        />
                      )}
                    </div>
                  ))}

                  <textarea
                    rows={2}
                    placeholder="Call summary or project inquiry notes..."
                    value={formNotes}
                    onChange={(e) => setFormNotes(e.target.value)}
                    className="w-full p-3 text-sm bg-white border border-slate-200 rounded-lg"
                  />

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <button
                      type="submit"
                      disabled={formSubmitting}
                      className="px-4 h-9 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold rounded-lg disabled:opacity-60 cursor-pointer"
                    >
                      {formSubmitting ? 'Creating Lead & Deal...' : 'Log Inbound Lead & Deal'}
                    </button>

                    {formCreatedResult && (
                      <div className="flex items-center gap-3 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-1.5">
                        <span>Contact, Inbound Deal &amp; Task created.</span>
                        <button
                          type="button"
                          onClick={() => onJumpToContact(formCreatedResult.contactId)}
                          className="font-semibold underline cursor-pointer"
                        >
                          Open Contact
                        </button>
                        {onJumpToDeal && (
                          <button
                            type="button"
                            onClick={() => onJumpToDeal(formCreatedResult.dealId)}
                            className="font-semibold underline cursor-pointer"
                          >
                            Open Deal
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </form>
              </div>
            ) : (
              /* Email / WhatsApp / SMS Template Preview & Send */
              <div className="space-y-5">
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2.5 min-w-0">
                      {activeCampaign.kind === 'WhatsApp Template' ||
                      activeCampaign.kind === 'SMS Template' ? (
                        <MessageCircle className="w-4 h-4 text-emerald-600 shrink-0" />
                      ) : (
                        <Mail className="w-4 h-4 text-slate-500 shrink-0" />
                      )}
                      <span className="text-xs font-medium text-slate-700 whitespace-nowrap">
                        Personalize for contact:
                      </span>
                      <select
                        value={selectedContact?.id || ''}
                        onChange={(e) => setTargetContactId(e.target.value)}
                        className="h-8 px-2.5 text-xs bg-white border border-slate-200 rounded-md w-full sm:w-auto max-w-full min-w-0"
                      >
                        {contacts.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.firstName} {c.lastName} ({c.companyName || c.email})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {selectedContact && launchHref ? (
                      <a
                        href={isDemoMode ? '#demo-locked' : launchHref}
                        target={!isDemoMode && activeCampaign.kind === 'WhatsApp Template' ? '_blank' : undefined}
                        rel="noopener noreferrer"
                        onClick={(e) => {
                          if (isDemoMode) {
                            e.preventDefault();
                            onRequireAuth?.('Live Email & WhatsApp Outreach');
                          }
                        }}
                        className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg whitespace-nowrap shrink-0"
                      >
                        {activeCampaign.kind === 'WhatsApp Template'
                          ? 'Send via WhatsApp'
                          : activeCampaign.kind === 'SMS Template'
                            ? 'Open SMS App'
                            : 'Open Email Client'}
                      </a>
                    ) : (
                      selectedContact && (
                        <span className="px-3 py-1.5 text-xs text-slate-400 bg-white border border-slate-200 rounded-lg">
                          Add phone number on contact
                        </span>
                      )
                    )}
                    <button
                      type="button"
                      disabled={!selectedContact}
                      onClick={handleSendAndLog}
                      className="px-3.5 py-1.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>Send &amp; Log to Timeline</span>
                    </button>
                  </div>
                </div>

                {sendFeedback && (
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-xs font-medium text-emerald-800">
                    {sendFeedback}
                  </div>
                )}

                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 text-xs flex items-center justify-between gap-2">
                    <div className="min-w-0 truncate">
                      <span className="text-slate-500">
                        {activeCampaign.kind === 'Email Template' ||
                        activeCampaign.kind === 'Sequence'
                          ? 'Subject: '
                          : 'Channel Preview: '}
                      </span>
                      <span className="font-semibold text-slate-900">
                        {renderTokens(activeCampaign.subject, selectedContact) || activeCampaign.kind}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      {selectedContact?.phone &&
                        (activeCampaign.kind === 'WhatsApp Template' ||
                          activeCampaign.kind === 'SMS Template') && (
                          <span className="font-mono tabular-nums text-slate-500">
                            To: {selectedContact.phone}
                          </span>
                        )}
                      <button
                        type="button"
                        onClick={() => {
                          setTemplateSubjectDraft(activeCampaign.subject || '');
                          setTemplateBodyDraft(activeCampaign.body || '');
                          setEditingTemplate((v) => !v);
                        }}
                        className="text-xs font-medium text-blue-600 hover:underline cursor-pointer"
                      >
                        {editingTemplate ? 'Cancel Edit' : 'Edit Copy'}
                      </button>
                    </div>
                  </div>
                  {editingTemplate ? (
                    <div className="p-4 space-y-3 bg-white">
                      <input
                        type="text"
                        value={templateSubjectDraft}
                        onChange={(e) => setTemplateSubjectDraft(e.target.value)}
                        placeholder="Subject / header"
                        className="w-full h-9 px-3 text-sm border border-slate-200 rounded-lg"
                      />
                      <textarea
                        rows={5}
                        value={templateBodyDraft}
                        onChange={(e) => setTemplateBodyDraft(e.target.value)}
                        className="w-full p-3 text-sm border border-slate-200 rounded-lg"
                      />
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => void handleSaveTemplateEdits()}
                          className="px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
                        >
                          Save Template
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="p-5 text-sm text-slate-800 whitespace-pre-line leading-relaxed">
                      {renderTokens(activeCampaign.body, selectedContact)}
                    </div>
                  )}
                </div>

                {onEnqueueOutreachBatch && (
                  <div className="border border-slate-200 rounded-xl p-4 bg-slate-50/80 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Layers className="w-4 h-4 text-blue-600 shrink-0" />
                        <div>
                          <h4 className="text-xs font-semibold text-slate-900">
                            Async Batch Outreach Queue
                          </h4>
                          <p className="text-[11px] text-slate-500">
                            Process and log up to 500 personalized messages asynchronously in the background.
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        data-testid="campaigns-queue-batch-outreach"
                        disabled={queueingBatch || batchTargetContacts.length === 0}
                        onClick={() => void handleQueueBatchOutreach()}
                        className="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <Layers className="w-3.5 h-3.5" />
                        <span>
                          {queueingBatch
                            ? 'Queueing...'
                            : `Queue Batch (${batchTargetContacts.length} contacts)`}
                        </span>
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <button
                        type="button"
                        onClick={() => setBatchScope('all')}
                        className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer ${
                          batchScope === 'all'
                            ? 'bg-white border-blue-600 text-blue-700'
                            : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        All Contacts ({Math.min(contacts.length, 500)})
                      </button>
                      <button
                        type="button"
                        onClick={() => setBatchScope('leads')}
                        className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer ${
                          batchScope === 'leads'
                            ? 'bg-white border-blue-600 text-blue-700'
                            : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        Leads &amp; Qualified Only
                      </button>
                      <button
                        type="button"
                        onClick={() => setBatchScope('custom')}
                        className={`px-2.5 py-1 rounded-md border font-medium cursor-pointer ${
                          batchScope === 'custom'
                            ? 'bg-white border-blue-600 text-blue-700'
                            : 'bg-white border-slate-200 text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        Select Contacts ({selectedBatchIds.length})
                      </button>
                    </div>

                    {batchScope === 'custom' && (
                      <div className="max-h-36 overflow-y-auto bg-white border border-slate-200 rounded-lg divide-y divide-slate-100">
                        {contacts.slice(0, 100).map((c) => {
                          const checked = selectedBatchIds.includes(c.id);
                          return (
                            <label
                              key={c.id}
                              className="px-3 py-2 flex items-center justify-between gap-2 text-xs hover:bg-slate-50 cursor-pointer"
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
                                  className="rounded border-slate-300"
                                />
                                <span className="font-medium text-slate-800 truncate">
                                  {c.firstName} {c.lastName}
                                </span>
                              </span>
                              <span className="text-slate-500 truncate">{c.email}</span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
