import { Activity, Company, Contact, Deal, Quote } from '../types/crm';

export type CrmHistoryEntityKind = 'contact' | 'company' | 'deal' | 'activity' | 'quote' | 'team';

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
}

const HISTORY_STORAGE_KEY_PREFIX = 'veylo_crm_history_v1::';
const MAX_HISTORY_EVENTS = 2500;

/**
 * Append-only, deduplicated CRM History ledger backed strictly by browser/BYOS local store
 * (ZERO Firestore storage of CRM lifecycle events).
 * Never fabricates timestamps when source records lack dates — stores null instead.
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
      map.set(ev.eventKey, ev);
    }
  };

  for (const existing of params.persistedEvents || []) {
    addEvent(existing);
  }

  for (const c of params.contacts) {
    const label = `${c.firstName} ${c.lastName}`.trim() || c.email || c.id;
    addEvent({
      id: `hist_contact_created_${c.id}`,
      eventKey: `contact:${c.id}:created`,
      entityKind: 'contact',
      entityId: c.id,
      entityLabel: label,
      action: 'Created',
      actorUid: c.ownerId,
      timestampIso: normalizeRealDateIso(c.createdAt),
      details: c.companyName ? `Company: ${c.companyName}` : undefined,
    });
    if (c.updatedAt && c.updatedAt !== c.createdAt) {
      addEvent({
        id: `hist_contact_updated_${c.id}_${String(c.updatedAt)}`,
        eventKey: `contact:${c.id}:updated:${String(c.updatedAt)}`,
        entityKind: 'contact',
        entityId: c.id,
        entityLabel: label,
        action: 'Updated',
        actorUid: c.ownerId,
        timestampIso: normalizeRealDateIso(c.updatedAt),
        details: `Stage: ${c.lifecycleStage} · Status: ${c.leadStatus}`,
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
      actorUid: co.ownerId,
      timestampIso: normalizeRealDateIso(co.createdAt),
      details: co.industry ? `Industry: ${co.industry}` : undefined,
    });
  }

  for (const d of params.deals) {
    addEvent({
      id: `hist_deal_created_${d.id}`,
      eventKey: `deal:${d.id}:created`,
      entityKind: 'deal',
      entityId: d.id,
      entityLabel: d.title || d.id,
      action: 'Created',
      actorUid: d.ownerId,
      timestampIso: normalizeRealDateIso(d.createdAt),
      details: `Stage: ${d.stage} · Status: ${d.status}`,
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
        actorUid: d.ownerId,
        timestampIso: closedDate,
        details: d.lostReason ? `Reason: ${d.lostReason}` : `Stage: ${d.stage}`,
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
      actorUid: a.ownerId,
      timestampIso: normalizeRealDateIso(a.createdAt || a.dueDate),
      details: a.dealTitle ? `Deal: ${a.dealTitle}` : a.contactName ? `Contact: ${a.contactName}` : undefined,
    });
    if (a.status === 'Completed') {
      addEvent({
        id: `hist_activity_done_${a.id}`,
        eventKey: `activity:${a.id}:completed`,
        entityKind: 'activity',
        entityId: a.id,
        entityLabel: a.subject || a.id,
        action: 'Completed',
        actorUid: a.ownerId,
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
      actorUid: q.ownerId,
      timestampIso: normalizeRealDateIso(q.createdAt || q.issueDate),
      details: `Status: ${q.status}`,
    });
    if (q.status === 'Paid' || q.status === 'Accepted') {
      addEvent({
        id: `hist_quote_${q.status.toLowerCase()}_${q.id}`,
        eventKey: `quote:${q.id}:status:${q.status}`,
        entityKind: 'quote',
        entityId: q.id,
        entityLabel: `${q.number || q.id} · ${q.title}`,
        action: `${q.kind} ${q.status}`,
        actorUid: q.ownerId,
        timestampIso: normalizeRealDateIso(q.updatedAt),
        details: undefined,
      });
    }
  }

  return Array.from(map.values())
    .sort((a, b) => {
      if (a.timestampIso && b.timestampIso) {
        return b.timestampIso.localeCompare(a.timestampIso);
      }
      if (a.timestampIso && !b.timestampIso) return -1;
      if (!a.timestampIso && b.timestampIso) return 1;
      return a.entityLabel.localeCompare(b.entityLabel);
    })
    .slice(0, MAX_HISTORY_EVENTS);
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

export function appendByosCrmHistoryEvent(
  workspaceId: string,
  event: Omit<CrmHistoryEvent, 'id' | 'eventKey'> & { eventKey?: string }
): CrmHistoryEvent[] {
  const safeWs = workspaceId || 'default';
  const existing = loadByosCrmHistoryEvents(safeWs);
  const eventKey =
    event.eventKey ||
    `${event.entityKind}:${event.entityId}:${event.action}:${event.timestampIso || 'undated'}`;
  if (existing.some((e) => e.eventKey === eventKey)) {
    return existing;
  }
  const full: CrmHistoryEvent = {
    id: `hist_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    eventKey,
    entityKind: event.entityKind,
    entityId: event.entityId,
    entityLabel: event.entityLabel,
    action: event.action,
    actorUid: event.actorUid,
    actorName: event.actorName,
    timestampIso: normalizeRealDateIso(event.timestampIso),
    details: event.details,
  };
  const next = [full, ...existing].slice(0, MAX_HISTORY_EVENTS);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(`${HISTORY_STORAGE_KEY_PREFIX}${safeWs}`, JSON.stringify(next));
    }
  } catch {
    // Non-fatal if storage quota exceeded
  }
  return next;
}

export function loadByosCrmHistoryEvents(workspaceId: string): CrmHistoryEvent[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(`${HISTORY_STORAGE_KEY_PREFIX}${workspaceId || 'default'}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CrmHistoryEvent[]) : [];
  } catch {
    return [];
  }
}

export function formatHistoryCsv(events: CrmHistoryEvent[]): string {
  const escape = (val: string) => `"${val.replace(/"/g, '""')}"`;
  const header = ['Timestamp', 'Record Type', 'Record', 'Action', 'Actor', 'Details'];
  const rows = events.map((ev) => [
    escape(ev.timestampIso || 'Not recorded'),
    escape(ev.entityKind),
    escape(ev.entityLabel),
    escape(ev.action),
    escape(ev.actorName || ev.actorUid || ''),
    escape(ev.details || ''),
  ]);
  return [header.join(','), ...rows.map((r) => r.join(','))].join('\n');
}
