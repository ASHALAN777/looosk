import { getAuthRequestHeaders } from './authHeaders';
import type { GoogleCalendarConnectionStatus, SchedulerBookingRecord } from '../types/crm';

export interface NativeBookingLinkApiRecord {
  id: string;
  workspaceId: string;
  workspaceName?: string;
  publicToken: string;
  publicUrl: string;
  slug: string;
  title: string;
  description: string;
  durationMinutes: number;
  locationOrUrl: string;
  timezone: string;
  availableDays: string[];
  startHour: number;
  endHour: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  minNoticeMinutes: number;
  bookingWindowDays: number;
  enableMeet: boolean;
  createLeadDeal: boolean;
  hostUid: string;
  hostName: string;
  hostEmail: string;
  calendarId: string;
  active: boolean;
  bookingsCount: number;
  customFieldIds: string[];
  createdAtIso: string;
  updatedAtIso: string;
}

export interface GoogleCalendarOption {
  id: string;
  summary: string;
  primary: boolean;
  timeZone?: string;
  accessRole?: string;
  conferenceSolutionTypes?: string[];
  supportsMeet?: boolean;
}

export interface MicrosoftCalendarConnectionStatus {
  connected: boolean;
  status: 'connected' | 'revoked' | 'error' | 'disconnected';
  email: string | null;
  selectedCalendarId: string | null;
  selectedCalendarSummary: string | null;
  grantedScopes: string[];
  updatedAtIso: string | null;
  lastError: string | null;
}

export interface MicrosoftCalendarOption {
  id: string;
  name: string;
  isDefaultCalendar: boolean;
  canEdit: boolean;
}

export interface CalendarSlotItem {
  startIso: string;
  endIso: string;
  label: string;
  hostDate: string;
}

export interface PublicSchedulerMetadata {
  id: string;
  title: string;
  description: string;
  durationMinutes: number;
  timezone: string;
  availableDays: string[];
  startHour: number;
  endHour: number;
  minNoticeMinutes: number;
  bookingWindowDays: number;
  enableMeet: boolean;
  hostName: string;
  customFields: Array<{ id: string; label: string; type: string; options: string[] }>;
  hostCalendarConnected: boolean;
}

export interface PublicManageBookingView {
  id: string;
  bookingLinkId: string;
  bookingLinkTitle: string;
  hostName: string;
  startIso: string;
  endIso: string;
  timezone: string;
  guestName: string;
  guestEmail: string;
  meetUri?: string | null;
  meetStatus: 'verified' | 'pending' | 'disabled' | 'failed';
  googleEventHtmlLink?: string | null;
  status: 'confirmed' | 'rescheduled' | 'cancelled';
  durationMinutes: number;
  availableDays: string[];
}

async function readJsonOrThrow<T>(resp: Response, fallbackMsg: string): Promise<T> {
  const data = (await resp.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!resp.ok) {
    throw new Error(data.error || fallbackMsg);
  }
  return data;
}

export async function fetchGoogleCalendarStatus(): Promise<GoogleCalendarConnectionStatus> {
  const headers = await getAuthRequestHeaders();
  const resp = await fetch('/api/calendar/google/status', { headers });
  const data = await readJsonOrThrow<{ ok: boolean; connection: GoogleCalendarConnectionStatus }>(
    resp,
    'Unable to check Google Calendar connection status.'
  );
  return data.connection;
}

export async function fetchGoogleCalendars(): Promise<{
  calendars: GoogleCalendarOption[];
  selectedCalendarId: string;
}> {
  const headers = await getAuthRequestHeaders();
  const resp = await fetch('/api/calendar/google/calendars', { headers });
  return readJsonOrThrow(resp, 'Unable to load Google calendars.');
}

export async function selectGoogleCalendar(
  calendarId: string,
  calendarSummary: string
): Promise<GoogleCalendarConnectionStatus> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/calendar/google/select', {
    method: 'POST',
    headers,
    body: JSON.stringify({ calendarId, calendarSummary }),
  });
  const data = await readJsonOrThrow<{ ok: boolean; connection: GoogleCalendarConnectionStatus }>(
    resp,
    'Unable to switch selected calendar.'
  );
  return data.connection;
}

export async function disconnectGoogleCalendar(): Promise<GoogleCalendarConnectionStatus> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/calendar/google/disconnect', {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  const data = await readJsonOrThrow<{ ok: boolean; connection: GoogleCalendarConnectionStatus }>(
    resp,
    'Unable to disconnect Google Calendar.'
  );
  return data.connection;
}

export async function fetchMicrosoftCalendarStatus(): Promise<MicrosoftCalendarConnectionStatus> {
  const headers = await getAuthRequestHeaders();
  const resp = await fetch('/api/calendar/microsoft/status', { headers });
  const data = await readJsonOrThrow<{ ok: boolean; connection: MicrosoftCalendarConnectionStatus }>(
    resp,
    'Unable to check Microsoft Calendar connection status.'
  );
  return data.connection;
}

export async function fetchMicrosoftCalendars(): Promise<{
  calendars: MicrosoftCalendarOption[];
  selectedCalendarId: string;
}> {
  const headers = await getAuthRequestHeaders();
  const resp = await fetch('/api/calendar/microsoft/calendars', { headers });
  return readJsonOrThrow(resp, 'Unable to load Microsoft calendars.');
}

export async function selectMicrosoftCalendar(
  calendarId: string,
  calendarSummary: string
): Promise<MicrosoftCalendarConnectionStatus> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/calendar/microsoft/select', {
    method: 'POST',
    headers,
    body: JSON.stringify({ calendarId, calendarSummary }),
  });
  const data = await readJsonOrThrow<{ ok: boolean; connection: MicrosoftCalendarConnectionStatus }>(
    resp,
    'Unable to switch selected Microsoft Calendar.'
  );
  return data.connection;
}

export async function disconnectMicrosoftCalendar(): Promise<MicrosoftCalendarConnectionStatus> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/calendar/microsoft/disconnect', {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  const data = await readJsonOrThrow<{ ok: boolean; connection: MicrosoftCalendarConnectionStatus }>(
    resp,
    'Unable to disconnect Microsoft Calendar.'
  );
  return data.connection;
}

export async function fetchNativeBookingLinks(): Promise<NativeBookingLinkApiRecord[]> {
  const headers = await getAuthRequestHeaders();
  const resp = await fetch('/api/calendar/links', { headers });
  const data = await readJsonOrThrow<{ ok: boolean; links: NativeBookingLinkApiRecord[] }>(
    resp,
    'Unable to load booking links.'
  );
  return data.links || [];
}

export async function saveNativeBookingLink(
  input: Record<string, unknown>
): Promise<NativeBookingLinkApiRecord> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch('/api/calendar/links', {
    method: 'POST',
    headers,
    body: JSON.stringify(input),
  });
  const data = await readJsonOrThrow<{ ok: boolean; link: NativeBookingLinkApiRecord }>(
    resp,
    'Unable to save booking link.'
  );
  return data.link;
}

export async function patchNativeBookingLink(
  linkId: string,
  patch: Record<string, unknown>
): Promise<NativeBookingLinkApiRecord> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch(`/api/calendar/links/${encodeURIComponent(linkId)}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(patch),
  });
  const data = await readJsonOrThrow<{ ok: boolean; link: NativeBookingLinkApiRecord }>(
    resp,
    'Unable to update booking link.'
  );
  return data.link;
}

export async function regenerateNativeLinkToken(linkId: string): Promise<NativeBookingLinkApiRecord> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch(
    `/api/calendar/links/${encodeURIComponent(linkId)}/regenerate-token`,
    { method: 'POST', headers, body: JSON.stringify({}) }
  );
  const data = await readJsonOrThrow<{ ok: boolean; link: NativeBookingLinkApiRecord }>(
    resp,
    'Unable to regenerate booking URL.'
  );
  return data.link;
}

export async function deleteNativeBookingLink(linkId: string): Promise<void> {
  const headers = await getAuthRequestHeaders();
  const resp = await fetch(`/api/calendar/links/${encodeURIComponent(linkId)}`, {
    method: 'DELETE',
    headers,
  });
  await readJsonOrThrow(resp, 'Unable to delete booking link.');
}

export async function fetchCalendarBookings(): Promise<SchedulerBookingRecord[]> {
  const headers = await getAuthRequestHeaders();
  const resp = await fetch('/api/calendar/bookings', { headers });
  const data = await readJsonOrThrow<{ ok: boolean; bookings: SchedulerBookingRecord[] }>(
    resp,
    'Unable to load bookings.'
  );
  return data.bookings || [];
}

export async function fetchStaffLinkSlots(params: {
  linkId: string;
  date: string;
  timezone?: string;
  ignoreBookingId?: string;
}): Promise<{ hostTimezone: string; guestTimezone: string; slots: CalendarSlotItem[] }> {
  const headers = await getAuthRequestHeaders();
  const qs = new URLSearchParams({ date: params.date });
  if (params.timezone) qs.set('timezone', params.timezone);
  if (params.ignoreBookingId) qs.set('ignoreBookingId', params.ignoreBookingId);
  const resp = await fetch(
    `/api/calendar/links/${encodeURIComponent(params.linkId)}/slots?${qs.toString()}`,
    { headers }
  );
  return readJsonOrThrow(resp, 'Unable to check available time slots.');
}

export async function rescheduleStaffBooking(params: {
  bookingId: string;
  startIso: string;
  endIso: string;
  timezone?: string;
}): Promise<SchedulerBookingRecord> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch(
    `/api/calendar/bookings/${encodeURIComponent(params.bookingId)}/reschedule`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        startIso: params.startIso,
        endIso: params.endIso,
        timezone: params.timezone,
      }),
    }
  );
  const data = await readJsonOrThrow<{ ok: boolean; booking: SchedulerBookingRecord }>(
    resp,
    'Unable to reschedule meeting.'
  );
  return data.booking;
}

export async function cancelStaffBooking(
  bookingId: string,
  reason?: string
): Promise<SchedulerBookingRecord> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch(
    `/api/calendar/bookings/${encodeURIComponent(bookingId)}/cancel`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason }),
    }
  );
  const data = await readJsonOrThrow<{ ok: boolean; booking: SchedulerBookingRecord }>(
    resp,
    'Unable to cancel meeting.'
  );
  return data.booking;
}

export async function retryBookingCrmSync(bookingId: string): Promise<SchedulerBookingRecord> {
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const resp = await fetch(
    `/api/calendar/bookings/${encodeURIComponent(bookingId)}/retry-sync`,
    { method: 'POST', headers, body: JSON.stringify({}) }
  );
  const data = await readJsonOrThrow<{ ok: boolean; booking: SchedulerBookingRecord }>(
    resp,
    'Unable to retry CRM sync.'
  );
  return data.booking;
}

// Public guest endpoints
export async function fetchPublicSchedulerLink(
  token: string
): Promise<PublicSchedulerMetadata> {
  const resp = await fetch(`/api/public/scheduler/${encodeURIComponent(token)}`);
  const data = await readJsonOrThrow<{ ok: boolean; link: PublicSchedulerMetadata }>(
    resp,
    'Booking link not found.'
  );
  return data.link;
}

export async function fetchPublicSchedulerSlots(
  token: string,
  date: string,
  timezone?: string
): Promise<{ hostTimezone: string; guestTimezone: string; slots: CalendarSlotItem[] }> {
  const qs = new URLSearchParams({ date });
  if (timezone) qs.set('timezone', timezone);
  const resp = await fetch(
    `/api/public/scheduler/${encodeURIComponent(token)}/slots?${qs.toString()}`
  );
  return readJsonOrThrow(resp, 'Unable to load available time slots.');
}

export async function bookPublicSchedulerSlot(
  token: string,
  payload: {
    startIso: string;
    endIso: string;
    timezone: string;
    guestName: string;
    guestEmail: string;
    guestCompany?: string;
    guestPhone?: string;
    guestNotes?: string;
    customValues?: Record<string, string>;
    idempotencyKey?: string;
  }
): Promise<{ booking: SchedulerBookingRecord; manageUrl: string }> {
  const resp = await fetch(`/api/public/scheduler/${encodeURIComponent(token)}/book`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(payload.idempotencyKey ? { 'Idempotency-Key': payload.idempotencyKey } : {}),
    },
    body: JSON.stringify(payload),
  });
  return readJsonOrThrow(resp, 'Unable to confirm booking.');
}

export async function fetchGuestBookingByManageToken(
  manageToken: string
): Promise<PublicManageBookingView> {
  const resp = await fetch(
    `/api/public/scheduler/booking/${encodeURIComponent(manageToken)}`
  );
  const data = await readJsonOrThrow<{ ok: boolean; booking: PublicManageBookingView }>(
    resp,
    'Booking management link is invalid or expired.'
  );
  return data.booking;
}

export async function fetchGuestManageSlots(
  manageToken: string,
  date: string,
  timezone?: string
): Promise<{ hostTimezone: string; guestTimezone: string; slots: CalendarSlotItem[] }> {
  const qs = new URLSearchParams({ date });
  if (timezone) qs.set('timezone', timezone);
  const resp = await fetch(
    `/api/public/scheduler/booking/${encodeURIComponent(manageToken)}/slots?${qs.toString()}`
  );
  return readJsonOrThrow(resp, 'Unable to load available reschedule times.');
}

export async function rescheduleGuestBooking(
  manageToken: string,
  payload: { startIso: string; endIso: string; timezone?: string }
): Promise<{ booking: Partial<SchedulerBookingRecord> }> {
  const resp = await fetch(
    `/api/public/scheduler/booking/${encodeURIComponent(manageToken)}/reschedule`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  return readJsonOrThrow(resp, 'Unable to reschedule meeting.');
}

export async function cancelGuestBooking(
  manageToken: string,
  reason?: string
): Promise<{ status: string }> {
  const resp = await fetch(
    `/api/public/scheduler/booking/${encodeURIComponent(manageToken)}/cancel`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    }
  );
  return readJsonOrThrow(resp, 'Unable to cancel meeting.');
}
