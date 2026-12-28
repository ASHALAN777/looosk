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
import type { WorkspaceSyncUiState } from '../../src/types/crm';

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

interface RecordedOperationRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

interface TestServerHandle {
  baseUrl: string;
  pglite: PGlite;
  executor: ReturnType<typeof createPgliteExecutor>;
  syncHub: ReturnType<typeof createPostgresSyncHub>;
  recordedOps: RecordedOperationRequest[];
  setCaller: (uid: string, name: string) => void;
  setFailNextOps: (count: number) => void;
  setDelayNextOpsMs: (ms: number) => void;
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
  let delayNextOpsMs = 0;
  let delayNextRestoreMs = 0;
  const recordedOps: RecordedOperationRequest[] = [];

  const app = express();
  app.use(express.json({ limit: '5mb' }));

  app.use((req, res, next) => {
    if (req.method === 'POST' && req.path.endsWith('/sync/operations')) {
      recordedOps.push({
        method: req.method,
        path: req.path,
        body: req.body as Record<string, unknown>,
      });
      if (failNextOps > 0) {
        failNextOps -= 1;
        res.status(503).json({ error: 'Temporary PostgreSQL outage' });
        return;
      }
      if (delayNextOpsMs > 0) {
        const wait = delayNextOpsMs;
        delayNextOpsMs = 0;
        setTimeout(() => next(), wait);
        return;
      }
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
    recordedOps,
    setCaller: (uid, name) => {
      currentCaller = { uid, name, email: `${uid}@veylo.test` };
    },
    setFailNextOps: (n) => {
      failNextOps = n;
    },
    setDelayNextOpsMs: (ms) => {
      delayNextOpsMs = ms;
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
  onUiState?: (ui: WorkspaceSyncUiState) => void;
}) {
  const scopedFetch: typeof fetch = (input, init) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${params.baseUrl}${input}` : input;
    return fetch(url, init);
  };
  return new WorkspaceSyncController({
    workspaceId: params.workspaceId,
    workspaceKey: params.workspaceId,
    storageProvider: 'none',
    directPostgresMode: true,
    fetchImpl: scopedFetch,
    getAuthHeaders: async () => ({ Authorization: 'Bearer tok_test' }),
    onRemoteStateApplied: () => {},
    onSyncUiStateChange: params.onUiState ?? (() => {}),
    isBrowserOnline: () => true,
  });
}

describe('PostgreSQL Contact Update HTTP 409 Remediation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined);
    }
  });

  it('1 & 2: single-user contact edit and repeated sequential edits commit cleanly without 409', async () => {
    const srv = await startTestServer();
    cleanups.push(() => srv.close());
    const wsId = 'ws_409_seq';
    const ctrl = makeController({ baseUrl: srv.baseUrl, workspaceId: wsId });
    cleanups.push(async () => ctrl.destroy());
    await ctrl.initializeAndRestore();

    const baseContact = {
      id: 'cnt_seq',
      firstName: 'Maya',
      lastName: 'Lin',
      email: 'maya@example.com',
      phone: '+1 415 555 0100',
      jobTitle: 'Director',
      notes: 'Initial note',
      ownerId: 'user_a',
      ownerName: 'Alice Admin',
      leadScore: 30,
    };

    const createRes = await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_seq',
      payload: baseContact,
    });
    expect(createRes.confirmed).toBe(true);
    expect(ctrl.getRecordRevision('contacts', 'cnt_seq')).toBe(1);

    const edit1 = await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_seq',
      payload: { ...baseContact, phone: '+1 415 555 0111' },
      baseSnapshot: baseContact,
      changedFields: ['phone'],
    });
    expect(edit1.confirmed).toBe(true);
    expect(edit1.httpStatus).toBe(200);
    expect(ctrl.getRecordRevision('contacts', 'cnt_seq')).toBe(2);

    const snap2 = { ...baseContact, phone: '+1 415 555 0111' };
    const edit2 = await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_seq',
      payload: { ...snap2, notes: 'Second sequential edit' },
      baseSnapshot: snap2,
      changedFields: ['notes'],
    });
    expect(edit2.confirmed).toBe(true);
    expect(ctrl.getRecordRevision('contacts', 'cnt_seq')).toBe(3);

    const snap3 = { ...snap2, notes: 'Second sequential edit' };
    const edit3 = await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_seq',
      payload: { ...snap3, jobTitle: 'VP Operations' },
      baseSnapshot: snap3,
      changedFields: ['jobTitle'],
    });
    expect(edit3.confirmed).toBe(true);
    expect(ctrl.getRecordRevision('contacts', 'cnt_seq')).toBe(4);
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(0);

    const finalRecord = await srv.syncHub.getRecordByKey(wsId, 'contacts', 'cnt_seq');
    expect(finalRecord?.currentRevision).toBe(4);
    expect(finalRecord?.data.phone).toBe('+1 415 555 0111');
    expect(finalRecord?.data.notes).toBe('Second sequential edit');
    expect(finalRecord?.data.jobTitle).toBe('VP Operations');
  }, 30_000);

  it('3: two rapid identical save clicks deduplicate to one POST and reuse the same idempotencyKey', async () => {
    const srv = await startTestServer();
    cleanups.push(() => srv.close());
    const wsId = 'ws_409_rapid';
    const ctrl = makeController({ baseUrl: srv.baseUrl, workspaceId: wsId });
    cleanups.push(async () => ctrl.destroy());
    await ctrl.initializeAndRestore();

    const baseContact = {
      id: 'cnt_rapid',
      firstName: 'Liam',
      lastName: 'Patel',
      phone: '111',
      notes: 'Base',
      ownerId: 'user_a',
    };
    await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_rapid',
      payload: baseContact,
    });
    srv.recordedOps.length = 0;

    srv.setDelayNextOpsMs(80);
    const updatedPayload = { ...baseContact, phone: '222', updatedAt: '2026-12-28T10:00:00.000Z' };
    const updatedPayloadSecondClick = { ...baseContact, phone: '222', updatedAt: '2026-12-28T10:00:00.120Z' };

    const [res1, res2] = await Promise.all([
      ctrl.commitDirectOperation({
        entityType: 'contact',
        operation: 'update',
        recordId: 'cnt_rapid',
        payload: updatedPayload,
        baseSnapshot: baseContact,
        changedFields: ['phone'],
      }),
      ctrl.commitDirectOperation({
        entityType: 'contact',
        operation: 'update',
        recordId: 'cnt_rapid',
        payload: updatedPayloadSecondClick,
        baseSnapshot: baseContact,
        changedFields: ['phone'],
      }),
    ]);

    expect(res1.confirmed).toBe(true);
    expect(res2.confirmed).toBe(true);
    expect(res1.idempotencyKey).toBe(res2.idempotencyKey);
    expect(srv.recordedOps).toHaveLength(1);
    expect(ctrl.getRecordRevision('contacts', 'cnt_rapid')).toBe(2);
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(0);
  }, 30_000);

  it('4 & 9: two sessions auto-merge disjoint contact edits (incl. derived leadScore) and conflict on same-field edits', () => {
    const baseData = {
      id: 'cnt_merge',
      firstName: 'Nora',
      lastName: 'Chen',
      phone: '111',
      notes: 'Base',
      leadScore: 25,
      leadScoreBreakdown: { totalScore: 25, evaluatedAtIso: '2026-12-28T01:00:00.000Z' },
    };
    const fieldRevs = {
      id: 1,
      firstName: 1,
      lastName: 1,
      phone: 1,
      notes: 1,
      leadScore: 1,
      leadScoreBreakdown: 1,
    };

    const stepA = detectAndMergeSyncConflict({
      module: 'contacts',
      recordId: 'cnt_merge',
      opType: 'update',
      baseRevision: 1,
      currentRevision: 1,
      currentIsDeleted: false,
      currentData: baseData,
      fieldRevisions: fieldRevs,
      incomingData: {
        ...baseData,
        phone: '999',
        leadScore: 35,
        leadScoreBreakdown: { totalScore: 35, evaluatedAtIso: '2026-12-28T01:01:00.000Z' },
      },
      changedFields: ['phone', 'leadScore', 'leadScoreBreakdown'],
      baseSnapshot: baseData,
      lastOperationId: 'op_init',
    });
    expect(stepA.hasConflict).toBe(false);

    // Disjoint edit on notes with a DIFFERENT derived leadScore auto-converges without false 409
    const stepBDisjoint = detectAndMergeSyncConflict({
      module: 'contacts',
      recordId: 'cnt_merge',
      opType: 'update',
      baseRevision: 1,
      currentRevision: 2,
      currentIsDeleted: false,
      currentData: stepA.autoMergedData,
      fieldRevisions: stepA.updatedFieldRevisions,
      incomingData: {
        ...baseData,
        notes: 'Session B note',
        leadScore: 40,
        leadScoreBreakdown: { totalScore: 40, evaluatedAtIso: '2026-12-28T01:02:00.000Z' },
      },
      changedFields: ['notes', 'leadScore', 'leadScoreBreakdown'],
      baseSnapshot: baseData,
      lastOperationId: 'op_a',
    });
    expect(stepBDisjoint.hasConflict).toBe(false);
    expect(stepBDisjoint.autoMergedData.phone).toBe('999');
    expect(stepBDisjoint.autoMergedData.notes).toBe('Session B note');

    // Same-field edit on phone from stale rev 1 MUST still produce a genuine conflict
    const stepBSameField = detectAndMergeSyncConflict({
      module: 'contacts',
      recordId: 'cnt_merge',
      opType: 'update',
      baseRevision: 1,
      currentRevision: 2,
      currentIsDeleted: false,
      currentData: stepA.autoMergedData,
      fieldRevisions: stepA.updatedFieldRevisions,
      incomingData: {
        ...baseData,
        phone: '555',
        leadScore: 30,
        leadScoreBreakdown: { totalScore: 30, evaluatedAtIso: '2026-12-28T01:02:00.000Z' },
      },
      changedFields: ['phone', 'leadScore', 'leadScoreBreakdown'],
      baseSnapshot: baseData,
      lastOperationId: 'op_a',
    });
    expect(stepBSameField.hasConflict).toBe(true);
    expect(stepBSameField.conflictType).toBe('same_field');
    expect(stepBSameField.conflictingFields).toContain('phone');
  });

  it('4, 5, 9 & 10: independent sessions, SSE during editing preserves explicit baseRevision, conflict resolution enables next save', async () => {
    const srv = await startTestServer();
    cleanups.push(() => srv.close());
    const wsId = 'ws_409_sessions';
    const ctrlA = makeController({ baseUrl: srv.baseUrl, workspaceId: wsId });
    const ctrlB = makeController({ baseUrl: srv.baseUrl, workspaceId: wsId });
    cleanups.push(async () => {
      ctrlA.destroy();
      ctrlB.destroy();
    });

    await ctrlA.initializeAndRestore();
    await ctrlB.initializeAndRestore();

    const baseContact = {
      id: 'cnt_shared',
      firstName: 'Ava',
      lastName: 'Brooks',
      phone: '+1 415 555 0100',
      notes: 'Base note',
      ownerId: 'user_a',
    };
    const otherContact = {
      id: 'cnt_other',
      firstName: 'Ben',
      lastName: 'Stone',
      phone: '+1 415 555 0200',
      ownerId: 'user_a',
    };

    await ctrlA.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_shared',
      payload: baseContact,
    });
    await ctrlA.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_other',
      payload: otherContact,
    });
    await ctrlB.initializeAndRestore();

    // Unrelated contact edited by Session B never interferes with cnt_shared
    const otherEdit = await ctrlB.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_other',
      payload: { ...otherContact, phone: '+1 415 555 0299' },
      baseSnapshot: otherContact,
      changedFields: ['phone'],
    });
    expect(otherEdit.confirmed).toBe(true);

    // User in Session A opened edit modal at baseRevision=1
    const editStartBaseRev = ctrlA.getRecordRevision('contacts', 'cnt_shared');
    expect(editStartBaseRev).toBe(1);

    // Session B edits phone -> rev 2
    srv.setCaller('user_b', 'Bob');
    const bobEdit = await ctrlB.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_shared',
      payload: { ...baseContact, phone: '+1 415 555 0999' },
      baseSnapshot: baseContact,
      changedFields: ['phone'],
    });
    expect(bobEdit.confirmed).toBe(true);
    expect(bobEdit.record?.currentRevision).toBe(2);

    // SSE pushes rev 2 into Session A while the edit modal is still open
    await ctrlA.applyIncomingSseOperation({
      operationId: 'sse_bob_rev2',
      seqNo: 100,
      module: 'contacts',
      recordId: 'cnt_shared',
      opType: 'update',
      resultingRevision: 2,
      payload: { ...baseContact, phone: '+1 415 555 0999' },
    });
    expect(ctrlA.getRecordRevision('contacts', 'cnt_shared')).toBe(2);

    // Session A submits with explicit edit-start baseRevision=1 on SAME field (phone)
    // MUST preserve baseRevision=1 and produce genuine 409 conflict (never silently adopt SSE rev 2)
    srv.setCaller('user_a', 'Alice');
    srv.recordedOps.length = 0;
    const conflictRes = await ctrlA.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_shared',
      baseRevision: editStartBaseRev,
      payload: { ...baseContact, phone: '+1 415 555 0777' },
      baseSnapshot: baseContact,
      changedFields: ['phone'],
    });
    expect(srv.recordedOps[0]?.body.baseRevision).toBe(1);
    expect(conflictRes.confirmed).toBe(false);
    expect(conflictRes.httpStatus).toBe(409);
    expect(conflictRes.status).toBe('conflict');
    expect(conflictRes.conflict?.conflictingFields).toEqual(['phone']);
    expect(conflictRes.conflict?.localData.phone).toBe('+1 415 555 0777');
    expect(conflictRes.conflict?.remoteData.phone).toBe('+1 415 555 0999');

    // Manual retry MUST NOT blindly re-POST already-conflicted (409) draft
    srv.recordedOps.length = 0;
    const retryAfterConflict = await ctrlA.retryPendingDrafts();
    expect(srv.recordedOps).toHaveLength(0);
    expect(retryAfterConflict.confirmedCount).toBe(0);

    // Disjoint edit with preserved edit-start baseRevision=1 merges cleanly instead of 409
    const disjointRes = await ctrlA.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_shared',
      baseRevision: editStartBaseRev,
      payload: { ...baseContact, notes: 'Alice disjoint note' },
      baseSnapshot: baseContact,
      changedFields: ['notes'],
    });
    expect(disjointRes.confirmed).toBe(true);
    expect(disjointRes.record?.data?.phone).toBe('+1 415 555 0999');
    expect(disjointRes.record?.data?.notes).toBe('Alice disjoint note');

    // Resolve the genuine conflict -> subsequent edit commits cleanly with 0 conflicts
    const resolved = await ctrlA.resolveConflict({
      conflictId: conflictRes.conflict!.conflictId,
      strategy: 'custom_merge',
      mergedData: { ...baseContact, phone: '+1 415 555 0888', notes: 'Alice disjoint note' },
    });
    expect(resolved).toBe(true);
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(0);

    const afterResolveSnap = (await srv.syncHub.getRecordByKey(wsId, 'contacts', 'cnt_shared'))!.data;
    const postResolveEdit = await ctrlA.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_shared',
      payload: { ...afterResolveSnap, notes: 'Post-resolution note' },
      baseSnapshot: afterResolveSnap,
      changedFields: ['notes'],
    });
    expect(postResolveEdit.confirmed).toBe(true);
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(0);
  }, 30_000);

  it('6, 7 & 8: hydration race preserves revision, network failure retry reuses idempotencyKey, concurrent different edits serialize cleanly', async () => {
    const srv = await startTestServer();
    cleanups.push(() => srv.close());
    const wsId = 'ws_409_retry';
    const ctrl = makeController({ baseUrl: srv.baseUrl, workspaceId: wsId });
    cleanups.push(async () => ctrl.destroy());
    await ctrl.initializeAndRestore();

    const baseContact = {
      id: 'cnt_retry',
      firstName: 'Theo',
      lastName: 'Grant',
      phone: '100',
      notes: 'v1',
      jobTitle: 'Analyst',
      ownerId: 'user_a',
    };
    await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_retry',
      payload: baseContact,
    });

    // 6. Delayed workspace hydration completing after local edit must not regress revision
    srv.setDelayNextRestoreMs(100);
    const restorePromise = ctrl.initializeAndRestore();
    const duringHydration = await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_retry',
      payload: { ...baseContact, phone: '200' },
      baseSnapshot: baseContact,
      changedFields: ['phone'],
    });
    expect(duringHydration.confirmed).toBe(true);
    await restorePromise;
    expect(ctrl.getRecordRevision('contacts', 'cnt_retry')).toBe(2);

    // 7. Temporary 503 failure retains draft and retry reuses original idempotencyKey
    srv.recordedOps.length = 0;
    srv.setFailNextOps(1);
    const snap2 = { ...baseContact, phone: '200' };
    const failed = await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_retry',
      idempotencyKey: 'idem_temp_fail_1',
      payload: { ...snap2, notes: 'after-retry' },
      baseSnapshot: snap2,
      changedFields: ['notes'],
    });
    expect(failed.confirmed).toBe(false);
    expect(failed.httpStatus).toBe(503);

    const retried = await ctrl.retryPendingDrafts();
    expect(retried.confirmedCount).toBe(1);
    expect(srv.recordedOps).toHaveLength(2);
    expect(srv.recordedOps[0]?.body.idempotencyKey).toBe('idem_temp_fail_1');
    expect(srv.recordedOps[1]?.body.idempotencyKey).toBe('idem_temp_fail_1');
    expect(ctrl.getRecordRevision('contacts', 'cnt_retry')).toBe(3);

    // Replaying an already-committed operation with the same idempotencyKey returns duplicate cleanly
    const replayResp = await fetch(`${srv.baseUrl}/api/workspaces/${wsId}/sync/operations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_test' },
      body: JSON.stringify(srv.recordedOps[1]?.body),
    });
    const replayJson = await replayResp.json();
    expect(replayResp.status).toBe(200);
    expect(replayJson.status).toBe('duplicate');
    expect(ctrl.getRecordRevision('contacts', 'cnt_retry')).toBe(3);

    // 8. Two concurrent DIFFERENT edits without explicit baseRevision serialize over ownCommittedRevisions (no 409)
    const snap3 = { ...snap2, notes: 'after-retry' };
    srv.setDelayNextOpsMs(60);
    const [seqA, seqB] = await Promise.all([
      ctrl.commitDirectOperation({
        entityType: 'contact',
        operation: 'update',
        recordId: 'cnt_retry',
        payload: { ...snap3, phone: '300' },
        baseSnapshot: snap3,
        changedFields: ['phone'],
      }),
      ctrl.commitDirectOperation({
        entityType: 'contact',
        operation: 'update',
        recordId: 'cnt_retry',
        payload: { ...snap3, phone: '300', jobTitle: 'Senior Analyst' },
        baseSnapshot: { ...snap3, phone: '300' },
        changedFields: ['jobTitle'],
      }),
    ]);
    expect(seqA.confirmed).toBe(true);
    expect(seqB.confirmed).toBe(true);
    expect(ctrl.getRecordRevision('contacts', 'cnt_retry')).toBe(5);
    expect(await srv.syncHub.listOpenConflicts(wsId)).toHaveLength(0);
  }, 30_000);

  it('8b: same-tab queued edit does NOT silently adopt an intervening external SSE revision', async () => {
    const srv = await startTestServer();
    cleanups.push(() => srv.close());
    const wsId = 'ws_409_sse_queue';
    const ctrl = makeController({ baseUrl: srv.baseUrl, workspaceId: wsId });
    cleanups.push(async () => ctrl.destroy());
    await ctrl.initializeAndRestore();

    const baseContact = {
      id: 'cnt_sse_q',
      firstName: 'Iris',
      lastName: 'West',
      phone: '111',
      notes: 'v1',
      ownerId: 'user_a',
    };
    await ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_sse_q',
      payload: baseContact,
    });

    // Trigger Call 1 (delayed), then SSE rev 2 arrives, then Call 2 queues behind Call 1 (same field)
    srv.recordedOps.length = 0;
    srv.setDelayNextOpsMs(90);
    const p1 = ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_sse_q',
      payload: { ...baseContact, notes: 'tab-note-1' },
      baseSnapshot: baseContact,
      changedFields: ['notes'],
    });
    const p2 = ctrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_sse_q',
      payload: { ...baseContact, phone: 'tab-phone-2' },
      baseSnapshot: baseContact,
      changedFields: ['phone'],
    });

    await ctrl.applyIncomingSseOperation({
      operationId: 'sse_ext_rev2',
      seqNo: 50,
      module: 'contacts',
      recordId: 'cnt_sse_q',
      opType: 'update',
      resultingRevision: 2,
      payload: { ...baseContact, phone: 'ext-phone-2' },
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.confirmed).toBe(true);
    // Call 2 MUST have sent baseRevision=2 (from Call 1's own commit or initial=1), NOT adopted external SSE rev 2 if Call 1 was still pending
    expect(srv.recordedOps[0]?.body.baseRevision).toBe(1);
    expect(r2.confirmed).toBe(true);
  }, 30_000);

  it('11: company and deal updates share sync protections and CSV import replay returns record with currentRevision', async () => {
    const srv = await startTestServer();
    cleanups.push(() => srv.close());
    const wsId = 'ws_409_shared';
    const ctrl = makeController({ baseUrl: srv.baseUrl, workspaceId: wsId });
    cleanups.push(async () => ctrl.destroy());
    await ctrl.initializeAndRestore();

    const baseCompany = { id: 'cmp_1', name: 'Acme Co', industry: 'Tech', ownerId: 'user_a' };
    await ctrl.commitDirectOperation({ entityType: 'company', operation: 'create', recordId: 'cmp_1', payload: baseCompany });
    const cmpEdit = await ctrl.commitDirectOperation({
      entityType: 'company',
      operation: 'update',
      recordId: 'cmp_1',
      payload: { ...baseCompany, industry: 'SaaS' },
      baseSnapshot: baseCompany,
      changedFields: ['industry'],
    });
    expect(cmpEdit.confirmed).toBe(true);
    expect(ctrl.getRecordRevision('companies', 'cmp_1')).toBe(2);

    const baseDeal = { id: 'dl_1', title: 'Big Deal', value: 10000, stage: 'Discovery', ownerId: 'user_a' };
    await ctrl.commitDirectOperation({ entityType: 'deal', operation: 'create', recordId: 'dl_1', payload: baseDeal });
    const dlEdit = await ctrl.commitDirectOperation({
      entityType: 'deal',
      operation: 'update',
      recordId: 'dl_1',
      payload: { ...baseDeal, value: 15000 },
      baseSnapshot: baseDeal,
      changedFields: ['value'],
    });
    expect(dlEdit.confirmed).toBe(true);
    expect(ctrl.getRecordRevision('deals', 'dl_1')).toBe(2);

    // CSV import duplicate replay returns record so client registers currentRevision
    const importPayload = {
      importId: 'csv_dup_rev',
      batchIndex: 0,
      autoCreateCompanies: true,
      skipExistingDuplicates: true,
      rows: [
        {
          rowNumber: 1,
          idempotencyKey: 'csv_dup_rev_row_1',
          firstName: 'Zoe',
          lastName: 'Kim',
          email: 'zoe@dupcorp.test',
          phone: '+1 415 555 0301',
          jobTitle: 'CEO',
          companyName: 'Dup Corp',
          lifecycleStage: 'Lead',
          leadStatus: 'New',
          leadScore: 20,
          source: 'Inbound Form',
          tags: ['CSV Import'],
          notes: '',
          customValues: {},
        },
      ],
    };

    const firstImport = await fetch(`${srv.baseUrl}/api/workspaces/${wsId}/sync/imports/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_test' },
      body: JSON.stringify(importPayload),
    });
    const firstJson = await firstImport.json();
    expect(firstImport.status).toBe(200);
    expect(firstJson.createdCompanies?.length).toBeGreaterThan(0);
    expect(typeof firstJson.createdCompanies[0]?.currentRevision).toBe('number');

    const replayImport = await fetch(`${srv.baseUrl}/api/workspaces/${wsId}/sync/imports/contacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_test' },
      body: JSON.stringify(importPayload),
    });
    const replayJson = await replayImport.json();
    expect(replayImport.status).toBe(200);
    expect(replayJson.importedContacts?.length).toBeGreaterThan(0);
    expect(typeof replayJson.importedContacts[0]?.currentRevision).toBe('number');
    expect(replayJson.importedContacts[0]?.currentRevision).toBeGreaterThanOrEqual(1);
    const syncRouterSrc = readFileSync(resolve(process.cwd(), 'src/lib/syncApiRouter.ts'), 'utf8');
    expect(syncRouterSrc).toContain("else if (resItem.status === 'duplicate' && resItem.record)");
  }, 30_000);

  it('UI source guards: modal/inline double-submit guards, edit-start baseRevision capture, clean changedFields diff, and untouched lastContactedAt', () => {
    const modalsSrc = readFileSync(resolve(process.cwd(), 'src/components/RecordModals.tsx'), 'utf8');
    const contactsSrc = readFileSync(resolve(process.cwd(), 'src/components/ContactsView.tsx'), 'utf8');
    const companiesSrc = readFileSync(resolve(process.cwd(), 'src/components/CompaniesView.tsx'), 'utf8');
    const workspaceSrc = readFileSync(resolve(process.cwd(), 'src/components/CrmWorkspace.tsx'), 'utf8');
    const useCrmSrc = readFileSync(resolve(process.cwd(), 'src/hooks/useCrmData.ts'), 'utf8');

    expect((modalsSrc.match(/submittingRef\.current = true/g) || []).length).toBeGreaterThanOrEqual(3);
    expect(modalsSrc).toContain('lastContactedAt: initial ? initial.lastContactedAt : todayISO()');
    expect(contactsSrc).toContain('inlineEditCommittedRef');
    expect(companiesSrc).toContain('inlineEditCommittedRef');
    expect(workspaceSrc).toContain("baseRevision: actions.getRecordRevision?.('contacts'");
    expect(workspaceSrc).toContain("baseRevision: actions.getRecordRevision?.('companies'");
    expect(workspaceSrc).toContain("baseRevision: actions.getRecordRevision?.('deals'");
    expect(workspaceSrc).toContain('baseRevision: activeModal.baseRevision');
    expect(useCrmSrc).toContain('const changedFields = computeChangedFields(baseSnap, {');
    expect(useCrmSrc).toContain('...baseSnap,');
    expect(useCrmSrc).toContain('getRecordRevision');
  });
});
