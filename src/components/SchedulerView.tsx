import React, { useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  CalendarCheck2,
  Check,
  Clock,
  Copy,
  ExternalLink,
  Link2,
  MapPin,
  Pencil,
  Plus,
  Send,
  Trash2,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import {
  detectBookingProvider,
  toCalendarEmbedSrc,
  validateExternalBookingUrl,
} from '../lib/formConfig';
import { BookingLink, BookingProvider, CustomFieldDefinition } from '../types/crm';
import { offsetDaysISO } from '../utils/formatters';
import { SelectedRecord } from './RecordDetailDrawer';

interface SchedulerViewProps {
  bookingLinks: BookingLink[];
  customFields: CustomFieldDefinition[];
  actions: CrmActions;
  onSelectRecord: (record: SelectedRecord) => void;
  onInsertIntoOutreach?: (bookingUrl: string, title: string) => void;
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const PROVIDER_LABELS: Record<BookingProvider, string> = {
  calcom: 'Cal.com',
  google_calendar: 'Google Calendar',
  calendly: 'Calendly',
  custom: 'Custom HTTPS URL',
};

export const SchedulerView: React.FC<SchedulerViewProps> = ({
  bookingLinks,
  customFields,
  actions,
  onSelectRecord,
  onInsertIntoOutreach,
}) => {
  const contactCustomFields = customFields.filter((f) => f.entity === 'contact');

  const [selectedLinkId, setSelectedLinkId] = useState<string>(bookingLinks[0]?.id || '');
  const [creating, setCreating] = useState(false);
  const [editingUrl, setEditingUrl] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [rightTab, setRightTab] = useState<'hub' | 'log'>('hub');

  // New Booking Link form
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [provider, setProvider] = useState<BookingProvider>('calcom');
  const [externalUrl, setExternalUrl] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [durationMinutes, setDurationMinutes] = useState('30');
  const [locationOrUrl, setLocationOrUrl] = useState('Google Meet');
  const [availableDays, setAvailableDays] = useState<string[]>(['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
  const [startHour, setStartHour] = useState('9');
  const [endHour, setEndHour] = useState('17');
  const [mappedFieldIds, setMappedFieldIds] = useState<string[]>([]);
  const [createError, setCreateError] = useState<string | null>(null);

  // Quick-connect / edit external URL for existing link
  const [quickUrlDraft, setQuickUrlDraft] = useState('');
  const [quickProviderDraft, setQuickProviderDraft] = useState<BookingProvider>('calcom');
  const [quickOwnerDraft, setQuickOwnerDraft] = useState('');
  const [quickUrlError, setQuickUrlError] = useState<string | null>(null);
  const [savingQuickUrl, setSavingQuickUrl] = useState(false);

  // Log Confirmed Meeting onto Contacts & Deals
  const upcomingDates = useMemo(
    () => [offsetDaysISO(0), offsetDaysISO(1), offsetDaysISO(2), offsetDaysISO(3)],
    []
  );
  const [selectedDate, setSelectedDate] = useState(upcomingDates[0]);
  const [selectedSlot, setSelectedSlot] = useState('10:00');
  const [guestFirst, setGuestFirst] = useState('');
  const [guestLast, setGuestLast] = useState('');
  const [guestEmail, setGuestEmail] = useState('');
  const [guestCompany, setGuestCompany] = useState('');
  const [guestPhone, setGuestPhone] = useState('');
  const [guestNotes, setGuestNotes] = useState('');
  const [guestCustomValues, setGuestCustomValues] = useState<Record<string, string>>({});
  const [submittingBooking, setSubmittingBooking] = useState(false);
  const [bookedResult, setBookedResult] = useState<{ contactId: string; dealId: string } | null>(
    null
  );

  const activeLink = useMemo(
    () => bookingLinks.find((b) => b.id === selectedLinkId) || bookingLinks[0] || null,
    [bookingLinks, selectedLinkId]
  );

  useEffect(() => {
    if (!activeLink) return;
    setQuickUrlDraft(activeLink.externalUrl || '');
    setQuickProviderDraft(
      activeLink.provider ||
        (activeLink.externalUrl ? detectBookingProvider(activeLink.externalUrl) : 'calcom')
    );
    setQuickOwnerDraft(activeLink.ownerName || '');
    setQuickUrlError(null);
    setEditingUrl(false);
  }, [activeLink?.id, activeLink?.externalUrl, activeLink?.provider, activeLink?.ownerName]);

  const generatedSlots = useMemo(() => {
    if (!activeLink) return [];
    const slots: string[] = [];
    const step = Math.max(15, activeLink.durationMinutes);
    let minutes = activeLink.startHour * 60;
    const endMinutes = activeLink.endHour * 60;
    while (minutes + step <= endMinutes && slots.length < 12) {
      const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
      const mm = String(minutes % 60).padStart(2, '0');
      slots.push(`${hh}:${mm}`);
      minutes += Math.max(30, step);
    }
    return slots;
  }, [activeLink]);

  const linkCustomFields = useMemo(() => {
    if (!activeLink) return [];
    return contactCustomFields.filter((f) => activeLink.customFieldIds.includes(f.id));
  }, [activeLink, contactCustomFields]);

  const handleCreateLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setCreateError(null);

    let normalizedExternal = '';
    let resolvedProvider: BookingProvider = provider;
    if (externalUrl.trim()) {
      const check = validateExternalBookingUrl(externalUrl.trim());
      if (!check.valid) {
        setCreateError(check.reason || 'Please enter a valid HTTPS scheduling link.');
        return;
      }
      normalizedExternal = check.normalizedUrl;
      resolvedProvider = check.provider;
    }

    const cleanSlug =
      slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-') ||
      title.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const id = await actions.createBookingLink({
      slug: cleanSlug,
      title: title.trim(),
      provider: resolvedProvider,
      externalUrl: normalizedExternal,
      ownerName: ownerName.trim() || 'Sales Team',
      durationMinutes: Number(durationMinutes) || 30,
      locationOrUrl: locationOrUrl.trim() || 'Google Meet',
      availableDays: availableDays.length > 0 ? availableDays : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      startHour: Number(startHour) || 9,
      endHour: Math.max((Number(startHour) || 9) + 1, Number(endHour) || 17),
      active: true,
      bookingsCount: 0,
      customFieldIds: mappedFieldIds,
    });
    setSelectedLinkId(id);
    setCreating(false);
    setTitle('');
    setSlug('');
    setExternalUrl('');
    setOwnerName('');
    setMappedFieldIds([]);
  };

  const handleSaveExternalUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeLink) return;
    setQuickUrlError(null);
    const trimmed = quickUrlDraft.trim();
    if (!trimmed) {
      setSavingQuickUrl(true);
      try {
        await actions.updateBookingLink(activeLink.id, {
          externalUrl: '',
          provider: quickProviderDraft,
          ownerName: quickOwnerDraft.trim() || activeLink.ownerName || 'Sales Team',
        });
        setEditingUrl(false);
      } finally {
        setSavingQuickUrl(false);
      }
      return;
    }
    const check = validateExternalBookingUrl(trimmed);
    if (!check.valid) {
      setQuickUrlError(check.reason || 'Invalid HTTPS booking link.');
      return;
    }
    setSavingQuickUrl(true);
    try {
      await actions.updateBookingLink(activeLink.id, {
        externalUrl: check.normalizedUrl,
        provider: check.provider,
        ownerName: quickOwnerDraft.trim() || activeLink.ownerName || 'Sales Team',
      });
      setEditingUrl(false);
    } finally {
      setSavingQuickUrl(false);
    }
  };

  const handleBookSlot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeLink || !guestFirst.trim() || !guestLast.trim() || !guestEmail.trim()) return;
    setSubmittingBooking(true);
    try {
      const res = await actions.bookMeetingSlot(activeLink, {
        firstName: guestFirst.trim(),
        lastName: guestLast.trim(),
        email: guestEmail.trim(),
        companyName: guestCompany.trim(),
        phone: guestPhone.trim(),
        date: selectedDate,
        slotTime: selectedSlot || generatedSlots[0] || '10:00',
        notes: guestNotes.trim(),
        customValues: guestCustomValues,
      });
      setBookedResult(res);
      setGuestFirst('');
      setGuestLast('');
      setGuestEmail('');
      setGuestCompany('');
      setGuestPhone('');
      setGuestNotes('');
      setGuestCustomValues({});
    } finally {
      setSubmittingBooking(false);
    }
  };

  const toggleDay = (day: string) => {
    setAvailableDays((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day]
    );
  };

  const activeUrlCheck = activeLink?.externalUrl
    ? validateExternalBookingUrl(activeLink.externalUrl)
    : null;
  const activeValidExternalUrl = activeUrlCheck?.valid ? activeUrlCheck.normalizedUrl : '';
  const activeProvider: BookingProvider =
    activeLink?.provider ||
    (activeValidExternalUrl ? detectBookingProvider(activeValidExternalUrl) : 'calcom');
  const activeEmbedSrc = activeValidExternalUrl
    ? toCalendarEmbedSrc(activeValidExternalUrl, activeProvider)
    : '';

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left: Team Booking Links & Config */}
      <div className="lg:col-span-5 min-w-0 space-y-4">
        <div className="studio-card overflow-hidden">
          <div className="p-4 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.015em]">
                Team Booking Links
              </h2>
              <p className="text-xs text-[#64748B] dark:text-slate-400">
                Connect Cal.com, Google Calendar, or Calendly to sync meetings
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCreating((v) => !v)}
              className="studio-press px-3 py-1.5 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{creating ? 'Close' : 'New Link'}</span>
            </button>
          </div>

          {creating && (
            <form onSubmit={handleCreateLink} className="p-4 bg-[#F4F7FA] dark:bg-[#161F30] border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] space-y-3">
              <div>
                <label className="block text-xs font-medium text-[#475569] dark:text-slate-300 mb-1">
                  Meeting Title *
                </label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. 20-Min Discovery Call"
                  className="studio-input w-full h-9 px-3 text-sm bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-xs font-medium text-[#475569] dark:text-slate-300 mb-1">
                    Calendar Provider
                  </label>
                  <select
                    value={provider}
                    onChange={(e) => setProvider(e.target.value as BookingProvider)}
                    className="studio-input w-full h-9 px-2.5 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="calcom">Cal.com</option>
                    <option value="google_calendar">Google Calendar Schedule</option>
                    <option value="calendly">Calendly</option>
                    <option value="custom">Custom HTTPS Link</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Host / Rep Name
                  </label>
                  <input
                    type="text"
                    value={ownerName}
                    onChange={(e) => setOwnerName(e.target.value)}
                    placeholder="e.g. Alex Mercer"
                    className="w-full h-9 px-3 text-xs bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Live Scheduling URL (HTTPS)
                </label>
                <input
                  type="url"
                  value={externalUrl}
                  onChange={(e) => {
                    setExternalUrl(e.target.value);
                    if (e.target.value.startsWith('https://')) {
                      setProvider(detectBookingProvider(e.target.value));
                    }
                  }}
                  placeholder="https://cal.com/your-team/discovery or https://calendar.app.google/..."
                  className="w-full h-9 px-3 text-xs font-mono bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg"
                />
                {createError && (
                  <p className="mt-1 text-[11px] font-medium text-red-600 dark:text-red-400">{createError}</p>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Slug</label>
                  <input
                    type="text"
                    value={slug}
                    onChange={(e) => setSlug(e.target.value)}
                    placeholder="discovery-call"
                    className="w-full h-9 px-3 text-xs font-mono bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Duration</label>
                  <select
                    value={durationMinutes}
                    onChange={(e) => setDurationMinutes(e.target.value)}
                    className="w-full h-9 px-2.5 text-sm bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-lg"
                  >
                    <option value="15">15 min</option>
                    <option value="30">30 min</option>
                    <option value="45">45 min</option>
                    <option value="60">60 min</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-1">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">From</label>
                  <input
                    type="number"
                    min={0}
                    max={22}
                    value={startHour}
                    onChange={(e) => setStartHour(e.target.value)}
                    className="w-full h-8 px-2 text-xs font-mono bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-md"
                  />
                </div>
                <div className="col-span-1">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">To</label>
                  <input
                    type="number"
                    min={1}
                    max={24}
                    value={endHour}
                    onChange={(e) => setEndHour(e.target.value)}
                    className="w-full h-8 px-2 text-xs font-mono bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-md"
                  />
                </div>
                <div className="col-span-1">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Location</label>
                  <input
                    type="text"
                    value={locationOrUrl}
                    onChange={(e) => setLocationOrUrl(e.target.value)}
                    className="w-full h-8 px-2 text-xs bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-slate-100 rounded-md"
                  />
                </div>
              </div>

              <div>
                <span className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Available Days</span>
                <div className="flex flex-wrap gap-1.5">
                  {WEEKDAYS.map((day) => {
                    const active = availableDays.includes(day);
                    return (
                      <button
                        key={day}
                        type="button"
                        onClick={() => toggleDay(day)}
                        className={`studio-press px-2 py-1 text-xs rounded-md border cursor-pointer ${
                          active
                            ? 'bg-[#0B1120] dark:bg-blue-600 text-white border-[#0B1120] dark:border-blue-600'
                            : 'bg-white dark:bg-slate-800 text-[#475569] dark:text-slate-300 border-[rgba(15,23,42,0.1)] dark:border-slate-700 hover:border-[rgba(15,23,42,0.2)] dark:hover:border-slate-600'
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
                  <span className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Collect Contact Custom Fields
                  </span>
                  <div className="space-y-1">
                    {contactCustomFields.map((cf) => (
                      <label key={cf.id} className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
                        <input
                          type="checkbox"
                          checked={mappedFieldIds.includes(cf.id)}
                          onChange={(e) =>
                            setMappedFieldIds((prev) =>
                              e.target.checked ? [...prev, cf.id] : prev.filter((id) => id !== cf.id)
                            )
                          }
                        />
                        <span>{cf.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex justify-end">
                <button
                  type="submit"
                  className="studio-press px-3.5 py-1.5 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-lg cursor-pointer"
                >
                  Save Booking Link
                </button>
              </div>
            </form>
          )}

          <div className="divide-y divide-[rgba(15,23,42,0.06)] dark:divide-[#1E293B]">
            {bookingLinks.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#64748B] dark:text-slate-400">
                No booking links created yet.
              </div>
            ) : (
              bookingLinks.map((link) => {
                const isSelected = activeLink?.id === link.id;
                const linkUrl = link.externalUrl?.trim() || '';
                const linkProviderLabel =
                  PROVIDER_LABELS[link.provider || (linkUrl ? detectBookingProvider(linkUrl) : 'calcom')];
                return (
                  <div
                    key={link.id}
                    onClick={() => {
                      setSelectedLinkId(link.id);
                      setBookedResult(null);
                    }}
                    className={`p-4 cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-[#EFF6FF] dark:bg-blue-950/40'
                        : 'hover:bg-[#F4F7FA] dark:hover:bg-[#161F30]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="text-sm font-semibold text-[#0F172A] dark:text-slate-100 truncate">
                            {link.title}
                          </p>
                          <span className="text-[11px] font-medium text-[#1D4ED8] dark:text-blue-400 shrink-0">
                            {linkProviderLabel}
                          </span>
                        </div>
                        <p className="text-xs font-mono text-[#64748B] dark:text-slate-400 truncate mt-0.5">
                          {linkUrl || `Connect scheduling URL (${link.slug})`}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {linkUrl && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              navigator.clipboard?.writeText(linkUrl);
                              setCopiedId(link.id);
                              setTimeout(() => setCopiedId(null), 1800);
                            }}
                            className="studio-press px-2 py-1 text-xs font-medium text-[#475569] dark:text-slate-200 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1 cursor-pointer"
                          >
                            {copiedId === link.id ? (
                              <Check className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            <span>{copiedId === link.id ? 'Copied' : 'Copy'}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            actions.deleteBookingLink(link.id);
                          }}
                          aria-label={`Delete ${link.title}`}
                          className="p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="mt-2.5 flex flex-wrap items-center gap-3 text-xs text-slate-600 dark:text-slate-400">
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                        <Clock className="w-3.5 h-3.5 text-slate-400" />
                        <span>{link.durationMinutes} min</span>
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <MapPin className="w-3.5 h-3.5 text-slate-400" />
                        <span>{link.locationOrUrl}</span>
                      </span>
                      <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        {link.bookingsCount} logged
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Right: Team Booking Link & Live Calendar Hub */}
      <div className="lg:col-span-7 min-w-0 studio-card p-5 sm:p-6">
        {!activeLink ? (
          <div className="py-12 text-center text-sm text-[#64748B] dark:text-slate-400">
            Select or create a booking link to configure your Cal.com or Google Calendar scheduling hub.
          </div>
        ) : (
          <div className="space-y-5">
            {/* Hub Header */}
            <div className="pb-4 border-b border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] flex flex-wrap items-start justify-between gap-3">
              <div>
                <span className="text-xs font-semibold text-[#1D4ED8] dark:text-blue-400">
                  Team Booking Link &amp; Live Calendar Hub
                </span>
                <h3 className="mt-0.5 text-lg font-bold text-[#0F172A] dark:text-slate-100 font-display tracking-[-0.02em]">
                  {activeLink.title}
                </h3>
                <p className="text-xs text-[#64748B] dark:text-slate-400 mt-1 tabular-nums">
                  {PROVIDER_LABELS[activeProvider]} · {activeLink.durationMinutes} min ·{' '}
                  {activeLink.locationOrUrl}
                  {activeLink.ownerName ? ` · Host: ${activeLink.ownerName}` : ''}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    actions.updateBookingLink(activeLink.id, { active: !activeLink.active })
                  }
                  className={`studio-press px-3 py-1.5 text-xs font-medium border rounded-lg cursor-pointer whitespace-nowrap shrink-0 ${
                    activeLink.active
                      ? 'text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800 bg-emerald-50/70 dark:bg-emerald-950/40'
                      : 'text-[#64748B] dark:text-slate-400 border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] bg-[#F4F7FA] dark:bg-[#161F30]'
                  }`}
                >
                  {activeLink.active ? 'Accepting Bookings' : 'Paused'}
                </button>
                <button
                  type="button"
                  onClick={() => setEditingUrl((v) => !v)}
                  className="studio-press px-2.5 py-1.5 text-xs font-medium text-[#475569] dark:text-slate-200 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <Pencil className="w-3 h-3" />
                  <span>{editingUrl ? 'Close Editor' : 'Edit Link'}</span>
                </button>
              </div>
            </div>

            {/* Quick Share & Outreach Integration Toolbar */}
            <div className="flex flex-col gap-2.5 studio-card-subtle p-2.5">
              <div className="studio-segmented flex w-full text-xs">
                <button
                  type="button"
                  onClick={() => setRightTab('hub')}
                  className={`flex-1 min-h-[38px] px-3 py-1.5 rounded-[6px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors ${
                    rightTab === 'hub'
                      ? 'bg-white dark:bg-[#0F1623] text-[#0F172A] dark:text-slate-100 shadow-[0_1px_2px_rgba(15,23,42,0.06)] border border-slate-200 dark:border-[#1E293B]'
                      : 'text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
                  }`}
                >
                  <Calendar className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
                  <span>Live Calendar View</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab('log')}
                  className={`flex-1 min-h-[38px] px-3 py-1.5 rounded-[6px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors ${
                    rightTab === 'log'
                      ? 'bg-white dark:bg-[#0F1623] text-[#0F172A] dark:text-slate-100 shadow-[0_1px_2px_rgba(15,23,42,0.06)] border border-slate-200 dark:border-[#1E293B]'
                      : 'text-[#64748B] dark:text-slate-400 hover:text-[#0F172A] dark:hover:text-slate-100'
                  }`}
                >
                  <CalendarCheck2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>Log Confirmed Meeting</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {activeValidExternalUrl && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard?.writeText(activeValidExternalUrl);
                        setCopiedId(activeLink.id);
                        setTimeout(() => setCopiedId(null), 1800);
                      }}
                      className="studio-press px-2.5 py-1.5 text-xs font-medium text-[#475569] dark:text-slate-200 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                    >
                      {copiedId === activeLink.id ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedId === activeLink.id ? 'Copied' : 'Copy Link'}</span>
                    </button>
                    {onInsertIntoOutreach && (
                      <button
                        type="button"
                        onClick={() =>
                          onInsertIntoOutreach(activeValidExternalUrl, activeLink.title)
                        }
                        className="studio-press px-2.5 py-1.5 text-xs font-medium text-[#1D4ED8] dark:text-blue-300 bg-[#EFF6FF] dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-900/60 rounded-lg inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Send className="w-3 h-3" />
                        <span>Insert into Outreach Template</span>
                      </button>
                    )}
                    <a
                      href={activeValidExternalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="studio-press px-2.5 py-1.5 text-xs font-medium text-[#475569] dark:text-slate-200 bg-white dark:bg-[#161F30] border border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-slate-800 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                    >
                      <span>Open Booking Page</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </>
                )}
              </div>
            </div>

            {/* External Scheduling URL Editor / Connect Prompt */}
            {(editingUrl || !activeValidExternalUrl) && (
              <form
                onSubmit={handleSaveExternalUrl}
                className="p-4 studio-card-subtle space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                      <Link2 className="w-3.5 h-3.5 text-blue-600 dark:text-blue-400" />
                      <span>
                        {activeValidExternalUrl
                          ? 'Update External Calendar Scheduling Link'
                          : 'Connect Your Live Cal.com / Google Calendar / Calendly Link'}
                      </span>
                    </h4>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      Paste your real scheduling URL to embed it cleanly inside Veylo CRM and insert it into outreach emails &amp; WhatsApp templates.
                    </p>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Provider
                    </label>
                    <select
                      value={quickProviderDraft}
                      onChange={(e) => setQuickProviderDraft(e.target.value as BookingProvider)}
                      className="w-full h-9 px-2.5 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-lg"
                    >
                      <option value="calcom">Cal.com</option>
                      <option value="google_calendar">Google Calendar Schedule</option>
                      <option value="calendly">Calendly</option>
                      <option value="custom">Custom HTTPS Link</option>
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Host / Rep Name
                    </label>
                    <input
                      type="text"
                      value={quickOwnerDraft}
                      onChange={(e) => setQuickOwnerDraft(e.target.value)}
                      placeholder="Alex Mercer"
                      className="w-full h-9 px-3 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Scheduling URL (HTTPS)
                  </label>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="url"
                      value={quickUrlDraft}
                      onChange={(e) => {
                        setQuickUrlDraft(e.target.value);
                        if (e.target.value.startsWith('https://')) {
                          setQuickProviderDraft(detectBookingProvider(e.target.value));
                        }
                      }}
                      placeholder="https://cal.com/acme/30min or https://calendar.app.google/..."
                      className="flex-1 h-9 px-3 text-xs font-mono bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg"
                    />
                    <button
                      type="submit"
                      disabled={savingQuickUrl}
                      className="h-9 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg whitespace-nowrap cursor-pointer"
                    >
                      {savingQuickUrl ? 'Saving...' : 'Save Calendar Link'}
                    </button>
                  </div>
                  {quickUrlError && (
                    <p className="mt-1 text-[11px] font-medium text-red-600 dark:text-red-400">{quickUrlError}</p>
                  )}
                </div>
              </form>
            )}

            {/* Tab Content: Sandboxed Iframe Hub vs Log Confirmed Meeting */}
            {rightTab === 'hub' ? (
              activeValidExternalUrl ? (
                <div className="space-y-2.5">
                  <div className="border border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] rounded-xl overflow-hidden bg-[#F4F7FA] dark:bg-[#161F30]">
                    <iframe
                      title={`${activeLink.title} Calendar`}
                      src={activeEmbedSrc}
                      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
                      referrerPolicy="no-referrer"
                      loading="lazy"
                      className="w-full h-[540px] border-0 bg-white block"
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#64748B] dark:text-slate-400">
                    <span>
                      Previewing {PROVIDER_LABELS[activeProvider]} inside a sandboxed frame.
                    </span>
                    <a
                      href={activeValidExternalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-[#2563EB] dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                    >
                      <span>Open Booking Page in new tab</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                </div>
              ) : (
                <div className="border border-dashed border-[rgba(15,23,42,0.14)] dark:border-[#1E293B] rounded-xl p-8 text-center space-y-2">
                  <Calendar className="w-8 h-8 text-slate-300 dark:text-slate-600 mx-auto" />
                  <p className="text-sm font-semibold text-[#0F172A] dark:text-slate-100">
                    No external scheduling link saved yet
                  </p>
                  <p className="text-xs text-[#64748B] dark:text-slate-400 max-w-md mx-auto">
                    Paste your Cal.com, Google Calendar Appointment Schedule, or Calendly URL above to view your live booking calendar right here, or switch to &ldquo;Log Confirmed Meeting&rdquo; to attach an upcoming call directly to a Contact and Deal.
                  </p>
                </div>
              )
            ) : (
              <form onSubmit={handleBookSlot} className="space-y-5">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  {/* Date & Slot Picker */}
                  <div className="space-y-3">
                    <div>
                      <span className="block text-xs font-semibold text-[#475569] dark:text-slate-300 mb-2">
                        1. Meeting Date
                      </span>
                      <div className="grid grid-cols-2 gap-2">
                        {upcomingDates.map((d) => (
                          <button
                            key={d}
                            type="button"
                            onClick={() => setSelectedDate(d)}
                            className={`studio-press p-2 text-xs font-mono tabular-nums border rounded-lg inline-flex items-center justify-center gap-1.5 cursor-pointer ${
                              selectedDate === d
                                ? 'bg-[#0B1120] dark:bg-blue-600 text-white border-[#0B1120] dark:border-blue-600'
                                : 'bg-[#F4F7FA] dark:bg-[#161F30] text-[#475569] dark:text-slate-300 border-[rgba(15,23,42,0.08)] dark:border-[#1E293B] hover:bg-white dark:hover:bg-slate-800'
                            }`}
                          >
                            <Calendar className="w-3.5 h-3.5" />
                            <span>{d}</span>
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <span className="block text-xs font-semibold text-[#475569] dark:text-slate-300 mb-2">
                        2. Confirmed Time ({activeLink.durationMinutes} min)
                      </span>
                      <div className="grid grid-cols-3 gap-2">
                        {generatedSlots.map((slot) => (
                          <button
                            key={slot}
                            type="button"
                            onClick={() => setSelectedSlot(slot)}
                            className={`studio-press py-2 text-xs font-mono tabular-nums border rounded-lg cursor-pointer ${
                              selectedSlot === slot
                                ? 'bg-[#2563EB] text-white border-[#2563EB] font-semibold'
                                : 'bg-white dark:bg-[#161F30] text-[#475569] dark:text-slate-300 border-[rgba(15,23,42,0.1)] dark:border-[#1E293B] hover:border-blue-400'
                            }`}
                          >
                            {slot}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Guest Details */}
                  <div className="space-y-3">
                    <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      3. Guest &amp; CRM Deal Details
                    </span>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="text"
                        required
                        placeholder="First Name *"
                        value={guestFirst}
                        onChange={(e) => setGuestFirst(e.target.value)}
                        className="h-9 px-3 text-sm bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg min-w-0"
                      />
                      <input
                        type="text"
                        required
                        placeholder="Last Name *"
                        value={guestLast}
                        onChange={(e) => setGuestLast(e.target.value)}
                        className="h-9 px-3 text-sm bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg min-w-0"
                      />
                    </div>
                    <input
                      type="email"
                      required
                      placeholder="Work Email *"
                      value={guestEmail}
                      onChange={(e) => setGuestEmail(e.target.value)}
                      className="w-full h-9 px-3 text-sm bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg"
                    />
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="text"
                        placeholder="Company"
                        value={guestCompany}
                        onChange={(e) => setGuestCompany(e.target.value)}
                        className="h-9 px-3 text-sm bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg min-w-0"
                      />
                      <input
                        type="text"
                        placeholder="Phone / WhatsApp"
                        value={guestPhone}
                        onChange={(e) => setGuestPhone(e.target.value)}
                        className="h-9 px-3 text-sm bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg min-w-0"
                      />
                    </div>

                    {linkCustomFields.map((cf) => (
                      <div key={cf.id}>
                        <label className="block text-xs text-slate-600 dark:text-slate-400 mb-1">{cf.label}</label>
                        {cf.type === 'select' ? (
                          <select
                            value={guestCustomValues[cf.id] || ''}
                            onChange={(e) =>
                              setGuestCustomValues((prev) => ({ ...prev, [cf.id]: e.target.value }))
                            }
                            className="w-full h-8 px-2.5 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-lg"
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
                            type={cf.type === 'number' ? 'number' : cf.type === 'date' ? 'date' : 'text'}
                            value={guestCustomValues[cf.id] || ''}
                            onChange={(e) =>
                              setGuestCustomValues((prev) => ({ ...prev, [cf.id]: e.target.value }))
                            }
                            className="w-full h-8 px-2.5 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-lg"
                          />
                        )}
                      </div>
                    ))}

                    <textarea
                      rows={2}
                      placeholder="Meeting agenda or confirmed notes..."
                      value={guestNotes}
                      onChange={(e) => setGuestNotes(e.target.value)}
                      className="w-full p-2.5 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg"
                    />

                    <button
                      type="submit"
                      disabled={submittingBooking || !activeLink.active}
                      className="w-full h-9 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-medium rounded-lg cursor-pointer"
                    >
                      {submittingBooking
                        ? 'Logging Meeting...'
                        : `Log Confirmed Meeting (${selectedDate} @ ${selectedSlot})`}
                    </button>
                  </div>
                </div>

                {bookedResult && (
                  <div className="p-3.5 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-lg flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-900 dark:text-emerald-200">
                    <span>
                      Confirmed meeting logged! Synced Contact, Discovery Deal, and Meeting Activity.
                    </span>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => onSelectRecord({ kind: 'contact', id: bookedResult.contactId })}
                        className="font-semibold underline cursor-pointer"
                      >
                        Open Contact
                      </button>
                      <button
                        type="button"
                        onClick={() => onSelectRecord({ kind: 'deal', id: bookedResult.dealId })}
                        className="font-semibold underline cursor-pointer"
                      >
                        Open Deal
                      </button>
                    </div>
                  </div>
                )}
              </form>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
