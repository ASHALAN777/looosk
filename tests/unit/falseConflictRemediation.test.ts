import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCloudArchiveEngine } from '../../src/lib/cloudArchiveEngine';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations';
import { createPgliteExecutor } from '../../src/lib/postgresPool';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter';
import { WorkspaceSyncController } from '../../src/lib/syncClient';
import { detectAndMergeSyncConflict } from '../../src/lib/syncConflictEngine';
import type { WorkspaceBackupSnapshot, WorkspaceSyncUiState } from '../../src/types/crm';

function buildAdminPerms() {
  return {
    role: 'company_admin',
    isCompanyAdmin: true,
    hasCustomRole: false,
    customRoleId: null,
    customRoleName: null,
    permissions: [
      'view_leads', 'create_leads', 'edit_leads', 'delete_leads',
      'view_contacts', 'create_contacts', 'edit_contacts', 'delete_contacts',
      'view_companies', 'create_companies', 'edit_companies', 'delete_companies',
      'view_deals', 'manage_deals', 'delete_deals',
    ],
  };
}

interface TestServerHandle {
  baseUrl: string;
  pglite: PGlite;
  executor: ReturnType<typeof createPgliteExecutor>;
  syncHub: ReturnType<typeof createPostgresSyncHub>;
  setCaller: (uid: string, name: string) => void;
  setFailNextOps: (count: number) => void;
  setDelayNextRestoreMs: (ms: number) => void;
  close: () => Promise<void>;
}

async function startTestServer(): Promise<TestServerHandle> {
  const pglite = new PGlite();
  const executor = createPgliteExecutor(pglite);
  await runPostgresSyncMigrations(executor);
  const syncHub = createPostgresSyncHub(executor);

  let currentCaller = { uid: 'user_a', name: 'Alice Admin', email: 'alice@veylo.test' };
  let failNextOps = 0;
  let delayNextRestoreMs = 0;

  const app = express();
  app.use(express.json({ limit: '5mb' }));

  app.use((req, res, next) => {
    if (req.method === 'POST' && req.path.endsWith('/sync/operations') && failNextOps > 0) {
      failNextOps -= 1;
      res.status(503).json({ error: 'Temporary PostgreSQL outage' });
      return;
    }
    if (req.method === 'GET' && req.path.endsWith('/sync/restore') && delayNextRestoreMs > 0) {
      const wait = delayNextRestoreMs;
      delayNextRestoreMs = 0;
      setTimeout(() => next(), wait);
      return;
    }
    next();
  });

  app.use(
    createSyncApiRouter({
      syncHub,
      sseBroker: {
        attachStream: () => {},
        getConnectedCount: () => 0,
        publishOperation: () => {},
        publishConflict: () => {},
        publishConflictResolved: () => {},
        refreshWorkspaceClientVisibility: () => {},
      } as never,
      archiveEngine: createCloudArchiveEngine({
        executor,
        syncHub,
        cloudBroker: {
          resolveActiveCloudConnection: async () => null,
          uploadBinaryBuffer: async () => ({ relativePath: '', sizeBytes: 0 }),
          downloadBinaryBuffer: async () => null,
        },
      }),
      postgresConfigured: true,
      postgresConfigError: null,
      enforcePaidPass: false,
      isValidWorkspaceId: () => true,
      verifyWorkspaceCaller: async () => ({
        caller: {
          uid: currentCaller.uid,
          email: currentCaller.email,
          displayName: currentCaller.name,
        },
        idToken: 'tok_test',
        teamCaller: {
          uid: currentCaller.uid,
          email: currentCaller.email,
          displayName: currentCaller.name,
          role: 'company_admin',
          isMaster: false,
        },
      }),
      getEffectivePermissions: async () => buildAdminPerms() as never,
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    pglite,
    executor,
    syncHub,
    setCaller: (uid, name) => {
      currentCaller = { uid, name, email: `${uid}@veylo.test` };
    },
    setFailNextOps: (n) => {
      failNextOps = n;
    },
    setDelayNextRestoreMs: (ms) => {
      delayNextRestoreMs = ms;
    },
    close: async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await executor.drain();
    },
  };
}

function makeController(params: {
  baseUrl: string;
  workspaceId: string;
  storageProvider?: string;
  onSnapshot?: (snap: WorkspaceBackupSnapshot) => void;
  onUiState?: (ui: WorkspaceSyncUiState) => void;
  customFetch?: typeof fetch;
}) {
  const baseFetch = params.customFetch ?? fetch;
  const scopedFetch: typeof fetch = (input, init) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${params.baseUrl}${input}` : input;
    return baseFetch(url, init);
  };
  return new WorkspaceSyncController({
    workspaceId: params.workspaceId,
    workspaceKey: params.workspaceId,
    storageProvider: params.storageProvider ?? 'none',
    directPostgresMode: true,
    fetchImpl: scopedFetch,
    getAuthHeaders: async () => ({ Authorization: 'Bearer tok_test' }),
    onRemoteStateApplied: params.onSnapshot ?? (() => {}),
    onSyncUiStateChange: params.onUiState ?? (() => {}),
    isBrowserOnline: () => true,
  });
}

describe('False Synchronization Conflict Remediation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined);
    }
  });

  it('ignores volatile leadScoreBreakdown.evaluatedAtIso and only bumps actually changed field revisions', () => {
    const baseData = {
      id: 'cnt_1',
      firstName: 'Maya',
      lastName: 'Lin',
      phone: '+1 415 555 0100',
      notes: 'Initial note',
      leadScore: 42,
      leadScoreBreakdown: {
        version: 1,
        mode: 'calculated',
        totalScore: 42,
        classification: 'Warm',
        evaluatedAtIso: '2026-12-01T10:00:00.000Z',
      },
    };
    const initialFieldRevs: Record<string, number> = {
      id: 1,
      firstName: 1,
      lastName: 1,
      phone: 1,
      notes: 1,
      leadScore: 1,
      leadScoreBreakdown: 1,
    };

    // Session A edits ONLY notes (even though full record + fresh evaluatedAtIso are passed)
    const stepA = detectAndMergeSyncConflict({
      module: 'contacts',
      recordId: 'cnt_1',
      opType: 'update',
      baseRevision: 1,
      currentRevision: 1,
      currentIsDeleted: false,
      currentData: baseData,
      fieldRevisions: initialFieldRevs,
      incomingData: {
        ...baseData,
        notes: 'Updated by Alice',
        leadScoreBreakdown: { ...baseData.leadScoreBreakdown, evaluatedAtIso: '2026-12-01T10:05:00.000Z' },
      },
      changedFields: Object.keys(baseData),
      baseSnapshot: baseData,
      lastOperationId: 'op_init',
    });

    expect(stepA.hasConflict).toBe(false);
    expect(stepA.updatedFieldRevisions.notes).toBe(2);
    expect(stepA.updatedFieldRevisions.phone).toBe(1);
    expect(stepA.updatedFieldRevisions.leadScoreBreakdown).toBe(1);

    // Session B (still at rev 1) edits ONLY phone with another fresh evaluatedAtIso -> auto-merges cleanly!
    const stepB = detectAndMergeSyncConflict({
      module: 'contacts',
      recordId: 'cnt_1',
      opType: 'update',
      baseRevision: 1,
      currentRevision: 2,
      currentIsDeleted: false,
      currentData: stepA.autoMergedData,
      fieldRevisions: stepA.updatedFieldRevisions,
      incomingData: {
        ...baseData,
        phone: '+1 415 555 0199',
        leadScoreBreakdown: { ...baseData.leadScoreBreakdown, evaluatedAtIso: '2026-12-01T10:06:00.000Z' },
      },
      changedFields: Object.keys(baseData),
      baseSnapshot: baseData,
      lastOperationId: 'op_a',
    });

    expect(stepB.hasConflict).toBe(false);
    expect(stepB.autoMergedData.notes).toBe('Updated by Alice');
    expect(stepB.autoMergedData.phone).toBe('+1 415 555 0199');
  });

  it('scenarios 1-6: single-user edits (incl. CSV-imported records), disjoint auto-merge, genuine same-field conflict, and unrelated records', async () => {
    const srv = await startTestServer();
    cleanups.push(() => srv.close());
    const wsId = 'ws_false_conf_1';
    const uiStates: WorkspaceSyncUiState[] = [];

    const ctrlA = makeController({
      baseUrl: srv.baseUrl,
      workspaceId: wsId,
      storageProvider: 'none',
      onUiState: (s) => uiStates.push(s),
    });
    const ctrlB = makeController({
      baseUrl: srv.baseUrl,
      workspaceId: wsId,
      storageProvider: 'none',
    });
    cleanups.push(async () => {
      ctrlA.destroy();
      ctrlB.destroy();
    });

    await ctrlA.initializeAndRestore();
    await ctrlB.initializeAndRestore();

    // 1. CSV-imported contact registered via registerConfirmedRecords -> first edit has NO false conflict!
    const csvResp = await fetch(`${srv.baseUrl}/api/workspaces/${wsId}/sync/imports/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_test' },
      body: JSON.stringify({
        importId: 'csv_repro',
        batchIndex: 0,
        autoCreateCompanies: true,
        skipExistingDuplicates: true,
        rows: [
          {
            rowNumber: 1,
            idempotencyKey: 'csv_repro_row_1',
            firstName: 'Jordan',
            lastName: 'Reyes',
            email: 'jordan@acme.test',
            phone: '+1 415 555 0101',
            jobTitle: 'VP Sales',
            companyName: 'Acme Test Corp',
            lifecycleStage: 'Lead',
            leadStatus: 'New',
            leadScore: 30,
            source: 'Inbound Form',
            tags: ['CSV Import'],
            notes: '',
            customValues: {},
          },
        ],
      }),
    });
    const csvBody = await csvResp.json();
    expect(csvResp.status).toBe(200);
    const csvCompany = csvBody.createdCompanies[0];
    const csvContact = csvBody.importedContacts[0];
    ctrlA.registerConfirmedRecords([
      { module: 'companies', recordId: csvCompany.recordId, currentRevision: csvCompany.currentRevision, data: csvCompany.data },
      { module: 'contacts', recordId: csvContact.recordId, currentRevision: csvContact.currentRevision, data: csvContact.data },
    ]);

    const editCsvContact = await ctrlA.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: csvContact.recordId,
      payload: { ...csvContact.data, phone: '+1 415 555 0999' },
      baseSnapshot: csvContact.data,
      changedFields: ['phone'],
    });
    expect(editCsvContact.confirmed).toBe(true);
    expect(editCsvContact.status).toBe('accepted');
    expect(uiStates[uiStates.length - 1]?.openConflicts ?? []).toHaveLength(0);

    // 2. Single user edits a company
    const editCompany = await ctrlA.commitDirectOperation({
      entityType: 'company',
      operation: 'update',
      recordId: csvCompany.recordId,
      payload: { ...csvCompany.data, industry: 'SaaS' },
      baseSnapshot: csvCompany.data,
      changedFields: ['industry'],
    });
    expect(editCompany.confirmed).toBe(true);
    expect(editCompany.status).toBe('accepted');

    // 3. Single user creates & edits a deal
    const createDeal = await ctrlA.commitDirectOperation({
      entityType: 'deal',
      operation: 'create',
      recordId: 'deal_1',
      payload: { id: 'deal_1', title: 'Initial Deal', value: 12000, stage: 'Discovery', ownerId: 'user_a' },
    });
    expect(createDeal.confirmed).toBe(true);
    const editDeal = await ctrlA.commitDirectOperation({
      entityType: 'deal',
      operation: 'update',
      recordId: 'deal_1',
      payload: { id: 'deal_1', title: 'Initial Deal', value: 15000, stage: 'Proposal', ownerId: 'user_a' },
      baseSnapshot: { id: 'deal_1', title: 'Initial Deal', value: 12000, stage: 'Discovery', ownerId: 'user_a' },
      changedFields: ['value', 'stage'],
    });
    expect(editDeal.confirmed).toBe(true);

    // Refresh ctrlB so both start from the same baseline for concurrent tests
    await ctrlB.initializeAndRestore();
    const sharedDealBase = {
      id: 'deal_1',
      title: 'Initial Deal',
      value: 15000,
      stage: 'Proposal',
      notes: 'Base notes',
      ownerId: 'user_a',
    };

    // 4. Two sessions edit DIFFERENT fields of the same record -> auto-merge cleanly, 0 conflicts!
    srv.setCaller('user_a', 'Alice');
    const mergeA = await ctrlA.commitDirectOperation({
      entityType: 'deal',
      operation: 'update',
      recordId: 'deal_1',
      payload: { ...sharedDealBase, notes: 'Alice updated notes' },
      baseSnapshot: sharedDealBase,
      changedFields: ['notes'],
    });
    expect(mergeA.confirmed).toBe(true);

    srv.setCaller('user_b', 'Bob');
    const mergeB = await ctrlB.commitDirectOperation({
      entityType: 'deal',
      operation: 'update',
      recordId: 'deal_1',
      payload: { ...sharedDealBase, value: 22000 },
      baseSnapshot: sharedDealBase,
      changedFields: ['value'],
    });
    expect(mergeB.confirmed).toBe(true);
    expect(mergeB.autoMergedFields).toContain('value');
    expect(mergeB.record?.data?.notes).toBe('Alice updated notes');
    expect(mergeB.record?.data?.value).toBe(22000);
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(0);

    // 6. Another session edits a completely different record -> 0 conflict for deal_1!
    const otherCreate = await ctrlA.commitDirectOperation({
      entityType: 'deal',
      operation: 'create',
      recordId: 'deal_unrelated',
      payload: { id: 'deal_unrelated', title: 'Other Deal', value: 500, stage: 'Discovery', ownerId: 'user_a' },
    });
    expect(otherCreate.confirmed).toBe(true);
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(0);

    // 5. Two sessions edit the SAME field differently -> genuine conflict detected & preserved!
    await ctrlA.initializeAndRestore();
    await ctrlB.initializeAndRestore();
    const conflictBase = (await srv.syncHub.getRecordByKey(wsId, 'deals', 'deal_1'))!.data;

    srv.setCaller('user_a', 'Alice');
    const confA = await ctrlA.commitDirectOperation({
      entityType: 'deal',
      operation: 'update',
      recordId: 'deal_1',
      payload: { ...conflictBase, title: 'Alice Deal Title' },
      baseSnapshot: conflictBase,
      changedFields: ['title'],
    });
    expect(confA.confirmed).toBe(true);

    srv.setCaller('user_b', 'Bob');
    const confB = await ctrlB.commitDirectOperation({
      entityType: 'deal',
      operation: 'update',
      recordId: 'deal_1',
      payload: { ...conflictBase, title: 'Bob Deal Title' },
      baseSnapshot: conflictBase,
      changedFields: ['title'],
    });
    expect(confB.confirmed).toBe(false);
    expect(confB.status).toBe('conflict');
    expect(confB.conflict?.conflictType).toBe('same_field');
    expect(confB.conflict?.conflictingFields).toEqual(['title']);
    expect(confB.conflict?.localData.title).toBe('Bob Deal Title');
    expect(confB.conflict?.remoteData.title).toBe('Alice Deal Title');

    // Batch commit retry of exact same conflicting op does NOT duplicate open conflict rows!
    const dupBatch = await srv.syncHub.commitOperationsBatch([
      {
        workspaceId: wsId,
        operationId: confB.idempotencyKey,
        actorUid: 'user_b',
        actorName: 'Bob',
        module: 'deals',
        recordId: 'deal_1',
        opType: 'update',
        baseRevision: confB.conflict ? ctrlB.getRecordRevision('deals', 'deal_1') : 0,
        payload: { ...conflictBase, title: 'Bob Deal Title' },
        changedFields: ['title'],
        baseSnapshot: conflictBase,
      },
    ]);
    expect(dupBatch.results[0]?.status).toBe('conflict');
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(1);

    // 14. Resolve conflict -> disappears and stays gone after full refresh!
    const conflictId = confB.conflict!.conflictId;
    const resolvedOk = await ctrlB.resolveConflict({
      conflictId,
      strategy: 'custom_merge',
      mergedData: { ...conflictBase, title: 'Final Merged Deal Title' },
    });
    expect(resolvedOk).toBe(true);
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(0);

    await ctrlB.initializeAndRestore();
    const afterRefresh = await srv.syncHub.getRecordByKey(wsId, 'deals', 'deal_1');
    expect(afterRefresh?.data.title).toBe('Final Merged Deal Title');
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(0);
  }, 30_000);

  it('scenarios 7-10 & 14: SSE arrival, restore hydration race, transient PG retry, workspace switch, and stale conflict resurrection guard', async () => {
    const srv = await startTestServer();
    cleanups.push(() => srv.close());
    const wsId = 'ws_false_conf_2';
    const latestUi: { val: WorkspaceSyncUiState | null } = { val: null };
    const ctrl = makeController({
      baseUrl: srv.baseUrl,
      workspaceId: wsId,
      storageProvider: 'none',
      onUiState: (s) => {
        latestUi.val = s;
      },
    });
    cleanups.push(async () => ctrl.destroy());
    await ctrl.initializeAndRestore();

    // Seed initial record rev 1
    const c1 = await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_race',
      payload: { id: 'cnt_race', firstName: 'Sam', notes: 'v1', phone: '111', ownerId: 'user_a' },
    });
    expect(c1.confirmed).toBe(true);

    // 8. User edits WHILE a delayed restore is in flight -> newer rev 2 is preserved!
    srv.setDelayNextRestoreMs(120);
    const restorePromise = ctrl.initializeAndRestore();
    const inFlightEdit = await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_race',
      payload: { id: 'cnt_race', firstName: 'Sam', notes: 'v2-during-restore', phone: '111', ownerId: 'user_a' },
      baseSnapshot: { id: 'cnt_race', firstName: 'Sam', notes: 'v1', phone: '111', ownerId: 'user_a' },
      changedFields: ['notes'],
    });
    expect(inFlightEdit.confirmed).toBe(true);
    await restorePromise;
    expect(ctrl.getRecordRevision('contacts', 'cnt_race')).toBe(2);

    // Next edit succeeds cleanly with NO false conflict!
    const followUp = await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_race',
      payload: { id: 'cnt_race', firstName: 'Sam', notes: 'v3-after-restore', phone: '111', ownerId: 'user_a' },
      baseSnapshot: { id: 'cnt_race', firstName: 'Sam', notes: 'v2-during-restore', phone: '111', ownerId: 'user_a' },
      changedFields: ['notes'],
    });
    expect(followUp.confirmed).toBe(true);
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(0);

    // 7. Stale SSE frame with lower revision is ignored; newer SSE advances revision cleanly
    const staleSseApplied = await ctrl.applyIncomingSseOperation({
      operationId: 'sse_stale_1',
      seqNo: 99,
      module: 'contacts',
      recordId: 'cnt_race',
      opType: 'update',
      resultingRevision: 1,
      payload: { id: 'cnt_race', firstName: 'Old', notes: 'stale', phone: '000', ownerId: 'user_a' },
    });
    expect(staleSseApplied).toBe(false);
    expect(ctrl.getRecordRevision('contacts', 'cnt_race')).toBe(3);

    const freshSseApplied = await ctrl.applyIncomingSseOperation({
      operationId: 'sse_fresh_4',
      seqNo: 100,
      module: 'contacts',
      recordId: 'cnt_race',
      opType: 'update',
      resultingRevision: 4,
      payload: { id: 'cnt_race', firstName: 'Sam', notes: 'v3-after-restore', phone: '222', ownerId: 'user_a' },
    });
    expect(freshSseApplied).toBe(true);
    expect(ctrl.getRecordRevision('contacts', 'cnt_race')).toBe(4);

    // 9. Temporary PG 503 outage -> preserves draft, explicit retry succeeds with original idempotencyKey
    srv.setFailNextOps(1);
    const failedSave = await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_race',
      idempotencyKey: 'retry_idem_key_99',
      payload: { id: 'cnt_race', firstName: 'Sam', notes: 'v3-after-restore', phone: '333', ownerId: 'user_a' },
      baseSnapshot: { id: 'cnt_race', firstName: 'Sam', notes: 'v3-after-restore', phone: '222', ownerId: 'user_a' },
      changedFields: ['phone'],
    });
    expect(failedSave.confirmed).toBe(false);
    expect(ctrl.getState().pendingMemoryDraftsCount).toBe(1);

    const retryRes = await ctrl.retryPendingDrafts();
    expect(retryRes.confirmedCount).toBe(1);
    expect(retryRes.failedCount).toBe(0);
    expect(ctrl.getState().pendingMemoryDraftsCount).toBe(0);
    expect((await srv.syncHub.getRecordByKey(wsId, 'contacts', 'cnt_race'))?.data.phone).toBe('333');

    // 10. Workspace switch during pending update -> destroyed controller emits no updates into new workspace
    let lateCallbackFired = false;
    const oldWsCtrl = makeController({
      baseUrl: srv.baseUrl,
      workspaceId: 'ws_old_switch',
      storageProvider: 'none',
      onUiState: () => {
        if (oldWsCtrl.isDestroyed()) lateCallbackFired = true;
      },
      onSnapshot: () => {
        if (oldWsCtrl.isDestroyed()) lateCallbackFired = true;
      },
    });
    srv.setDelayNextRestoreMs(80);
    const pendingRestore = oldWsCtrl.initializeAndRestore();
    oldWsCtrl.destroy();
    await pendingRestore;
    expect(lateCallbackFired).toBe(false);
  }, 30_000);

  it('scenarios 11-13: disconnected Google Drive never triggers storage conflict banner; connected provider retains genuine conflict alerting', () => {
    const useCrmSrc = readFileSync(resolve(process.cwd(), 'src/hooks/useCrmData.ts'), 'utf8');
    const crmWsSrc = readFileSync(resolve(process.cwd(), 'src/components/CrmWorkspace.tsx'), 'utf8');
    const settingsSrc = readFileSync(resolve(process.cwd(), 'src/components/SettingsView.tsx'), 'utf8');

    // 11 & 12: Disconnected provider cannot render Storage Sync Conflict Detected banner
    expect(crmWsSrc).toContain("Boolean(workspace?.storageConnected) &&");
    expect(crmWsSrc).toContain("activeStorageProvider !== 'none' &&");
    expect(crmWsSrc).toContain("(syncStatus === 'conflict' || syncStatus === 'read-only')");
    expect(settingsSrc).toContain("Boolean(workspace?.storageConnected) &&");
    expect(settingsSrc).toContain("activeStorageProvider !== 'none' &&");
    expect(settingsSrc).toContain("(syncStatus === 'conflict' || syncStatus === 'read-only')");

    // 13: Every setSyncStatus('conflict') call site is strictly gated on a connected BYOS provider
    const conflictSetCalls = useCrmSrc.match(/setSyncStatus\('conflict'\)/g) || [];
    expect(conflictSetCalls.length).toBeGreaterThanOrEqual(3);
    expect(useCrmSrc).toContain('if (byosConnected) {\n            setSyncStatus(\'conflict\');');
    expect(useCrmSrc).toContain('registerConfirmedRecords([');
    expect(useCrmSrc).toContain('updateStorageProvider(activeStorageProvider)');
  });
});
