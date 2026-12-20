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

interface HistoryViewProps {
  workspaceId: string;
  currentUid?: string | null;
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  activities: Activity[];
  quotes: Quote[];
  persistedHistoryEvents?: CrmHistoryEvent[];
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
  const [indexedDbEvents, setIndexedDbEvents] = useState<CrmHistoryEvent[]>(() =>
    loadByosCrmHistoryEvents(workspaceId, currentUid)
  );

  // Calendar state: Month default with Week toggle
  const [calendarMode, setCalendarMode] = useState<'month' | 'week'>('month');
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
    let cancelled = false;
    void loadByosCrmHistoryEventsAsync(workspaceId, currentUid)
      .then((rows) => {
        if (!cancelled) {
          setIndexedDbEvents(rows);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [workspaceId, currentUid]);

  const allEvents = useMemo<CrmHistoryEvent[]>(() => {
    const localPersisted =
      indexedDbEvents.length > 0
        ? indexedDbEvents
        : loadByosCrmHistoryEvents(workspaceId, currentUid);
    let mergedPersisted = [
      ...(persistedHistoryEvents || []),
      ...localPersisted,
    ];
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
    workspaceId,
    currentUid,
    indexedDbEvents,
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
      ? calendarCursor.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
      : `Week of ${calendarDays[0]?.date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;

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
      label: 'Total Events',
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
      label: 'Quotes & Invoices',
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
      label: 'Undated / Legacy',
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
      className="w-full max-w-none flex flex-col gap-3 md:h-[calc(100vh-6.5rem)] lg:h-[calc(100vh-7rem)] min-h-0"
      data-testid="crm-history-view"
    >
      {/* Locked Top Section: Header + 6 KPIs + Search & Filter Bar */}
      <div className="shrink-0 space-y-2.5">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div>
            <h1 className="text-lg font-semibold font-display tracking-[-0.02em] text-slate-900 dark:text-[#F8FAFC] flex items-center gap-2">
              <History className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
              <span>CRM History</span>
            </h1>
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-0.5">
              BYOS-backed record lifecycle timeline — missing source dates stay under Undated / Legacy.
            </p>
          </div>

          <button
            type="button"
            data-testid="history-export-csv-btn"
            onClick={handleExportCsv}
            className="h-8 px-3 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-xs font-medium text-slate-800 dark:text-[#F8FAFC] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export Safe CSV</span>
          </button>
        </div>

        {/* 1. Overview KPI Cards (Clickable Quick Filters — 0 credits) */}
        <div
          className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5"
          data-testid="history-kpi-grid"
        >
          {kpiCards.map((card) => (
            <button
              key={card.id}
              type="button"
              data-testid={`history-kpi-${card.id}`}
              onClick={card.onClick}
              className={`studio-card px-3 py-2.5 text-left transition-colors cursor-pointer ${
                card.active
                  ? 'border-[#2563EB] dark:border-[#3B82F6] bg-[#EFF6FF]/60 dark:bg-[#172554]/40'
                  : 'hover:bg-[#F4F7FA] dark:hover:bg-[#161F30]'
              }`}
            >
              <p className="text-[11px] font-medium text-[#64748B] dark:text-[#94A3B8] truncate">
                {card.label}
              </p>
              <p className={`text-lg font-semibold font-mono tabular-nums mt-0.5 leading-tight ${card.tone}`}>
                {card.value}
              </p>
            </button>
          ))}
        </div>

        {/* 2. Lifecycle Filter Toolbar */}
        <div className="studio-card p-2.5 space-y-2" data-testid="history-filter-toolbar">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px] max-w-sm">
            <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search records, actions, actors, or notes…"
              className="w-full h-9 pl-8 pr-3 text-xs studio-input"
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
                className={`px-2.5 py-1 text-xs font-medium studio-segmented-item cursor-pointer ${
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
            <div className="flex items-center gap-1.5">
              <input
                type="date"
                value={customStart}
                onChange={(e) => setCustomStart(e.target.value)}
                aria-label="Custom start date"
                className="h-9 px-2.5 text-xs studio-input"
              />
              <span className="text-xs text-[#64748B]">to</span>
              <input
                type="date"
                value={customEnd}
                onChange={(e) => setCustomEnd(e.target.value)}
                aria-label="Custom end date"
                className="h-9 px-2.5 text-xs studio-input"
              />
            </div>
          )}

          <button
            type="button"
            onClick={() => setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))}
            className="h-9 px-3 text-xs font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-slate-700 dark:text-[#F8FAFC] inline-flex items-center gap-1.5 cursor-pointer ml-auto"
          >
            {sortDir === 'desc' ? <ArrowDown className="w-3.5 h-3.5" /> : <ArrowUp className="w-3.5 h-3.5" />}
            <span>{sortDir === 'desc' ? 'Newest first' : 'Oldest first'}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Filter history by record type"
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as 'all' | CrmHistoryEntityKind)}
            className="h-8 px-2.5 text-xs studio-input"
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
            className="h-8 px-2.5 text-xs studio-input"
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
            className="h-8 px-2.5 text-xs studio-input"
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
            className="h-8 px-2.5 text-xs studio-input"
          >
            <option value="all">All Owners</option>
            {filterFacets.owners.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter history by currency"
            value={currencyFilter}
            onChange={(e) => setCurrencyFilter(e.target.value)}
            className="h-8 px-2.5 text-xs studio-input"
          >
            <option value="all">All Currencies</option>
            {filterFacets.currencies.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>

          {(selectedDayIso || undatedOnly) && (
            <button
              type="button"
              onClick={() => {
                setSelectedDayIso(null);
                setUndatedOnly(false);
              }}
              className="h-8 px-2.5 studio-tag text-xs font-medium bg-[#EFF6FF] dark:bg-[#172554] text-[#1D4ED8] dark:text-[#93C5FD] border border-[#2563EB]/20 inline-flex items-center gap-1 cursor-pointer"
            >
              <span>{undatedOnly ? 'Undated / Legacy' : `Day: ${selectedDayIso}`}</span>
              <X className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>
      </div>

      {/* Independently Scrollable Region Below Filters: Compact Calendar + Event Timeline */}
      <div className="flex-1 min-h-0 md:overflow-y-auto space-y-3 pr-0.5">
      {/* 3. Interactive Compact History Calendar (Month default with Week toggle) */}
      <div className="studio-card overflow-hidden" data-testid="history-calendar-card">
        <div className="px-3.5 py-2 border-b border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Calendar className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
            <h2 className="text-sm font-semibold text-slate-900 dark:text-[#F8FAFC]">
              {calendarTitle}
            </h2>
            {kpis.undatedCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setUndatedOnly(true);
                  setSelectedDayIso(null);
                }}
                className="px-2 py-0.5 studio-tag text-[11px] font-medium bg-[#FFFBEB] dark:bg-[#451A03] text-[#B45309] dark:text-[#FCD34D] cursor-pointer"
              >
                {kpis.undatedCount} Undated / Legacy
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <div className="studio-segmented inline-flex items-center gap-0.5">
              <button
                type="button"
                data-testid="history-calendar-month-btn"
                onClick={() => setCalendarMode('month')}
                className={`px-2.5 py-1 text-xs font-medium studio-segmented-item cursor-pointer ${
                  calendarMode === 'month'
                    ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]'
                    : 'text-[#64748B] dark:text-[#94A3B8]'
                }`}
              >
                Month
              </button>
              <button
                type="button"
                data-testid="history-calendar-week-btn"
                onClick={() => setCalendarMode('week')}
                className={`px-2.5 py-1 text-xs font-medium studio-segmented-item cursor-pointer ${
                  calendarMode === 'week'
                    ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]'
                    : 'text-[#64748B] dark:text-[#94A3B8]'
                }`}
              >
                Week
              </button>
            </div>

            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                aria-label="Previous period"
                onClick={() => handleStepCalendar(-1)}
                className="h-8 w-8 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] flex items-center justify-center text-[#64748B] dark:text-[#94A3B8] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
              >
                <ChevronLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setCalendarCursor(new Date());
                  setSelectedDayIso(null);
                }}
                className="h-8 px-2.5 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] text-xs font-medium text-slate-700 dark:text-[#F8FAFC] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
              >
                Today
              </button>
              <button
                type="button"
                aria-label="Next period"
                onClick={() => handleStepCalendar(1)}
                className="h-8 w-8 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] flex items-center justify-center text-[#64748B] dark:text-[#94A3B8] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-7 border-b border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] bg-[#F4F7FA] dark:bg-[#161F30]">
          {WEEKDAYS.map((day) => (
            <div
              key={day}
              className="py-1.5 px-2 text-[11px] font-semibold uppercase tracking-[0.04em] text-[#64748B] dark:text-[#94A3B8]"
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
                className={`${
                  calendarMode === 'week' ? 'min-h-[58px] p-2' : 'h-9 sm:h-10 px-2 py-1'
                } text-left border-b border-r border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] transition-colors cursor-pointer ${
                  isSelected
                    ? 'bg-[#EFF6FF] dark:bg-[#172554]/60'
                    : inMonth
                      ? 'bg-white dark:bg-[#0F1623] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30]'
                      : 'bg-[#F4F7FA]/60 dark:bg-[#090D16]/60 text-[#64748B]/60'
                }`}
              >
                <div className="flex items-center justify-between gap-1 h-full">
                  <span
                    className={`text-xs font-mono tabular-nums leading-none ${
                      isToday
                        ? 'px-1.5 py-0.5 studio-tag bg-[#2563EB] dark:bg-[#3B82F6] text-white dark:text-[#090D16] font-semibold'
                        : inMonth
                          ? 'text-slate-900 dark:text-[#F8FAFC] font-medium'
                          : 'text-[#64748B]/60 dark:text-[#94A3B8]/50'
                    }`}
                  >
                    {date.getDate()}
                  </span>
                  {dayEvents.length > 0 && (
                    <span className="text-[10px] leading-none font-mono tabular-nums px-1.5 py-0.5 studio-tag bg-[#EFF6FF] dark:bg-[#172554] text-[#1D4ED8] dark:text-[#93C5FD] font-semibold">
                      {dayEvents.length}
                    </span>
                  )}
                </div>
                {dayEvents.length > 0 && calendarMode === 'week' && (
                  <div className="mt-1.5 space-y-1">
                    {dayEvents.slice(0, 2).map((ev) => (
                      <div
                        key={ev.id}
                        className="text-[10px] truncate text-[#64748B] dark:text-[#94A3B8]"
                      >
                        {ev.action}: {ev.entityLabel}
                      </div>
                    ))}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* 4. Historical Spreadsheet Register */}
      <div className="studio-card overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] bg-[#F4F7FA] dark:bg-[#161F30] text-[11px] font-semibold uppercase tracking-[0.05em] text-[#64748B] dark:text-[#94A3B8]">
                <th className="py-2.5 px-3.5 whitespace-nowrap">Timestamp</th>
                <th className="py-2.5 px-3.5 whitespace-nowrap">Type</th>
                <th className="py-2.5 px-3.5">Record</th>
                <th className="py-2.5 px-3.5 whitespace-nowrap">Action</th>
                <th className="py-2.5 px-3.5 whitespace-nowrap">Stage / Outcome</th>
                <th className="py-2.5 px-3.5 whitespace-nowrap">Actor</th>
                <th className="py-2.5 px-3.5">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B]">
              {filtered.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="py-10 px-4 text-center text-[#64748B] dark:text-[#94A3B8]"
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
                    <td className="py-2.5 px-3.5 font-mono tabular-nums whitespace-nowrap text-[#64748B] dark:text-[#94A3B8]">
                      {ev.timestampIso
                        ? new Date(ev.timestampIso).toLocaleString()
                        : 'Undated / Legacy'}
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
                    <td className="py-2.5 px-3.5 whitespace-nowrap text-[#64748B] dark:text-[#94A3B8]">
                      {ev.stage || ev.outcome ? (
                        <span className="inline-flex items-center gap-1.5">
                          {ev.stage && <span>{ev.stage}</span>}
                          {ev.outcome && (
                            <span
                              className={`px-1.5 py-0.5 studio-tag text-[10px] font-semibold ${
                                ev.outcome === 'Won'
                                  ? 'bg-[#ECFDF5] dark:bg-[#064E3B] text-[#059669] dark:text-[#6EE7B7]'
                                  : ev.outcome === 'Lost'
                                    ? 'bg-[#FEF2F2] dark:bg-[#4C0519] text-[#DC2626] dark:text-[#FDA4AF]'
                                    : 'bg-[#F4F7FA] dark:bg-[#161F30] text-[#64748B] dark:text-[#94A3B8]'
                              }`}
                            >
                              {ev.outcome}
                            </span>
                          )}
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="py-2.5 px-3.5 whitespace-nowrap text-[#64748B] dark:text-[#94A3B8]">
                      {ev.actorName || ev.actorUid || 'Not recorded'}
                    </td>
                    <td className="py-2.5 px-3.5 text-[#64748B] dark:text-[#94A3B8]">
                      {ev.details || '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <div className="px-3.5 py-2 border-t border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] bg-[#F4F7FA]/70 dark:bg-[#161F30]/70 text-[11px] font-mono tabular-nums text-[#64748B] dark:text-[#94A3B8] flex items-center justify-between">
          <span>
            {filtered.length} {filtered.length === 1 ? 'event' : 'events'}
          </span>
          <span>Click any row to inspect lifecycle timeline</span>
        </div>
      </div>
      </div>

      {/* Record Lifecycle Timeline Drawer (16px radius) */}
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
                  <div
                    key={ev.id}
                    className="studio-card-subtle p-3.5 space-y-1"
                  >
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
