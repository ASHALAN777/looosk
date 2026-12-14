import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Loader2 } from 'lucide-react';
import { doc, getDoc } from 'firebase/firestore';
import { db, isFirebaseConfigured } from '../lib/firebase';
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

  const [formDoc, setFormDoc] = useState<PublicFormDoc | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [honeypot, setHoneypot] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);

  // Load public form definition (unauthenticated API with Firestore client fallback)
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
        // Fallback to direct Firestore public_forms document read below
      }

      if (isFirebaseConfigured && db) {
        try {
          const snap = await getDoc(doc(db, 'public_forms', `${workspaceId}_${formId}`));
          if (snap.exists() && snap.data()?.active === true) {
            const data = snap.data() as Record<string, unknown>;
            if (!cancelled) {
              setFormDoc({
                workspaceId: String(data.workspaceId || workspaceId),
                formId: String(data.formId || formId),
                title: String(data.title || 'Contact Form'),
                subtitle: String(data.subtitle || ''),
                brandColor: sanitizeHexColor(data.brandColor),
                logoUrl: validateHttpsImageUrl(data.logoUrl),
                buttonText: String(data.buttonText || 'Submit'),
                thankYouMessage: String(
                  data.thankYouMessage ||
                    'Thanks for reaching out! We have received your inquiry.'
                ),
                fields: normalizeFormFields(data.fields),
                active: true,
              });
              setLoading(false);
              return;
            }
          }
        } catch {
          // Ignore and show not found below
        }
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
      className={`min-h-screen bg-[#F8FAFC] flex flex-col items-center justify-center ${
        isEmbed ? 'p-2 sm:p-4 bg-transparent' : 'px-4 py-10 sm:py-14'
      }`}
    >
      <div ref={containerRef} className="w-full max-w-lg">
        {loading ? (
          <div className="bg-white border border-slate-200/80 shadow-xs rounded-2xl p-8 flex flex-col items-center justify-center gap-3 text-slate-500">
            <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
            <p className="text-sm font-medium">Loading form...</p>
          </div>
        ) : loadError || !formDoc ? (
          <div className="bg-white border border-slate-200/80 shadow-xs rounded-2xl p-8 text-center space-y-2">
            <h1 className="text-lg font-semibold text-slate-900 font-display">Form Unavailable</h1>
            <p className="text-sm text-slate-500">
              {loadError || 'This form is no longer accepting submissions.'}
            </p>
          </div>
        ) : submitted ? (
          <div
            data-testid="public-form-thank-you"
            className="bg-white border border-slate-200/80 shadow-sm rounded-2xl overflow-hidden"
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
              <div className="w-12 h-12 rounded-full bg-emerald-50 border border-emerald-200 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-6 h-6 text-emerald-600" />
              </div>
              <h1 className="text-xl font-bold text-slate-900 font-display">{formDoc.title}</h1>
              <p className="text-sm text-slate-600 leading-relaxed">{formDoc.thankYouMessage}</p>
            </div>
          </div>
        ) : (
          <div className="bg-white border border-slate-200/80 shadow-sm rounded-2xl overflow-hidden">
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
                <h1 className="text-xl sm:text-2xl font-bold text-slate-900 font-display">
                  {formDoc.title}
                </h1>
                {formDoc.subtitle && (
                  <p className="text-sm text-slate-600 leading-relaxed">{formDoc.subtitle}</p>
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
                        className="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer pt-1"
                      >
                        <input
                          id={inputId}
                          type="checkbox"
                          checked={Boolean(values[field.id])}
                          required={field.required}
                          onChange={(e) => handleFieldChange(field, e.target.checked)}
                          className="mt-1 rounded border-slate-300"
                        />
                        <span>
                          {field.label}
                          {field.required && <span className="text-red-600 ml-0.5">*</span>}
                        </span>
                      </label>
                    );
                  }

                  return (
                    <div key={field.id} className="space-y-1.5">
                      <label
                        htmlFor={inputId}
                        className="block text-xs font-semibold text-slate-700"
                      >
                        {field.label}
                        {field.required && <span className="text-red-600 ml-0.5">*</span>}
                      </label>

                      {field.type === 'textarea' ? (
                        <textarea
                          id={inputId}
                          rows={3}
                          required={field.required}
                          placeholder={field.placeholder}
                          value={strVal}
                          onChange={(e) => handleFieldChange(field, e.target.value)}
                          className="w-full p-3 text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600"
                        />
                      ) : field.type === 'dropdown' ? (
                        <select
                          id={inputId}
                          required={field.required}
                          value={strVal}
                          onChange={(e) => handleFieldChange(field, e.target.value)}
                          className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600"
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
                          className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-600"
                        />
                      )}
                    </div>
                  );
                })}
              </div>

              {submitError && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs font-medium text-red-700">
                  {submitError}
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                style={{ backgroundColor: brandColor }}
                className="w-full h-11 px-4 text-sm font-semibold text-white rounded-xl shadow-xs hover:opacity-95 disabled:opacity-60 transition-opacity cursor-pointer"
              >
                {submitting ? 'Submitting...' : formDoc.buttonText}
              </button>
            </form>
          </div>
        )}

        <p className="mt-4 text-center text-[11px] text-slate-400">
          Powered by{' '}
          <a
            href="https://veylocrm.com"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-slate-500 hover:text-slate-700"
          >
            Veylo
          </a>
        </p>
      </div>
    </div>
  );
};
