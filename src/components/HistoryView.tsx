import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  History,
  Search,
  X,
} from 'lucide-react';
import {
  CrmHistoryDateRange,
  CrmHistoryEntityKind,
  CrmHistoryEvent,
  CrmHistoryOutcome,
  buildCrmHistoryFromRecords,
  computeHistoryKpis,
  filterHistoryEvents,
  formatHistoryCsv,
  groupHistoryEventsByDay,
  loadByosCrmHistoryEvents,
  loadByosCrmHistoryEventsAsync,
  sortHistoryEvents,
} from '../lib/crmHistory';
import { Activity, Company, Contact, Deal, Quote } from '../types/crm';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import { SectionHeader } from './SectionHeader';
import { normalizeDateInputValue } from '../utils/formatters';

interface HistoryViewProps {
  workspaceId: string;
  currentUid?: string | null;
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  activities: Activity[];
  quotes: Quote[];
  persistedHistoryEvents?: CrmHistoryEvent[];
  useLegacyIndexedDbHistory?: boolean;
  staffVisibilityMode?: 'all' | 'assigned';
  isCompanyStaff?: boolean;
  onSelectRecord?: (kind: 'contact' | 'company' | 'deal', id: string) => void;
}

const ENTITY_FILTER_OPTIONS: Array<{ id: 'all' | CrmHistoryEntityKind; label: string }> = [
  { id: 'all', label: 'All Types' },
  { id: 'deal', label: 'Deals' },
  { id: 'contact', label: 'Contacts & Leads' },
  { id: 'company', label: 'Companies' },
  { id: 'quote', label: 'Quotes & Invoices' },
  { id: 'activity', label: 'Activities & Tasks' },
  { id: 'team', label: 'Team Events' },
];

const RANGE_OPTIONS: Array<{ id: CrmHistoryDateRange; label: string }> = [
  { id: '7d', label: '7d' },
  { id: '30d', label: '30d' },
  { id: '90d', label: '90d' },
  { id: 'ytd', label: 'YTD' },
  { id: 'all', label: 'All' },
  { id: 'custom', label: 'Custom' },
];

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function toLocalDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export const HistoryView: React.FC<HistoryViewProps> = ({
  workspaceId,
  currentUid,
  contacts,
  companies,
  deals,
  activities,
  quotes,
  persistedHistoryEvents,
  useLegacyIndexedDbHistory = false,
  staffVisibilityMode,
  isCompanyStaff = false,
  onSelectRecord,
}) => {
  const [search, setSearch] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | CrmHistoryEntityKind>('all');
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | CrmHistoryOutcome>('all');
  const [stageFilter, setStageFilter] = useState('all');
  const [ownerFilter, setOwnerFilter] = useState('all');
  const [currencyFilter, setCurrencyFilter] = useState('all');
  const [dateRange, setDateRange] = useState<CrmHistoryDateRange>('all');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');
  const [legacyIndexedDbEvents, setLegacyIndexedDbEvents] = useState<CrmHistoryEvent[]>(() =>
    useLegacyIndexedDbHistory ? loadByosCrmHistoryEvents(workspaceId, currentUid) : []
  );

  // Compact mini date-picker: sleek 7-day Week bar default, expandable mini Month grid
  const [calendarMode, setCalendarMode] = useState<'week' | 'month'>('week');
  const [calendarCursor, setCalendarCursor] = useState<Date>(() => new Date());
  const [selectedDayIso, setSelectedDayIso] = useState<string | null>(null);
  const [undatedOnly, setUndatedOnly] = useState(false);

  // Record Lifecycle Timeline Drawer
  const [timelineTarget, setTimelineTarget] = useState<{
    entityKind: CrmHistoryEntityKind;
    entityId: string;
    entityLabel: string;
  } | null>(null);

  const timelineDialogRef = useAccessibleDialog<HTMLDivElement>({
    isOpen: Boolean(timelineTarget),
    onClose: () => setTimelineTarget(null),
    returnFocusOnClose: true,
  });

  useEffect(() => {
    if (!useLegacyIndexedDbHistory) {
      setLegacyIndexedDbEvents([]);
      return;
    }
    let cancelled = false;
    void loadByosCrmHistoryEventsAsync(workspaceId, currentUid)
      .then((rows) => {
        if (!cancelled) {
          setLegacyIndexedDbEvents(rows);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [useLegacyIndexedDbHistory, workspaceId, currentUid]);

  const allEvents = useMemo<CrmHistoryEvent[]>(() => {
    const localPersisted = useLegacyIndexedDbHistory
      ? legacyIndexedDbEvents.length > 0
        ? legacyIndexedDbEvents
        : loadByosCrmHistoryEvents(workspaceId, currentUid)
      : [];
    let mergedPersisted = [...(persistedHistoryEvents || []), ...localPersisted];
    if (isCompanyStaff && staffVisibilityMode === 'assigned') {
      const contactIds = new Set(contacts.map((c) => c.id));
      const companyIds = new Set(companies.map((c) => c.id));
      const dealIds = new Set(deals.map((d) => d.id));
      const activityIds = new Set(activities.map((a) => a.id));
      const quoteIds = new Set(quotes.map((q) => q.id));
      mergedPersisted = mergedPersisted.filter((ev) => {
        if (ev.entityKind === 'contact') return contactIds.has(ev.entityId);
        if (ev.entityKind === 'company') return companyIds.has(ev.entityId);
        if (ev.entityKind === 'deal') return dealIds.has(ev.entityId);
        if (ev.entityKind === 'activity') return activityIds.has(ev.entityId);
        if (ev.entityKind === 'quote') return quoteIds.has(ev.entityId);
        return true;
      });
    }
    return buildCrmHistoryFromRecords({
      contacts,
      companies,
      deals,
      activities,
      quotes,
      persistedEvents: mergedPersisted,
    });
  }, [
    useLegacyIndexedDbHistory,
    workspaceId,
    currentUid,
    legacyIndexedDbEvents,
    contacts,
    companies,
    deals,
    activities,
    quotes,
    persistedHistoryEvents,
    isCompanyStaff,
    staffVisibilityMode,
  ]);

  const kpis = useMemo(() => computeHistoryKpis(allEvents), [allEvents]);

  const filterFacets = useMemo(() => {
    const stages = new Set<string>();
    const owners = new Map<string, string>();
    const currencies = new Set<string>();
    for (const ev of allEvents) {
      if (ev.stage) stages.add(ev.stage);
      const ownerKey = ev.actorUid || ev.actorName;
      if (ownerKey) owners.set(ownerKey, ev.actorName || ev.actorUid || ownerKey);
      if (ev.currencyCode) currencies.add(ev.currencyCode);
    }
    return {
      stages: Array.from(stages).sort(),
      owners: Array.from(owners.entries()).sort((a, b) => a[1].localeCompare(b[1])),
      currencies: Array.from(currencies).sort(),
    };
  }, [allEvents]);

  const filtered = useMemo(() => {
    const list = filterHistoryEvents(allEvents, {
      search,
      kind: kindFilter,
      outcome: outcomeFilter,
      stage: stageFilter,
      owner: ownerFilter,
      currency: currencyFilter,
      dateRange,
      customStart,
      customEnd,
      selectedDayIso,
      undatedOnly,
    });
    return sortHistoryEvents(list, sortDir);
  }, [
    allEvents,
    search,
    kindFilter,
    outcomeFilter,
    stageFilter,
    ownerFilter,
    currencyFilter,
    dateRange,
    customStart,
    customEnd,
    selectedDayIso,
    undatedOnly,
    sortDir,
  ]);

  const eventsByDay = useMemo(() => groupHistoryEventsByDay(allEvents), [allEvents]);

  const calendarDays = useMemo(() => {
    const year = calendarCursor.getFullYear();
    const month = calendarCursor.getMonth();
    if (calendarMode === 'week') {
      const start = new Date(calendarCursor);
      start.setDate(start.getDate() - start.getDay());
      return Array.from({ length: 7 }, (_, i) => {
        const d = new Date(start);
        d.setDate(start.getDate() + i);
        return { date: d, inMonth: d.getMonth() === month };
      });
    }
    const first = new Date(year, month, 1);
    const startOffset = first.getDay();
    const gridStart = new Date(year, month, 1 - startOffset);
    return Array.from({ length: 35 }, (_, i) => {
      const d = new Date(gridStart);
      d.setDate(gridStart.getDate() + i);
      return { date: d, inMonth: d.getMonth() === month };
    });
  }, [calendarCursor, calendarMode]);

  const timelineEvents = useMemo(() => {
    if (!timelineTarget) return [];
    return sortHistoryEvents(
      allEvents.filter(
        (ev) =>
          ev.entityKind === timelineTarget.entityKind &&
          ev.entityId === timelineTarget.entityId
      ),
      'desc'
    );
  }, [allEvents, timelineTarget]);

  const handleResetFilters = () => {
    setSearch('');
    setKindFilter('all');
    setOutcomeFilter('all');
    setStageFilter('all');
    setOwnerFilter('all');
    setCurrencyFilter('all');
    setDateRange('all');
    setCustomStart('');
    setCustomEnd('');
    setSelectedDayIso(null);
    setUndatedOnly(false);
  };

  const handleStepCalendar = (dir: -1 | 1) => {
    setCalendarCursor((prev) => {
      const next = new Date(prev);
      if (calendarMode === 'week') next.setDate(next.getDate() + dir * 7);
      else next.setMonth(next.getMonth() + dir);
      return next;
    });
  };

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

  const todayKey = toLocalDayKey(new Date());
  const calendarTitle =
    calendarMode === 'month'
      ? calendarCursor.toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
      : `Week of ${calendarDays[0]?.date.toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric',
        })}`;

  const kpiCards: Array<{
    id: string;
    label: string;
    value: number;
    tone: string;
    active: boolean;
    onClick: () => void;
  }> = [
    {
      id: 'total',
      label: 'Total',
      value: kpis.totalEvents,
      tone: 'text-slate-900 dark:text-[#F8FAFC]',
      active: kindFilter === 'all' && outcomeFilter === 'all' && !undatedOnly,
      onClick: handleResetFilters,
    },
    {
      id: 'won',
      label: 'Deals Won',
      value: kpis.dealsWon,
      tone: 'text-emerald-700 dark:text-emerald-400',
      active: kindFilter === 'deal' && outcomeFilter === 'Won',
      onClick: () => {
        setKindFilter('deal');
        setOutcomeFilter('Won');
        setUndatedOnly(false);
        setSelectedDayIso(null);
      },
    },
    {
      id: 'lost',
      label: 'Deals Lost',
      value: kpis.dealsLost,
      tone: 'text-[#DC2626] dark:text-[#F87171]',
      active: kindFilter === 'deal' && outcomeFilter === 'Lost',
      onClick: () => {
        setKindFilter('deal');
        setOutcomeFilter('Lost');
        setUndatedOnly(false);
        setSelectedDayIso(null);
      },
    },
    {
      id: 'open',
      label: 'Open Deals',
      value: kpis.dealsOpen,
      tone: 'text-[#2563EB] dark:text-[#3B82F6]',
      active: kindFilter === 'deal' && outcomeFilter === 'Open',
      onClick: () => {
        setKindFilter('deal');
        setOutcomeFilter('Open');
        setUndatedOnly(false);
        setSelectedDayIso(null);
      },
    },
    {
      id: 'quotes',
      label: 'Quotes',
      value: kpis.quotesInvoices,
      tone: 'text-slate-900 dark:text-[#F8FAFC]',
      active: kindFilter === 'quote',
      onClick: () => {
        setKindFilter('quote');
        setOutcomeFilter('all');
        setUndatedOnly(false);
        setSelectedDayIso(null);
      },
    },
    {
      id: 'undated',
      label: 'Undated',
      value: kpis.undatedCount,
      tone: 'text-amber-700 dark:text-amber-400',
      active: undatedOnly,
      onClick: () => {
        setUndatedOnly((v) => !v);
        setSelectedDayIso(null);
      },
    },
  ];

  return (
    <div
      className="w-full max-w-none flex flex-col gap-2 md:h-[calc(100vh-6.5rem)] lg:h-[calc(100vh-7rem)] min-h-0"
      data-testid="crm-history-view"
    >
      {/* 1. Canonical Section Header + Inline Summary Metrics + Export */}
      <div className="shrink-0 space-y-2">
        <SectionHeader
          flushTop
          icon={History}
          title="CRM History"
          subtitle="Unified chronological timeline of deals, contacts, companies, quotes, and logged activities"
          rightContent={
            <button
              type="button"
              data-testid="history-export-csv-btn"
              onClick={handleExportCsv}
              className="h-8 px-3 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-xs font-medium text-slate-800 dark:text-[#F8FAFC] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
          }
        >
          <div
            className="px-4 sm:px-5 lg:px-6 py-2 flex flex-wrap items-center gap-1.5 border-t border-slate-100 dark:border-[#1E293B]"
            data-testid="history-kpi-grid"
          >
            {kpiCards.map((card) => (
              <button
                key={card.id}
                type="button"
                data-testid={`history-kpi-${card.id}`}
                onClick={card.onClick}
                className={`px-2 py-1 rounded-md border text-[11px] inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                  card.active
                    ? 'border-[#2563EB] dark:border-[#3B82F6] bg-[#EFF6FF] dark:bg-[#172554]/60'
                    : 'border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] bg-[#F4F7FA]/70 dark:bg-[#161F30]/60 hover:bg-[#F4F7FA] dark:hover:bg-[#161F30]'
                }`}
              >
                <span className="text-[#64748B] dark:text-[#94A3B8]">{card.label}</span>
                <span className={`font-mono tabular-nums font-semibold ${card.tone}`}>
                  {card.value}
                </span>
              </button>
            ))}
          </div>
        </SectionHeader>

        {/* 2. Compact Streamlined Search & Filter Bar */}
        <div
          className="studio-card p-2 flex flex-wrap items-center gap-1.5"
          data-testid="history-filter-toolbar"
        >
          <div className="relative flex-1 min-w-[180px] max-w-xs">
            <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search records, actions, actors…"
              className="w-full h-8 pl-8 pr-2.5 text-xs studio-input"
            />
          </div>

          <div
            role="tablist"
            aria-label="History date range"
            className="studio-segmented inline-flex items-center gap-0.5"
          >
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={dateRange === opt.id}
                onClick={() => {
                  setDateRange(opt.id);
                  setSelectedDayIso(null);
                  setUndatedOnly(false);
                }}
                className={`px-2 py-1 text-xs font-medium studio-segmented-item cursor-pointer ${
                  dateRange === opt.id
                    ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]'
                    : 'text-[#64748B] dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {dateRange === 'custom' && (
            <div className="flex items-center gap-1">
              <input
                type="date"
                value={normalizeDateInputValue(customStart)}
                onChange={(e) => setCustomStart(e.target.value)}
                aria-label="Custom start date"
                className="h-8 px-2 text-xs studio-input"
              />
              <span className="text-xs text-[#64748B]">–</span>
              <input
                type="date"
                value={normalizeDateInputValue(customEnd)}
                onChange={(e) => setCustomEnd(e.target.value)}
                aria-label="Custom end date"
                className="h-8 px-2 text-xs studio-input"
              />
            </div>
          )}

          <select
            aria-label="Filter history by record type"
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as 'all' | CrmHistoryEntityKind)}
            className="h-8 px-2 text-xs studio-input"
          >
            {ENTITY_FILTER_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter history by outcome"
            value={outcomeFilter}
            onChange={(e) => setOutcomeFilter(e.target.value as 'all' | CrmHistoryOutcome)}
            className="h-8 px-2 text-xs studio-input"
          >
            <option value="all">All Outcomes</option>
            <option value="Won">Won</option>
            <option value="Lost">Lost</option>
            <option value="Open">Open</option>
          </select>

          <select
            aria-label="Filter history by stage"
            value={stageFilter}
            onChange={(e) => setStageFilter(e.target.value)}
            className="h-8 px-2 text-xs studio-input"
          >
            <option value="all">All Stages</option>
            {filterFacets.stages.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter history by owner"
            value={ownerFilter}
            onChange={(e) => setOwnerFilter(e.target.value)}
            className="h-8 px-2 text-xs studio-input max-w-[140px]"
          >
            <option value="all">All Owners</option>
            {filterFacets.owners.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>

          {filterFacets.currencies.length > 1 && (
            <select
              aria-label="Filter history by currency"
              value={currencyFilter}
              onChange={(e) => setCurrencyFilter(e.target.value)}
              className="h-8 px-2 text-xs studio-input"
            >
              <option value="all">All Currencies</option>
              {filterFacets.currencies.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          )}

          {(selectedDayIso || undatedOnly) && (
            <button
              type="button"
              onClick={() => {
                setSelectedDayIso(null);
                setUndatedOnly(false);
              }}
              className="h-8 px-2 studio-tag text-xs font-medium bg-[#EFF6FF] dark:bg-[#172554] text-[#1D4ED8] dark:text-[#93C5FD] border border-[#2563EB]/20 inline-flex items-center gap-1 cursor-pointer"
            >
              <span>{undatedOnly ? 'Undated' : selectedDayIso}</span>
              <X className="w-3 h-3" />
            </button>
          )}

          <button
            type="button"
            onClick={() => setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))}
            className="h-8 px-2.5 text-xs font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-slate-700 dark:text-[#F8FAFC] inline-flex items-center gap-1 cursor-pointer ml-auto whitespace-nowrap"
          >
            {sortDir === 'desc' ? (
              <ArrowDown className="w-3.5 h-3.5" />
            ) : (
              <ArrowUp className="w-3.5 h-3.5" />
            )}
            <span>{sortDir === 'desc' ? 'Newest' : 'Oldest'}</span>
          </button>
        </div>

        {/* 3. Mini Date-Picker Strip Directly Below Filter Bar */}
        <div className="studio-card overflow-hidden" data-testid="history-calendar-card">
          <div className="px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 overflow-x-auto no-scrollbar">
              <div className="flex items-center gap-1.5 shrink-0">
                <Calendar className="w-3.5 h-3.5 text-[#2563EB] dark:text-[#3B82F6]" />
                <span className="text-xs font-semibold text-slate-900 dark:text-[#F8FAFC] whitespace-nowrap">
                  {calendarTitle}
                </span>
              </div>

              <input
                type="date"
                aria-label="Pick specific history date"
                value={normalizeDateInputValue(selectedDayIso)}
                onChange={(e) => {
                  const val = e.target.value || null;
                  setUndatedOnly(false);
                  setSelectedDayIso(val);
                  if (val) {
                    const parsed = new Date(`${val}T12:00:00`);
                    if (!Number.isNaN(parsed.getTime())) setCalendarCursor(parsed);
                  }
                }}
                className="h-7 px-2 text-xs font-mono tabular-nums studio-input w-[124px] shrink-0"
              />

              {/* Compact 7-day strip when in Week mode (default) */}
              {calendarMode === 'week' && (
                <div className="flex items-center gap-1 shrink-0">
                  {calendarDays.map(({ date }) => {
                    const key = toLocalDayKey(date);
                    const count = (eventsByDay.get(key) || []).length;
                    const isSelected = selectedDayIso === key;
                    const isToday = key === todayKey;
                    const dayShort = date.toLocaleDateString(undefined, { weekday: 'short' });
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => {
                          setUndatedOnly(false);
                          setSelectedDayIso((prev) => (prev === key ? null : key));
                        }}
                        className={`h-7 px-2 rounded-md border text-[11px] font-mono tabular-nums inline-flex items-center gap-1 whitespace-nowrap cursor-pointer transition-colors ${
                          isSelected
                            ? 'bg-[#2563EB] dark:bg-[#3B82F6] text-white dark:text-[#090D16] border-[#2563EB] font-semibold'
                            : isToday
                              ? 'bg-[#EFF6FF]/70 dark:bg-[#172554]/50 text-[#1D4ED8] dark:text-[#93C5FD] border-[#2563EB]/25'
                              : 'bg-white dark:bg-[#0F1623] text-slate-700 dark:text-[#CBD5E1] border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30]'
                        }`}
                      >
                        <span>
                          {dayShort} {date.getDate()}
                        </span>
                        {count > 0 && (
                          <span
                            className={`px-1 rounded text-[10px] font-semibold ${
                              isSelected
                                ? 'bg-white/20 text-current'
                                : 'bg-[#EFF6FF] dark:bg-[#172554] text-[#1D4ED8] dark:text-[#93C5FD]'
                            }`}
                          >
                            {count}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <div className="studio-segmented inline-flex items-center gap-0.5">
                <button
                  type="button"
                  data-testid="history-calendar-week-btn"
                  onClick={() => setCalendarMode('week')}
                  className={`px-2 py-0.5 text-[11px] font-medium studio-segmented-item cursor-pointer ${
                    calendarMode === 'week'
                      ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]'
                      : 'text-[#64748B] dark:text-[#94A3B8]'
                  }`}
                >
                  Week
                </button>
                <button
                  type="button"
                  data-testid="history-calendar-month-btn"
                  onClick={() => setCalendarMode('month')}
                  className={`px-2 py-0.5 text-[11px] font-medium studio-segmented-item cursor-pointer ${
                    calendarMode === 'month'
                      ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]'
                      : 'text-[#64748B] dark:text-[#94A3B8]'
                  }`}
                >
                  Month
                </button>
              </div>

              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  aria-label="Previous period"
                  onClick={() => handleStepCalendar(-1)}
                  className="h-7 w-7 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] flex items-center justify-center text-[#64748B] dark:text-[#94A3B8] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setCalendarCursor(new Date());
                    setSelectedDayIso(null);
                  }}
                  className="h-7 px-2 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] text-[11px] font-medium text-slate-700 dark:text-[#F8FAFC] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
                >
                  Today
                </button>
                <button
                  type="button"
                  aria-label="Next period"
                  onClick={() => handleStepCalendar(1)}
                  className="h-7 w-7 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] flex items-center justify-center text-[#64748B] dark:text-[#94A3B8] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>

          {/* Expandable Compact Month Mini-Grid (only rendered when Month toggle selected) */}
          {calendarMode === 'month' && (
            <div className="border-t border-[rgba(15,23,42,0.06)] dark:border-[#1E293B]">
              <div className="grid grid-cols-7 border-b border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] bg-[#F4F7FA] dark:bg-[#161F30]">
                {WEEKDAYS.map((day) => (
                  <div
                    key={day}
                    className="py-1 px-2 text-[10px] font-semibold uppercase tracking-[0.04em] text-[#64748B] dark:text-[#94A3B8]"
                  >
                    {day}
                  </div>
                ))}
              </div>
              <div className="grid grid-cols-7">
                {calendarDays.map(({ date, inMonth }) => {
                  const key = toLocalDayKey(date);
                  const dayEvents = eventsByDay.get(key) || [];
                  const isSelected = selectedDayIso === key;
                  const isToday = key === todayKey;
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => {
                        setUndatedOnly(false);
                        setSelectedDayIso((prev) => (prev === key ? null : key));
                      }}
                      className={`h-7 px-2 text-left border-b border-r border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] transition-colors cursor-pointer flex items-center justify-between gap-1 ${
                        isSelected
                          ? 'bg-[#EFF6FF] dark:bg-[#172554]/60'
                          : inMonth
                            ? 'bg-white dark:bg-[#0F1623] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30]'
                            : 'bg-[#F4F7FA]/60 dark:bg-[#090D16]/60 text-[#64748B]/60'
                      }`}
                    >
                      <span
                        className={`text-[11px] font-mono tabular-nums leading-none ${
                          isToday
                            ? 'px-1 py-0.5 rounded bg-[#2563EB] dark:bg-[#3B82F6] text-white dark:text-[#090D16] font-semibold'
                            : inMonth
                              ? 'text-slate-900 dark:text-[#F8FAFC]'
                              : 'text-[#64748B]/60 dark:text-[#94A3B8]/50'
                        }`}
                      >
                        {date.getDate()}
                      </span>
                      {dayEvents.length > 0 && (
                        <span className="text-[10px] leading-none font-mono tabular-nums text-[#1D4ED8] dark:text-[#93C5FD] font-semibold">
                          {dayEvents.length}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 4. Primary History Timeline / Register (Occupies Majority of Screen Space) */}
      <div className="flex-1 min-h-0 studio-card overflow-hidden flex flex-col">
        {/* Desktop Table */}
        <div className="hidden md:block flex-1 min-h-0 overflow-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-[#F4F7FA] dark:bg-[#161F30]">
              <tr className="border-b border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] text-[11px] font-semibold uppercase tracking-[0.05em] text-[#64748B] dark:text-[#94A3B8]">
                <th className="py-2 px-3.5 whitespace-nowrap">Timestamp</th>
                <th className="py-2 px-3.5 whitespace-nowrap">Type</th>
                <th className="py-2 px-3.5">Record</th>
                <th className="py-2 px-3.5 whitespace-nowrap">Action</th>
                <th className="py-2 px-3.5 whitespace-nowrap">Stage / Outcome</th>
                <th className="py-2 px-3.5 whitespace-nowrap">Actor</th>
                <th className="py-2 px-3.5">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B]">
              {filtered.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="py-12 px-4 text-center text-[#64748B] dark:text-[#94A3B8]"
                  >
                    No CRM history events match your filters.
                  </td>
                </tr>
              ) : (
                filtered.map((ev) => (
                  <tr
                    key={ev.id}
                    onClick={() =>
                      setTimelineTarget({
                        entityKind: ev.entityKind,
                        entityId: ev.entityId,
                        entityLabel: ev.entityLabel,
                      })
                    }
                    className="hover:bg-[#F4F7FA]/80 dark:hover:bg-[#161F30]/80 transition-colors cursor-pointer"
                  >
                    <td className="py-2 px-3.5 font-mono tabular-nums whitespace-nowrap text-[#64748B] dark:text-[#94A3B8]">
                      {ev.timestampIso
                        ? new Date(ev.timestampIso).toLocaleString()
                        : 'Undated / Legacy'}
                    </td>
                    <td className="py-2 px-3.5 capitalize whitespace-nowrap text-slate-700 dark:text-[#94A3B8]">
                      {ev.entityKind}
                    </td>
                    <td className="py-2 px-3.5 font-medium text-slate-900 dark:text-[#F8FAFC]">
                      {ev.entityLabel}
                    </td>
                    <td className="py-2 px-3.5 whitespace-nowrap text-[#2563EB] dark:text-[#93C5FD] font-medium">
                      {ev.action}
                    </td>
                    <td className="py-2 px-3.5 whitespace-nowrap text-[#64748B] dark:text-[#94A3B8]">
                      {ev.stage || ev.outcome ? (
                        <span className="inline-flex items-center gap-1.5">
                          {ev.stage && <span>{ev.stage}</span>}
                          {ev.outcome && (
                            <span
                              className={`text-[11px] font-semibold ${
                                ev.outcome === 'Won'
                                  ? 'text-[#059669] dark:text-[#6EE7B7]'
                                  : ev.outcome === 'Lost'
                                    ? 'text-[#DC2626] dark:text-[#FDA4AF]'
                                    : 'text-[#64748B] dark:text-[#94A3B8]'
                              }`}
                            >
                              · {ev.outcome}
                            </span>
                          )}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="py-2 px-3.5 whitespace-nowrap text-[#64748B] dark:text-[#94A3B8]">
                      {ev.actorName || ev.actorUid || 'Not recorded'}
                    </td>
                    <td className="py-2 px-3.5 text-[#64748B] dark:text-[#94A3B8] max-w-xs truncate">
                      {ev.details || '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile Compact History List (< md) */}
        <div className="md:hidden flex-1 min-h-0 overflow-y-auto divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B]">
          {filtered.length === 0 ? (
            <div className="p-6 text-center text-xs text-[#64748B] dark:text-[#94A3B8]">
              No CRM history events match your filters.
            </div>
          ) : (
            filtered.map((ev) => (
              <button
                key={ev.id}
                type="button"
                onClick={() =>
                  setTimelineTarget({
                    entityKind: ev.entityKind,
                    entityId: ev.entityId,
                    entityLabel: ev.entityLabel,
                  })
                }
                className="w-full p-3 text-left space-y-1 hover:bg-[#F4F7FA]/80 dark:hover:bg-[#161F30]/80 cursor-pointer"
              >
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="font-semibold text-[#2563EB] dark:text-[#93C5FD]">
                    {ev.action}
                  </span>
                  <span className="font-mono tabular-nums text-[#64748B] dark:text-[#94A3B8]">
                    {ev.timestampIso
                      ? new Date(ev.timestampIso).toLocaleDateString()
                      : 'Undated'}
                  </span>
                </div>
                <p className="text-xs font-medium text-slate-900 dark:text-[#F8FAFC] truncate">
                  {ev.entityLabel}{' '}
                  <span className="font-normal text-[#64748B] dark:text-[#94A3B8] capitalize">
                    ({ev.entityKind})
                  </span>
                </p>
                {ev.details && (
                  <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8] truncate">
                    {ev.details}
                  </p>
                )}
              </button>
            ))
          )}
        </div>

        <div className="px-3.5 py-2 border-t border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] bg-[#F4F7FA]/70 dark:bg-[#161F30]/70 text-[11px] font-mono tabular-nums text-[#64748B] dark:text-[#94A3B8] flex items-center justify-between">
          <span>
            {filtered.length} {filtered.length === 1 ? 'event' : 'events'}
          </span>
          <span>Click any row to inspect lifecycle timeline</span>
        </div>
      </div>

      {/* Record Lifecycle Timeline Drawer */}
      {timelineTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Record lifecycle timeline"
          className="fixed inset-0 z-50 flex justify-end"
          data-testid="history-timeline-drawer"
        >
          <div
            className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs"
            onClick={() => setTimelineTarget(null)}
            aria-hidden="true"
          />
          <div
            ref={timelineDialogRef}
            tabIndex={-1}
            className="relative z-10 w-full max-w-md h-full studio-drawer flex flex-col outline-none"
          >
            <div className="px-5 py-4 border-b border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[11px] uppercase tracking-wider font-semibold text-[#64748B] dark:text-[#94A3B8]">
                  {timelineTarget.entityKind} Lifecycle
                </p>
                <h3 className="text-base font-semibold text-slate-900 dark:text-[#F8FAFC] truncate mt-0.5">
                  {timelineTarget.entityLabel}
                </h3>
              </div>
              <button
                type="button"
                aria-label="Close timeline drawer"
                onClick={() => setTimelineTarget(null)}
                className="p-1.5 studio-btn text-[#64748B] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-3">
              {timelineEvents.length === 0 ? (
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                  No recorded lifecycle events for this record.
                </p>
              ) : (
                timelineEvents.map((ev) => (
                  <div key={ev.id} className="studio-card-subtle p-3.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#2563EB] dark:text-[#93C5FD]">
                        {ev.action}
                      </span>
                      <span className="text-[11px] font-mono tabular-nums text-[#64748B] dark:text-[#94A3B8] inline-flex items-center gap-1">
                        <Clock className="w-3 h-3" />
                        {ev.timestampIso
                          ? new Date(ev.timestampIso).toLocaleString()
                          : 'Undated / Legacy'}
                      </span>
                    </div>
                    {ev.details && (
                      <p className="text-xs text-slate-700 dark:text-[#F8FAFC]">{ev.details}</p>
                    )}
                    <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                      Actor: {ev.actorName || ev.actorUid || 'Not recorded'}
                    </p>
                  </div>
                ))
              )}
            </div>

            {onSelectRecord &&
              (timelineTarget.entityKind === 'contact' ||
                timelineTarget.entityKind === 'company' ||
                timelineTarget.entityKind === 'deal') && (
                <div className="p-4 border-t border-[rgba(15,23,42,0.06)] dark:border-[#1E293B]">
                  <button
                    type="button"
                    onClick={() => {
                      const target = timelineTarget;
                      setTimelineTarget(null);
                      onSelectRecord(
                        target.entityKind as 'contact' | 'company' | 'deal',
                        target.entityId
                      );
                    }}
                    className="w-full h-9 studio-btn bg-[#2563EB] dark:bg-[#3B82F6] text-white dark:text-[#090D16] text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <span>Open Record Details</span>
                    <ExternalLink className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
          </div>
        </div>
      )}
    </div>
  );
};
