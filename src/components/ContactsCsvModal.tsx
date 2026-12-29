import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, RotateCcw, ShieldAlert, Sparkles, Upload, X } from 'lucide-react';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import type { CrmActions } from '../hooks/useCrmData';
import { submitAndPollAiJob } from '../lib/aiJobClient';
import { persistFileToByosBeforeSuccess } from '../lib/byosUniversalPersistence';
import { Company, Contact, CustomFieldDefinition } from '../types/crm';
import {
  CsvColumnMapping,
  extractPhoneMatchKey,
  getCsvMappingOptions,
  getSchemaCustomFields,
  guessCsvFieldMapping,
  isPlaceholderContactEmail,
  normalizeCompanyNameKey,
  normalizeContactEmail,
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

async function computeStableCsvCorrelationId(fileName: string, content: string): Promise<string> {
  const material = `${fileName.trim().toLowerCase()}::${content.length}::${content}`;
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const encoded = new TextEncoder().encode(material);
      const digest = await crypto.subtle.digest('SHA-256', encoded);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return `csv_${hex.slice(0, 16)}`;
    }
  } catch {
    // Fallback below if SubtleCrypto is unavailable in a non-secure test environment
  }
  let hash = 2166136261;
  for (let i = 0; i < material.length; i += 1) {
    hash ^= material.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `csv_${(hash >>> 0).toString(16).padStart(8, '0')}_${content.length.toString(16)}`;
}

function makeStableRowIdempotencyKey(importId: string, rowNumber: number): string {
  return `imp_ct_${importId}_r${rowNumber}`;
}

type RowOutcomeStatus =
  | 'imported'
  | 'duplicate_skipped'
  | 'validation_rejected'
  | 'permission_denied'
  | 'conflict'
  | 'database_failure'
  | 'pending_retry';

interface ImportRowReport {
  rowNumber: number;
  idempotencyKey: string;
  outcome: RowOutcomeStatus;
  error?: string;
}

interface PendingImportRowPayload {
  rowNumber: number;
  idempotencyKey: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  jobTitle: string;
  companyName: string;
  lifecycleStage: Contact['lifecycleStage'];
  leadStatus: string;
  leadScore: number;
  source: string;
  tags: string[];
  notes: string;
  lastContactedAt: string;
  customValues: Record<string, string>;
}

interface ImportSummaryCounts {
  total: number;
  imported: number;
  duplicateSkipped: number;
  validationRejected: number;
  permissionDenied: number;
  conflict: number;
  databaseFailure: number;
  pendingRetry: number;
  companiesCreated: number;
  companiesReused: number;
  durationMs: number;
  httpRequests: number;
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
  const [importProgress, setImportProgress] = useState<{
    confirmed: number;
    total: number;
    batch: number;
    totalBatches: number;
  } | null>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [importSummary, setImportSummary] = useState<ImportSummaryCounts | null>(null);
  const [rowReports, setRowReports] = useState<ImportRowReport[]>([]);
  const [retryQueue, setRetryQueue] = useState<{
    importId: string;
    rows: PendingImportRowPayload[];
  } | null>(null);
  const [companyPermWarning, setCompanyPermWarning] = useState(false);
  const [aiMappingLoading, setAiMappingLoading] = useState(false);
  const [aiMappingError, setAiMappingError] = useState<string | null>(null);
  const [uploadedFile, setUploadedFile] = useState<File | null>(null);

  const importingRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const dialogRef = useRef<HTMLFormElement | null>(null);

  const handleClose = () => {
    if (importingRef.current) return;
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
      if (!isPlaceholderContactEmail(c.email)) set.add(normalizeContactEmail(c.email));
    }
    return set;
  }, [contacts]);

  const existingPhoneSet = useMemo(() => {
    const set = new Set<string>();
    for (const c of contacts) {
      const pk = extractPhoneMatchKey(c.phone);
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
    const companyByNorm = new Map<string, string>();
    for (const c of companies) {
      const norm = normalizeCompanyNameKey(c.name);
      if (norm && !companyByNorm.has(norm)) companyByNorm.set(norm, c.id);
    }
    const seenCsvEmails = new Set<string>();
    const seenCsvPhones = new Set<string>();

    return csvValidation.parsedRows.slice(0, 5000).map((row) => {
      const normCo = normalizeCompanyNameKey(row.companyName);
      const matchedCompanyId = normCo ? companyByNorm.get(normCo) || '' : '';
      const normEmail = normalizeContactEmail(row.email);
      const hasRealEmail = !isPlaceholderContactEmail(normEmail);
      const pk = extractPhoneMatchKey(row.phone);
      const matchesExisting =
        (hasRealEmail && existingEmailSet.has(normEmail)) ||
        (Boolean(pk) && existingPhoneSet.has(pk));
      const matchesEarlierCsvRow =
        (hasRealEmail && seenCsvEmails.has(normEmail)) ||
        (Boolean(pk) && seenCsvPhones.has(pk));
      if (row.rowErrors.length === 0) {
        if (hasRealEmail) seenCsvEmails.add(normEmail);
        if (pk) seenCsvPhones.add(pk);
      }

      return {
        ...row,
        matchedCompanyId,
        isDuplicate: matchesExisting || matchesEarlierCsvRow,
        duplicateSource: matchesExisting ? 'workspace' : matchesEarlierCsvRow ? 'csv' : null,
      };
    });
  }, [csvValidation.parsedRows, companies, existingEmailSet, existingPhoneSet]);

  const previewStats = useMemo(() => {
    let invalid = 0;
    let duplicates = 0;
    let valid = 0;
    for (const r of mappedPreviewRows) {
      if (r.rowErrors.length > 0) {
        invalid += 1;
      } else if (r.isDuplicate) {
        duplicates += 1;
      } else {
        valid += 1;
      }
    }
    const candidates = skipExistingDuplicates
      ? mappedPreviewRows.filter((r) => r.rowErrors.length === 0 && !r.isDuplicate)
      : mappedPreviewRows.filter((r) => r.rowErrors.length === 0);
    return {
      total: mappedPreviewRows.length,
      valid,
      duplicates,
      invalid,
      candidateCount: candidates.length,
    };
  }, [mappedPreviewRows, skipExistingDuplicates]);

  const handleCsvFileUpload = (file: File | undefined) => {
    if (!file) return;
    setUploadedFile(file);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCsvText(reader.result);
        setImportStatus(null);
        setImportSummary(null);
        setRowReports([]);
        setRetryQueue(null);
        setCompanyPermWarning(false);
      }
      reader.onload = null;
    };
    reader.readAsText(file);
  };

  const executeBatches = async (
    importId: string,
    payloadRows: PendingImportRowPayload[],
    initialReports: ImportRowReport[],
    initialSkippedCount: number,
    initialInvalidCount: number,
    totalCsvRows: number,
    sourceFileNote?: string
  ) => {
    const startedAt = performance.now();
    const totalBatches = Math.max(1, Math.ceil(payloadRows.length / CSV_IMPORT_CHUNK_SIZE));
    setImportProgress({ confirmed: 0, total: payloadRows.length, batch: 0, totalBatches });
    setImportStatus(`Starting import of ${payloadRows.length} rows in ${totalBatches} batch(es)...`);

    const agg: ImportSummaryCounts = {
      total: totalCsvRows,
      imported: 0,
      duplicateSkipped: initialSkippedCount,
      validationRejected: initialInvalidCount,
      permissionDenied: 0,
      conflict: 0,
      databaseFailure: 0,
      pendingRetry: 0,
      companiesCreated: 0,
      companiesReused: 0,
      durationMs: 0,
      httpRequests: 0,
    };
    const nextReports: ImportRowReport[] = [...initialReports];
    const nextRetryRows: PendingImportRowPayload[] = [];
    let sawCompanyPermDenied = false;

    for (let i = 0; i < payloadRows.length; i += CSV_IMPORT_CHUNK_SIZE) {
      const batchIndex = Math.floor(i / CSV_IMPORT_CHUNK_SIZE);
      const chunk = payloadRows.slice(i, i + CSV_IMPORT_CHUNK_SIZE);
      agg.httpRequests += 1;

      try {
        if (actions.importContactsCsvBatch) {
          const res = await actions.importContactsCsvBatch({
            importId,
            batchIndex,
            autoCreateCompanies,
            skipExistingDuplicates,
            rows: chunk,
          });
          if (res.companyPermissionDenied) sawCompanyPermDenied = true;
          agg.imported += res.counts.imported;
          agg.duplicateSkipped += res.counts.duplicateSkipped;
          agg.validationRejected += res.counts.validationRejected;
          agg.permissionDenied += res.counts.permissionDenied;
          agg.conflict += res.counts.conflict;
          agg.databaseFailure += res.counts.databaseFailure;
          agg.pendingRetry += res.counts.pendingRetry;
          agg.companiesCreated += res.counts.companiesCreated;
          agg.companiesReused += res.counts.companiesReused;

          for (const item of res.results) {
            if (item.outcome !== 'imported') {
              nextReports.push({
                rowNumber: item.rowNumber,
                idempotencyKey: item.idempotencyKey,
                outcome: item.outcome,
                error: item.error,
              });
            }
            if (item.outcome === 'pending_retry' || item.outcome === 'database_failure') {
              const orig = chunk.find((r) => r.idempotencyKey === item.idempotencyKey);
              if (orig) nextRetryRows.push(orig);
            }
          }
        } else {
          // Fallback for minimal test stubs that omit importContactsCsvBatch
          const committed = await actions.importContactsBulk(
            chunk.map((r) => ({
              firstName: r.firstName,
              lastName: r.lastName,
              email: r.email,
              phone: r.phone,
              jobTitle: r.jobTitle,
              companyId: '',
              companyName: r.companyName,
              lifecycleStage: r.lifecycleStage,
              leadStatus: r.leadStatus as Contact['leadStatus'],
              leadScore: r.leadScore,
              source: r.source as Contact['source'],
              tags: r.tags,
              notes: r.notes,
              lastContactedAt: r.lastContactedAt,
              customValues: r.customValues,
            }))
          );
          agg.imported += committed;
        }

        const confirmedSoFar = Math.min(payloadRows.length, i + chunk.length);
        setImportProgress({
          confirmed: confirmedSoFar,
          total: payloadRows.length,
          batch: batchIndex + 1,
          totalBatches,
        });
        setImportStatus(
          `Confirmed batch ${batchIndex + 1} of ${totalBatches} (${confirmedSoFar} of ${payloadRows.length} rows processed).`
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Network or database error during import.';
        const status = (err as { status?: number })?.status;
        const retryable = (err as { retryable?: boolean })?.retryable ?? (!status || status >= 500 || status === 429 || status === 408);
        const failOutcome: RowOutcomeStatus = retryable ? 'pending_retry' : 'database_failure';
        for (const r of chunk) {
          if (failOutcome === 'pending_retry') agg.pendingRetry += 1;
          else agg.databaseFailure += 1;
          nextReports.push({
            rowNumber: r.rowNumber,
            idempotencyKey: r.idempotencyKey,
            outcome: failOutcome,
            error: message,
          });
          if (retryable) nextRetryRows.push(r);
        }
        setImportStatus(`Batch ${batchIndex + 1} failed (${message}). Earlier committed batches are preserved.`);
      }

      if (i + CSV_IMPORT_CHUNK_SIZE < payloadRows.length) {
        await yieldToBrowserFrame();
      }
    }

    agg.durationMs = Math.round(performance.now() - startedAt);
    setCompanyPermWarning(sawCompanyPermDenied);
    setImportSummary(agg);
    setRowReports(nextReports);
    setRetryQueue(nextRetryRows.length > 0 ? { importId, rows: nextRetryRows } : null);

    const summaryText = `Imported ${agg.imported} contacts (${agg.companiesCreated} new companies, ${agg.companiesReused} reused, ${agg.duplicateSkipped} duplicates skipped, ${agg.validationRejected} invalid${agg.permissionDenied ? `, ${agg.permissionDenied} denied` : ''}${agg.conflict ? `, ${agg.conflict} conflicts` : ''}${agg.pendingRetry + agg.databaseFailure ? `, ${agg.pendingRetry + agg.databaseFailure} failed/pending` : ''}) in ${(agg.durationMs / 1000).toFixed(2)}s across ${agg.httpRequests} request(s).`;
    setImportStatus(`${summaryText}${sourceFileNote || ''}`);

    if (
      agg.imported > 0 &&
      agg.pendingRetry === 0 &&
      agg.databaseFailure === 0 &&
      agg.conflict === 0 &&
      agg.permissionDenied === 0 &&
      agg.validationRejected === 0
    ) {
      closeTimerRef.current = window.setTimeout(() => {
        handleClose();
      }, 1400);
    }
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (importingRef.current) return;
    if (csvValidation.hasSchemaErrors || parsedCsv.rows.length === 0) {
      setImportStatus(
        csvValidation.issues[0]?.message ||
          'Resolve unmapped CSV headers or schema errors before importing.'
      );
      return;
    }

    const invalidRows = mappedPreviewRows.filter((r) => r.rowErrors.length > 0);
    const validCandidates = skipExistingDuplicates
      ? mappedPreviewRows.filter((r) => r.rowErrors.length === 0 && !r.isDuplicate)
      : mappedPreviewRows.filter((r) => r.rowErrors.length === 0);

    if (validCandidates.length === 0) {
      setImportStatus(
        invalidRows.length > 0
          ? `No valid rows to import (${invalidRows.length} invalid row(s) found).`
          : 'All rows match existing contacts or duplicates inside this CSV.'
      );
      return;
    }

    importingRef.current = true;
    setImporting(true);
    setImportSummary(null);
    setRowReports([]);
    setRetryQueue(null);
    setCompanyPermWarning(false);

    try {
      const sourceCsvFile =
        uploadedFile ||
        new File([csvText], `contacts-import-${todayISO()}.csv`, {
          type: 'text/csv',
        });
      const sourceCsvContent = uploadedFile ? await uploadedFile.text().catch(() => csvText) : csvText;
      const importId = await computeStableCsvCorrelationId(sourceCsvFile.name, sourceCsvContent);
      const uploadOperationId = `op_ct_${importId}`;
      const persistResult = await persistFileToByosBeforeSuccess({
        file: sourceCsvFile,
        sourceCategory: 'csv_import',
        operationId: uploadOperationId,
        uploadAttachment: actions.uploadAttachment,
      });
      const fileNote = persistResult.persisted
        ? ` Original CSV saved to Files${persistResult.link?.externalId ? ' (canonical Drive ID recorded)' : ''}.`
        : ' Original CSV was not archived to cloud storage (no storage provider connected).';

      const today = todayISO();
      const payloadRows: PendingImportRowPayload[] = validCandidates.map((r) => ({
        rowNumber: r.rowNumber,
        idempotencyKey: makeStableRowIdempotencyKey(importId, r.rowNumber),
        firstName: r.firstName,
        lastName: r.lastName,
        email: r.email,
        phone: r.phone,
        jobTitle: r.jobTitle,
        companyName: r.companyName,
        lifecycleStage: r.lifecycleStage,
        leadStatus: 'New',
        leadScore: 35,
        source: r.source,
        tags: ['CSV Import'],
        notes: r.notes,
        lastContactedAt: today,
        customValues: r.customValues,
      }));

      const initialReports: ImportRowReport[] = invalidRows.map((r) => ({
        rowNumber: r.rowNumber,
        idempotencyKey: `invalid_r${r.rowNumber}`,
        outcome: 'validation_rejected',
        error: r.rowErrors[0] || 'Invalid row value.',
      }));
      const preSkipped = skipExistingDuplicates
        ? mappedPreviewRows.filter((r) => r.rowErrors.length === 0 && r.isDuplicate).length
        : 0;
      if (preSkipped > 0) {
        for (const r of mappedPreviewRows) {
          if (r.rowErrors.length === 0 && r.isDuplicate) {
            initialReports.push({
              rowNumber: r.rowNumber,
              idempotencyKey: `dup_r${r.rowNumber}`,
              outcome: 'duplicate_skipped',
              error:
                r.duplicateSource === 'csv'
                  ? 'Duplicate email or phone in this CSV.'
                  : 'Matches an existing contact in this workspace.',
            });
          }
        }
      }

      await executeBatches(
        importId,
        payloadRows,
        initialReports,
        preSkipped,
        invalidRows.length,
        mappedPreviewRows.length,
        fileNote
      );
    } catch (err) {
      setImportStatus(err instanceof Error ? err.message : 'Import failed.');
    } finally {
      importingRef.current = false;
      setImporting(false);
    }
  };

  const handleRetryPending = async () => {
    if (!retryQueue || retryQueue.rows.length === 0 || importingRef.current) return;
    importingRef.current = true;
    setImporting(true);
    try {
      const preservedReports = rowReports.filter(
        (r) => r.outcome !== 'pending_retry' && r.outcome !== 'database_failure'
      );
      await executeBatches(
        retryQueue.importId,
        retryQueue.rows,
        preservedReports,
        0,
        0,
        retryQueue.rows.length,
        ' (Retry reused original idempotency keys.)'
      );
    } finally {
      importingRef.current = false;
      setImporting(false);
    }
  };

  const failedDetailRows = rowReports.filter((r) => r.outcome !== 'duplicate_skipped').slice(0, 50);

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
              Bulk-resolves companies &amp; duplicate contacts in PostgreSQL ({schemaCustomFields.length} custom schema{' '}
              {schemaCustomFields.length === 1 ? 'field' : 'fields'}) using bounded batches.
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close contact CSV importer"
            disabled={importing}
            className="studio-press p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg shrink-0 cursor-pointer disabled:opacity-40"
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
                disabled={importing}
                onChange={(e) => handleCsvFileUpload(e.target.files?.[0])}
              />
            </label>
            <button
              type="button"
              disabled={importing}
              onClick={() => {
                setCsvText(SAMPLE_MESSY_CSV);
                setImportSummary(null);
                setRowReports([]);
                setRetryQueue(null);
                setImportStatus(null);
              }}
              className="studio-press text-xs font-medium text-[#2563EB] dark:text-blue-400 hover:underline cursor-pointer disabled:opacity-50"
            >
              Reset to sample CSV
            </button>
          </div>

          <textarea
            rows={4}
            aria-label="Contact CSV text"
            value={csvText}
            disabled={importing}
            onChange={(e) => setCsvText(e.target.value)}
            data-testid="contact-csv-textarea"
            placeholder="Paste CSV text here..."
            className="studio-input w-full p-3 text-xs font-mono text-[#0F172A] dark:text-slate-100 dark:bg-[#161F30] dark:border-[#1E293B] dark:placeholder:text-slate-500"
          />

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
            <div className="p-2.5 rounded-xl bg-white dark:bg-[#0F1623] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">Total rows</p>
              <p className="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-slate-100">{previewStats.total}</p>
            </div>
            <div className="p-2.5 rounded-xl bg-white dark:bg-[#0F1623] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">Valid new</p>
              <p className="text-sm font-semibold font-mono tabular-nums text-emerald-600 dark:text-emerald-400">{previewStats.valid}</p>
            </div>
            <div className="p-2.5 rounded-xl bg-white dark:bg-[#0F1623] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">Duplicates</p>
              <p className="text-sm font-semibold font-mono tabular-nums text-amber-600 dark:text-amber-400">{previewStats.duplicates}</p>
            </div>
            <div className="p-2.5 rounded-xl bg-white dark:bg-[#0F1623] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]">
              <p className="text-[11px] text-slate-500 dark:text-slate-400">Invalid rows</p>
              <p className="text-sm font-semibold font-mono tabular-nums text-rose-600 dark:text-rose-400">{previewStats.invalid}</p>
            </div>
          </div>

          <div
            data-testid="contact-csv-validation-banner"
            className={`p-3.5 rounded-xl border text-xs ${
              !csvValidation.hasSchemaErrors && previewStats.invalid === 0
                ? 'bg-[#ECFDF5] dark:bg-emerald-950/40 border-[#A7F3D0] dark:border-emerald-800/60 text-[#065F46] dark:text-emerald-300'
                : !csvValidation.hasSchemaErrors && previewStats.candidateCount > 0
                  ? 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800/60 text-amber-900 dark:text-amber-200'
                  : 'bg-[#FEF2F2] dark:bg-rose-950/40 border-[#FCA5A5]/40 dark:border-rose-800/60 text-[#DC2626] dark:text-rose-300'
            }`}
          >
            <div className="flex items-start gap-2.5">
              {!csvValidation.hasSchemaErrors && previewStats.invalid === 0 ? (
                <CheckCircle2 className="w-4 h-4 text-[#059669] dark:text-emerald-400 shrink-0 mt-0.5" />
              ) : !csvValidation.hasSchemaErrors && previewStats.candidateCount > 0 ? (
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              ) : (
                <ShieldAlert className="w-4 h-4 text-[#DC2626] dark:text-rose-400 shrink-0 mt-0.5" />
              )}
              <div className="space-y-1 min-w-0">
                <p className="font-semibold">
                  {!csvValidation.hasSchemaErrors && previewStats.invalid === 0
                    ? 'Schema validated — all headers and rows are ready to import.'
                    : !csvValidation.hasSchemaErrors && previewStats.candidateCount > 0
                      ? `${previewStats.invalid} invalid row(s) will be rejected individually; ${previewStats.candidateCount} valid row(s) can be imported safely.`
                      : `Import blocked — ${csvValidation.issues.length} issue(s) must be resolved:`}
                </p>
                {csvValidation.issues.length > 0 && (
                  <ul className="list-disc pl-4 space-y-0.5">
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
                        disabled={importing}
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
                disabled={importing}
                onChange={(e) => setAutoCreateCompanies(e.target.checked)}
                className="rounded border-[rgba(15,23,42,0.15)] dark:border-[#1E293B] accent-[#2563EB]"
              />
              <span>Auto-create missing Companies (bulk)</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={skipExistingDuplicates}
                disabled={importing}
                onChange={(e) => setSkipExistingDuplicates(e.target.checked)}
                className="rounded border-[rgba(15,23,42,0.15)] dark:border-[#1E293B] accent-[#2563EB]"
              />
              <span>Skip rows matching existing or duplicate email/phone</span>
            </label>
          </div>

          {mappedPreviewRows.length > 0 && (
            <div className="border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-xl overflow-hidden bg-white dark:bg-[#0F1623]">
              <div className="px-3.5 py-2.5 bg-[#F4F7FA] dark:bg-[#161F30] border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex items-center justify-between text-xs text-[#64748B] dark:text-slate-400">
                <span className="font-medium text-[#0F172A] dark:text-slate-100">
                  Preview (showing {Math.min(5, mappedPreviewRows.length)} of {mappedPreviewRows.length} rows)
                </span>
                <span className="font-mono tabular-nums">
                  {previewStats.duplicates} duplicate matches
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] text-[#64748B] dark:text-slate-400">
                      <th className="py-2.5 px-3.5 font-medium">Row</th>
                      <th className="py-2.5 px-3.5 font-medium">Name</th>
                      <th className="py-2.5 px-3.5 font-medium">Normalized Email</th>
                      <th className="py-2.5 px-3.5 font-medium">Phone</th>
                      <th className="py-2.5 px-3.5 font-medium">Company</th>
                      <th className="py-2.5 px-3.5 font-medium">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[rgba(15,23,42,0.04)] dark:divide-[#1E293B]">
                    {mappedPreviewRows.slice(0, 5).map((r) => (
                      <tr key={r.rowNumber} className="hover:bg-[#F8FAFC] dark:hover:bg-[#161F30]/60">
                        <td className="py-2.5 px-3.5 font-mono tabular-nums text-slate-500">{r.rowNumber}</td>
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
                                  ? ' (reused)'
                                  : autoCreateCompanies
                                    ? ' (new)'
                                    : ''
                              }`
                            : '—'}
                        </td>
                        <td className="py-2.5 px-3.5">
                          {r.rowErrors.length > 0 ? (
                            <span className="text-[#DC2626] dark:text-rose-400 font-medium">{r.rowErrors[0]}</span>
                          ) : r.isDuplicate ? (
                            <span className="text-amber-700 dark:text-amber-400 font-medium">
                              Duplicate ({r.duplicateSource === 'csv' ? 'in CSV' : 'existing'})
                            </span>
                          ) : (
                            <span className="text-[#059669] dark:text-emerald-400 font-medium">Valid</span>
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
                    width: `${Math.min(100, Math.round((importProgress.confirmed / importProgress.total) * 100))}%`,
                  }}
                />
              </div>
              <p className="text-[11px] font-mono tabular-nums text-slate-600 dark:text-slate-400">
                Server-confirmed {importProgress.confirmed} / {importProgress.total} rows (batch {importProgress.batch} of {importProgress.totalBatches})
              </p>
            </div>
          )}

          {companyPermWarning && (
            <p className="text-xs font-medium text-amber-700 dark:text-amber-400">
              Your role does not allow creating new companies. Contacts were imported without creating missing company records.
            </p>
          )}

          {importStatus && (
            <p className="text-xs font-medium text-[#2563EB] dark:text-blue-400">{importStatus}</p>
          )}

          {importSummary && failedDetailRows.length > 0 && (
            <div className="border border-rose-200 dark:border-rose-900/60 rounded-xl overflow-hidden bg-white dark:bg-[#0F1623]">
              <div className="px-3.5 py-2 bg-rose-50 dark:bg-rose-950/30 border-b border-rose-200 dark:border-rose-900/60 flex items-center justify-between text-xs">
                <span className="font-semibold text-rose-700 dark:text-rose-300">
                  Rows requiring attention ({rowReports.filter((r) => r.outcome !== 'duplicate_skipped').length})
                </span>
                {retryQueue && retryQueue.rows.length > 0 && (
                  <button
                    type="button"
                    disabled={importing}
                    onClick={handleRetryPending}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                  >
                    <RotateCcw className="w-3 h-3" />
                    Retry {retryQueue.rows.length} Pending Row(s)
                  </button>
                )}
              </div>
              <div className="max-h-40 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {failedDetailRows.map((rep) => (
                  <div key={`${rep.rowNumber}_${rep.idempotencyKey}`} className="px-3.5 py-2 flex items-start justify-between gap-3">
                    <span className="font-mono text-slate-500 shrink-0">Row {rep.rowNumber}</span>
                    <span className="text-rose-700 dark:text-rose-300 flex-1">{rep.error || rep.outcome}</span>
                    <span className="text-[11px] text-slate-500 shrink-0">{rep.outcome.replace(/_/g, ' ')}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="shrink-0 px-5 sm:px-6 py-4 border-t border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] bg-[#F4F7FA] dark:bg-[#0F1623] flex justify-end gap-2.5">
          <button
            type="button"
            disabled={importing}
            onClick={handleClose}
            className="studio-press h-9 px-4 text-xs font-medium text-[#334155] dark:text-slate-200 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] rounded-lg cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            data-testid="contact-csv-sync-button"
            disabled={importing || csvValidation.hasSchemaErrors || previewStats.candidateCount === 0}
            className="studio-press h-9 px-4 text-xs font-semibold text-white bg-[#2563EB] hover:bg-[#1D4ED8] disabled:opacity-50 disabled:cursor-not-allowed rounded-lg cursor-pointer"
          >
            {importing
              ? 'Importing Contacts...'
              : csvValidation.hasSchemaErrors
                ? 'Resolve Schema Issues to Import'
                : `Import ${previewStats.candidateCount} Contacts`}
          </button>
        </div>
      </form>
    </div>
  );
};
