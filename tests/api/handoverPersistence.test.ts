import type { Firestore } from 'firebase-admin/firestore';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { createInMemoryAiCreditStoreForTests } from '../../src/lib/aiCredits';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';
import {
  createFirestoreHandoverStore,
  createInMemoryHandoverStoreForTests,
  HandoverPersistenceError,
} from '../../src/lib/handoverPersistence.ts';
import {
  executeDepartureReassignmentBatch,
  reconcileDepartureCheckpoint,
} from '../../src/lib/teamDepartureBatch';
import { TeamHubService } from '../../src/lib/teamHubService.ts';
import type { Contact, CrmFileLink, Deal } from '../../src/types/crm';

const CALLERS: Record<string, VerifiedCaller> = {
  'tok-admin-1': {
    uid: 'uid_admin_1',
    email: 'admin1@veytest.example',
    displayName: 'Admin One',
    emailVerified: true,
    companyId: 'ws_hp',
    role: 'company_admin',
  },
  'tok-admin-2': {
    uid: 'uid_admin_2',
    email: 'admin2@veytest.example',
    displayName: 'Admin Two',
    emailVerified: true,
    companyId: 'ws_hp',
    role: 'company_admin',
  },
  'tok-staff-a': {
    uid: 'uid_staff_a',
    email: 'staff.a@veytest.example',
    displayName: 'Departing Staff',
    emailVerified: true,
    companyId: 'ws_hp',
    role: 'company_staff',
  },
  'tok-staff-b': {
    uid: 'uid_staff_b',
    email: 'staff.b@veytest.example',
    displayName: 'Replacement Staff',
    emailVerified: true,
    companyId: 'ws_hp',
    role: 'company_staff',
  },
};

function seedTeamHub(service: TeamHubService): void {
  const state = service.getOrSeedWorkspace('ws_hp', {
    ownerId: 'uid_admin_1',
    ownerEmail: 'admin1@veytest.example',
    ownerName: 'Admin One',
    plan: 'team',
    licenseStatus: 'active',
    baseSeats: 5,
  });
  state.members.set('uid_admin_2', {
    uid: 'uid_admin_2',
    email: 'admin2@veytest.example',
    displayName: 'Admin Two',
    workspaceId: 'ws_hp',
    companyId: 'ws_hp',
    systemRole: 'company_admin',
    status: 'active',
    joinedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  state.members.set('uid_staff_a', {
    uid: 'uid_staff_a',
    email: 'staff.a@veytest.example',
    displayName: 'Departing Staff',
    workspaceId: 'ws_hp',
    companyId: 'ws_hp',
    systemRole: 'company_staff',
    status: 'active',
    joinedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  state.members.set('uid_staff_b', {
    uid: 'uid_staff_b',
    email: 'staff.b@veytest.example',
    displayName: 'Replacement Staff',
    workspaceId: 'ws_hp',
    companyId: 'ws_hp',
    systemRole: 'company_staff',
    status: 'active',
    joinedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
}

function createFakeAdminFirestoreHarness(opts: {
  mode?: 'ok' | 'reject_write' | 'timeout_write' | 'readback_mismatch';
  delayMs?: number;
} = {}) {
  const store = new Map<string, Record<string, unknown>>();
  let mode = opts.mode || 'ok';
  const makeRef = (docPath: string) => ({
    path: docPath,
    async get() {
      const data = store.get(docPath);
      if (!data) {
        return { exists: false, data: () => undefined };
      }
      if (mode === 'readback_mismatch' && docPath.includes('/members/')) {
        return {
          exists: true,
          data: () => ({ ...data, handoverOperationId: 'corrupted_mismatched_id', handoverPending: false }),
        };
      }
      return { exists: true, data: () => ({ ...data }) };
    },
  });

  const db = {
    collection(colName: string) {
      return {
        doc(docId: string) {
          const basePath = `${colName}/${docId}`;
          return {
            collection(subCol: string) {
              return {
                doc(subId: string) {
                  return makeRef(`${basePath}/${subCol}/${subId}`);
                },
                limit() {
                  return {
                    async get() {
                      const docs = Array.from(store.entries())
                        .filter(([k]) => k.startsWith(`${basePath}/${subCol}/`))
                        .map(([k, v]) => ({ id: k.split('/').pop()!, data: () => ({ ...v }) }));
                      return { docs };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      if (opts.delayMs) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
      if (mode === 'reject_write') {
        throw new Error('7 PERMISSION_DENIED: Simulated Firestore rejection');
      }
      const pendingWrites = new Map<string, Record<string, unknown>>();
      const tx = {
        async get(ref: { path: string; get: () => Promise<unknown> }) {
          return ref.get();
        },
        set(ref: { path: string }, payload: Record<string, unknown>, setOpts?: { merge?: boolean }) {
          const prev = (setOpts?.merge ? store.get(ref.path) : {}) || {};
          pendingWrites.set(ref.path, { ...prev, ...payload });
        },
      };
      const result = await fn(tx);
      for (const [k, v] of pendingWrites.entries()) {
        store.set(k, v);
      }
      return result;
    },
  };

  return {
    db: db as unknown as Firestore,
    docs: store,
    setMode(next: 'ok' | 'reject_write' | 'timeout_write' | 'readback_mismatch') {
      mode = next;
    },
  };
}

describe('Handover Persistence, Partial-Failure Saga, Idempotency & Cross-Device Recovery', () => {
  it('persists dual non-CRM Firestore docs transactionally with mandatory read-back verification', async () => {
    const fakeFs = createFakeAdminFirestoreHarness();
    const handoverStore = createFirestoreHandoverStore({ getDb: () => fakeFs.db });
    const teamHubService = new TeamHubService();
    seedTeamHub(teamHubService);

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      teamHubService,
      handoverPersistenceStore: handoverStore,
      checkWorkspaceMember: async (_ws, uid) =>
        uid === 'uid_admin_1' ? 'owner' : CALLERS[`tok-${uid.replace('uid_', '').replace('_', '-')}`] ? 'active' : 'active',
    });

    const suspRes = await request(app)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({
        operationId: 'op_tx_ok_1',
        reason: 'Employee lost laptop before departure',
        replacementUid: 'uid_staff_b',
      })
      .expect(200);

    expect(suspRes.body.stage).toBe('access_suspended');
    expect(suspRes.body.deduplicated).toBe(false);
    expect(suspRes.body.auditRecorded).toBe(true);

    const memberDoc = fakeFs.docs.get('workspaces/ws_hp/members/uid_staff_a');
    const opDoc = fakeFs.docs.get('workspaces/ws_hp/handover_operations/op_tx_ok_1');
    expect(memberDoc).toBeDefined();
    expect(opDoc).toBeDefined();
    expect(memberDoc?.status).toBe('suspended');
    expect(memberDoc?.handoverPending).toBe(true);
    expect(memberDoc?.handoverStage).toBe('access_suspended');
    expect(opDoc?.stage).toBe('access_suspended');
    expect(opDoc?.crmIntegrityPassed).toBe(false);
    // Ensure zero CRM entity keys stored in Firestore operation doc
    expect(JSON.stringify(opDoc)).not.toMatch(/firstName|lastName|dealValue|quotes|contacts/);
  });

  it('fails closed with HTTP 503 when Firestore Admin SDK is unconfigured (no test store injected)', async () => {
    const teamHubService = new TeamHubService();
    seedTeamHub(teamHubService);

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      teamHubService,
      checkWorkspaceMember: async () => 'active',
    });

    const suspRes = await request(app)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({
        operationId: 'op_unconf_1',
        reason: 'Firestore unavailable test',
        replacementUid: 'uid_staff_b',
      })
      .expect(503);

    expect(suspRes.body.code).toBe('FIRESTORE_UNAVAILABLE');
    expect(suspRes.body.recoverable).toBe(true);
    // Employee MUST NOT be marked suspended in memory when Firestore fails
    expect(teamHubService.getMemberLiveStatus('ws_hp', 'uid_staff_a')).toBe('active');
    expect(
      teamHubService.getOrSeedWorkspace('ws_hp').members.get('uid_staff_a')?.handoverPending
    ).toBeFalsy();

    const compRes = await request(app)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/complete-handover')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({
        operationId: 'op_unconf_1',
        crmIntegrityPassed: true,
        aiHandoverStatus: 'not_applicable',
        replacementUid: 'uid_staff_b',
      })
      .expect(503);

    expect(compRes.body.code).toBe('FIRESTORE_UNAVAILABLE');
    expect(teamHubService.getMemberLiveStatus('ws_hp', 'uid_staff_a')).toBe('active');
  });

  it('returns recoverable errors on write rejection (503), timeout (504), and read-back mismatch (503) without mutating member status', async () => {
    // 1. Write rejection via Firestore store
    const rejectHarness = createFakeAdminFirestoreHarness({ mode: 'reject_write' });
    const rejectStore = createFirestoreHandoverStore({ getDb: () => rejectHarness.db });
    const teamHub1 = new TeamHubService();
    seedTeamHub(teamHub1);
    const appReject = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      teamHubService: teamHub1,
      handoverPersistenceStore: rejectStore,
      checkWorkspaceMember: async () => 'active',
    });

    const rejectRes = await request(appReject)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({ operationId: 'op_rej_1', reason: 'Laptop lost', replacementUid: 'uid_staff_b' })
      .expect(503);
    expect(rejectRes.body.code).toBe('FIRESTORE_PERSISTENCE_FAILED');
    expect(teamHub1.getMemberLiveStatus('ws_hp', 'uid_staff_a')).toBe('active');

    // 2. Write timeout via Firestore store bounded timeout
    const slowHarness = createFakeAdminFirestoreHarness({ delayMs: 80 });
    const timeoutStore = createFirestoreHandoverStore({
      getDb: () => slowHarness.db,
      timeoutMs: 20,
    });
    const teamHub2 = new TeamHubService();
    seedTeamHub(teamHub2);
    const appTimeout = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      teamHubService: teamHub2,
      handoverPersistenceStore: timeoutStore,
      checkWorkspaceMember: async () => 'active',
    });

    const timeoutRes = await request(appTimeout)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({ operationId: 'op_to_1', reason: 'Laptop lost', replacementUid: 'uid_staff_b' })
      .expect(504);
    expect(timeoutRes.body.code).toBe('FIRESTORE_WRITE_TIMEOUT');
    expect(teamHub2.getMemberLiveStatus('ws_hp', 'uid_staff_a')).toBe('active');

    // 3. Metadata read-back mismatch via Firestore store
    const mismatchHarness = createFakeAdminFirestoreHarness({ mode: 'readback_mismatch' });
    const mismatchStore = createFirestoreHandoverStore({ getDb: () => mismatchHarness.db });
    const teamHub3 = new TeamHubService();
    seedTeamHub(teamHub3);
    const appMismatch = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      teamHubService: teamHub3,
      handoverPersistenceStore: mismatchStore,
      checkWorkspaceMember: async () => 'active',
    });

    const mismatchRes = await request(appMismatch)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({ operationId: 'op_mm_1', reason: 'Laptop lost', replacementUid: 'uid_staff_b' })
      .expect(503);
    expect(mismatchRes.body.code).toBe('HANDOVER_READBACK_MISMATCH');
    expect(teamHub3.getMemberLiveStatus('ws_hp', 'uid_staff_a')).toBe('active');
  });

  it('deduplicates repeated emergency-suspend & complete-handover calls, preserves operationId, and emits zero duplicate audit events', async () => {
    const handoverStore = createInMemoryHandoverStoreForTests();
    const aiCreditStore = createInMemoryAiCreditStoreForTests();
    aiCreditStore.seedWorkspace('ws_hp', 0, true, 'uid_admin_1');
    const teamHubService = new TeamHubService();
    seedTeamHub(teamHubService);

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      teamHubService,
      handoverPersistenceStore: handoverStore,
      aiCreditStore,
      checkWorkspaceMember: async () => 'active',
    });

    const firstSusp = await request(app)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({ operationId: 'op_orig_1', reason: 'Lost badge & laptop', replacementUid: 'uid_staff_b' })
      .expect(200);
    expect(firstSusp.body.deduplicated).toBe(false);
    expect(firstSusp.body.auditRecorded).toBe(true);
    expect(firstSusp.body.audit.auditEventId).toBe('aud_susp_op_orig_1');

    // Duplicate retry with SAME operationId
    const dupSuspSame = await request(app)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({ operationId: 'op_orig_1', reason: 'Retry click', replacementUid: 'uid_staff_b' })
      .expect(200);
    expect(dupSuspSame.body.deduplicated).toBe(true);
    expect(dupSuspSame.body.auditRecorded).toBe(false);
    expect(dupSuspSame.body.audit).toBeNull();
    expect(dupSuspSame.body.member.handoverOperationId).toBe('op_orig_1');

    // Second Admin session sends a NEW operationId accidentally -> server preserves existing op_orig_1!
    const dupSuspDiff = await request(app)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin-2')
      .send({ operationId: 'op_new_accidental_2', reason: 'Second device suspend', replacementUid: 'uid_staff_b' })
      .expect(200);
    expect(dupSuspDiff.body.deduplicated).toBe(true);
    expect(dupSuspDiff.body.auditRecorded).toBe(false);
    expect(dupSuspDiff.body.preservedExistingOperationId).toBe(true);
    expect(dupSuspDiff.body.member.handoverOperationId).toBe('op_orig_1');

    // Verify CRM checkpoint then complete twice
    await request(app)
      .post('/api/workspaces/ws_hp/departure-batches/crm-verified')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({
        operationId: 'op_orig_1',
        departingUid: 'uid_staff_a',
        replacementUid: 'uid_staff_b',
        manifestHash: 'deadbeefdeadbeefdeadbeefdeadbeef',
        crmIntegrityPassed: true,
      })
      .expect(200);

    const comp1 = await request(app)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/complete-handover')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({
        operationId: 'op_orig_1',
        crmIntegrityPassed: true,
        aiHandoverStatus: 'not_applicable',
        replacementUid: 'uid_staff_b',
      })
      .expect(200);
    expect(comp1.body.deduplicated).toBe(false);
    expect(comp1.body.auditRecorded).toBe(true);

    const comp2 = await request(app)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/complete-handover')
      .set('Authorization', 'Bearer tok-admin-2')
      .send({
        operationId: 'op_orig_1',
        crmIntegrityPassed: true,
        aiHandoverStatus: 'not_applicable',
        replacementUid: 'uid_staff_b',
      })
      .expect(200);
    expect(comp2.body.deduplicated).toBe(true);
    expect(comp2.body.auditRecorded).toBe(false);
    expect(comp2.body.audit).toBeNull();
  });

  it('blocks premature AI transfer before CRM verification and safely recovers across server restart, browser refresh, and second Admin device without duplicate credits', async () => {
    const handoverStore = createInMemoryHandoverStoreForTests();
    const aiCreditStore = createInMemoryAiCreditStoreForTests();
    aiCreditStore.seedWorkspace('ws_hp', 0, true, 'uid_admin_1');
    // Seed 50 allocated AI credits to departing staff_a
    await aiCreditStore.grantPurchasedAiPackWithLineage({
      workspaceId: 'ws_hp',
      purchaserUid: 'uid_admin_1',
      recipientUid: 'uid_staff_a',
      packId: 'ai_5',
      paymentId: 'pay_hp_pack_1',
      amountCents: 500,
      requestsGranted: 50,
    });

    const teamHubBeforeRestart = new TeamHubService();
    seedTeamHub(teamHubBeforeRestart);

    const app1 = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      teamHubService: teamHubBeforeRestart,
      handoverPersistenceStore: handoverStore,
      aiCreditStore,
      checkWorkspaceMember: async () => 'active',
    });

    // Simulate one-shot timeout on initial emergency-suspend -> fails 504 cleanly
    handoverStore.setFault('timeout_write', { methods: ['emergencySuspend'], oneShot: true });
    await request(app1)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({
        operationId: 'op_resume_99',
        reason: 'Lost device overnight',
        replacementUid: 'uid_staff_b',
      })
      .expect(504);

    // Retry with SAME operationId succeeds
    await request(app1)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({
        operationId: 'op_resume_99',
        reason: 'Lost device overnight',
        replacementUid: 'uid_staff_b',
      })
      .expect(200);

    // Departing staff immediately loses access while still pending
    await request(app1)
      .get('/api/ai/status')
      .set('Authorization', 'Bearer tok-staff-a')
      .set('X-Workspace-Id', 'ws_hp')
      .expect(403);

    // AI transfer MUST fail 409 while stage is still access_suspended
    const blockedAi = await request(app1)
      .post('/api/workspaces/ws_hp/departure-batches/ai-transfer')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({
        sourceUid: 'uid_staff_a',
        recipientUid: 'uid_staff_b',
        operationId: 'op_resume_99',
        crmIntegrityPassed: true,
        emergencyOverride: true,
      })
      .expect(409);
    expect(blockedAi.body.code).toBe('CRM_HANDOVER_REQUIRED');
    expect((await aiCreditStore.getPersonalWallet('uid_staff_a', 'ws_hp')).availablePaidRemaining).toBe(50);

    // ---- SIMULATE FULL SERVER RESTART & DIFFERENT ADMIN ACCOUNT / BROWSER ----
    const freshTeamHubAfterRestart = new TeamHubService();
    freshTeamHubAfterRestart.getOrSeedWorkspace('ws_hp', {
      ownerId: 'uid_admin_1',
      ownerEmail: 'admin1@veytest.example',
      ownerName: 'Admin One',
    });

    const app2 = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      teamHubService: freshTeamHubAfterRestart,
      handoverPersistenceStore: handoverStore,
      aiCreditStore,
      // Simulate auth callback still returning 'active' to prove handoverStore blocks staff_a across restart!
      checkWorkspaceMember: async () => 'active',
    });

    // Staff_a MUST remain denied across backend restart even before GET /members runs
    await request(app2)
      .get('/api/workspaces/ws_hp/team/members')
      .set('Authorization', 'Bearer tok-staff-a')
      .expect(403);
    await request(app2)
      .get('/api/ai/status')
      .set('Authorization', 'Bearer tok-staff-a')
      .set('X-Workspace-Id', 'ws_hp')
      .expect(403);

    // Admin Two opens another device/browser with ZERO localStorage -> hydrates authoritative pending state
    const membersRes = await request(app2)
      .get('/api/workspaces/ws_hp/team/members')
      .set('Authorization', 'Bearer tok-admin-2')
      .expect(200);
    const hydratedStaffA = (membersRes.body.members as Array<Record<string, unknown>>).find(
      (m) => m.uid === 'uid_staff_a'
    );
    expect(hydratedStaffA).toMatchObject({
      uid: 'uid_staff_a',
      status: 'suspended',
      handoverPending: true,
      handoverOperationId: 'op_resume_99',
      handoverStage: 'access_suspended',
      handoverReplacementUid: 'uid_staff_b',
      handoverReason: 'Lost device overnight',
    });

    // Reconstruct outstanding BYOS CRM records strictly from BYOS (localCheckpoint = null) & transfer
    const sampleContact: Contact = {
      id: 'cnt_hp_1',
      firstName: 'Jordan',
      lastName: 'Blake',
      email: 'jordan@acme.example',
      phone: '',
      jobTitle: 'VP Ops',
      companyId: 'cmp_1',
      companyName: 'Acme Corp',
      lifecycleStage: 'Lead',
      leadStatus: 'New',
      leadScore: 80,
      source: 'Referral',
      tags: [],
      notes: 'Keep me',
      lastContactedAt: '',
      customValues: {},
      ownerId: 'uid_staff_a',
      ownerName: 'Departing Staff',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    };
    const sampleDeals: Deal[] = [];
    const sampleFiles: CrmFileLink[] = [];

    const recon = reconcileDepartureCheckpoint({
      operationId: String(hydratedStaffA?.handoverOperationId),
      workspaceId: 'ws_hp',
      departingUid: 'uid_staff_a',
      replacementUid: String(hydratedStaffA?.handoverReplacementUid),
      snapshot: {
        contacts: [sampleContact],
        companies: [],
        deals: sampleDeals,
        activities: [],
        quotes: [],
        fileLinks: sampleFiles,
      },
      localCheckpoint: null,
    });
    expect(recon.hasRemainingRecords).toBe(true);
    expect(recon.remainingManifest.ownedContacts).toEqual(['cnt_hp_1']);

    const byosState = { contacts: [{ ...sampleContact }] };
    const batchRes = await executeDepartureReassignmentBatch({
      batchId: String(hydratedStaffA?.handoverOperationId),
      workspaceId: 'ws_hp',
      departingUid: 'uid_staff_a',
      replacementUid: 'uid_staff_b',
      replacementName: 'Replacement Staff',
      byosAvailable: true,
      requireReadbackVerification: true,
      contacts: byosState.contacts,
      companies: [],
      deals: [],
      activities: [],
      quotes: [],
      fileLinks: [],
      persistRecordUpdate: async (_kind, id, nextOwnerUid) => {
        const target = byosState.contacts.find((c) => c.id === id);
        if (target) {
          target.ownerId = nextOwnerUid;
          target.ownerName = 'Replacement Staff';
        }
      },
      verifyPersistedSnapshot: async () => ({
        contacts: byosState.contacts,
        companies: [],
        deals: [],
        activities: [],
        quotes: [],
        fileLinks: [],
      }),
    });
    expect(batchRes.state.integrity?.allPassed).toBe(true);

    // Admin Two records CRM verification checkpoint on app2
    const crmRes = await request(app2)
      .post('/api/workspaces/ws_hp/departure-batches/crm-verified')
      .set('Authorization', 'Bearer tok-admin-2')
      .send({
        operationId: batchRes.state.batchId,
        departingUid: 'uid_staff_a',
        replacementUid: 'uid_staff_b',
        manifestHash: batchRes.state.manifestHash,
        crmIntegrityPassed: true,
      })
      .expect(200);
    expect(crmRes.body.operation.stage).toBe('crm_verified');

    // First AI transfer transfers 50 credits & records ai_transferred
    const ai1 = await request(app2)
      .post('/api/workspaces/ws_hp/departure-batches/ai-transfer')
      .set('Authorization', 'Bearer tok-admin-2')
      .send({
        sourceUid: 'uid_staff_a',
        recipientUid: 'uid_staff_b',
        operationId: 'op_resume_99',
        crmIntegrityPassed: true,
      })
      .expect(200);
    expect(ai1.body.transferredCredits).toBe(50);
    expect(ai1.body.deduplicated).toBe(false);
    expect(ai1.body.operation.stage).toBe('ai_transferred');

    // Duplicate retry of AI transfer with same operationId -> 0 additional transfer!
    const ai2 = await request(app2)
      .post('/api/workspaces/ws_hp/departure-batches/ai-transfer')
      .set('Authorization', 'Bearer tok-admin-2')
      .send({
        sourceUid: 'uid_staff_a',
        recipientUid: 'uid_staff_b',
        operationId: 'op_resume_99',
        crmIntegrityPassed: true,
      })
      .expect(200);
    expect(ai2.body.deduplicated).toBe(true);
    expect((await aiCreditStore.getPersonalWallet('uid_staff_b', 'ws_hp')).availablePaidRemaining).toBe(50);
    expect((await aiCreditStore.getPersonalWallet('uid_staff_a', 'ws_hp')).availablePaidRemaining).toBe(0);

    // One-shot Firestore write rejection on complete-handover leaves employee NOT deactivated prematurely
    handoverStore.setFault('reject_write', { methods: ['completeHandover'], oneShot: true });
    await request(app2)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/complete-handover')
      .set('Authorization', 'Bearer tok-admin-2')
      .send({
        operationId: 'op_resume_99',
        crmIntegrityPassed: true,
        aiHandoverStatus: 'transferred',
        replacementUid: 'uid_staff_b',
      })
      .expect(503);

    expect(handoverStore.getOperationSnapshot('ws_hp', 'op_resume_99')?.stage).toBe('ai_transferred');
    expect((await handoverStore.getMember('ws_hp', 'uid_staff_a'))?.status).toBe('suspended');

    // Retry complete-handover succeeds and clears handoverPending cleanly
    const doneRes = await request(app2)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/complete-handover')
      .set('Authorization', 'Bearer tok-admin-2')
      .send({
        operationId: 'op_resume_99',
        crmIntegrityPassed: true,
        aiHandoverStatus: 'transferred',
        replacementUid: 'uid_staff_b',
      })
      .expect(200);

    expect(doneRes.body.member.status).toBe('revoked');
    expect(doneRes.body.member.handoverPending).toBe(false);
    expect(doneRes.body.operation.stage).toBe('completed');
    expect(doneRes.body.auditRecorded).toBe(true);
  });

  it('rejects complete-handover if departing employee still holds eligible un-transferred AI credits', async () => {
    const handoverStore = createInMemoryHandoverStoreForTests();
    const aiCreditStore = createInMemoryAiCreditStoreForTests();
    aiCreditStore.seedWorkspace('ws_hp', 0, true, 'uid_admin_1');
    await aiCreditStore.grantPurchasedAiPackWithLineage({
      workspaceId: 'ws_hp',
      purchaserUid: 'uid_admin_1',
      recipientUid: 'uid_staff_a',
      packId: 'ai_5',
      paymentId: 'pay_hp_block_1',
      amountCents: 500,
      requestsGranted: 25,
    });

    const teamHubService = new TeamHubService();
    seedTeamHub(teamHubService);

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      teamHubService,
      handoverPersistenceStore: handoverStore,
      aiCreditStore,
      checkWorkspaceMember: async () => 'active',
    });

    await request(app)
      .post('/api/workspaces/ws_hp/departure-batches/crm-verified')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({
        operationId: 'op_ai_pending_1',
        departingUid: 'uid_staff_a',
        replacementUid: 'uid_staff_b',
        manifestHash: 'abcdabcdabcdabcd',
        crmIntegrityPassed: true,
      })
      .expect(200);

    const res = await request(app)
      .post('/api/workspaces/ws_hp/team/members/uid_staff_a/complete-handover')
      .set('Authorization', 'Bearer tok-admin-1')
      .send({
        operationId: 'op_ai_pending_1',
        crmIntegrityPassed: true,
        aiHandoverStatus: 'not_applicable',
        replacementUid: 'uid_staff_b',
      })
      .expect(409);

    expect(res.body.code).toBe('HANDOVER_INCOMPLETE');
    expect(res.body.error).toMatch(/25 eligible AI credits/i);
  });

  it('surfaces HandoverPersistenceError prototype safely', () => {
    const err = new HandoverPersistenceError(504, 'FIRESTORE_WRITE_TIMEOUT', 'Timed out', true);
    expect(err instanceof HandoverPersistenceError).toBe(true);
    expect(err.name).toBe('HandoverPersistenceError');
    expect(err.recoverable).toBe(true);
  });
});
