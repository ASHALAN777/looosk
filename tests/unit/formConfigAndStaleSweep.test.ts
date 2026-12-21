import { describe, expect, it } from 'vitest';
import {
  buildAutoResizeIframeEmbedCode,
  buildPublicFormShareUrl,
  detectBookingProvider,
  detectStaleDeals,
  normalizeFormFields,
  sanitizeHexColor,
  validateExternalBookingUrl,
  validateHttpsImageUrl,
} from '../../src/lib/formConfig';
import { Activity, Deal } from '../../src/types/crm';

function makeDeal(overrides: Partial<Deal> = {}): Deal {
  const created = new Date('2026-10-01T12:00:00Z');
  return {
    id: overrides.id ?? 'deal_1',
    ownerId: 'owner_1',
    ownerName: 'Alex Mercer',
    pipelineId: 'pipe_1',
    title: overrides.title ?? 'Acme Rollout',
    companyId: 'comp_1',
    companyName: 'Acme Inc.',
    contactId: 'cont_1',
    contactName: 'Jane Doe',
    value: overrides.value ?? 5000,
    currencyCode: 'USD',
    stage: overrides.stage ?? 'Proposal',
    probability: 60,
    status: overrides.status ?? 'Open',
    priority: 'Medium',
    expectedCloseDate: '2026-11-01',
    source: 'Inbound Form',
    lostReason: '',
    notes: '',
    customValues: {},
    createdAt: overrides.createdAt ?? created,
    updatedAt: overrides.updatedAt ?? created,
  };
}

function makeActivity(overrides: Partial<Activity> = {}): Activity {
  const now = new Date('2026-10-10T12:00:00Z');
  return {
    id: overrides.id ?? 'act_1',
    ownerId: 'owner_1',
    ownerName: 'Alex Mercer',
    type: overrides.type ?? 'Task',
    subject: overrides.subject ?? 'Follow up',
    body: '',
    dueDate: overrides.dueDate ?? '2026-10-12',
    status: overrides.status ?? 'Open',
    priority: 'High',
    outcome: '',
    contactId: 'cont_1',
    contactName: 'Jane Doe',
    companyId: 'comp_1',
    companyName: 'Acme Inc.',
    dealId: overrides.dealId ?? 'deal_1',
    dealTitle: 'Acme Rollout',
    createdAt: overrides.createdAt ?? now,
    updatedAt: overrides.updatedAt ?? now,
  };
}

describe('Form Config, Booking URL Validation & Smart Stale-Deal Sweep', () => {
  it('sanitizes hex colors, HTTPS-only logo URLs, and dynamic form fields', () => {
    expect(sanitizeHexColor('#3b82f6')).toBe('#3B82F6');
    expect(sanitizeHexColor('javascript:alert(1)')).toBe('#2563EB');

    expect(validateHttpsImageUrl('https://cdn.example.com/logo.png')).toBe(
      'https://cdn.example.com/logo.png'
    );
    expect(validateHttpsImageUrl('http://cdn.example.com/logo.png')).toBe('');
    expect(validateHttpsImageUrl('javascript:alert(1)')).toBe('');
    expect(validateHttpsImageUrl('https://user:pass@cdn.example.com/logo.png')).toBe('');

    const fields = normalizeFormFields([
      {
        id: 'fld_1',
        type: 'dropdown',
        label: 'Plan <script>x</script>',
        placeholder: 'Pick one',
        required: true,
        options: ['Starter', 'Growth'],
      },
    ]);
    expect(fields).toHaveLength(1);
    expect(fields[0].label).not.toContain('<script');
    expect(fields[0].options).toEqual(['Starter', 'Growth']);
  });

  it('builds Veylo public share URLs and auto-resize iframe embed snippets', () => {
    const shareUrl = buildPublicFormShareUrl('ws_123', 'camp_form_1');
    expect(shareUrl).toBe('https://app.veylocrm.com/f/ws_123/camp_form_1');

    const embed = buildAutoResizeIframeEmbedCode('ws_123', 'camp_form_1', 'Quote Request');
    expect(embed).toContain('https://app.veylocrm.com/f/ws_123/camp_form_1?embed=1');
    expect(embed).toContain('VEYLO_FORM_RESIZE');
    expect(embed).toContain('<iframe');
  });

  it('allows only Google Calendar and Google Meet scheduling URLs and rejects Cal.com / Calendly', () => {
    expect(detectBookingProvider('https://calendar.app.google/abc123')).toBe('google_calendar');
    expect(detectBookingProvider('https://calendar.google.com/calendar/appointments/schedules/abc')).toBe(
      'google_calendar'
    );
    expect(detectBookingProvider('https://meet.google.com/abc-defg-hij')).toBe('google_meet');
    expect(detectBookingProvider('https://cal.com/alex/30min')).toBeNull();
    expect(detectBookingProvider('https://calendly.com/team/demo')).toBeNull();

    expect(validateExternalBookingUrl('https://cal.com/alex/30min').valid).toBe(false);
    expect(validateExternalBookingUrl('https://calendly.com/team/demo').valid).toBe(false);
    expect(validateExternalBookingUrl('http://calendar.app.google/abc123').valid).toBe(false);
    expect(validateExternalBookingUrl('https://user:pass@calendar.app.google/abc123').valid).toBe(false);

    const gcalOk = validateExternalBookingUrl('https://calendar.app.google/abc123');
    expect(gcalOk.valid).toBe(true);
    expect(gcalOk.provider).toBe('google_calendar');
    expect(gcalOk.embeddable).toBe(true);

    const meetOk = validateExternalBookingUrl('https://meet.google.com/abc-defg-hij');
    expect(meetOk.valid).toBe(true);
    expect(meetOk.provider).toBe('google_meet');
    expect(meetOk.embeddable).toBe(false);
  });

  it('detects deals inactive for 5+ days and skips deals with open today/future follow-up tasks', () => {
    const nowMs = new Date('2026-10-10T12:00:00Z').getTime();

    // Inactive 9 days, no open follow-up task -> stale
    const staleDeal = makeDeal({
      id: 'deal_stale',
      title: 'Stale Enterprise Deal',
      updatedAt: new Date('2026-10-01T12:00:00Z'),
      createdAt: new Date('2026-10-01T12:00:00Z'),
    });

    // Updated 2 days ago -> active, not stale
    const recentDeal = makeDeal({
      id: 'deal_recent',
      title: 'Fresh Deal',
      updatedAt: new Date('2026-10-08T12:00:00Z'),
    });

    // Old deal, but already has an open follow-up task due tomorrow -> skipped by idempotency guard
    const scheduledDeal = makeDeal({
      id: 'deal_scheduled',
      title: 'Scheduled Follow-Up Deal',
      updatedAt: new Date('2026-10-01T12:00:00Z'),
    });

    // Closed Won deal -> never flagged as stale
    const wonDeal = makeDeal({
      id: 'deal_won',
      status: 'Won',
      updatedAt: new Date('2026-09-01T12:00:00Z'),
    });

    const activities: Activity[] = [
      makeActivity({
        id: 'act_open_followup',
        dealId: 'deal_scheduled',
        type: 'Task',
        status: 'Open',
        dueDate: '2026-10-11',
      }),
    ];

    const stale = detectStaleDeals(
      [staleDeal, recentDeal, scheduledDeal, wonDeal],
      activities,
      5,
      nowMs
    );

    expect(stale).toHaveLength(1);
    expect(stale[0].deal.id).toBe('deal_stale');
    expect(stale[0].daysInactive).toBe(9);
  });
});
