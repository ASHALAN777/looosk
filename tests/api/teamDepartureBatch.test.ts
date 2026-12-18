import { describe, expect, it, vi } from 'vitest';
import {
  buildDepartureManifest,
  executeDepartureReassignmentBatch,
} from '../../src/lib/teamDepartureBatch';
import type { Contact, Deal } from '../../src/types/crm';

const makeContact = (id: string, ownerId: string): Contact => ({
  id,
  firstName: 'Test',
  lastName: id,
  email: `${id}@example.com`,
  phone: '',
  jobTitle: '',
  companyId: '',
  companyName: '',
  lifecycleStage: 'Lead',
  leadStatus: 'New',
  leadScore: 50,
  source: 'Inbound Form',
  tags: [],
  notes: '',
  lastContactedAt: '',
  customValues: {},
  ownerId,
  ownerName: ownerId,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
});

const makeDeal = (id: string, ownerId: string, contactId: string): Deal => ({
  id,
  title: `Deal ${id}`,
  value: 5000,
  currencyCode: 'USD',
  pipelineId: 'pipe_sales',
  stage: 'Qualified',
  probability: 40,
  status: 'Open',
  priority: 'Medium',
  source: 'Inbound Form',
  lostReason: '',
  expectedCloseDate: '2026-07-01',
  companyId: '',
  companyName: '',
  contactId,
  contactName: contactId,
  notes: '',
  customValues: {},
  ownerId,
  ownerName: ownerId,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
});

describe('Team Member Departure & Safe Strict BYOS Reassignment Batch', () => {
  it('pauses safely without modifying records when BYOS storage is unavailable', async () => {
    const persist = vi.fn();
    const res = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      byosAvailable: false,
      contacts: [makeContact('c1', 'staff_old')],
      companies: [],
      deals: [makeDeal('d1', 'staff_old', 'c1')],
      activities: [],
      quotes: [],
      fileLinks: [],
      persistRecordUpdate: persist,
    });
    expect(res.state.status).toBe('paused_byos_unavailable');
    expect(res.canSafelyDeactivate).toBe(false);
    expect(persist).not.toHaveBeenCalled();
  });

  it('supports resumable checkpointing and passes all 9 integrity checks on completion', async () => {
    const contacts = [makeContact('c1', 'staff_old'), makeContact('c2', 'staff_old')];
    const deals = [makeDeal('d1', 'staff_old', 'c1')];
    const persisted: string[] = [];

    const manifest = buildDepartureManifest({
      departingUid: 'staff_old',
      contacts,
      companies: [],
      deals,
      activities: [],
      quotes: [],
      fileLinks: [],
    });
    expect(manifest.totalToReassign).toBe(3);

    // Partial run (max 1 item)
    const run1 = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      byosAvailable: true,
      contacts,
      companies: [],
      deals,
      activities: [],
      quotes: [],
      fileLinks: [],
      maxItemsPerRun: 1,
      persistRecordUpdate: async (kind, id) => {
        persisted.push(`${kind}:${id}`);
      },
    });
    expect(run1.canSafelyDeactivate).toBe(false);
    expect(run1.state.processedIds).toHaveLength(1);

    // Resume from checkpoint -> finishes remaining 2 without duplicating first
    const run2 = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      byosAvailable: true,
      resumeState: run1.state,
      contacts,
      companies: [],
      deals,
      activities: [],
      quotes: [],
      fileLinks: [],
      persistRecordUpdate: async (kind, id) => {
        persisted.push(`${kind}:${id}`);
      },
    });
    expect(run2.canSafelyDeactivate).toBe(true);
    expect(run2.state.integrity?.allPassed).toBe(true);
    expect(persisted).toHaveLength(3);
  });
});
