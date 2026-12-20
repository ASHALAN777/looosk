import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ShieldAlert, Sparkles, Upload, X } from 'lucide-react';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import type { CrmActions } from '../hooks/useCrmData';
import { submitAndPollAiJob } from '../lib/aiJobClient';
import { persistFileToByosBeforeSuccess } from '../lib/byosUniversalPersistence';
import { Company, Contact, CustomFieldDefinition } from '../types/crm';
import {
  CsvColumnMapping,
  getCsvMappingOptions,
  getSchemaCustomFields,
  guessCsvFieldMapping,
  parseRawCsvMatrix,
  validateContactCsvImport,
} from '../utils/csvImportSchema';
import { todayISO } from '../utils/formatters';

const CSV_IMPORT_CHUNK_SIZE = 100;

const SAMPLE_MESSY_CSV = `Full Name,Email Address,Cell #,Org,Role,Lead Origin,Preferred Contact Channel,Notes
"Maya Lin-O'Connor", MAYA.LIN@HARBORROASTERS.COM ,"(206) 555-0144",Harbor Roasters,VP Operations,Referral,Email,"Wants wholesale portal quote"
Jordan Ellis,jordan@metroprint.co,555.019.8822,Metro Print Co,Owner,Cold Outreach,Phone,Met at local Chamber mixer
Priya Nair,priya@ridgewayclinic.org,+1 415 555 0172,Ridgeway Clinic,Practice Manager,Inbound Form,WhatsApp,Requested demo next week`;

function yieldToBrowserFrame(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function normalizeEmail(val: string): string {
  return val.trim().toLowerCase();
}

function phoneKey(val: string): string {
  const digits = val.replace(/\D/g, '');
  return digits.length >= 8 ? digits.slice(-8) : '';
}

function isPlaceholderEmail(email: string): boolean {
  const norm = normalizeEmail(email);
  return (
    !norm ||
    norm === 'pending@example.com' ||
    norm === 'unknown@example.com' ||
    norm === 'lead@example.com' ||
    norm === 'contact@example.com'
  );
}

interface ContactsCsvModalProps {
  contacts: Contact[];
  companies: Company[];
  customFields?: CustomFieldDefinition[];
  actions: CrmActions;
  onClose: () => void;
}

export const ContactsCsvModal: React.FC<ContactsCsvModalProps> = ({
  contacts,
  companies,
  customFields,
  actions,
  onClose,
}) => {
  const [csvText, setCsvText] = useState(SAMPLE_MESSY_CSV);
  const [columnMappings, setColumnMappings] = useState<CsvColumnMapping[]>([]);
  const [autoCreateCompanies, setAutoCreateCompanies] = useState(true);
  const [skipExistingDuplicates, setSkipExistingDuplicates] = useState(true);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<{ processed: number; total: number } | null>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [aiMappingLoading, setAiMappingLoading] = useState(false);
  const [aiMappingError, setAiMappingError] = useState<string | null>(null);
  const [uploadedFile, setUploadedFile] = useState<File | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const dialogRef = useRef<HTMLFormElement | null>(null);

  const handleClose = () => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    onClose();
  };

  useAccessibleDialog({
    open: true,
    containerRef: dialogRef,
    onClose: handleClose,
    closeOnEscape: !importing,
  });

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  const schemaCustomFields = useMemo(
    () => getSchemaCustomFields('contact', customFields),
    [customFields]
  );

  const mappingOptions = useMemo(
    () => getCsvMappingOptions('contact', customFields),
    [customFields]
  );

  const parsedCsv = useMemo(() => parseRawCsvMatrix(csvText), [csvText]);

  useEffect(() => {
    setColumnMappings(
      parsedCsv.headers.map((h) => guessCsvFieldMapping(h, 'contact', customFields))
    );
  }, [parsedCsv.headers.join('|'), customFields]);

  const existingEmailSet = useMemo(() => {
    const set = new Set<string>();
    for (const c of contacts) {
      if (!isPlaceholderEmail(c.email)) set.add(normalizeEmail(c.email));
    }
    return set;
  }, [contacts]);

  const existingPhoneSet = useMemo(() => {
    const set = new Set<string>();
    for (const c of contacts) {
      const pk = phoneKey(c.phone);
      if (pk) set.add(pk);
    }
    return set;
  }, [contacts]);

  const csvValidation = useMemo(
    () =>
      validateContactCsvImport(
        parsedCsv.headers,
        parsedCsv.rows,
        columnMappings,
        customFields
      ),
    [parsedCsv.headers, parsedCsv.rows, columnMappings, customFields]
  );

  const mappedPreviewRows = useMemo(() => {
    if (csvValidation.parsedRows.length === 0) return [];
    const companyByName = new Map<string, string>();
    for (const c of companies) {
      companyByName.set(c.name.toLowerCase(), c.id);
    }
    return csvValidation.parsedRows.slice(0, 2000).map((row) => {
      const matchedCompanyId = row.companyName
        ? companyByName.get(row.companyName.toLowerCase()) || ''
        : '';
      const pk = phoneKey(row.phone);
      const isDuplicate =
        (!isPlaceholderEmail(row.email) && existingEmailSet.has(row.email)) ||
        (Boolean(pk) && existingPhoneSet.has(pk));

      return {
        ...row,
        matchedCompanyId,
        isDuplicate,
      };
    });
  }, [csvValidation.parsedRows, companies, existingEmailSet, existingPhoneSet]);

  const candidateCount = skipExistingDuplicates
    ? mappedPreviewRows.filter((r) => !r.isDuplicate).length
    : mappedPreviewRows.length;

  const handleCsvFileUpload = (file: File | undefined) => {
    if (!file) return;
    setUploadedFile(file);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCsvText(reader.result);
        setImportStatus(null);
      }
      reader.onload = null;
    };
    reader.readAsText(file);
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!csvValidation.isValid) {
      setImportStatus(
        csvValidation.issues[0]?.message ||
          'Resolve unmapped CSV headers or schema validation errors before importing.'
      );
      return;
    }

    const candidates = skipExistingDuplicates
      ? mappedPreviewRows.filter((r) => !r.isDuplicate)
      : mappedPreviewRows;

    if (candidates.length === 0) {
      setImportStatus(
        'All rows match existing contacts. Uncheck "Skip duplicate rows" to import anyway.'
      );
      return;
    }

    setImporting(true);
    setImportProgress({ processed: 0, total: candidates.length });
    setImportStatus(`Preparing ${candidates.length} contacts in browser memory...`);
    try {
      const sourceCsvFile =
        uploadedFile ||
        new File([csvText], `contacts-import-${todayISO()}.csv`, {
          type: 'text/csv',
        });
      const persistResult = await persistFileToByosBeforeSuccess({
        file: sourceCsvFile,
        sourceCategory: 'csv_import',
        uploadAttachment: actions.uploadAttachment,
      });

      const companyIdByName = new Map<string, string>();
      companies.forEach((c) => companyIdByName.set(c.name.toLowerCase(), c.id));

      if (autoCreateCompanies) {
        const missingCompanies = new Map<string, string>();
        for (const row of candidates) {
          const companyName = row.companyName.trim();
          const key = companyName.toLowerCase();
          if (companyName && !companyIdByName.has(key) && !missingCompanies.has(key)) {
            missingCompanies.set(key, row.phone || '');
          }
        }

        if (missingCompanies.size > 0) {
          const entries = Array.from(missingCompanies.entries());
          for (let i = 0; i < entries.length; i += CSV_IMPORT_CHUNK_SIZE) {
            const chunk = entries.slice(i, i + CSV_IMPORT_CHUNK_SIZE);
            for (const [key, phone] of chunk) {
              const displayName =
                candidates.find((c) => c.companyName.trim().toLowerCase() === key)?.companyName.trim() || key;
              const createdId = await actions.createCompany({
                name: displayName,
                domain: '',
                industry: 'General',
                size: '1-10',
                annualRevenue: 0,
                phone,
                city: '',
                country: '',
                accountType: 'Prospect',
                notes: 'Auto-created from browser CSV contact import.',
                customValues: {},
              });
              companyIdByName.set(key, createdId);
            }
            if (i + CSV_IMPORT_CHUNK_SIZE < entries.length) {
              await yieldToBrowserFrame();
            }
          }
        }
      }

      const payloadRows = candidates.map((r) => ({
        firstName: r.firstName,
        lastName: r.lastName,
        email: r.email,
        phone: r.phone,
        jobTitle: r.jobTitle,
        companyId: r.companyName ? companyIdByName.get(r.companyName.toLowerCase()) || '' : '',
        companyName: r.companyName,
        lifecycleStage: r.lifecycleStage,
        leadStatus: 'New' as const,
        leadScore: 45,
        source: r.source,
        tags: ['CSV Import'],
        notes: r.notes,
        lastContactedAt: todayISO(),
        customValues: r.customValues,
      }));

      let totalCommitted = 0;
      for (let i = 0; i < payloadRows.length; i += CSV_IMPORT_CHUNK_SIZE) {
        const chunk = payloadRows.slice(i, i + CSV_IMPORT_CHUNK_SIZE);
        const committed = await actions.importContactsBulk(chunk);
        totalCommitted += committed;
        const processed = Math.min(payloadRows.length, i + chunk.length);
        setImportProgress({ processed, total: payloadRows.length });
        setImportStatus(`Saved ${processed} of ${payloadRows.length} contacts locally...`);
        if (processed < payloadRows.length) {
          await yieldToBrowserFrame();
        }
      }

      const skipped = mappedPreviewRows.length - candidates.length;
      const baseSummary =
        skipped > 0
          ? `Imported ${totalCommitted} contacts (${skipped} existing duplicates skipped).`
          : `Imported ${totalCommitted} contacts cleanly.`;
      const fileNote = persistResult.persisted
        ? ' Original CSV saved to Files (deleting the file later will not delete imported contacts).'
        : ' Note: original CSV was not saved to cloud storage because no storage provider is connected.';
      setImportStatus(`${baseSummary}${fileNote}`);
      closeTimerRef.current = window.setTimeout(() => {
        handleClose();
      }, 1200);
    } catch (err) {
      setImportStatus(err instanceof Error ? err.message : 'Import failed.');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-sm"
        onClick={handleClose}
        aria-hidden="true"
      />
      <form
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="contact-csv-modal-title"
        tabIndex={-1}
        onSubmit={handleImportSubmit}
        className="studio-modal studio-animate-in relative z-10 w-full max-w-4xl mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh] focus:outline-none"
      >
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 id="contact-csv-modal-title" className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display truncate">
              Contact CSV Schema Validator &amp; Importer
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Validates headers and custom field values against DEFAULT_CUSTOM_FIELDS ({schemaCustomFields.length} custom schema{' '}
              {schemaCustomFields.length === 1 ? 'field' : 'fields'}) before syncing.
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close contact CSV importer"
            className="studio-press p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5 bg-slate-50 dark:bg-[#090D16]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="studio-press h-8 px-3 text-xs font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] rounded-lg inline-flex items-center gap-1.5 cursor-pointer">
              <Upload className="w-3.5 h-3.5" />
              <span>Upload .CSV File</span>
              <input
                type="file"
                accept=".csv,text/csv"
                className="hidden"
                onChange={(e) => handleCsvFileUpload(e.target.files?.[0])}
              />
            </label>
            <button
              type="button"
              onClick={() => setCsvText(SAMPLE_MESSY_CSV)}
              className="studio-press text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:underline cursor-pointer"
            >
              Reset to sample CSV
            </button>
          </div>

          <textarea
            rows={4}
            aria-label="Contact CSV text"
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            data-testid="contact-csv-textarea"
            placeholder="Paste CSV text here..."
            className="studio-input w-full p-3 text-xs font-mono text-[#0F172A] dark:text-slate-100 dark:bg-[#161F30] dark:border-[#1E293B] dark:placeholder:text-slate-500"
          />

          <div
            data-testid="contact-csv-validation-banner"
            className={`p-3.5 rounded-xl border text-xs ${
              csvValidation.isValid
                ? 'bg-[#ECFDF5] dark:bg-emerald-950/40 border-[#A7F3D0] dark:border-emerald-800/60 text-[#065F46] dark:text-emerald-300'
                : 'bg-[#FEF2F2] dark:bg-rose-950/40 border-[#FCA5A5]/40 dark:border-rose-800/60 text-[#DC2626] dark:text-rose-300'
            }`}
          >
            <div className="flex items-start gap-2.5">
              {csvValidation.isValid ? (
                <CheckCircle2 className="w-4 h-4 text-[#059669] dark:text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert className="w-4 h-4 text-[#DC2626] dark:text-rose-400 shrink-0 mt-0.5" />
              )}
              <div className="space-y-1 min-w-0">
                <p className="font-semibold">
                  {csvValidation.isValid
                    ? 'Schema validated — all headers and custom field values match DEFAULT_CUSTOM_FIELDS.'
                    : `Sync blocked — ${csvValidation.issues.length} schema ${
                        csvValidation.issues.length === 1 ? 'issue' : 'issues'
                      } must be resolved:`}
                </p>
                {!csvValidation.isValid && (
                  <ul className="list-disc pl-4 space-y-0.5 text-[#DC2626] dark:text-rose-300">
                    {csvValidation.issues.slice(0, 5).map((issue, idx) => (
                      <li key={idx}>{issue.message}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>

          {parsedCsv.headers.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[#0F172A] dark:text-slate-100">
                  Header Mapping ({parsedCsv.headers.length} columns)
                </span>
                {columnMappings.some((m) => m === 'unmapped') && (
                  <button
                    type="button"
                    data-testid="contacts-csv-ai-map-btn"
                    disabled={aiMappingLoading}
                    onClick={async () => {
                      setAiMappingLoading(true);
                      setAiMappingError(null);
                      try {
                        const outcome = await submitAndPollAiJob<{
                          mappings?: Array<{ header: string; targetField: string }>;
                        }>({
                          endpoint: '/api/ai/csv-mapping',
                          body: {
                            entityType: 'contact',
                            headers: parsedCsv.headers,
                            sampleRows: parsedCsv.rows.slice(0, 3),
                            allowedFields: mappingOptions
                              .map((o) => o.value)
                              .filter((v) => v !== 'unmapped'),
                          },
                        });
                        const suggestions = outcome.result?.mappings || [];
                        const allowedSet = new Set(mappingOptions.map((o) => o.value));
                        setColumnMappings((prev) =>
                          parsedCsv.headers.map((h, i) => {
                            if (prev[i] && prev[i] !== 'unmapped') return prev[i];
                            const found = suggestions.find(
                              (s) => s.header.trim().toLowerCase() === h.trim().toLowerCase()
                            );
                            if (found && allowedSet.has(found.targetField as CsvColumnMapping)) {
                              return found.targetField as CsvColumnMapping;
                            }
                            return prev[i] || 'unmapped';
                          })
                        );
                      } catch (err) {
                        setAiMappingError(
                          err instanceof Error ? err.message : 'Unable to suggest column mappings.'
                        );
                      } finally {
                        setAiMappingLoading(false);
                      }
                    }}
                    className="h-7 px-2.5 text-[11px] font-medium rounded-[6px] border border-[#2563EB]/30 dark:border-blue-500/40 bg-blue-50 dark:bg-blue-950/50 text-[#1D4ED8] dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/50 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>{aiMappingLoading ? 'Suggesting…' : 'Suggest Mappings with Veylo AI'}</span>
                  </button>
                )}
              </div>
              {aiMappingError && (
                <p className="text-[11px] text-[#E11D48] dark:text-rose-400">{aiMappingError}</p>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {parsedCsv.headers.map((header, idx) => {
                  const mapped = columnMappings[idx] || 'unmapped';
                  const isUnmapped = mapped === 'unmapped';
                  return (
                    <div
                      key={`${header}_${idx}`}
                      className={`p-2.5 border rounded-xl space-y-1 ${
                        isUnmapped
                          ? 'border-[#FCA5A5]/60 dark:border-rose-800/70 bg-[#FEF2F2] dark:bg-rose-950/30'
                          : 'border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[#64748B] dark:text-slate-400 truncate">
                          CSV: <span className="text-[#0F172A] dark:text-slate-100">{header}</span>
                        </span>
                        {isUnmapped && (
                          <span className="text-[11px] font-semibold text-[#DC2626] dark:text-rose-400 shrink-0">
                            Unmapped
                          </span>
                        )}
                      </div>
                      <select
                        value={mapped}
                        aria-label={`Map header ${header}`}
                        onChange={(e) => {
                          const next = [...columnMappings];
                          next[idx] = e.target.value as CsvColumnMapping;
                          setColumnMappings(next);
                        }}
                        className={`studio-input w-full h-8 px-2 text-xs text-[#0F172A] dark:text-slate-100 dark:bg-[#161F30] dark:border-[#1E293B] ${
                          isUnmapped ? 'border-[#FCA5A5] dark:border-rose-700 text-[#DC2626] dark:text-rose-300' : ''
                        }`}
                      >
                        {mappingOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-5 text-xs text-[#334155] dark:text-slate-300">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={autoCreateCompanies}
                onChange={(e) => setAutoCreateCompanies(e.target.checked)}
                className="rounded border-[rgba(15,23,42,0.15)] dark:border-[#1E293B] accent-[#2563EB]"
              />
              <span>Auto-create missing Companies</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={skipExistingDuplicates}
                onChange={(e) => setSkipExistingDuplicates(e.target.checked)}
                className="rounded border-[rgba(15,23,42,0.15)] dark:border-[#1E293B] accent-[#2563EB]"
              />
              <span>Skip rows matching existing email or phone</span>
            </label>
          </div>

          {mappedPreviewRows.length > 0 && (
            <div className="border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-xl overflow-hidden bg-white dark:bg-[#0F1623]">
              <div className="px-3.5 py-2.5 bg-[#F4F7FA] dark:bg-[#161F30] border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex items-center justify-between text-xs text-[#64748B] dark:text-slate-400">
                <span className="font-medium text-[#0F172A] dark:text-slate-100">
                  Preview (showing {Math.min(5, mappedPreviewRows.length)} of{' '}
                  {mappedPreviewRows.length} rows)
                </span>
                <span className="font-mono tabular-nums">
                  {mappedPreviewRows.filter((r) => r.isDuplicate).length} duplicate matches
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] text-[#64748B] dark:text-slate-400">
                      <th className="py-2.5 px-3.5 font-medium">Name</th>
                      <th className="py-2.5 px-3.5 font-medium">Normalized Email</th>
                      <th className="py-2.5 px-3.5 font-medium">Phone</th>
                      <th className="py-2.5 px-3.5 font-medium">Company</th>
                      <th className="py-2.5 px-3.5 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[rgba(15,23,42,0.04)] dark:divide-[#1E293B]">
                    {mappedPreviewRows.slice(0, 5).map((r, i) => (
                      <tr key={i} className="hover:bg-[#F8FAFC] dark:hover:bg-[#161F30]/60">
                        <td className="py-2.5 px-3.5 font-medium text-[#0F172A] dark:text-slate-100">
                          {r.firstName} {r.lastName}
                          {r.jobTitle ? ` · ${r.jobTitle}` : ''}
                        </td>
                        <td className="py-2.5 px-3.5 text-[#64748B] dark:text-slate-400">{r.email}</td>
                        <td className="py-2.5 px-3.5 font-mono tabular-nums text-[#64748B] dark:text-slate-400">
                          {r.phone || '—'}
                        </td>
                        <td className="py-2.5 px-3.5 text-[#334155] dark:text-slate-300">
                          {r.companyName
                            ? `${r.companyName}${
                                r.matchedCompanyId
                                  ? ' (linked)'
                                  : autoCreateCompanies
                                    ? ' (new company)'
                                    : ''
                              }`
                            : '—'}
                        </td>
                        <td className="py-2.5 px-3.5">
                          {r.rowErrors.length > 0 ? (
                            <span className="text-[#DC2626] dark:text-rose-400 font-medium">· {r.rowErrors[0]}</span>
                          ) : r.isDuplicate ? (
                            <span className="text-amber-700 dark:text-amber-400 font-medium">· Duplicate</span>
                          ) : (
                            <span className="text-[#059669] dark:text-emerald-400 font-medium">· Valid</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {importProgress && importProgress.total > 0 && (
            <div className="space-y-1.5" data-testid="contact-csv-progress">
              <div className="h-2 w-full bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-[#2563EB] transition-all duration-150"
                  style={{
                    width: `${Math.min(100, Math.round((importProgress.processed / importProgress.total) * 100))}%`,
                  }}
                />
              </div>
              <p className="text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                Processed {importProgress.processed} / {importProgress.total} contacts
              </p>
            </div>
          )}

          {importStatus && (
            <p className="text-xs font-medium text-[#2563EB] dark:text-blue-400">{importStatus}</p>
          )}
        </div>

        <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] bg-[#F4F7FA] dark:bg-[#0F1623] flex justify-end gap-2.5">
          <button
            type="button"
            onClick={handleClose}
            className="studio-press h-9 px-4 text-xs font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] rounded-lg cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            data-testid="contact-csv-sync-button"
            disabled={importing || !csvValidation.isValid || candidateCount === 0}
            className="studio-press h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 disabled:cursor-not-allowed rounded-lg cursor-pointer"
          >
            {importing
              ? 'Importing Contacts...'
              : !csvValidation.isValid
                ? 'Resolve Schema Issues to Import'
                : `Import ${candidateCount} Contacts`}
          </button>
        </div>
      </form>
    </div>
  );
};
