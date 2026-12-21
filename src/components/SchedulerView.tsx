import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CalendarCheck2,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  Link2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Send,
  SlidersHorizontal,
  Trash2,
  Unplug,
  Video,
  X,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { useAccessibleDialog } from '../hooks/useAccessibleDialog';
import {
  detectBookingProvider,
  toCalendarEmbedSrc,
  validateExternalBookingUrl,
} from '../lib/formConfig';
import { launchOAuthPopup } from '../lib/oauthPopup';
import {
  CalendarSlotItem,
  GoogleCalendarOption,
  NativeBookingLinkApiRecord,
  cancelStaffBooking,
  deleteNativeBookingLink,
  fetchCalendarBookings,
  fetchGoogleCalendarStatus,
  fetchGoogleCalendars,
  fetchNativeBookingLinks,
  fetchStaffLinkSlots,
  patchNativeBookingLink,
  regenerateNativeLinkToken,
  rescheduleStaffBooking,
  retryBookingCrmSync,
  saveNativeBookingLink,
  selectGoogleCalendar,
  disconnectGoogleCalendar,
} from '../lib/schedulerClient';
import {
  BookingLink,
  BookingProvider,
  CustomFieldDefinition,
  GoogleCalendarConnectionStatus,
  SchedulerBookingRecord,
} from '../types/crm';
import { offsetDaysISO, todayISO } from '../utils/formatters';
import { SelectedRecord } from './RecordDetailDrawer';

interface SchedulerViewProps {
  bookingLinks: BookingLink[];
  customFields: CustomFieldDefinition[];
  actions: CrmActions;
  onSelectRecord: (record: SelectedRecord) => void;
  onInsertIntoOutreach?: (bookingUrl: string, title: string) => void;
  workspaceName?: string;
  isDemoMode?: boolean;
  onRequireAuth?: () => void;
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const PROVIDER_LABELS: Record<BookingProvider, string> = {
  google_calendar: 'Google Calendar',
  google_meet: 'Google Meet',
};

type BookingFilterStatus = 'upcoming' | 'all' | 'past' | 'cancelled';
type SyncStateFilter = 'all' | 'verified_byos' | 'pending';

function toLocalIsoDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getBookingDayKey(isoString: string, timezone?: string): string {
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return isoString.slice(0, 10);
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || undefined,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return fmt.format(parsed);
  } catch {
    return toLocalIsoDate(parsed);
  }
}

function formatBookingDateTime(
  startIso: string,
  endIso: string,
  timezone?: string
): { dateLabel: string; timeRangeLabel: string } {
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (Number.isNaN(start.getTime())) {
    return { dateLabel: startIso.slice(0, 10), timeRangeLabel: '—' };
  }
  const tzOpt = timezone ? { timeZone: timezone } : {};
  try {
    const dateLabel = new Intl.DateTimeFormat(undefined, {
      ...tzOpt,
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(start);
    const startTime = new Intl.DateTimeFormat(undefined, {
      ...tzOpt,
      hour: 'numeric',
      minute: '2-digit',
    }).format(start);
    const endTime = Number.isNaN(end.getTime())
      ? ''
      : new Intl.DateTimeFormat(undefined, {
          ...tzOpt,
          hour: 'numeric',
          minute: '2-digit',
        }).format(end);
    return {
      dateLabel,
      timeRangeLabel: endTime ? `${startTime} – ${endTime}` : startTime,
    };
  } catch {
    return {
      dateLabel: start.toLocaleDateString(),
      timeRangeLabel: start.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
    };
  }
}

function getDefaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export const SchedulerView: React.FC<SchedulerViewProps> = ({
  bookingLinks,
  customFields,
  actions,
  onSelectRecord,
  onInsertIntoOutreach,
  workspaceName = 'Veylo CRM',
  isDemoMode = false,
  onRequireAuth,
}) => {
  const contactCustomFields = useMemo(
    () => customFields.filter((f) => f.entity === 'contact'),
    [customFields]
  );

  // Live Google Calendar + Native Scheduler backend state
  const [calendarConn, setCalendarConn] = useState<GoogleCalendarConnectionStatus>({
    connected: false,
    status: 'disconnected',
    email: null,
    selectedCalendarId: null,
    selectedCalendarSummary: null,
    grantedScopes: [],
    updatedAtIso: null,
    lastError: null,
  });
  const [calendars, setCalendars] = useState<GoogleCalendarOption[]>([]);
  const [nativeLinks, setNativeLinks] = useState<NativeBookingLinkApiRecord[]>([]);
  const [bookings, setBookings] = useState<SchedulerBookingRecord[]>([]);
  const [loadingBackend, setLoadingBackend] = useState(false);
  const [connectingOAuth, setConnectingOAuth] = useState(false);
  const [switchingCalendar, setSwitchingCalendar] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [backendError, setBackendError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Top filter & mini date-picker state
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<BookingFilterStatus>('upcoming');
  const [syncFilter, setSyncFilter] = useState<SyncStateFilter>('all');
  const [linkFilter, setLinkFilter] = useState<string>('all');
  const [selectedDateIso, setSelectedDateIso] = useState<string | null>(null);
  const [stripAnchorIso, setStripAnchorIso] = useState<string>(() => todayISO());

  // Row action state
  const [retryingBookingId, setRetryingBookingId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Slide-over drawers: Manage Links, Reschedule Booking, Cancel Booking, Log Manual Meeting, External Preview
  const [linksDrawerOpen, setLinksDrawerOpen] = useState(false);
  const [linkFormMode, setLinkFormMode] = useState<'none' | 'create' | 'edit'>('none');
  const [editingNativeLinkId, setEditingNativeLinkId] = useState<string | null>(null);
  const [editingExternalLinkId, setEditingExternalLinkId] = useState<string | null>(null);
  const [linkTypeDraft, setLinkTypeDraft] = useState<'native_google' | 'external'>('native_google');
  const [titleDraft, setTitleDraft] = useState('');
  const [slugDraft, setSlugDraft] = useState('');
  const [descriptionDraft, setDescriptionDraft] = useState('');
  const [providerDraft, setProviderDraft] = useState<BookingProvider>('google_calendar');
  const [externalUrlDraft, setExternalUrlDraft] = useState('');
  const [ownerDraft, setOwnerDraft] = useState('');
  const [durationDraft, setDurationDraft] = useState('30');
  const [timezoneDraft, setTimezoneDraft] = useState(() => getDefaultTimezone());
  const [startHourDraft, setStartHourDraft] = useState('9');
  const [endHourDraft, setEndHourDraft] = useState('17');
  const [availableDaysDraft, setAvailableDaysDraft] = useState<string[]>([
    'Mon',
    'Tue',
    'Wed',
    'Thu',
    'Fri',
  ]);
  const [bufferBeforeDraft, setBufferBeforeDraft] = useState('0');
  const [bufferAfterDraft, setBufferAfterDraft] = useState('0');
  const [minNoticeDraft, setMinNoticeDraft] = useState('60');
  const [bookingWindowDraft, setBookingWindowDraft] = useState('30');
  const [enableMeetDraft, setEnableMeetDraft] = useState(true);
  const [createLeadDealDraft, setCreateLeadDealDraft] = useState(false);
  const [locationDraft, setLocationDraft] = useState('Google Meet');
  const [mappedFieldIdsDraft, setMappedFieldIdsDraft] = useState<string[]>([]);
  const [savingLink, setSavingLink] = useState(false);
  const [linkFormError, setLinkFormError] = useState<string | null>(null);

  const selectedCalendarObj = useMemo(() => {
    const id = calendarConn.selectedCalendarId || calendars[0]?.id || 'primary';
    return calendars.find((c) => c.id === id || (id === 'primary' && c.primary)) || null;
  }, [calendars, calendarConn.selectedCalendarId]);
  const selectedCalendarSupportsMeet = selectedCalendarObj?.supportsMeet !== false;

  // External Embed Preview Modal (on-demand only)
  const [previewExternalLink, setPreviewExternalLink] = useState<BookingLink | null>(null);

  // Reschedule modal/drawer state
  const [rescheduleTarget, setRescheduleTarget] = useState<SchedulerBookingRecord | null>(null);
  const [rescheduleDate, setRescheduleDate] = useState(() => offsetDaysISO(1));
  const [rescheduleSlots, setRescheduleSlots] = useState<CalendarSlotItem[]>([]);
  const [rescheduleSelectedStart, setRescheduleSelectedStart] = useState<string>('');
  const [loadingRescheduleSlots, setLoadingRescheduleSlots] = useState(false);
  const [rescheduleError, setRescheduleError] = useState<string | null>(null);
  const [submittingReschedule, setSubmittingReschedule] = useState(false);

  // Cancel modal state
  const [cancelTarget, setCancelTarget] = useState<SchedulerBookingRecord | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [submittingCancel, setSubmittingCancel] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);

  // Manual CRM Log Meeting drawer state
  const [logMeetingOpen, setLogMeetingOpen] = useState(false);
  const [manualLinkId, setManualLinkId] = useState<string>(bookingLinks[0]?.id || '');
  const [manualDate, setManualDate] = useState<string>(() => offsetDaysISO(0));
  const [manualSlot, setManualSlot] = useState('10:00');
  const [guestFirst, setGuestFirst] = useState('');
  const [guestLast, setGuestLast] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [guestCompany, setGuestCompany] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [guestNotes, setGuestNotes] = useState('');
  const [guestCustomValues, setGuestCustomValues] = useState<Record<string, string>>({});
  const [submittingManual, setSubmittingManual] = useState(false);
  const [manualBookedResult, setManualBookedResult] = useState<{
    contactId: string;
    dealId: string;
  } | null>(null);

  const linksDrawerRef = useAccessibleDialog<HTMLDivElement>({
    isOpen: linksDrawerOpen,
    onClose: () => setLinksDrawerOpen(false),
  });
  const rescheduleDialogRef = useAccessibleDialog<HTMLDivElement>({
    isOpen: Boolean(rescheduleTarget),
    onClose: () => setRescheduleTarget(null),
  });
  const cancelDialogRef = useAccessibleDialog<HTMLDivElement>({
    isOpen: Boolean(cancelTarget),
    onClose: () => setCancelTarget(null),
  });
  const logMeetingRef = useAccessibleDialog<HTMLDivElement>({
    isOpen: logMeetingOpen,
    onClose: () => setLogMeetingOpen(false),
  });

  const loadBackendScheduler = useCallback(async () => {
    if (isDemoMode) return;
    setLoadingBackend(true);
    setBackendError(null);
    try {
      const [conn, links, booked] = await Promise.all([
        fetchGoogleCalendarStatus(),
        fetchNativeBookingLinks(),
        fetchCalendarBookings(),
      ]);
      setCalendarConn(conn);
      setNativeLinks(links);
      setBookings(booked);
      if (conn.connected) {
        const listRes = await fetchGoogleCalendars().catch(() => null);
        if (listRes) {
          setCalendars(listRes.calendars || []);
        }
      } else {
        setCalendars([]);
      }
    } catch (err) {
      setBackendError(err instanceof Error ? err.message : 'Unable to load Google Calendar data.');
    } finally {
      setLoadingBackend(false);
    }
  }, [isDemoMode]);

  useEffect(() => {
    void loadBackendScheduler();
  }, [loadBackendScheduler]);

  useEffect(() => {
    if (!manualLinkId && bookingLinks[0]?.id) {
      setManualLinkId(bookingLinks[0].id);
    }
  }, [bookingLinks, manualLinkId]);

  const handleCopy = (key: string, value: string) => {
    if (!value) return;
    void navigator.clipboard?.writeText(value);
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1800);
  };

  const handleConnectGoogleCalendar = async () => {
    if (isDemoMode) {
      onRequireAuth?.();
      return;
    }
    setConnectingOAuth(true);
    setBackendError(null);
    setStatusNotice(null);
    try {
      await launchOAuthPopup('google-calendar');
      await loadBackendScheduler();
      setStatusNotice('Google Calendar connected.');
    } catch (err) {
      setBackendError(err instanceof Error ? err.message : 'Unable to connect Google Calendar.');
    } finally {
      setConnectingOAuth(false);
    }
  };

  const handleDisconnectGoogleCalendar = async () => {
    if (isDemoMode) return;
    setDisconnecting(true);
    setBackendError(null);
    try {
      const next = await disconnectGoogleCalendar();
      setCalendarConn(next);
      setCalendars([]);
      setStatusNotice('Google Calendar disconnected.');
    } catch (err) {
      setBackendError(err instanceof Error ? err.message : 'Unable to disconnect Google Calendar.');
    } finally {
      setDisconnecting(false);
    }
  };

  const handleSelectCalendar = async (calendarId: string) => {
    const chosen = calendars.find((c) => c.id === calendarId);
    setSwitchingCalendar(true);
    setBackendError(null);
    try {
      const next = await selectGoogleCalendar(calendarId, chosen?.summary || calendarId);
      setCalendarConn(next);
      setStatusNotice(`Active calendar switched to ${chosen?.summary || calendarId}.`);
    } catch (err) {
      setBackendError(err instanceof Error ? err.message : 'Unable to update calendar selection.');
    } finally {
      setSwitchingCalendar(false);
    }
  };

  // Mini date strip (7 days starting at stripAnchorIso)
  const dateStripDays = useMemo(() => {
    const base = new Date(`${stripAnchorIso}T12:00:00`);
    const safeBase = Number.isNaN(base.getTime()) ? new Date() : base;
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(safeBase);
      d.setDate(safeBase.getDate() + i);
      const iso = toLocalIsoDate(d);
      return {
        iso,
        weekday: d.toLocaleDateString(undefined, { weekday: 'short' }),
        dayNum: d.getDate(),
        monthShort: d.toLocaleDateString(undefined, { month: 'short' }),
      };
    });
  }, [stripAnchorIso]);

  const bookingCountByDay = useMemo(() => {
    const map = new Map<string, number>();
    for (const b of bookings) {
      if (b.status === 'cancelled') continue;
      const dayKey = getBookingDayKey(b.startIso, b.timezone);
      map.set(dayKey, (map.get(dayKey) || 0) + 1);
    }
    return map;
  }, [bookings]);

  const stepDateStrip = (daysDelta: number) => {
    const base = new Date(`${stripAnchorIso}T12:00:00`);
    const safe = Number.isNaN(base.getTime()) ? new Date() : base;
    safe.setDate(safe.getDate() + daysDelta);
    setStripAnchorIso(toLocalIsoDate(safe));
  };

  const filteredBookings = useMemo(() => {
    const nowMs = Date.now();
    const q = search.trim().toLowerCase();
    const rows = bookings.filter((b) => {
      const startMs = new Date(b.startIso).getTime();
      const endMs = new Date(b.endIso).getTime();
      const effectiveEndMs = Number.isFinite(endMs) ? endMs : startMs;

      if (statusFilter === 'upcoming') {
        if (b.status === 'cancelled') return false;
        if (Number.isFinite(effectiveEndMs) && effectiveEndMs < nowMs - 15 * 60_000) return false;
      } else if (statusFilter === 'past') {
        if (b.status === 'cancelled') return false;
        if (!Number.isFinite(effectiveEndMs) || effectiveEndMs >= nowMs - 15 * 60_000) return false;
      } else if (statusFilter === 'cancelled') {
        if (b.status !== 'cancelled') return false;
      }

      if (syncFilter === 'verified_byos' && b.crmSyncState !== 'verified_byos') return false;
      if (syncFilter === 'pending' && b.crmSyncState === 'verified_byos') return false;
      if (linkFilter !== 'all' && b.bookingLinkId !== linkFilter) return false;

      if (selectedDateIso) {
        const dayKey = getBookingDayKey(b.startIso, b.timezone);
        if (dayKey !== selectedDateIso) return false;
      }

      if (q) {
        const hay = [
          b.guestName,
          b.guestEmail,
          b.guestCompany,
          b.bookingLinkTitle,
          b.hostName,
          b.hostEmail,
          b.guestNotes,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    rows.sort((a, b) => {
      const ams = new Date(a.startIso).getTime();
      const bms = new Date(b.startIso).getTime();
      if (statusFilter === 'upcoming') return ams - bms;
      return bms - ams;
    });
    return rows;
  }, [bookings, search, statusFilter, syncFilter, linkFilter, selectedDateIso]);

  const summaryCounts = useMemo(() => {
    const nowMs = Date.now();
    let upcoming = 0;
    let past = 0;
    let cancelled = 0;
    let syncPending = 0;
    for (const b of bookings) {
      if (b.crmSyncState !== 'verified_byos') syncPending += 1;
      if (b.status === 'cancelled') {
        cancelled += 1;
        continue;
      }
      const endMs = new Date(b.endIso).getTime();
      if (Number.isFinite(endMs) && endMs >= nowMs - 15 * 60_000) upcoming += 1;
      else past += 1;
    }
    return { upcoming, past, cancelled, syncPending, total: bookings.length };
  }, [bookings]);

  const handleRetrySync = async (bookingId: string) => {
    setRetryingBookingId(bookingId);
    setBackendError(null);
    try {
      const updated = await retryBookingCrmSync(bookingId);
      setBookings((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      if (updated.crmSyncState === 'verified_byos') {
        setStatusNotice(`Booking for ${updated.guestName} is now Confirmed & Saved in Cloud BYOS.`);
      } else {
        setBackendError(updated.crmSyncError || 'Cloud BYOS is still unavailable.');
      }
    } catch (err) {
      setBackendError(err instanceof Error ? err.message : 'Unable to retry CRM sync.');
    } finally {
      setRetryingBookingId(null);
    }
  };

  // Reschedule flow
  const loadSlotsForReschedule = useCallback(
    async (target: SchedulerBookingRecord, dateIso: string) => {
      setLoadingRescheduleSlots(true);
      setRescheduleError(null);
      setRescheduleSelectedStart('');
      try {
        const res = await fetchStaffLinkSlots({
          linkId: target.bookingLinkId,
          date: dateIso,
          timezone: target.timezone,
          ignoreBookingId: target.id,
        });
        setRescheduleSlots(res.slots || []);
      } catch (err) {
        setRescheduleSlots([]);
        setRescheduleError(err instanceof Error ? err.message : 'Unable to load open calendar slots.');
      } finally {
        setLoadingRescheduleSlots(false);
      }
    },
    []
  );

  const openRescheduleDrawer = (booking: SchedulerBookingRecord) => {
    const initialDate = offsetDaysISO(1);
    setRescheduleTarget(booking);
    setRescheduleDate(initialDate);
    setRescheduleSlots([]);
    setRescheduleSelectedStart('');
    setRescheduleError(null);
    void loadSlotsForReschedule(booking, initialDate);
  };

  const handleSubmitReschedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rescheduleTarget || !rescheduleSelectedStart) return;
    const chosen = rescheduleSlots.find((s) => s.startIso === rescheduleSelectedStart);
    if (!chosen) return;
    setSubmittingReschedule(true);
    setRescheduleError(null);
    try {
      const updated = await rescheduleStaffBooking({
        bookingId: rescheduleTarget.id,
        startIso: chosen.startIso,
        endIso: chosen.endIso,
        timezone: rescheduleTarget.timezone,
      });
      setBookings((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      setRescheduleTarget(null);
      setStatusNotice(`Rescheduled ${updated.guestName}'s meeting.`);
    } catch (err) {
      setRescheduleError(err instanceof Error ? err.message : 'Unable to reschedule booking.');
    } finally {
      setSubmittingReschedule(false);
    }
  };

  const handleSubmitCancel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cancelTarget) return;
    setSubmittingCancel(true);
    setCancelError(null);
    try {
      const updated = await cancelStaffBooking(cancelTarget.id, cancelReason.trim() || undefined);
      setBookings((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      setCancelTarget(null);
      setCancelReason('');
      setStatusNotice(`Cancelled meeting with ${updated.guestName}.`);
    } catch (err) {
      setCancelError(err instanceof Error ? err.message : 'Unable to cancel booking.');
    } finally {
      setSubmittingCancel(false);
    }
  };

  // Link creation / editing helpers
  const resetLinkForm = () => {
    setEditingNativeLinkId(null);
    setEditingExternalLinkId(null);
    setLinkTypeDraft(isDemoMode ? 'external' : 'native_google');
    setTitleDraft('');
    setSlugDraft('');
    setDescriptionDraft('');
    setProviderDraft('google_calendar');
    setExternalUrlDraft('');
    setOwnerDraft('');
    setDurationDraft('30');
    setTimezoneDraft(getDefaultTimezone());
    setStartHourDraft('9');
    setEndHourDraft('17');
    setAvailableDaysDraft(['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    setBufferBeforeDraft('0');
    setBufferAfterDraft('0');
    setMinNoticeDraft('60');
    setBookingWindowDraft('30');
    setEnableMeetDraft(true);
    setCreateLeadDealDraft(false);
    setLocationDraft('Google Meet');
    setMappedFieldIdsDraft([]);
    setLinkFormError(null);
  };

  const openCreateLinkForm = () => {
    resetLinkForm();
    setLinkFormMode('create');
    setLinksDrawerOpen(true);
  };

  const openEditNativeLink = (link: NativeBookingLinkApiRecord) => {
    resetLinkForm();
    setLinkFormMode('edit');
    setLinkTypeDraft('native_google');
    setEditingNativeLinkId(link.id);
    setTitleDraft(link.title);
    setSlugDraft(link.slug);
    setDescriptionDraft(link.description || '');
    setOwnerDraft(link.hostName || '');
    setDurationDraft(String(link.durationMinutes));
    setTimezoneDraft(link.timezone || getDefaultTimezone());
    setStartHourDraft(String(link.startHour));
    setEndHourDraft(String(link.endHour));
    setAvailableDaysDraft(link.availableDays || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    setBufferBeforeDraft(String(link.bufferBeforeMinutes || 0));
    setBufferAfterDraft(String(link.bufferAfterMinutes || 0));
    setMinNoticeDraft(String(link.minNoticeMinutes || 60));
    setBookingWindowDraft(String(link.bookingWindowDays || 30));
    setEnableMeetDraft(link.enableMeet !== false);
    setCreateLeadDealDraft(link.createLeadDeal === true);
    setLocationDraft(link.locationOrUrl || 'Google Meet');
    setMappedFieldIdsDraft(link.customFieldIds || []);
    setLinksDrawerOpen(true);
  };

  const openEditExternalLink = (link: BookingLink) => {
    resetLinkForm();
    setLinkFormMode('edit');
    setLinkTypeDraft('external');
    setEditingExternalLinkId(link.id);
    setTitleDraft(link.title);
    setSlugDraft(link.slug);
    setProviderDraft(link.provider === 'google_meet' ? 'google_meet' : 'google_calendar');
    setExternalUrlDraft(link.externalUrl || '');
    setOwnerDraft(link.ownerName || '');
    setDurationDraft(String(link.durationMinutes));
    setStartHourDraft(String(link.startHour));
    setEndHourDraft(String(link.endHour));
    setAvailableDaysDraft(link.availableDays || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
    setLocationDraft(link.locationOrUrl || 'Google Meet');
    setMappedFieldIdsDraft(link.customFieldIds || []);
    setLinksDrawerOpen(true);
  };

  const handleSaveLinkForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!titleDraft.trim()) {
      setLinkFormError('Meeting title is required.');
      return;
    }
    setLinkFormError(null);
    setSavingLink(true);

    try {
      if (linkTypeDraft === 'native_google') {
        if (isDemoMode) {
          onRequireAuth?.();
          return;
        }
        const selectedCustomFieldsSnapshot = contactCustomFields
          .filter((cf) => mappedFieldIdsDraft.includes(cf.id))
          .map((cf) => ({ id: cf.id, label: cf.label, type: cf.type, options: cf.options || [] }));

        const payload = {
          title: titleDraft.trim(),
          slug:
            slugDraft.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-') ||
            titleDraft.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          description: descriptionDraft.trim(),
          workspaceName,
          durationMinutes: Number(durationDraft) || 30,
          timezone: timezoneDraft.trim() || getDefaultTimezone(),
          startHour: Number(startHourDraft) || 9,
          endHour: Math.max((Number(startHourDraft) || 9) + 1, Number(endHourDraft) || 17),
          availableDays:
            availableDaysDraft.length > 0
              ? availableDaysDraft
              : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
          bufferBeforeMinutes: Number(bufferBeforeDraft) || 0,
          bufferAfterMinutes: Number(bufferAfterDraft) || 0,
          minNoticeMinutes: Number(minNoticeDraft) || 60,
          bookingWindowDays: Number(bookingWindowDraft) || 30,
          enableMeet: selectedCalendarSupportsMeet ? enableMeetDraft : false,
          createLeadDeal: createLeadDealDraft,
          locationOrUrl:
            selectedCalendarSupportsMeet && enableMeetDraft
              ? 'Google Meet'
              : locationDraft.trim() || 'Phone / Custom',
          hostName: ownerDraft.trim() || undefined,
          calendarId: calendarConn.selectedCalendarId || 'primary',
          customFieldIds: mappedFieldIdsDraft,
          customFieldsSnapshot: selectedCustomFieldsSnapshot,
        };

        const saved = editingNativeLinkId
          ? await patchNativeBookingLink(editingNativeLinkId, payload)
          : await saveNativeBookingLink(payload);

        setNativeLinks((prev) => {
          const exists = prev.some((l) => l.id === saved.id);
          return exists ? prev.map((l) => (l.id === saved.id ? saved : l)) : [saved, ...prev];
        });
        setLinkFormMode('none');
        setStatusNotice(`Saved Google Calendar link "${saved.title}".`);
      } else {
        let normalizedExternal = '';
        let resolvedProvider: BookingProvider = providerDraft;
        if (externalUrlDraft.trim()) {
          const check = validateExternalBookingUrl(externalUrlDraft.trim());
          if (!check.valid || !check.provider) {
            setLinkFormError(
              check.reason || 'Only Google Calendar and Google Meet links are supported.'
            );
            return;
          }
          normalizedExternal = check.normalizedUrl;
          resolvedProvider = check.provider;
        }
        const cleanSlug =
          slugDraft.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-') ||
          titleDraft.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');

        if (editingExternalLinkId) {
          await actions.updateBookingLink(editingExternalLinkId, {
            title: titleDraft.trim(),
            slug: cleanSlug,
            provider: resolvedProvider,
            externalUrl: normalizedExternal,
            ownerName: ownerDraft.trim() || 'Sales Team',
            durationMinutes: Number(durationDraft) || 30,
            locationOrUrl: locationDraft.trim() || 'Google Meet',
            availableDays:
              availableDaysDraft.length > 0
                ? availableDaysDraft
                : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
            startHour: Number(startHourDraft) || 9,
            endHour: Math.max((Number(startHourDraft) || 9) + 1, Number(endHourDraft) || 17),
            customFieldIds: mappedFieldIdsDraft,
          });
        } else {
          await actions.createBookingLink({
            slug: cleanSlug,
            title: titleDraft.trim(),
            provider: resolvedProvider,
            externalUrl: normalizedExternal,
            ownerName: ownerDraft.trim() || 'Sales Team',
            durationMinutes: Number(durationDraft) || 30,
            locationOrUrl: locationDraft.trim() || 'Google Meet',
            availableDays:
              availableDaysDraft.length > 0
                ? availableDaysDraft
                : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
            startHour: Number(startHourDraft) || 9,
            endHour: Math.max((Number(startHourDraft) || 9) + 1, Number(endHourDraft) || 17),
            active: true,
            bookingsCount: 0,
            customFieldIds: mappedFieldIdsDraft,
          });
        }
        setLinkFormMode('none');
        setStatusNotice('Saved external booking link.');
      }
    } catch (err) {
      setLinkFormError(err instanceof Error ? err.message : 'Unable to save booking link.');
    } finally {
      setSavingLink(false);
    }
  };

  // Manual CRM Meeting Logger (for Demo or saved Google Calendar / Google Meet links)
  const selectedManualLink = useMemo(
    () => bookingLinks.find((b) => b.id === manualLinkId) || bookingLinks[0] || null,
    [bookingLinks, manualLinkId]
  );

  const manualLinkSlots = useMemo(() => {
    if (!selectedManualLink) return ['09:00', '10:00', '11:00', '14:00', '15:00', '16:00'];
    const slots: string[] = [];
    const step = Math.max(15, selectedManualLink.durationMinutes);
    let minutes = selectedManualLink.startHour * 60;
    const endMinutes = selectedManualLink.endHour * 60;
    while (minutes + step <= endMinutes && slots.length < 12) {
      const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
      const mm = String(minutes % 60).padStart(2, '0');
      slots.push(`${hh}:${mm}`);
      minutes += Math.max(30, step);
    }
    return slots;
  }, [selectedManualLink]);

  const handleSubmitManualLog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedManualLink || !guestFirst.trim() || !guestLast.trim() || !guestEmail.trim()) return;
    setSubmittingManual(true);
    try {
      const res = await actions.bookMeetingSlot(selectedManualLink, {
        firstName: guestFirst.trim(),
        lastName: guestLast.trim(),
        email: guestEmail.trim(),
        companyName: guestCompany.trim(),
        phone: guestPhone.trim(),
        date: manualDate,
        slotTime: manualSlot || manualLinkSlots[0] || '10:00',
        notes: guestNotes.trim(),
        customValues: guestCustomValues,
      });
      setManualBookedResult(res);
      setGuestFirst('');
      setGuestLast('');
      setGuestEmail('');
      setGuestCompany('');
      setGuestPhone('');
      setGuestNotes('');
      setGuestCustomValues({});
    } finally {
      setSubmittingManual(false);
    }
  };

  const totalLinksCount = nativeLinks.length + bookingLinks.length;
  const activePreviewEmbedSrc =
    previewExternalLink?.externalUrl &&
    validateExternalBookingUrl(previewExternalLink.externalUrl).valid
      ? toCalendarEmbedSrc(
          validateExternalBookingUrl(previewExternalLink.externalUrl).normalizedUrl,
          previewExternalLink.provider ||
            detectBookingProvider(previewExternalLink.externalUrl)
        )
      : '';

  return (
    <div
      className="w-full max-w-none flex flex-col gap-2.5 md:h-[calc(100vh-6.5rem)] lg:h-[calc(100vh-7rem)] min-h-0"
      data-testid="crm-scheduler-view"
    >
      {/* 1. Compact Header + Google Calendar Account Strip */}
      <div className="shrink-0 space-y-2">
        <div className="studio-card px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5 min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <CalendarCheck2 className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6] shrink-0" />
              <h1 className="text-sm font-semibold font-display text-slate-900 dark:text-[#F8FAFC] whitespace-nowrap">
                Meeting Scheduler
              </h1>
            </div>

            <span className="text-slate-300 dark:text-slate-700 hidden sm:inline">·</span>

            {isDemoMode ? (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-[#64748B] dark:text-[#94A3B8]">
                  Demo mode — sign in to connect Google Calendar &amp; Google Meet
                </span>
                {onRequireAuth && (
                  <button
                    type="button"
                    onClick={onRequireAuth}
                    className="px-2.5 py-1 text-xs font-semibold text-white bg-[#2563EB] dark:bg-[#3B82F6] dark:text-[#090D16] rounded-md cursor-pointer"
                  >
                    Sign In
                  </button>
                )}
              </div>
            ) : calendarConn.connected ? (
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                  <span className="truncate max-w-[200px]">{calendarConn.email || 'Connected'}</span>
                </span>
                {calendars.length > 0 && (
                  <select
                    aria-label="Select active Google Calendar"
                    disabled={switchingCalendar}
                    value={calendarConn.selectedCalendarId || calendars[0]?.id || 'primary'}
                    onChange={(e) => void handleSelectCalendar(e.target.value)}
                    className="studio-input h-7 px-2 text-xs max-w-[190px]"
                  >
                    {calendars.map((cal) => (
                      <option key={cal.id} value={cal.id}>
                        {cal.summary}
                        {cal.primary ? ' (Primary)' : ''}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  disabled={disconnecting}
                  onClick={() => void handleDisconnectGoogleCalendar()}
                  className="h-7 px-2 text-[11px] font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] text-[#64748B] dark:text-[#94A3B8] hover:text-red-600 dark:hover:text-red-400 inline-flex items-center gap-1 cursor-pointer"
                >
                  <Unplug className="w-3 h-3" />
                  <span>{disconnecting ? 'Disconnecting…' : 'Disconnect'}</span>
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`text-xs ${
                    calendarConn.status === 'revoked' || calendarConn.status === 'error'
                      ? 'text-amber-700 dark:text-amber-400 font-medium'
                      : 'text-[#64748B] dark:text-[#94A3B8]'
                  }`}
                >
                  {calendarConn.status === 'revoked'
                    ? 'Google Calendar authorization expired — reconnect required'
                    : calendarConn.status === 'error'
                      ? calendarConn.lastError || 'Google Calendar error'
                      : 'Google Calendar not connected'}
                </span>
                <button
                  type="button"
                  disabled={connectingOAuth}
                  onClick={() => void handleConnectGoogleCalendar()}
                  data-testid="scheduler-connect-google-btn"
                  className="studio-press h-7 px-2.5 text-xs font-semibold text-white bg-[#2563EB] dark:bg-[#3B82F6] dark:text-[#090D16] rounded-md inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                >
                  {connectingOAuth ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Calendar className="w-3 h-3" />
                  )}
                  <span>{connectingOAuth ? 'Connecting…' : 'Connect Google Calendar'}</span>
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full lg:shrink-0">
            {!isDemoMode && (
              <button
                type="button"
                aria-label="Refresh calendar bookings"
                onClick={() => void loadBackendScheduler()}
                disabled={loadingBackend}
                className="h-8 w-8 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-[#64748B] dark:text-[#94A3B8] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loadingBackend ? 'animate-spin' : ''}`} />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setManualBookedResult(null);
                setLogMeetingOpen(true);
              }}
              className="h-8 px-2.5 text-xs font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-slate-700 dark:text-[#F8FAFC] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <CalendarCheck2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
              <span>Log Meeting</span>
            </button>
            <button
              type="button"
              data-testid="scheduler-manage-links-btn"
              onClick={() => {
                setLinkFormMode('none');
                setLinksDrawerOpen(true);
              }}
              className="h-8 px-2.5 text-xs font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-slate-700 dark:text-[#F8FAFC] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span className="tabular-nums">Booking Links ({totalLinksCount})</span>
            </button>
            <button
              type="button"
              data-testid="scheduler-new-link-btn"
              onClick={openCreateLinkForm}
              className="studio-press h-8 px-3 text-xs font-semibold text-white bg-[#2563EB] dark:bg-[#3B82F6] dark:text-[#090D16] rounded-lg inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Link</span>
            </button>
          </div>
        </div>

        {(backendError || statusNotice) && (
          <div
            className={`px-3.5 py-2 rounded-lg border text-xs flex items-center justify-between gap-2 ${
              backendError
                ? 'bg-[#FEF2F2] dark:bg-[#4C0519]/60 border-red-200 dark:border-red-900 text-[#B91C1C] dark:text-[#FDA4AF]'
                : 'bg-[#ECFDF5] dark:bg-[#064E3B]/50 border-emerald-200 dark:border-emerald-800 text-[#047857] dark:text-[#6EE7B7]'
            }`}
          >
            <span>{backendError || statusNotice}</span>
            <button
              type="button"
              onClick={() => {
                setBackendError(null);
                setStatusNotice(null);
              }}
              className="p-0.5 hover:opacity-75 cursor-pointer"
              aria-label="Dismiss message"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* 2. Compact Filter & Search Toolbar */}
        <div
          className="studio-card p-2 flex flex-wrap items-center gap-2"
          data-testid="scheduler-filter-toolbar"
        >
          <div className="relative flex-1 min-w-[180px] max-w-sm">
            <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search guest, email, title, or host…"
              className="w-full h-8 pl-8 pr-2.5 text-xs studio-input"
            />
          </div>

          <div
            role="tablist"
            aria-label="Booking timeframe"
            className="studio-segmented inline-flex items-center gap-0.5"
          >
            {(
              [
                { id: 'upcoming', label: `Upcoming (${summaryCounts.upcoming})` },
                { id: 'past', label: `Past (${summaryCounts.past})` },
                { id: 'cancelled', label: `Cancelled (${summaryCounts.cancelled})` },
                { id: 'all', label: `All (${summaryCounts.total})` },
              ] as Array<{ id: BookingFilterStatus; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={statusFilter === opt.id}
                onClick={() => setStatusFilter(opt.id)}
                className={`px-2.5 py-1 text-xs font-medium studio-segmented-item cursor-pointer whitespace-nowrap tabular-nums ${
                  statusFilter === opt.id
                    ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]'
                    : 'text-[#64748B] dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <select
            aria-label="Filter by CRM sync status"
            value={syncFilter}
            onChange={(e) => setSyncFilter(e.target.value as SyncStateFilter)}
            className="h-8 px-2.5 text-xs studio-input"
          >
            <option value="all">All Sync States</option>
            <option value="verified_byos">Confirmed &amp; Saved</option>
            <option value="pending">
              CRM Sync Pending{summaryCounts.syncPending > 0 ? ` (${summaryCounts.syncPending})` : ''}
            </option>
          </select>

          <select
            aria-label="Filter by booking link"
            value={linkFilter}
            onChange={(e) => setLinkFilter(e.target.value)}
            className="h-8 px-2.5 text-xs studio-input max-w-[190px]"
          >
            <option value="all">All Booking Links</option>
            {nativeLinks.map((l) => (
              <option key={l.id} value={l.id}>
                {l.title}
              </option>
            ))}
          </select>
        </div>

        {/* 3. Mini Date-Picker Directly Below Filter Bar */}
        <div
          className="studio-card px-2.5 py-1.5 flex items-center gap-2 overflow-x-auto no-scrollbar"
          data-testid="scheduler-mini-datepicker"
        >
          <div className="flex items-center gap-1 shrink-0">
            <input
              type="date"
              aria-label="Jump to date"
              value={selectedDateIso || ''}
              onChange={(e) => {
                const val = e.target.value || null;
                setSelectedDateIso(val);
                if (val) setStripAnchorIso(val);
              }}
              className="h-7 px-2 text-xs font-mono tabular-nums studio-input w-[126px]"
            />
            <button
              type="button"
              onClick={() => setSelectedDateIso(null)}
              className={`h-7 px-2 text-xs font-medium rounded-md border cursor-pointer whitespace-nowrap ${
                selectedDateIso === null
                  ? 'bg-[#EFF6FF] dark:bg-[#172554] text-[#1D4ED8] dark:text-[#93C5FD] border-[#2563EB]/30'
                  : 'border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] text-[#64748B] dark:text-[#94A3B8] hover:text-slate-900 dark:hover:text-[#F8FAFC]'
              }`}
            >
              All Dates
            </button>
          </div>

          <div className="h-4 w-px bg-[rgba(15,23,42,0.08)] dark:bg-[#1E293B] shrink-0" />

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              aria-label="Previous 7 days"
              onClick={() => stepDateStrip(-7)}
              className="h-7 w-7 studio-btn border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] flex items-center justify-center text-[#64748B] dark:text-[#94A3B8] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                const t = todayISO();
                setStripAnchorIso(t);
                setSelectedDateIso((prev) => (prev === t ? null : t));
              }}
              className="h-7 px-2 text-xs font-medium studio-btn border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] text-slate-700 dark:text-[#F8FAFC] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
            >
              Today
            </button>
            <button
              type="button"
              aria-label="Next 7 days"
              onClick={() => stepDateStrip(7)}
              className="h-7 w-7 studio-btn border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] flex items-center justify-center text-[#64748B] dark:text-[#94A3B8] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center gap-1 min-w-0">
            {dateStripDays.map((d) => {
              const count = bookingCountByDay.get(d.iso) || 0;
              const isSelected = selectedDateIso === d.iso;
              const isToday = d.iso === todayISO();
              return (
                <button
                  key={d.iso}
                  type="button"
                  onClick={() => setSelectedDateIso((prev) => (prev === d.iso ? null : d.iso))}
                  className={`h-7 px-2 rounded-md border text-xs font-mono tabular-nums inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${
                    isSelected
                      ? 'bg-[#2563EB] dark:bg-[#3B82F6] text-white dark:text-[#090D16] border-[#2563EB] dark:border-[#3B82F6] font-semibold'
                      : isToday
                        ? 'bg-[#EFF6FF]/60 dark:bg-[#172554]/50 text-[#1D4ED8] dark:text-[#93C5FD] border-[#2563EB]/25'
                        : 'bg-white dark:bg-[#0F1623] text-slate-700 dark:text-[#CBD5E1] border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30]'
                  }`}
                >
                  <span>
                    {d.weekday} {d.monthShort} {d.dayNum}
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
        </div>
      </div>

      {/* 4. Main Viewport Area: Scannable Bookings Register */}
      <div className="flex-1 min-h-0 studio-card overflow-hidden flex flex-col">
        {/* Desktop Dense Register Table */}
        <div className="hidden md:block flex-1 min-h-0 overflow-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 z-10 bg-[#F4F7FA] dark:bg-[#161F30]">
              <tr className="border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] text-[11px] font-semibold uppercase tracking-[0.04em] text-[#64748B] dark:text-[#94A3B8]">
                <th className="py-2.5 px-3.5 whitespace-nowrap">When</th>
                <th className="py-2.5 px-3.5">Guest &amp; Company</th>
                <th className="py-2.5 px-3.5">Meeting &amp; Host</th>
                <th className="py-2.5 px-3.5 whitespace-nowrap">Meet / Calendar</th>
                <th className="py-2.5 px-3.5 whitespace-nowrap">CRM Sync Status</th>
                <th className="py-2.5 px-3.5 text-right whitespace-nowrap">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B]">
              {loadingBackend && bookings.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 px-4 text-center text-[#64748B] dark:text-[#94A3B8]">
                    <Loader2 className="w-4 h-4 animate-spin inline-block mr-2" />
                    Loading Google Calendar bookings…
                  </td>
                </tr>
              ) : filteredBookings.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 px-4 text-center">
                    <div className="max-w-md mx-auto space-y-2">
                      <p className="text-sm font-medium text-slate-900 dark:text-[#F8FAFC]">
                        {bookings.length === 0
                          ? 'No scheduled Google Calendar meetings yet'
                          : 'No bookings match your current date or search filters'}
                      </p>
                      <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                        {bookings.length === 0
                          ? 'Connect your Google Calendar, create a booking link, and share the public URL with leads to verify real-time FreeBusy slots and create Google Meet meetings automatically.'
                          : 'Clear a filter or choose All Dates above to view other scheduled meetings.'}
                      </p>
                      <div className="pt-1 flex items-center justify-center gap-2">
                        {bookings.length === 0 ? (
                          <button
                            type="button"
                            onClick={openCreateLinkForm}
                            className="h-8 px-3 text-xs font-semibold text-white bg-[#2563EB] dark:bg-[#3B82F6] dark:text-[#090D16] rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>Create Booking Link</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setSearch('');
                              setStatusFilter('all');
                              setSyncFilter('all');
                              setLinkFilter('all');
                              setSelectedDateIso(null);
                            }}
                            className="h-8 px-3 text-xs font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B]"
                          >
                            Reset Filters
                          </button>
                        )}
                      </div>
                    </div>
                  </td>
                </tr>
              ) : (
                filteredBookings.map((b) => {
                  const when = formatBookingDateTime(b.startIso, b.endIso, b.timezone);
                  const isCancelled = b.status === 'cancelled';
                  const isSynced = b.crmSyncState === 'verified_byos';
                  return (
                    <tr
                      key={b.id}
                      className={`transition-colors ${
                        isCancelled
                          ? 'opacity-65 bg-[#F8FAFC]/60 dark:bg-[#090D16]/40'
                          : 'hover:bg-[#F4F7FA]/75 dark:hover:bg-[#161F30]/75'
                      }`}
                    >
                      <td className="py-2.5 px-3.5 whitespace-nowrap align-top">
                        <div className="font-mono tabular-nums font-semibold text-slate-900 dark:text-[#F8FAFC]">
                          {when.timeRangeLabel}
                        </div>
                        <div className="text-[11px] font-mono tabular-nums text-[#64748B] dark:text-[#94A3B8]">
                          {when.dateLabel} · {b.timezone}
                        </div>
                      </td>

                      <td className="py-2.5 px-3.5 align-top">
                        <div className="font-medium text-slate-900 dark:text-[#F8FAFC]">
                          {b.guestName}
                          {b.guestCompany ? (
                            <span className="text-[#64748B] dark:text-[#94A3B8] font-normal">
                              {' '}
                              · {b.guestCompany}
                            </span>
                          ) : null}
                        </div>
                        <div className="text-[11px] font-mono text-[#64748B] dark:text-[#94A3B8]">
                          {b.guestEmail}
                        </div>
                        {(b.linkedContactId || b.linkedDealId) && (
                          <div className="mt-1 flex items-center gap-2 text-[11px]">
                            {b.linkedContactId && (
                              <button
                                type="button"
                                onClick={() =>
                                  onSelectRecord({ kind: 'contact', id: b.linkedContactId! })
                                }
                                className="text-[#2563EB] dark:text-[#93C5FD] hover:underline cursor-pointer"
                              >
                                Open Contact
                              </button>
                            )}
                            {b.linkedDealId && (
                              <button
                                type="button"
                                onClick={() =>
                                  onSelectRecord({ kind: 'deal', id: b.linkedDealId! })
                                }
                                className="text-[#2563EB] dark:text-[#93C5FD] hover:underline cursor-pointer"
                              >
                                Open Deal
                              </button>
                            )}
                          </div>
                        )}
                      </td>

                      <td className="py-2.5 px-3.5 align-top">
                        <div className="font-medium text-slate-900 dark:text-[#F8FAFC]">
                          {b.bookingLinkTitle}
                        </div>
                        <div className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                          Host: {b.hostName}
                          {b.status === 'rescheduled' && ' · Rescheduled'}
                          {b.status === 'cancelled' && ' · Cancelled'}
                        </div>
                      </td>

                      <td className="py-2.5 px-3.5 whitespace-nowrap align-top">
                        <div className="flex flex-col items-start gap-1">
                          {b.meetStatus === 'verified' && b.meetUri ? (
                            <a
                              href={b.meetUri}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 font-medium text-[#2563EB] dark:text-[#93C5FD] hover:underline"
                            >
                              <Video className="w-3.5 h-3.5" />
                              <span>Join Google Meet</span>
                            </a>
                          ) : b.meetStatus === 'pending' ? (
                            <span className="text-[11px] text-amber-700 dark:text-amber-400">
                              Meet link pending
                            </span>
                          ) : b.meetStatus === 'failed' ? (
                            <span className="text-[11px] text-red-600 dark:text-red-400">
                              Meet link unavailable
                            </span>
                          ) : (
                            <span className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                              Calendar invite
                            </span>
                          )}
                          {b.googleEventHtmlLink && (
                            <a
                              href={b.googleEventHtmlLink}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-[11px] text-[#64748B] dark:text-[#94A3B8] hover:underline inline-flex items-center gap-1"
                            >
                              <span>Calendar Event</span>
                              <ExternalLink className="w-2.5 h-2.5" />
                            </a>
                          )}
                        </div>
                      </td>

                      <td className="py-2.5 px-3.5 align-top">
                        {isSynced ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                            <Check className="w-3.5 h-3.5" />
                            <span>Confirmed &amp; Saved</span>
                          </span>
                        ) : (
                          <div className="space-y-1">
                            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                              <span>Calendar Booked — CRM Sync Pending</span>
                            </span>
                            <div>
                              <button
                                type="button"
                                disabled={retryingBookingId === b.id}
                                onClick={() => void handleRetrySync(b.id)}
                                className="text-[11px] font-semibold text-[#2563EB] dark:text-[#93C5FD] hover:underline cursor-pointer disabled:opacity-50"
                              >
                                {retryingBookingId === b.id ? 'Retrying sync…' : 'Retry Sync'}
                              </button>
                            </div>
                          </div>
                        )}
                        {b.emailStatus === 'skipped_no_sender' && (
                          <div className="text-[10px] text-[#64748B] dark:text-[#94A3B8] mt-0.5">
                            Confirmation email skipped (no email sender)
                          </div>
                        )}
                        {b.emailStatus === 'failed' && (
                          <div className="text-[10px] text-amber-700 dark:text-amber-400 mt-0.5">
                            Email notice failed
                          </div>
                        )}
                      </td>

                      <td className="py-2.5 px-3.5 text-right whitespace-nowrap align-top">
                        {!isCancelled && (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openRescheduleDrawer(b)}
                              className="h-7 px-2 text-[11px] font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] text-slate-700 dark:text-[#F8FAFC] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
                            >
                              Reschedule
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setCancelTarget(b);
                                setCancelReason('');
                                setCancelError(null);
                              }}
                              className="h-7 px-2 text-[11px] font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile Compact Bookings List (< md) */}
        <div className="md:hidden flex-1 min-h-0 overflow-y-auto divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B]">
          {filteredBookings.length === 0 ? (
            <div className="p-6 text-center text-xs text-[#64748B] dark:text-[#94A3B8]">
              {bookings.length === 0
                ? 'No scheduled meetings yet. Tap New Link to create a booking page.'
                : 'No bookings match your filters.'}
            </div>
          ) : (
            filteredBookings.map((b) => {
              const when = formatBookingDateTime(b.startIso, b.endIso, b.timezone);
              const isSynced = b.crmSyncState === 'verified_byos';
              const isCancelled = b.status === 'cancelled';
              return (
                <div key={b.id} className={`p-3.5 space-y-2 ${isCancelled ? 'opacity-65' : ''}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs font-mono tabular-nums font-semibold text-slate-900 dark:text-[#F8FAFC]">
                        {when.dateLabel} · {when.timeRangeLabel}
                      </p>
                      <p className="text-sm font-semibold text-slate-900 dark:text-[#F8FAFC] truncate mt-0.5">
                        {b.guestName}
                      </p>
                      <p className="text-[11px] font-mono text-[#64748B] dark:text-[#94A3B8] truncate">
                        {b.guestEmail}
                      </p>
                    </div>
                    <span
                      className={`text-[11px] font-medium shrink-0 ${
                        isSynced
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-amber-700 dark:text-amber-400'
                      }`}
                    >
                      {isSynced ? 'Confirmed & Saved' : 'Sync Pending'}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-[#64748B] dark:text-[#94A3B8]">{b.bookingLinkTitle}</span>
                    {b.meetStatus === 'verified' && b.meetUri && (
                      <a
                        href={b.meetUri}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[#2563EB] dark:text-[#93C5FD] font-medium inline-flex items-center gap-1"
                      >
                        <Video className="w-3 h-3" />
                        <span>Join Meet</span>
                      </a>
                    )}
                    {!isSynced && (
                      <button
                        type="button"
                        onClick={() => void handleRetrySync(b.id)}
                        className="text-[#2563EB] dark:text-[#93C5FD] font-semibold cursor-pointer"
                      >
                        Retry Sync
                      </button>
                    )}
                  </div>
                  {!isCancelled && (
                    <div className="flex items-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => openRescheduleDrawer(b)}
                        className="h-7 px-2.5 text-xs font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B]"
                      >
                        Reschedule
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setCancelTarget(b);
                          setCancelReason('');
                        }}
                        className="h-7 px-2.5 text-xs font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] text-red-600 dark:text-red-400"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Register Footer */}
        <div className="px-3.5 py-2 border-t border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] bg-[#F4F7FA]/70 dark:bg-[#161F30]/70 text-[11px] font-mono tabular-nums text-[#64748B] dark:text-[#94A3B8] flex flex-wrap items-center justify-between gap-2">
          <span>
            Showing {filteredBookings.length} of {bookings.length} scheduled{' '}
            {bookings.length === 1 ? 'meeting' : 'meetings'}
          </span>
          <span>
            {nativeLinks.length} Native Google Calendar{' '}
            {nativeLinks.length === 1 ? 'link' : 'links'}
            {bookingLinks.length > 0 ? ` · ${bookingLinks.length} External` : ''}
          </span>
        </div>
      </div>

      {/* Manage Booking Links & Setup Slide-Over Drawer */}
      {linksDrawerOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Manage booking links"
          className="fixed inset-0 z-50 flex justify-end"
          data-testid="scheduler-links-drawer"
        >
          <div
            className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs"
            onClick={() => setLinksDrawerOpen(false)}
            aria-hidden="true"
          />
          <div
            ref={linksDrawerRef}
            tabIndex={-1}
            className="relative z-10 w-full max-w-xl h-full studio-drawer flex flex-col outline-none"
          >
            <div className="px-5 py-3.5 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-[#F8FAFC]">
                  Booking Links &amp; Scheduling Setup
                </h2>
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                  Share native Google Calendar + Meet booking links or connect external URLs
                </p>
              </div>
              <div className="flex items-center gap-2">
                {linkFormMode === 'none' && (
                  <button
                    type="button"
                    onClick={openCreateLinkForm}
                    className="h-8 px-2.5 text-xs font-semibold text-white bg-[#2563EB] dark:bg-[#3B82F6] dark:text-[#090D16] rounded-lg inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>New Link</span>
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Close booking links drawer"
                  onClick={() => setLinksDrawerOpen(false)}
                  className="p-1.5 studio-btn text-[#64748B] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {linkFormMode !== 'none' && (
                <form
                  onSubmit={(e) => void handleSaveLinkForm(e)}
                  className="studio-card-subtle p-4 space-y-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-slate-900 dark:text-[#F8FAFC]">
                      {linkFormMode === 'edit' ? 'Edit Booking Link' : 'Create Booking Link'}
                    </h3>
                    <button
                      type="button"
                      onClick={() => setLinkFormMode('none')}
                      className="text-xs text-[#64748B] hover:text-slate-900 dark:hover:text-[#F8FAFC] cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>

                  {linkFormMode === 'create' && (
                    <div className="studio-segmented flex text-xs">
                      <button
                        type="button"
                        onClick={() => setLinkTypeDraft('native_google')}
                        className={`flex-1 py-1.5 px-2 studio-segmented-item font-medium cursor-pointer ${
                          linkTypeDraft === 'native_google'
                            ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]'
                            : 'text-[#64748B] dark:text-[#94A3B8]'
                        }`}
                      >
                        Native Google Calendar + Meet
                      </button>
                      <button
                        type="button"
                        onClick={() => setLinkTypeDraft('external')}
                        className={`flex-1 py-1.5 px-2 studio-segmented-item font-medium cursor-pointer ${
                          linkTypeDraft === 'external'
                            ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-[#F8FAFC] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B]'
                            : 'text-[#64748B] dark:text-[#94A3B8]'
                        }`}
                      >
                        Google Calendar / Meet Link
                      </button>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-medium mb-1">Meeting Title *</label>
                      <input
                        type="text"
                        required
                        value={titleDraft}
                        onChange={(e) => setTitleDraft(e.target.value)}
                        placeholder="20-Min Discovery Call"
                        className="studio-input w-full h-8 px-2.5 text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium mb-1">Slug</label>
                      <input
                        type="text"
                        value={slugDraft}
                        onChange={(e) => setSlugDraft(e.target.value)}
                        placeholder="discovery-call"
                        className="studio-input w-full h-8 px-2.5 text-xs font-mono"
                      />
                    </div>
                  </div>

                  {linkTypeDraft === 'native_google' ? (
                    <>
                      <div>
                        <label className="block text-[11px] font-medium mb-1">Description</label>
                        <input
                          type="text"
                          value={descriptionDraft}
                          onChange={(e) => setDescriptionDraft(e.target.value)}
                          placeholder="Quick intro & product walkthrough"
                          className="studio-input w-full h-8 px-2.5 text-xs"
                        />
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                        <div>
                          <label className="block text-[11px] font-medium mb-1">Duration</label>
                          <select
                            value={durationDraft}
                            onChange={(e) => setDurationDraft(e.target.value)}
                            className="studio-input w-full h-8 px-2 text-xs"
                          >
                            <option value="15">15 min</option>
                            <option value="30">30 min</option>
                            <option value="45">45 min</option>
                            <option value="60">60 min</option>
                            <option value="90">90 min</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium mb-1">Host Timezone</label>
                          <input
                            type="text"
                            value={timezoneDraft}
                            onChange={(e) => setTimezoneDraft(e.target.value)}
                            className="studio-input w-full h-8 px-2.5 text-xs font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium mb-1">Window (days)</label>
                          <input
                            type="number"
                            min={1}
                            max={180}
                            value={bookingWindowDraft}
                            onChange={(e) => setBookingWindowDraft(e.target.value)}
                            className="studio-input w-full h-8 px-2.5 text-xs font-mono"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        <div>
                          <label className="block text-[11px] font-medium mb-1">Start Hour</label>
                          <input
                            type="number"
                            min={0}
                            max={22}
                            value={startHourDraft}
                            onChange={(e) => setStartHourDraft(e.target.value)}
                            className="studio-input w-full h-8 px-2 text-xs font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium mb-1">End Hour</label>
                          <input
                            type="number"
                            min={1}
                            max={24}
                            value={endHourDraft}
                            onChange={(e) => setEndHourDraft(e.target.value)}
                            className="studio-input w-full h-8 px-2 text-xs font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium mb-1">Buffer (min)</label>
                          <input
                            type="number"
                            min={0}
                            max={120}
                            value={bufferAfterDraft}
                            onChange={(e) => {
                              setBufferBeforeDraft(e.target.value);
                              setBufferAfterDraft(e.target.value);
                            }}
                            className="studio-input w-full h-8 px-2 text-xs font-mono"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium mb-1">Min Notice (m)</label>
                          <input
                            type="number"
                            min={0}
                            max={10080}
                            value={minNoticeDraft}
                            onChange={(e) => setMinNoticeDraft(e.target.value)}
                            className="studio-input w-full h-8 px-2 text-xs font-mono"
                          />
                        </div>
                      </div>

                      <div className="space-y-2 pt-1">
                        <label
                          className={`flex items-center gap-2 text-xs ${
                            selectedCalendarSupportsMeet ? 'cursor-pointer' : 'cursor-not-allowed opacity-70'
                          }`}
                        >
                          <input
                            type="checkbox"
                            disabled={!selectedCalendarSupportsMeet}
                            checked={selectedCalendarSupportsMeet && enableMeetDraft}
                            onChange={(e) => setEnableMeetDraft(e.target.checked)}
                          />
                          <span>Automatically generate a Google Meet video conference link</span>
                        </label>
                        {!selectedCalendarSupportsMeet && (
                          <p
                            data-testid="scheduler-meet-unsupported-notice"
                            className="text-[11px] text-amber-700 dark:text-amber-300"
                          >
                            Google Meet conference links are not supported by the selected Google Calendar.
                          </p>
                        )}
                        <label className="flex items-center gap-2 text-xs cursor-pointer">
                          <input
                            type="checkbox"
                            checked={createLeadDealDraft}
                            onChange={(e) => setCreateLeadDealDraft(e.target.checked)}
                          />
                          <span>
                            Also create an Open Lead Deal in Pipeline (in addition to Contact &amp;
                            Meeting Activity)
                          </span>
                        </label>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="block text-[11px] font-medium mb-1">Provider</label>
                          <select
                            value={providerDraft}
                            onChange={(e) => setProviderDraft(e.target.value as BookingProvider)}
                            className="studio-input w-full h-8 px-2 text-xs"
                          >
                            <option value="google_calendar">Google Calendar</option>
                            <option value="google_meet">Google Meet</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium mb-1">Host / Rep</label>
                          <input
                            type="text"
                            value={ownerDraft}
                            onChange={(e) => setOwnerDraft(e.target.value)}
                            placeholder="Sales Team"
                            className="studio-input w-full h-8 px-2.5 text-xs"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium mb-1">
                          Google Calendar or Google Meet HTTPS URL
                        </label>
                        <input
                          type="url"
                          value={externalUrlDraft}
                          onChange={(e) => {
                            setExternalUrlDraft(e.target.value);
                            if (e.target.value.startsWith('https://')) {
                              const detected = detectBookingProvider(e.target.value);
                              if (detected) setProviderDraft(detected);
                            }
                          }}
                          placeholder="https://calendar.app.google/..."
                          className="studio-input w-full h-8 px-2.5 text-xs font-mono"
                        />
                      </div>
                    </>
                  )}

                  <div>
                    <span className="block text-[11px] font-medium mb-1">Available Days</span>
                    <div className="flex flex-wrap gap-1">
                      {WEEKDAYS.map((day) => {
                        const active = availableDaysDraft.includes(day);
                        return (
                          <button
                            key={day}
                            type="button"
                            onClick={() =>
                              setAvailableDaysDraft((prev) =>
                                prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]
                              )
                            }
                            className={`px-2 py-1 text-[11px] rounded border cursor-pointer ${
                              active
                                ? 'bg-[#2563EB] dark:bg-[#3B82F6] text-white dark:text-[#090D16] border-[#2563EB]'
                                : 'bg-white dark:bg-[#0F1623] text-[#64748B] dark:text-[#94A3B8] border-[rgba(15,23,42,0.12)] dark:border-[#1E293B]'
                            }`}
                          >
                            {day}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {contactCustomFields.length > 0 && (
                    <div>
                      <span className="block text-[11px] font-medium mb-1">
                        Collect Contact Custom Fields
                      </span>
                      <div className="flex flex-wrap gap-3">
                        {contactCustomFields.map((cf) => (
                          <label key={cf.id} className="flex items-center gap-1.5 text-xs">
                            <input
                              type="checkbox"
                              checked={mappedFieldIdsDraft.includes(cf.id)}
                              onChange={(e) =>
                                setMappedFieldIdsDraft((prev) =>
                                  e.target.checked
                                    ? [...prev, cf.id]
                                    : prev.filter((id) => id !== cf.id)
                                )
                              }
                            />
                            <span>{cf.label}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {linkFormError && (
                    <p className="text-xs font-medium text-red-600 dark:text-red-400">
                      {linkFormError}
                    </p>
                  )}

                  <div className="flex justify-end gap-2 pt-1">
                    <button
                      type="submit"
                      disabled={savingLink}
                      className="h-8 px-3.5 text-xs font-semibold text-white bg-[#2563EB] dark:bg-[#3B82F6] dark:text-[#090D16] rounded-lg cursor-pointer disabled:opacity-60"
                    >
                      {savingLink ? 'Saving…' : 'Save Booking Link'}
                    </button>
                  </div>
                </form>
              )}

              {/* Native Google Calendar Booking Links */}
              <div className="space-y-2.5">
                <h3 className="text-xs font-semibold uppercase tracking-[0.04em] text-[#64748B] dark:text-[#94A3B8]">
                  Native Google Calendar Links ({nativeLinks.length})
                </h3>
                {nativeLinks.length === 0 ? (
                  <p className="text-xs text-[#64748B] dark:text-[#94A3B8] py-2">
                    No native Google Calendar booking links created yet.
                  </p>
                ) : (
                  <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-xl overflow-hidden">
                    {nativeLinks.map((link) => (
                      <div key={link.id} className="p-3.5 bg-white dark:bg-[#0F1623] space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="text-sm font-semibold text-slate-900 dark:text-[#F8FAFC] truncate">
                                {link.title}
                              </span>
                              <span
                                className={`text-[11px] font-medium ${
                                  link.active
                                    ? 'text-emerald-700 dark:text-emerald-400'
                                    : 'text-[#64748B] dark:text-[#94A3B8]'
                                }`}
                              >
                                {link.active ? 'Active' : 'Paused'}
                              </span>
                            </div>
                            <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8] mt-0.5 tabular-nums">
                              {link.durationMinutes} min · {link.timezone} ·{' '}
                              {link.enableMeet ? 'Google Meet' : link.locationOrUrl} ·{' '}
                              {link.createLeadDeal ? 'Contact + Activity + Deal' : 'Contact + Activity'}
                            </p>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              aria-label={`Edit ${link.title}`}
                              onClick={() => openEditNativeLink(link)}
                              className="p-1.5 text-[#64748B] hover:text-slate-900 dark:hover:text-[#F8FAFC] cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              aria-label={`Delete ${link.title}`}
                              onClick={() => {
                                void deleteNativeBookingLink(link.id).then(() => {
                                  setNativeLinks((prev) => prev.filter((l) => l.id !== link.id));
                                });
                              }}
                              className="p-1.5 text-[#64748B] hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <button
                            type="button"
                            onClick={() => handleCopy(`native_${link.id}`, link.publicUrl)}
                            className="h-7 px-2 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] inline-flex items-center gap-1 cursor-pointer"
                          >
                            {copiedKey === `native_${link.id}` ? (
                              <Check className="w-3 h-3 text-emerald-600" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            <span>{copiedKey === `native_${link.id}` ? 'Copied' : 'Copy Public URL'}</span>
                          </button>
                          <a
                            href={link.publicUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="h-7 px-2 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] inline-flex items-center gap-1"
                          >
                            <span>Preview</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                          {onInsertIntoOutreach && (
                            <button
                              type="button"
                              onClick={() => {
                                setLinksDrawerOpen(false);
                                onInsertIntoOutreach(link.publicUrl, link.title);
                              }}
                              className="h-7 px-2 studio-btn border border-[#2563EB]/30 bg-[#EFF6FF] dark:bg-[#172554]/60 text-[#1D4ED8] dark:text-[#93C5FD] inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Send className="w-3 h-3" />
                              <span>Insert in Outreach</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              void patchNativeBookingLink(link.id, { active: !link.active }).then(
                                (saved) => {
                                  setNativeLinks((prev) =>
                                    prev.map((l) => (l.id === saved.id ? saved : l))
                                  );
                                }
                              );
                            }}
                            className="h-7 px-2 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] cursor-pointer"
                          >
                            {link.active ? 'Pause' : 'Activate'}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              void regenerateNativeLinkToken(link.id).then((saved) => {
                                setNativeLinks((prev) =>
                                  prev.map((l) => (l.id === saved.id ? saved : l))
                                );
                                setStatusNotice('Regenerated public booking URL.');
                              });
                            }}
                            className="h-7 px-2 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] cursor-pointer"
                          >
                            Rotate URL
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* External / Legacy Booking Links */}
              {bookingLinks.length > 0 && (
                <div className="space-y-2.5">
                  <h3 className="text-xs font-semibold uppercase tracking-[0.04em] text-[#64748B] dark:text-[#94A3B8]">
                    External Scheduling Links ({bookingLinks.length})
                  </h3>
                  <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B] border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-xl overflow-hidden">
                    {bookingLinks.map((link) => {
                      const url = link.externalUrl?.trim() || '';
                      const resolvedProv: BookingProvider =
                        link.provider === 'google_meet'
                          ? 'google_meet'
                          : link.provider === 'google_calendar'
                            ? 'google_calendar'
                            : (url ? detectBookingProvider(url) : null) || 'google_calendar';
                      const provLabel = PROVIDER_LABELS[resolvedProv];
                      return (
                        <div key={link.id} className="p-3.5 bg-white dark:bg-[#0F1623] space-y-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-sm font-semibold text-slate-900 dark:text-[#F8FAFC] truncate">
                                {link.title}{' '}
                                <span className="text-xs font-normal text-[#64748B] dark:text-[#94A3B8]">
                                  · {provLabel}
                                </span>
                              </p>
                              <p className="text-[11px] font-mono text-[#64748B] dark:text-[#94A3B8] truncate">
                                {url || `Manual slot link (${link.slug})`}
                              </p>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                aria-label={`Edit ${link.title}`}
                                onClick={() => openEditExternalLink(link)}
                                className="p-1.5 text-[#64748B] hover:text-slate-900 dark:hover:text-[#F8FAFC] cursor-pointer"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                aria-label={`Delete ${link.title}`}
                                onClick={() => void actions.deleteBookingLink(link.id)}
                                className="p-1.5 text-[#64748B] hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            {url && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => handleCopy(`ext_${link.id}`, url)}
                                  className="h-7 px-2 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Copy className="w-3 h-3" />
                                  <span>{copiedKey === `ext_${link.id}` ? 'Copied' : 'Copy URL'}</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setPreviewExternalLink(link)}
                                  className="h-7 px-2 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Link2 className="w-3 h-3" />
                                  <span>Preview Embed</span>
                                </button>
                                {onInsertIntoOutreach && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setLinksDrawerOpen(false);
                                      onInsertIntoOutreach(url, link.title);
                                    }}
                                    className="h-7 px-2 studio-btn border border-[#2563EB]/30 bg-[#EFF6FF] dark:bg-[#172554]/60 text-[#1D4ED8] dark:text-[#93C5FD] inline-flex items-center gap-1 cursor-pointer"
                                  >
                                    <Send className="w-3 h-3" />
                                    <span>Insert in Outreach</span>
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Reschedule Staff Modal / Drawer */}
      {rescheduleTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Reschedule meeting"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          data-testid="scheduler-reschedule-modal"
        >
          <div
            className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs"
            onClick={() => setRescheduleTarget(null)}
            aria-hidden="true"
          />
          <div
            ref={rescheduleDialogRef}
            tabIndex={-1}
            className="relative z-10 w-full max-w-md studio-modal p-5 space-y-4 outline-none"
          >
            <div className="flex items-start justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-[#F8FAFC]">
                  Reschedule Meeting
                </h2>
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                  {rescheduleTarget.guestName} · {rescheduleTarget.bookingLinkTitle}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close reschedule dialog"
                onClick={() => setRescheduleTarget(null)}
                className="p-1 text-[#64748B] hover:text-slate-900 dark:hover:text-[#F8FAFC] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmitReschedule(e)} className="space-y-3">
              <div>
                <label className="block text-xs font-medium mb-1">
                  Select New Date ({rescheduleTarget.timezone})
                </label>
                <input
                  type="date"
                  min={todayISO()}
                  value={rescheduleDate}
                  onChange={(e) => {
                    const nextDate = e.target.value;
                    setRescheduleDate(nextDate);
                    void loadSlotsForReschedule(rescheduleTarget, nextDate);
                  }}
                  className="studio-input w-full h-9 px-3 text-xs font-mono"
                />
              </div>

              <div>
                <span className="block text-xs font-medium mb-1.5">
                  Available Google Calendar Slots
                </span>
                {loadingRescheduleSlots ? (
                  <p className="text-xs text-[#64748B] dark:text-[#94A3B8] py-3">
                    <Loader2 className="w-3.5 h-3.5 animate-spin inline-block mr-1.5" />
                    Checking FreeBusy availability…
                  </p>
                ) : rescheduleSlots.length === 0 ? (
                  <p className="text-xs text-[#64748B] dark:text-[#94A3B8] py-2">
                    No open slots on {rescheduleDate}. Choose another date.
                  </p>
                ) : (
                  <div className="grid grid-cols-3 gap-1.5 max-h-48 overflow-y-auto">
                    {rescheduleSlots.map((slot) => (
                      <button
                        key={slot.startIso}
                        type="button"
                        onClick={() => setRescheduleSelectedStart(slot.startIso)}
                        className={`h-8 px-2 text-xs font-mono tabular-nums rounded-md border cursor-pointer ${
                          rescheduleSelectedStart === slot.startIso
                            ? 'bg-[#2563EB] dark:bg-[#3B82F6] text-white dark:text-[#090D16] border-[#2563EB] font-semibold'
                            : 'bg-white dark:bg-[#0F1623] text-slate-800 dark:text-[#F8FAFC] border-[rgba(15,23,42,0.12)] dark:border-[#1E293B]'
                        }`}
                      >
                        {slot.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {rescheduleError && (
                <p className="text-xs text-red-600 dark:text-red-400">{rescheduleError}</p>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRescheduleTarget(null)}
                  className="h-8 px-3 text-xs font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!rescheduleSelectedStart || submittingReschedule}
                  className="h-8 px-3.5 text-xs font-semibold text-white bg-[#2563EB] dark:bg-[#3B82F6] dark:text-[#090D16] rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  {submittingReschedule ? 'Updating…' : 'Confirm Reschedule'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Cancel Booking Confirmation Modal */}
      {cancelTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Cancel meeting"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          data-testid="scheduler-cancel-modal"
        >
          <div
            className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs"
            onClick={() => setCancelTarget(null)}
            aria-hidden="true"
          />
          <div
            ref={cancelDialogRef}
            tabIndex={-1}
            className="relative z-10 w-full max-w-md studio-modal p-5 space-y-3 outline-none"
          >
            <h2 className="text-base font-semibold text-slate-900 dark:text-[#F8FAFC]">
              Cancel Meeting with {cancelTarget.guestName}?
            </h2>
            <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
              This cancels the Google Calendar event, notifies {cancelTarget.guestEmail}, and updates
              the CRM activity status.
            </p>
            <form onSubmit={(e) => void handleSubmitCancel(e)} className="space-y-3">
              <div>
                <label className="block text-xs font-medium mb-1">
                  Cancellation note (optional)
                </label>
                <input
                  type="text"
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  placeholder="e.g. Moving call to next week"
                  className="studio-input w-full h-9 px-3 text-xs"
                />
              </div>
              {cancelError && <p className="text-xs text-red-600 dark:text-red-400">{cancelError}</p>}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setCancelTarget(null)}
                  className="h-8 px-3 text-xs font-medium studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] cursor-pointer"
                >
                  Keep Meeting
                </button>
                <button
                  type="submit"
                  disabled={submittingCancel}
                  className="h-8 px-3.5 text-xs font-semibold text-white bg-[#DC2626] hover:bg-[#B91C1C] rounded-lg disabled:opacity-60 cursor-pointer"
                >
                  {submittingCancel ? 'Cancelling…' : 'Cancel Meeting'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Manual CRM Log Meeting Drawer */}
      {logMeetingOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Log confirmed CRM meeting"
          className="fixed inset-0 z-50 flex justify-end"
        >
          <div
            className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs"
            onClick={() => setLogMeetingOpen(false)}
            aria-hidden="true"
          />
          <div
            ref={logMeetingRef}
            tabIndex={-1}
            className="relative z-10 w-full max-w-md h-full studio-drawer flex flex-col outline-none"
          >
            <div className="px-5 py-3.5 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-[#F8FAFC]">
                  Log Confirmed Meeting
                </h2>
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                  Record an externally booked call directly onto Contact, Activity, and Deal
                </p>
              </div>
              <button
                type="button"
                aria-label="Close manual meeting logger"
                onClick={() => setLogMeetingOpen(false)}
                className="p-1.5 studio-btn text-[#64748B] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-5">
              {bookingLinks.length === 0 ? (
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                  Create an external link under Booking Links first to log manual calls.
                </p>
              ) : (
                <form onSubmit={(e) => void handleSubmitManualLog(e)} className="space-y-3">
                  <div>
                    <label className="block text-xs font-medium mb-1">Booking Link</label>
                    <select
                      value={selectedManualLink?.id || ''}
                      onChange={(e) => setManualLinkId(e.target.value)}
                      className="studio-input w-full h-9 px-2.5 text-xs"
                    >
                      {bookingLinks.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.title}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="block text-xs font-medium mb-1">Date</label>
                      <input
                        type="date"
                        value={manualDate}
                        onChange={(e) => setManualDate(e.target.value)}
                        className="studio-input w-full h-9 px-2.5 text-xs font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium mb-1">Time</label>
                      <select
                        value={manualSlot}
                        onChange={(e) => setManualSlot(e.target.value)}
                        className="studio-input w-full h-9 px-2.5 text-xs font-mono"
                      >
                        {manualLinkSlots.map((slot) => (
                          <option key={slot} value={slot}>
                            {slot}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      required
                      placeholder="First Name *"
                      value={guestFirst}
                      onChange={(e) => setGuestFirst(e.target.value)}
                      className="studio-input h-9 px-3 text-xs"
                    />
                    <input
                      type="text"
                      required
                      placeholder="Last Name *"
                      value={guestLast}
                      onChange={(e) => setGuestLast(e.target.value)}
                      className="studio-input h-9 px-3 text-xs"
                    />
                  </div>
                  <input
                    type="email"
                    required
                    placeholder="Work Email *"
                    value={guestEmail}
                    onChange={(e) => setGuestEmail(e.target.value)}
                    className="studio-input w-full h-9 px-3 text-xs"
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <input
                      type="text"
                      placeholder="Company"
                      value={guestCompany}
                      onChange={(e) => setGuestCompany(e.target.value)}
                      className="studio-input h-9 px-3 text-xs"
                    />
                    <input
                      type="text"
                      placeholder="Phone"
                      value={guestPhone}
                      onChange={(e) => setGuestPhone(e.target.value)}
                      className="studio-input h-9 px-3 text-xs"
                    />
                  </div>
                  <textarea
                    rows={3}
                    placeholder="Meeting notes or agenda..."
                    value={guestNotes}
                    onChange={(e) => setGuestNotes(e.target.value)}
                    className="studio-input w-full p-2.5 text-xs"
                  />

                  <button
                    type="submit"
                    disabled={submittingManual}
                    className="w-full h-9 text-xs font-semibold text-white bg-[#2563EB] dark:bg-[#3B82F6] dark:text-[#090D16] rounded-lg cursor-pointer disabled:opacity-60"
                  >
                    {submittingManual ? 'Saving to CRM…' : 'Confirm & Save to CRM'}
                  </button>

                  {manualBookedResult && (
                    <div className="p-3 rounded-lg bg-[#ECFDF5] dark:bg-[#064E3B]/50 border border-emerald-200 dark:border-emerald-800 text-xs space-y-1.5">
                      <p className="font-semibold text-emerald-800 dark:text-emerald-300">
                        Meeting saved to Contact, Activity &amp; Deal.
                      </p>
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => {
                            setLogMeetingOpen(false);
                            onSelectRecord({ kind: 'contact', id: manualBookedResult.contactId });
                          }}
                          className="text-[#2563EB] dark:text-[#93C5FD] underline cursor-pointer"
                        >
                          Open Contact
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setLogMeetingOpen(false);
                            onSelectRecord({ kind: 'deal', id: manualBookedResult.dealId });
                          }}
                          className="text-[#2563EB] dark:text-[#93C5FD] underline cursor-pointer"
                        >
                          Open Deal
                        </button>
                      </div>
                    </div>
                  )}
                </form>
              )}
            </div>
          </div>
        </div>
      )}

      {/* On-Demand External Embed Preview Modal */}
      {previewExternalLink && activePreviewEmbedSrc && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="External calendar preview"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
        >
          <div
            className="fixed inset-0 bg-slate-900/50 backdrop-blur-xs"
            onClick={() => setPreviewExternalLink(null)}
            aria-hidden="true"
          />
          <div className="relative z-10 w-full max-w-3xl studio-modal overflow-hidden">
            <div className="px-4 py-3 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex items-center justify-between">
              <span className="text-sm font-semibold text-slate-900 dark:text-[#F8FAFC]">
                {previewExternalLink.title}
              </span>
              <button
                type="button"
                aria-label="Close external preview"
                onClick={() => setPreviewExternalLink(null)}
                className="p-1 text-[#64748B] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <iframe
              title={`${previewExternalLink.title} Calendar`}
              src={activePreviewEmbedSrc}
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
              referrerPolicy="no-referrer"
              loading="lazy"
              className="w-full h-[520px] border-0 bg-white block"
            />
          </div>
        </div>
      )}
    </div>
  );
};
