import { Activity, Company, Contact, Deal, Quote } from '../types/crm';
import {
  buildPartitionKey,
  listCrmHistoryFromStore,
  saveCrmHistoryEventToStore,
} from './indexedDbStore';
import { sanitizeCsvCell } from './sanitization';

export type CrmHistoryEntityKind = 'contact' | 'company' | 'deal' | 'activity' | 'quote' | 'team';
export type CrmHistoryOutcome = 'Won' | 'Lost' | 'Open';
export type CrmHistoryDateRange = '7d' | '30d' | '90d' | 'ytd' | 'all' | 'custom';

export interface CrmHistoryEvent {
  id: string;
  eventKey: string;
  entityKind: CrmHistoryEntityKind;
  entityId: string;
  entityLabel: string;
  action: string;
  actorUid?: string;
  actorName?: string;
  timestampIso: string | null;
  details?: string;
  stage?: string;
  outcome?: CrmHistoryOutcome;
  currencyCode?: string;
  value?: number;
}

export interface CrmHistoryFilterState {
  search: string;
  kind: 'all' | CrmHistoryEntityKind;
  outcome: 'all' | CrmHistoryOutcome;
  stage: string;
  owner: string;
  currency: string;
  dateRange: CrmHistoryDateRange;
  customStart?: string;
  customEnd?: string;
  selectedDayIso?: string | null;
  undatedOnly?: boolean;
}

export interface CrmHistoryKpis {
  totalEvents: number;
  dealsWon: number;
  dealsLost: number;
  dealsOpen: number;
  quotesInvoices: number;
  undatedCount: number;
}

const MAX_HISTORY_EVENTS = 2500;
const memoryHistoryCache = new Map<string, CrmHistoryEvent[]>();

/**
 * Generates a deterministic FNV-1a hex ID from an eventKey so repeated builds
 * and cross-device syncs produce identical IDs with zero randomness.
 */
export function deterministicHistoryId(eventKey: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < eventKey.length; i++) {
    hash ^= eventKey.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const hex = (hash >>> 0).toString(16).padStart(8, '0');
  const safeSlug = eventKey.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 48);
  return `hist_${safeSlug}_${hex}`;
}

export function normalizeRealDateIso(raw?: string | Date | null): string | null {
  if (!raw) return null;
  if (raw instanceof Date) {
    return Number.isFinite(raw.getTime()) ? raw.toISOString() : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function getOutcomeForDealStatus(status: Deal['status']): CrmHistoryOutcome {
  if (status === 'Won') return 'Won';
  if (status === 'Lost') return 'Lost';
  return 'Open';
}

/**
 * Deduplicated, deterministic CRM History builder backed strictly by BYOS records
 * (ZERO Firestore storage of CRM lifecycle events).
 * Never fabricates timestamps when source records lack dates — stores null instead
 * so records surface transparently under "Undated / Legacy".
 */
export function buildCrmHistoryFromRecords(params: {
  contacts: Contact[];
  companies: Company[];
  deals: Deal[];
  activities: Activity[];
  quotes: Quote[];
  persistedEvents?: CrmHistoryEvent[];
}): CrmHistoryEvent[] {
  const map = new Map<string, CrmHistoryEvent>();

  const addEvent = (ev: CrmHistoryEvent) => {
    if (!ev.eventKey) return;
    if (!map.has(ev.eventKey)) {
      map.set(ev.eventKey, {
        ...ev,
        id: ev.id || deterministicHistoryId(ev.eventKey),
        timestampIso: normalizeRealDateIso(ev.timestampIso),
      });
    }
  };

  for (const existing of params.persistedEvents || []) {
    addEvent(existing);
  }

  for (const c of params.contacts) {
    const label = `${c.firstName} ${c.lastName}`.trim() || c.email || c.id;
    const key = `contact:${c.id}:created`;
    addEvent({
      id: `hist_contact_created_${c.id}`,
      eventKey: key,
      entityKind: 'contact',
      entityId: c.id,
      entityLabel: label,
      action: 'Created',
      actorUid: c.ownerId || undefined,
      actorName: c.ownerName || undefined,
      timestampIso: normalizeRealDateIso(c.createdAt),
      details: c.companyName ? `Company: ${c.companyName}` : undefined,
      stage: c.lifecycleStage,
    });
    if (c.updatedAt && String(c.updatedAt) !== String(c.createdAt)) {
      const updatedIso = normalizeRealDateIso(c.updatedAt);
      const uKey = `contact:${c.id}:updated:${updatedIso || String(c.updatedAt)}`;
      addEvent({
        id: deterministicHistoryId(uKey),
        eventKey: uKey,
        entityKind: 'contact',
        entityId: c.id,
        entityLabel: label,
        action: 'Updated',
        actorUid: c.ownerId || undefined,
        actorName: c.ownerName || undefined,
        timestampIso: updatedIso,
        details: `Stage: ${c.lifecycleStage} · Status: ${c.leadStatus}`,
        stage: c.lifecycleStage,
      });
    }
  }

  for (const co of params.companies) {
    addEvent({
      id: `hist_company_created_${co.id}`,
      eventKey: `company:${co.id}:created`,
      entityKind: 'company',
      entityId: co.id,
      entityLabel: co.name || co.id,
      action: 'Created',
      actorUid: co.ownerId || undefined,
      actorName: co.ownerName || undefined,
      timestampIso: normalizeRealDateIso(co.createdAt),
      details: co.industry ? `Industry: ${co.industry}` : undefined,
    });
  }

  for (const d of params.deals) {
    const outcome = getOutcomeForDealStatus(d.status);
    addEvent({
      id: `hist_deal_created_${d.id}`,
      eventKey: `deal:${d.id}:created`,
      entityKind: 'deal',
      entityId: d.id,
      entityLabel: d.title || d.id,
      action: 'Created',
      actorUid: d.ownerId || undefined,
      actorName: d.ownerName || undefined,
      timestampIso: normalizeRealDateIso(d.createdAt),
      details: `Stage: ${d.stage} · Status: ${d.status}`,
      stage: d.stage,
      outcome,
      currencyCode: d.currencyCode || undefined,
      value: Number.isFinite(d.value) ? d.value : undefined,
    });
    if (d.status === 'Won' || d.status === 'Lost') {
      const closedDate = normalizeRealDateIso(d.updatedAt);
      addEvent({
        id: `hist_deal_${d.status.toLowerCase()}_${d.id}`,
        eventKey: `deal:${d.id}:status:${d.status}`,
        entityKind: 'deal',
        entityId: d.id,
        entityLabel: d.title || d.id,
        action: d.status === 'Won' ? 'Marked Won' : 'Marked Lost',
        actorUid: d.ownerId || undefined,
        actorName: d.ownerName || undefined,
        timestampIso: closedDate,
        details: d.lostReason ? `Reason: ${d.lostReason}` : `Stage: ${d.stage}`,
        stage: d.stage,
        outcome: d.status,
        currencyCode: d.currencyCode || undefined,
        value: Number.isFinite(d.value) ? d.value : undefined,
      });
    }
  }

  for (const a of params.activities) {
    addEvent({
      id: `hist_activity_created_${a.id}`,
      eventKey: `activity:${a.id}:created`,
      entityKind: 'activity',
      entityId: a.id,
      entityLabel: a.subject || a.type || a.id,
      action: `${a.type || 'Activity'} Logged`,
      actorUid: a.ownerId || undefined,
      actorName: a.ownerName || undefined,
      timestampIso: normalizeRealDateIso(a.createdAt || a.dueDate),
      details: a.dealTitle
        ? `Deal: ${a.dealTitle}`
        : a.contactName
          ? `Contact: ${a.contactName}`
          : undefined,
    });
    if (a.status === 'Completed') {
      addEvent({
        id: `hist_activity_done_${a.id}`,
        eventKey: `activity:${a.id}:completed`,
        entityKind: 'activity',
        entityId: a.id,
        entityLabel: a.subject || a.id,
        action: 'Completed',
        actorUid: a.ownerId || undefined,
        actorName: a.ownerName || undefined,
        timestampIso: normalizeRealDateIso(a.updatedAt),
        details: a.outcome || undefined,
      });
    }
  }

  for (const q of params.quotes) {
    addEvent({
      id: `hist_quote_created_${q.id}`,
      eventKey: `quote:${q.id}:created`,
      entityKind: 'quote',
      entityId: q.id,
      entityLabel: `${q.number || q.id} · ${q.title}`,
      action: `${q.kind} Created`,
      actorUid: q.ownerId || undefined,
      actorName: q.ownerName || undefined,
      timestampIso: normalizeRealDateIso(q.createdAt || q.issueDate),
      details: `Status: ${q.status}`,
      currencyCode: q.currencyCode || undefined,
      value: Number.isFinite(q.total) ? q.total : undefined,
    });
    if (q.status === 'Paid' || q.status === 'Accepted') {
      addEvent({
        id: `hist_quote_${q.status.toLowerCase()}_${q.id}`,
        eventKey: `quote:${q.id}:status:${q.status}`,
        entityKind: 'quote',
        entityId: q.id,
        entityLabel: `${q.number || q.id} · ${q.title}`,
        action: `${q.kind} ${q.status}`,
        actorUid: q.ownerId || undefined,
        actorName: q.ownerName || undefined,
        timestampIso: normalizeRealDateIso(q.updatedAt),
        currencyCode: q.currencyCode || undefined,
        value: Number.isFinite(q.total) ? q.total : undefined,
      });
    }
  }

  return sortHistoryEvents(Array.from(map.values())).slice(0, MAX_HISTORY_EVENTS);
}

export function sortHistoryEvents(
  events: CrmHistoryEvent[],
  dir: 'desc' | 'asc' = 'desc'
): CrmHistoryEvent[] {
  return [...events].sort((a, b) => {
    if (a.timestampIso && b.timestampIso) {
      return dir === 'desc'
        ? b.timestampIso.localeCompare(a.timestampIso)
        : a.timestampIso.localeCompare(b.timestampIso);
    }
    if (a.timestampIso && !b.timestampIso) return -1;
    if (!a.timestampIso && b.timestampIso) return 1;
    return a.entityLabel.localeCompare(b.entityLabel);
  });
}

export function mergeHistoryEvents(
  existing: CrmHistoryEvent[],
  incoming: CrmHistoryEvent[]
): CrmHistoryEvent[] {
  const byKey = new Map<string, CrmHistoryEvent>();
  for (const ev of [...existing, ...incoming]) {
    if (!ev.eventKey) continue;
    if (!byKey.has(ev.eventKey)) {
      byKey.set(ev.eventKey, {
        ...ev,
        id: ev.id || deterministicHistoryId(ev.eventKey),
        timestampIso: normalizeRealDateIso(ev.timestampIso),
      });
    }
  }
  return sortHistoryEvents(Array.from(byKey.values())).slice(0, MAX_HISTORY_EVENTS);
}

export function computeHistoryKpis(events: CrmHistoryEvent[]): CrmHistoryKpis {
  const wonDealIds = new Set<string>();
  const lostDealIds = new Set<string>();
  const openDealIds = new Set<string>();
  const quoteIds = new Set<string>();
  let undatedCount = 0;

  for (const ev of events) {
    if (!ev.timestampIso) undatedCount += 1;
    if (ev.entityKind === 'deal') {
      if (ev.outcome === 'Won') wonDealIds.add(ev.entityId);
      else if (ev.outcome === 'Lost') lostDealIds.add(ev.entityId);
      else if (ev.outcome === 'Open') openDealIds.add(ev.entityId);
    } else if (ev.entityKind === 'quote') {
      quoteIds.add(ev.entityId);
    }
  }

  return {
    totalEvents: events.length,
    dealsWon: wonDealIds.size,
    dealsLost: lostDealIds.size,
    dealsOpen: openDealIds.size,
    quotesInvoices: quoteIds.size,
    undatedCount,
  };
}

export function filterHistoryEvents(
  events: CrmHistoryEvent[],
  filters: CrmHistoryFilterState,
  now: Date = new Date()
): CrmHistoryEvent[] {
  const q = filters.search.trim().toLowerCase();
  const nowMs = now.getTime();
  let rangeStartMs: number | null = null;
  let rangeEndMs: number | null = null;

  if (filters.dateRange === '7d') rangeStartMs = nowMs - 7 * 86_400_000;
  else if (filters.dateRange === '30d') rangeStartMs = nowMs - 30 * 86_400_000;
  else if (filters.dateRange === '90d') rangeStartMs = nowMs - 90 * 86_400_000;
  else if (filters.dateRange === 'ytd') rangeStartMs = Date.UTC(now.getUTCFullYear(), 0, 1);
  else if (filters.dateRange === 'custom') {
    if (filters.customStart) {
      const s = Date.parse(filters.customStart);
      if (Number.isFinite(s)) rangeStartMs = s;
    }
    if (filters.customEnd) {
      const e = Date.parse(`${filters.customEnd}T23:59:59.999Z`);
      if (Number.isFinite(e)) rangeEndMs = e;
    }
  }

  return events.filter((ev) => {
    if (filters.kind !== 'all' && ev.entityKind !== filters.kind) return false;
    if (filters.outcome !== 'all' && ev.outcome !== filters.outcome) return false;
    if (filters.stage && filters.stage !== 'all' && ev.stage !== filters.stage) return false;
    if (filters.currency && filters.currency !== 'all' && ev.currencyCode !== filters.currency) {
      return false;
    }
    if (filters.owner && filters.owner !== 'all') {
      const ownerKey = ev.actorUid || ev.actorName || '';
      if (ownerKey !== filters.owner) return false;
    }
    if (filters.undatedOnly) {
      if (ev.timestampIso !== null) return false;
    } else if (filters.selectedDayIso) {
      if (!ev.timestampIso || ev.timestampIso.slice(0, 10) !== filters.selectedDayIso) {
        return false;
      }
    } else if (rangeStartMs !== null || rangeEndMs !== null) {
      if (!ev.timestampIso) return false;
      const ms = Date.parse(ev.timestampIso);
      if (!Number.isFinite(ms)) return false;
      if (rangeStartMs !== null && ms < rangeStartMs) return false;
      if (rangeEndMs !== null && ms > rangeEndMs) return false;
    }
    if (!q) return true;
    return (
      ev.entityLabel.toLowerCase().includes(q) ||
      ev.action.toLowerCase().includes(q) ||
      (ev.details || '').toLowerCase().includes(q) ||
      (ev.actorName || ev.actorUid || '').toLowerCase().includes(q) ||
      (ev.stage || '').toLowerCase().includes(q)
    );
  });
}

export function groupHistoryEventsByDay(events: CrmHistoryEvent[]): Map<string, CrmHistoryEvent[]> {
  const map = new Map<string, CrmHistoryEvent[]>();
  for (const ev of events) {
    if (!ev.timestampIso) continue;
    const dayKey = ev.timestampIso.slice(0, 10);
    const list = map.get(dayKey);
    if (list) list.push(ev);
    else map.set(dayKey, [ev]);
  }
  return map;
}

function buildFullHistoryEvent(
  event: Omit<CrmHistoryEvent, 'id' | 'eventKey'> & { eventKey?: string }
): CrmHistoryEvent {
  const normalizedTs = normalizeRealDateIso(event.timestampIso);
  const eventKey =
    event.eventKey ||
    `${event.entityKind}:${event.entityId}:${event.action}:${normalizedTs || 'undated'}`;
  return {
    id: deterministicHistoryId(eventKey),
    eventKey,
    entityKind: event.entityKind,
    entityId: event.entityId,
    entityLabel: event.entityLabel,
    action: event.action,
    actorUid: event.actorUid,
    actorName: event.actorName,
    timestampIso: normalizedTs,
    details: event.details,
    stage: event.stage,
    outcome: event.outcome,
    currencyCode: event.currencyCode,
    value: event.value,
  };
}

export async function loadByosCrmHistoryEventsAsync(
  workspaceId: string,
  uid?: string | null
): Promise<CrmHistoryEvent[]> {
  const partitionKey = buildPartitionKey(workspaceId || 'default', uid);
  const rows = await listCrmHistoryFromStore(partitionKey);
  const mapped: CrmHistoryEvent[] = rows.map((row) => ({
    id: row.id,
    eventKey: row.eventKey,
    entityKind: row.entityKind,
    entityId: row.entityId,
    entityLabel: row.entityLabel,
    action: row.action,
    actorUid: row.actorUid,
    actorName: row.actorName,
    timestampIso: normalizeRealDateIso(row.timestampIso),
    details: row.details,
    stage: row.stage,
    outcome: row.outcome,
    currencyCode: row.currencyCode,
    value: row.value,
  }));
  const sorted = sortHistoryEvents(mapped).slice(0, MAX_HISTORY_EVENTS);
  memoryHistoryCache.set(partitionKey, sorted);
  return sorted;
}

export async function appendByosCrmHistoryEventAsync(
  workspaceId: string,
  event: Omit<CrmHistoryEvent, 'id' | 'eventKey'> & { eventKey?: string },
  uid?: string | null
): Promise<CrmHistoryEvent[]> {
  const partitionKey = buildPartitionKey(workspaceId || 'default', uid);
  const existing = await loadByosCrmHistoryEventsAsync(workspaceId, uid).catch(
    () => memoryHistoryCache.get(partitionKey) || []
  );
  const full = buildFullHistoryEvent(event);
  if (existing.some((e) => e.eventKey === full.eventKey)) {
    return existing;
  }
  await saveCrmHistoryEventToStore({
    ...full,
    workspaceKey: partitionKey,
  });
  const next = sortHistoryEvents([full, ...existing]).slice(0, MAX_HISTORY_EVENTS);
  memoryHistoryCache.set(partitionKey, next);
  return next;
}

export function appendByosCrmHistoryEvent(
  workspaceId: string,
  event: Omit<CrmHistoryEvent, 'id' | 'eventKey'> & { eventKey?: string },
  uid?: string | null
): CrmHistoryEvent[] {
  const partitionKey = buildPartitionKey(workspaceId || 'default', uid);
  const existing = memoryHistoryCache.get(partitionKey) || [];
  const full = buildFullHistoryEvent(event);
  if (existing.some((e) => e.eventKey === full.eventKey)) {
    return existing;
  }
  const next = sortHistoryEvents([full, ...existing]).slice(0, MAX_HISTORY_EVENTS);
  memoryHistoryCache.set(partitionKey, next);
  void saveCrmHistoryEventToStore({
    ...full,
    workspaceKey: partitionKey,
  }).catch(() => undefined);
  return next;
}

export function loadByosCrmHistoryEvents(
  workspaceId: string,
  uid?: string | null
): CrmHistoryEvent[] {
  const partitionKey = buildPartitionKey(workspaceId || 'default', uid);
  return memoryHistoryCache.get(partitionKey) || [];
}

/**
 * RFC-4180 formula-safe CSV export that routes every cell through sanitizeCsvCell,
 * neutralizing formula triggers while preserving legitimate finite negative numbers.
 */
export function formatHistoryCsv(events: CrmHistoryEvent[]): string {
  const header = [
    'Timestamp',
    'Record Type',
    'Record',
    'Action',
    'Stage',
    'Outcome',
    'Currency',
    'Amount',
    'Actor',
    'Details',
  ];
  const rows = events.map((ev) => [
    sanitizeCsvCell(ev.timestampIso || 'Not recorded'),
    sanitizeCsvCell(ev.entityKind),
    sanitizeCsvCell(ev.entityLabel),
    sanitizeCsvCell(ev.action),
    sanitizeCsvCell(ev.stage || ''),
    sanitizeCsvCell(ev.outcome || ''),
    sanitizeCsvCell(ev.currencyCode || ''),
    sanitizeCsvCell(typeof ev.value === 'number' && Number.isFinite(ev.value) ? ev.value : ''),
    sanitizeCsvCell(ev.actorName || ev.actorUid || ''),
    sanitizeCsvCell(ev.details || ''),
  ]);
  return [header.map(sanitizeCsvCell).join(','), ...rows.map((r) => r.join(','))].join('\n');
}
