import { describe, expect, it, vi } from 'vitest';
import {
  buildDepartureManifest,
  executeDepartureReassignmentBatch,
  reconcileDepartureCheckpoint,
  type DeparturePersistedSnapshot,
} from '../../src/lib/teamDepartureBatch';
import type { Activity, Company, Contact, CrmFileLink, Deal, Quote } from '../../src/types/crm';

const makeContact = (id: string, ownerId: string, companyId = ''): Contact => ({
  id,
  firstName: 'Test',
  lastName: id,
  email: `${id}@example.com`,
  phone: '',
  jobTitle: '',
  companyId,
  companyName: companyId ? 'Acme Corp' : '',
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

const makeCompany = (id: string, ownerId: string): Company => ({
  id,
  name: `Company ${id}`,
  domain: `${id}.example.com`,
  industry: 'SaaS',
  size: '11-50',
  annualRevenue: 250000,
  city: 'Austin',
  country: 'US',
  phone: '',
  accountType: 'Customer',
  notes: '',
  customValues: {},
  ownerId,
  ownerName: ownerId,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
});

const makeDeal = (
  id: string,
  ownerId: string,
  contactId: string,
  overrides?: Partial<Deal>
): Deal => ({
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
  ...overrides,
});

const makeActivity = (
  id: string,
  ownerId: string,
  overrides?: Partial<Activity> & { assigneeUid?: string; assigneeName?: string }
): Activity => ({
  id,
  type: 'Task',
  subject: `Activity ${id}`,
  dueDate: '2026-07-02',
  status: 'Open',
  priority: 'Medium',
  contactId: 'c1',
  contactName: 'c1',
  companyId: 'co_1',
  companyName: 'Acme Corp',
  dealId: 'd_open',
  dealTitle: 'Deal d_open',
  notes: '',
  ownerId,
  ownerName: ownerId,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
} as Activity);

const makeQuote = (
  id: string,
  ownerId: string,
  overrides?: Partial<Quote>
): Quote => ({
  id,
  number: `Q-${id}`,
  kind: 'Quote',
  title: `Quote ${id}`,
  status: 'Draft',
  contactId: 'c1',
  contactName: 'c1',
  companyId: 'co_1',
  companyName: 'Acme Corp',
  dealId: 'd_open',
  dealTitle: 'Deal d_open',
  currencyCode: 'USD',
  issueDate: '2026-01-05',
  dueDate: '2026-02-05',
  taxRate: 10,
  discount: 0,
  items: [{ id: 'li_1', description: 'License', quantity: 1, unitPrice: 1200 }],
  total: 1320,
  notes: '',
  ownerId,
  ownerName: ownerId,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

const makeAttachment = (
  id: string,
  uploadedByUid: string,
  overrides?: Partial<CrmFileLink>
): CrmFileLink => ({
  id,
  name: `${id}.pdf`,
  mimeType: 'application/pdf',
  sizeBytes: 2048,
  provider: 'google-drive',
  externalId: `gd_${id}`,
  uploadedByUid,
  uploadedByName: uploadedByUid,
  ownerId: uploadedByUid,
  ownerName: uploadedByUid,
  uploadedAt: '2026-01-02T00:00:00.000Z',
  linkedEntityType: 'deal',
  linkedEntityId: 'd_won',
  linkedEntityName: 'Deal d_won',
  ...overrides,
});

function cloneSnapshot(snap: DeparturePersistedSnapshot): DeparturePersistedSnapshot {
  return {
    contacts: snap.contacts.map((r) => ({ ...r })),
    companies: snap.companies.map((r) => ({ ...r })),
    deals: snap.deals.map((r) => ({ ...r })),
    activities: snap.activities.map((r) => ({ ...r })),
    quotes: snap.quotes.map((r) => ({ ...r })),
    fileLinks: snap.fileLinks.map((r) => ({ ...r })),
  };
}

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

  it('reassigns all record types including closed/won/lost deals, completed/assigned activities, paid quotes, and attachments with verified read-back and gated AI handover', async () => {
    const store: DeparturePersistedSnapshot = {
      contacts: [makeContact('c1', 'staff_old', 'co_1')],
      companies: [makeCompany('co_1', 'staff_old')],
      deals: [
        makeDeal('d_open', 'staff_old', 'c1', { status: 'Open', companyId: 'co_1', companyName: 'Acme Corp' }),
        makeDeal('d_won', 'staff_old', 'c1', { status: 'Won', value: 19500, companyId: 'co_1', companyName: 'Acme Corp' }),
        makeDeal('d_lost', 'staff_old', 'c1', { status: 'Lost', lostReason: 'Budget', companyId: 'co_1', companyName: 'Acme Corp' }),
      ],
      activities: [
        makeActivity('a_open', 'staff_old', { status: 'Open' }),
        makeActivity('a_done', 'staff_old', { status: 'Completed' }),
        makeActivity('a_assigned', 'admin_owner', {
          status: 'Open',
          assigneeUid: 'staff_old',
          assigneeName: 'Old Staff',
        }),
      ],
      quotes: [
        makeQuote('q_draft', 'staff_old', { status: 'Draft', total: 1320 }),
        makeQuote('q_paid', 'staff_old', { status: 'Paid', total: 8800 }),
      ],
      fileLinks: [
        makeAttachment('f_1', 'staff_old', {
          linkedEntityType: 'deal',
          linkedEntityId: 'd_won',
          linkedEntityName: 'Deal d_won',
        }),
      ],
    };

    // Attach historical createdByUid via extended record shape (matches runtime records)
    (store.deals[1] as Deal & { createdByUid?: string }).createdByUid = 'staff_old';
    (store.deals[2] as Deal & { createdByUid?: string }).createdByUid = 'staff_old';
    (store.quotes[1] as Quote & { createdByUid?: string }).createdByUid = 'staff_old';

    const initialCopy = cloneSnapshot(store);
    const verifiedBinaries: string[] = [];
    const executeAiHandover = vi.fn(async ({ batchId }: { batchId: string }) => ({
      status: 'transferred' as const,
      operationId: batchId,
      transferredCredits: 40,
      sourceRemainingAfter: 0,
      recipientRemainingAfter: 90,
    }));

    const outcome = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      batchId: 'op_dep_full_1',
      byosAvailable: true,
      requireReadbackVerification: true,
      contacts: initialCopy.contacts,
      companies: initialCopy.companies,
      deals: initialCopy.deals,
      activities: initialCopy.activities,
      quotes: initialCopy.quotes,
      fileLinks: initialCopy.fileLinks,
      persistRecordUpdate: async (kind, id, nextOwnerUid) => {
        if (kind === 'contact') {
          store.contacts = store.contacts.map((r) => (r.id === id ? { ...r, ownerId: nextOwnerUid } : r));
        } else if (kind === 'company') {
          store.companies = store.companies.map((r) => (r.id === id ? { ...r, ownerId: nextOwnerUid } : r));
        } else if (kind === 'deal') {
          store.deals = store.deals.map((r) => (r.id === id ? { ...r, ownerId: nextOwnerUid } : r));
        } else if (kind === 'activity') {
          store.activities = store.activities.map((r) => (r.id === id ? { ...r, ownerId: nextOwnerUid } : r));
        } else if (kind === 'assigned_activity') {
          store.activities = store.activities.map((r) =>
            r.id === id ? ({ ...r, assigneeUid: nextOwnerUid } as Activity) : r
          );
        } else if (kind === 'quote') {
          store.quotes = store.quotes.map((r) => (r.id === id ? { ...r, ownerId: nextOwnerUid } : r));
        } else if (kind === 'attachment') {
          store.fileLinks = store.fileLinks.map((f) =>
            f.id === id ? { ...f, ownerId: nextOwnerUid, ownerName: 'New Staff' } : f
          );
        }
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(store),
      verifyAttachmentBinary: async (fileLink) => {
        verifiedBinaries.push(fileLink.id);
        return true;
      },
      executeAiHandover,
    });

    expect(outcome.canSafelyDeactivate).toBe(true);
    expect(outcome.state.status).toBe('verified');
    expect(outcome.state.integrity?.allPassed).toBe(true);
    expect(outcome.updatedCounts).toEqual({
      contacts: 1,
      companies: 1,
      deals: 3,
      activities: 2,
      assignedActivities: 1,
      quotes: 2,
      attachments: 1,
    });
    expect(verifiedBinaries).toEqual(['f_1']);

    // Check closed/won/lost deals, paid quote, creator provenance, and attachment link preserved
    expect(store.deals.find((d) => d.id === 'd_won')).toMatchObject({
      ownerId: 'staff_new',
      status: 'Won',
      value: 19500,
      createdByUid: 'staff_old',
    });
    expect(store.deals.find((d) => d.id === 'd_lost')).toMatchObject({
      ownerId: 'staff_new',
      status: 'Lost',
      lostReason: 'Budget',
      createdByUid: 'staff_old',
    });
    expect(store.activities.find((a) => a.id === 'a_done')).toMatchObject({
      ownerId: 'staff_new',
      status: 'Completed',
    });
    expect(store.activities.find((a) => a.id === 'a_assigned')).toMatchObject({
      ownerId: 'admin_owner',
      assigneeUid: 'staff_new',
    });
    expect(store.quotes.find((q) => q.id === 'q_paid')).toMatchObject({
      ownerId: 'staff_new',
      status: 'Paid',
      total: 8800,
      createdByUid: 'staff_old',
    });
    expect(store.fileLinks[0]).toMatchObject({
      ownerId: 'staff_new',
      uploadedByUid: 'staff_old',
      uploadedByName: 'staff_old',
      linkedEntityType: 'deal',
      linkedEntityId: 'd_won',
    });

    // AI credit handover invoked once with exact stable batchId
    expect(executeAiHandover).toHaveBeenCalledTimes(1);
    expect(executeAiHandover).toHaveBeenCalledWith(
      expect.objectContaining({
        batchId: 'op_dep_full_1',
        departingUid: 'staff_old',
        replacementUid: 'staff_new',
      })
    );
    expect(outcome.state.aiHandover?.status).toBe('transferred');
  });

  it('fails closed and blocks AI handover when read-back shows silent write loss, altered financials, missing verifier, or unreadable attachment binary', async () => {
    const baseSnap = (): DeparturePersistedSnapshot => ({
      contacts: [makeContact('c1', 'staff_old', 'co_1')],
      companies: [makeCompany('co_1', 'staff_old')],
      deals: [makeDeal('d_won', 'staff_old', 'c1', { status: 'Won', value: 10000, companyId: 'co_1', companyName: 'Acme Corp' })],
      activities: [],
      quotes: [makeQuote('q_paid', 'staff_old', { status: 'Paid', total: 5000 })],
      fileLinks: [makeAttachment('f_1', 'staff_old')],
    });

    // Case A: requireReadbackVerification: true with NO verifier supplied
    const aiA = vi.fn();
    const resA = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      byosAvailable: true,
      requireReadbackVerification: true,
      ...baseSnap(),
      persistRecordUpdate: async () => undefined,
      executeAiHandover: aiA,
    });
    expect(resA.canSafelyDeactivate).toBe(false);
    expect(resA.state.integrity?.allPassed).toBe(false);
    expect(aiA).not.toHaveBeenCalled();

    // Case B: Persisted read-back still shows departing user owning d_won (silent no-op write)
    const snapB = baseSnap();
    const aiB = vi.fn();
    const resB = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      byosAvailable: true,
      requireReadbackVerification: true,
      ...cloneSnapshot(snapB),
      persistRecordUpdate: async (kind, id, nextOwnerUid) => {
        if (kind === 'contact') snapB.contacts[0].ownerId = nextOwnerUid;
        if (kind === 'company') snapB.companies[0].ownerId = nextOwnerUid;
        if (kind === 'quote') snapB.quotes[0].ownerId = nextOwnerUid;
        if (kind === 'attachment') snapB.fileLinks[0].ownerId = nextOwnerUid;
        // Intentionally drop deal update
        void id;
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(snapB),
      verifyAttachmentBinary: async () => true,
      executeAiHandover: aiB,
    });
    expect(resB.canSafelyDeactivate).toBe(false);
    expect(resB.state.integrity?.failedChecks).toContain('recordCountsMatch');
    expect(aiB).not.toHaveBeenCalled();

    // Case C: Closed deal status/value mutated during transfer
    const snapC = baseSnap();
    const aiC = vi.fn();
    const resC = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      byosAvailable: true,
      requireReadbackVerification: true,
      ...cloneSnapshot(snapC),
      persistRecordUpdate: async (kind, _id, nextOwnerUid) => {
        if (kind === 'contact') snapC.contacts[0].ownerId = nextOwnerUid;
        if (kind === 'company') snapC.companies[0].ownerId = nextOwnerUid;
        if (kind === 'deal') {
          snapC.deals[0].ownerId = nextOwnerUid;
          snapC.deals[0].value = 1; // tampered financial
        }
        if (kind === 'quote') snapC.quotes[0].ownerId = nextOwnerUid;
        if (kind === 'attachment') snapC.fileLinks[0].ownerId = nextOwnerUid;
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(snapC),
      verifyAttachmentBinary: async () => true,
      executeAiHandover: aiC,
    });
    expect(resC.canSafelyDeactivate).toBe(false);
    expect(resC.state.integrity?.failedChecks).toContain('relationshipsPreserved');
    expect(aiC).not.toHaveBeenCalled();

    // Case D: verifyPersistedSnapshot returns null (BYOS read-back unavailable)
    const aiD = vi.fn();
    const resD = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      byosAvailable: true,
      requireReadbackVerification: true,
      ...baseSnap(),
      persistRecordUpdate: async () => undefined,
      verifyPersistedSnapshot: async () => null,
      executeAiHandover: aiD,
    });
    expect(resD.canSafelyDeactivate).toBe(false);
    expect(resD.state.integrity?.allPassed).toBe(false);
    expect(aiD).not.toHaveBeenCalled();

    // Case E: Attachment binary check fails
    const snapE = baseSnap();
    const aiE = vi.fn();
    const resE = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      byosAvailable: true,
      requireReadbackVerification: true,
      ...cloneSnapshot(snapE),
      persistRecordUpdate: async (kind, _id, nextOwnerUid) => {
        if (kind === 'contact') snapE.contacts[0].ownerId = nextOwnerUid;
        if (kind === 'company') snapE.companies[0].ownerId = nextOwnerUid;
        if (kind === 'deal') snapE.deals[0].ownerId = nextOwnerUid;
        if (kind === 'quote') snapE.quotes[0].ownerId = nextOwnerUid;
        if (kind === 'attachment') snapE.fileLinks[0].ownerId = nextOwnerUid;
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(snapE),
      verifyAttachmentBinary: async () => false,
      executeAiHandover: aiE,
    });
    expect(resE.canSafelyDeactivate).toBe(false);
    expect(resE.state.integrity?.failedChecks).toContain('binaryAccessibilityVerified');
    expect(aiE).not.toHaveBeenCalled();
  });

  it('prevents duplicate record writes on repeated execution with the same resumeState', async () => {
    const store: DeparturePersistedSnapshot = {
      contacts: [makeContact('c1', 'staff_old')],
      companies: [],
      deals: [makeDeal('d1', 'staff_old', 'c1')],
      activities: [],
      quotes: [],
      fileLinks: [],
    };
    const persistCalls: string[] = [];
    const executeAi = vi.fn(async ({ batchId }: { batchId: string }) => ({
      status: 'not_applicable' as const,
      operationId: batchId,
      transferredCredits: 0,
    }));

    const first = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      batchId: 'op_idem_1',
      byosAvailable: true,
      requireReadbackVerification: true,
      ...cloneSnapshot(store),
      persistRecordUpdate: async (kind, id, nextOwnerUid) => {
        persistCalls.push(`${kind}:${id}`);
        if (kind === 'contact') store.contacts[0].ownerId = nextOwnerUid;
        if (kind === 'deal') store.deals[0].ownerId = nextOwnerUid;
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(store),
      executeAiHandover: executeAi,
    });

    expect(first.canSafelyDeactivate).toBe(true);
    expect(persistCalls).toEqual(['contact:c1', 'deal:d1']);

    // Re-running with resumeState must not re-persist already completed records
    const second = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      batchId: 'op_idem_1',
      resumeState: first.state,
      byosAvailable: true,
      requireReadbackVerification: true,
      ...cloneSnapshot(store),
      persistRecordUpdate: async (kind, id) => {
        persistCalls.push(`DUP:${kind}:${id}`);
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(store),
      executeAiHandover: executeAi,
    });

    expect(second.canSafelyDeactivate).toBe(true);
    expect(persistCalls).toEqual(['contact:c1', 'deal:d1']);
    expect(executeAi).toHaveBeenCalledTimes(2);
    expect(executeAi.mock.calls[1][0].batchId).toBe('op_idem_1');
  });

  it('reassigns both Lead-stage and standard Contacts preserving ID, lifecycleStage, companyId, notes, and attachments while verifying ownerName', async () => {
    const store: DeparturePersistedSnapshot = {
      contacts: [
        {
          ...makeContact('lead_1', 'staff_old', 'co_1'),
          lifecycleStage: 'Lead',
          notes: 'Hot inbound lead note',
        },
        {
          ...makeContact('cust_1', 'staff_old', 'co_1'),
          lifecycleStage: 'Customer',
          leadStatus: 'Qualified',
          notes: 'Renewal customer note',
        },
      ],
      companies: [makeCompany('co_1', 'staff_old')],
      deals: [],
      activities: [],
      quotes: [],
      fileLinks: [
        makeAttachment('f_lead', 'staff_old', {
          linkedEntityType: 'contact',
          linkedEntityId: 'lead_1',
          linkedEntityName: 'Test lead_1',
        }),
      ],
    };

    const res = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      replacementName: 'New Staff',
      batchId: 'op_contacts_1',
      byosAvailable: true,
      requireReadbackVerification: true,
      ...cloneSnapshot(store),
      persistRecordUpdate: async (kind, id, nextOwnerUid) => {
        if (kind === 'contact') {
          store.contacts = store.contacts.map((c) =>
            c.id === id ? { ...c, ownerId: nextOwnerUid, ownerName: 'New Staff' } : c
          );
        } else if (kind === 'company') {
          store.companies = store.companies.map((co) =>
            co.id === id ? { ...co, ownerId: nextOwnerUid, ownerName: 'New Staff' } : co
          );
        } else if (kind === 'attachment') {
          store.fileLinks = store.fileLinks.map((f) =>
            f.id === id ? { ...f, ownerId: nextOwnerUid, ownerName: 'New Staff' } : f
          );
        }
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(store),
      verifyAttachmentBinary: async () => true,
    });

    expect(res.canSafelyDeactivate).toBe(true);
    expect(res.state.integrity?.allPassed).toBe(true);
    expect(store.contacts.filter((c) => c.ownerId === 'staff_old')).toHaveLength(0);
    expect(store.contacts.find((c) => c.id === 'lead_1')).toMatchObject({
      id: 'lead_1',
      ownerId: 'staff_new',
      ownerName: 'New Staff',
      lifecycleStage: 'Lead',
      companyId: 'co_1',
      notes: 'Hot inbound lead note',
    });
    expect(store.contacts.find((c) => c.id === 'cust_1')).toMatchObject({
      id: 'cust_1',
      ownerId: 'staff_new',
      ownerName: 'New Staff',
      lifecycleStage: 'Customer',
      companyId: 'co_1',
      notes: 'Renewal customer note',
    });
    expect(store.fileLinks[0]).toMatchObject({
      ownerId: 'staff_new',
      ownerName: 'New Staff',
      uploadedByUid: 'staff_old',
      linkedEntityType: 'contact',
      linkedEntityId: 'lead_1',
    });
  });

  it('fails closed on ownerName mismatch or lifecycleStage mutation and recovers safely on retry', async () => {
    const store: DeparturePersistedSnapshot = {
      contacts: [
        { ...makeContact('lead_err', 'staff_old', 'co_1'), lifecycleStage: 'Lead' },
        { ...makeContact('cust_err', 'staff_old', 'co_1'), lifecycleStage: 'Customer' },
      ],
      companies: [makeCompany('co_1', 'staff_old')],
      deals: [],
      activities: [],
      quotes: [],
      fileLinks: [],
    };

    // Case 1: ownerName left stale after ownerId change
    const mismatchRes = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      replacementName: 'New Staff',
      batchId: 'op_name_mismatch',
      byosAvailable: true,
      requireReadbackVerification: true,
      ...cloneSnapshot(store),
      persistRecordUpdate: async (kind, id, nextOwnerUid) => {
        if (kind === 'contact') {
          store.contacts = store.contacts.map((c) =>
            c.id === id ? { ...c, ownerId: nextOwnerUid, ownerName: 'Wrong Stale Name' } : c
          );
        } else if (kind === 'company') {
          store.companies = store.companies.map((co) =>
            co.id === id ? { ...co, ownerId: nextOwnerUid, ownerName: 'New Staff' } : co
          );
        }
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(store),
    });
    expect(mismatchRes.canSafelyDeactivate).toBe(false);
    expect(mismatchRes.state.integrity?.failedChecks).toContain('recordCountsMatch');

    // Case 2: lifecycleStage mutated during Customer reassignment
    const stageStore: DeparturePersistedSnapshot = {
      contacts: [{ ...makeContact('cust_stage', 'staff_old', 'co_1'), lifecycleStage: 'Customer' }],
      companies: [makeCompany('co_1', 'staff_old')],
      deals: [],
      activities: [],
      quotes: [],
      fileLinks: [],
    };
    const stageRes = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      replacementName: 'New Staff',
      batchId: 'op_stage_mut',
      byosAvailable: true,
      requireReadbackVerification: true,
      ...cloneSnapshot(stageStore),
      persistRecordUpdate: async (kind, id, nextOwnerUid) => {
        if (kind === 'contact') {
          stageStore.contacts = stageStore.contacts.map((c) =>
            c.id === id
              ? { ...c, ownerId: nextOwnerUid, ownerName: 'New Staff', lifecycleStage: 'Lead' }
              : c
          );
        } else if (kind === 'company') {
          stageStore.companies = stageStore.companies.map((co) =>
            co.id === id ? { ...co, ownerId: nextOwnerUid, ownerName: 'New Staff' } : co
          );
        }
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(stageStore),
    });
    expect(stageRes.canSafelyDeactivate).toBe(false);
    expect(stageRes.state.integrity?.failedChecks).toContain('relationshipsPreserved');

    // Case 3: Transient persistence failure mid-batch -> retry recovers remaining records without duplicating
    const retryStore: DeparturePersistedSnapshot = {
      contacts: [makeContact('lead_r1', 'staff_old'), makeContact('lead_r2', 'staff_old')],
      companies: [],
      deals: [],
      activities: [],
      quotes: [],
      fileLinks: [],
    };
    let shouldFail = true;
    const writes: string[] = [];
    const firstAttempt = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      replacementName: 'New Staff',
      batchId: 'op_retry_1',
      byosAvailable: true,
      requireReadbackVerification: true,
      ...cloneSnapshot(retryStore),
      persistRecordUpdate: async (kind, id, nextOwnerUid) => {
        if (id === 'lead_r2' && shouldFail) {
          throw new Error('BYOS rate limit');
        }
        writes.push(`${kind}:${id}`);
        retryStore.contacts = retryStore.contacts.map((c) =>
          c.id === id ? { ...c, ownerId: nextOwnerUid, ownerName: 'New Staff' } : c
        );
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(retryStore),
    });
    expect(firstAttempt.canSafelyDeactivate).toBe(false);
    expect(firstAttempt.state.status).toBe('failed');
    expect(firstAttempt.state.processedIds).toContain('contact:lead_r1');

    // Retry from failure checkpoint after transient error clears
    shouldFail = false;
    const secondAttempt = await executeDepartureReassignmentBatch({
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      replacementName: 'New Staff',
      batchId: 'op_retry_1',
      resumeState: firstAttempt.state,
      byosAvailable: true,
      requireReadbackVerification: true,
      ...cloneSnapshot(retryStore),
      persistRecordUpdate: async (kind, id, nextOwnerUid) => {
        writes.push(`${kind}:${id}`);
        retryStore.contacts = retryStore.contacts.map((c) =>
          c.id === id ? { ...c, ownerId: nextOwnerUid, ownerName: 'New Staff' } : c
        );
      },
      verifyPersistedSnapshot: async () => cloneSnapshot(retryStore),
    });
    expect(secondAttempt.canSafelyDeactivate).toBe(true);
    expect(writes).toEqual(['contact:lead_r1', 'contact:lead_r2']);
  });

  it('reconstructs remaining departure records cross-device from live BYOS without any localStorage checkpoint', () => {
    const liveByosSnapshot: DeparturePersistedSnapshot = {
      contacts: [
        makeContact('lead_done', 'staff_new'),
        makeContact('lead_left', 'staff_old'),
      ],
      companies: [makeCompany('co_left', 'staff_old')],
      deals: [makeDeal('deal_done', 'staff_new', 'lead_done')],
      activities: [
        makeActivity('act_assigned_left', 'admin_owner', { assigneeUid: 'staff_old', assigneeName: 'Old' }),
      ],
      quotes: [],
      fileLinks: [makeAttachment('att_left', 'staff_old')],
    };

    // Device B has NO local checkpoint (localCheckpoint: null)
    const crossDevice = reconcileDepartureCheckpoint({
      operationId: 'op_cross_device_1',
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      snapshot: liveByosSnapshot,
      localCheckpoint: null,
    });
    expect(crossDevice.hasRemainingRecords).toBe(true);
    expect(crossDevice.reconciledState).toBeNull();
    expect(crossDevice.remainingManifest.ownedContacts).toEqual(['lead_left']);
    expect(crossDevice.remainingManifest.ownedCompanies).toEqual(['co_left']);
    expect(crossDevice.remainingManifest.assignedActivities).toEqual(['act_assigned_left']);
    expect(crossDevice.remainingManifest.ownedAttachments).toEqual(['att_left']);
    expect(crossDevice.remainingManifest.ownedDeals).toEqual([]);

    // Mismatched stale local checkpoint MUST be discarded
    const ignoredStale = reconcileDepartureCheckpoint({
      operationId: 'op_cross_device_1',
      workspaceId: 'ws_1',
      departingUid: 'staff_old',
      replacementUid: 'staff_new',
      snapshot: liveByosSnapshot,
      localCheckpoint: {
        batchId: 'op_DIFFERENT',
        workspaceId: 'ws_1',
        departingUid: 'staff_old',
        replacementUid: 'staff_new',
        createdAtIso: '2026-12-01T00:00:00.000Z',
        updatedAtIso: '2026-12-01T00:00:00.000Z',
        status: 'running',
        manifestHash: 'a'.repeat(64),
        totalIds: [],
        processedIds: [],
      },
    });
    expect(ignoredStale.reconciledState).toBeNull();
    expect(ignoredStale.remainingManifest.totalToReassign).toBe(4);
  });
});

