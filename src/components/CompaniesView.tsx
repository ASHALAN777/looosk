import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Building2, Download, Plus, Search, Trash2, Upload } from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { usePerformanceMonitor } from '../hooks/usePerformanceMonitor';
import { AccessibleDialog } from './AccessibleDialog';
import {
  ACCOUNT_TYPES,
  AccountType,
  Company,
  Contact,
  CurrencyCode,
  CustomFieldDefinition,
  Deal,
  SavedCustomView,
  TeamMember,
} from '../types/crm';
import {
  csvMatrixToFile,
  persistFileToByosBeforeSuccess,
} from '../lib/byosUniversalPersistence';
import { convertToBaseCurrency } from '../utils/currency';
import { downloadCSV, formatCurrency, generateRecordId, todayISO } from '../utils/formatters';
import { SelectedRecord } from './RecordDetailDrawer';
import { SavedViewsBar } from './SavedViewsBar';
import { SectionHeader } from './SectionHeader';
import { VirtualizedTable } from './VirtualizedTable';
import { lazyWithRetry } from '../utils/lazyWithRetry';

const CompaniesCsvModal = lazyWithRetry(() =>
  import('./CompaniesCsvModal').then((m) => ({ default: m.CompaniesCsvModal }))
);

interface CompaniesViewProps {
  companies: Company[];
  contacts: Contact[];
  deals: Deal[];
  customFields?: CustomFieldDefinition[];
  savedViews?: SavedCustomView[];
  teamMembers?: TeamMember[];
  pageLimit?: number;
  currency: CurrencyCode;
  actions?: CrmActions;
  onSelectRecord: (record: SelectedRecord) => void;
  onNewCompany: () => void;
  canCreateCompanies?: boolean;
  canExportReports?: boolean;
}

export const CompaniesView: React.FC<CompaniesViewProps> = ({
  companies,
  contacts,
  deals,
  customFields,
  savedViews = [],
  teamMembers = [],
  pageLimit = 200,
  currency,
  actions,
  onSelectRecord,
  onNewCompany,
  canCreateCompanies = true,
  canExportReports = true,
}) => {
  usePerformanceMonitor('CompaniesView');
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<'All' | AccountType>('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [importOpen, setImportOpen] = useState(false);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkTypeDraft, setBulkTypeDraft] = useState<AccountType>('Customer');
  const [bulkOwnerDraft, setBulkOwnerDraft] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [confirmBulkTrashOpen, setConfirmBulkTrashOpen] = useState(false);

  const [editingCell, setEditingCell] = useState<{
    id: string;
    field: 'industry' | 'city';
  } | null>(null);
  const [editDraft, setEditDraft] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const validIds = new Set(companies.map((c) => c.id));
      let changed = false;
      const next = new Set<string>();
      prev.forEach((id) => {
        if (validIds.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [companies]);

  const ownerSuggestions = useMemo(() => {
    const set = new Set<string>();
    teamMembers.forEach((m) => {
      if (m.name?.trim()) set.add(m.name.trim());
    });
    companies.forEach((c) => {
      if (c.ownerName?.trim()) set.add(c.ownerName.trim());
    });
    return Array.from(set).sort();
  }, [teamMembers, companies]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchQuery);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const inlineEditCommittedRef = useRef<string | null>(null);

  const commitInlineEdit = async (company: Company) => {
    if (!editingCell || editingCell.id !== company.id || !actions) {
      setEditingCell(null);
      return;
    }
    const cellKey = `${editingCell.id}:${editingCell.field}`;
    if (inlineEditCommittedRef.current === cellKey) return;
    inlineEditCommittedRef.current = cellKey;
    const { field } = editingCell;
    const trimmed = editDraft.trim();
    setEditingCell(null);
    if (field === 'industry' && trimmed && trimmed !== company.industry) {
      await actions.updateCompany(company.id, { industry: trimmed });
    } else if (field === 'city' && trimmed !== company.city) {
      await actions.updateCompany(company.id, { city: trimmed });
    }
  };

  const enriched = useMemo(() => {
    const q = debouncedQuery.trim().toLowerCase();
    const statsByCompany = new Map<
      string,
      { openPipeline: number; wonRevenue: number; contactCount: number }
    >();

    for (const d of deals) {
      if (!d.companyId) continue;
      let entry = statsByCompany.get(d.companyId);
      if (!entry) {
        entry = { openPipeline: 0, wonRevenue: 0, contactCount: 0 };
        statsByCompany.set(d.companyId, entry);
      }
      const { baseAmount } = convertToBaseCurrency(
        d.value,
        d.currencyCode,
        d.exchangeRateSnapshot,
        currency
      );
      if (d.status === 'Open') entry.openPipeline += baseAmount;
      else if (d.status === 'Won') entry.wonRevenue += baseAmount;
    }
    for (const ct of contacts) {
      if (!ct.companyId) continue;
      let entry = statsByCompany.get(ct.companyId);
      if (!entry) {
        entry = { openPipeline: 0, wonRevenue: 0, contactCount: 0 };
        statsByCompany.set(ct.companyId, entry);
      }
      entry.contactCount += 1;
    }

    return companies
      .filter((c) => {
        if (typeFilter !== 'All' && c.accountType !== typeFilter) return false;
        if (
          q &&
          !`${c.name} ${c.domain} ${c.industry} ${c.city}`.toLowerCase().includes(q)
        ) {
          return false;
        }
        return true;
      })
      .map((c) => {
        const stats = statsByCompany.get(c.id);
        return {
          ...c,
          openPipeline: stats?.openPipeline || 0,
          wonRevenue: stats?.wonRevenue || 0,
          contactCount: stats?.contactCount || 0,
        };
      });
  }, [companies, contacts, deals, typeFilter, debouncedQuery, currency]);

  const handleExport = async () => {
    if (!canExportReports) {
      setActionNotice('Your assigned role does not allow exporting reports or CSVs.');
      return;
    }
    if (actions?.authorizeReportExport) {
      const authorized = await actions.authorizeReportExport().catch(() => false);
      if (!authorized) {
        setActionNotice('Your assigned role does not allow exporting reports or CSVs.');
        return;
      }
    }
    setActionNotice(null);
    const filename = `veylo-companies-${todayISO()}.csv`;
    const headers = [
      'Company Name',
      'Domain',
      'Account Type',
      'Industry',
      'Size',
      'Annual Revenue',
      'Open Pipeline',
      'Won Revenue',
      'Contacts',
      'City',
      'Country',
    ];
    const rows = enriched.map((c) => [
      c.name,
      c.domain,
      c.accountType,
      c.industry,
      c.size,
      c.annualRevenue,
      c.openPipeline,
      c.wonRevenue,
      c.contactCount,
      c.city,
      c.country,
    ]);
    downloadCSV(filename, headers, rows);
    if (actions) {
      void persistFileToByosBeforeSuccess({
        file: csvMatrixToFile(filename, headers, rows),
        sourceCategory: 'generated_export',
        uploadAttachment: actions.uploadAttachment,
      });
    }
  };

  return (
    <div className="space-y-4">
      <SectionHeader
        flushTop
        icon={Building2}
        title="Companies"
        subtitle="Track customer accounts, partners, linked contacts, and total open deal value"
        titleMeta={
          <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            · {enriched.length} {enriched.length === 1 ? 'company' : 'companies'}
          </span>
        }
      />
      <div className="studio-card p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3.5">
        <div className="studio-segmented flex flex-wrap items-center gap-1 self-start">
          {(['All', ...ACCOUNT_TYPES] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => {
                setTypeFilter(t);
                setActiveViewId(null);
              }}
              className={`studio-press px-3 py-1.5 text-xs font-medium rounded-[6px] whitespace-nowrap shrink-0 cursor-pointer ${
                typeFilter === t
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 ring-1 ring-slate-200 dark:ring-slate-700'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {t === 'All' ? 'All Accounts' : t}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 sm:flex-initial min-w-[180px]">
            <Search className="w-4 h-4 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search companies..."
              className="studio-input h-9 pl-8 pr-3 text-sm w-full sm:w-52"
            />
          </div>

          {actions && (
            <button
              type="button"
              disabled={!canCreateCompanies}
              title={!canCreateCompanies ? 'Permission required: Create Companies' : undefined}
              onClick={() => {
                if (!canCreateCompanies) {
                  setActionNotice('Your assigned role does not allow creating companies.');
                  return;
                }
                setActionNotice(null);
                setImportOpen(true);
              }}
              data-testid="companies-open-csv-import"
              className="studio-press h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Upload className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
              <span>Smart Import CSV</span>
            </button>
          )}

          <button
            type="button"
            disabled={!canExportReports}
            title={!canExportReports ? 'Permission required: Export Reports' : undefined}
            onClick={() => void handleExport()}
            className="studio-press h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Download className="w-3.5 h-3.5 text-slate-500 dark:text-slate-400" />
            <span>Export CSV</span>
          </button>

          <button
            type="button"
            disabled={!canCreateCompanies}
            title={!canCreateCompanies ? 'Permission required: Create Companies' : undefined}
            onClick={() => {
              if (!canCreateCompanies) {
                setActionNotice('Your assigned role does not allow creating companies.');
                return;
              }
              setActionNotice(null);
              onNewCompany();
            }}
            className="studio-press h-9 px-3.5 bg-[#2563EB] hover:bg-[#1D4ED8] text-white text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Plus className="w-4 h-4" />
            <span>Add Company</span>
          </button>
        </div>
      </div>

      {actionNotice && (
        <div
          role="alert"
          className="px-4 py-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-800 dark:text-red-200 flex items-center justify-between gap-2"
        >
          <span>{actionNotice}</span>
          <button
            type="button"
            onClick={() => setActionNotice(null)}
            className="underline font-medium cursor-pointer shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {actions && (
        <SavedViewsBar
          entity="companies"
          savedViews={savedViews}
          activeViewId={activeViewId}
          hasActiveFilters={typeFilter !== 'All' || Boolean(searchQuery.trim())}
          onSelectView={(view) => {
            if (!view) {
              setActiveViewId(null);
              setTypeFilter('All');
              setSearchQuery('');
              setSelectedIds(new Set());
              return;
            }
            setActiveViewId(view.id);
            setTypeFilter((view.stageFilter as 'All' | AccountType) || 'All');
            setSearchQuery(view.searchQuery || '');
            setSelectedIds(new Set());
          }}
          onSaveView={async (name) => {
            const newView: SavedCustomView = {
              id: generateRecordId('view'),
              entity: 'companies',
              name,
              searchQuery,
              stageFilter: typeFilter,
              pinned: true,
            };
            const nextViews = [
              ...savedViews.filter(
                (v) => !(v.entity === 'companies' && v.name.toLowerCase() === name.toLowerCase())
              ),
              newView,
            ];
            await actions.updateSavedViews(nextViews);
            setActiveViewId(newView.id);
          }}
          onDeleteView={async (id) => {
            await actions.updateSavedViews(savedViews.filter((v) => v.id !== id));
            if (activeViewId === id) setActiveViewId(null);
          }}
        />
      )}

      {actions && selectedIds.size > 0 && (
        <div
          data-testid="companies-bulk-action-bar"
          className="bg-blue-50/90 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-3">
            <span className="text-xs font-semibold text-blue-900 dark:text-blue-200 font-mono tabular-nums">
              {selectedIds.size} selected
            </span>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="text-xs text-[#2563EB] dark:text-blue-300 hover:underline cursor-pointer"
            >
              Clear
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1">
              <select
                value={bulkTypeDraft}
                onChange={(e) => setBulkTypeDraft(e.target.value as AccountType)}
                aria-label="Bulk account type"
                className="h-8 px-2 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-blue-200 dark:border-slate-700 rounded-md"
              >
                {ACCOUNT_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={bulkBusy}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    await actions.bulkUpdateCompanies(Array.from(selectedIds), {
                      accountType: bulkTypeDraft,
                    });
                    setSelectedIds(new Set());
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="studio-press h-8 px-2.5 text-xs font-medium text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-800 border border-blue-200 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-md cursor-pointer disabled:opacity-50"
              >
                Apply Type
              </button>
            </div>

            <div className="flex items-center gap-1">
              <input
                type="text"
                list="companies-bulk-owners"
                value={bulkOwnerDraft}
                onChange={(e) => setBulkOwnerDraft(e.target.value)}
                placeholder="Assign owner..."
                aria-label="Bulk assign company owner"
                className="h-8 px-2 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-400 border border-blue-200 dark:border-slate-700 rounded-md w-32"
              />
              <datalist id="companies-bulk-owners">
                {ownerSuggestions.map((owner) => (
                  <option key={owner} value={owner} />
                ))}
              </datalist>
              <button
                type="button"
                disabled={bulkBusy || !bulkOwnerDraft.trim()}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    await actions.bulkUpdateCompanies(Array.from(selectedIds), {
                      ownerName: bulkOwnerDraft.trim(),
                    });
                    setBulkOwnerDraft('');
                    setSelectedIds(new Set());
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="studio-press h-8 px-2.5 text-xs font-medium text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-800 border border-blue-200 dark:border-slate-600 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-md cursor-pointer disabled:opacity-50"
              >
                Assign
              </button>
            </div>

            <button
              type="button"
              disabled={bulkBusy}
              onClick={() => setConfirmBulkTrashOpen(true)}
              className="studio-press h-8 px-3 text-xs font-medium text-white bg-[#DC2626] hover:bg-red-700 rounded-md inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Move to Trash</span>
            </button>
          </div>
        </div>
      )}

      <div className="studio-card overflow-hidden">
        <VirtualizedTable
          items={enriched}
          getRowKey={(c) => c.id}
          estimateSize={56}
          colSpan={actions ? 8 : 7}
          resetScrollKey={`${typeFilter}:${debouncedQuery}`}
          dataTestId="companies-virtualized-table"
          header={
            <tr className="bg-slate-50 dark:bg-slate-800/80 border-b border-slate-200 dark:border-slate-800 text-[11px] font-medium text-slate-500 dark:text-slate-400">
              {actions && (
                <th className="py-2.5 px-3 w-10">
                  <input
                    type="checkbox"
                    checked={enriched.length > 0 && enriched.every((c) => selectedIds.has(c.id))}
                    onChange={() => {
                      if (enriched.length > 0 && enriched.every((c) => selectedIds.has(c.id))) {
                        setSelectedIds(new Set());
                      } else {
                        setSelectedIds(new Set(enriched.map((c) => c.id)));
                      }
                    }}
                    aria-label="Select all companies"
                    className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 dark:bg-slate-800 text-blue-600 focus:ring-blue-500 cursor-pointer"
                  />
                </th>
              )}
              <th className="py-2.5 px-4">Company</th>
              <th className="py-2.5 px-4">Industry &amp; Size</th>
              <th className="py-2.5 px-4">Account Type</th>
              <th className="py-2.5 px-4 text-right">Contacts</th>
              <th className="py-2.5 px-4 text-right">Open Pipeline</th>
              <th className="py-2.5 px-4 text-right">Won Revenue</th>
              <th className="py-2.5 px-4">Location</th>
            </tr>
          }
          emptyState={
            <>
              <p className="text-sm font-medium text-slate-900 dark:text-slate-100">No companies found</p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Create an account record or import a CSV to group contacts and deals.
              </p>
              <button
                type="button"
                disabled={!canCreateCompanies}
                title={!canCreateCompanies ? 'Permission required: Create Companies' : undefined}
                onClick={() => canCreateCompanies && onNewCompany()}
                className="studio-press mt-3 px-4 py-2 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Add Company
              </button>
            </>
          }
          renderRow={(c) => (
            <tr
              onClick={() => onSelectRecord({ kind: 'company', id: c.id })}
              className={`h-[56px] hover:bg-slate-50 dark:hover:bg-slate-800/60 transition-colors cursor-pointer ${
                selectedIds.has(c.id) ? 'bg-blue-50/40 dark:bg-blue-950/30' : ''
              }`}
            >
              {actions && (
                <td className="py-2 px-3 w-10" onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={selectedIds.has(c.id)}
                    onChange={() => {
                      setSelectedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(c.id)) next.delete(c.id);
                        else next.add(c.id);
                        return next;
                      });
                    }}
                    aria-label={`Select ${c.name}`}
                    className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 dark:bg-slate-800 text-blue-600 focus:ring-blue-500 cursor-pointer"
                  />
                </td>
              )}
              <td className="py-2 px-4">
                <p className="font-medium text-slate-900 dark:text-slate-100">{c.name}</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">{c.domain || 'No domain'}</p>
              </td>
              <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300" onClick={(e) => e.stopPropagation()}>
                {actions && editingCell?.id === c.id && editingCell.field === 'industry' ? (
                  <input
                    type="text"
                    autoFocus
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onBlur={() => commitInlineEdit(c)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void commitInlineEdit(c);
                      if (e.key === 'Escape') setEditingCell(null);
                    }}
                    className="h-7 px-2 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-blue-500 rounded w-32 focus:outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!actions) return;
                      inlineEditCommittedRef.current = null;
                      setEditingCell({ id: c.id, field: 'industry' });
                      setEditDraft(c.industry);
                    }}
                    title="Click to edit industry inline"
                    className="hover:text-blue-700 dark:hover:text-blue-400 hover:underline cursor-text"
                  >
                    {c.industry}
                  </button>
                )}
                <span className="text-slate-300 dark:text-slate-600 mx-1.5" aria-hidden="true">
                  ·
                </span>
                <span className="text-xs text-slate-500 dark:text-slate-400">{c.size}</span>
              </td>
              <td className="py-2.5 px-4" onClick={(e) => e.stopPropagation()}>
                {actions ? (
                  <select
                    value={c.accountType}
                    onChange={(e) => {
                      const nextType = e.target.value as AccountType;
                      if (nextType === c.accountType) return;
                      void actions.updateCompany(c.id, { accountType: nextType });
                    }}
                    aria-label={`Account type for ${c.name}`}
                    className="h-7 px-2 text-xs border border-slate-200 dark:border-slate-700 rounded-md bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 focus:outline-none focus:border-blue-600 cursor-pointer"
                  >
                    {ACCOUNT_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span
                    className={
                      c.accountType === 'Customer'
                        ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                        : c.accountType === 'Partner'
                          ? 'text-blue-700 dark:text-blue-400 font-medium'
                          : 'text-slate-700 dark:text-slate-300'
                    }
                  >
                    {c.accountType}
                  </span>
                )}
              </td>
              <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                {c.contactCount}
              </td>
              <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100">
                {formatCurrency(c.openPipeline, currency)}
              </td>
              <td className="py-2.5 px-4 text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-400 font-medium">
                {formatCurrency(c.wonRevenue, currency)}
              </td>
              <td
                className="py-2.5 px-4 text-xs text-slate-500 dark:text-slate-400"
                onClick={(e) => e.stopPropagation()}
              >
                {actions && editingCell?.id === c.id && editingCell.field === 'city' ? (
                  <input
                    type="text"
                    autoFocus
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onBlur={() => commitInlineEdit(c)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void commitInlineEdit(c);
                      if (e.key === 'Escape') setEditingCell(null);
                    }}
                    className="h-7 px-2 text-xs bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border border-blue-500 rounded w-28 focus:outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (!actions) return;
                      inlineEditCommittedRef.current = null;
                      setEditingCell({ id: c.id, field: 'city' });
                      setEditDraft(c.city);
                    }}
                    title="Click to edit city inline"
                    className="hover:text-blue-700 dark:hover:text-blue-400 hover:underline cursor-text"
                  >
                    {[c.city, c.country].filter(Boolean).join(', ') || 'Add city...'}
                  </button>
                )}
              </td>
            </tr>
          )}
        />

        {(enriched.length > 0 || companies.length >= pageLimit) && (
          <div className="px-4 py-2.5 bg-slate-50 dark:bg-slate-800/80 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-300">
            <span className="font-mono tabular-nums">
              {enriched.length} {enriched.length === 1 ? 'company' : 'companies'} (virtualized viewport)
            </span>
            {actions && companies.length >= pageLimit && (
              <button
                type="button"
                onClick={() => actions.loadMoreCollection('companies')}
                className="studio-press px-3 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-md font-medium text-blue-600 dark:text-blue-300 cursor-pointer"
              >
                Load next 200 from cloud
              </button>
            )}
          </div>
        )}
      </div>

      <Suspense fallback={null}>
        {importOpen && actions && (
          <CompaniesCsvModal
            companies={companies}
            customFields={customFields}
            currency={currency}
            actions={actions}
            onClose={() => setImportOpen(false)}
          />
        )}
      </Suspense>

      {actions && confirmBulkTrashOpen && (
        <AccessibleDialog
          onClose={() => setConfirmBulkTrashOpen(false)}
          closeOnEscape={!bulkBusy}
          ariaLabel="Confirm move selected companies to trash"
          panelClassName="studio-modal relative z-10 w-[calc(100vw-1.5rem)] sm:w-full max-w-md overflow-hidden flex flex-col max-h-[90vh] studio-animate-in"
        >
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-[#DC2626] dark:text-rose-400 shrink-0" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display">
                Move <span className="font-mono tabular-nums">{selectedIds.size}</span>{' '}
                {selectedIds.size === 1 ? 'Company' : 'Companies'} to Trash?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-xs text-slate-600 dark:text-slate-300">
              Selected companies will be moved to the 30-day Recycle Bin in Settings, where they can
              be restored at any time before auto-purge.
            </div>
            <div className="shrink-0 px-5 py-3 bg-slate-50 dark:bg-slate-800/80 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmBulkTrashOpen(false)}
                className="studio-press h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={bulkBusy}
                onClick={async () => {
                  setBulkBusy(true);
                  try {
                    await actions.bulkMoveToTrash('company', Array.from(selectedIds));
                    setSelectedIds(new Set());
                    setConfirmBulkTrashOpen(false);
                  } finally {
                    setBulkBusy(false);
                  }
                }}
                className="studio-press h-8 px-3.5 text-xs font-medium text-white bg-[#DC2626] hover:bg-red-700 disabled:opacity-40 rounded-lg cursor-pointer"
              >
                Move to Trash
              </button>
            </div>
        </AccessibleDialog>
      )}
    </div>
  );
};
