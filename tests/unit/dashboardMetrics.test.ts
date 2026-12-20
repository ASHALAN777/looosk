import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DashboardView } from '../../src/components/DashboardView';
import { CrmActions } from '../../src/hooks/useCrmData';
import {
  Activity,
  Company,
  Contact,
  DEFAULT_PIPELINE_STAGES,
  DEFAULT_PIPELINES,
  DEFAULT_DASHBOARD_LAYOUT,
  Deal,
  Workspace,
} from '../../src/types/crm';
import {
  addUtcDaysKey,
  computeDashboardMetrics,
  parseUtcDateKey,
  resolveEffectiveDealStatus,
} from '../../src/utils/dashboardMetrics';

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  const now = new Date('2026-10-15T12:00:00Z');
  return {
    id: 'ws_test',
    ownerId: 'owner_1',
    ownerEmail: 'owner@veylo-crm.test',
    ownerName: 'Alex Mercer',
    name: 'Test Workspace',
    industry: 'B2B Services',
    currency: 'USD',
    baseCurrency: 'USD',
    monthlyGoal: 0,
    interfaceMode: 'complete',
    pipelines: DEFAULT_PIPELINES,
    customStages: DEFAULT_PIPELINE_STAGES,
    customFields: [],
    dashboardLayout: DEFAULT_DASHBOARD_LAYOUT,
    seeded: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeContact(overrides: Partial<Contact> = {}): Contact {
  const now = new Date('2026-10-10T10:00:00Z');
  return {
    id: 'c_1',
    ownerId: 'owner_1',
    ownerName: 'Alex Mercer',
    firstName: 'Sam',
    lastName: 'Lee',
    email: 'sam@acme.test',
    phone: '',
    jobTitle: 'VP Ops',
    companyId: 'co_1',
    companyName: 'Acme Corp',
    lifecycleStage: 'SQL',
    leadStatus: 'New',
    leadScore: 70,
    source: 'Referral',
    tags: [],
    notes: '',
    lastContactedAt: '2026-10-10',
    customValues: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeCompany(overrides: Partial<Company> = {}): Company {
  const now = new Date('2026-10-10T10:00:00Z');
  return {
    id: 'co_1',
    ownerId: 'owner_1',
    ownerName: 'Alex Mercer',
    name: 'Acme Corp',
    domain: 'acme.test',
    industry: 'SaaS',
    size: '51-200',
    accountType: 'Customer',
    annualRevenue: 1000000,
    phone: '',
    city: 'Austin',
    country: 'US',
    notes: '',
    customValues: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeDeal(overrides: Partial<Deal> = {}): Deal {
  const now = new Date('2026-10-12T12:00:00Z');
  return {
    id: 'd_1',
    ownerId: 'owner_1',
    ownerName: 'Alex Mercer',
    pipelineId: 'pipe_sales',
    title: 'Enterprise Plan',
    companyId: 'co_1',
    companyName: 'Acme Corp',
    contactId: 'c_1',
    contactName: 'Sam Lee',
    value: 10000,
    currencyCode: 'USD',
    stage: 'Discovery',
    probability: 20,
    status: 'Open',
    priority: 'Medium',
    expectedCloseDate: '2026-10-20',
    source: 'Referral',
    lostReason: '',
    notes: '',
    customValues: {},
    createdAt: new Date('2026-10-01T12:00:00Z'),
    updatedAt: now,
    ...overrides,
  };
}

function makeActivity(overrides: Partial<Activity> = {}): Activity {
  const now = new Date('2026-10-14T09:00:00Z');
  return {
    id: 'a_1',
    ownerId: 'owner_1',
    ownerName: 'Alex Mercer',
    type: 'Call',
    subject: 'Follow-up call',
    body: 'Call notes',
    priority: 'Medium',
    contactId: 'c_1',
    contactName: 'Sam Lee',
    companyId: 'co_1',
    companyName: 'Acme Corp',
    dealId: 'd_1',
    dealTitle: 'Enterprise Plan',
    dueDate: '2026-10-16',
    status: 'Open',
    outcome: '',
    notes: '',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Phase 1 — computeDashboardMetrics & DashboardView honesty', () => {
  const refDate = new Date('2026-10-15T12:00:00.000Z');

  it('returns honest zero metrics and null goal/winRate for an empty workspace', () => {
    const metrics = computeDashboardMetrics({
      workspace: makeWorkspace({ monthlyGoal: 0 }),
      contacts: [],
      companies: [],
      deals: [],
      activities: [],
      referenceDate: refDate,
    });

    expect(metrics.totalContacts).toBe(0);
    expect(metrics.totalCompanies).toBe(0);
    expect(metrics.openCount).toBe(0);
    expect(metrics.wonCount).toBe(0);
    expect(metrics.lostCount).toBe(0);
    expect(metrics.closingThisWeekCount).toBe(0);
    expect(metrics.totalOpenValue).toBe(0);
    expect(metrics.weightedForecast).toBe(0);
    expect(metrics.wonRevenue).toBe(0);
    expect(metrics.winRate).toBeNull();
    expect(metrics.avgCycleDays).toBeNull();
    expect(metrics.monthlyGoal).toBeNull();
    expect(metrics.goalProgress).toBeNull();
    expect(metrics.openTasksCount).toBe(0);
    expect(metrics.overdueCount).toBe(0);
    expect(metrics.recentDeals).toEqual([]);
    expect(metrics.recentActivities).toEqual([]);
    expect(metrics.hasAny6MonthWonRevenue).toBe(false);
    expect(metrics.monthlyRevenueSeries).toHaveLength(6);
    expect(metrics.monthlyRevenueSeries.every((m) => m.raw === 0 && m.heightPct === 0)).toBe(true);
  });

  it('computes real BYOS metrics across mixed Open, Won, and Lost deals and excludes Closed stages from active deals', () => {
    const deals: Deal[] = [
      makeDeal({
        id: 'open_1',
        value: 20000,
        stage: 'Proposal',
        probability: 50,
        status: 'Open',
        expectedCloseDate: '2026-10-18', // within Oct 15..Oct 21
      }),
      makeDeal({
        id: 'open_2',
        value: 10000,
        stage: 'Discovery',
        probability: 15,
        status: 'Open',
        expectedCloseDate: '2026-11-10', // outside 7-day window
      }),
      makeDeal({
        id: 'won_1',
        value: 30000,
        stage: 'Closed Won',
        probability: 100,
        status: 'Won',
        createdAt: new Date('2026-10-01T12:00:00Z'),
        closedAt: '2026-10-11T12:00:00Z',
        expectedCloseDate: '2026-10-11',
      }),
      // Inconsistent deal: stage is Closed Won, but status lingered as 'Open'
      makeDeal({
        id: 'won_inconsistent',
        value: 5000,
        stage: 'Closed Won',
        probability: 100,
        status: 'Open',
        createdAt: new Date('2026-09-10T12:00:00Z'),
        expectedCloseDate: '2026-09-20',
      }),
      // Inconsistent deal: stage is Closed Lost, status lingered as 'Open'
      makeDeal({
        id: 'lost_inconsistent',
        value: 50000,
        stage: 'Closed Lost',
        probability: 0,
        status: 'Open',
      }),
      makeDeal({
        id: 'lost_1',
        value: 12000,
        stage: 'Closed Lost',
        probability: 0,
        status: 'Lost',
      }),
    ];

    const metrics = computeDashboardMetrics({
      workspace: makeWorkspace({ monthlyGoal: 50000 }),
      contacts: [makeContact({ id: 'c1' }), makeContact({ id: 'c2' })],
      companies: [makeCompany({ id: 'co1' })],
      deals,
      activities: [
        makeActivity({ id: 'a_overdue', dueDate: '2026-10-10', status: 'Open' }),
        makeActivity({ id: 'a_future', dueDate: '2026-10-20', status: 'Open' }),
        makeActivity({ id: 'a_done', dueDate: '2026-10-09', status: 'Completed' }),
      ],
      referenceDate: refDate,
    });

    expect(metrics.totalContacts).toBe(2);
    expect(metrics.totalCompanies).toBe(1);
    expect(metrics.openCount).toBe(2);
    expect(metrics.wonCount).toBe(2);
    expect(metrics.lostCount).toBe(2);
    expect(metrics.closingThisWeekCount).toBe(1);
    expect(metrics.totalOpenValue).toBe(30000);
    expect(metrics.weightedForecast).toBe(11500); // 20000*0.5 + 10000*0.15
    expect(metrics.wonRevenue).toBe(35000);
    expect(metrics.winRate).toBe(50); // 2 won / (2 won + 2 lost)
    expect(metrics.avgCycleDays).toBe(10); // avg of 10d and 10d
    expect(metrics.monthlyGoal).toBe(50000);
    expect(metrics.goalProgress).toBe(70); // 35000 / 50000
    expect(metrics.openTasksCount).toBe(2);
    expect(metrics.overdueCount).toBe(1);
    expect(metrics.hasAny6MonthWonRevenue).toBe(true);

    const sepBucket = metrics.monthlyRevenueSeries.find((b) => b.monthKey === '2026-09');
    const octBucket = metrics.monthlyRevenueSeries.find((b) => b.monthKey === '2026-10');
    expect(sepBucket?.raw).toBe(5000);
    expect(sepBucket?.dealsCount).toBe(1);
    expect(octBucket?.raw).toBe(30000);
    expect(octBucket?.dealsCount).toBe(1);
  });

  it('excludes deleted, archived, and historical records from active totals and recent lists', () => {
    const historicalDeal = makeDeal({
      id: 'd_hist',
      value: 99999,
      stage: 'Negotiation',
      status: 'Open',
    }) as Deal & { isHistorical?: boolean };
    historicalDeal.isHistorical = true;

    const archivedContact = makeContact({ id: 'c_arch' }) as Contact & { archived?: boolean };
    archivedContact.archived = true;

    const deletedDeal = makeDeal({
      id: 'd_del',
      value: 88888,
      deletedAt: '2026-10-14T00:00:00Z',
    });

    const metrics = computeDashboardMetrics({
      workspace: makeWorkspace(),
      contacts: [makeContact({ id: 'c_live' }), archivedContact],
      companies: [
        makeCompany({ id: 'co_live' }),
        makeCompany({ id: 'co_del', deletedAt: '2026-10-12T00:00:00Z' }),
      ],
      deals: [
        makeDeal({ id: 'd_live', value: 4000, probability: 50 }),
        historicalDeal,
        deletedDeal,
      ],
      activities: [
        makeActivity({ id: 'a_live' }),
        makeActivity({ id: 'a_del', deletedAt: '2026-10-12T00:00:00Z' }),
      ],
      referenceDate: refDate,
    });

    expect(metrics.totalContacts).toBe(1);
    expect(metrics.totalCompanies).toBe(1);
    expect(metrics.openCount).toBe(1);
    expect(metrics.totalOpenValue).toBe(4000);
    expect(metrics.weightedForecast).toBe(2000);
    expect(metrics.recentDeals.map((d) => d.id)).toEqual(['d_live']);
    expect(metrics.recentActivities.map((a) => a.id)).toEqual(['a_live']);
  });

  it('handles UTC date parsing, timezone offsets, and corrupted numeric/date inputs safely', () => {
    expect(parseUtcDateKey('2026-10-31T23:30:00.000Z')).toBe('2026-10-31');
    expect(parseUtcDateKey('2026-11-01T01:00:00+02:00')).toBe('2026-10-31');
    expect(parseUtcDateKey('2026-02-31')).toBeNull();
    expect(parseUtcDateKey('not-a-date')).toBeNull();
    expect(addUtcDaysKey('2026-10-30', 3)).toBe('2026-11-02');

    expect(
      resolveEffectiveDealStatus(
        makeDeal({ stage: 'Closed Won', status: 'Open' }),
        DEFAULT_PIPELINE_STAGES
      )
    ).toBe('Won');

    const corruptedDeal = makeDeal({
      id: 'd_bad',
      value: Number.NaN,
      probability: 150,
      expectedCloseDate: 'invalid',
      stage: 'Discovery',
      status: 'Open',
    });
    const metrics = computeDashboardMetrics({
      workspace: makeWorkspace({ monthlyGoal: -500 }),
      contacts: [],
      companies: [],
      deals: [corruptedDeal],
      activities: [],
      referenceDate: refDate,
    });

    expect(metrics.totalOpenValue).toBe(0);
    expect(metrics.weightedForecast).toBe(0);
    expect(metrics.closingThisWeekCount).toBe(0);
    expect(metrics.monthlyGoal).toBeNull();
    expect(metrics.goalProgress).toBeNull();
    expect(Number.isNaN(metrics.totalOpenValue)).toBe(false);
  });

  it('renders DashboardView with honest empty states and zero fabricated numbers', () => {
    const noopActions = {
      completeActivity: vi.fn(),
    } as unknown as CrmActions;

    const emptyHtml = renderToStaticMarkup(
      React.createElement(DashboardView, {
        workspace: makeWorkspace({ monthlyGoal: 0 }),
        contacts: [],
        companies: [],
        deals: [],
        activities: [],
        actions: noopActions,
        onNavigate: vi.fn(),
        onSelectRecord: vi.fn(),
        onQuickCreate: vi.fn(),
      })
    );

    expect(emptyHtml).toContain('Your workspace is clean and ready');
    expect(emptyHtml).toContain('No monthly goal set');
    expect(emptyHtml).toContain('No closed deals yet');
    expect(emptyHtml).toContain('No closed-won revenue recorded in the last 6 months');
    expect(emptyHtml).toContain('No recent activities logged yet.');
    // Ensure old fabricated demo metrics never appear in an empty workspace
    expect(emptyHtml).not.toContain('284,500');
    expect(emptyHtml).not.toContain('120,000');
    expect(emptyHtml).not.toContain('96,400');
    expect(emptyHtml).not.toContain('+14.2%');
    expect(emptyHtml).not.toContain('+3.1%');
    expect(emptyHtml).not.toContain('6 closing');
  });
});
