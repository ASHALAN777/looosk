import React, { useMemo, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Mail,
  MessageSquare,
  RotateCcw,
  Search,
  Send,
  UserCheck,
} from 'lucide-react';
import { Company, Contact } from '../types/crm';
import {
  OUTREACH_CATEGORIES,
  OUTREACH_TEMPLATES,
  OutreachCategoryId,
  OutreachTemplate,
  OutreachVariables,
  interpolateOutreachText,
} from '../lib/outreachTemplates';

interface OutreachViewProps {
  contacts: Contact[];
  companies: Company[];
  defaultSenderName?: string;
  defaultBookingUrl?: string;
}

export const OutreachView: React.FC<OutreachViewProps> = ({
  contacts,
  companies,
  defaultSenderName = '',
  defaultBookingUrl = '',
}) => {
  const [activeCategory, setActiveCategory] = useState<'all' | OutreachCategoryId>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(OUTREACH_TEMPLATES[0].id);
  const [selectedContactId, setSelectedContactId] = useState<string>('');
  const [copiedKey, setCopiedKey] = useState<'all' | 'subject' | null>(null);

  const [vars, setVars] = useState<OutreachVariables>({
    firstName: '',
    company: '',
    painPoint: 'manual pipeline follow-ups',
    senderName: defaultSenderName,
    bookingLink: defaultBookingUrl || 'https://cal.example.com/15min',
    prospectEmail: '',
  });

  const companyNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of companies) {
      map.set(c.id, c.name);
    }
    return map;
  }, [companies]);

  const getContactDisplayName = (c: Contact): string =>
    [c.firstName, c.lastName].filter(Boolean).join(' ').trim() || c.email || 'Unnamed Contact';

  const sortedContacts = useMemo(() => {
    return [...contacts].sort((a, b) =>
      getContactDisplayName(a).localeCompare(getContactDisplayName(b))
    );
  }, [contacts]);

  const filteredTemplates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return OUTREACH_TEMPLATES.filter((t) => {
      if (activeCategory !== 'all' && t.category !== activeCategory) return false;
      if (q) {
        const hay = `${t.title} ${t.description} ${t.channel} ${t.subject || ''} ${t.body}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeCategory, searchQuery]);

  const selectedTemplate: OutreachTemplate = useMemo(() => {
    return (
      filteredTemplates.find((t) => t.id === selectedTemplateId) ||
      filteredTemplates[0] ||
      OUTREACH_TEMPLATES.find((t) => t.id === selectedTemplateId) ||
      OUTREACH_TEMPLATES[0]
    );
  }, [filteredTemplates, selectedTemplateId]);

  const renderedSubject = useMemo(() => {
    return selectedTemplate.subject
      ? interpolateOutreachText(selectedTemplate.subject, vars)
      : '';
  }, [selectedTemplate, vars]);

  const renderedBody = useMemo(() => {
    return interpolateOutreachText(selectedTemplate.body, vars);
  }, [selectedTemplate, vars]);

  const bodyCharCount = renderedBody.length;
  const isOverCharLimit =
    typeof selectedTemplate.charLimit === 'number' && bodyCharCount > selectedTemplate.charLimit;

  const handleSelectContact = (contactId: string) => {
    setSelectedContactId(contactId);
    if (!contactId) return;
    const contact = contacts.find((c) => c.id === contactId);
    if (!contact) return;
    const fullName = getContactDisplayName(contact);
    const firstName = contact.firstName?.trim() || fullName.split(/\s+/)[0] || fullName;
    const companyName =
      (contact.companyId ? companyNameById.get(contact.companyId) : '') ||
      contact.companyName ||
      '';
    setVars((prev) => ({
      ...prev,
      firstName,
      company: companyName || prev.company,
      prospectEmail: contact.email || prev.prospectEmail,
    }));
  };

  const handleCopyFull = async () => {
    const fullText = renderedSubject
      ? `Subject: ${renderedSubject}\n\n${renderedBody}`
      : renderedBody;
    try {
      await navigator.clipboard.writeText(fullText);
      setCopiedKey('all');
      window.setTimeout(() => setCopiedKey((curr) => (curr === 'all' ? null : curr)), 2200);
    } catch {
      // Fallback ignored silently if clipboard blocked
    }
  };

  const mailtoHref = useMemo(() => {
    const to = encodeURIComponent(vars.prospectEmail.trim());
    const subject = encodeURIComponent(renderedSubject || selectedTemplate.title);
    const body = encodeURIComponent(renderedBody);
    return `mailto:${to}?subject=${subject}&body=${body}`;
  }, [vars.prospectEmail, renderedSubject, renderedBody, selectedTemplate.title]);

  const gmailHref = useMemo(() => {
    const params = new URLSearchParams({
      view: 'cm',
      fs: '1',
      ...(vars.prospectEmail.trim() ? { to: vars.prospectEmail.trim() } : {}),
      su: renderedSubject || selectedTemplate.title,
      body: renderedBody,
    });
    return `https://mail.google.com/mail/?${params.toString()}`;
  }, [vars.prospectEmail, renderedSubject, renderedBody, selectedTemplate.title]);

  return (
    <div data-testid="outreach-templates-view" className="space-y-4">
      {/* Category Filters & Search Header */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 font-display">
              Ready-to-Use B2B Outreach Templates
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Personalize merge tags manually or from loaded CRM contacts with zero extra server reads.
            </p>
          </div>

          <div className="relative w-full lg:w-72">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              data-testid="outreach-template-search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search cold emails, LinkedIn, follow-ups..."
              className="w-full h-9 pl-8 pr-3 text-xs text-slate-900 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
            />
          </div>
        </div>

        <div
          role="tablist"
          aria-label="Outreach template categories"
          className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg"
        >
          {OUTREACH_CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={activeCategory === cat.id}
              data-testid={`outreach-category-${cat.id}`}
              onClick={() => setActiveCategory(cat.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeCategory === cat.id
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {cat.label}
            </button>
          ))}
        </div>
      </div>

      {/* Main 2-Column Split: Template Library (Left) + Merge Form & Live Preview (Right) */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
        {/* Left: Template Picker List */}
        <div className="xl:col-span-5 bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2 bg-slate-50/70">
            <span className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Templates ({filteredTemplates.length})
            </span>
            <span className="text-[11px] font-mono tabular-nums text-slate-400">
              Instant Merge Preview
            </span>
          </div>

          {filteredTemplates.length === 0 ? (
            <div className="p-8 text-center space-y-2">
              <p className="text-sm font-medium text-slate-900">No matching templates</p>
              <p className="text-xs text-slate-500">
                Try clearing the search query or switching to All Templates.
              </p>
              <button
                type="button"
                onClick={() => {
                  setActiveCategory('all');
                  setSearchQuery('');
                }}
                className="mt-2 px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
              >
                Reset Filters
              </button>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 max-h-[640px] overflow-y-auto">
              {filteredTemplates.map((tpl) => {
                const isSelected = tpl.id === selectedTemplate.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    data-testid={`outreach-template-item-${tpl.id}`}
                    onClick={() => setSelectedTemplateId(tpl.id)}
                    className={`w-full text-left p-4 transition-colors cursor-pointer space-y-1.5 ${
                      isSelected ? 'bg-blue-50/70' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`text-sm font-semibold truncate ${
                          isSelected ? 'text-blue-700' : 'text-slate-900'
                        }`}
                      >
                        {tpl.title}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 shrink-0">
                        {tpl.channel === 'LinkedIn' ? (
                          <MessageSquare className="w-3 h-3 text-blue-600" />
                        ) : (
                          <Mail className="w-3 h-3 text-slate-400" />
                        )}
                        <span>{tpl.channel}</span>
                        {tpl.charLimit ? (
                          <span className="font-mono tabular-nums text-slate-400">
                            · &le;{tpl.charLimit}c
                          </span>
                        ) : null}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 line-clamp-2">{tpl.description}</p>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: Merge Form + Real-Time Message Preview & Actions */}
        <div className="xl:col-span-7 space-y-4">
          {/* Interactive Personalization Form */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <UserCheck className="w-4 h-4 text-blue-600" />
                <h3 className="text-sm font-semibold text-slate-900">
                  Personalization &amp; Merge Fields
                </h3>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedContactId('');
                  setVars({
                    firstName: '',
                    company: '',
                    painPoint: 'manual pipeline follow-ups',
                    senderName: defaultSenderName,
                    bookingLink: defaultBookingUrl || 'https://cal.example.com/15min',
                    prospectEmail: '',
                  });
                }}
                className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>Reset Fields</span>
              </button>
            </div>

            {/* Optional Pre-fill from Loaded In-Memory CRM Contacts */}
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                Optional Pre-fill from Loaded CRM Contacts ({sortedContacts.length} in memory)
              </label>
              <select
                aria-label="Pre-fill from CRM contact"
                data-testid="outreach-contact-prefill"
                value={selectedContactId}
                onChange={(e) => handleSelectContact(e.target.value)}
                className="w-full h-9 px-3 text-xs text-slate-900 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
              >
                <option value="">Manual entry (select a loaded contact to pre-fill...)</option>
                {sortedContacts.map((c) => {
                  const companyLabel =
                    (c.companyId ? companyNameById.get(c.companyId) : '') || c.companyName || '';
                  return (
                    <option key={c.id} value={c.id}>
                      {getContactDisplayName(c)}
                      {companyLabel ? ` — ${companyLabel}` : ''}
                      {c.email ? ` (${c.email})` : ''}
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Prospect First Name <span className="font-mono text-slate-400">{'{{firstName}}'}</span>
                </label>
                <input
                  type="text"
                  data-testid="outreach-input-firstName"
                  value={vars.firstName}
                  onChange={(e) => setVars((prev) => ({ ...prev, firstName: e.target.value }))}
                  placeholder="Alex"
                  className="w-full h-9 px-3 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Company Name <span className="font-mono text-slate-400">{'{{company}}'}</span>
                </label>
                <input
                  type="text"
                  data-testid="outreach-input-company"
                  value={vars.company}
                  onChange={(e) => setVars((prev) => ({ ...prev, company: e.target.value }))}
                  placeholder="Acme Logistics"
                  className="w-full h-9 px-3 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Pain Point / Goal <span className="font-mono text-slate-400">{'{{painPoint}}'}</span>
                </label>
                <input
                  type="text"
                  data-testid="outreach-input-painPoint"
                  value={vars.painPoint}
                  onChange={(e) => setVars((prev) => ({ ...prev, painPoint: e.target.value }))}
                  placeholder="slow quote turnarounds"
                  className="w-full h-9 px-3 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Your Name / Role <span className="font-mono text-slate-400">{'{{senderName}}'}</span>
                </label>
                <input
                  type="text"
                  data-testid="outreach-input-senderName"
                  value={vars.senderName}
                  onChange={(e) => setVars((prev) => ({ ...prev, senderName: e.target.value }))}
                  placeholder="Jordan, Head of Growth"
                  className="w-full h-9 px-3 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Booking Link <span className="font-mono text-slate-400">{'{{bookingLink}}'}</span>
                </label>
                <input
                  type="text"
                  data-testid="outreach-input-bookingLink"
                  value={vars.bookingLink}
                  onChange={(e) => setVars((prev) => ({ ...prev, bookingLink: e.target.value }))}
                  placeholder="https://cal.example.com/15min"
                  className="w-full h-9 px-3 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Prospect Email <span className="text-slate-400">(for Mail / Gmail)</span>
                </label>
                <input
                  type="email"
                  data-testid="outreach-input-prospectEmail"
                  value={vars.prospectEmail}
                  onChange={(e) => setVars((prev) => ({ ...prev, prospectEmail: e.target.value }))}
                  placeholder="alex@acme.com"
                  className="w-full h-9 px-3 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-600"
                />
              </div>
            </div>
          </div>

          {/* Live Rendered Message Preview + 1-Click Actions */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Send className="w-4 h-4 text-blue-600 shrink-0" />
                <h3 className="text-sm font-semibold text-slate-900 truncate">
                  {selectedTemplate.title}
                </h3>
              </div>

              <div className="flex items-center gap-3 font-mono tabular-nums text-xs">
                {selectedTemplate.charLimit ? (
                  <span
                    data-testid="outreach-char-counter"
                    className={`font-semibold ${
                      isOverCharLimit
                        ? 'text-rose-700'
                        : bodyCharCount >= selectedTemplate.charLimit - 30
                          ? 'text-amber-700'
                          : 'text-emerald-700'
                    }`}
                  >
                    {bodyCharCount} / {selectedTemplate.charLimit} chars
                  </span>
                ) : (
                  <span className="text-slate-500">{bodyCharCount} chars</span>
                )}
              </div>
            </div>

            {renderedSubject && (
              <div className="px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-lg text-xs">
                <span className="font-semibold text-slate-500 uppercase tracking-wide text-[10px] block mb-0.5">
                  Subject Line
                </span>
                <p data-testid="outreach-preview-subject" className="font-medium text-slate-900">
                  {renderedSubject}
                </p>
              </div>
            )}

            <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg">
              <pre
                data-testid="outreach-preview-body"
                className="text-xs text-slate-800 whitespace-pre-wrap font-sans leading-relaxed"
              >
                {renderedBody}
              </pre>
            </div>

            {isOverCharLimit && (
              <p className="text-xs font-medium text-rose-700">
                LinkedIn connection notes must be {selectedTemplate.charLimit} characters or fewer. Shorten your pain point or sender sign-off above by {bodyCharCount - selectedTemplate.charLimit!} chars.
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                data-testid="outreach-copy-btn"
                onClick={() => void handleCopyFull()}
                className="h-9 px-4 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                {copiedKey === 'all' ? (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    <span>Copied to Clipboard</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    <span>Copy {renderedSubject ? 'Subject & Body' : 'Message'}</span>
                  </>
                )}
              </button>

              {selectedTemplate.channel === 'Email' && (
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={mailtoHref}
                    data-testid="outreach-mailto-link"
                    className="h-9 px-3.5 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  >
                    <Mail className="w-3.5 h-3.5 text-slate-500" />
                    <span>Open in Mail</span>
                  </a>
                  <a
                    href={gmailHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="outreach-gmail-link"
                    className="h-9 px-3.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open in Gmail</span>
                  </a>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
