import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  MessageCircle,
  Phone,
  Search,
  Sparkles,
  UserCheck,
  Users,
} from 'lucide-react';
import type { CrmActions } from '../hooks/useCrmData';
import {
  WHATSAPP_MANUAL_SEND_NOTICE,
  buildWhatsAppLaunchUrl,
  formatWhatsAppContactDetails,
  formatWhatsAppDisplayPhone,
  mergeWhatsAppTokens,
} from '../lib/whatsapp';
import type { Contact } from '../types/crm';
import { todayISO } from '../utils/formatters';

interface WhatsAppOutreachViewProps {
  contacts: Contact[];
  defaultSenderName?: string;
  actions?: CrmActions;
  onJumpToContact?: (contactId: string) => void;
}

interface WhatsAppStarterTemplate {
  id: string;
  label: string;
  body: string;
}

const WHATSAPP_STARTER_TEMPLATES: WhatsAppStarterTemplate[] = [
  {
    id: 'wa-intro',
    label: 'Warm Introduction',
    body: 'Hi {{firstName}}, this is {{senderName}}. Wanted to quickly connect regarding {{companyName}} and share how we can help.',
  },
  {
    id: 'wa-followup',
    label: 'Quick Follow-Up',
    body: 'Hi {{firstName}}, following up on our recent conversation about {{companyName}}. Let me know when is a good time to connect briefly.',
  },
  {
    id: 'wa-meeting',
    label: 'Meeting Confirmation',
    body: 'Hi {{firstName}}, confirming our upcoming call for {{companyName}}. Looking forward to speaking with you soon.',
  },
  {
    id: 'wa-checkin',
    label: 'Friendly Check-In',
    body: 'Hi {{firstName}}, checking in to see if there are any questions or next steps on your side at {{companyName}}.',
  },
];

const QUICK_MERGE_FIELDS: Array<{ label: string; token: string }> = [
  { label: 'First Name', token: '{{firstName}}' },
  { label: 'Last Name', token: '{{lastName}}' },
  { label: 'Full Name', token: '{{fullName}}' },
  { label: 'Company', token: '{{companyName}}' },
  { label: 'Sender', token: '{{senderName}}' },
];

type ContactFilterMode = 'all' | 'with_phone' | 'missing_phone';

export const WhatsAppOutreachView: React.FC<WhatsAppOutreachViewProps> = ({
  contacts,
  defaultSenderName = '',
  actions,
  onJumpToContact,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<ContactFilterMode>('all');
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    contacts[0]?.id ? [contacts[0].id] : []
  );
  const [activeIndex, setActiveIndex] = useState(0);
  const [messageText, setMessageText] = useState(
    'Hi {{firstName}}, following up regarding {{companyName}}. Let me know when would be a good time to connect.'
  );
  const [copiedBanner, setCopiedBanner] = useState<string | null>(null);
  const [loggingNote, setLoggingNote] = useState(false);

  const activeContacts = useMemo(
    () => contacts.filter((c) => !c.deletedAt),
    [contacts]
  );

  const filteredContacts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return activeContacts.filter((c) => {
      const hasValidPhone = Boolean(formatWhatsAppDisplayPhone(c.phone));
      if (filterMode === 'with_phone' && !hasValidPhone) return false;
      if (filterMode === 'missing_phone' && hasValidPhone) return false;
      if (!q) return true;
      return `${c.firstName} ${c.lastName} ${c.companyName} ${c.email} ${c.phone} ${c.jobTitle}`
        .toLowerCase()
        .includes(q);
    });
  }, [activeContacts, filterMode, searchQuery]);

  const selectedContacts = useMemo(() => {
    const byId = new Map(activeContacts.map((c) => [c.id, c]));
    return selectedIds
      .map((id) => byId.get(id))
      .filter((c): c is Contact => Boolean(c));
  }, [activeContacts, selectedIds]);

  const safeActiveIndex =
    selectedContacts.length === 0
      ? 0
      : Math.min(activeIndex, selectedContacts.length - 1);
  const activeContact = selectedContacts[safeActiveIndex] || filteredContacts[0] || null;

  const formattedPhone = activeContact
    ? formatWhatsAppDisplayPhone(activeContact.phone)
    : null;

  const renderedMessage = useMemo(() => {
    if (!activeContact) return messageText;
    return mergeWhatsAppTokens(messageText, {
      firstName: activeContact.firstName || '',
      lastName: activeContact.lastName || '',
      companyName: activeContact.companyName || '',
      senderName: defaultSenderName || '',
    });
  }, [activeContact, messageText, defaultSenderName]);

  const contactDetailsText = useMemo(() => {
    if (!activeContact) return '';
    return formatWhatsAppContactDetails({
      firstName: activeContact.firstName,
      lastName: activeContact.lastName,
      companyName: activeContact.companyName,
      jobTitle: activeContact.jobTitle,
      email: activeContact.email,
      phone: activeContact.phone,
    });
  }, [activeContact]);

  const whatsAppUrl = useMemo(() => {
    if (!activeContact) return null;
    return buildWhatsAppLaunchUrl({
      phone: activeContact.phone,
      message: renderedMessage,
    });
  }, [activeContact, renderedMessage]);

  const toggleContact = (contactId: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(contactId)) {
        const next = prev.filter((id) => id !== contactId);
        return next;
      }
      return [...prev, contactId];
    });
  };

  const selectSingleContact = (contactId: string) => {
    setSelectedIds([contactId]);
    setActiveIndex(0);
  };

  const handleCopy = async (value: string, label: string) => {
    if (!value.trim()) return;
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedBanner(label);
      window.setTimeout(() => setCopiedBanner((cur) => (cur === label ? null : cur)), 2000);
    } catch {
      setCopiedBanner('Clipboard access was blocked by the browser.');
      window.setTimeout(() => setCopiedBanner(null), 2600);
    }
  };

  const handleOptionalLogActivity = async () => {
    if (!actions || !activeContact || loggingNote) return;
    setLoggingNote(true);
    try {
      await actions.createActivity({
        type: 'WhatsApp',
        subject: `Manual WhatsApp outreach prepared for ${activeContact.firstName} ${activeContact.lastName}`.trim(),
        body: renderedMessage,
        status: 'Completed',
        priority: 'Medium',
        dueDate: todayISO(),
        outcome: 'Prepared manually via WhatsApp utility',
        contactId: activeContact.id,
        contactName: `${activeContact.firstName} ${activeContact.lastName}`.trim(),
        companyId: activeContact.companyId || '',
        companyName: activeContact.companyName || '',
        dealId: '',
        dealTitle: '',
      });
      setCopiedBanner('Logged manual WhatsApp note to activity timeline.');
      window.setTimeout(() => setCopiedBanner(null), 2400);
    } finally {
      setLoggingNote(false);
    }
  };

  return (
    <div className="space-y-4 min-w-0" data-testid="whatsapp-outreach-view">
      {/* Compact Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-light-outline-variant dark:border-dark-outline-variant">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <MessageCircle className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <h2 className="text-base font-semibold text-light-on-surface dark:text-dark-on-surface font-headline truncate">
              WhatsApp
            </h2>
          </div>
          <p className="text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant mt-0.5">
            Prepare messages with CRM contact fields, copy numbers or details, and open WhatsApp manually. No WhatsApp sender setup required.
          </p>
        </div>

        <div className="flex items-center gap-2 text-xs text-light-on-surface-variant dark:text-dark-on-surface-variant">
          <Users className="w-3.5 h-3.5" />
          <span className="font-mono tabular-nums">
            {selectedContacts.length} selected
          </span>
        </div>
      </div>

      {copiedBanner && (
        <div
          role="status"
          data-testid="whatsapp-copy-toast"
          className="px-3 py-2 rounded-lg border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50 dark:bg-emerald-950/40 text-xs font-medium text-emerald-800 dark:text-emerald-200 flex items-center gap-2"
        >
          <Check className="w-3.5 h-3.5 shrink-0" />
          <span>{copiedBanner}</span>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        {/* Left: Recipient Selector */}
        <section className="lg:col-span-5 studio-card p-4 space-y-3 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100 uppercase tracking-wide">
              1. Select Contacts
            </h3>
            {selectedContacts.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSelectedIds([]);
                  setActiveIndex(0);
                }}
                className="text-[11px] text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 cursor-pointer"
              >
                Clear ({selectedContacts.length})
              </button>
            )}
          </div>

          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search name, company, email, phone..."
              data-testid="whatsapp-contact-search"
              className="studio-input w-full h-9 pl-8 pr-3 text-xs"
            />
          </div>

          <div className="flex items-center gap-1.5 text-[11px]">
            {(
              [
                { id: 'all', label: `All (${activeContacts.length})` },
                {
                  id: 'with_phone',
                  label: `With Phone (${activeContacts.filter((c) => Boolean(formatWhatsAppDisplayPhone(c.phone))).length})`,
                },
                {
                  id: 'missing_phone',
                  label: `Missing Phone (${activeContacts.filter((c) => !formatWhatsAppDisplayPhone(c.phone)).length})`,
                },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilterMode(tab.id)}
                className={`px-2 py-1 rounded border text-[11px] font-medium cursor-pointer transition-colors ${
                  filterMode === tab.id
                    ? 'bg-slate-900 dark:bg-blue-600 text-white border-slate-900 dark:border-blue-600'
                    : 'bg-white dark:bg-[#0F1623] text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-slate-300'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="divide-y divide-slate-200/80 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-lg max-h-[420px] overflow-y-auto bg-white dark:bg-[#0F1623]">
            {filteredContacts.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500 dark:text-slate-400">
                No contacts match this filter.
              </div>
            ) : (
              filteredContacts.map((c) => {
                const isSelected = selectedIds.includes(c.id);
                const isFocused = activeContact?.id === c.id;
                const displayPhone = formatWhatsAppDisplayPhone(c.phone);
                const fullName = `${c.firstName} ${c.lastName}`.trim() || c.email;
                return (
                  <div
                    key={c.id}
                    data-testid={`whatsapp-contact-row-${c.id}`}
                    onClick={() => {
                      if (!isSelected) {
                        selectSingleContact(c.id);
                      } else {
                        const idx = selectedIds.indexOf(c.id);
                        if (idx >= 0) setActiveIndex(idx);
                      }
                    }}
                    className={`p-3 flex items-start gap-2.5 cursor-pointer transition-colors ${
                      isFocused
                        ? 'bg-emerald-50/60 dark:bg-emerald-950/30'
                        : 'hover:bg-slate-50 dark:hover:bg-[#161F30]'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      aria-label={`Select ${fullName}`}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => toggleContact(c.id)}
                      className="mt-0.5 w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-emerald-600 focus:ring-emerald-500 cursor-pointer"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {fullName}
                        </p>
                        {displayPhone ? (
                          <span className="text-[11px] font-mono tabular-nums text-emerald-700 dark:text-emerald-400 shrink-0">
                            {displayPhone}
                          </span>
                        ) : (
                          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 shrink-0">
                            No phone
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                        {[c.jobTitle, c.companyName].filter(Boolean).join(' · ') || c.email}
                      </p>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Right: Message Composer & Manual Actions */}
        <section className="lg:col-span-7 studio-card p-5 space-y-4 min-w-0">
          {!activeContact ? (
            <div className="py-12 text-center space-y-2">
              <UserCheck className="w-7 h-7 text-slate-400 mx-auto" />
              <p className="text-sm font-medium text-slate-900 dark:text-slate-100">
                Select a contact to prepare WhatsApp outreach
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto">
                Choose one or more contacts from the list on the left to personalize your message, copy their phone number, or open WhatsApp manually.
              </p>
            </div>
          ) : (
            <>
              {/* Active Recipient Header + Multi-Select Pager */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {`${activeContact.firstName} ${activeContact.lastName}`.trim() || activeContact.email}
                    </h3>
                    {onJumpToContact && (
                      <button
                        type="button"
                        onClick={() => onJumpToContact(activeContact.id)}
                        className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                      >
                        Open Record
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5">
                    {activeContact.companyName || 'No company'} ·{' '}
                    <span className="font-mono tabular-nums">
                      {formattedPhone || 'No valid phone number on file'}
                    </span>
                  </p>
                </div>

                {selectedContacts.length > 1 && (
                  <div className="flex items-center gap-1.5 text-xs">
                    <button
                      type="button"
                      disabled={safeActiveIndex <= 0}
                      onClick={() => setActiveIndex((i) => Math.max(0, i - 1))}
                      className="p-1.5 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40 cursor-pointer"
                      aria-label="Previous selected contact"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <span className="font-mono tabular-nums px-1.5">
                      {safeActiveIndex + 1} / {selectedContacts.length}
                    </span>
                    <button
                      type="button"
                      disabled={safeActiveIndex >= selectedContacts.length - 1}
                      onClick={() =>
                        setActiveIndex((i) => Math.min(selectedContacts.length - 1, i + 1))
                      }
                      className="p-1.5 rounded border border-slate-200 dark:border-slate-700 disabled:opacity-40 cursor-pointer"
                      aria-label="Next selected contact"
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>

              {/* Quick Plain-Text Starters */}
              <div className="space-y-1.5">
                <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide">
                  Quick Starters
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {WHATSAPP_STARTER_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => setMessageText(tpl.body)}
                      className="px-2.5 py-1 text-[11px] font-medium rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-[#161F30] text-slate-700 dark:text-slate-200 hover:border-emerald-500 cursor-pointer"
                    >
                      {tpl.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Message Template Composer */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="whatsapp-message-input"
                    className="text-xs font-semibold text-slate-800 dark:text-slate-200"
                  >
                    Message Template (Plain Text)
                  </label>
                  <div className="flex flex-wrap items-center gap-1">
                    {QUICK_MERGE_FIELDS.map((field) => (
                      <button
                        key={field.token}
                        type="button"
                        onClick={() =>
                          setMessageText((prev) =>
                            prev.endsWith(' ') || prev.length === 0
                              ? `${prev}${field.token}`
                              : `${prev} ${field.token}`
                          )
                        }
                        className="px-1.5 py-0.5 text-[10px] font-mono rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0F1623] text-slate-600 dark:text-slate-300 hover:border-blue-500 cursor-pointer"
                      >
                        +{field.label}
                      </button>
                    ))}
                  </div>
                </div>
                <textarea
                  id="whatsapp-message-input"
                  rows={4}
                  data-testid="whatsapp-message-composer"
                  value={messageText}
                  onChange={(e) => setMessageText(e.target.value)}
                  placeholder="Write your message using optional merge tokens like {{firstName}} and {{companyName}}..."
                  className="studio-input w-full p-3 text-xs leading-relaxed"
                />
              </div>

              {/* Rendered Live Preview */}
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-[#161F30] p-3.5 space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <span className="font-semibold flex items-center gap-1">
                    <Sparkles className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                    Prepared Preview for {activeContact.firstName || 'Contact'}
                  </span>
                  <span className="font-mono tabular-nums">{renderedMessage.length} chars</span>
                </div>
                <p
                  data-testid="whatsapp-rendered-preview"
                  className="text-xs text-slate-800 dark:text-slate-100 whitespace-pre-wrap leading-relaxed"
                >
                  {renderedMessage || 'Enter a message above to preview.'}
                </p>
              </div>

              {/* Missing phone alert if contact has no valid phone */}
              {!formattedPhone && (
                <div
                  data-testid="whatsapp-missing-phone-warning"
                  className="p-3 rounded-lg border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/40 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <p className="font-medium">
                      This contact does not have a valid phone number yet.
                    </p>
                    <p className="text-[11px] opacity-90">
                      You can still copy the prepared message or contact details manually, or open the contact record to add a phone number before launching WhatsApp.
                    </p>
                  </div>
                </div>
              )}

              {/* Explicit Manual Notice */}
              <p
                data-testid="whatsapp-manual-notice"
                className="text-[11px] text-slate-600 dark:text-slate-300 bg-slate-100/80 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 rounded-lg px-3 py-2"
              >
                {WHATSAPP_MANUAL_SEND_NOTICE}
              </p>

              {/* Four Clear Manual Actions */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={!renderedMessage.trim()}
                    data-testid="whatsapp-copy-message-btn"
                    onClick={() => void handleCopy(renderedMessage, 'Message copied to clipboard.')}
                    className="h-9 px-3 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0F1623] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#161F30] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer studio-press"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy Message</span>
                  </button>

                  <button
                    type="button"
                    disabled={!formattedPhone}
                    data-testid="whatsapp-copy-phone-btn"
                    onClick={() =>
                      formattedPhone &&
                      void handleCopy(formattedPhone, `Copied phone number (${formattedPhone}).`)
                    }
                    className="h-9 px-3 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0F1623] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#161F30] disabled:opacity-45 disabled:cursor-not-allowed inline-flex items-center gap-1.5 cursor-pointer studio-press"
                  >
                    <Phone className="w-3.5 h-3.5" />
                    <span>Copy Phone Number</span>
                  </button>

                  <button
                    type="button"
                    disabled={!contactDetailsText.trim()}
                    data-testid="whatsapp-copy-details-btn"
                    onClick={() =>
                      void handleCopy(contactDetailsText, 'Contact details copied to clipboard.')
                    }
                    className="h-9 px-3 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0F1623] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#161F30] disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer studio-press"
                  >
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy Contact Details</span>
                  </button>

                  {actions && (
                    <button
                      type="button"
                      disabled={loggingNote || !renderedMessage.trim()}
                      onClick={() => void handleOptionalLogActivity()}
                      className="h-9 px-3 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#0F1623] text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-[#161F30] disabled:opacity-50 cursor-pointer"
                    >
                      {loggingNote ? 'Logging...' : 'Log Activity'}
                    </button>
                  )}
                </div>

                {whatsAppUrl ? (
                  <a
                    href={whatsAppUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="whatsapp-open-link"
                    className="h-9 px-4 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white inline-flex items-center gap-1.5 shrink-0 cursor-pointer studio-press"
                  >
                    <MessageCircle className="w-3.5 h-3.5" />
                    <span>Open WhatsApp</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                ) : (
                  <button
                    type="button"
                    disabled
                    data-testid="whatsapp-open-disabled"
                    className="h-9 px-4 text-xs font-semibold rounded-lg bg-slate-200 dark:bg-slate-800 text-slate-500 dark:text-slate-400 inline-flex items-center gap-1.5 shrink-0 cursor-not-allowed"
                  >
                    <MessageCircle className="w-3.5 h-3.5" />
                    <span>Open WhatsApp</span>
                  </button>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
};
