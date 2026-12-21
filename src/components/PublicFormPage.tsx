import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Loader2 } from 'lucide-react';
import {
  normalizeFormFields,
  sanitizeHexColor,
  validateHttpsImageUrl,
} from '../lib/formConfig';
import { FormFieldConfig, PublicFormDoc } from '../types/crm';

interface PublicFormPageProps {
  workspaceId: string;
  formId: string;
}

export const PublicFormPage: React.FC<PublicFormPageProps> = ({ workspaceId, formId }) => {
  const isEmbed = useMemo(() => {
    if (typeof window === 'undefined') return false;
    return new URLSearchParams(window.location.search).get('embed') === '1';
  }, []);

  const theme = useMemo<'light' | 'dark'>(() => {
    if (typeof window === 'undefined') return 'light';
    try {
      const param = new URLSearchParams(window.location.search).get('theme')?.trim().toLowerCase();
      if (param === 'dark' || param === 'light') {
        return param;
      }
      const saved = window.localStorage.getItem('veylo_dark_mode');
      if (saved === '1') return 'dark';
      if (saved === '0') return 'light';
    } catch {
      // Ignore storage access errors and keep light default
    }
    return 'light';
  }, []);
  const isDark = theme === 'dark';

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const prevTheme = root.getAttribute('data-theme');
    const prevHadDark = root.classList.contains('dark');
    const prevHadLight = root.classList.contains('light');
    const prevColorScheme = root.style.colorScheme;

    root.setAttribute('data-theme', theme);
    root.style.colorScheme = theme;
    if (isDark) {
      root.classList.add('dark');
      root.classList.remove('light');
    } else {
      root.classList.remove('dark');
      root.classList.add('light');
    }

    return () => {
      if (prevTheme !== null) {
        root.setAttribute('data-theme', prevTheme);
      } else {
        root.removeAttribute('data-theme');
      }
      root.classList.toggle('dark', prevHadDark);
      root.classList.toggle('light', prevHadLight);
      root.style.colorScheme = prevColorScheme;
    };
  }, [isDark, theme]);

  const [formDoc, setFormDoc] = useState<PublicFormDoc | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [honeypot, setHoneypot] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);

  // Load public form definition strictly via server-side non-Firestore stripped definitions endpoint
  useEffect(() => {
    let cancelled = false;

    const loadForm = async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const resp = await fetch(
          `/api/public/forms/${encodeURIComponent(workspaceId)}/${encodeURIComponent(formId)}`
        );
        if (resp.ok) {
          const json = (await resp.json()) as { ok?: boolean; form?: PublicFormDoc };
          if (!cancelled && json.form) {
            setFormDoc({
              ...json.form,
              brandColor: sanitizeHexColor(json.form.brandColor),
              logoUrl: validateHttpsImageUrl(json.form.logoUrl),
              fields: normalizeFormFields(json.form.fields),
            });
            setLoading(false);
            return;
          }
        } else if (resp.status === 404) {
          if (!cancelled) {
            setLoadError('This form is unavailable or currently paused.');
            setLoading(false);
          }
          return;
        }
      } catch {
        // Handled cleanly below
      }

      if (!cancelled) {
        setLoadError('This form could not be found or is currently paused.');
        setLoading(false);
      }
    };

    void loadForm();
    return () => {
      cancelled = true;
    };
  }, [workspaceId, formId]);

  // Auto-resize iframe host via ResizeObserver -> postMessage
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof window === 'undefined' || window.parent === window) return;

    const notifyHeight = () => {
      const height = Math.ceil(el.getBoundingClientRect().height + 32);
      window.parent.postMessage(
        {
          type: 'VEYLO_FORM_RESIZE',
          formId,
          height,
        },
        '*'
      );
    };

    notifyHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => notifyHeight());
    observer.observe(el);
    return () => observer.disconnect();
  }, [formId, formDoc, submitted, loading]);

  const fields = formDoc?.fields || [];

  const handleFieldChange = (field: FormFieldConfig, val: string | boolean) => {
    setValues((prev) => ({ ...prev, [field.id]: val }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formDoc) return;
    setSubmitError(null);

    let fullName = '';
    let email = '';
    let phone = '';
    let companyName = '';
    const messages: string[] = [];
    const extraFields: Record<string, string | boolean> = {};

    for (const field of fields) {
      const val = values[field.id];
      if (field.type === 'checkbox') {
        const checked = Boolean(val);
        if (field.required && !checked) {
          setSubmitError(`Please check "${field.label}" before submitting.`);
          return;
        }
        extraFields[field.label] = checked;
        continue;
      }

      const strVal = typeof val === 'string' ? val.trim() : '';
      if (field.required && !strVal) {
        setSubmitError(`Please complete "${field.label}".`);
        return;
      }

      if (field.type === 'full_name' && !fullName) {
        fullName = strVal;
      } else if (field.type === 'work_email' && !email) {
        email = strVal;
      } else if (field.type === 'phone' && !phone) {
        phone = strVal;
      } else if (field.type === 'company_name' && !companyName) {
        companyName = strVal;
      } else if (field.type === 'textarea' && strVal) {
        messages.push(`${field.label}: ${strVal}`);
      } else if (strVal) {
        extraFields[field.mappedCustomFieldId || field.label] = strVal;
      }
    }

    if (!email) {
      setSubmitError('Please enter a valid work email address.');
      return;
    }

    if (!fullName) {
      fullName = email.split('@')[0] || 'Inbound Lead';
    }

    setSubmitting(true);
    try {
      const resp = await fetch(`/api/public/leads/${encodeURIComponent(workspaceId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          formId: formDoc.formId,
          fullName,
          email,
          phone: phone || undefined,
          companyName: companyName || undefined,
          message: messages.join('\n\n') || undefined,
          fields: extraFields,
          _hp: honeypot || undefined,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as { error?: string; ok?: boolean };
      if (!resp.ok) {
        setSubmitError(data.error || 'Unable to submit form. Please check your details.');
        return;
      }
      setSubmitted(true);
    } catch {
      setSubmitError('Network error submitting form. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const brandColor = sanitizeHexColor(formDoc?.brandColor, '#2563EB');
  const safeLogoUrl = validateHttpsImageUrl(formDoc?.logoUrl);

  return (
    <div
      data-theme={theme}
      data-testid="public-form-page"
      className={`${isDark ? 'dark' : ''} min-h-screen flex flex-col items-center justify-center ${
        isEmbed
          ? 'p-2 sm:p-4 bg-transparent'
          : 'px-4 py-10 sm:py-14 bg-[#F8FAFC] dark:bg-[#090D16] text-[#0F172A] dark:text-[#F8FAFC]'
      }`}
    >
      <div ref={containerRef} className="w-full max-w-lg">
        {loading ? (
          <div className="studio-card rounded-2xl p-8 flex flex-col items-center justify-center gap-3 text-[#64748B] dark:text-slate-400">
            <Loader2 className="w-6 h-6 animate-spin text-[#2563EB] dark:text-blue-400" />
            <p className="text-sm font-medium">Loading form...</p>
          </div>
        ) : loadError || !formDoc ? (
          <div className="studio-card rounded-2xl p-8 text-center space-y-2">
            <h1 className="text-lg font-semibold text-[#0F172A] dark:text-slate-50 font-display">
              Form Unavailable
            </h1>
            <p className="text-sm text-[#64748B] dark:text-slate-400">
              {loadError || 'This form is no longer accepting submissions.'}
            </p>
          </div>
        ) : submitted ? (
          <div
            data-testid="public-form-thank-you"
            className="studio-card rounded-2xl overflow-hidden"
          >
            <div className="h-2 w-full" style={{ backgroundColor: brandColor }} />
            <div className="p-7 sm:p-9 text-center space-y-4">
              {safeLogoUrl && (
                <img
                  src={safeLogoUrl}
                  alt=""
                  referrerPolicy="no-referrer"
                  className="h-10 max-w-[160px] object-contain mx-auto"
                />
              )}
              <div className="w-12 h-12 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-6 h-6 text-[#059669] dark:text-emerald-400" />
              </div>
              <h1 className="text-xl font-bold text-[#0F172A] dark:text-slate-50 font-display">
                {formDoc.title}
              </h1>
              <p className="text-sm text-[#64748B] dark:text-slate-300 leading-relaxed">
                {formDoc.thankYouMessage}
              </p>
            </div>
          </div>
        ) : (
          <div className="studio-card rounded-2xl overflow-hidden">
            <div className="h-2 w-full" style={{ backgroundColor: brandColor }} />
            <form onSubmit={handleSubmit} className="p-6 sm:p-8 space-y-5">
              <div className="space-y-2">
                {safeLogoUrl && (
                  <img
                    src={safeLogoUrl}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="h-10 max-w-[180px] object-contain mb-3"
                  />
                )}
                <h1 className="text-xl sm:text-2xl font-bold text-[#0F172A] dark:text-slate-50 font-display">
                  {formDoc.title}
                </h1>
                {formDoc.subtitle && (
                  <p className="text-sm text-[#64748B] dark:text-slate-300 leading-relaxed">
                    {formDoc.subtitle}
                  </p>
                )}
              </div>

              {/* Hidden anti-spam honeypot field */}
              <div className="sr-only" aria-hidden="true">
                <label htmlFor={`hp_${formDoc.formId}`}>Leave this field blank</label>
                <input
                  id={`hp_${formDoc.formId}`}
                  type="text"
                  name="_hp"
                  tabIndex={-1}
                  autoComplete="off"
                  value={honeypot}
                  onChange={(e) => setHoneypot(e.target.value)}
                />
              </div>

              <div className="space-y-4">
                {fields.map((field) => {
                  const inputId = `pub_${field.id}`;
                  const strVal = typeof values[field.id] === 'string' ? (values[field.id] as string) : '';

                  if (field.type === 'checkbox') {
                    return (
                      <label
                        key={field.id}
                        htmlFor={inputId}
                        className="flex items-start gap-2.5 text-sm text-[#0F172A] dark:text-slate-100 cursor-pointer pt-1"
                      >
                        <input
                          id={inputId}
                          type="checkbox"
                          checked={Boolean(values[field.id])}
                          required={field.required}
                          onChange={(e) => handleFieldChange(field, e.target.checked)}
                          className="mt-1 rounded border-[rgba(15,23,42,0.2)] dark:border-slate-600 dark:bg-slate-900 text-[#2563EB] focus:ring-[#2563EB]/20"
                        />
                        <span>
                          {field.label}
                          {field.required && <span className="text-[#DC2626] dark:text-rose-400 ml-0.5">*</span>}
                        </span>
                      </label>
                    );
                  }

                  return (
                    <div key={field.id} className="space-y-1.5">
                      <label
                        htmlFor={inputId}
                        className="block text-xs font-semibold text-[#0F172A] dark:text-slate-100"
                      >
                        {field.label}
                        {field.required && <span className="text-[#DC2626] dark:text-rose-400 ml-0.5">*</span>}
                      </label>

                      {field.type === 'textarea' ? (
                        <textarea
                          id={inputId}
                          rows={3}
                          required={field.required}
                          placeholder={field.placeholder}
                          value={strVal}
                          onChange={(e) => handleFieldChange(field, e.target.value)}
                          className="studio-input w-full p-3 text-sm rounded-lg placeholder:text-[#94A3B8] dark:placeholder:text-slate-500"
                        />
                      ) : field.type === 'dropdown' ? (
                        <select
                          id={inputId}
                          required={field.required}
                          value={strVal}
                          onChange={(e) => handleFieldChange(field, e.target.value)}
                          className="studio-input w-full h-10 px-3 text-sm rounded-lg"
                        >
                          <option value="">{field.placeholder || 'Select an option...'}</option>
                          {(field.options || []).map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          id={inputId}
                          type={
                            field.type === 'work_email'
                              ? 'email'
                              : field.type === 'phone'
                                ? 'tel'
                                : 'text'
                          }
                          required={field.required}
                          placeholder={field.placeholder}
                          value={strVal}
                          onChange={(e) => handleFieldChange(field, e.target.value)}
                          className="studio-input w-full h-10 px-3 text-sm rounded-lg placeholder:text-[#94A3B8] dark:placeholder:text-slate-500"
                        />
                      )}
                    </div>
                  );
                })}
              </div>

              {submitError && (
                <div className="p-3 bg-red-500/10 border border-red-500/20 dark:border-rose-500/30 rounded-lg text-xs font-medium text-[#DC2626] dark:text-rose-300">
                  {submitError}
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                style={{ backgroundColor: brandColor }}
                className="studio-press w-full h-11 px-4 text-sm font-semibold text-white rounded-lg hover:opacity-95 disabled:opacity-60 transition-opacity focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#2563EB] dark:focus:ring-offset-[#0F1623] cursor-pointer"
              >
                {submitting ? 'Submitting...' : formDoc.buttonText}
              </button>
            </form>
          </div>
        )}

        <p className="mt-4 text-center text-[11px] text-[#94A3B8] dark:text-slate-500">
          Powered by{' '}
          <a
            href="https://veylocrm.com"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100"
          >
            Veylo
          </a>
        </p>
      </div>
    </div>
  );
};
