import { describe, expect, it } from 'vitest';
import { defaultStructuredRetrievalProvider } from '../../src/lib/askYourCrmEngine';
import {
  analyzeHistoricalDealIntelligence,
  classifySampleSize,
} from '../../src/lib/historicalDealIntelligence';
import type { UserAccessContext } from '../../src/lib/rbac';
import type { Company, Deal } from '../../src/types/crm';

const ADMIN_CTX: UserAccessContext = {
  uid: 'admin_1',
  email: 'admin@example.com',
  emailVerified: true,
  systemRole: 'company_admin',
  companyId: 'co_1',
  isMasterAdmin: false,
  isAdminStaff: false,
  isCompanyAdmin: true,
  isCompanyStaff: false,
};

const STAFF_CTX: UserAccessContext = {
  uid: 'staff_1',
  email: 'staff@example.com',
  emailVerified: true,
  systemRole: 'company_staff',
  companyId: 'co_1',
  isMasterAdmin: false,
  isAdminStaff: false,
  isCompanyAdmin: false,
  isCompanyStaff: true,
};

function makeDeal(overrides: Partial<Deal> & { id: string }): Deal {
  return {
    title: `Deal ${overrides.id}`,
    value: 10000,
    currencyCode: 'USD',
    pipelineId: 'pipe_sales',
    stage: 'Discovery',
    probability: 40,
    status: 'Open',
    priority: 'Medium',
    source: 'Inbound Form',
    lostReason: '',
    expectedCloseDate: '2026-07-01',
    companyId: 'co_1',
    companyName: 'Acme Corp',
    contactId: '',
    contactName: '',
    notes: '',
    customValues: {},
    ownerId: 'admin_1',
    ownerName: 'Admin',
    createdAt: new Date('2026-05-01T10:00:00Z'),
    updatedAt: new Date('2026-05-01T10:00:00Z'),
    ...overrides,
  };
}

const COMPANIES: Company[] = [
  {
    id: 'co_1',
    name: 'Acme Corp',
    domain: 'acme.example.com',
    industry: 'SaaS',
    size: '11-50',
    phone: '',
    city: 'Austin',
    country: 'US',
    annualRevenue: 1000000,
    accountType: 'Customer',
    notes: '',
    customValues: {},
    ownerId: 'admin_1',
    ownerName: 'Admin',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  },
];

describe('Ask Your CRM deterministic engine', () => {
  it('enforces RBAC assigned-only pre-filtering and currency isolation', () => {
    const deals: Deal[] = [
      makeDeal({ id: 'd_usd_admin', value: 20000, currencyCode: 'USD', ownerId: 'admin_1', status: 'Open' }),
      makeDeal({ id: 'd_eur_staff', value: 15000, currencyCode: 'EUR', ownerId: 'staff_1', status: 'Open' }),
    ];

    const staffRes = defaultStructuredRetrievalProvider.query({
      templateId: 'revenue_forecast',
      deals,
      contacts: [],
      companies: COMPANIES,
      activities: [],
      quotes: [],
      defaultCurrency: 'USD',
      accessContext: STAFF_CTX,
      staffVisibilityMode: 'assigned',
    });

    const staffText = JSON.stringify(staffRes);
    expect(staffText).toContain('EUR');
    expect(staffText).not.toContain('d_usd_admin');
    expect(staffText).not.toContain('20,000');

    const adminRes = defaultStructuredRetrievalProvider.query({
      templateId: 'pipeline_health',
      deals,
      contacts: [],
      companies: COMPANIES,
      activities: [],
      quotes: [],
      defaultCurrency: 'USD',
      accessContext: ADMIN_CTX,
      staffVisibilityMode: 'assigned',
    });
    const adminText = JSON.stringify(adminRes);
    expect(adminText).toContain('USD');
    expect(adminText).toContain('EUR');
  });

  it('excludes undated deals from stalled age calculations and lists them separately', () => {
    const deals: Deal[] = [
      makeDeal({
        id: 'd_old',
        status: 'Open',
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      }),
      makeDeal({
        id: 'd_undated',
        status: 'Open',
        createdAt: undefined as unknown as Date,
        updatedAt: undefined as unknown as Date,
      }),
    ];

    const res = defaultStructuredRetrievalProvider.query({
      templateId: 'stalled_deals',
      deals,
      contacts: [],
      companies: COMPANIES,
      activities: [],
      quotes: [],
      defaultCurrency: 'USD',
      accessContext: ADMIN_CTX,
      now: new Date('2026-06-01T00:00:00Z'),
    });

    expect(res.facts.some((f) => f.label.toLowerCase().includes('stalled') && f.value === '1')).toBe(true);
    expect(res.facts.some((f) => f.label.toLowerCase().includes('undated') && f.value === '1')).toBe(true);
  });
});

describe('Historical Deal Intelligence engine', () => {
  it('uses conservative sample-size tiers across 0, 1-2, 3-4, and 5+', () => {
    expect(classifySampleSize(0).tier).toBe('none');
    expect(classifySampleSize(0).label).toBe('No comparable historical deals');
    expect(classifySampleSize(1).tier).toBe('anecdotal');
    expect(classifySampleSize(2).label).toBe('Anecdotal observations only');
    expect(classifySampleSize(3).tier).toBe('preliminary');
    expect(classifySampleSize(4).label).toBe('Preliminary directional observations');
    expect(classifySampleSize(5).tier).toBe('useful');
    expect(classifySampleSize(5).label).toContain('not predictive');
  });

  it('excludes missing factors and excludes owner factor when owner has fewer than 5 closed deals', () => {
    const closedDeals: Deal[] = [
      makeDeal({ id: 'w1', status: 'Won', ownerId: 'staff_1', value: 12000 }),
      makeDeal({ id: 'w2', status: 'Won', ownerId: 'staff_1', value: 15000 }),
      makeDeal({ id: 'l1', status: 'Lost', ownerId: 'staff_1', value: 11000, lostReason: 'Budget' }),
    ];

    const result = analyzeHistoricalDealIntelligence({
      target: {
        title: 'Prospect Deal',
        pipelineId: 'pipe_sales',
        currencyCode: 'USD',
        value: 14000,
        ownerId: 'staff_1',
        // source and companyId/industry intentionally omitted
      },
      deals: closedDeals,
      companies: COMPANIES,
      defaultCurrency: 'USD',
      accessContext: ADMIN_CTX,
    });

    expect(result.sampleSize).toBe(3);
    expect(result.sampleTier).toBe('preliminary');
    expect(result.excludedFactors.some((f) => f.includes('industry'))).toBe(true);
    expect(result.excludedFactors.some((f) => f.includes('source'))).toBe(true);
    expect(result.excludedFactors.some((f) => f.includes('owner'))).toBe(true);
  });
});
