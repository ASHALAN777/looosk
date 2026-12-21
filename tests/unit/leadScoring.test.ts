import { describe, expect, it } from 'vitest';
import {
  applyDeterministicLeadScores,
  calculateLeadScore,
  classifyLeadScore,
  resolveContactLeadScoreDisplay,
} from '../../src/lib/leadScoring';
import type { Activity, Company, Contact, Deal, OutreachCampaignRunRecord } from '../../src/types/crm';

function makeContact(overrides: Partial<Contact> = {}): Contact {
  return {
    id: 'con_1',
    ownerId: 'u_owner',
    ownerName: 'Owner',
    firstName: 'Jordan',
    lastName: 'Blake',
    email: 'jordan@acme-corp.io',
    phone: '+1 415 555 0192',
    jobTitle: 'VP Engineering',
    companyId: 'comp_1',
    companyName: 'Acme Corp',
    lifecycleStage: 'SQL',
    leadStatus: 'Qualified',
    leadScore: 0,
    source: 'Referral',
    tags: ['decision maker'],
    notes: 'Ready for demo and budget approved for Q2.',
    lastContactedAt: '2026-05-10T10:00:00.000Z',
    customValues: {},
    createdAt: new Date('2026-04-01T10:00:00.000Z'),
    updatedAt: new Date('2026-05-10T10:00:00.000Z'),
    ...overrides,
  };
}

function makeCompany(overrides: Partial<Company> = {}): Company {
  return {
    id: 'comp_1',
    ownerId: 'u_owner',
    ownerName: 'Owner',
    name: 'Acme Corp',
    domain: 'acme-corp.io',
    industry: 'SaaS',
    size: '51-200',
    annualRevenue: 5_000_000,
    phone: '+1 415 555 0100',
    city: 'San Francisco',
    country: 'USA',
    accountType: 'Prospect',
    notes: '',
    customValues: {},
    createdAt: new Date('2026-04-01T10:00:00.000Z'),
    updatedAt: new Date('2026-05-01T10:00:00.000Z'),
    ...overrides,
  };
}

function makeDeal(overrides: Partial<Deal> = {}): Deal {
  return {
    id: 'deal_1',
    ownerId: 'u_owner',
    ownerName: 'Owner',
    pipelineId: 'default',
    title: 'Acme Annual Rollout',
    companyId: 'comp_1',
    companyName: 'Acme Corp',
    contactId: 'con_1',
    contactName: 'Jordan Blake',
    value: 25000,
    stage: 'Negotiation',
    probability: 80,
    status: 'Open',
    priority: 'High',
    expectedCloseDate: '2026-06-15',
    source: 'Referral',
    lostReason: '',
    notes: '',
    customValues: {},
    createdAt: new Date('2026-04-15T10:00:00.000Z'),
    updatedAt: new Date('2026-05-10T10:00:00.000Z'),
    ...overrides,
  };
}

function makeActivity(overrides: Partial<Activity> = {}): Activity {
  return {
    id: 'act_1',
    ownerId: 'u_owner',
    ownerName: 'Owner',
    type: 'Meeting',
    subject: 'Architecture discovery',
    body: 'Customer replied and confirmed budget timeline.',
    status: 'Completed',
    priority: 'High',
    dueDate: '2026-05-10',
    outcome: 'Interested',
    contactId: 'con_1',
    contactName: 'Jordan Blake',
    companyId: 'comp_1',
    companyName: 'Acme Corp',
    dealId: 'deal_1',
    dealTitle: 'Acme Annual Rollout',
    createdAt: new Date('2026-05-09T10:00:00.000Z'),
    updatedAt: new Date('2026-05-10T15:00:00.000Z'),
    ...overrides,
  };
}

const FIXED_NOW = '2026-05-12T12:00:00.000Z';

describe('Deterministic Lead Scoring Engine (0-100 across 5 categories)', () => {
  it('calculates exact deterministic category maximums summing to 100 and produces Hot classification', () => {
    const contact = makeContact({ lifecycleStage: 'Opportunity' });
    const companies = [makeCompany()];
    const deals = [makeDeal({ status: 'Won' })];
    const activities = [
      makeActivity({ id: 'm1', type: 'Meeting', subject: 'M1', dueDate: '2026-05-10', outcome: 'Replied interested' }),
      makeActivity({ id: 'm2', type: 'Meeting', subject: 'M2', dueDate: '2026-05-11', outcome: 'Confirmed demo' }),
      makeActivity({ id: 'c1', type: 'Call', subject: 'C1', dueDate: '2026-05-08', outcome: 'Good' }),
      makeActivity({ id: 'c2', type: 'Call', subject: 'C2', dueDate: '2026-05-09', outcome: 'Great' }),
      makeActivity({ id: 'e1', type: 'Email', subject: 'E1', dueDate: '2026-05-11', outcome: 'Sent' }),
    ];

    const first = calculateLeadScore({ contact, companies, deals, activities, now: FIXED_NOW });
    const second = calculateLeadScore({ contact, companies, deals, activities, now: FIXED_NOW });

    expect(first).toEqual(second);
    expect(first.categories.contactCompleteness.max).toBe(15);
    expect(first.categories.engagement.max).toBe(30);
    expect(first.categories.salesQualification.max).toBe(25);
    expect(first.categories.dealProgression.max).toBe(20);
    expect(first.categories.activityFreshness.max).toBe(10);

    expect(first.categories.contactCompleteness.score).toBe(15);
    expect(first.categories.engagement.score).toBe(30);
    expect(first.categories.salesQualification.score).toBe(25);
    expect(first.categories.dealProgression.score).toBe(20);
    expect(first.categories.activityFreshness.score).toBe(10);
    expect(first.totalScore).toBe(100);
    expect(first.classification).toBe('Hot');
    expect(first.mode).toBe('calculated');
  });

  it('classifies score thresholds accurately across Hot, Warm, Moderate, and Cold', () => {
    expect(classifyLeadScore(100)).toBe('Hot');
    expect(classifyLeadScore(80)).toBe('Hot');
    expect(classifyLeadScore(79)).toBe('Warm');
    expect(classifyLeadScore(60)).toBe('Warm');
    expect(classifyLeadScore(59)).toBe('Moderate');
    expect(classifyLeadScore(40)).toBe('Moderate');
    expect(classifyLeadScore(39)).toBe('Cold');
    expect(classifyLeadScore(0)).toBe('Cold');
  });

  it('marks records with no contact info and no engagement/deals as Not enough data without awarding points for missing fields', () => {
    const hollow = makeContact({
      email: 'unknown@example.com',
      phone: '0000000',
      jobTitle: '',
      companyId: '',
      companyName: '',
      lifecycleStage: 'Subscriber',
      leadStatus: 'New',
      source: 'Outbound',
      tags: [],
      notes: '',
      lastContactedAt: '',
    });

    const result = calculateLeadScore({ contact: hollow, now: FIXED_NOW });
    expect(result.mode).toBe('insufficient_data');
    expect(result.classification).toBe('Not enough data');
    expect(result.categories.contactCompleteness.score).toBe(0);
    expect(result.categories.engagement.score).toBe(0);
    expect(result.categories.dealProgression.score).toBe(0);
    expect(result.missingInfo.length).toBeGreaterThanOrEqual(4);
  });

  it('deduplicates repeated activities and ignores deleted, cancelled, and failed outreach runs', () => {
    const contact = makeContact();
    const duplicateMeetings: Activity[] = [
      makeActivity({ id: 'm1', type: 'Meeting', subject: 'Sync', body: 'Held intro meeting.', dueDate: '2026-05-10', outcome: '' }),
      makeActivity({ id: 'm1_dup', type: 'Meeting', subject: 'Sync', body: 'Held intro meeting.', dueDate: '2026-05-10', outcome: '' }),
      makeActivity({ id: 'm_cancel', type: 'Meeting', subject: 'Cancelled Sync', body: 'Cancelled.', status: 'Cancelled' as unknown as Activity['status'] }),
      makeActivity({ id: 'm_deleted', type: 'Meeting', subject: 'Deleted Sync', body: 'Deleted.', deletedAt: '2026-05-11T00:00:00Z' }),
    ];
    const outreachRuns: OutreachCampaignRunRecord[] = [
      {
        id: 'run_fail',
        campaignId: 'c1',
        campaignName: 'Campaign 1',
        channel: 'Email',
        executedAt: '2026-05-10T10:00:00.000Z',
        totalRecipients: 1,
        sentCount: 0,
        failedCount: 1,
        skippedCount: 0,
        recipientResults: [
          { contactId: 'con_1', email: 'jordan@acme-corp.io', status: 'failed' },
        ],
      },
      {
        id: 'run_sent',
        campaignId: 'c2',
        campaignName: 'Campaign 2',
        channel: 'Email',
        executedAt: '2026-05-11T10:00:00.000Z',
        totalRecipients: 1,
        sentCount: 1,
        failedCount: 0,
        skippedCount: 0,
        recipientResults: [
          { contactId: 'con_1', email: 'jordan@acme-corp.io', status: 'sent', sentAt: '2026-05-11T10:05:00.000Z' },
        ],
      },
    ];

    const res = calculateLeadScore({
      contact,
      activities: duplicateMeetings,
      outreachRuns,
      now: FIXED_NOW,
    });

    // Only 1 valid completed meeting (+6) + 1 valid sent email (+2) = 8 engagement points
    expect(res.categories.engagement.score).toBe(8);
  });

  it('applies inactivity decay, overdue follow-up deductions, opt-out penalty, and clamps scores to [0, 100]', () => {
    const staleOptOut = makeContact({
      email: 'unknown@example.com',
      phone: '',
      jobTitle: '',
      companyId: '',
      companyName: '',
      lifecycleStage: 'Subscriber',
      leadStatus: 'Unqualified',
      emailOptOut: true,
      tags: [],
      notes: '',
      lastContactedAt: '2026-01-01T10:00:00.000Z',
    });
    const overdueTasks: Activity[] = [
      makeActivity({ id: 'od1', type: 'Task', status: 'Open', dueDate: '2026-05-01', outcome: '' }),
      makeActivity({ id: 'od2', type: 'Task', status: 'Open', dueDate: '2026-05-02', outcome: '' }),
    ];

    const res = calculateLeadScore({
      contact: staleOptOut,
      activities: overdueTasks,
      now: FIXED_NOW,
    });

    expect(res.totalScore).toBeGreaterThanOrEqual(0);
    expect(res.totalScore).toBeLessThanOrEqual(100);
    expect(res.negativeFactors.some((f) => f.includes('inactivity decay'))).toBe(true);
    expect(res.negativeFactors.some((f) => f.includes('overdue follow-up'))).toBe(true);
    expect(res.negativeFactors.some((f) => f.includes('opted out'))).toBe(true);
  });

  it('preserves pre-upgrade records as Legacy Manual until changed via applyDeterministicLeadScores', () => {
    const legacyContact = makeContact({ id: 'legacy_1', leadScore: 73, leadScoreBreakdown: undefined });
    const untouchedContact = makeContact({ id: 'legacy_2', leadScore: 44, leadScoreBreakdown: undefined });

    const legacyDisplay = resolveContactLeadScoreDisplay(legacyContact);
    expect(legacyDisplay.mode).toBe('legacy_manual');
    expect(legacyDisplay.classification).toBe('Legacy Manual');
    expect(legacyDisplay.totalScore).toBe(73);

    const updated = applyDeterministicLeadScores({
      targetContactIds: ['legacy_1'],
      contacts: [legacyContact, untouchedContact],
      companies: [makeCompany()],
      deals: [],
      activities: [],
      now: FIXED_NOW,
    });

    const first = updated.find((c) => c.id === 'legacy_1')!;
    const second = updated.find((c) => c.id === 'legacy_2')!;
    expect(first.leadScoreBreakdown?.mode).toBe('calculated');
    expect(first.leadScore).toBe(first.leadScoreBreakdown?.totalScore);
    expect(second.leadScoreBreakdown).toBeUndefined();
    expect(second.leadScore).toBe(44);
  });
});
