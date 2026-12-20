export type OutreachCategoryId =
  | 'cold_email'
  | 'linkedin_dm'
  | 'follow_up'
  | 'proposal_quote';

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

export const OUTREACH_TEMPLATES: OutreachTemplate[] = [
  // 1. Cold Email Outreach
  {
    id: 'cold-pas',
    category: 'cold_email',
    title: 'Problem-Agitate-Solve (PAS)',
    description: 'Highlights a bottleneck, quantifies lost time, and pitches a quick walkthrough.',
    channel: 'Email',
    subject: 'Quick fix for {{painPoint}} at {{company}}',
    body: `Hi {{firstName}},

Most teams we speak with at {{company}}'s stage run into {{painPoint}}, which slows down deal velocity and makes weekly forecasting guesswork.

Instead of stitching together spreadsheets and manual follow-ups, we help sales teams unify their pipeline, quotes, and outreach in one lightweight workflow.

Open to a 15-minute walkthrough this week? You can grab any open slot here: {{bookingLink}}

Best,
{{senderName}}`,
  },
  {
    id: 'cold-quick-value',
    category: 'cold_email',
    title: 'Quick Value Intro',
    description: 'Concise 3-sentence cold opener built for busy founders and sales leaders.',
    channel: 'Email',
    subject: '{{company}} + faster pipeline turnaround',
    body: `Hi {{firstName}},

Noticed {{company}} is growing quickly and wanted to reach out directly regarding {{painPoint}}.

We help revenue teams cut admin busywork in half while keeping every prospect touchpoint and quote tracked cleanly in one place.

Worth a quick 10-minute chat to see if it fits your workflow? Here is my calendar: {{bookingLink}}

Thanks,
{{senderName}}`,
  },
  {
    id: 'cold-case-study',
    category: 'cold_email',
    title: 'Case Study Hook',
    description: 'Proof-driven outreach referencing measurable time savings for peer teams.',
    channel: 'Email',
    subject: 'How peer teams solved {{painPoint}}',
    body: `Hi {{firstName}},

A similar B2B team recently eliminated {{painPoint}} and boosted weekly qualified meetings by keeping follow-ups and quotes in a single shared workspace.

Thought the playbook might be useful for {{company}} as you scale this quarter.

Happy to share the 5-minute breakdown—feel free to pick a time here: {{bookingLink}}

Best regards,
{{senderName}}`,
  },

  // 2. LinkedIn DM & Connection Notes
  {
    id: 'linkedin-connection-note',
    category: 'linkedin_dm',
    title: 'Connection Request (300-Char Cap)',
    description: 'Short personalized LinkedIn invitation designed to stay under the 300-character limit.',
    channel: 'LinkedIn',
    charLimit: 300,
    body: `Hi {{firstName}}, following what you're building at {{company}}. Would love to connect and swap notes on solving {{painPoint}} with lean sales workflows. — {{senderName}}`,
  },
  {
    id: 'linkedin-post-engagement',
    category: 'linkedin_dm',
    title: 'Post-Engagement Follow-Up',
    description: 'Warm DM after a prospect interacts with or comments on your LinkedIn post.',
    channel: 'LinkedIn',
    body: `Hey {{firstName}} — thanks for engaging with my recent post! Saw you're leading growth efforts over at {{company}}. Curious how your team is currently handling {{painPoint}}? Happy to trade notes anytime ({{bookingLink}}). — {{senderName}}`,
  },
  {
    id: 'linkedin-direct-exec',
    category: 'linkedin_dm',
    title: 'Direct Executive DM',
    description: 'Peer-to-peer opener for founders, directors, and heads of revenue.',
    channel: 'LinkedIn',
    body: `Hi {{firstName}}, reaching out quickly—we've been helping teams like {{company}} simplify {{painPoint}} without bloated CRM setup. If improving reply-to-close speed is on your radar this month, let's grab 12 mins: {{bookingLink}} — {{senderName}}`,
  },

  // 3. Follow-Up Sequences
  {
    id: 'followup-day3-bump',
    category: 'follow_up',
    title: 'Day 3 Gentle Bump',
    description: 'Light reply-thread nudge keeping your original note at the top of their inbox.',
    channel: 'Email',
    subject: 'Re: Quick fix for {{painPoint}} at {{company}}',
    body: `Hi {{firstName}},

Just floating this back to the top of your inbox in case it got buried during a busy week at {{company}}.

If {{painPoint}} is still a priority right now, here is the direct booking link for a quick look: {{bookingLink}}

Best,
{{senderName}}`,
  },
  {
    id: 'followup-day7-value',
    category: 'follow_up',
    title: 'Day 7 Value Add',
    description: 'Adds a concrete workflow takeaway without asking for an immediate hard commitment.',
    channel: 'Email',
    subject: 'One quick idea for {{company}}',
    body: `Hi {{firstName}},

Wanted to share one quick tactic teams use to tackle {{painPoint}}: centralizing active quotes with same-day follow-up reminders so warm prospects never cool off after a call.

If it helps {{company}} save a few hours a week, I'd be glad to walk through how we structure it: {{bookingLink}}

Talk soon,
{{senderName}}`,
  },
  {
    id: 'followup-breakup',
    category: 'follow_up',
    title: 'Polite Breakup Email',
    description: 'Clean closing-the-loop note that respects timing and invites future re-engagement.',
    channel: 'Email',
    subject: 'Closing the loop — {{company}}',
    body: `Hi {{firstName}},

I haven't heard back, so I'll assume solving {{painPoint}} isn't a top priority at {{company}} right now and won't crowd your inbox.

If timing shifts later this quarter, my calendar stays open here: {{bookingLink}}

Wishing you and the {{company}} team a strong quarter!
{{senderName}}`,
  },

  // 4. Proposal & Quote Follow-Up
  {
    id: 'proposal-post-demo-recap',
    category: 'proposal_quote',
    title: 'Post-Demo Recap',
    description: 'Summarizes key takeaways, next milestones, and your scheduling link after a call.',
    channel: 'Email',
    subject: 'Recap + next steps for {{company}}',
    body: `Hi {{firstName}},

Great speaking with you today about {{company}}'s goals around {{painPoint}}.

As discussed, I've attached the recommended scope so your team can review seats, timeline, and deliverables cleanly. Whenever you're ready to align with stakeholders or tweak line items, grab a quick slot here: {{bookingLink}}

Best,
{{senderName}}`,
  },
  {
    id: 'proposal-quote-checkin',
    category: 'proposal_quote',
    title: 'Pricing Proposal Check-In',
    description: 'Friendly check-in 48–72 hours after sending a quote or proposal PDF.',
    channel: 'Email',
    subject: 'Questions on the {{company}} proposal?',
    body: `Hi {{firstName}},

Checking in to make sure the proposal landed cleanly and see if any questions came up on pricing, onboarding, or resolving {{painPoint}} for {{company}}.

Happy to jump on a 10-minute call to adjust scope or walk through ROI numbers with your team: {{bookingLink}}

Best,
{{senderName}}`,
  },
  {
    id: 'proposal-renewal-reminder',
    category: 'proposal_quote',
    title: 'Renewal & Expansion Check-In',
    description: 'Proactive check-in ahead of contract or pass renewal to confirm seat needs.',
    channel: 'Email',
    subject: 'Upcoming renewal & seat planning for {{company}}',
    body: `Hi {{firstName}},

Your team's current term is coming up soon, so I wanted to reach out early to ensure everything stays seamless for {{company}}.

Let me know if you need additional team seats or want a quick review of how we can further streamline {{painPoint}} next term: {{bookingLink}}

Warm regards,
{{senderName}}`,
  },
  {
    id: 'whatsapp-intro-checkin',
    category: 'follow_up',
    title: 'WhatsApp Quick Intro & Booking Check-In',
    description: 'Concise manual WhatsApp message with booking link for warm leads.',
    channel: 'WhatsApp',
    body: `Hi {{firstName}}, this is {{senderName}}. Saw you were exploring ways to solve {{painPoint}} at {{company}} — happy to share a quick 10-minute walkthrough whenever works: {{bookingLink}}`,
  },
  {
    id: 'whatsapp-quote-nudge',
    category: 'follow_up',
    title: 'WhatsApp Proposal & Quote Follow-Up',
    description: 'Polite manual WhatsApp nudge referencing your sent proposal.',
    channel: 'WhatsApp',
    body: `Hi {{firstName}} — following up from {{company}}'s proposal note. Let me know if you have any questions on scope or timeline, or feel free to grab a slot here: {{bookingLink}} — {{senderName}}`,
  },
];

export function interpolateOutreachText(templateText: string, vars: OutreachVariables): string {
  const firstName = vars.firstName.trim() || '{{firstName}}';
  const company = vars.company.trim() || '{{company}}';
  const painPoint = vars.painPoint.trim() || '{{painPoint}}';
  const senderName = vars.senderName.trim() || '{{senderName}}';
  const bookingLink = vars.bookingLink.trim() || '{{bookingLink}}';

  return templateText
    .replace(/\{\{\s*firstName\s*\}\}/g, firstName)
    .replace(/\{\{\s*company\s*\}\}/g, company)
    .replace(/\{\{\s*painPoint\s*\}\}/g, painPoint)
    .replace(/\{\{\s*senderName\s*\}\}/g, senderName)
    .replace(/\{\{\s*bookingLink\s*\}\}/g, bookingLink);
}
