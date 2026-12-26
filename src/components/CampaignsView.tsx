import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileText,
  GripVertical,
  Link2,
  Palette,
  PhoneCall,
  Plus,
  Save,
  Trash2,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { SectionHeader } from './SectionHeader';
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
import {
  Campaign,
  CampaignStatus,
  Contact,
  CustomFieldDefinition,
  FIELD_LIMITS,
  FormFieldConfig,
  FormFieldType,
  LeadFormConfig,
} from '../types/crm';

import type { ByosConnectionState } from '../lib/byosFiles';
import { normalizeDateInputValue } from '../utils/formatters';

interface CampaignsViewProps {
  campaigns: Campaign[];
  contacts: Contact[];
  customFields: CustomFieldDefinition[];
  actions: CrmActions;
  workspaceId?: string;
  onJumpToContact: (contactId: string) => void;
  onJumpToDeal?: (dealId: string) => void;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
  byosConnectionState?: ByosConnectionState;
}

export const CampaignsView: React.FC<CampaignsViewProps> = ({
  campaigns,
  contacts,
  customFields,
  actions,
  workspaceId = 'demo-workspace',
  onJumpToContact,
  onJumpToDeal,
  isDemoMode = false,
  onRequireAuth,
  byosConnectionState,
}) => {
  const contactCustomFields = useMemo(
    () => customFields.filter((f) => f.entity === 'contact'),
    [customFields]
  );

  // Strictly Lead Forms only (no Email/WhatsApp/SMS templates or Sequences)
  const leadForms = useMemo(
    () => campaigns.filter((c) => c.kind === 'Lead Form'),
    [campaigns]
  );

  const defaultLeadForm = useMemo(
    () =>
      leadForms.find((f) => f.name.toLowerCase().includes('request-a-quote')) ||
      leadForms[0] ||
      null,
    [leadForms]
  );

  const [selectedId, setSelectedId] = useState<string>(() => defaultLeadForm?.id || '');
  const [creating, setCreating] = useState(false);

  const activeForm = useMemo(
    () => leadForms.find((f) => f.id === selectedId) || defaultLeadForm,
    [leadForms, selectedId, defaultLeadForm]
  );

  // New Lead Form creation state
  const [newName, setNewName] = useState('');
  const [newHeadline, setNewHeadline] = useState('');
  const [newSubtitle, setNewSubtitle] = useState('');
  const [newMappedFields, setNewMappedFields] = useState<string[]>([]);

  // Inline Form Title state
  const [formNameDraft, setFormNameDraft] = useState<string>(activeForm?.name || '');

  // Lead Form Builder state (zero-dependency DnD)
  const [draftFormConfig, setDraftFormConfig] = useState<LeadFormConfig>(() =>
    activeForm
      ? sanitizeLeadFormConfig(activeForm.formConfig, activeForm)
      : createDefaultLeadFormConfig()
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

  // Keep selectedId aligned with activeForm and sync draft config when switching forms
  useEffect(() => {
    if (!activeForm) {
      setFormNameDraft('');
      setDraftFormConfig(createDefaultLeadFormConfig());
      setHasUnsavedFormChanges(false);
      return;
    }
    if (selectedId !== activeForm.id) {
      setSelectedId(activeForm.id);
    }
    setFormNameDraft(activeForm.name);
    setDraftFormConfig(sanitizeLeadFormConfig(activeForm.formConfig, activeForm));
    setHasUnsavedFormChanges(false);
    setPreviewThankYou(false);
  }, [activeForm?.id]);

  // Keep formNameDraft synced if external update renames the active form
  useEffect(() => {
    if (activeForm) {
      setFormNameDraft(activeForm.name);
    }
  }, [activeForm?.name]);

  const mappedFormFields = useMemo(() => {
    if (!activeForm) return [];
    const ids = activeForm.mappedCustomFieldIds || [];
    return contactCustomFields.filter((f) => ids.includes(f.id));
  }, [activeForm, contactCustomFields]);

  const handleCreateLeadForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    const formConfig = createDefaultLeadFormConfig({
      name: newName.trim(),
      subject: newHeadline.trim(),
      body: newSubtitle.trim(),
    });
    const id = await actions.createCampaign({
      kind: 'Lead Form',
      name: newName.trim(),
      subject: formConfig.branding.title,
      body: formConfig.branding.subtitle,
      status: 'Active',
      sentCount: 0,
      replyCount: 0,
      conversionCount: 0,
      mappedCustomFieldIds: newMappedFields,
      formConfig,
    });
    setSelectedId(id);
    setCreating(false);
    setNewName('');
    setNewHeadline('');
    setNewSubtitle('');
    setNewMappedFields([]);
    setFormCreatedResult(null);
  };

  const handleCreateDefaultQuoteForm = async () => {
    const formConfig = createDefaultLeadFormConfig({
      name: 'Website Request-a-Quote Form',
      subject: 'Request a Tailored Quote',
      body: 'Tell us about your team and goals—we reply within one business day.',
    });
    const id = await actions.createCampaign({
      kind: 'Lead Form',
      name: 'Website Request-a-Quote Form',
      subject: formConfig.branding.title,
      body: formConfig.branding.subtitle,
      status: 'Active',
      sentCount: 0,
      replyCount: 0,
      conversionCount: 0,
      mappedCustomFieldIds: [],
      formConfig,
    });
    setSelectedId(id);
    setCreating(false);
    setFormCreatedResult(null);
  };

  const handleCommitFormTitle = async () => {
    if (!activeForm) return;
    const trimmed = formNameDraft.trim();
    if (!trimmed) {
      setFormNameDraft(activeForm.name);
      return;
    }
    if (trimmed !== activeForm.name) {
      await actions.updateCampaign(activeForm.id, { name: trimmed });
      setFormSaveNotice('Updated form title.');
      setTimeout(() => setFormSaveNotice(null), 2500);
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
    if (!activeForm) return;
    setSavingFormConfig(true);
    try {
      const sanitized = sanitizeLeadFormConfig(draftFormConfig, activeForm);
      const nextName = formNameDraft.trim() || activeForm.name;
      await actions.updateCampaign(activeForm.id, {
        name: nextName,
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
    if (!activeForm || !formFirst.trim() || !formLast.trim() || !formEmail.trim()) return;
    setFormSubmitting(true);
    try {
      const result = await actions.submitLeadForm(activeForm, {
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
    if (!activeForm) return;
    const current = activeForm.mappedCustomFieldIds || [];
    const next = current.includes(fieldId)
      ? current.filter((id) => id !== fieldId)
      : [...current, fieldId];
    await actions.updateCampaign(activeForm.id, { mappedCustomFieldIds: next });
  };

  const effectiveWorkspaceId = workspaceId || 'demo-workspace';
  const publicShareUrl = activeForm
    ? buildPublicFormShareUrl(effectiveWorkspaceId, activeForm.id, PUBLIC_APP_ORIGIN)
    : '';
  const localPreviewUrl =
    activeForm && typeof window !== 'undefined'
      ? buildPublicFormShareUrl(effectiveWorkspaceId, activeForm.id, window.location.origin)
      : publicShareUrl;
  const iframeEmbedCode = activeForm
    ? buildAutoResizeIframeEmbedCode(
        effectiveWorkspaceId,
        activeForm.id,
        draftFormConfig.branding.title,
        PUBLIC_APP_ORIGIN
      )
    : '';

  const previewBrandColor = sanitizeHexColor(draftFormConfig.branding.brandColor, '#2563EB');
  const previewLogoUrl = validateHttpsImageUrl(draftFormConfig.branding.logoUrl);
  const logoUrlInputInvalid = Boolean(
    draftFormConfig.branding.logoUrl?.trim() && !previewLogoUrl
  );

  return (
    <div className="space-y-4">
      <SectionHeader
        flushTop
        icon={FileText}
        title="Lead Forms"
        subtitle="Design branded capture forms, copy share links, and embed directly on your website"
      />
      {/* Top Form Selector Bar */}
      <div
        data-testid="lead-forms-topbar"
        className="studio-card p-4 sm:p-4.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
      >
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 min-w-0 flex-1">
          <div className="flex items-center gap-2 shrink-0">
            <FileText className="w-4 h-4 text-[#2563EB] shrink-0" />
            <span className="text-xs font-semibold text-[#64748B]">
              Lead Form
            </span>
          </div>

          {leadForms.length > 0 && (
            <select
              aria-label="Select lead form"
              data-testid="lead-forms-selector"
              value={activeForm?.id || ''}
              onChange={(e) => {
                setCreating(false);
                setSelectedId(e.target.value);
                setFormCreatedResult(null);
              }}
              className="studio-input h-9 px-3 text-xs font-semibold sm:max-w-[260px]"
            >
              {leadForms.map((form) => (
                <option key={form.id} value={form.id}>
                  {form.name}
                </option>
              ))}
            </select>
          )}

          {activeForm && !creating && (
            <div className="flex flex-wrap items-center gap-2.5 min-w-0 flex-1">
              <input
                type="text"
                aria-label="Form title"
                data-testid="lead-form-title-input"
                maxLength={FIELD_LIMITS.title}
                value={formNameDraft}
                onChange={(e) => setFormNameDraft(e.target.value)}
                onBlur={() => void handleCommitFormTitle()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  }
                }}
                placeholder="Website Request-a-Quote Form"
                className="studio-input h-9 px-3 text-sm font-semibold min-w-[200px] flex-1 max-w-sm"
              />
              <span className="text-xs text-[#64748B] font-mono tabular-nums whitespace-nowrap">
                {activeForm.conversionCount} submissions
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {activeForm && !creating && (
            <>
              <select
                value={activeForm.status}
                onChange={(e) =>
                  actions.updateCampaign(activeForm.id, {
                    status: e.target.value as CampaignStatus,
                  })
                }
                aria-label="Lead form status"
                data-testid="lead-form-status-select"
                className="h-9 px-3 text-xs font-medium text-[#0F172A] dark:text-slate-100 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 rounded-lg bg-white dark:bg-slate-800 focus:outline-none focus:border-[#2563EB] cursor-pointer"
              >
                <option value="Active">Active</option>
                <option value="Paused">Paused</option>
                {activeForm.status === 'Draft' && <option value="Draft">Draft</option>}
              </select>

              <button
                type="button"
                onClick={() => actions.deleteCampaign(activeForm.id)}
                aria-label="Delete lead form"
                title="Delete this form"
                className="studio-press h-9 w-9 inline-flex items-center justify-center text-[#94A3B8] dark:text-slate-400 hover:text-[#DC2626] dark:hover:text-red-400 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 rounded-lg hover:bg-[#F4F7FA] dark:hover:bg-slate-800 cursor-pointer"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </>
          )}

          <button
            type="button"
            data-testid="lead-forms-new-btn"
            onClick={() => {
              if (isDemoMode && leadForms.length >= 3) {
                onRequireAuth?.('Multiple Custom Lead Forms');
                return;
              }
              setCreating((prev) => !prev);
            }}
            className="studio-press h-9 px-3.5 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{creating ? 'Back to Form' : 'New Form'}</span>
          </button>
        </div>
      </div>

      {/* Main Lead Form Workspace */}
      <div className="studio-card p-5 sm:p-6">
        {creating ? (
          <form onSubmit={handleCreateLeadForm} className="space-y-4 max-w-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-[#1E293B]">
              <div>
                <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                  New Lead Capture Form
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Create a custom quote or inquiry form synced straight to Contacts &amp; Open Inbound Deals.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-100 cursor-pointer"
              >
                Cancel
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Form Title *
                </label>
                <input
                  type="text"
                  required
                  maxLength={FIELD_LIMITS.title}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. Website Request-a-Quote Form"
                  className="w-full h-9 px-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg focus:outline-none focus:border-blue-600"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Visitor Headline
                </label>
                <input
                  type="text"
                  maxLength={FIELD_LIMITS.campaignSubject}
                  value={newHeadline}
                  onChange={(e) => setNewHeadline(e.target.value)}
                  placeholder="Request a Tailored Proposal"
                  className="w-full h-9 px-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg focus:outline-none focus:border-blue-600"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Form Subtitle / Description
              </label>
              <textarea
                rows={3}
                maxLength={FIELD_LIMITS.campaignBody}
                value={newSubtitle}
                onChange={(e) => setNewSubtitle(e.target.value)}
                placeholder="Tell us about your team and goals—we reply within one business day."
                className="w-full p-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg focus:outline-none focus:border-blue-600"
              />
            </div>

            {contactCustomFields.length > 0 && (
              <div className="p-3 bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-lg space-y-2">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 block">
                  Map Custom Contact Fields onto Walk-In Intake
                </span>
                <div className="flex flex-wrap gap-3">
                  {contactCustomFields.map((cf) => (
                    <label
                      key={cf.id}
                      className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer"
                    >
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

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
              >
                Create Lead Form
              </button>
            </div>
          </form>
        ) : !activeForm ? (
          <div className="py-12 text-center space-y-3">
            <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              No lead capture forms yet
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
              Launch a hosted Request-a-Quote form with an auto-resize website embed synced directly to Contacts and Open Inbound Deals.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => void handleCreateDefaultQuoteForm()}
                className="px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Create Website Request-a-Quote Form</span>
              </button>
              <button
                type="button"
                onClick={() => setCreating(true)}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#1E293B] rounded-lg cursor-pointer"
              >
                Custom Form
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-6">
            {/* Direct Public Link & Auto-Resize Embed Bar */}
            <div className="studio-card-subtle p-4 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="min-w-0">
                  <h4 className="text-xs font-semibold text-[#0F172A] dark:text-slate-100 flex items-center gap-1.5">
                    <Link2 className="w-3.5 h-3.5 text-[#2563EB] dark:text-blue-400 shrink-0" />
                    <span>Hosted Public Form Link &amp; Website Embed</span>
                  </h4>
                  <p className="text-[11px] text-[#64748B] dark:text-slate-400 mt-0.5">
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
                    className="studio-press px-2.5 py-1.5 text-xs font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 hover:bg-[#F1F5F9] dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {copiedLink ? (
                      <Check className="w-3.5 h-3.5 text-[#059669] dark:text-emerald-400" />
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
                      className="studio-press px-2.5 py-1.5 text-xs font-medium text-[#2563EB] dark:text-blue-400 bg-[#EFF6FF] dark:bg-blue-950/50 border border-[#BFDBFE] dark:border-blue-900 hover:bg-blue-100 dark:hover:bg-blue-900/50 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                    >
                      <span>Open Form</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                </div>
              </div>

              <div className="px-3 py-2 bg-white dark:bg-slate-900 border border-[rgba(15,23,42,0.08)] dark:border-slate-800 rounded-lg text-xs font-mono text-[#334155] dark:text-slate-300 truncate">
                {publicShareUrl}
              </div>

              {isDemoMode && (
                <p className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/50 rounded-lg px-3 py-2">
                  Public form URLs publish to Firestore when signed in to a live workspace. Use the Split-Screen Preview or Walk-In Intake Form below to test locally.
                </p>
              )}

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-[#334155] dark:text-slate-300 inline-flex items-center gap-1">
                    <Code2 className="w-3.5 h-3.5 text-[#64748B] dark:text-slate-400" />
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
                    className="studio-press px-2.5 py-1 text-[11px] font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-slate-800 border border-[rgba(15,23,42,0.12)] dark:border-slate-700 hover:bg-[#F1F5F9] dark:hover:bg-slate-700 rounded-md inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {copiedEmbed ? (
                      <Check className="w-3 h-3 text-[#059669]" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    <span>{copiedEmbed ? 'Embed Copied' : 'Copy Embed Code'}</span>
                  </button>
                </div>
                <pre className="p-3 bg-[#0B1120] text-slate-100 text-[11px] font-mono rounded-lg overflow-x-auto leading-relaxed">
                  {iframeEmbedCode}
                </pre>
              </div>
            </div>

            {/* Split-Screen Drag-and-Drop Form Builder + Live Preview */}
            <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
              {/* Left: Builder Controls */}
              <div className="xl:col-span-6 space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display">
                    Drag-and-Drop Form Builder
                  </h4>
                  <button
                    type="button"
                    data-testid="save-form-design-btn"
                    disabled={savingFormConfig}
                    onClick={() => void handleSaveFormConfig()}
                    className={`studio-press px-3 py-1.5 text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                      hasUnsavedFormChanges
                        ? 'bg-[#2563EB] hover:bg-[#1D4ED8] text-white'
                        : 'bg-[#0B1120] dark:bg-[#161F30] dark:border dark:border-[#334155] hover:bg-[#1E293B] text-white'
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
                  <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-300">
                    {formSaveNotice}
                  </div>
                )}

                {/* Field Palette */}
                <div className="studio-card-subtle p-3.5 space-y-2">
                  <span className="text-[11px] font-medium text-[#64748B] dark:text-slate-400 block">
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
                        className="px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:border-blue-400 dark:hover:border-blue-500 hover:text-blue-700 dark:hover:text-blue-300 rounded-md inline-flex items-center gap-1 cursor-grab active:cursor-grabbing"
                      >
                        <Plus className="w-3 h-3 text-blue-600 dark:text-blue-400" />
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
                      className={`p-3 bg-white dark:bg-[#161F30] border rounded-xl space-y-2.5 transition-colors ${
                        draggedFieldId === field.id
                          ? 'border-blue-500 bg-blue-50/30 dark:bg-blue-950/30'
                          : 'border-slate-200 dark:border-[#1E293B]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <GripVertical
                            className="w-4 h-4 text-slate-400 shrink-0 cursor-grab"
                            aria-hidden="true"
                          />
                          <span className="text-[11px] font-semibold text-[#64748B] dark:text-slate-400 truncate">
                            {FORM_FIELD_PALETTE.find((p) => p.type === field.type)
                              ?.paletteLabel || field.type}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <label className="inline-flex items-center gap-1 text-[11px] text-slate-600 dark:text-slate-300 mr-1.5 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={field.required}
                              onChange={(e) =>
                                updateField(field.id, { required: e.target.checked })
                              }
                              className="rounded border-slate-300 dark:border-slate-600"
                            />
                            <span>Required</span>
                          </label>
                          <button
                            type="button"
                            disabled={index === 0}
                            onClick={() => moveFieldByStep(index, -1)}
                            aria-label={`Move ${field.label} up`}
                            className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-30 cursor-pointer"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={index === draftFormConfig.fields.length - 1}
                            onClick={() => moveFieldByStep(index, 1)}
                            aria-label={`Move ${field.label} down`}
                            className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-30 cursor-pointer"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={draftFormConfig.fields.length <= 1}
                            onClick={() => removeField(field.id)}
                            aria-label={`Remove ${field.label}`}
                            className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-30 cursor-pointer"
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
                          className="h-8 px-2.5 text-xs bg-slate-50 dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-md focus:bg-white dark:focus:bg-[#0F1623] focus:outline-none focus:border-blue-600 dark:focus:border-blue-500"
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
                            className="h-8 px-2.5 text-xs bg-slate-50 dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-md focus:bg-white dark:focus:bg-[#0F1623] focus:outline-none focus:border-blue-600 dark:focus:border-blue-500"
                          />
                        )}
                      </div>

                      {field.type === 'dropdown' && (
                        <div>
                          <label className="block text-[11px] text-slate-500 dark:text-slate-400 mb-1">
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
                            className="w-full h-8 px-2.5 text-xs bg-slate-50 dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-md focus:bg-white dark:focus:bg-[#0F1623] focus:outline-none focus:border-blue-600 dark:focus:border-blue-500"
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {/* Client Branding Panel */}
                <div className="p-4 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-xl space-y-4">
                  <div className="flex items-center justify-between gap-2 border-b border-slate-200/80 dark:border-[#1E293B] pb-2.5">
                    <h5 className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                      <Palette className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      <span>Client Branding &amp; Copy</span>
                    </h5>
                    <span className="text-[11px] text-slate-400 dark:text-slate-500 font-mono">Custom Theme</span>
                  </div>

                  {/* Brand Accent Color & Quick Presets */}
                  <div className="space-y-1.5">
                    <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">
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
                        className="w-24 h-9 px-2.5 text-xs font-mono font-medium text-slate-800 dark:text-slate-100 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-blue-600 dark:focus:border-blue-500 uppercase"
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
                                ? 'ring-2 ring-blue-500 ring-offset-1 dark:ring-offset-[#161F30] border-white'
                                : 'border-slate-300/80 dark:border-slate-600'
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
                      <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                        Company Logo URL (HTTPS)
                      </label>
                      {previewLogoUrl && (
                        <span className="text-[10px] font-medium text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1">
                          <Check className="w-2.5 h-2.5" />
                          <span>HTTPS Logo</span>
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {previewLogoUrl && (
                        <div className="w-9 h-9 p-1 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-lg flex items-center justify-center shrink-0 overflow-hidden">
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
                        className="flex-1 h-9 px-3 text-xs bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-blue-600 dark:focus:border-blue-500 font-mono"
                      />
                    </div>
                    {logoUrlInputInvalid && (
                      <p className="text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        Logo URL must start with https://
                      </p>
                    )}
                  </div>

                  {/* Form Headline & Submit Button Text */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                        Form Headline
                      </label>
                      <input
                        type="text"
                        value={draftFormConfig.branding.title}
                        onChange={(e) => updateDraftBranding({ title: e.target.value })}
                        placeholder="Request a Tailored Quote"
                        className="w-full h-9 px-3 text-xs bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-blue-600 dark:focus:border-blue-500"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                        Submit Button Text
                      </label>
                      <input
                        type="text"
                        value={draftFormConfig.branding.buttonText}
                        onChange={(e) =>
                          updateDraftBranding({ buttonText: e.target.value })
                        }
                        placeholder="Submit Inquiry"
                        className="w-full h-9 px-3 text-xs bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-blue-600 dark:focus:border-blue-500"
                      />
                    </div>
                  </div>

                  {/* Form Subtitle */}
                  <div className="space-y-1">
                    <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                      Form Subtitle
                    </label>
                    <textarea
                      rows={2}
                      value={draftFormConfig.branding.subtitle}
                      onChange={(e) => updateDraftBranding({ subtitle: e.target.value })}
                      placeholder="Tell us about your team and goals—we reply within one business day."
                      className="w-full p-2.5 text-xs bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-blue-600 dark:focus:border-blue-500 leading-relaxed"
                    />
                  </div>

                  {/* Thank-You Confirmation Message */}
                  <div className="space-y-1">
                    <label className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                      Thank-You Confirmation Message
                    </label>
                    <textarea
                      rows={2}
                      value={draftFormConfig.branding.thankYouMessage}
                      onChange={(e) =>
                        updateDraftBranding({ thankYouMessage: e.target.value })
                      }
                      placeholder="Thanks for reaching out! Our team has received your inquiry and will follow up shortly."
                      className="w-full p-2.5 text-xs bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-blue-600 dark:focus:border-blue-500 leading-relaxed"
                    />
                  </div>
                </div>
              </div>

              {/* Right: Live Split-Screen Preview */}
              <div className="xl:col-span-6 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-700 dark:text-slate-300 inline-flex items-center gap-1.5">
                    <Eye className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                    <span>Live Visitor Preview</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setPreviewThankYou((v) => !v)}
                    className="px-2.5 py-1 text-[11px] font-medium text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#161F30] rounded-md cursor-pointer"
                  >
                    {previewThankYou ? 'Show Form View' : 'Preview Thank-You'}
                  </button>
                </div>

                <div className="p-4 sm:p-5 bg-[#F8FAFC] dark:bg-[#090D16] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-xl">
                  <div className="studio-card overflow-hidden">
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
                        <div className="w-9 h-9 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 flex items-center justify-center mx-auto">
                          <Check className="w-4 h-4 text-[#059669] dark:text-emerald-400" />
                        </div>
                        <h4 className="text-base font-bold text-[#0F172A] dark:text-slate-100 font-display">
                          {draftFormConfig.branding.title}
                        </h4>
                        <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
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
                          <h4 className="text-base font-bold text-slate-900 dark:text-slate-100 font-display">
                            {draftFormConfig.branding.title || 'Contact Us'}
                          </h4>
                          {draftFormConfig.branding.subtitle && (
                            <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">
                              {draftFormConfig.branding.subtitle}
                            </p>
                          )}
                        </div>

                        <div className="space-y-3">
                          {draftFormConfig.fields.map((f) =>
                            f.type === 'checkbox' ? (
                              <div
                                key={f.id}
                                className="flex items-start gap-2 text-xs text-slate-700 dark:text-slate-300"
                              >
                                <input type="checkbox" disabled className="mt-0.5" />
                                <span>
                                  {f.label}
                                  {f.required && <span className="text-red-600 dark:text-red-400 ml-0.5">*</span>}
                                </span>
                              </div>
                            ) : (
                              <div key={f.id}>
                                <span className="block text-[11px] font-semibold text-slate-700 dark:text-slate-300 mb-1">
                                  {f.label}
                                  {f.required && <span className="text-red-600 dark:text-red-400 ml-0.5">*</span>}
                                </span>
                                {f.type === 'textarea' ? (
                                  <div className="h-16 px-2.5 py-2 text-xs text-slate-400 dark:text-slate-500 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg">
                                    {f.placeholder}
                                  </div>
                                ) : f.type === 'dropdown' ? (
                                  <div className="h-8 px-2.5 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg">
                                    <span>{f.options?.[0] || f.placeholder || 'Select...'}</span>
                                    <span aria-hidden="true">▾</span>
                                  </div>
                                ) : (
                                  <div className="h-8 px-2.5 flex items-center text-xs text-slate-400 dark:text-slate-500 bg-slate-50 dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg">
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
                  <p className="mt-2.5 text-center text-[10px] text-slate-400 dark:text-slate-500">
                    Powered by Veylo
                  </p>
                </div>
              </div>
            </div>

            {/* Quick Walk-In / Phone Lead Intake Form (Synced to Contacts & Open Inbound Deals) */}
            <form
              onSubmit={handleLeadFormSubmit}
              className="bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 space-y-3.5"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                    <PhoneCall className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                    <span>Quick Walk-In / Phone Lead Intake Form</span>
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Log an inquiry right from a phone call or front desk — creates Contact, Open Inbound Deal, and High-Priority Follow-Up Task.
                  </p>
                </div>
              </div>

              {contactCustomFields.length > 0 && (
                <div className="p-3 bg-white dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-lg flex flex-wrap items-center gap-3">
                  <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                    Mapped Custom Fields:
                  </span>
                  {contactCustomFields.map((cf) => {
                    const active = (activeForm.mappedCustomFieldIds || []).includes(cf.id);
                    return (
                      <label
                        key={cf.id}
                        className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-slate-300 cursor-pointer"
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
                  className="h-9 px-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg min-w-0"
                />
                <input
                  type="text"
                  required
                  placeholder="Last Name *"
                  value={formLast}
                  onChange={(e) => setFormLast(e.target.value)}
                  className="h-9 px-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg min-w-0"
                />
                <input
                  type="email"
                  required
                  placeholder="Work Email *"
                  value={formEmail}
                  onChange={(e) => setFormEmail(e.target.value)}
                  className="h-9 px-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg min-w-0"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <input
                  type="text"
                  placeholder="Company Name"
                  value={formCompany}
                  onChange={(e) => setFormCompany(e.target.value)}
                  className="h-9 px-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg min-w-0"
                />
                <input
                  type="text"
                  placeholder="Phone"
                  value={formPhone}
                  onChange={(e) => setFormPhone(e.target.value)}
                  className="h-9 px-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg min-w-0"
                />
              </div>

              {mappedFormFields.map((cf) => (
                <div key={cf.id}>
                  <label className="block text-xs font-medium text-slate-600 dark:text-slate-300 mb-1">
                    {cf.label}
                  </label>
                  {cf.type === 'select' ? (
                    <select
                      value={formCustomValues[cf.id] || ''}
                      onChange={(e) =>
                        setFormCustomValues((prev) => ({ ...prev, [cf.id]: e.target.value }))
                      }
                      className="w-full h-9 px-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg"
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
                      value={
                        cf.type === 'date'
                          ? normalizeDateInputValue(formCustomValues[cf.id])
                          : (formCustomValues[cf.id] ?? '')
                      }
                      onChange={(e) =>
                        setFormCustomValues((prev) => ({ ...prev, [cf.id]: e.target.value }))
                      }
                      className="w-full h-9 px-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg"
                    />
                  )}
                </div>
              ))}

              <textarea
                rows={2}
                placeholder="Call summary or project inquiry notes..."
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                className="w-full p-3 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg"
              />

              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="submit"
                  disabled={formSubmitting}
                  className="px-4 h-9 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold rounded-lg disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {formSubmitting ? 'Creating Lead & Deal...' : 'Log Inbound Lead & Deal'}
                </button>

                {formCreatedResult && (
                  <div className="flex items-center gap-3 text-xs text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-lg px-3 py-1.5">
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
        )}
      </div>

      {/* Submitted Enquiries (Inbound Form Contacts with honest BYOS save status) */}
      {(() => {
        const enquiryContacts = contacts
          .filter((c) => {
            const isInboundForm =
              c.source === 'Inbound Form' ||
              (c.tags || []).some((t) => t.toLowerCase() === 'web form');
            if (!isInboundForm) return false;
            if (!activeForm) return true;
            const formNameLower = activeForm.name.trim().toLowerCase();
            const hasFormTag = (c.tags || []).some(
              (t) => t.trim().toLowerCase() === formNameLower
            );
            const hasFormNote = (c.notes || '').toLowerCase().includes(formNameLower);
            return hasFormTag || hasFormNote || leadForms.length === 1;
          })
          .sort(
            (a, b) =>
              new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
          );

        const isByosVerifiedSaved =
          !isDemoMode &&
          byosConnectionState &&
          (byosConnectionState.mode === 'cloud-brokered' ||
            byosConnectionState.mode === 'cloud-direct' ||
            byosConnectionState.mode === 'local-folder');

        const statusBadge = isDemoMode
          ? {
              label: 'Demo Preview',
              className:
                'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700',
            }
          : isByosVerifiedSaved
            ? {
                label: 'Saved',
                className:
                  'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/70',
              }
            : byosConnectionState?.mode === 'disconnected'
              ? {
                  label: 'Not Synced',
                  className:
                    'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800/70',
                }
              : {
                  label: 'Pending Sync',
                  className:
                    'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/70',
                };

        return (
          <section
            data-testid="lead-forms-enquiries"
            className="studio-card overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-slate-100 dark:border-[#1E293B] flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                  Submitted Enquiries
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {activeForm
                    ? `Enquiries captured via "${activeForm.name}"`
                    : 'Contacts captured from website enquiry forms'}
                </p>
              </div>
              <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                {enquiryContacts.length}{' '}
                {enquiryContacts.length === 1 ? 'enquiry' : 'enquiries'}
              </span>
            </div>

            {enquiryContacts.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
                No enquiries submitted yet for this form. Share the public link or embed code above to start capturing leads.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500 dark:text-slate-400 border-b border-slate-100 dark:border-[#1E293B]">
                    <tr>
                      <th className="py-2.5 px-4 font-medium">Name</th>
                      <th className="py-2.5 px-3 font-medium">Email</th>
                      <th className="py-2.5 px-3 font-medium">Company</th>
                      <th className="py-2.5 px-3 font-medium whitespace-nowrap">Submitted</th>
                      <th className="py-2.5 px-4 font-medium text-right">Storage Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-[#1E293B]">
                    {enquiryContacts.slice(0, 50).map((contact) => (
                      <tr
                        key={contact.id}
                        className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                      >
                        <td className="py-2.5 px-4">
                          <button
                            type="button"
                            onClick={() => onJumpToContact(contact.id)}
                            className="font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                          >
                            {`${contact.firstName} ${contact.lastName}`.trim() || 'Lead'}
                          </button>
                        </td>
                        <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">
                          {contact.email || '—'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">
                          {contact.companyName || '—'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-500 dark:text-slate-400 whitespace-nowrap tabular-nums">
                          {contact.createdAt
                            ? new Date(contact.createdAt).toLocaleDateString()
                            : '—'}
                        </td>
                        <td className="py-2.5 px-4 text-right whitespace-nowrap">
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-md border text-[11px] font-medium ${statusBadge.className}`}
                          >
                            {statusBadge.label}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        );
      })()}
    </div>
  );
};
