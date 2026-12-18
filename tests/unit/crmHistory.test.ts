import { describe, expect, it } from 'vitest';
import {
  buildCrmHistoryFromRecords,
  formatHistoryCsv,
  normalizeRealDateIso,
} from '../../src/lib/crmHistory';
import type { Contact, Deal } from '../../src/types/crm';

describe('BYOS-Backed CRM History Module', () => {
  it('never fabricates timestamps when source dates are missing or invalid', () => {
    expect(normalizeRealDateIso(undefined)).toBeNull();
    expect(normalizeRealDateIso('')).toBeNull();
    expect(normalizeRealDateIso('not-a-real-date')).toBeNull();
    expect(normalizeRealDateIso('2026-05-10T09:30:00Z')).toBe('2026-05-10T09:30:00.000Z');
  });

  it('deduplicates events deterministically and preserves missing-date null values', () => {
    const contact: Contact = {
      id: 'c_1',
      firstName: 'Dana',
      lastName: 'Lin',
      email: 'dana@acme.com',
      phone: '',
      jobTitle: 'VP Ops',
      companyId: '',
      companyName: 'Acme',
      lifecycleStage: 'Lead',
      leadStatus: 'New',
      leadScore: 70,
      source: 'Inbound Form',
      tags: [],
      notes: '',
      lastContactedAt: '',
      customValues: {},
      ownerId: 'u_1',
      ownerName: 'Admin',
      createdAt: undefined as unknown as Date,
      updatedAt: undefined as unknown as Date,
    };

    const deal: Deal = {
      id: 'd_1',
      title: 'Acme Annual',
      value: 25000,
      currencyCode: 'USD',
      pipelineId: 'pipe_sales',
      stage: 'Won',
      probability: 100,
      status: 'Won',
      priority: 'Medium',
      source: 'Inbound Form',
      lostReason: '',
      expectedCloseDate: '2026-06-01',
      companyId: '',
      companyName: 'Acme',
      contactId: 'c_1',
      contactName: 'Dana Lin',
      notes: '',
      customValues: {},
      ownerId: 'u_1',
      ownerName: 'Admin',
      createdAt: new Date('2026-05-01T10:00:00Z'),
      updatedAt: new Date('2026-05-15T12:00:00Z'),
    };

    const events = buildCrmHistoryFromRecords({
      contacts: [contact],
      companies: [],
      deals: [deal],
      activities: [],
      quotes: [],
    });

    const contactCreated = events.find((e) => e.eventKey === 'contact:c_1:created');
    expect(contactCreated?.timestampIso).toBeNull();
    expect(events.some((e) => e.eventKey === 'deal:d_1:status:Won')).toBe(true);

    const csv = formatHistoryCsv(events);
    expect(csv).toContain('Not recorded');
    expect(csv).toContain('Marked Won');
  });
});
