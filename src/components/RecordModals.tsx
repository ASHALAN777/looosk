import React, { useEffect, useRef, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import {
  ACCOUNT_TYPES,
  ACTIVITY_TYPES,
  Activity,
  ActivityType,
  COMPANY_SIZES,
  Company,
  Contact,
  CurrencyCode,
  CustomFieldDefinition,
  DEFAULT_PIPELINES,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  DealStage,
  ExchangeRateSnapshot,
  FIELD_LIMITS,
  LEAD_SOURCES,
  LEAD_STATUSES,
  LIFECYCLE_STAGES,
  PRIORITIES,
  PipelineDefinition,
} from '../types/crm';
import { CurrencySelector } from './CurrencySelector';
import { FxSnapshotField } from './FxSnapshotField';
import { resolveContactLeadScoreDisplay } from '../lib/leadScoring';
import { UserAccessContext } from '../lib/rbac';
import {
  getBaselineRateToBase,
  getCurrencyPlaceholder,
  getCurrencyStep,
  normalizeCurrencyCode,
  roundCurrencyAmount,
} from '../utils/currency';
import { fetchExchangeRateToBase } from '../utils/fxRates';
import {
  getStageProbability,
  getStageStatus,
  normalizeDateInputValue,
  todayISO,
} from '../utils/formatters';

interface ModalWrapperProps {
  title: string;
  onClose: () => void;
  preventClose?: boolean;
  children: React.ReactNode;
}

const ModalWrapper: React.FC<ModalWrapperProps> = ({
  title,
  onClose,
  preventClose = false,
  children,
}) => {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const titleId = `record-modal-title-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  const guardedClose = () => {
    if (!preventClose) onClose();
  };

  useAccessibleDialog({
    open: true,
    containerRef: dialogRef,
    onClose: guardedClose,
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
      <div className="fixed inset-0 bg-black/70" onClick={guardedClose} aria-hidden="true" />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="relative z-10 w-full max-w-2xl mx-4 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-slate-200 dark:border-[#1E293B] rounded-2xl shadow-2xl studio-modal studio-animate-in overflow-hidden flex flex-col max-h-[90vh] focus:outline-none"
      >
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-[#1E293B] bg-white dark:bg-[#0F1623] flex items-center justify-between gap-4">
          <h2 id={titleId} className="text-base font-semibold text-slate-900 dark:text-[#F8FAFC] font-display tracking-[-0.02em] truncate">
            {title}
          </h2>
          <button
            type="button"
            onClick={guardedClose}
            disabled={preventClose}
            aria-label="Close modal"
            className="p-1.5 text-slate-400 hover:text-slate-900 dark:hover:text-[#F8FAFC] hover:bg-slate-100 dark:hover:bg-[#161F30] rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] shrink-0 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed studio-press"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-white dark:bg-[#0F1623]">{children}</div>
      </div>
    </div>
  );
};

interface CustomFieldsInputsProps {
  fields: CustomFieldDefinition[];
  values: Record<string, string>;
  currency?: CurrencyCode;
  onChange: (next: Record<string, string>) => void;
}

const CustomFieldsInputs: React.FC<CustomFieldsInputsProps> = ({
  fields,
  values,
  currency = 'USD',
  onChange,
}) => {
  if (fields.length === 0) return null;
  return (
    <div className="pt-3 border-t border-[rgba(15,23,42,0.06)] dark:border-slate-800 space-y-3">
      <p className="text-xs font-semibold text-[#334155] dark:text-slate-200">Custom Fields</p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {fields.map((field) => {
          const val = values[field.id] || '';
          return (
            <div key={field.id}>
              <label className="block text-xs font-medium text-[#334155] dark:text-slate-300 mb-1">
                {field.label}
              </label>
              {field.type === 'select' ? (
                <select
                  value={val}
                  onChange={(e) => onChange({ ...values, [field.id]: e.target.value })}
                  className="w-full h-9 px-3 text-sm studio-input"
                >
                  <option value="">Select...</option>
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
                  placeholder={field.type === 'currency' ? getCurrencyPlaceholder(currency) : undefined}
                  value={field.type === 'date' ? normalizeDateInputValue(val) : val}
                  onChange={(e) => onChange({ ...values, [field.id]: e.target.value })}
                  className={`w-full h-9 px-3 text-sm studio-input ${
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
  );
};

interface ContactModalProps {
  initial?: Contact | null;
  companies: Company[];
  customFields?: CustomFieldDefinition[];
  onClose: () => void;
  onSave: (data: Omit<Contact, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>) => Promise<void>;
  canCreateLeads?: boolean;
  canCreateContacts?: boolean;
}

export const ContactModal: React.FC<ContactModalProps> = ({
  initial,
  companies,
  customFields = [],
  onClose,
  onSave,
  canCreateLeads = true,
  canCreateContacts = true,
}) => {
  const allowedLifecycleStages = initial
    ? LIFECYCLE_STAGES
    : LIFECYCLE_STAGES.filter((stage) =>
        stage === 'Lead' ? canCreateLeads : canCreateContacts
      );
  const selectableLifecycleStages =
    allowedLifecycleStages.length > 0 ? allowedLifecycleStages : LIFECYCLE_STAGES;
  const contactCustomFields = customFields.filter((f) => f.entity === 'contact');
  const [firstName, setFirstName] = useState(initial?.firstName || '');
  const [lastName, setLastName] = useState(initial?.lastName || '');
  const [email, setEmail] = useState(initial?.email || '');
  const [phone, setPhone] = useState(initial?.phone || '');
  const [jobTitle, setJobTitle] = useState(initial?.jobTitle || '');
  const [companyId, setCompanyId] = useState(initial?.companyId || '');
  const [lifecycleStage, setLifecycleStage] = useState(
    initial?.lifecycleStage || selectableLifecycleStages[0] || 'Lead'
  );
  const [leadStatus, setLeadStatus] = useState(initial?.leadStatus || 'New');
  const initialScoreDisplay = initial ? resolveContactLeadScoreDisplay(initial) : null;
  const [source, setSource] = useState(initial?.source || 'Inbound Form');
  const [tagsText, setTagsText] = useState((initial?.tags || []).join(', '));
  const [notes, setNotes] = useState(initial?.notes || '');
  const [customValues, setCustomValues] = useState<Record<string, string>>(
    initial?.customValues || {}
  );
  const [saving, setSaving] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    if (!firstName.trim() || !lastName.trim() || !email.trim()) {
      setError('First name, last name, and email are required.');
      return;
    }
    submittingRef.current = true;
    setSaving(true);
    setError(null);
    const matchedCompany = companies.find((c) => c.id === companyId);
    const tags = tagsText
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, FIELD_LIMITS.maxTags);
    try {
      await onSave({
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        email: email.trim(),
        phone: phone.trim(),
        jobTitle: jobTitle.trim(),
        companyId: matchedCompany?.id || '',
        companyName: companyId ? matchedCompany?.name || initial?.companyName || '' : '',
        lifecycleStage,
        leadStatus,
        leadScore: initial?.leadScore ?? 0,
        source,
        tags,
        notes: notes.trim(),
        lastContactedAt: initial ? initial.lastContactedAt : todayISO(),
        customValues,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save contact.');
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <ModalWrapper title={initial ? 'Edit Contact' : 'New Contact'} onClose={onClose} preventClose={saving}>
      <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4">
        {error && (
          <div className="p-3 bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-700 dark:text-red-300">
            {error}
          </div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] dark:text-slate-300 mb-1">First Name *</label>
            <input
              type="text"
              required
              maxLength={FIELD_LIMITS.firstName}
              value={firstName}
              onChange={(e) => setFirstName(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Last Name *</label>
            <input
              type="text"
              required
              maxLength={FIELD_LIMITS.lastName}
              value={lastName}
              onChange={(e) => setLastName(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Email *</label>
            <input
              type="email"
              required
              maxLength={FIELD_LIMITS.email}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Phone</label>
            <input
              type="text"
              maxLength={FIELD_LIMITS.phone}
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Job Title</label>
            <input
              type="text"
              maxLength={FIELD_LIMITS.jobTitle}
              value={jobTitle}
              onChange={(e) => setJobTitle(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Company</label>
            <select
              value={companyId}
              onChange={(e) => setCompanyId(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              <option value="">No company linked</option>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Lifecycle Stage</label>
            <select
              value={lifecycleStage}
              onChange={(e) => setLifecycleStage(e.target.value as Contact['lifecycleStage'])}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {selectableLifecycleStages.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Lead Status</label>
            <select
              value={leadStatus}
              onChange={(e) => setLeadStatus(e.target.value as Contact['leadStatus'])}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {LEAD_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
          <div>
            <span className="block text-xs font-medium text-[#334155] dark:text-slate-300 mb-1">Lead Score (Deterministic)</span>
            <div className="w-full h-9 px-3 flex items-center justify-between text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 text-slate-600 dark:text-slate-300">
              <span>Auto-calculated</span>
              <span className="font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100">
                {initialScoreDisplay
                  ? initialScoreDisplay.mode === 'insufficient_data'
                    ? 'Not enough data'
                    : `${initialScoreDisplay.totalScore}/100 · ${initialScoreDisplay.classification}`
                  : 'On save'}
              </span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Source</label>
            <select
              value={source}
              onChange={(e) => setSource(e.target.value as Contact['source'])}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {LEAD_SOURCES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Tags (comma separated)</label>
            <input
              type="text"
              placeholder="VIP, Q4 Target"
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-[#334155] mb-1">Notes</label>
          <textarea
            rows={3}
            maxLength={FIELD_LIMITS.notes}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full p-3 text-sm studio-input"
          />
        </div>

        <CustomFieldsInputs
          fields={contactCustomFields}
          values={customValues}
          onChange={setCustomValues}
        />
        </div>

        <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="h-9 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg whitespace-nowrap shrink-0 cursor-pointer studio-press"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-60 disabled:cursor-not-allowed rounded-lg whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer studio-press"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
            <span>{saving ? 'Saving...' : initial ? 'Save Changes' : 'Create Contact'}</span>
          </button>
        </div>
      </form>
    </ModalWrapper>
  );
};

interface CompanyModalProps {
  initial?: Company | null;
  currency?: CurrencyCode;
  customFields?: CustomFieldDefinition[];
  onClose: () => void;
  onSave: (data: Omit<Company, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>) => Promise<void>;
}

export const CompanyModal: React.FC<CompanyModalProps> = ({
  initial,
  currency = 'USD',
  customFields = [],
  onClose,
  onSave,
}) => {
  const companyCustomFields = customFields.filter((f) => f.entity === 'company');
  const [name, setName] = useState(initial?.name || '');
  const [domain, setDomain] = useState(initial?.domain || '');
  const [industry, setIndustry] = useState(initial?.industry || 'Professional Services');
  const [size, setSize] = useState(initial?.size || '1-10');
  const [annualRevenue, setAnnualRevenue] = useState(String(initial?.annualRevenue ?? 500000));
  const [phone, setPhone] = useState(initial?.phone || '');
  const [city, setCity] = useState(initial?.city || '');
  const [country, setCountry] = useState(initial?.country || 'USA');
  const [accountType, setAccountType] = useState(initial?.accountType || 'Prospect');
  const [notes, setNotes] = useState(initial?.notes || '');
  const [customValues, setCustomValues] = useState<Record<string, string>>(
    initial?.customValues || {}
  );
  const [saving, setSaving] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    if (!name.trim()) {
      setError('Company name is required.');
      return;
    }
    submittingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await onSave({
        name: name.trim(),
        domain: domain.trim(),
        industry: industry.trim() || 'General',
        size,
        annualRevenue: roundCurrencyAmount(Math.max(0, Number(annualRevenue) || 0), currency),
        phone: phone.trim(),
        city: city.trim(),
        country: country.trim(),
        accountType,
        notes: notes.trim(),
        customValues,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save company.');
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <ModalWrapper title={initial ? 'Edit Company' : 'New Company'} onClose={onClose} preventClose={saving}>
      <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4">
        {error && (
          <div className="p-3 bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-700 dark:text-red-300">
            {error}
          </div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Company Name *</label>
            <input
              type="text"
              required
              maxLength={FIELD_LIMITS.companyName}
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Website Domain</label>
            <input
              type="text"
              placeholder="acme.com"
              maxLength={FIELD_LIMITS.domain}
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Industry</label>
            <input
              type="text"
              maxLength={FIELD_LIMITS.industry}
              value={industry}
              onChange={(e) => setIndustry(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Team Size</label>
            <select
              value={size}
              onChange={(e) => setSize(e.target.value as Company['size'])}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {COMPANY_SIZES.map((s) => (
                <option key={s} value={s}>
                  {s} employees
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Account Type</label>
            <select
              value={accountType}
              onChange={(e) => setAccountType(e.target.value as Company['accountType'])}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {ACCOUNT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">
              Annual Revenue ({currency})
            </label>
            <input
              type="number"
              min={0}
              step={getCurrencyStep(currency)}
              placeholder={getCurrencyPlaceholder(currency)}
              value={annualRevenue}
              onChange={(e) => setAnnualRevenue(e.target.value)}
              className="w-full h-9 px-3 text-sm font-mono tabular-nums studio-input"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">City</label>
            <input
              type="text"
              maxLength={FIELD_LIMITS.cityCountry}
              value={city}
              onChange={(e) => setCity(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Country</label>
            <input
              type="text"
              maxLength={FIELD_LIMITS.cityCountry}
              value={country}
              onChange={(e) => setCountry(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-[#334155] mb-1">Phone</label>
          <input
            type="text"
            maxLength={FIELD_LIMITS.phone}
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            className="w-full h-9 px-3 text-sm studio-input"
          />
        </div>

        <div>
          <label className="block text-xs font-medium text-[#334155] mb-1">Account Notes</label>
          <textarea
            rows={3}
            maxLength={FIELD_LIMITS.notes}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full p-3 text-sm studio-input"
          />
        </div>

        <CustomFieldsInputs
          fields={companyCustomFields}
          values={customValues}
          currency={currency}
          onChange={setCustomValues}
        />
        </div>

        <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="h-9 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg whitespace-nowrap shrink-0 cursor-pointer studio-press"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-60 disabled:cursor-not-allowed rounded-lg whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer studio-press"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
            <span>{saving ? 'Saving...' : initial ? 'Save Changes' : 'Create Company'}</span>
          </button>
        </div>
      </form>
    </ModalWrapper>
  );
};

interface DealModalProps {
  initial?: Deal | null;
  currency?: CurrencyCode;
  defaultContactId?: string;
  defaultCompanyId?: string;
  defaultPipelineId?: string;
  companies: Company[];
  contacts: Contact[];
  pipelines?: PipelineDefinition[];
  customFields?: CustomFieldDefinition[];
  existingDeals?: Deal[];
  accessContext?: UserAccessContext;
  staffVisibilityMode?: 'all' | 'assigned';
  onClose: () => void;
  onSave: (data: Omit<Deal, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>) => Promise<void>;
}

export const DealModal: React.FC<DealModalProps> = ({
  initial,
  currency = 'USD',
  defaultContactId = '',
  defaultCompanyId = '',
  defaultPipelineId = 'pipe_sales',
  companies,
  contacts,
  pipelines = DEFAULT_PIPELINES,
  customFields = [],
  onClose,
  onSave,
}) => {
  const workspaceBase = normalizeCurrencyCode(currency, 'USD');
  const dealCustomFields = customFields.filter((f) => f.entity === 'deal');
  const [pipelineId, setPipelineId] = useState(
    initial?.pipelineId || defaultPipelineId || pipelines[0]?.id || 'pipe_sales'
  );
  const activePipeline = pipelines.find((p) => p.id === pipelineId) || pipelines[0];
  const stages = activePipeline?.stages || DEFAULT_PIPELINE_STAGES;
  const firstStage = stages[0] || DEFAULT_PIPELINE_STAGES[0];

  const [title, setTitle] = useState(initial?.title || '');
  const [companyId, setCompanyId] = useState(initial?.companyId || defaultCompanyId);
  const [contactId, setContactId] = useState(initial?.contactId || defaultContactId);
  const [dealCurrency, setDealCurrency] = useState<string>(() =>
    normalizeCurrencyCode(initial?.currencyCode || workspaceBase, workspaceBase)
  );
  const [fxSnapshot, setFxSnapshot] = useState<ExchangeRateSnapshot | null>(
    initial?.exchangeRateSnapshot || null
  );
  const [fxSource, setFxSource] = useState<
    'live-cached' | 'offline-reference' | 'manual' | 'frozen'
  >(initial?.exchangeRateSnapshot ? 'frozen' : 'live-cached');
  const [loadingFx, setLoadingFx] = useState(false);
  const manualRateEditedRef = useRef(false);
  const fxRequestCounterRef = useRef(0);

  const [value, setValue] = useState(String(initial?.value ?? 5000));
  const [stage, setStage] = useState<DealStage>(initial?.stage || firstStage.stage);
  const [probability, setProbability] = useState(
    String(initial?.probability ?? firstStage.defaultProbability)
  );
  const [priority, setPriority] = useState(initial?.priority || 'Medium');
  const [expectedCloseDate, setExpectedCloseDate] = useState(
    initial ? normalizeDateInputValue(initial.expectedCloseDate) : todayISO()
  );
  const [source, setSource] = useState(initial?.source || 'Inbound Form');
  const [lostReason, setLostReason] = useState(initial?.lostReason || '');
  const [notes, setNotes] = useState(initial?.notes || '');
  const [customValues, setCustomValues] = useState<Record<string, string>>(
    initial?.customValues || {}
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRateForDealCurrency = async (nextCurrency: string, forceRefresh = false) => {
    const normalizedNext = normalizeCurrencyCode(nextCurrency, workspaceBase);
    if (normalizedNext === workspaceBase && !forceRefresh) {
      setFxSnapshot(null);
      setLoadingFx(false);
      return;
    }
    manualRateEditedRef.current = false;
    const reqId = ++fxRequestCounterRef.current;
    setFxSnapshot({
      rateToBase: getBaselineRateToBase(normalizedNext, workspaceBase),
      baseCurrency: workspaceBase,
      capturedAt: new Date().toISOString(),
    });
    setFxSource('offline-reference');
    setLoadingFx(true);
    try {
      const res = await fetchExchangeRateToBase(normalizedNext, workspaceBase, { forceRefresh });
      if (reqId !== fxRequestCounterRef.current || manualRateEditedRef.current) return;
      setFxSnapshot({
        rateToBase: res.rateToBase,
        baseCurrency: res.baseCurrency,
        capturedAt: res.capturedAt,
      });
      setFxSource(res.source);
    } finally {
      if (reqId === fxRequestCounterRef.current) {
        setLoadingFx(false);
      }
    }
  };

  const handleDealCurrencyChange = (nextCode: string) => {
    const normalizedNext = normalizeCurrencyCode(nextCode, workspaceBase);
    setDealCurrency(normalizedNext);
    if (
      initial?.exchangeRateSnapshot &&
      normalizeCurrencyCode(initial.currencyCode, workspaceBase) === normalizedNext
    ) {
      manualRateEditedRef.current = false;
      fxRequestCounterRef.current += 1;
      setFxSnapshot(initial.exchangeRateSnapshot);
      setFxSource('frozen');
      setLoadingFx(false);
      return;
    }
    if (normalizedNext === workspaceBase) {
      fxRequestCounterRef.current += 1;
      setFxSnapshot(null);
      setLoadingFx(false);
      return;
    }
    void loadRateForDealCurrency(normalizedNext, false);
  };

  const handlePipelineChange = (nextPipeId: string) => {
    setPipelineId(nextPipeId);
    const nextPipe = pipelines.find((p) => p.id === nextPipeId);
    const nextFirst = nextPipe?.stages[0];
    if (nextFirst) {
      setStage(nextFirst.stage);
      setProbability(String(nextFirst.defaultProbability));
    }
  };

  const handleStageChange = (nextStage: DealStage) => {
    setStage(nextStage);
    setProbability(String(getStageProbability(nextStage, stages)));
  };

  const selectedStageStatus = getStageStatus(stage, stages);

  const submittingRef = useRef(false);
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    if (!title.trim()) {
      setError('Deal title is required.');
      return;
    }
    submittingRef.current = true;
    setSaving(true);
    setError(null);
    const matchedCompany = companies.find((c) => c.id === companyId);
    const matchedContact = contacts.find((c) => c.id === contactId);
    const roundedValue = roundCurrencyAmount(Math.max(0, Number(value) || 0), dealCurrency);
    const normalizedSnapshot: ExchangeRateSnapshot | undefined =
      dealCurrency === workspaceBase &&
      (!fxSnapshot || normalizeCurrencyCode(fxSnapshot.baseCurrency, workspaceBase) === workspaceBase)
        ? undefined
        : fxSnapshot || {
            rateToBase: getBaselineRateToBase(dealCurrency, workspaceBase),
            baseCurrency: workspaceBase,
            capturedAt: new Date().toISOString(),
          };
    try {
      await onSave({
        pipelineId,
        title: title.trim(),
        companyId: matchedCompany?.id || '',
        companyName: companyId ? matchedCompany?.name || initial?.companyName || '' : '',
        contactId: matchedContact?.id || '',
        contactName: contactId
          ? matchedContact
            ? `${matchedContact.firstName} ${matchedContact.lastName}`
            : initial?.contactName || ''
          : '',
        value: roundedValue,
        currencyCode: dealCurrency,
        ...(normalizedSnapshot ? { exchangeRateSnapshot: normalizedSnapshot } : {}),
        stage,
        probability: Math.max(0, Math.min(100, Number(probability) || 0)),
        status: selectedStageStatus,
        priority,
        expectedCloseDate,
        source,
        lostReason: lostReason.trim(),
        notes: notes.trim(),
        customValues,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save deal.');
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <ModalWrapper title={initial ? 'Edit Deal' : 'New Deal'} onClose={onClose} preventClose={saving}>
      <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4">
        {error && (
          <div className="p-3 bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-700 dark:text-red-300">
            {error}
          </div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="sm:col-span-2">
            <label className="block text-xs font-medium text-[#334155] mb-1">Deal Title *</label>
            <input
              type="text"
              required
              placeholder="e.g. Annual Retainer — Bluebell Studio"
              maxLength={FIELD_LIMITS.title}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Pipeline</label>
            <select
              value={pipelineId}
              onChange={(e) => handlePipelineChange(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {pipelines.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Company</label>
            <select
              value={companyId}
              onChange={(e) => setCompanyId(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              <option value="">No company linked</option>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Primary Contact</label>
            <select
              value={contactId}
              onChange={(e) => setContactId(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              <option value="">No contact linked</option>
              {contacts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.firstName} {c.lastName}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Deal Currency</label>
            <CurrencySelector
              value={dealCurrency}
              baseCurrency={workspaceBase}
              ariaLabel="Deal Currency"
              onChange={handleDealCurrencyChange}
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">
              Deal Value ({dealCurrency})
            </label>
            <input
              type="number"
              min={0}
              step={getCurrencyStep(dealCurrency)}
              placeholder={getCurrencyPlaceholder(dealCurrency)}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="w-full h-9 px-3 text-sm font-mono tabular-nums studio-input"
            />
          </div>
        </div>

        <FxSnapshotField
          recordCurrency={dealCurrency}
          workspaceBaseCurrency={workspaceBase}
          amount={Math.max(0, Number(value) || 0)}
          snapshot={fxSnapshot}
          rateSource={fxSource}
          isLoadingRate={loadingFx}
          onRefreshRate={() => void loadRateForDealCurrency(dealCurrency, true)}
          onChangeSnapshot={(nextSnap) => {
            manualRateEditedRef.current = true;
            setFxSnapshot(nextSnap);
            setFxSource('manual');
          }}
        />

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Stage</label>
            <select
              value={stage}
              onChange={(e) => handleStageChange(e.target.value as DealStage)}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {stages.map((s) => (
                <option key={s.id} value={s.stage}>
                  {s.stage}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Probability (%)</label>
            <input
              type="number"
              min={0}
              max={100}
              value={probability}
              onChange={(e) => setProbability(e.target.value)}
              className="w-full h-9 px-3 text-sm font-mono tabular-nums studio-input"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Priority</label>
            <select
              value={priority}
              onChange={(e) => setPriority(e.target.value as Deal['priority'])}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Expected Close</label>
            <input
              type="date"
              required
              value={normalizeDateInputValue(expectedCloseDate)}
              onChange={(e) => setExpectedCloseDate(e.target.value)}
              className="w-full h-9 px-3 text-sm font-mono tabular-nums studio-input"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Source</label>
            <select
              value={source}
              onChange={(e) => setSource(e.target.value as Deal['source'])}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {LEAD_SOURCES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
        </div>

        {selectedStageStatus === 'Lost' && (
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Lost Reason</label>
            <input
              type="text"
              placeholder="e.g. Budget freeze, Competitor chosen"
              maxLength={FIELD_LIMITS.lostReason}
              value={lostReason}
              onChange={(e) => setLostReason(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            />
          </div>
        )}

        <div>
          <label className="block text-xs font-medium text-[#334155] mb-1">Deal Notes</label>
          <textarea
            rows={3}
            maxLength={FIELD_LIMITS.notes}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="w-full p-3 text-sm studio-input"
          />
        </div>

        <CustomFieldsInputs
          fields={dealCustomFields}
          values={customValues}
          currency={dealCurrency}
          onChange={setCustomValues}
        />
        </div>

        <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="h-9 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg whitespace-nowrap shrink-0 cursor-pointer studio-press"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-60 disabled:cursor-not-allowed rounded-lg whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer studio-press"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
            <span>{saving ? 'Saving...' : initial ? 'Save Changes' : 'Create Deal'}</span>
          </button>
        </div>
      </form>
    </ModalWrapper>
  );
};

interface ActivityModalProps {
  defaultContactId?: string;
  defaultCompanyId?: string;
  defaultDealId?: string;
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  onClose: () => void;
  onSave: (data: Omit<Activity, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>) => Promise<void>;
}

export const ActivityModal: React.FC<ActivityModalProps> = ({
  defaultContactId = '',
  defaultCompanyId = '',
  defaultDealId = '',
  contacts,
  companies,
  deals,
  onClose,
  onSave,
}) => {
  const [type, setType] = useState<ActivityType>('Task');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [status, setStatus] = useState<'Open' | 'Completed'>('Open');
  const [priority, setPriority] = useState<Activity['priority']>('Medium');
  const [dueDate, setDueDate] = useState(todayISO());
  const [outcome, setOutcome] = useState('');
  const [contactId, setContactId] = useState(defaultContactId);
  const [companyId, setCompanyId] = useState(defaultCompanyId);
  const [dealId, setDealId] = useState(defaultDealId);
  const [saving, setSaving] = useState(false);
  const submittingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    if (!subject.trim()) {
      setError('Subject is required.');
      return;
    }
    submittingRef.current = true;
    setSaving(true);
    setError(null);
    const contact = contacts.find((c) => c.id === contactId);
    const company = companies.find((c) => c.id === companyId);
    const deal = deals.find((d) => d.id === dealId);
    try {
      await onSave({
        type,
        subject: subject.trim(),
        body: body.trim(),
        status: type === 'Note' ? 'Completed' : status,
        priority,
        dueDate,
        outcome: outcome.trim(),
        contactId: contact?.id || '',
        contactName: contact ? `${contact.firstName} ${contact.lastName}` : '',
        companyId: company?.id || '',
        companyName: company?.name || '',
        dealId: deal?.id || '',
        dealTitle: deal?.title || '',
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save activity.');
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <ModalWrapper title="Log Activity or Task" onClose={onClose} preventClose={saving}>
      <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col overflow-hidden">
        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-4">
        {error && (
          <div className="p-3 bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-800 rounded-lg text-sm text-red-700 dark:text-red-300">
            {error}
          </div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Activity Type</label>
            <select
              value={type}
              onChange={(e) => setType(e.target.value as ActivityType)}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {ACTIVITY_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Priority</label>
            <select
              value={priority}
              onChange={(e) => setPriority(e.target.value as Activity['priority'])}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              {PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Due / Activity Date</label>
            <input
              type="date"
              required
              value={normalizeDateInputValue(dueDate)}
              onChange={(e) => setDueDate(e.target.value)}
              className="w-full h-9 px-3 text-sm font-mono tabular-nums studio-input"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs font-medium text-[#334155] mb-1">Subject *</label>
          <input
            type="text"
            required
            placeholder="e.g. Call Daniel regarding quarterly billing"
            maxLength={FIELD_LIMITS.subject}
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            className="w-full h-9 px-3 text-sm studio-input"
          />
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Contact</label>
            <select
              value={contactId}
              onChange={(e) => setContactId(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              <option value="">None</option>
              {contacts.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.firstName} {c.lastName}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Company</label>
            <select
              value={companyId}
              onChange={(e) => setCompanyId(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              <option value="">None</option>
              {companies.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-[#334155] mb-1">Deal</label>
            <select
              value={dealId}
              onChange={(e) => setDealId(e.target.value)}
              className="w-full h-9 px-3 text-sm studio-input"
            >
              <option value="">None</option>
              {deals.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.title}
                </option>
              ))}
            </select>
          </div>
        </div>

        {type !== 'Note' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-[#334155] mb-1">Status</label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as 'Open' | 'Completed')}
                className="w-full h-9 px-3 text-sm studio-input"
              >
                <option value="Open">Open (Scheduled / To-do)</option>
                <option value="Completed">Completed (Log past activity)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium text-[#334155] mb-1">Outcome</label>
              <input
                type="text"
                placeholder="e.g. Connected, Left Voicemail"
                maxLength={FIELD_LIMITS.outcome}
                value={outcome}
                onChange={(e) => setOutcome(e.target.value)}
                className="w-full h-9 px-3 text-sm studio-input"
              />
            </div>
          </div>
        )}

        <div>
          <label className="block text-xs font-medium text-[#334155] mb-1">Details / Notes</label>
          <textarea
            rows={3}
            maxLength={FIELD_LIMITS.activityBody}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className="w-full p-3 text-sm studio-input"
          />
        </div>
        </div>

        <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/80 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="h-9 px-4 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg whitespace-nowrap shrink-0 cursor-pointer studio-press"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-60 disabled:cursor-not-allowed rounded-lg whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer studio-press"
          >
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />}
            <span>{saving ? 'Saving...' : 'Save Activity'}</span>
          </button>
        </div>
      </form>
    </ModalWrapper>
  );
};
