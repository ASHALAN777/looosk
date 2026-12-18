import React, { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Download, History, Search } from 'lucide-react';
import {
  CrmHistoryEntityKind,
  CrmHistoryEvent,
  buildCrmHistoryFromRecords,
  formatHistoryCsv,
  loadByosCrmHistoryEvents,
} from '../lib/crmHistory';
import { Activity, Company, Contact, Deal, Quote } from '../types/crm';

interface HistoryViewProps {
  workspaceId: string;
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  activities: Activity[];
  quotes: Quote[];
  onSelectRecord?: (kind: 'contact' | 'company' | 'deal', id: string) => void;
}

const ENTITY_FILTER_OPTIONS: Array<{ id: 'all' | CrmHistoryEntityKind; label: string }> = [
  { id: 'all', label: 'All Records' },
  { id: 'contact', label: 'Contacts & Leads' },
  { id: 'company', label: 'Companies' },
  { id: 'deal', label: 'Deals' },
  { id: 'activity', label: 'Activities & Tasks' },
  { id: 'quote', label: 'Quotes & Invoices' },
  { id: 'team', label: 'Team Reassignments' },
];

export const HistoryView: React.FC<HistoryViewProps> = ({
  workspaceId,
  contacts,
  companies,
  deals,
  activities,
  quotes,
  onSelectRecord,
}) => {
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | CrmHistoryEntityKind>('all');
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');

  const events = useMemo<CrmHistoryEvent[]>(() => {
    const persisted = loadByosCrmHistoryEvents(workspaceId);
    return buildCrmHistoryFromRecords({
      contacts,
      companies,
      deals,
      activities,
      quotes,
      persistedEvents: persisted,
    });
  }, [workspaceId, contacts, companies, deals, activities, quotes]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = events.filter((ev) => {
      if (kindFilter !== 'all' && ev.entityKind !== kindFilter) return false;
      if (!q) return true;
      return (
        ev.entityLabel.toLowerCase().includes(q) ||
        ev.action.toLowerCase().includes(q) ||
        (ev.details || '').toLowerCase().includes(q) ||
        (ev.actorName || ev.actorUid || '').toLowerCase().includes(q)
      );
    });
    return [...list].sort((a, b) => {
      if (a.timestampIso && b.timestampIso) {
        return sortDir === 'desc'
          ? b.timestampIso.localeCompare(a.timestampIso)
          : a.timestampIso.localeCompare(b.timestampIso);
      }
      if (a.timestampIso && !b.timestampIso) return -1;
      if (!a.timestampIso && b.timestampIso) return 1;
      return a.entityLabel.localeCompare(b.entityLabel);
    });
  }, [events, kindFilter, search, sortDir]);

  const handleExportCsv = () => {
    const csv = formatHistoryCsv(filtered);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `veylo-crm-history-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4" data-testid="crm-history-view">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold font-display tracking-[-0.02em] text-slate-900 dark:text-[#F8FAFC] flex items-center gap-2">
            <History className="w-5 h-5 text-[#2563EB] dark:text-[#3B82F6]" />
            <span>CRM History</span>
          </h1>
          <p className="text-xs text-[#475569] dark:text-[#94A3B8] mt-0.5">
            Append-only record lifecycle timeline stored strictly in your BYOS workspace — separate from admin security audit logs. Missing source dates are never fabricated.
          </p>
        </div>

        <button
          type="button"
          data-testid="history-export-csv-btn"
          onClick={handleExportCsv}
          className="h-9 px-3.5 rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-xs font-medium text-slate-800 dark:text-[#F8FAFC] hover:bg-[#F1F5F9] dark:hover:bg-[#161F30] inline-flex items-center gap-1.5 cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          <span>Export CSV</span>
        </button>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="relative flex-1 min-w-[200px] max-w-sm">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search records, actions, or notes…"
            className="w-full h-9 pl-8 pr-3 text-xs studio-input rounded-[6px]"
          />
        </div>

        <select
          aria-label="Filter history by record type"
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value as 'all' | CrmHistoryEntityKind)}
          className="h-9 px-3 text-xs studio-input rounded-[6px]"
        >
          {ENTITY_FILTER_OPTIONS.map((opt) => (
            <option key={opt.id} value={opt.id}>
              {opt.label}
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={() => setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))}
          className="h-9 px-3 text-xs font-medium rounded-[6px] border border-[#E2E8F0] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-slate-700 dark:text-[#F8FAFC] inline-flex items-center gap-1.5 cursor-pointer"
        >
          {sortDir === 'desc' ? <ArrowDown className="w-3.5 h-3.5" /> : <ArrowUp className="w-3.5 h-3.5" />}
          <span>{sortDir === 'desc' ? 'Newest first' : 'Oldest first'}</span>
        </button>
      </div>

      {/* Spreadsheet ledger table */}
      <div className="border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] bg-white dark:bg-[#0F1623] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30] text-[11px] font-semibold uppercase tracking-[0.05em] text-[#475569] dark:text-[#94A3B8]">
                <th className="py-2.5 px-3.5 whitespace-nowrap">Timestamp</th>
                <th className="py-2.5 px-3.5 whitespace-nowrap">Type</th>
                <th className="py-2.5 px-3.5">Record</th>
                <th className="py-2.5 px-3.5 whitespace-nowrap">Action</th>
                <th className="py-2.5 px-3.5">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#1E293B]">
              {filtered.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    className="py-10 px-4 text-center text-[#475569] dark:text-[#94A3B8]"
                  >
                    No CRM history events match your filters.
                  </td>
                </tr>
              ) : (
                filtered.map((ev) => {
                  const clickable =
                    onSelectRecord &&
                    (ev.entityKind === 'contact' ||
                      ev.entityKind === 'company' ||
                      ev.entityKind === 'deal');
                  return (
                    <tr
                      key={ev.id}
                      onClick={() => {
                        if (clickable) {
                          onSelectRecord(
                            ev.entityKind as 'contact' | 'company' | 'deal',
                            ev.entityId
                          );
                        }
                      }}
                      className={`hover:bg-[#F1F5F9]/70 dark:hover:bg-[#161F30]/70 transition-colors ${
                        clickable ? 'cursor-pointer' : ''
                      }`}
                    >
                      <td className="py-2.5 px-3.5 font-mono tabular-nums whitespace-nowrap text-[#475569] dark:text-[#94A3B8]">
                        {ev.timestampIso
                          ? new Date(ev.timestampIso).toLocaleString()
                          : 'Not recorded'}
                      </td>
                      <td className="py-2.5 px-3.5 capitalize whitespace-nowrap text-slate-700 dark:text-[#94A3B8]">
                        {ev.entityKind}
                      </td>
                      <td className="py-2.5 px-3.5 font-medium text-slate-900 dark:text-[#F8FAFC]">
                        {ev.entityLabel}
                      </td>
                      <td className="py-2.5 px-3.5 whitespace-nowrap text-[#2563EB] dark:text-[#93C5FD] font-medium">
                        {ev.action}
                      </td>
                      <td className="py-2.5 px-3.5 text-[#475569] dark:text-[#94A3B8]">
                        {ev.details || '—'}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <div className="px-3.5 py-2 border-t border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9]/60 dark:bg-[#161F30]/60 text-[11px] font-mono tabular-nums text-[#475569] dark:text-[#94A3B8]">
          {filtered.length} {filtered.length === 1 ? 'event' : 'events'}
        </div>
      </div>
    </div>
  );
};
