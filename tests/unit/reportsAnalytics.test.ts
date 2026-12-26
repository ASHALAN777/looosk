import { describe, expect, it } from 'vitest';
import {
  Contact,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  TeamMember,
} from '../../src/types/crm';
import {
  computeLeadSourceRows,
  computeMonthlyRevenueSeries,
  computeRepLeaderboard,
  computeStageConversionFunnel,
} from '../../src/utils/reportsAnalytics';

function makeDeal(overrides: Partial<Deal> = {}): Deal {
  const now = new Date('2026-10-15T12:00:00Z');
  return {
    id: overrides.id ?? 'deal_1',
    ownerId: 'owner_1',
    ownerName: overrides.ownerName ?? 'Alex Mercer',
    pipelineId: 'pipe_sales',
    title: overrides.title ?? 'Enterprise Expansion',
    companyId: 'comp_1',
    companyName: 'Acme Corp',
    contactId: 'cont_1',
    contactName: 'Jane Doe',
    value: overrides.value ?? 10000,
    currencyCode: overrides.currencyCode ?? 'USD',
    exchangeRateSnapshot: overrides.exchangeRateSnapshot,
    stage: overrides.stage ?? 'Discovery',
    probability: overrides.probability ?? 15,
    status: overrides.status ?? 'Open',
    priority: 'Medium',
    expectedCloseDate: overrides.expectedCloseDate ?? '2026-10-20',
    source: overrides.source ?? 'Referral',
    lostReason: overrides.lostReason ?? '',
    notes: '',
    customValues: {},
    createdAt: overrides.createdAt ?? new Date('2026-10-01T12:00:00Z'),
    updatedAt: overrides.updatedAt ?? now,
  };
}

function makeContact(overrides: Partial<Contact> = {}): Contact {
  const now = new Date('2026-10-15T12:00:00Z');
  return {
    id: overrides.id ?? 'cont_1',
    ownerId: 'owner_1',
    ownerName: 'Alex Mercer',
    firstName: 'Jane',
    lastName: 'Doe',
    email: 'jane@acme.test',
    phone: '+1 555 0100',
    jobTitle: 'VP Ops',
    companyId: 'comp_1',
    companyName: 'Acme Corp',
    lifecycleStage: 'SQL',
    leadStatus: 'Qualified',
    leadScore: overrides.leadScore ?? 80,
    source: overrides.source ?? 'Referral',
    tags: [],
    notes: '',
    lastContactedAt: '2026-10-10',
    customValues: {},
    createdAt: now,
    updatedAt: now,
  };
}

function makeTeamMember(overrides: Partial<TeamMember> = {}): TeamMember {
  const now = new Date('2026-10-01T12:00:00Z');
  return {
    id: overrides.id ?? 'tm_1',
    ownerId: 'owner_1',
    name: overrides.name ?? 'Alex Mercer',
    email: overrides.email ?? 'alex@kestrel.test',
    role: overrides.role ?? 'Sales Rep',
    monthlyQuota: overrides.monthlyQuota ?? 25000,
    active: overrides.active ?? true,
    createdAt: now,
    updatedAt: now,
  };
}

describe('reportsAnalytics pure analytics & FX snapshot helpers', () => {
  it('computes stage conversion funnel with frozen exchange rate snapshots and excludes Lost stage', () => {
    const deals: Deal[] = [
      makeDeal({
        id: 'd1',
        stage: 'Discovery',
        probability: 20,
        value: 10000,
        currencyCode: 'USD',
      }),
      makeDeal({
        id: 'd2',
        stage: 'Qualified',
        probability: 40,
        value: 10000,
        currencyCode: 'EUR',
        exchangeRateSnapshot: {
          rateToBase: 1.1,
          baseCurrency: 'USD',
          capturedAt: '2026-10-01T00:00:00Z',
        },
      }),
      makeDeal({
        id: 'd3',
        stage: 'Closed Won',
        probability: 100,
        status: 'Won',
        value: 5000,
        currencyCode: 'USD',
      }),
      makeDeal({
        id: 'd4',
        stage: 'Closed Lost',
        probability: 0,
        status: 'Lost',
        value: 99999,
      }),
    ];

    const funnel = computeStageConversionFunnel(deals, DEFAULT_PIPELINE_STAGES, 'USD');
    expect(funnel.map((r) => r.stage)).toEqual([
      'Discovery',
      'Qualified',
      'Proposal',
      'Negotiation',
      'Closed Won',
    ]);

    const discovery = funnel.find((r) => r.stage === 'Discovery')!;
    expect(discovery.count).toBe(1);
    expect(discovery.total).toBe(10000);
    expect(discovery.weighted).toBe(2000);
    expect(discovery.conversionPct).toBeNull();

    const qualified = funnel.find((r) => r.stage === 'Qualified')!;
    expect(qualified.count).toBe(1);
    expect(qualified.total).toBe(11000);
    expect(qualified.weighted).toBe(4400);
    // 2 deals reached Qualified+ out of 3 deals at Discovery+ => 67%
    expect(qualified.conversionPct).toBe(67);

    const won = funnel.find((r) => r.stage === 'Closed Won')!;
    expect(won.total).toBe(5000);
    expect(won.weighted).toBe(5000);
  });

  it('computes 6-month won revenue vs open weighted forecast series cleanly', () => {
    const refDate = new Date('2026-10-15T12:00:00Z');
    const deals: Deal[] = [
      makeDeal({
        id: 'w1',
        status: 'Won',
        stage: 'Closed Won',
        probability: 100,
        value: 15000,
        expectedCloseDate: '2026-09-12',
      }),
      makeDeal({
        id: 'o1',
        status: 'Open',
        stage: 'Proposal',
        probability: 60,
        value: 20000,
        currencyCode: 'EUR',
        exchangeRateSnapshot: {
          rateToBase: 1.2,
          baseCurrency: 'USD',
          capturedAt: '2026-10-01T00:00:00Z',
        },
        expectedCloseDate: '2026-10-25',
      }),
      makeDeal({
        id: 'l1',
        status: 'Lost',
        stage: 'Closed Lost',
        probability: 0,
        value: 50000,
        expectedCloseDate: '2026-10-10',
      }),
    ];

    const series = computeMonthlyRevenueSeries(deals, 'USD', refDate, 6);
    expect(series).toHaveLength(6);
    expect(series[0].monthKey).toBe('2026-06');
    expect(series[5].monthKey).toBe('2026-11');

    const sep = series.find((b) => b.monthKey === '2026-09')!;
    expect(sep.wonRevenue).toBe(15000);
    expect(sep.wonCount).toBe(1);

    const oct = series.find((b) => b.monthKey === '2026-10')!;
    expect(oct.weightedForecast).toBe(14400); // 20,000 * 1.2 * 0.60
    expect(oct.openCount).toBe(1);
    expect(oct.wonRevenue).toBe(0);
  });

  it('aggregates lead source breakdown sorted by attributed total value', () => {
    const contacts = [
      makeContact({ id: 'c1', source: 'Referral', leadScore: 90 }),
      makeContact({ id: 'c2', source: 'Referral', leadScore: 70 }),
      makeContact({ id: 'c3', source: 'Inbound Form', leadScore: 60 }),
    ];
    const deals = [
      makeDeal({ id: 'd1', source: 'Referral', status: 'Won', value: 12000 }),
      makeDeal({ id: 'd2', source: 'Inbound Form', status: 'Open', value: 30000 }),
    ];

    const rows = computeLeadSourceRows(contacts, deals, 'USD');
    expect(rows).toHaveLength(2);
    expect(rows[0].source).toBe('Inbound Form');
    expect(rows[0].openVal).toBe(30000);
    expect(rows[1].source).toBe('Referral');
    expect(rows[1].avgScore).toBe(80);
    expect(rows[1].wonVal).toBe(12000);
  });

  it('computes rep win-rate leaderboard with win rate, avg deal size, and avg days to close', () => {
    const members = [
      makeTeamMember({ id: 'm1', name: 'Alex Mercer', monthlyQuota: 40000 }),
      makeTeamMember({ id: 'm2', name: 'Samira Chen', monthlyQuota: 35000 }),
    ];
    const deals: Deal[] = [
      makeDeal({
        id: 'd1',
        ownerName: 'Alex Mercer',
        status: 'Won',
        value: 20000,
        createdAt: new Date('2026-10-01T12:00:00Z'),
        expectedCloseDate: '2026-10-11',
      }),
      makeDeal({
        id: 'd2',
        ownerName: 'Alex Mercer',
        status: 'Won',
        value: 10000,
        createdAt: new Date('2026-10-01T12:00:00Z'),
        expectedCloseDate: '2026-10-21',
      }),
      makeDeal({
        id: 'd3',
        ownerName: 'Alex Mercer',
        status: 'Lost',
        value: 8000,
      }),
      makeDeal({
        id: 'd4',
        ownerName: 'Samira Chen',
        status: 'Won',
        value: 10000,
        currencyCode: 'EUR',
        exchangeRateSnapshot: {
          rateToBase: 1.1,
          baseCurrency: 'USD',
          capturedAt: '2026-10-01T00:00:00Z',
        },
        createdAt: new Date('2026-10-01T12:00:00Z'),
        expectedCloseDate: '2026-10-06',
      }),
    ];

    const board = computeRepLeaderboard(deals, members, 'USD');
    expect(board).toHaveLength(2);
    expect(board[0].repName).toBe('Alex Mercer');
    expect(board[0].wonCount).toBe(2);
    expect(board[0].winRate).toBe(67);
    expect(board[0].avgDealSize).toBe(15000);
    expect(board[0].avgDaysToClose).toBe(15);
    expect(board[0].wonRevenue).toBe(30000);

    expect(board[1].repName).toBe('Samira Chen');
    expect(board[1].winRate).toBe(100);
    expect(board[1].wonRevenue).toBe(11000);
    expect(board[1].avgDaysToClose).toBe(5);
  });

  it('handles empty datasets gracefully without NaN or division errors', () => {
    const funnel = computeStageConversionFunnel([], DEFAULT_PIPELINE_STAGES, 'USD');
    expect(funnel.every((r) => r.count === 0 && r.total === 0 && r.avg === 0)).toBe(true);

    const series = computeMonthlyRevenueSeries([], 'USD', new Date('2026-10-15T12:00:00Z'), 6);
    expect(series.every((b) => b.wonRevenue === 0 && b.weightedForecast === 0)).toBe(true);

    expect(computeLeadSourceRows([], [], 'USD')).toEqual([]);
    expect(computeRepLeaderboard([], [], 'USD')).toEqual([]);
  });
});
