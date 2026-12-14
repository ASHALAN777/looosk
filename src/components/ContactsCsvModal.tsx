import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ShieldAlert, Upload, X } from 'lucide-react';
import type { BulkContactsJobPayload } from '../hooks/useBackgroundJobs';
import { CrmActions } from '../hooks/useCrmData';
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

const SAMPLE_MESSY_CSV = `Full Name,Email Address,Cell #,Org,Role,Lead Origin,Preferred Contact Channel,Notes
"Maya Lin-O'Connor", MAYA.LIN@HARBORROASTERS.COM ,"(206) 555-0144",Harbor Roasters,VP Operations,Referral,Email,"Wants wholesale portal quote"
Jordan Ellis,jordan@metroprint.co,555.019.8822,Metro Print Co,Owner,Cold Outreach,Phone,Met at local Chamber mixer
Priya Nair,priya@ridgewayclinic.org,+1 415 555 0172,Ridgeway Clinic,Practice Manager,Inbound Form,WhatsApp,Requested demo next week`;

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
  onEnqueueBackgroundImport?: (
    payload: BulkContactsJobPayload,
    label: string
  ) => Promise<void>;
  onClose: () => void;
}

export const ContactsCsvModal: React.FC<ContactsCsvModalProps> = ({
  contacts,
  companies,
  customFields,
  actions,
  onEnqueueBackgroundImport,
  onClose,
}) => {
  const [csvText, setCsvText] = useState(SAMPLE_MESSY_CSV);
  const [columnMappings, setColumnMappings] = useState<CsvColumnMapping[]>([]);
  const [autoCreateCompanies, setAutoCreateCompanies] = useState(true);
  const [skipExistingDuplicates, setSkipExistingDuplicates] = useState(true);
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState<string | null>(null);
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
        'All rows match existing contacts. Uncheck "Skip duplicate rows" to import anyway.'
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
            existingEmails: Array.from(existingEmailSet),
            existingPhoneKeys: Array.from(existingPhoneSet),
            existingCompanyNames: companies.map((c) => c.name),
            skipExistingDuplicates,
            autoCreateCompanies,
          },
          `Import ${candidateCount} contacts`
        );
        handleClose();
        return;
      }

      const companyIdByName = new Map<string, string>();
      companies.forEach((c) => companyIdByName.set(c.name.toLowerCase(), c.id));

      if (autoCreateCompanies) {
        for (const row of candidates) {
          const name = row.companyName.trim();
          if (name && !companyIdByName.has(name.toLowerCase())) {
            const createdId = await actions.createCompany({
              name,
              domain: '',
              industry: 'General',
              size: '1-10',
              annualRevenue: 0,
              phone: row.phone,
              city: '',
              country: '',
              accountType: 'Prospect',
              notes: 'Auto-created from CSV contact import.',
              customValues: {},
            });
            companyIdByName.set(name.toLowerCase(), createdId);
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

      const count = await actions.importContactsBulk(payloadRows);
      const skipped = mappedPreviewRows.length - candidates.length;
      setImportStatus(
        skipped > 0
          ? `Synced ${count} contacts (${skipped} existing duplicates skipped).`
          : `Synced ${count} contacts cleanly.`
      );
      closeTimerRef.current = window.setTimeout(() => {
        handleClose();
      }, 900);
    } catch (err) {
      setImportStatus(err instanceof Error ? err.message : 'Import failed.');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-hidden">
      <div
        className="fixed inset-0 bg-slate-900/45"
        onClick={handleClose}
        aria-hidden="true"
      />
      <form
        onSubmit={handleImportSubmit}
        className="relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-4xl bg-white border border-slate-200 rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
      >
        <div className="shrink-0 px-5 sm:px-6 py-4 border-b border-slate-200 bg-white flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-slate-900 font-display truncate">
              Contact CSV Schema Validator &amp; Importer
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Validates headers and custom field values against DEFAULT_CUSTOM_FIELDS ({schemaCustomFields.length} custom schema{' '}
              {schemaCustomFields.length === 1 ? 'field' : 'fields'}) before syncing.
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close contact CSV importer"
            className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg shrink-0 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-5 sm:p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="h-8 px-3 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-200 hover:bg-slate-100 rounded-lg inline-flex items-center gap-1.5 cursor-pointer">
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
              className="text-xs font-medium text-blue-600 hover:underline cursor-pointer"
            >
              Reset to sample CSV
            </button>
          </div>

          <textarea
            rows={4}
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            data-testid="contact-csv-textarea"
            placeholder="Paste CSV text here..."
            className="w-full p-3 text-xs font-mono border border-slate-200 rounded-lg focus:outline-none focus:border-blue-600"
          />

          <div
            data-testid="contact-csv-validation-banner"
            className={`p-3.5 rounded-lg border text-xs ${
              csvValidation.isValid
                ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
                : 'bg-red-50 border-red-200 text-red-900'
            }`}
          >
            <div className="flex items-start gap-2.5">
              {csvValidation.isValid ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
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
                  <ul className="list-disc pl-4 space-y-0.5 text-red-800">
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
              <span className="text-xs font-semibold text-slate-700 block">
                Header Mapping ({parsedCsv.headers.length} columns)
              </span>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {parsedCsv.headers.map((header, idx) => {
                  const mapped = columnMappings[idx] || 'unmapped';
                  const isUnmapped = mapped === 'unmapped';
                  return (
                    <div
                      key={`${header}_${idx}`}
                      className={`p-2.5 border rounded-lg space-y-1 ${
                        isUnmapped
                          ? 'border-red-300 bg-red-50/60'
                          : 'border-slate-200 bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-slate-600 truncate">
                          CSV: <span className="text-slate-900">{header}</span>
                        </span>
                        {isUnmapped && (
                          <span className="text-[11px] font-semibold text-red-700 shrink-0">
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
                        className={`w-full h-8 px-2 text-xs bg-white border rounded-md ${
                          isUnmapped ? 'border-red-300 text-red-900' : 'border-slate-200'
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

          <div className="flex flex-wrap items-center gap-5 text-xs text-slate-700">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={autoCreateCompanies}
                onChange={(e) => setAutoCreateCompanies(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span>Auto-create missing Companies</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={skipExistingDuplicates}
                onChange={(e) => setSkipExistingDuplicates(e.target.checked)}
                className="rounded border-slate-300"
              />
              <span>Skip rows matching existing email or phone</span>
            </label>
          </div>

          {mappedPreviewRows.length > 0 && (
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs text-slate-600">
                <span className="font-medium text-slate-800">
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
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 px-3">Name</th>
                      <th className="py-2 px-3">Normalized Email</th>
                      <th className="py-2 px-3">Phone</th>
                      <th className="py-2 px-3">Company</th>
                      <th className="py-2 px-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {mappedPreviewRows.slice(0, 5).map((r, i) => (
                      <tr key={i}>
                        <td className="py-2 px-3 font-medium text-slate-900">
                          {r.firstName} {r.lastName}
                          {r.jobTitle ? ` · ${r.jobTitle}` : ''}
                        </td>
                        <td className="py-2 px-3 text-slate-600">{r.email}</td>
                        <td className="py-2 px-3 font-mono tabular-nums text-slate-600">
                          {r.phone || '—'}
                        </td>
                        <td className="py-2 px-3 text-slate-700">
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
                        <td className="py-2 px-3">
                          {r.rowErrors.length > 0 ? (
                            <span className="text-red-700 font-medium">{r.rowErrors[0]}</span>
                          ) : r.isDuplicate ? (
                            <span className="text-amber-700 font-medium">Duplicate</span>
                          ) : (
                            <span className="text-emerald-700 font-medium">Valid</span>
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
            <p className="text-xs font-medium text-blue-700">{importStatus}</p>
          )}
        </div>

        <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-slate-200 bg-slate-50 flex justify-end gap-2.5">
          <button
            type="button"
            onClick={handleClose}
            className="h-9 px-4 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            data-testid="contact-csv-sync-button"
            disabled={importing || !csvValidation.isValid || candidateCount === 0}
            className="h-9 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg cursor-pointer"
          >
            {importing
              ? 'Syncing Contacts...'
              : !csvValidation.isValid
                ? 'Resolve Schema Issues to Sync'
                : `Sync ${candidateCount} Contacts`}
          </button>
        </div>
      </form>
    </div>
  );
};
