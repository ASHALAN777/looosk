import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ShieldAlert, Sparkles, Upload, X } from 'lucide-react';
import type { BulkCompaniesJobPayload } from '../hooks/useBackgroundJobs';
import { CrmActions } from '../hooks/useCrmData';
import { submitAndPollAiJob } from '../lib/aiJobClient';
import { Company, CurrencyCode, CustomFieldDefinition } from '../types/crm';
import {
  CsvColumnMapping,
  getCsvMappingOptions,
  getSchemaCustomFields,
  guessCsvFieldMapping,
  parseRawCsvMatrix,
  validateCompanyCsvImport,
} from '../utils/csvImportSchema';
import { formatCurrency } from '../utils/formatters';

const SAMPLE_COMPANY_CSV = `Company Name,Website,Industry,Company Size,Annual Revenue,Phone,City,Country,Account Type,Notes
Cascade Solar Co,cascadesolar.io,Clean Energy,11-50,1850000,(206) 555-0188,Seattle,USA,Prospect,Interested in commercial fleet rollout
Redwood Logistics,redwoodlogistics.com,Supply Chain,51-200,7400000,(415) 555-0119,Oakland,USA,Partner,Regional freight partner`;

interface CompaniesCsvModalProps {
  companies: Company[];
  customFields?: CustomFieldDefinition[];
  currency: CurrencyCode;
  actions: CrmActions;
  onEnqueueBackgroundImport?: (
    payload: BulkCompaniesJobPayload,
    label: string
  ) => Promise<void>;
  onClose: () => void;
}

export const CompaniesCsvModal: React.FC<CompaniesCsvModalProps> = ({
  companies,
  customFields,
  currency,
  actions,
  onEnqueueBackgroundImport,
  onClose,
}) => {
  const [csvText, setCsvText] = useState(SAMPLE_COMPANY_CSV);
  const [columnMappings, setColumnMappings] = useState<CsvColumnMapping[]>([]);
  const [skipExistingDuplicates, setSkipExistingDuplicates] = useState(true);
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [aiMappingLoading, setAiMappingLoading] = useState(false);
  const [aiMappingError, setAiMappingError] = useState<string | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const handleClose = () => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    onClose();
  };

  useEffect(() => {
    return () => {
      if (closeTimerRef.current) window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  const schemaCustomFields = useMemo(
    () => getSchemaCustomFields('company', customFields),
    [customFields]
  );

  const mappingOptions = useMemo(
    () => getCsvMappingOptions('company', customFields),
    [customFields]
  );

  const parsedCsv = useMemo(() => parseRawCsvMatrix(csvText), [csvText]);

  useEffect(() => {
    setColumnMappings(
      parsedCsv.headers.map((h) => guessCsvFieldMapping(h, 'company', customFields))
    );
  }, [parsedCsv.headers.join('|'), customFields]);

  const existingNameSet = useMemo(
    () => new Set(companies.map((c) => c.name.trim().toLowerCase()).filter(Boolean)),
    [companies]
  );

  const existingDomainSet = useMemo(
    () =>
      new Set(
        companies
          .map((c) => c.domain.trim().toLowerCase().replace(/^https?:\/\//i, ''))
          .filter(Boolean)
      ),
    [companies]
  );

  const csvValidation = useMemo(
    () =>
      validateCompanyCsvImport(
        parsedCsv.headers,
        parsedCsv.rows,
        columnMappings,
        customFields
      ),
    [parsedCsv.headers, parsedCsv.rows, columnMappings, customFields]
  );

  const mappedPreviewRows = useMemo(() => {
    if (csvValidation.parsedRows.length === 0) return [];
    return csvValidation.parsedRows.slice(0, 2000).map((row) => {
      const isDuplicate =
        existingNameSet.has(row.name.trim().toLowerCase()) ||
        (Boolean(row.domain) && existingDomainSet.has(row.domain.trim().toLowerCase()));
      return {
        ...row,
        isDuplicate,
      };
    });
  }, [csvValidation.parsedRows, existingNameSet, existingDomainSet]);

  const candidateCount = skipExistingDuplicates
    ? mappedPreviewRows.filter((r) => !r.isDuplicate).length
    : mappedPreviewRows.length;

  const handleCsvFileUpload = (file: File | undefined) => {
    if (!file) return;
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
          'Resolve unmapped CSV headers or schema validation errors before syncing.'
      );
      return;
    }

    const candidates = skipExistingDuplicates
      ? mappedPreviewRows.filter((r) => !r.isDuplicate)
      : mappedPreviewRows;

    if (candidates.length === 0) {
      setImportStatus(
        'All rows match existing companies. Uncheck "Skip duplicate rows" to import anyway.'
      );
      return;
    }

    setImporting(true);
    setImportStatus(null);
    try {
      if (onEnqueueBackgroundImport) {
        const rowsToEnqueue = parsedCsv.rows.slice(0, 2000);
        await onEnqueueBackgroundImport(
          {
            headers: parsedCsv.headers,
            rows: rowsToEnqueue,
            mappings: columnMappings,
            customFields,
            existingCompanyNames: Array.from(existingNameSet),
            existingDomains: Array.from(existingDomainSet),
            skipExistingDuplicates,
          },
          `Import ${candidateCount} companies`
        );
        handleClose();
        return;
      }

      const payloadRows = candidates.map((r) => ({
        name: r.name,
        domain: r.domain,
        industry: r.industry,
        size: r.size,
        annualRevenue: r.annualRevenue,
        phone: r.phone,
        city: r.city,
        country: r.country,
        accountType: r.accountType,
        notes: r.notes,
        customValues: r.customValues,
      }));

      const count = await actions.importCompaniesBulk(payloadRows);
      const skipped = mappedPreviewRows.length - candidates.length;
      setImportStatus(
        skipped > 0
          ? `Synced ${count} companies (${skipped} existing duplicates skipped).`
          : `Synced ${count} companies cleanly.`
      );
      closeTimerRef.current = window.setTimeout(() => {
        handleClose();
      }, 900);
    } catch (err) {
      setImportStatus(err instanceof Error ? err.message : 'Company import failed.');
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
        onSubmit={handleImportSubmit}
        className="studio-modal studio-animate-in relative z-10 w-full max-w-4xl mx-4 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
      >
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display truncate">
              Company CSV Schema Validator &amp; Importer
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Validates headers and custom fields against DEFAULT_CUSTOM_FIELDS ({schemaCustomFields.length} company custom{' '}
              {schemaCustomFields.length === 1 ? 'field' : 'fields'}) before syncing.
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close company CSV importer"
            className="studio-press p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5 bg-slate-50 dark:bg-slate-950/60">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="studio-press h-8 px-3 text-xs font-medium text-[#334155] bg-white border border-[rgba(15,23,42,0.08)] hover:bg-[#F4F7FA] rounded-lg inline-flex items-center gap-1.5 cursor-pointer">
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
              onClick={() => setCsvText(SAMPLE_COMPANY_CSV)}
              className="studio-press text-xs font-medium text-[#2563EB] hover:underline cursor-pointer"
            >
              Reset to sample Company CSV
            </button>
          </div>

          <textarea
            rows={4}
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            data-testid="company-csv-textarea"
            placeholder="Paste Company CSV text here..."
            className="studio-input w-full p-3 text-xs font-mono text-[#0F172A]"
          />

          <div
            data-testid="company-csv-validation-banner"
            className={`p-3.5 rounded-xl border text-xs ${
              csvValidation.isValid
                ? 'bg-[#ECFDF5] border-[#A7F3D0] text-[#065F46]'
                : 'bg-[#FEF2F2] border-[#FCA5A5]/40 text-[#DC2626]'
            }`}
          >
            <div className="flex items-start gap-2.5">
              {csvValidation.isValid ? (
                <CheckCircle2 className="w-4 h-4 text-[#059669] shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5" />
              )}
              <div className="space-y-1 min-w-0">
                <p className="font-semibold">
                  {csvValidation.isValid
                    ? 'Schema validated — all headers and Company fields match DEFAULT_CUSTOM_FIELDS.'
                    : `Sync blocked — ${csvValidation.issues.length} schema ${
                        csvValidation.issues.length === 1 ? 'issue' : 'issues'
                      } must be resolved:`}
                </p>
                {!csvValidation.isValid && (
                  <ul className="list-disc pl-4 space-y-0.5 text-[#DC2626]">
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
              <span className="text-xs font-semibold text-[#0F172A] block">
                Header Mapping ({parsedCsv.headers.length} columns)
              </span>
                {columnMappings.some((m) => m === 'unmapped') && (
                  <button
                    type="button"
                    data-testid="companies-csv-ai-map-btn"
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
                            entityType: 'company',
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
                    className="h-7 px-2.5 text-[11px] font-medium rounded-[6px] border border-[#2563EB]/30 bg-blue-50 text-[#1D4ED8] hover:bg-blue-100 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 mb-2"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>{aiMappingLoading ? 'Suggesting…' : 'Suggest Mappings with Veylo AI'}</span>
                  </button>
                )}
                {aiMappingError && (
                  <p className="text-[11px] text-[#E11D48] mb-2">{aiMappingError}</p>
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
                          ? 'border-[#FCA5A5]/60 bg-[#FEF2F2]'
                          : 'border-[rgba(15,23,42,0.08)] bg-white'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[#64748B] truncate">
                          CSV: <span className="text-[#0F172A]">{header}</span>
                        </span>
                        {isUnmapped && (
                          <span className="text-[11px] font-semibold text-[#DC2626] shrink-0">
                            Unmapped
                          </span>
                        )}
                      </div>
                      <select
                        value={mapped}
                        aria-label={`Map company header ${header}`}
                        onChange={(e) => {
                          const next = [...columnMappings];
                          next[idx] = e.target.value as CsvColumnMapping;
                          setColumnMappings(next);
                        }}
                        className={`studio-input w-full h-8 px-2 text-xs text-[#0F172A] ${
                          isUnmapped ? 'border-[#FCA5A5] text-[#DC2626]' : ''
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

          <div className="flex flex-wrap items-center gap-5 text-xs text-[#334155]">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={skipExistingDuplicates}
                onChange={(e) => setSkipExistingDuplicates(e.target.checked)}
                className="rounded border-[rgba(15,23,42,0.15)] accent-[#2563EB]"
              />
              <span>Skip rows matching existing Company Name or Domain</span>
            </label>
          </div>

          {mappedPreviewRows.length > 0 && (
            <div className="border border-[rgba(15,23,42,0.08)] rounded-xl overflow-hidden bg-white">
              <div className="px-3.5 py-2.5 bg-[#F4F7FA] border-b border-[rgba(15,23,42,0.08)] flex items-center justify-between text-xs text-[#64748B]">
                <span className="font-medium text-[#0F172A]">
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
                    <tr className="border-b border-[rgba(15,23,42,0.06)] text-[#64748B]">
                      <th className="py-2.5 px-3.5 font-medium">Company</th>
                      <th className="py-2.5 px-3.5 font-medium">Industry &amp; Size</th>
                      <th className="py-2.5 px-3.5 text-right font-medium">Annual Revenue</th>
                      <th className="py-2.5 px-3.5 font-medium">Type</th>
                      <th className="py-2.5 px-3.5 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[rgba(15,23,42,0.04)]">
                    {mappedPreviewRows.slice(0, 5).map((r, i) => (
                      <tr key={i} className="hover:bg-[#F8FAFC]">
                        <td className="py-2.5 px-3.5 font-medium text-[#0F172A]">
                          {r.name}
                          {r.domain ? ` · ${r.domain}` : ''}
                        </td>
                        <td className="py-2.5 px-3.5 text-[#64748B]">
                          {r.industry} · {r.size}
                        </td>
                        <td className="py-2.5 px-3.5 text-right font-mono tabular-nums text-[#0F172A]">
                          {formatCurrency(r.annualRevenue, currency)}
                        </td>
                        <td className="py-2.5 px-3.5 text-[#334155]">{r.accountType}</td>
                        <td className="py-2.5 px-3.5">
                          {r.rowErrors.length > 0 ? (
                            <span className="text-[#DC2626] font-medium">· {r.rowErrors[0]}</span>
                          ) : r.isDuplicate ? (
                            <span className="text-amber-700 font-medium">· Duplicate</span>
                          ) : (
                            <span className="text-[#059669] font-medium">· Valid</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {importStatus && (
            <p className="text-xs font-medium text-[#2563EB]">{importStatus}</p>
          )}
        </div>

        <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-[rgba(15,23,42,0.08)] bg-[#F4F7FA] flex justify-end gap-2.5">
          <button
            type="button"
            onClick={handleClose}
            className="studio-press h-9 px-4 text-xs font-medium text-[#334155] bg-white border border-[rgba(15,23,42,0.08)] hover:bg-[#F4F7FA] rounded-lg cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            data-testid="company-csv-sync-button"
            disabled={importing || !csvValidation.isValid || candidateCount === 0}
            className="studio-press h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 disabled:cursor-not-allowed rounded-lg cursor-pointer"
          >
            {importing
              ? 'Syncing Companies...'
              : !csvValidation.isValid
                ? 'Resolve Schema Issues to Sync'
                : `Sync ${candidateCount} Companies`}
          </button>
        </div>
      </form>
    </div>
  );
};
