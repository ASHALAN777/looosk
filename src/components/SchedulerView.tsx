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
          <div className="p-4 border-b border-light-outline-variant dark:border-dark-outline-variant flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface font-display tracking-[-0.015em]">
                Team Booking Links
              </h2>
              <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
                Connect Cal.com, Google Calendar, or Calendly to sync meetings
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCreating((v) => !v)}
              className="studio-press px-3 py-1.5 text-xs font-medium text-white bg-light-primary dark:bg-blue-600 hover:opacity-95 rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{creating ? 'Close' : 'New Link'}</span>
            </button>
          </div>

          {creating && (
            <form onSubmit={handleCreateLink} className="p-4 bg-light-surface-container-low dark:bg-dark-surface-container-low border-b border-light-outline-variant dark:border-dark-outline-variant space-y-3">
              <div>
                <label className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1">
                  Meeting Title *
                </label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="e.g. 20-Min Discovery Call"
                  className="studio-input w-full h-9 px-3 text-sm"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1">
                    Calendar Provider
                  </label>
                  <select
                    value={provider}
                    onChange={(e) => setProvider(e.target.value as BookingProvider)}
                    className="studio-input w-full h-9 px-2.5 text-xs"
                  >
                    <option value="calcom">Cal.com</option>
                    <option value="google_calendar">Google Calendar Schedule</option>
                    <option value="calendly">Calendly</option>
                    <option value="custom">Custom HTTPS Link</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-light-on-surface dark:text-dark-on-surface mb-1">
                    Host / Rep Name
                  </label>
                  <input
                    type="text"
                    value={ownerName}
                    onChange={(e) => setOwnerName(e.target.value)}
                    placeholder="e.g. Alex Mercer"
                    className="studio-input w-full h-9 px-3 text-xs"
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
                            ? 'bg-light-on-surface dark:bg-blue-600 text-white border-light-on-surface dark:border-blue-600'
                            : 'bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant border-light-outline-variant dark:border-dark-outline-variant hover:border-light-outline/40 dark:hover:border-slate-600'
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
                  className="studio-press px-3.5 py-1.5 text-xs font-medium text-white bg-light-primary dark:bg-blue-600 hover:opacity-95 rounded-lg cursor-pointer"
                >
                  Save Booking Link
                </button>
              </div>
            </form>
          )}

          <div className="divide-y divide-light-outline-variant dark:divide-dark-outline-variant">
            {bookingLinks.length === 0 ? (
              <div className="p-6 text-center text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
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
                        ? 'bg-light-primary-container dark:bg-dark-primary-container/40'
                        : 'hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container-low'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <p className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface truncate">
                            {link.title}
                          </p>
                          <span className="text-[11px] font-medium text-light-primary dark:text-dark-primary shrink-0">
                            {linkProviderLabel}
                          </span>
                        </div>
                        <p className="text-xs font-mono text-light-on-surface-variant dark:text-dark-on-surface-variant truncate mt-0.5">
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
                            className="studio-press px-2 py-1 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container rounded-lg inline-flex items-center gap-1 cursor-pointer"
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
          <div className="py-12 text-center text-sm text-light-on-surface-variant dark:text-dark-on-surface-variant">
            Select or create a booking link to configure your Cal.com or Google Calendar scheduling hub.
          </div>
        ) : (
          <div className="space-y-5">
            {/* Hub Header */}
            <div className="pb-4 border-b border-light-outline-variant dark:border-dark-outline-variant flex flex-wrap items-start justify-between gap-3">
              <div>
                <span className="text-xs font-semibold text-light-primary dark:text-dark-primary">
                  Team Booking Link &amp; Live Calendar Hub
                </span>
                <h3 className="mt-0.5 text-lg font-bold text-light-on-surface dark:text-dark-on-surface font-display tracking-[-0.02em]">
                  {activeLink.title}
                </h3>
                <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-1 tabular-nums">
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
                      : 'text-light-on-surface-variant dark:text-dark-on-surface-variant border-light-outline-variant dark:border-dark-outline-variant bg-light-surface-container-low dark:bg-dark-surface-container-low'
                  }`}
                >
                  {activeLink.active ? 'Accepting Bookings' : 'Paused'}
                </button>
                <button
                  type="button"
                  onClick={() => setEditingUrl((v) => !v)}
                  className="studio-press px-2.5 py-1.5 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container rounded-lg inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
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
                  className={`flex-1 min-h-[38px] px-3 py-1.5 studio-segmented-item font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors ${
                    rightTab === 'hub'
                      ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant'
                      : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
                  }`}
                >
                  <Calendar className="w-3.5 h-3.5 text-light-primary dark:text-dark-primary shrink-0" />
                  <span>Live Calendar View</span>
                </button>
                <button
                  type="button"
                  onClick={() => setRightTab('log')}
                  className={`flex-1 min-h-[38px] px-3 py-1.5 studio-segmented-item font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors ${
                    rightTab === 'log'
                      ? 'bg-light-surface-container-lowest dark:bg-dark-surface-container-lowest text-light-on-surface dark:text-dark-on-surface border border-light-outline-variant dark:border-dark-outline-variant'
                      : 'text-light-on-surface-variant dark:text-dark-on-surface-variant hover:text-light-on-surface dark:hover:text-dark-on-surface'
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
                      className="studio-press px-2.5 py-1.5 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container rounded-lg inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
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
                        className="studio-press px-2.5 py-1.5 text-xs font-medium text-light-on-primary-container dark:text-dark-on-primary-container bg-light-primary-container dark:bg-dark-primary-container/60 border border-blue-200 dark:border-blue-800 hover:opacity-90 rounded-lg inline-flex items-center gap-1 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Send className="w-3 h-3" />
                        <span>Insert into Outreach Template</span>
                      </button>
                    )}
                    <a
                      href={activeValidExternalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="studio-press px-2.5 py-1.5 text-xs font-medium text-light-on-surface dark:text-dark-on-surface bg-light-surface-container-lowest dark:bg-dark-surface-container-low border border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-low dark:hover:bg-dark-surface-container rounded-lg inline-flex items-center gap-1 whitespace-nowrap shrink-0"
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
                      className="studio-input w-full h-9 px-2.5 text-xs"
                    >
                      <option value="calcom">Cal.com</option>
                      <option value="google_calendar">Google Calendar Schedule</option>
                      <option value="calendly">Calendly</option>
                      <option value="custom">Custom HTTPS Link</option>
                    </select>
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-medium text-light-on-surface dark:text-dark-on-surface mb-1">
                      Host / Rep Name
                    </label>
                    <input
                      type="text"
                      value={quickOwnerDraft}
                      onChange={(e) => setQuickOwnerDraft(e.target.value)}
                      placeholder="Alex Mercer"
                      className="studio-input w-full h-9 px-3 text-xs"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-light-on-surface dark:text-dark-on-surface mb-1">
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
                      className="studio-input flex-1 h-9 px-3 text-xs font-mono"
                    />
                    <button
                      type="submit"
                      disabled={savingQuickUrl}
                      className="h-9 px-4 text-xs font-semibold text-white bg-light-primary dark:bg-blue-600 hover:opacity-95 disabled:opacity-60 rounded-lg whitespace-nowrap cursor-pointer"
                    >
                      {savingQuickUrl ? 'Saving...' : 'Save Calendar Link'}
                    </button>
                  </div>
                  {quickUrlError && (
                    <p className="mt-1 text-[11px] font-medium text-light-error dark:text-dark-error">{quickUrlError}</p>
                  )}
                </div>
              </form>
            )}

            {/* Tab Content: Sandboxed Iframe Hub vs Log Confirmed Meeting */}
            {rightTab === 'hub' ? (
              activeValidExternalUrl ? (
                <div className="space-y-2.5">
                  <div className="border border-light-outline-variant dark:border-dark-outline-variant rounded-xl overflow-hidden bg-light-surface-container-low dark:bg-dark-surface-container-low">
                    <iframe
                      title={`${activeLink.title} Calendar`}
                      src={activeEmbedSrc}
                      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
                      referrerPolicy="no-referrer"
                      loading="lazy"
                      className="w-full h-[540px] border-0 bg-white block"
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-light-on-surface-variant dark:text-dark-on-surface-variant">
                    <span>
                      Previewing {PROVIDER_LABELS[activeProvider]} inside a sandboxed frame.
                    </span>
                    <a
                      href={activeValidExternalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-light-primary dark:text-dark-primary hover:underline inline-flex items-center gap-1"
                    >
                      <span>Open Booking Page in new tab</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                </div>
              ) : (
                <div className="border border-dashed border-light-outline-variant dark:border-dark-outline-variant rounded-xl p-8 text-center space-y-2">
                  <Calendar className="w-8 h-8 text-light-on-surface-variant/40 dark:text-dark-on-surface-variant/40 mx-auto" />
                  <p className="text-sm font-semibold text-light-on-surface dark:text-dark-on-surface">
                    No external scheduling link saved yet
                  </p>
                  <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant max-w-md mx-auto">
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
                      <span className="block text-xs font-semibold text-light-on-surface dark:text-dark-on-surface mb-2">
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
                                ? 'bg-light-on-surface dark:bg-blue-600 text-white border-light-on-surface dark:border-blue-600'
                                : 'bg-light-surface-container-low dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant border-light-outline-variant dark:border-dark-outline-variant hover:bg-light-surface-container-lowest dark:hover:bg-dark-surface-container'
                            }`}
                          >
                            <Calendar className="w-3.5 h-3.5" />
                            <span>{d}</span>
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <span className="block text-xs font-semibold text-light-on-surface dark:text-dark-on-surface mb-2">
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
                                ? 'bg-light-primary dark:bg-blue-600 text-white border-light-primary dark:border-blue-600 font-semibold'
                                : 'bg-light-surface-container-lowest dark:bg-dark-surface-container-low text-light-on-surface-variant dark:text-dark-on-surface-variant border-light-outline-variant dark:border-dark-outline-variant hover:border-light-primary dark:hover:border-dark-primary'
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
                    <span className="block text-xs font-semibold text-light-on-surface dark:text-dark-on-surface">
                      3. Guest &amp; CRM Deal Details
                    </span>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="text"
                        required
                        placeholder="First Name *"
                        value={guestFirst}
                        onChange={(e) => setGuestFirst(e.target.value)}
                        className="studio-input h-9 px-3 text-sm min-w-0"
                      />
                      <input
                        type="text"
                        required
                        placeholder="Last Name *"
                        value={guestLast}
                        onChange={(e) => setGuestLast(e.target.value)}
                        className="studio-input h-9 px-3 text-sm min-w-0"
                      />
                    </div>
                    <input
                      type="email"
                      required
                      placeholder="Work Email *"
                      value={guestEmail}
                      onChange={(e) => setGuestEmail(e.target.value)}
                      className="studio-input w-full h-9 px-3 text-sm"
                    />
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="text"
                        placeholder="Company"
                        value={guestCompany}
                        onChange={(e) => setGuestCompany(e.target.value)}
                        className="studio-input h-9 px-3 text-sm min-w-0"
                      />
                      <input
                        type="text"
                        placeholder="Phone / WhatsApp"
                        value={guestPhone}
                        onChange={(e) => setGuestPhone(e.target.value)}
                        className="studio-input h-9 px-3 text-sm min-w-0"
                      />
                    </div>

                    {linkCustomFields.map((cf) => (
                      <div key={cf.id}>
                        <label className="block text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mb-1">{cf.label}</label>
                        {cf.type === 'select' ? (
                          <select
                            value={guestCustomValues[cf.id] || ''}
                            onChange={(e) =>
                              setGuestCustomValues((prev) => ({ ...prev, [cf.id]: e.target.value }))
                            }
                            className="studio-input w-full h-8 px-2.5 text-xs"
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
                            className="studio-input w-full h-8 px-2.5 text-xs"
                          />
                        )}
                      </div>
                    ))}

                    <textarea
                      rows={2}
                      placeholder="Meeting agenda or confirmed notes..."
                      value={guestNotes}
                      onChange={(e) => setGuestNotes(e.target.value)}
                      className="studio-input w-full p-2.5 text-xs"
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
