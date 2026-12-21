import { describe, expect, it } from 'vitest';
import { createBackgroundJobProcessor } from '../../src/lib/jobQueue';
import {
  OUTREACH_EMAIL_CATEGORIES,
  OUTREACH_EMAIL_TEMPLATES,
  normalizeToCanonicalTokens,
  renderCanonicalMergeFields,
  validateMergeFieldsForRecipients,
} from '../../src/lib/outreachTemplates';
import type { Contact, CustomFieldDefinition } from '../../src/types/crm';

function makeContact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: overrides.id || 'c1',
    ownerId: 'u1',
    ownerName: 'Owner',
    firstName: overrides.firstName ?? 'Ava',
    lastName: overrides.lastName ?? 'Patel',
    email: overrides.email ?? 'ava@acme.com',
    phone: overrides.phone ?? '+1 555-0100',
    jobTitle: overrides.jobTitle ?? 'Founder',
    companyId: overrides.companyId ?? 'co1',
    companyName: overrides.companyName ?? 'Acme Corp',
    lifecycleStage: overrides.lifecycleStage ?? 'Lead',
    leadStatus: overrides.leadStatus ?? 'New',
    leadScore: overrides.leadScore ?? 50,
    source: overrides.source ?? 'Inbound Form',
    tags: overrides.tags ?? [],
    notes: overrides.notes ?? '',
    lastContactedAt: overrides.lastContactedAt ?? '2026-01-01',
    emailOptOut: overrides.emailOptOut,
    customValues: overrides.customValues ?? {},
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe('simplified email-only outreach & canonical merge fields', () => {
  it('exposes strictly Email templates and categories in OUTREACH_EMAIL_* exports', () => {
    expect(OUTREACH_EMAIL_TEMPLATES.length).toBeGreaterThan(0);
    for (const tpl of OUTREACH_EMAIL_TEMPLATES) {
      expect(tpl.channel).toBe('Email');
      expect(tpl.subject).toBeTruthy();
      expect(tpl.body).not.toMatch(/\{\{(firstName|company|senderName|bookingLink)\}\}/);
    }
    expect(OUTREACH_EMAIL_CATEGORIES.some((c) => c.id === ('linkedin_dm' as string))).toBe(false);
  });

  it('normalizes legacy camelCase merge tokens into canonical snake_case tokens', () => {
    const normalized = normalizeToCanonicalTokens(
      'Hi {{firstName}} from {{company}} — book via {{bookingLink}} ({{senderName}})'
    );
    expect(normalized).toBe(
      'Hi {{first_name}} from {{company_name}} — book via {{booking_link}} ({{sender_name}})'
    );
  });

  it('renders recipient and custom merge fields and flags missing required fields before sending', () => {
    const customFields: CustomFieldDefinition[] = [
      {
        id: 'cf_region',
        entity: 'contact',
        label: 'Region',
        type: 'text',
        options: [],
      },
    ];
    const complete = makeContact({
      id: 'c_ok',
      firstName: 'Maya',
      companyName: 'Orbit Labs',
      customValues: { cf_region: 'APAC' },
    });
    const incomplete = makeContact({
      id: 'c_miss',
      firstName: 'Leo',
      companyName: '',
      email: 'leo@example.com',
      customValues: {},
    });

    const rendered = renderCanonicalMergeFields(
      'Hello {{first_name}} at {{company_name}} ({{custom.cf_region}}) — {{sender_name}}',
      complete,
      { senderName: 'Sam' },
      customFields
    );
    expect(rendered.missingKeys).toEqual([]);
    expect(rendered.text).toBe('Hello Maya at Orbit Labs (APAC) — Sam');

    const issues = validateMergeFieldsForRecipients(
      'Quick note for {{company_name}}',
      'Hi {{first_name}}, book at {{booking_link}}',
      [complete, incomplete],
      { senderName: 'Sam', bookingLink: '' },
      customFields
    );
    const issueKeys = issues.map((i) => i.key);
    expect(issueKeys).toContain('company_name');
    expect(issueKeys).toContain('booking_link');
    expect(issueKeys).not.toContain('first_name');
  });

  it('deduplicates, skips opt-outs, personalizes separately, and retries transient email failures', async () => {
    const processor = createBackgroundJobProcessor();
    const sentCalls: Array<{ to: string; subject: string; body: string }> = [];
    let transientAttemptsForBob = 0;

    processor.setOutreachEmailSender(async ({ to, subject, body }) => {
      if (to === 'bob@beta.io') {
        transientAttemptsForBob += 1;
        if (transientAttemptsForBob === 1) {
          return { ok: false, error: 'HTTP 429 temporary rate limit' };
        }
      }
      if (to === 'perm@fail.io') {
        return { ok: false, error: 'Recipient address rejected (550)' };
      }
      sentCalls.push({ to, subject, body });
      return { ok: true, messageId: `msg_${sentCalls.length}` };
    });

    const job = await processor.enqueue({
      workspaceId: 'ws_outreach_test',
      type: 'outreach_campaign_batch',
      label: 'Simplified Outreach Test',
      payload: {
        campaignId: 'outreach-email-history',
        campaignName: 'Simplified Outreach Test',
        channel: 'Email',
        subjectTemplate: 'Hello {{first_name}} at {{company_name}}',
        bodyTemplate: 'Hi {{first_name}}, book here: {{booking_link}} — {{sender_name}}',
        senderAccountId: 'sender_1',
        senderName: 'Taylor',
        bookingLink: 'https://cal.example.com/taylor',
        throttleMs: 0,
        recipients: [
          {
            contactId: 'c1',
            firstName: 'Ava',
            lastName: 'Patel',
            email: 'ava@acme.com',
            companyName: 'Acme Corp',
          },
          {
            contactId: 'c1_dup',
            firstName: 'Ava Dup',
            lastName: 'Patel',
            email: 'AVA@acme.com',
            companyName: 'Acme Corp',
          },
          {
            contactId: 'c2_optout',
            firstName: 'Nina',
            lastName: 'Cole',
            email: 'nina@optout.io',
            companyName: 'OptOut Inc',
            emailOptOut: true,
          },
          {
            contactId: 'c3_bob',
            firstName: 'Bob',
            lastName: 'Ng',
            email: 'bob@beta.io',
            companyName: 'Beta IO',
          },
          {
            contactId: 'c4_fail',
            firstName: 'Pat',
            lastName: 'Fail',
            email: 'perm@fail.io',
            companyName: 'Fail Co',
          },
        ],
      },
    });

    // Wait for completion
    let finalJob = await processor.getJob('ws_outreach_test', job.id);
    for (let i = 0; i < 40 && finalJob && finalJob.status !== 'completed' && finalJob.status !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 75));
      finalJob = await processor.getJob('ws_outreach_test', job.id);
    }
    await processor.drain();

    expect(finalJob?.status).toBe('completed');
    expect(finalJob?.result?.kind).toBe('outreach_campaign_batch');
    if (finalJob?.result?.kind !== 'outreach_campaign_batch') return;

    const byId = new Map(finalJob.result.deliveries.map((d) => [d.contactId, d]));
    expect(byId.get('c1')?.status).toBe('sent');
    expect(byId.get('c1_dup')?.status).toBe('skipped');
    expect(byId.get('c2_optout')?.status).toBe('skipped');
    expect(byId.get('c3_bob')?.status).toBe('sent');
    expect(transientAttemptsForBob).toBe(2); // Recovered on bounded retry
    expect(byId.get('c4_fail')?.status).toBe('failed');

    // Each sent email is strictly isolated to one recipient & includes rendered sender fields
    const avaEmail = sentCalls.find((s) => s.to === 'ava@acme.com');
    const bobEmail = sentCalls.find((s) => s.to === 'bob@beta.io');
    expect(avaEmail?.subject).toBe('Hello Ava at Acme Corp');
    expect(avaEmail?.body).toBe('Hi Ava, book here: https://cal.example.com/taylor — Taylor');
    expect(avaEmail?.body).not.toContain('bob@beta.io');
    expect(bobEmail?.subject).toBe('Hello Bob at Beta IO');
    expect(bobEmail?.body).not.toContain('ava@acme.com');
  });
});
