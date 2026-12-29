import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import express, { type Request, type Response } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCloudArchiveEngine,
  type CloudArchiveConnectionBroker,
} from '../../src/lib/cloudArchiveEngine.ts';
import {
  deriveConnectionPersistenceState,
  getConnectionPersistencePresentation,
} from '../../src/lib/connectionStateMachine.ts';
import {
  buildReadOnlyLegacyInventory,
  buildStage0ReadOnlyInventoryReport,
  executeVerifiedLegacyLocalMigration,
} from '../../src/lib/legacyLocalMigration.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter.ts';
import { WorkspaceSyncController } from '../../src/lib/syncClient.ts';
import { createSyncSseBroker } from '../../src/lib/syncSseBroker.ts';
import type { WorkspaceBackupSnapshot, WorkspaceSyncUiState } from '../../src/types/crm.ts';

function createPgliteExecutor(pglite: PGlite): PostgresExecutor {
  const wrapQueryable = (q: {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }>;
  }): PostgresQueryable => ({
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const res = await q.query(text, values);
      return {
        rows: (res.rows || []) as T[],
        rowCount: res.affectedRows ?? res.rows?.length ?? 0,
      };
    },
  });

  const base = wrapQueryable(pglite);
  return {
    backendKind: 'pglite',
    isConfigured: () => true,
    query: base.query,
    async transaction<T>(fn: (tx: PostgresQueryable) => Promise<T>): Promise<T> {
      return pglite.transaction(async (tx) => fn(wrapQueryable(tx)));
    },
    async withAdvisoryLock<T>(_lockKey: string, fn: () => Promise<T>) {
      return { acquired: true, result: await fn() };
    },
    async healthCheck() {
      return { ok: true, latencyMs: 1, error: undefined };
    },
    getStats() {
      return {
        configured: true,
        connected: true,
        backendKind: 'pglite' as const,
        totalCount: 1,
        idleCount: 1,
        waitingCount: 0,
        lastHealthCheckAt: null,
        lastError: null,
        configSummary: {
          configured: true,
          host: 'pglite-memory',
          port: null,
          database: 'memory',
          sanitizedUrl: 'pglite://memory',
          pool: {
            minConnections: 1,
            maxConnections: 1,
            idleTimeoutMs: 30_000,
            connectionTimeoutMs: 5_000,
            statementTimeoutMs: 15_000,
            queryTimeoutMs: 15_000,
            sslMode: 'disable' as const,
          },
        },
      };
    },
    async drain() {
      await pglite.close();
    },
  };
}

interface TestUser {
  uid: string;
  email: string;
  displayName: string;
  role: 'company_admin' | 'company_staff';
  workspaceId: string;
}

const USERS: Record<string, TestUser> = {
  'tok-admin-a': {
    uid: 'uid_admin_a',
    email: 'admin-a@acme.test',
    displayName: 'Admin A',
    role: 'company_admin',
    workspaceId: 'ws_stage1_a',
  },
  'tok-staff-a1': {
    uid: 'uid_staff_a1',
    email: 'staff-a1@acme.test',
    displayName: 'Staff A1',
    role: 'company_staff',
    workspaceId: 'ws_stage1_a',
  },
  'tok-staff-a2': {
    uid: 'uid_staff_a2',
    email: 'staff-a2@acme.test',
    displayName: 'Staff A2',
    role: 'company_staff',
    workspaceId: 'ws_stage1_a',
  },
  'tok-admin-b': {
    uid: 'uid_admin_b',
    email: 'admin-b@other.test',
    displayName: 'Admin B',
    role: 'company_admin',
    workspaceId: 'ws_stage1_b',
  },
};

function createDisconnectedDriveBroker(): CloudArchiveConnectionBroker & {
  getConnectionCalls: number;
} {
  let getConnectionCalls = 0;
  return {
    get getConnectionCalls() {
      return getConnectionCalls;
    },
    async resolveActiveCloudConnection() {
      getConnectionCalls += 1;
      return null;
    },
    async uploadBinaryBuffer() {
      throw new Error('Drive disconnected');
    },
    async downloadBinaryBuffer() {
      throw new Error('Drive disconnected');
    },
  };
}

function createFakeSseStream() {
  const req = new EventEmitter() as unknown as Request;
  const chunks: string[] = [];
  const resState = {
    writableEnded: false,
    destroyed: false,
    status: () => resState,
    setHeader: () => resState,
    flushHeaders: () => {},
    write: (chunk: string) => {
      chunks.push(String(chunk));
      return true;
    },
    end: () => {
      resState.writableEnded = true;
    },
  };
  return { req, res: resState as unknown as Response, chunks };
}

async function startStage1Server(params: { pglite: PGlite }) {
  const executor = createPgliteExecutor(params.pglite);
  await runPostgresSyncMigrations(executor);
  const syncHub = createPostgresSyncHub(executor);
  const sseBroker = createSyncSseBroker();
  const driveBroker = createDisconnectedDriveBroker();
  const archiveEngine = createCloudArchiveEngine({
    executor,
    syncHub,
    cloudBroker: driveBroker,
    sseBroker,
  });

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(
    createSyncApiRouter({
      syncHub,
      sseBroker,
      archiveEngine,
      postgresConfigured: true,
      postgresConfigError: null,
      enforcePaidPass: false,
      isValidWorkspaceId: (id) => /^[a-zA-Z0-9_-]{3,80}$/.test(id),
      verifyWorkspaceCaller: async (req, res, workspaceId, opts) => {
        const auth = String(req.headers.authorization || '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        const u = USERS[token];
        if (!u) {
          res.status(401).json({ error: 'Unauthorized' });
          return null;
        }
        if (u.workspaceId !== workspaceId) {
          res.status(403).json({ error: 'Forbidden: cross-workspace access blocked.' });
          return null;
        }
        if (opts?.requireCompanyAdmin && u.role !== 'company_admin') {
          res.status(403).json({ error: 'Forbidden: admin required.' });
          return null;
        }
        return {
          caller: {
            uid: u.uid,
            email: u.email,
            displayName: u.displayName,
            role: u.role,
          },
          idToken: token,
          teamCaller: {
            uid: u.uid,
            email: u.email,
            displayName: u.displayName,
            role: u.role,
            companyId: u.workspaceId,
            isMaster: false,
          },
        };
      },
      getEffectivePermissions: async (_wsId, teamCaller) => ({
        isCompanyAdmin: teamCaller.role === 'company_admin',
        hasCustomRole: false,
        customRoleId: null,
        customRoleName: null,
        permissions: [
          'create_leads',
          'create_contacts',
          'create_companies',
          'manage_deals',
          'manage_sales_pipeline',
          'transfer_records',
        ],
      }),
      // Mirrors server.ts Stage 1 fix: reads staffVisibilityMode from PostgreSQL, NOT Google Drive
      getWorkspaceStaffVisibilityMode: async (workspaceId) => {
        const recs = await syncHub.listRecordsSince(workspaceId, 0);
        const wsRecs = recs.filter((r) => r.module === 'workspace' && !r.isDeleted);
        const latest = wsRecs.reduce<(typeof wsRecs)[number] | null>(
          (acc, cur) => (!acc || cur.lastSeqNo >= acc.lastSeqNo ? cur : acc),
          null
        );
        return latest?.data?.staffVisibilityMode === 'assigned' ? 'assigned' : 'all';
      },
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  const makeFetch = (): typeof fetch => {
    return (input, init) => {
      const url = typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input;
      return fetch(url, init);
    };
  };

  let closed = false;
  return {
    baseUrl,
    syncHub,
    sseBroker,
    driveBroker,
    makeFetch,
    close: async () => {
      if (closed) return;
      closed = true;
      await sseBroker.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('Stage 1 — Direct PostgreSQL-First Frontend Save & Load (PGlite)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop()!;
      await close();
    }
  });

  it('commits create, update, and delete directly to PostgreSQL without Google Drive, survives browser refresh and server restart', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());

    const srv1 = await startStage1Server({ pglite });
    closers.push(srv1.close);

    const snapBox: { current: WorkspaceBackupSnapshot | null } = { current: null };
    const uiStates: WorkspaceSyncUiState[] = [];

    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_stage1_a',
      workspaceKey: 'ws_stage1_a',
      storageProvider: 'none',
      directPostgresMode: true,
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok-admin-a' }),
      onRemoteStateApplied: (snap) => {
        snapBox.current = snap;
      },
      onSyncUiStateChange: (st) => {
        uiStates.push(st);
      },
      fetchImpl: srv1.makeFetch(),
    });
    closers.push(async () => controller.destroy());

    await controller.initializeAndRestore();
    expect(controller.getRestoreError()).toBeNull();
    expect(controller.hasInitialRestoreCompleted()).toBe(true);
    expect(uiStates.at(-1)?.storageEngine).toBe('postgres-direct');
    expect(snapBox.current?.contacts ?? []).toHaveLength(0);

    const createContact = await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'ct_1',
      payload: {
        id: 'ct_1',
        firstName: 'Maya',
        lastName: 'Chen',
        email: 'maya@acme.test',
        ownerId: 'uid_admin_a',
      },
    });
    expect(createContact.confirmed).toBe(true);
    expect(createContact.serverSeq).toBeGreaterThan(0);

    const createCompany = await controller.commitDirectOperation({
      entityType: 'company',
      operation: 'create',
      recordId: 'co_1',
      payload: { id: 'co_1', name: 'Acme Robotics', ownerId: 'uid_admin_a' },
    });
    expect(createCompany.confirmed).toBe(true);

    const createDeal = await controller.commitDirectOperation({
      entityType: 'deal',
      operation: 'create',
      recordId: 'dl_1',
      payload: {
        id: 'dl_1',
        title: 'Annual Plan',
        value: 12000,
        status: 'Open',
        ownerId: 'uid_admin_a',
      },
    });
    expect(createDeal.confirmed).toBe(true);

    const createQuote = await controller.commitDirectOperation({
      entityType: 'quote',
      operation: 'create',
      recordId: 'qt_1',
      payload: { id: 'qt_1', number: 'Q-1001', total: 12000, ownerId: 'uid_admin_a' },
    });
    expect(createQuote.confirmed).toBe(true);

    const createActivity = await controller.commitDirectOperation({
      entityType: 'activity',
      operation: 'create',
      recordId: 'ac_1',
      payload: { id: 'ac_1', subject: 'Kickoff call', ownerId: 'uid_admin_a' },
    });
    expect(createActivity.confirmed).toBe(true);

    const updateContact = await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'ct_1',
      payload: {
        id: 'ct_1',
        firstName: 'Maya',
        lastName: 'Chen-Lin',
        email: 'maya@acme.test',
        ownerId: 'uid_admin_a',
      },
      changedFields: ['lastName'],
    });
    expect(updateContact.confirmed).toBe(true);

    const deleteQuote = await controller.commitDirectOperation({
      entityType: 'quote',
      operation: 'delete',
      recordId: 'qt_1',
      payload: { id: 'qt_1', deletedAt: new Date().toISOString() },
    });
    expect(deleteQuote.confirmed).toBe(true);

    // Simulated browser refresh + server restart sharing same PGlite DB
    controller.destroy();
    await srv1.close();

    const srv2 = await startStage1Server({ pglite });
    closers.push(srv2.close);

    let refreshedSnap: WorkspaceBackupSnapshot | null = null;
    const refreshedController = new WorkspaceSyncController({
      workspaceId: 'ws_stage1_a',
      workspaceKey: 'ws_stage1_a',
      storageProvider: 'none',
      directPostgresMode: true,
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok-admin-a' }),
      onRemoteStateApplied: (snap) => {
        refreshedSnap = snap;
      },
      onSyncUiStateChange: () => {},
      fetchImpl: srv2.makeFetch(),
    });
    closers.push(async () => refreshedController.destroy());

    await refreshedController.initializeAndRestore();
    expect(refreshedSnap).not.toBeNull();
    expect(refreshedSnap!.contacts.map((c) => c.lastName)).toEqual(['Chen-Lin']);
    expect(refreshedSnap!.companies.map((c) => c.name)).toEqual(['Acme Robotics']);
    expect(refreshedSnap!.deals.map((d) => d.title)).toEqual(['Annual Plan']);
    expect(refreshedSnap!.activities.map((a) => a.subject)).toEqual(['Kickoff call']);
    expect(refreshedSnap!.quotes).toHaveLength(0);
    expect(refreshedController.getRecordRevision('contacts', 'ct_1')).toBe(2);
  });

  it('enforces Admin/Staff visibility decoupled from Google Drive and blocks cross-workspace access', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv = await startStage1Server({ pglite });
    closers.push(srv.close);

    const admin = new WorkspaceSyncController({
      workspaceId: 'ws_stage1_a',
      workspaceKey: 'ws_stage1_a',
      storageProvider: 'none',
      directPostgresMode: true,
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok-admin-a' }),
      onRemoteStateApplied: () => {},
      onSyncUiStateChange: () => {},
      fetchImpl: srv.makeFetch(),
    });
    closers.push(async () => admin.destroy());

    const wsUpdate = await admin.commitDirectOperation({
      entityType: 'workspace',
      operation: 'update',
      recordId: 'ws_stage1_a',
      payload: { id: 'ws_stage1_a', staffVisibilityMode: 'assigned' },
    });
    expect(wsUpdate.error).toBeUndefined();
    expect(wsUpdate.confirmed).toBe(true);

    const wsState = (await srv.syncHub.getWorkspaceStatusSummary('ws_stage1_a')).state;
    const streamA1 = createFakeSseStream();
    const streamA2 = createFakeSseStream();
    const unsubA1 = srv.sseBroker.attachStream({
      req: streamA1.req,
      res: streamA1.res,
      caller: {
        workspaceId: 'ws_stage1_a',
        uid: 'uid_staff_a1',
        role: 'company_staff',
        isMaster: false,
      },
      replayOperations: [],
      state: wsState,
      openConflictCount: 0,
    });
    const unsubA2 = srv.sseBroker.attachStream({
      req: streamA2.req,
      res: streamA2.res,
      caller: {
        workspaceId: 'ws_stage1_a',
        uid: 'uid_staff_a2',
        role: 'company_staff',
        isMaster: false,
      },
      replayOperations: [],
      state: wsState,
      openConflictCount: 0,
    });
    closers.push(async () => {
      unsubA1();
      unsubA2();
    });

    await admin.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'ct_a1_sse',
      payload: { id: 'ct_a1_sse', firstName: 'OnlyForA1', ownerId: 'uid_staff_a1' },
    });

    expect(streamA1.chunks.join('')).toContain('ct_a1_sse');
    expect(streamA2.chunks.join('')).not.toContain('ct_a1_sse');

    const adminBWrongWs = new WorkspaceSyncController({
      workspaceId: 'ws_stage1_a',
      workspaceKey: 'ws_stage1_a',
      storageProvider: 'none',
      directPostgresMode: true,
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok-admin-b' }),
      onRemoteStateApplied: () => {},
      onSyncUiStateChange: () => {},
      fetchImpl: srv.makeFetch(),
    });
    closers.push(async () => adminBWrongWs.destroy());

    await adminBWrongWs.initializeAndRestore();
    expect(adminBWrongWs.getPermanentErrorCode()).toBe(403);

    const writeBlocked = await adminBWrongWs.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'ct_intrusion',
      payload: { id: 'ct_intrusion', firstName: 'Intruder' },
    });
    expect(writeBlocked.confirmed).toBe(false);
    expect(writeBlocked.httpStatus).toBe(403);
    expect(writeBlocked.permanent).toBe(true);
  });

  it('never falsely confirms saves on 503, preserves drafts in browser memory only, and deduplicates explicit retry with same idempotencyKey', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv = await startStage1Server({ pglite });
    closers.push(srv.close);

    let force503 = true;
    const seenKeys: string[] = [];
    const baseFetch = srv.makeFetch();
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('/sync/operations') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body || '{}')) as { idempotencyKey?: string };
        if (body.idempotencyKey) seenKeys.push(body.idempotencyKey);
        if (force503) {
          return new Response(
            JSON.stringify({ code: 'POSTGRES_UNAVAILABLE', error: 'PostgreSQL unavailable' }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
      return baseFetch(input, init);
    };

    const restoredBox: { current: WorkspaceBackupSnapshot | null } = { current: null };
    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_stage1_a',
      workspaceKey: 'ws_stage1_a',
      storageProvider: 'none',
      directPostgresMode: true,
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok-admin-a' }),
      onRemoteStateApplied: (snap) => {
        restoredBox.current = snap;
      },
      onSyncUiStateChange: () => {},
      fetchImpl: flakyFetch,
    });
    closers.push(async () => controller.destroy());

    const failed = await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'ct_retry_1',
      payload: { id: 'ct_retry_1', firstName: 'RetryMe', ownerId: 'uid_admin_a' },
    });
    expect(failed.confirmed).toBe(false);
    expect(failed.blocked).toBe(true);
    expect(controller.getCoordinatorSnapshot().usesOfflineSqliteFallback).toBe(false);
    expect(controller.getCoordinatorSnapshot().pendingCount).toBe(1);

    // Reconnect: restore MUST NOT auto-flush pending memory draft
    force503 = false;
    await controller.initializeAndRestore();
    expect(controller.getCoordinatorSnapshot().pendingCount).toBe(1);
    expect(restoredBox.current?.contacts ?? []).toHaveLength(0);

    // Explicit user retry reuses the EXACT original idempotencyKey
    const retryRes = await controller.retryPendingDrafts();
    expect(retryRes).toEqual({ confirmedCount: 1, failedCount: 0 });
    expect(controller.getCoordinatorSnapshot().pendingCount).toBe(0);
    expect(seenKeys).toHaveLength(2);
    expect(seenKeys[0]).toBe(seenKeys[1]);

    // Second submission with same idempotencyKey is deduplicated by PostgreSQL
    const dupRes = await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'ct_retry_1',
      payload: { id: 'ct_retry_1', firstName: 'RetryMe', ownerId: 'uid_admin_a' },
      idempotencyKey: seenKeys[0],
    });
    expect(dupRes.confirmed).toBe(true);
    expect(dupRes.status).toBe('duplicate');

    const records = await srv.syncHub.listRecordsSince('ws_stage1_a', 0);
    expect(records.filter((r) => r.module === 'contacts' && r.recordId === 'ct_retry_1')).toHaveLength(1);
  });

  it('detects 409 conflicts, resolves them durably in PG, and deduplicates incoming SSE frames in memory', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv = await startStage1Server({ pglite });
    closers.push(srv.close);

    const snapABox: { current: WorkspaceBackupSnapshot | null } = { current: null };
    const clientA = new WorkspaceSyncController({
      workspaceId: 'ws_stage1_a',
      workspaceKey: 'ws_stage1_a',
      storageProvider: 'none',
      directPostgresMode: true,
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok-admin-a' }),
      onRemoteStateApplied: (s) => {
        snapABox.current = s;
      },
      onSyncUiStateChange: () => {},
      fetchImpl: srv.makeFetch(),
    });
    const clientB = new WorkspaceSyncController({
      workspaceId: 'ws_stage1_a',
      workspaceKey: 'ws_stage1_a',
      storageProvider: 'none',
      directPostgresMode: true,
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok-staff-a1' }),
      onRemoteStateApplied: () => {},
      onSyncUiStateChange: () => {},
      fetchImpl: srv.makeFetch(),
    });
    closers.push(async () => {
      clientA.destroy();
      clientB.destroy();
    });

    await clientA.initializeAndRestore();
    await clientB.initializeAndRestore();

    await clientA.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'ct_cf',
      payload: {
        id: 'ct_cf',
        firstName: 'Base',
        email: 'base@acme.test',
        ownerId: 'uid_staff_a1',
      },
    });
    await clientB.initializeAndRestore();

    const okB = await clientB.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'ct_cf',
      payload: {
        id: 'ct_cf',
        firstName: 'FromB',
        email: 'base@acme.test',
        ownerId: 'uid_staff_a1',
      },
      changedFields: ['firstName'],
    });
    expect(okB.error).toBeUndefined();
    expect(okB.confirmed).toBe(true);

    const conflictA = await clientA.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'ct_cf',
      payload: {
        id: 'ct_cf',
        firstName: 'FromA',
        email: 'base@acme.test',
        ownerId: 'uid_staff_a1',
      },
      changedFields: ['firstName'],
    });
    expect(conflictA.confirmed).toBe(false);
    expect(conflictA.status).toBe('conflict');
    expect(conflictA.httpStatus).toBe(409);
    expect(conflictA.conflict?.conflictId).toBeTruthy();

    const resolved = await clientA.resolveConflict({
      conflictId: conflictA.conflict!.conflictId,
      strategy: 'keep_local',
    });
    expect(resolved).toBe(true);
    expect(snapABox.current?.contacts.find((c) => c.id === 'ct_cf')?.firstName).toBe('FromA');

    const applied1 = await clientA.applyIncomingSseOperation({
      operationId: 'op_sse_live_1',
      seqNo: 999,
      module: 'contacts',
      recordId: 'ct_sse',
      opType: 'create',
      resultingRevision: 1,
      payload: { id: 'ct_sse', firstName: 'LiveSse' },
    });
    const appliedDup = await clientA.applyIncomingSseOperation({
      operationId: 'op_sse_live_1',
      seqNo: 999,
      module: 'contacts',
      recordId: 'ct_sse',
      opType: 'create',
      resultingRevision: 1,
      payload: { id: 'ct_sse', firstName: 'LiveSse' },
    });
    expect(applied1).toBe(true);
    expect(appliedDup).toBe(false);
    expect(snapABox.current?.contacts.find((c) => c.id === 'ct_sse')?.firstName).toBe('LiveSse');
  });

  it('keeps Stage 0 legacy recovery read-only without confirmation and enforces zero active IndexedDB/SQLite CRM path', async () => {
    const inventory = buildReadOnlyLegacyInventory({
      workspaceId: 'ws_stage1_a',
      userUid: 'uid_admin_a',
      hasLocalSqliteDatabase: true,
      operations: [
        {
          operationId: 'leg_1',
          workspaceId: 'ws_stage1_a',
          entityType: 'contact',
          entityId: 'c1',
          operationType: 'create',
          payload: { id: 'c1', firstName: 'Legacy' },
          baseRevision: 0,
          createdAtIso: new Date().toISOString(),
          actorUid: 'uid_admin_a',
        },
        {
          operationId: 'att_1',
          workspaceId: 'ws_stage1_a',
          entityType: 'attachment',
          entityId: 'att_1',
          operationType: 'create',
          itemKind: 'binary_attachment',
          payload: { fileName: 'quote.pdf' },
          baseRevision: 0,
          createdAtIso: new Date().toISOString(),
          actorUid: 'uid_admin_a',
        },
      ],
    });
    const report = buildStage0ReadOnlyInventoryReport({
      inventory,
      callerRole: 'company_admin',
      serverHeadsByKey: {},
      committedOperationIds: new Set(),
    });
    expect(report.readOnly).toBe(true);
    expect(report.localDataDeleted).toBe(false);
    expect(report.requiresUserConfirmation).toBe(true);
    expect(report.eligibleCrmCount).toBe(1);
    expect(report.eligibleBinaryCount).toBe(1);

    await expect(
      executeVerifiedLegacyLocalMigration({
        workspaceId: 'ws_stage1_a',
        userUid: 'uid_admin_a',
        callerRole: 'company_admin',
        serverHeadsByKey: {},
        serverCommittedOperationIds: [],
        adapter: {
          readInventory: async () => inventory,
          loadCheckpoint: async () => null,
          saveCheckpoint: async () => {},
          retireLocalDatabaseAfterVerification: async () => {},
        },
        commitOperationToPostgres: async () => ({ ok: true, serverSeq: 1 }),
        userConfirmedUpload: false,
      })
    ).rejects.toThrow(/LEGACY_UPLOAD_CONFIRMATION_REQUIRED/);

    // Drive disconnected does NOT block Stage 1 CRM saves — workspace is ready with PostgreSQL primary
    const state = deriveConnectionPersistenceState({
      driveConnected: false,
      postgresAvailable: true,
      archivalStatus: 'idle',
      pendingTemporaryOpsCount: 0,
      lastAcceptedSeqNo: 0,
      lastVerifiedSeqWatermark: 0,
    });
    expect(state).toBe('workspace-ready');
    expect(getConnectionPersistencePresentation(state).blocksCrmSaves).toBe(false);

    // Static guard: live frontend & server Staff visibility decoupled from IndexedDB/SQLite/Drive
    const root = process.cwd();
    const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useCrmData.ts'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
    expect(hookSrc.includes('commitWorkspaceMutationAtomic')).toBe(false);
    expect(hookSrc.includes('getSharedSqliteWorkspaceStore')).toBe(false);
    expect(hookSrc.includes('loadCachedWorkspace')).toBe(false);
    expect(hookSrc.includes('commitLocalSnapshotDiff')).toBe(false);
    expect(hookSrc.includes('directPostgresMode: true')).toBe(true);
    expect(hookSrc.includes('commitDirectOperation')).toBe(true);

    const visBlockIdx = serverSrc.indexOf('getWorkspaceStaffVisibilityMode: async (workspaceId)');
    expect(visBlockIdx).toBeGreaterThan(-1);
    const visBlock = serverSrc.slice(visBlockIdx, visBlockIdx + 500);
    expect(visBlock.includes('syncHub.listRecordsSince')).toBe(true);
    expect(visBlock.includes('serverByosBroker.readBrokeredSnapshot')).toBe(false);
  });
});
