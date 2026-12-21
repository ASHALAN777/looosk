import type { Contact, CustomFieldDefinition } from '../types/crm';

export type OutreachCategoryId =
  | 'cold_email'
  | 'linkedin_dm'
  | 'follow_up'
  | 'proposal_quote';

export type EmailOutreachCategoryId = 'cold_email' | 'follow_up' | 'proposal_quote';

export interface OutreachTemplate {
  id: string;
  category: OutreachCategoryId;
  title: string;
  description: string;
  channel: 'Email' | 'LinkedIn' | 'WhatsApp';
  subject?: string;
  body: string;
  charLimit?: number;
}

export interface OutreachVariables {
  firstName: string;
  company: string;
  painPoint: string;
  senderName: string;
  bookingLink: string;
  prospectEmail: string;
}

export interface MergeFieldOption {
  /** Standardized internal token without braces, e.g. `first_name` or `custom.region`. */
  key: string;
  /** Full canonical token, e.g. `{{first_name}}`. */
  token: string;
  /** Human-readable chip label, e.g. `First Name`. */
  label: string;
  /** Whether a recipient should normally have this value before sending. */
  requiredForRecipient: boolean;
  /** Optional fallback note if blank. */
  kind: 'recipient' | 'sender' | 'custom';
}

export const STANDARD_MERGE_FIELDS: MergeFieldOption[] = [
  {
    key: 'first_name',
    token: '{{first_name}}',
    label: 'First Name',
    requiredForRecipient: true,
    kind: 'recipient',
  },
  {
    key: 'last_name',
    token: '{{last_name}}',
    label: 'Last Name',
    requiredForRecipient: false,
    kind: 'recipient',
  },
  {
    key: 'company_name',
    token: '{{company_name}}',
    label: 'Company Name',
    requiredForRecipient: true,
    kind: 'recipient',
  },
  {
    key: 'email',
    token: '{{email}}',
    label: 'Email',
    requiredForRecipient: true,
    kind: 'recipient',
  },
  {
    key: 'phone',
    token: '{{phone}}',
    label: 'Phone',
    requiredForRecipient: false,
    kind: 'recipient',
  },
  {
    key: 'sender_name',
    token: '{{sender_name}}',
    label: 'Sender Name',
    requiredForRecipient: false,
    kind: 'sender',
  },
  {
    key: 'booking_link',
    token: '{{booking_link}}',
    label: 'Booking Link',
    requiredForRecipient: false,
    kind: 'sender',
  },
];

const LEGACY_TOKEN_ALIASES: Record<string, string> = {
  firstname: 'first_name',
  first_name: 'first_name',
  lastname: 'last_name',
  last_name: 'last_name',
  company: 'company_name',
  companyname: 'company_name',
  company_name: 'company_name',
  email: 'email',
  prospectemail: 'email',
  prospect_email: 'email',
  phone: 'phone',
  sendername: 'sender_name',
  sender_name: 'sender_name',
  bookinglink: 'booking_link',
  booking_link: 'booking_link',
  painpoint: 'pain_point',
  pain_point: 'pain_point',
};

export function buildMergeFieldCatalog(
  customFields: CustomFieldDefinition[] = []
): MergeFieldOption[] {
  const customOptions: MergeFieldOption[] = customFields
    .filter((cf) => cf.entity === 'contact')
    .map((cf) => ({
      key: `custom.${cf.id}`,
      token: `{{custom.${cf.id}}}`,
      label: cf.label,
      requiredForRecipient: false,
      kind: 'custom' as const,
    }));
  return [...STANDARD_MERGE_FIELDS, ...customOptions];
}

export function normalizeCanonicalTokenKey(rawKey: string): string {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) return '';
  if (trimmed.toLowerCase().startsWith('custom.')) {
    return `custom.${trimmed.slice(7).trim()}`;
  }
  const alias = LEGACY_TOKEN_ALIASES[trimmed.toLowerCase()];
  return alias || trimmed;
}

export function normalizeToCanonicalTokens(text: string): string {
  return String(text || '').replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, rawKey) => {
    const canonical = normalizeCanonicalTokenKey(String(rawKey));
    return canonical ? `{{${canonical}}}` : _match;
  });
}

export function extractMergeTokens(text: string): string[] {
  const normalized = normalizeToCanonicalTokens(text);
  const found = new Set<string>();
  const re = /\{\{([a-zA-Z0-9_.-]+)\}\}/g;
  let match: RegExpExecArray | null = re.exec(normalized);
  while (match) {
    found.add(match[1]);
    match = re.exec(normalized);
  }
  return Array.from(found);
}

export function getMergeTokenLabel(
  rawTokenKey: string,
  customFields: CustomFieldDefinition[] = []
): string {
  const canonical = normalizeCanonicalTokenKey(rawTokenKey);
  if (canonical === 'pain_point') return 'Goal / Challenge';
  const std = STANDARD_MERGE_FIELDS.find((f) => f.key === canonical);
  if (std) return std.label;
  if (canonical.startsWith('custom.')) {
    const id = canonical.slice(7);
    const matched = customFields.find(
      (cf) => cf.id === id || cf.label.toLowerCase() === id.toLowerCase()
    );
    if (matched) return matched.label;
    return id.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return canonical.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export interface MergeRenderContext {
  senderName?: string;
  bookingLink?: string;
  painPoint?: string;
}

export interface MergeFieldValidationIssue {
  key: string;
  label: string;
  missingCount: number;
  sampleContactNames: string[];
  isSenderField: boolean;
}

export function resolveMergeValueForContact(
  tokenKey: string,
  contact: Partial<Contact> | null | undefined,
  context: MergeRenderContext = {},
  customFields: CustomFieldDefinition[] = []
): string {
  const key = normalizeCanonicalTokenKey(tokenKey);
  switch (key) {
    case 'first_name':
      return String(contact?.firstName || '').trim();
    case 'last_name':
      return String(contact?.lastName || '').trim();
    case 'company_name':
      return String(contact?.companyName || '').trim();
    case 'email':
      return String(contact?.email || '').trim();
    case 'phone':
      return String(contact?.phone || '').trim();
    case 'sender_name':
      return String(context.senderName || '').trim();
    case 'booking_link':
      return String(context.bookingLink || '').trim();
    case 'pain_point':
      return String(context.painPoint || '').trim();
    default: {
      if (key.startsWith('custom.')) {
        const id = key.slice(7);
        const direct = contact?.customValues?.[id];
        if (direct !== undefined && direct !== null && String(direct).trim()) {
          return String(direct).trim();
        }
        const matchedDef = customFields.find(
          (cf) => cf.id === id || cf.label.toLowerCase() === id.toLowerCase()
        );
        if (matchedDef && contact?.customValues?.[matchedDef.id]) {
          return String(contact.customValues[matchedDef.id]).trim();
        }
      } else if (contact?.customValues?.[key]) {
        return String(contact.customValues[key]).trim();
      }
      return '';
    }
  }
}

export function renderCanonicalMergeFields(
  templateText: string,
  contact: Partial<Contact> | null | undefined,
  context: MergeRenderContext = {},
  customFields: CustomFieldDefinition[] = []
): { text: string; missingKeys: string[] } {
  const normalized = normalizeToCanonicalTokens(templateText);
  const missingSet = new Set<string>();
  const text = normalized.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (match, rawKey) => {
    const key = normalizeCanonicalTokenKey(String(rawKey));
    const resolved = resolveMergeValueForContact(key, contact, context, customFields);
    if (!resolved) {
      missingSet.add(key);
      return match;
    }
    return resolved;
  });
  return { text, missingKeys: Array.from(missingSet) };
}

export function validateMergeFieldsForRecipients(
  subject: string,
  body: string,
  recipients: Contact[],
  context: MergeRenderContext = {},
  customFields: CustomFieldDefinition[] = []
): MergeFieldValidationIssue[] {
  const usedKeys = Array.from(
    new Set([...extractMergeTokens(subject), ...extractMergeTokens(body)])
  );
  if (usedKeys.length === 0) return [];

  const issues: MergeFieldValidationIssue[] = [];
  for (const key of usedKeys) {
    const isSenderField =
      key === 'sender_name' || key === 'booking_link' || key === 'pain_point';
    if (isSenderField) {
      const val = resolveMergeValueForContact(key, null, context, customFields);
      if (!val) {
        issues.push({
          key,
          label: getMergeTokenLabel(key, customFields),
          missingCount: Math.max(1, recipients.length),
          sampleContactNames: [],
          isSenderField: true,
        });
      }
      continue;
    }

    const missingContacts = recipients.filter(
      (c) => !resolveMergeValueForContact(key, c, context, customFields)
    );
    if (missingContacts.length > 0) {
      issues.push({
        key,
        label: getMergeTokenLabel(key, customFields),
        missingCount: missingContacts.length,
        sampleContactNames: missingContacts
          .slice(0, 3)
          .map((c) => `${c.firstName} ${c.lastName}`.trim() || c.email || 'Contact'),
        isSenderField: false,
      });
    }
  }
  return issues;
}

export const OUTREACH_CATEGORIES: Array<{
  id: 'all' | OutreachCategoryId;
  label: string;
}> = [
  { id: 'all', label: 'All Templates' },
  { id: 'cold_email', label: 'Cold Email Outreach' },
  { id: 'linkedin_dm', label: 'LinkedIn DM & Connection Notes' },
  { id: 'follow_up', label: 'Follow-Up Sequences' },
  { id: 'proposal_quote', label: 'Proposal & Quote Follow-Up' },
];

export const OUTREACH_EMAIL_CATEGORIES: Array<{
  id: 'all' | EmailOutreachCategoryId;
  label: string;
}> = [
  { id: 'all', label: 'All' },
  { id: 'cold_email', label: 'Cold Email' },
  { id: 'follow_up', label: 'Follow-Ups' },
  { id: 'proposal_quote', label: 'Proposals' },
];

export const OUTREACH_TEMPLATES: OutreachTemplate[] = [
  // 1. Cold Email Outreach
  {
    id: 'cold-pas',
    category: 'cold_email',
    title: 'Problem-Agitate-Solve (PAS)',
    description: 'Highlights a bottleneck, quantifies lost time, and pitches a quick walkthrough.',
    channel: 'Email',
    subject: 'Quick idea for {{company_name}}',
    body: `Hi {{first_name}},

Most teams we speak with at {{company_name}}'s stage run into manual follow-up gaps, which slows down deal velocity and makes weekly forecasting guesswork.

Instead of stitching together spreadsheets and manual reminders, we help sales teams unify their pipeline, quotes, and outreach in one lightweight workflow.

Open to a 15-minute walkthrough this week? You can grab any open slot here: {{booking_link}}

Best,
{{sender_name}}`,
  },
  {
    id: 'cold-quick-value',
    category: 'cold_email',
    title: 'Quick Value Intro',
    description: 'Concise 3-sentence cold opener built for busy founders and sales leaders.',
    channel: 'Email',
    subject: '{{company_name}} + faster pipeline turnaround',
    body: `Hi {{first_name}},

Noticed {{company_name}} is growing quickly and wanted to reach out directly.

We help revenue teams cut admin busywork in half while keeping every prospect touchpoint and quote tracked cleanly in one place.

Worth a quick 10-minute chat to see if it fits your workflow? Here is my calendar: {{booking_link}}

Thanks,
{{sender_name}}`,
  },
  {
    id: 'cold-case-study',
    category: 'cold_email',
    title: 'Case Study Hook',
    description: 'Proof-driven outreach referencing measurable time savings for peer teams.',
    channel: 'Email',
    subject: 'How peer teams streamlined sales at {{company_name}}',
    body: `Hi {{first_name}},

A similar B2B team recently eliminated spreadsheet bottlenecks and boosted weekly qualified meetings by keeping follow-ups and quotes in a single shared workspace.

Thought the playbook might be useful for {{company_name}} as you scale this quarter.

Happy to share the 5-minute breakdown—feel free to pick a time here: {{booking_link}}

Best regards,
{{sender_name}}`,
  },

  // 2. LinkedIn DM & Connection Notes (preserved in module for external callers; excluded from Outreach Email view)
  {
    id: 'linkedin-connection-note',
    category: 'linkedin_dm',
    title: 'Connection Request (300-Char Cap)',
    description: 'Short personalized LinkedIn invitation designed to stay under the 300-character limit.',
    channel: 'LinkedIn',
    charLimit: 300,
    body: `Hi {{first_name}}, following what you're building at {{company_name}}. Would love to connect and swap notes on lean sales workflows. — {{sender_name}}`,
  },
  {
    id: 'linkedin-post-engagement',
    category: 'linkedin_dm',
    title: 'Post-Engagement Follow-Up',
    description: 'Warm DM after a prospect interacts with or comments on your LinkedIn post.',
    channel: 'LinkedIn',
    body: `Hey {{first_name}} — thanks for engaging with my recent post! Saw you're leading growth efforts over at {{company_name}}. Curious how your team is handling pipeline follow-ups? Happy to trade notes anytime ({{booking_link}}). — {{sender_name}}`,
  },
  {
    id: 'linkedin-direct-exec',
    category: 'linkedin_dm',
    title: 'Direct Executive DM',
    description: 'Peer-to-peer opener for founders, directors, and heads of revenue.',
    channel: 'LinkedIn',
    body: `Hi {{first_name}}, reaching out quickly—we've been helping teams like {{company_name}} simplify CRM workflows without bloated setup. If improving reply-to-close speed is on your radar this month, let's grab 12 mins: {{booking_link}} — {{sender_name}}`,
  },

  // 3. Follow-Up Sequences
  {
    id: 'followup-day3-bump',
    category: 'follow_up',
    title: 'Day 3 Gentle Bump',
    description: 'Light reply-thread nudge keeping your original note at the top of their inbox.',
    channel: 'Email',
    subject: 'Re: Quick idea for {{company_name}}',
    body: `Hi {{first_name}},

Just floating this back to the top of your inbox in case it got buried during a busy week at {{company_name}}.

If streamlining your sales pipeline is still on your radar right now, here is the direct booking link for a quick look: {{booking_link}}

Best,
{{sender_name}}`,
  },
  {
    id: 'followup-day7-value',
    category: 'follow_up',
    title: 'Day 7 Value Add',
    description: 'Adds a concrete workflow takeaway without asking for an immediate hard commitment.',
    channel: 'Email',
    subject: 'One quick idea for {{company_name}}',
    body: `Hi {{first_name}},

Wanted to share one quick tactic teams use to save time: centralizing active quotes with same-day follow-up reminders so warm prospects never cool off after a call.

If it helps {{company_name}} save a few hours a week, I'd be glad to walk through how we structure it: {{booking_link}}

Talk soon,
{{sender_name}}`,
  },
  {
    id: 'followup-breakup',
    category: 'follow_up',
    title: 'Polite Breakup Email',
    description: 'Clean closing-the-loop note that respects timing and invites future re-engagement.',
    channel: 'Email',
    subject: 'Closing the loop — {{company_name}}',
    body: `Hi {{first_name}},

I haven't heard back, so I'll assume this isn't a top priority at {{company_name}} right now and won't crowd your inbox.

If timing shifts later this quarter, my calendar stays open here: {{booking_link}}

Wishing you and the {{company_name}} team a strong quarter!
{{sender_name}}`,
  },

  // 4. Proposal & Quote Follow-Up
  {
    id: 'proposal-post-demo-recap',
    category: 'proposal_quote',
    title: 'Post-Demo Recap',
    description: 'Summarizes key takeaways, next milestones, and your scheduling link after a call.',
    channel: 'Email',
    subject: 'Recap + next steps for {{company_name}}',
    body: `Hi {{first_name}},

Great speaking with you today about {{company_name}}'s goals.

As discussed, I've shared the recommended scope so your team can review seats, timeline, and deliverables cleanly. Whenever you're ready to align with stakeholders or tweak line items, grab a quick slot here: {{booking_link}}

Best,
{{sender_name}}`,
  },
  {
    id: 'proposal-quote-checkin',
    category: 'proposal_quote',
    title: 'Pricing Proposal Check-In',
    description: 'Friendly check-in 48–72 hours after sending a quote or proposal PDF.',
    channel: 'Email',
    subject: 'Questions on the {{company_name}} proposal?',
    body: `Hi {{first_name}},

Checking in to make sure the proposal landed cleanly and see if any questions came up on pricing or onboarding for {{company_name}}.

Happy to jump on a 10-minute call to adjust scope or walk through details with your team: {{booking_link}}

Best,
{{sender_name}}`,
  },
  {
    id: 'proposal-renewal-reminder',
    category: 'proposal_quote',
    title: 'Renewal & Expansion Check-In',
    description: 'Proactive check-in ahead of contract or pass renewal to confirm seat needs.',
    channel: 'Email',
    subject: 'Upcoming renewal & seat planning for {{company_name}}',
    body: `Hi {{first_name}},

Your team's current term is coming up soon, so I wanted to reach out early to ensure everything stays seamless for {{company_name}}.

Let me know if you need additional team seats or want a quick review of how we can further streamline your workflow next term: {{booking_link}}

Warm regards,
{{sender_name}}`,
  },
  // WhatsApp templates preserved in module for non-Outreach callers; never shown in Email-only Outreach
  {
    id: 'whatsapp-intro-checkin',
    category: 'follow_up',
    title: 'WhatsApp Quick Intro & Booking Check-In',
    description: 'Concise manual WhatsApp message with booking link for warm leads.',
    channel: 'WhatsApp',
    body: `Hi {{first_name}}, this is {{sender_name}}. Saw you were exploring ways to streamline sales at {{company_name}} — happy to share a quick 10-minute walkthrough whenever works: {{booking_link}}`,
  },
  {
    id: 'whatsapp-quote-nudge',
    category: 'follow_up',
    title: 'WhatsApp Proposal & Quote Follow-Up',
    description: 'Polite manual WhatsApp nudge referencing your sent proposal.',
    channel: 'WhatsApp',
    body: `Hi {{first_name}} — following up from {{company_name}}'s proposal note. Let me know if you have any questions on scope or timeline, or feel free to grab a slot here: {{booking_link}} — {{sender_name}}`,
  },
];

export const OUTREACH_EMAIL_TEMPLATES: OutreachTemplate[] = OUTREACH_TEMPLATES.filter(
  (t) => t.channel === 'Email'
);

export function interpolateOutreachText(templateText: string, vars: OutreachVariables): string {
  const firstName = vars.firstName.trim() || '{{first_name}}';
  const company = vars.company.trim() || '{{company_name}}';
  const painPoint = vars.painPoint.trim() || '{{pain_point}}';
  const senderName = vars.senderName.trim() || '{{sender_name}}';
  const bookingLink = vars.bookingLink.trim() || '{{booking_link}}';

  return normalizeToCanonicalTokens(templateText)
    .replace(/\{\{first_name\}\}/g, firstName)
    .replace(/\{\{company_name\}\}/g, company)
    .replace(/\{\{pain_point\}\}/g, painPoint)
    .replace(/\{\{sender_name\}\}/g, senderName)
    .replace(/\{\{booking_link\}\}/g, bookingLink);
}
