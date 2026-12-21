import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  User,
  Video,
  XCircle,
} from 'lucide-react';
import {
  bookPublicSchedulerSlot,
  cancelGuestBooking,
  CalendarSlotItem,
  fetchGuestBookingByManageToken,
  fetchGuestManageSlots,
  fetchPublicSchedulerLink,
  fetchPublicSchedulerSlots,
  PublicManageBookingView,
  PublicSchedulerMetadata,
  rescheduleGuestBooking,
} from '../lib/schedulerClient';
import type { SchedulerBookingRecord } from '../types/crm';

interface PublicSchedulerPageProps {
  mode: 'book' | 'manage';
  token: string;
}

const COMMON_TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Paris',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
];

function getLocalTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function buildNextDates(count = 10): Array<{ iso: string; weekday: string; label: string }> {
  const out: Array<{ iso: string; weekday: string; label: string }> = [];
  const base = new Date();
  for (let i = 0; i < count; i += 1) {
    const d = new Date(base.getTime() + i * 86_400_000);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
      d.getDate()
    ).padStart(2, '0')}`;
    out.push({
      iso,
      weekday: d.toLocaleDateString('en-US', { weekday: 'short' }),
      label: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
    });
  }
  return out;
}

export const PublicSchedulerPage: React.FC<PublicSchedulerPageProps> = ({ mode, token }) => {
  const [guestTimezone, setGuestTimezone] = useState<string>(() => getLocalTimezone());
  const timezoneOptions = useMemo(
    () => Array.from(new Set([guestTimezone, ...COMMON_TIMEZONES])),
    [guestTimezone]
  );
  const dateChips = useMemo(() => buildNextDates(14), []);
  const [selectedDate, setSelectedDate] = useState<string>(dateChips[0]?.iso || '');

  // Public booking page state
  const [linkMeta, setLinkMeta] = useState<PublicSchedulerMetadata | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(true);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [slots, setSlots] = useState<CalendarSlotItem[]>([]);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [slotsError, setSlotsError] = useState<string | null>(null);
  const [selectedSlot, setSelectedSlot] = useState<CalendarSlotItem | null>(null);

  const [guestName, setGuestName] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [guestCompany, setGuestCompany] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [guestNotes, setGuestNotes] = useState('');
  const [customValues, setCustomValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [confirmedBooking, setConfirmedBooking] = useState<{
    booking: SchedulerBookingRecord;
    manageUrl: string;
  } | null>(null);
  const [copiedManage, setCopiedManage] = useState(false);

  // Guest self-service manage page state
  const [manageBooking, setManageBooking] = useState<PublicManageBookingView | null>(null);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [manageActionDone, setManageActionDone] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoadingMeta(true);
    setMetaError(null);
    if (mode === 'book') {
      void fetchPublicSchedulerLink(token)
        .then((meta) => {
          if (!active) return;
          setLinkMeta(meta);
          setLoadingMeta(false);
        })
        .catch((err) => {
          if (!active) return;
          setMetaError(err instanceof Error ? err.message : 'Unable to load booking page.');
          setLoadingMeta(false);
        });
    } else {
      void fetchGuestBookingByManageToken(token)
        .then((booking) => {
          if (!active) return;
          setManageBooking(booking);
          if (booking.timezone) setGuestTimezone(booking.timezone);
          setLoadingMeta(false);
        })
        .catch((err) => {
          if (!active) return;
          setMetaError(
            err instanceof Error ? err.message : 'Booking management link is invalid or expired.'
          );
          setLoadingMeta(false);
        });
    }
    return () => {
      active = false;
    };
  }, [mode, token]);

  useEffect(() => {
    if (!selectedDate) return;
    if (mode === 'book' && (!linkMeta || !linkMeta.hostCalendarConnected)) return;
    if (mode === 'manage' && (!manageBooking || !rescheduleOpen)) return;

    let active = true;
    setLoadingSlots(true);
    setSlotsError(null);
    setSelectedSlot(null);

    const req =
      mode === 'book'
        ? fetchPublicSchedulerSlots(token, selectedDate, guestTimezone)
        : fetchGuestManageSlots(token, selectedDate, guestTimezone);

    void req
      .then((res) => {
        if (!active) return;
        setSlots(res.slots || []);
        setLoadingSlots(false);
      })
      .catch((err) => {
        if (!active) return;
        setSlots([]);
        setSlotsError(err instanceof Error ? err.message : 'Unable to load availability.');
        setLoadingSlots(false);
      });

    return () => {
      active = false;
    };
  }, [mode, token, selectedDate, guestTimezone, linkMeta, manageBooking, rescheduleOpen]);

  const handleBookSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedSlot || !guestName.trim() || !guestEmail.trim()) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const idempotencyKey = `web_${token}_${selectedSlot.startIso}_${guestEmail.trim().toLowerCase()}`;
      const res = await bookPublicSchedulerSlot(token, {
        startIso: selectedSlot.startIso,
        endIso: selectedSlot.endIso,
        timezone: guestTimezone,
        guestName: guestName.trim(),
        guestEmail: guestEmail.trim(),
        guestCompany: guestCompany.trim(),
        guestPhone: guestPhone.trim(),
        guestNotes: guestNotes.trim(),
        customValues,
        idempotencyKey,
      });
      setConfirmedBooking(res);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Booking could not be confirmed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleGuestReschedule = async () => {
    if (!selectedSlot) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await rescheduleGuestBooking(token, {
        startIso: selectedSlot.startIso,
        endIso: selectedSlot.endIso,
        timezone: guestTimezone,
      });
      setManageBooking((prev) =>
        prev
          ? {
              ...prev,
              startIso: res.booking.startIso || selectedSlot.startIso,
              endIso: res.booking.endIso || selectedSlot.endIso,
              timezone: res.booking.timezone || guestTimezone,
              status: 'rescheduled',
              meetUri: res.booking.meetUri ?? prev.meetUri,
            }
          : prev
      );
      setRescheduleOpen(false);
      setManageActionDone('Your meeting has been rescheduled and calendar invites were updated.');
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Unable to reschedule booking.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleGuestCancel = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      await cancelGuestBooking(token, cancelReason.trim() || 'Cancelled by guest');
      setManageBooking((prev) => (prev ? { ...prev, status: 'cancelled' } : prev));
      setConfirmCancel(false);
      setManageActionDone('This meeting has been cancelled on Google Calendar.');
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Unable to cancel meeting.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loadingMeta) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#090D16] flex items-center justify-center p-6">
        <div className="flex items-center gap-2.5 text-sm text-[#64748B] dark:text-[#94A3B8]">
          <Loader2 className="w-4 h-4 animate-spin text-[#2563EB]" />
          <span>Loading scheduling details...</span>
        </div>
      </div>
    );
  }

  if (metaError) {
    return (
      <div className="min-h-screen bg-[#F8FAFC] dark:bg-[#090D16] flex items-center justify-center p-6">
        <div className="studio-card max-w-md w-full p-6 text-center space-y-3">
          <AlertCircle className="w-8 h-8 text-[#DC2626] mx-auto" />
          <h1 className="text-base font-semibold text-slate-900 dark:text-[#F8FAFC]">
            Scheduling Link Unavailable
          </h1>
          <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">{metaError}</p>
        </div>
      </div>
    );
  }

  if (mode === 'manage' && manageBooking) {
    const formattedWhen = new Intl.DateTimeFormat('en-US', {
      timeZone: manageBooking.timezone || 'UTC',
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(new Date(manageBooking.startIso));

    return (
      <div
        className="min-h-screen bg-[#F8FAFC] dark:bg-[#090D16] py-8 px-4"
        data-testid="public-manage-booking-page"
      >
        <div className="max-w-2xl mx-auto space-y-4">
          <div className="studio-card p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] pb-4">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-[#2563EB] dark:text-[#3B82F6]">
                  Manage Scheduled Meeting
                </p>
                <h1 className="text-lg font-bold text-slate-900 dark:text-[#F8FAFC] mt-0.5">
                  {manageBooking.bookingLinkTitle}
                </h1>
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1">
                  Host: {manageBooking.hostName} · Guest: {manageBooking.guestName} ({manageBooking.guestEmail})
                </p>
              </div>
              <span
                className={`text-xs font-semibold ${
                  manageBooking.status === 'cancelled'
                    ? 'text-[#DC2626] dark:text-[#F87171]'
                    : 'text-emerald-700 dark:text-emerald-400'
                }`}
              >
                {manageBooking.status === 'cancelled'
                  ? 'Cancelled'
                  : manageBooking.status === 'rescheduled'
                    ? 'Rescheduled'
                    : 'Confirmed'}
              </span>
            </div>

            {manageActionDone && (
              <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{manageActionDone}</span>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="studio-card-subtle p-3 space-y-1">
                <span className="text-[#64748B] dark:text-[#94A3B8] flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5" />
                  Date &amp; Time
                </span>
                <p className="font-semibold text-slate-900 dark:text-[#F8FAFC] tabular-nums">
                  {formattedWhen}
                </p>
                <p className="text-[11px] font-mono text-[#64748B] dark:text-[#94A3B8]">
                  {manageBooking.timezone} · {manageBooking.durationMinutes} min
                </p>
              </div>

              <div className="studio-card-subtle p-3 space-y-1">
                <span className="text-[#64748B] dark:text-[#94A3B8] flex items-center gap-1.5">
                  <Video className="w-3.5 h-3.5" />
                  Google Meet
                </span>
                {manageBooking.status === 'cancelled' ? (
                  <p className="text-[#64748B] dark:text-[#94A3B8]">Cancelled</p>
                ) : manageBooking.meetUri ? (
                  <a
                    href={manageBooking.meetUri}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 font-semibold text-[#2563EB] dark:text-[#60A5FA] hover:underline break-all"
                  >
                    <span>Join Google Meet</span>
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                  </a>
                ) : (
                  <p className="text-amber-700 dark:text-amber-300">
                    {manageBooking.meetStatus === 'pending'
                      ? 'Meet link provisioning on Google Calendar'
                      : 'Calendar invite sent without Meet URL'}
                  </p>
                )}
              </div>
            </div>

            {manageBooking.status !== 'cancelled' && (
              <div className="flex flex-wrap items-center gap-2 pt-2">
                <button
                  type="button"
                  data-testid="guest-toggle-reschedule-btn"
                  onClick={() => {
                    setRescheduleOpen((v) => !v);
                    setConfirmCancel(false);
                  }}
                  className="h-9 px-3.5 studio-btn bg-[#2563EB] dark:bg-[#3B82F6] text-white text-xs font-semibold cursor-pointer"
                >
                  {rescheduleOpen ? 'Close Reschedule Picker' : 'Reschedule Meeting'}
                </button>
                <button
                  type="button"
                  data-testid="guest-toggle-cancel-btn"
                  onClick={() => {
                    setConfirmCancel((v) => !v);
                    setRescheduleOpen(false);
                  }}
                  className="h-9 px-3.5 studio-btn border border-red-200 dark:border-red-900 text-[#DC2626] dark:text-[#F87171] text-xs font-semibold cursor-pointer"
                >
                  Cancel Meeting
                </button>
              </div>
            )}

            {rescheduleOpen && manageBooking.status !== 'cancelled' && (
              <div className="studio-card-subtle p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-900 dark:text-[#F8FAFC]">
                    Choose a New Date &amp; Time
                  </span>
                  <select
                    value={guestTimezone}
                    onChange={(e) => setGuestTimezone(e.target.value)}
                    aria-label="Guest timezone"
                    className="h-8 px-2 text-xs studio-input"
                  >
                    {timezoneOptions.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex gap-1.5 overflow-x-auto pb-1">
                  {dateChips.map((d) => (
                    <button
                      key={d.iso}
                      type="button"
                      onClick={() => setSelectedDate(d.iso)}
                      className={`px-2.5 py-1.5 rounded-lg border text-xs shrink-0 cursor-pointer ${
                        selectedDate === d.iso
                          ? 'bg-[#2563EB] text-white border-[#2563EB]'
                          : 'bg-white dark:bg-[#0F1623] text-slate-700 dark:text-[#F8FAFC] border-[rgba(15,23,42,0.12)] dark:border-[#1E293B]'
                      }`}
                    >
                      <span className="font-semibold">{d.weekday}</span>{' '}
                      <span className="font-mono">{d.label}</span>
                    </button>
                  ))}
                </div>

                {loadingSlots ? (
                  <p className="text-xs text-[#64748B] flex items-center gap-1.5">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" /> Checking live FreeBusy availability...
                  </p>
                ) : slotsError ? (
                  <p className="text-xs text-[#DC2626]">{slotsError}</p>
                ) : slots.length === 0 ? (
                  <p className="text-xs text-[#64748B]">No open slots on this date.</p>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {slots.map((s) => (
                      <button
                        key={s.startIso}
                        type="button"
                        onClick={() => setSelectedSlot(s)}
                        className={`py-2 px-2.5 rounded-lg border text-xs font-mono tabular-nums cursor-pointer ${
                          selectedSlot?.startIso === s.startIso
                            ? 'bg-[#2563EB] text-white border-[#2563EB]'
                            : 'bg-white dark:bg-[#0F1623] text-slate-800 dark:text-[#F8FAFC] border-[rgba(15,23,42,0.12)] dark:border-[#1E293B]'
                        }`}
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                )}

                {submitError && <p className="text-xs text-[#DC2626]">{submitError}</p>}

                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={!selectedSlot || submitting}
                    onClick={handleGuestReschedule}
                    className="h-9 px-4 studio-btn bg-[#2563EB] text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    {submitting ? 'Updating...' : 'Confirm New Time'}
                  </button>
                </div>
              </div>
            )}

            {confirmCancel && manageBooking.status !== 'cancelled' && (
              <div className="studio-card-subtle p-4 space-y-3 border-red-200 dark:border-red-900">
                <p className="text-xs font-semibold text-[#DC2626] dark:text-[#F87171]">
                  Cancel this Google Calendar meeting?
                </p>
                <input
                  type="text"
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  placeholder="Optional reason for cancelling..."
                  className="w-full h-9 px-3 text-xs studio-input"
                />
                {submitError && <p className="text-xs text-[#DC2626]">{submitError}</p>}
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmCancel(false)}
                    className="h-8 px-3 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] text-xs cursor-pointer"
                  >
                    Keep Meeting
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={handleGuestCancel}
                    className="h-8 px-3 studio-btn bg-[#DC2626] text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
                  >
                    {submitting ? 'Cancelling...' : 'Confirm Cancellation'}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // Book Mode
  return (
    <div
      className="min-h-screen bg-[#F8FAFC] dark:bg-[#090D16] py-8 px-4"
      data-testid="public-booking-page"
    >
      <div className="max-w-3xl mx-auto">
        {confirmedBooking ? (
          <div className="studio-card p-6 space-y-4" data-testid="public-booking-confirmed">
            <div className="flex items-start gap-3">
              <CheckCircle2 className="w-6 h-6 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <h1 className="text-lg font-bold text-slate-900 dark:text-[#F8FAFC]">
                  Meeting Confirmed
                </h1>
                <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1">
                  {confirmedBooking.booking.bookingLinkTitle} with {confirmedBooking.booking.hostName}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="studio-card-subtle p-3 space-y-1">
                <span className="text-[#64748B] dark:text-[#94A3B8]">When</span>
                <p className="font-semibold text-slate-900 dark:text-[#F8FAFC] tabular-nums">
                  {new Intl.DateTimeFormat('en-US', {
                    timeZone: confirmedBooking.booking.timezone || 'UTC',
                    dateStyle: 'full',
                    timeStyle: 'short',
                  }).format(new Date(confirmedBooking.booking.startIso))}
                </p>
                <p className="font-mono text-[11px] text-[#64748B]">
                  {confirmedBooking.booking.timezone}
                </p>
              </div>

              <div className="studio-card-subtle p-3 space-y-1">
                <span className="text-[#64748B] dark:text-[#94A3B8]">Google Meet</span>
                {confirmedBooking.booking.meetUri ? (
                  <a
                    href={confirmedBooking.booking.meetUri}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-[#2563EB] dark:text-[#60A5FA] hover:underline inline-flex items-center gap-1 break-all"
                  >
                    <span>{confirmedBooking.booking.meetUri}</span>
                    <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                  </a>
                ) : (
                  <p className="text-amber-700 dark:text-amber-300">
                    {confirmedBooking.booking.meetStatus === 'pending'
                      ? 'Google Meet conference link is provisioning on Google Calendar.'
                      : 'Confirmed on Google Calendar.'}
                  </p>
                )}
              </div>
            </div>

            <div className="studio-card-subtle p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-[#64748B] dark:text-[#94A3B8]">
                Need to reschedule or cancel later?
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard?.writeText(confirmedBooking.manageUrl);
                    setCopiedManage(true);
                    setTimeout(() => setCopiedManage(false), 1800);
                  }}
                  className="h-8 px-2.5 studio-btn border border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] bg-white dark:bg-[#0F1623] inline-flex items-center gap-1 cursor-pointer"
                >
                  {copiedManage ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedManage ? 'Copied' : 'Copy Manage Link'}</span>
                </button>
                <a
                  href={confirmedBooking.manageUrl}
                  className="h-8 px-3 studio-btn bg-[#2563EB] text-white font-semibold inline-flex items-center gap-1"
                >
                  <span>Manage Booking</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>
          </div>
        ) : linkMeta ? (
          <div className="studio-card overflow-hidden grid grid-cols-1 md:grid-cols-12">
            {/* Left Info Rail */}
            <div className="md:col-span-4 p-5 border-b md:border-b-0 md:border-r border-[rgba(15,23,42,0.06)] dark:border-[#1E293B] bg-[#F4F7FA]/60 dark:bg-[#161F30]/60 space-y-4">
              <div>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-[#2563EB] dark:text-[#60A5FA]">
                  Book a Meeting
                </p>
                <h1 className="text-lg font-bold text-slate-900 dark:text-[#F8FAFC] mt-1">
                  {linkMeta.title}
                </h1>
                {linkMeta.description && (
                  <p className="text-xs text-[#64748B] dark:text-[#94A3B8] mt-1.5 leading-relaxed">
                    {linkMeta.description}
                  </p>
                )}
              </div>

              <div className="space-y-2 text-xs text-[#64748B] dark:text-[#94A3B8]">
                <div className="flex items-center gap-2">
                  <User className="w-3.5 h-3.5 shrink-0" />
                  <span className="text-slate-900 dark:text-[#F8FAFC] font-medium">
                    {linkMeta.hostName}
                  </span>
                </div>
                <div className="flex items-center gap-2 font-mono tabular-nums">
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  <span>{linkMeta.durationMinutes} minutes</span>
                </div>
                <div className="flex items-center gap-2">
                  <Video className="w-3.5 h-3.5 shrink-0" />
                  <span>{linkMeta.enableMeet ? 'Google Meet video link' : 'Calendar invite'}</span>
                </div>
                <div className="pt-1">
                  <label className="text-[11px] font-medium flex items-center gap-1 mb-1">
                    <Globe className="w-3 h-3" /> Your Timezone
                  </label>
                  <select
                    value={guestTimezone}
                    onChange={(e) => setGuestTimezone(e.target.value)}
                    className="w-full h-8 px-2 text-xs studio-input"
                  >
                    {timezoneOptions.map((tz) => (
                      <option key={tz} value={tz}>
                        {tz}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            {/* Right Slot Picker & Booking Form */}
            <div className="md:col-span-8 p-5 space-y-4">
              {!linkMeta.hostCalendarConnected ? (
                <div className="p-4 rounded-lg border border-amber-200 dark:border-amber-900 bg-amber-50/70 dark:bg-amber-950/30 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2.5">
                  <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-semibold">Host calendar is temporarily disconnected</p>
                    <p className="mt-0.5">
                      Live availability cannot be checked until {linkMeta.hostName} reconnects Google Calendar.
                    </p>
                  </div>
                </div>
              ) : (
                <>
                  {/* Compact Date Strip */}
                  <div>
                    <span className="block text-xs font-semibold text-slate-900 dark:text-[#F8FAFC] mb-2">
                      1. Select Date
                    </span>
                    <div className="flex gap-1.5 overflow-x-auto pb-1">
                      {dateChips.map((d) => (
                        <button
                          key={d.iso}
                          type="button"
                          onClick={() => setSelectedDate(d.iso)}
                          className={`px-2.5 py-1.5 rounded-lg border text-xs shrink-0 cursor-pointer transition-colors ${
                            selectedDate === d.iso
                              ? 'bg-[#2563EB] text-white border-[#2563EB]'
                              : 'bg-white dark:bg-[#0F1623] text-slate-700 dark:text-[#F8FAFC] border-[rgba(15,23,42,0.12)] dark:border-[#1E293B]'
                          }`}
                        >
                          <span className="font-semibold">{d.weekday}</span>{' '}
                          <span className="font-mono">{d.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Available Slots */}
                  <div>
                    <span className="block text-xs font-semibold text-slate-900 dark:text-[#F8FAFC] mb-2">
                      2. Select Available Time
                    </span>
                    {loadingSlots ? (
                      <div className="py-4 text-xs text-[#64748B] flex items-center gap-2">
                        <Loader2 className="w-4 h-4 animate-spin text-[#2563EB]" />
                        <span>Checking Google Calendar FreeBusy...</span>
                      </div>
                    ) : slotsError ? (
                      <p className="text-xs text-[#DC2626]">{slotsError}</p>
                    ) : slots.length === 0 ? (
                      <p className="text-xs text-[#64748B] dark:text-[#94A3B8]">
                        No open slots available on {selectedDate}. Try another day above.
                      </p>
                    ) : (
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-48 overflow-y-auto pr-1">
                        {slots.map((slot) => (
                          <button
                            key={slot.startIso}
                            type="button"
                            onClick={() => setSelectedSlot(slot)}
                            className={`py-2 px-2.5 rounded-lg border text-xs font-mono tabular-nums cursor-pointer ${
                              selectedSlot?.startIso === slot.startIso
                                ? 'bg-[#2563EB] text-white border-[#2563EB] font-semibold'
                                : 'bg-white dark:bg-[#0F1623] text-slate-800 dark:text-[#F8FAFC] border-[rgba(15,23,42,0.12)] dark:border-[#1E293B] hover:border-[#2563EB]'
                            }`}
                          >
                            {slot.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Guest Form */}
                  {selectedSlot && (
                    <form onSubmit={handleBookSubmit} className="space-y-3 pt-2 border-t border-[rgba(15,23,42,0.06)] dark:border-[#1E293B]">
                      <span className="block text-xs font-semibold text-slate-900 dark:text-[#F8FAFC]">
                        3. Your Details ({selectedSlot.label})
                      </span>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <input
                          type="text"
                          required
                          placeholder="Full Name *"
                          value={guestName}
                          onChange={(e) => setGuestName(e.target.value)}
                          className="h-9 px-3 text-xs studio-input"
                        />
                        <input
                          type="email"
                          required
                          placeholder="Work Email *"
                          value={guestEmail}
                          onChange={(e) => setGuestEmail(e.target.value)}
                          className="h-9 px-3 text-xs studio-input"
                        />
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <input
                          type="text"
                          placeholder="Company"
                          value={guestCompany}
                          onChange={(e) => setGuestCompany(e.target.value)}
                          className="h-9 px-3 text-xs studio-input"
                        />
                        <input
                          type="text"
                          placeholder="Phone / WhatsApp"
                          value={guestPhone}
                          onChange={(e) => setGuestPhone(e.target.value)}
                          className="h-9 px-3 text-xs studio-input"
                        />
                      </div>
                      {linkMeta.customFields.map((cf) => (
                        <div key={cf.id}>
                          <label className="block text-[11px] text-[#64748B] dark:text-[#94A3B8] mb-1">
                            {cf.label}
                          </label>
                          {cf.type === 'select' ? (
                            <select
                              value={customValues[cf.id] || ''}
                              onChange={(e) =>
                                setCustomValues((prev) => ({ ...prev, [cf.id]: e.target.value }))
                              }
                              className="w-full h-8 px-2.5 text-xs studio-input"
                            >
                              <option value="">Select...</option>
                              {cf.options.map((opt) => (
                                <option key={opt} value={opt}>
                                  {opt}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <input
                              type="text"
                              value={customValues[cf.id] || ''}
                              onChange={(e) =>
                                setCustomValues((prev) => ({ ...prev, [cf.id]: e.target.value }))
                              }
                              className="w-full h-8 px-2.5 text-xs studio-input"
                            />
                          )}
                        </div>
                      ))}
                      <textarea
                        rows={2}
                        placeholder="Agenda or notes for the call..."
                        value={guestNotes}
                        onChange={(e) => setGuestNotes(e.target.value)}
                        className="w-full px-3 py-2 text-xs studio-input"
                      />
                      {submitError && (
                        <p className="text-xs font-medium text-[#DC2626]">{submitError}</p>
                      )}
                      <button
                        type="submit"
                        disabled={submitting}
                        className="w-full h-9 studio-btn bg-[#2563EB] dark:bg-[#3B82F6] text-white text-xs font-semibold disabled:opacity-50 cursor-pointer"
                      >
                        {submitting ? 'Booking on Google Calendar...' : 'Confirm Booking'}
                      </button>
                    </form>
                  )}
                </>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
};
