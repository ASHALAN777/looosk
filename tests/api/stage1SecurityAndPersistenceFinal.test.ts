import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCloudArchiveEngine,
  type CloudArchiveConnectionBroker,
} from '../../src/lib/cloudArchiveEngine.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub, type PostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter.ts';
import {
  WorkspaceSyncController,
  buildDeterministicIdempotencyKey,
  createLogicalActionId,
} from '../../src/lib/syncClient.ts';
import { createSyncSseBroker } from '../../src/lib/syncSseBroker.ts';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm.ts';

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

const WS_ID = 'ws_sec_final';

const USERS: Record<string, TestUser> = {
  'tok-admin': {
    uid: 'uid_admin',
    email: 'admin@acme.test',
    displayName: 'Admin',
    role: 'company_admin',
    workspaceId: WS_ID,
  },
  'tok-staff-1': {
    uid: 'uid_staff_1',
    email: 'staff1@acme.test',
    displayName: 'Staff One',
    role: 'company_staff',
    workspaceId: WS_ID,
  },
  'tok-staff-2': {
    uid: 'uid_staff_2',
    email: 'staff2@acme.test',
    displayName: 'Staff Two',
    role: 'company_staff',
    workspaceId: WS_ID,
  },
};

function createDisconnectedDriveBroker(): CloudArchiveConnectionBroker {
  return {
    async resolveActiveCloudConnection() {
      return null;
    },
    async uploadBinaryBuffer() {
      throw new Error('Drive disconnected in Stage 1');
    },
    async downloadBinaryBuffer() {
      throw new Error('Drive disconnected in Stage 1');
    },
  };
}

async function startStage1Server(pglite: PGlite) {
  const executor = createPgliteExecutor(pglite);
  await runPostgresSyncMigrations(executor);
  const syncHub = createPostgresSyncHub(executor);
  const sseBroker = createSyncSseBroker();
  const archiveEngine = createCloudArchiveEngine({
    executor,
    syncHub,
    cloudBroker: createDisconnectedDriveBroker(),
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
          res.status(403).json({ error: 'Forbidden' });
          return null;
        }
        if (opts?.requireCompanyAdmin && u.role !== 'company_admin') {
          res.status(403).json({ error: 'Forbidden' });
          return null;
        }
        return {
          caller: { uid: u.uid, email: u.email, displayName: u.displayName, role: u.role },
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
  const makeFetch = (): typeof fetch => (input, init) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input;
    return fetch(url, init);
  };

  let closed = false;
  return {
    baseUrl,
    syncHub,
    sseBroker,
    makeFetch,
    close: async () => {
      if (closed) return;
      closed = true;
      await sseBroker.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeController(params: {
  fetchImpl: typeof fetch;
  token: string;
  onSnapshot?: (snap: WorkspaceBackupSnapshot) => void;
}) {
  return new WorkspaceSyncController({
    workspaceId: WS_ID,
    workspaceKey: WS_ID,
    storageProvider: 'none',
    directPostgresMode: true,
    getAuthHeaders: async () => ({ Authorization: `Bearer ${params.token}` }),
    onRemoteStateApplied: (snap) => params.onSnapshot?.(snap),
    onSyncUiStateChange: () => {},
    fetchImpl: params.fetchImpl,
  });
}

async function getRecord(syncHub: PostgresSyncHub, mod: string, recordId: string) {
  const recs = await syncHub.listRecordsSince(WS_ID, 0);
  return recs.find((r) => r.module === mod && r.recordId === recordId) ?? null;
}

async function openSseStream(
  baseUrl: string,
  token: string,
  cursor = 0
): Promise<{
  frames: Array<{ event: string; id?: string; data: unknown }>;
  close: () => void;
  waitFor: (predicate: () => boolean, timeoutMs?: number) => Promise<void>;
}> {
  // Issue single-use SSE stream ticket first
  const ticketRes = await fetch(`${baseUrl}/api/workspaces/${WS_ID}/sync/sse-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!ticketRes.ok) {
    throw new Error(`SSE ticket failed with status ${ticketRes.status}`);
  }
  const ticketJson = (await ticketRes.json()) as { ticket?: string };
  if (!ticketJson.ticket) {
    throw new Error('Missing SSE ticket in response');
  }

  const frames: Array<{ event: string; id?: string; data: unknown }> = [];
  const abortController = new AbortController();

  const res = await fetch(
    `${baseUrl}/api/workspaces/${WS_ID}/sync/events?ticket=${encodeURIComponent(ticketJson.ticket)}&cursor=${cursor}`,
    { signal: abortController.signal }
  );
  if (!res.ok || !res.body) {
    throw new Error(`SSE open failed with status ${res.status}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const pump = async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx = buffer.indexOf('\n\n');
        while (sepIdx >= 0) {
          const rawFrame = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          let event = 'message';
          let id: string | undefined;
          const dataLines: string[] = [];
          for (const line of rawFrame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            const rawData = dataLines.join('\n');
            try {
              frames.push({ event, id, data: JSON.parse(rawData) });
            } catch {
              frames.push({ event, id, data: rawData });
            }
          }
          sepIdx = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Expected on abort
    }
  };
  void pump();

  return {
    frames,
    close: () => abortController.abort(),
    waitFor: async (predicate, timeoutMs = 2000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
    },
  };
}

async function postOp(
  baseUrl: string,
  token: string,
  body: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api/workspaces/${WS_ID}/sync/operations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

async function postBatch(
  baseUrl: string,
  token: string,
  operations: Array<Record<string, unknown>>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api/workspaces/${WS_ID}/sync/operations/batch`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ operations }),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

async function setAssignedVisibilityMode(baseUrl: string) {
  const res = await postOp(baseUrl, 'tok-admin', {
    operationId: 'op_ws_assigned_mode',
    module: 'workspace',
    recordId: WS_ID,
    opType: 'update',
    baseRevision: 0,
    payload: { staffVisibilityMode: 'assigned', companyName: 'Acme Corp' },
  });
  expect(res.status).toBe(200);
}

describe('Stage 1 Final Security & Persistence Remediation (PGlite)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      if (fn) await fn();
    }
  });

  it('1–4. openConflicts isolation, restore/status/409 redaction, private notes stripping, and SSE conflict filtering', async () => {
    const pglite = new PGlite();
    const srv = await startStage1Server(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    await setAssignedVisibilityMode(srv.baseUrl);

    // Seed a deal owned by staff_2 with private notes
    const createDeal = await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_deal_s2_create',
      module: 'deals',
      recordId: 'deal_s2',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'deal_s2',
        title: 'Secret Staff2 Deal',
        ownerId: 'uid_staff_2',
        value: 50000,
        privateWorkspaceNotes: 'ADMIN_ONLY_PRIVATE_NOTE',
        internalOwnerOnlyNotes: 'INTERNAL_OWNER_NOTE',
      },
    });
    expect(createDeal.status).toBe(200);
    const dealRev1 = Number((createDeal.json.record as { currentRevision: number }).currentRevision);

    // Advance revision to create a stale baseRevision conflict on deal_s2
    const updateDeal = await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_deal_s2_upd_admin',
      module: 'deals',
      recordId: 'deal_s2',
      opType: 'update',
      baseRevision: dealRev1,
      payload: {
        id: 'deal_s2',
        title: 'Secret Staff2 Deal v2',
        ownerId: 'uid_staff_2',
        value: 75000,
        privateWorkspaceNotes: 'ADMIN_ONLY_PRIVATE_NOTE_V2',
        internalOwnerOnlyNotes: 'INTERNAL_OWNER_NOTE_V2',
      },
    });
    expect(updateDeal.status).toBe(200);

    // Open live SSE streams for staff_1 (unauthorized), staff_2 (assigned owner), and admin
    const sseStaff1 = await openSseStream(srv.baseUrl, 'tok-staff-1', 999);
    const sseStaff2 = await openSseStream(srv.baseUrl, 'tok-staff-2', 999);
    const sseAdmin = await openSseStream(srv.baseUrl, 'tok-admin', 999);
    closers.push(async () => {
      sseStaff1.close();
      sseStaff2.close();
      sseAdmin.close();
    });
    await sseAdmin.waitFor(() => sseAdmin.frames.some((f) => f.event === 'sync.ready'));
    await sseStaff1.waitFor(() => sseStaff1.frames.some((f) => f.event === 'sync.ready'));
    await sseStaff2.waitFor(() => sseStaff2.frames.some((f) => f.event === 'sync.ready'));

    // Trigger a 409 conflict on deal_s2 by staff_2 using stale revision
    const conflictRes = await postOp(srv.baseUrl, 'tok-staff-2', {
      operationId: 'op_deal_s2_conflict',
      module: 'deals',
      recordId: 'deal_s2',
      opType: 'update',
      baseRevision: dealRev1,
      baseSnapshot: {
        id: 'deal_s2',
        title: 'Secret Staff2 Deal',
        ownerId: 'uid_staff_2',
        privateWorkspaceNotes: 'BASE_PRIVATE_NOTE',
      },
      payload: {
        id: 'deal_s2',
        title: 'Staff2 Conflicting Edit',
        ownerId: 'uid_staff_2',
        value: 80000,
        privateWorkspaceNotes: 'LOCAL_PRIVATE_NOTE',
        internalOwnerOnlyNotes: 'LOCAL_INTERNAL_NOTE',
      },
    });
    expect(conflictRes.status).toBe(409);
    const returnedConflict = conflictRes.json.conflict as Record<string, unknown>;
    expect(returnedConflict).toBeTruthy();
    const conflictId = String(returnedConflict.conflictId);
    // 409 conflict AND currentRecord response must strip private notes for non-admin Staff
    const conflict409Str = JSON.stringify(conflictRes.json);
    expect(conflict409Str).not.toContain('ADMIN_ONLY_PRIVATE_NOTE');
    expect(conflict409Str).not.toContain('INTERNAL_OWNER_NOTE');
    expect(conflict409Str).not.toContain('LOCAL_PRIVATE_NOTE');
    expect(conflict409Str).not.toContain('BASE_PRIVATE_NOTE');

    // Wait for live SSE conflict events
    await sseAdmin.waitFor(() => sseAdmin.frames.some((f) => f.event === 'sync.conflict'));
    await sseStaff2.waitFor(() => sseStaff2.frames.some((f) => f.event === 'sync.conflict'));
    await new Promise((r) => setTimeout(r, 80));

    // Staff 1 MUST NOT receive sync.conflict for staff_2's deal
    expect(sseStaff1.frames.filter((f) => f.event === 'sync.conflict')).toHaveLength(0);
    // Staff 2 receives sync.conflict WITHOUT private notes
    const s2ConflictFrames = sseStaff2.frames.filter((f) => f.event === 'sync.conflict');
    expect(s2ConflictFrames).toHaveLength(1);
    const s2ConflictStr = JSON.stringify(s2ConflictFrames[0].data);
    expect(s2ConflictStr).not.toContain('ADMIN_ONLY_PRIVATE_NOTE');
    expect(s2ConflictStr).not.toContain('INTERNAL_OWNER_NOTE');
    expect(s2ConflictStr).not.toContain('LOCAL_PRIVATE_NOTE');
    // Admin receives full sync.conflict including private notes
    const adminConflictFrames = sseAdmin.frames.filter((f) => f.event === 'sync.conflict');
    expect(adminConflictFrames).toHaveLength(1);
    expect(JSON.stringify(adminConflictFrames[0].data)).toContain('ADMIN_ONLY_PRIVATE_NOTE_V2');

    // Check /sync/status for staff_1, staff_2
    const statusS1 = await (
      await fetch(`${srv.baseUrl}/api/workspaces/${WS_ID}/sync/status`, {
        headers: { Authorization: 'Bearer tok-staff-1' },
      })
    ).json();
    expect(statusS1.openConflicts).toEqual([]);
    expect(statusS1.openConflictCount).toBe(0);

    const statusS2 = await (
      await fetch(`${srv.baseUrl}/api/workspaces/${WS_ID}/sync/status`, {
        headers: { Authorization: 'Bearer tok-staff-2' },
      })
    ).json();
    expect(statusS2.openConflictCount).toBe(1);
    expect(JSON.stringify(statusS2.openConflicts)).not.toContain('ADMIN_ONLY_PRIVATE_NOTE');
    expect(JSON.stringify(statusS2.openConflicts)).not.toContain('INTERNAL_OWNER_NOTE');

    // Check /sync/restore (full_reconcile & incremental_delta)
    for (const url of [
      `${srv.baseUrl}/api/workspaces/${WS_ID}/sync/restore?full=1`,
      `${srv.baseUrl}/api/workspaces/${WS_ID}/sync/restore?sinceSeq=0`,
    ]) {
      const rS1 = await (
        await fetch(url, { headers: { Authorization: 'Bearer tok-staff-1' } })
      ).json();
      expect(rS1.openConflicts).toEqual([]);
      expect(JSON.stringify(rS1)).not.toContain('Secret Staff2 Deal');
      expect(JSON.stringify(rS1)).not.toContain('ADMIN_ONLY_PRIVATE_NOTE');

      const rS2 = await (
        await fetch(url, { headers: { Authorization: 'Bearer tok-staff-2' } })
      ).json();
      expect(Array.isArray(rS2.openConflicts)).toBe(true);
      expect(rS2.openConflicts).toHaveLength(1);
      expect(JSON.stringify(rS2.openConflicts)).not.toContain('ADMIN_ONLY_PRIVATE_NOTE');
      expect(JSON.stringify(rS2.openConflicts)).not.toContain('INTERNAL_OWNER_NOTE');
    }

    // Batch 409 conflict redaction check
    const batchConflictRes = await postBatch(srv.baseUrl, 'tok-staff-2', [
      {
        operationId: 'op_deal_s2_batch_conflict',
        module: 'deals',
        recordId: 'deal_s2',
        opType: 'update',
        baseRevision: dealRev1,
        payload: {
          id: 'deal_s2',
          title: 'Batch Conflict',
          ownerId: 'uid_staff_2',
          privateWorkspaceNotes: 'BATCH_LOCAL_PRIVATE',
        },
      },
    ]);
    expect(batchConflictRes.status).toBe(200);
    expect(JSON.stringify(batchConflictRes.json)).not.toContain('ADMIN_ONLY_PRIVATE_NOTE');
    expect(JSON.stringify(batchConflictRes.json)).not.toContain('INTERNAL_OWNER_NOTE');
    expect(JSON.stringify(batchConflictRes.json)).not.toContain('BATCH_LOCAL_PRIVATE');

    // Resolve conflict as staff_2 and verify SSE sync.conflict_resolved filtering + note stripping
    const resolveRes = await fetch(
      `${srv.baseUrl}/api/workspaces/${WS_ID}/sync/conflicts/${conflictId}/resolve`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer tok-staff-2',
        },
        body: JSON.stringify({ strategy: 'keep_local' }),
      }
    );
    expect(resolveRes.status).toBe(200);
    const resolveJson = await resolveRes.json();
    expect(JSON.stringify(resolveJson)).not.toContain('ADMIN_ONLY_PRIVATE_NOTE');
    expect(JSON.stringify(resolveJson)).not.toContain('INTERNAL_OWNER_NOTE');
    expect(JSON.stringify(resolveJson)).not.toContain('LOCAL_PRIVATE_NOTE');

    await sseAdmin.waitFor(() =>
      sseAdmin.frames.some((f) => f.event === 'sync.conflict_resolved')
    );
    await sseStaff2.waitFor(() =>
      sseStaff2.frames.some((f) => f.event === 'sync.conflict_resolved')
    );
    await new Promise((r) => setTimeout(r, 80));

    expect(sseStaff1.frames.filter((f) => f.event === 'sync.conflict_resolved')).toHaveLength(0);
    const s2Resolved = sseStaff2.frames.filter((f) => f.event === 'sync.conflict_resolved');
    expect(s2Resolved).toHaveLength(1);
    expect(JSON.stringify(s2Resolved[0].data)).not.toContain('ADMIN_ONLY_PRIVATE_NOTE');
    expect(JSON.stringify(s2Resolved[0].data)).not.toContain('LOCAL_PRIVATE_NOTE');
  });

  it('5. unassigned campaigns do not leak through deltas, pendingRecords, pendingOperations, or SSE (live & replay)', async () => {
    const pglite = new PGlite();
    const srv = await startStage1Server(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    await setAssignedVisibilityMode(srv.baseUrl);

    const sseStaff1 = await openSseStream(srv.baseUrl, 'tok-staff-1', 999);
    const sseStaff2 = await openSseStream(srv.baseUrl, 'tok-staff-2', 999);
    closers.push(async () => {
      sseStaff1.close();
      sseStaff2.close();
    });
    await sseStaff1.waitFor(() => sseStaff1.frames.some((f) => f.event === 'sync.ready'));
    await sseStaff2.waitFor(() => sseStaff2.frames.some((f) => f.event === 'sync.ready'));

    const campRes = await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_camp_s2',
      module: 'campaigns',
      recordId: 'camp_s2',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'camp_s2',
        name: 'Top Secret Campaign',
        ownerId: 'uid_staff_2',
      },
    });
    expect(campRes.status).toBe(200);
    const campSeq = Number((campRes.json.operation as { seqNo: number }).seqNo);

    await sseStaff2.waitFor(() => sseStaff2.frames.some((f) => f.event === 'sync.operation'));
    await new Promise((r) => setTimeout(r, 80));

    // Live SSE: staff_1 must not get camp_s2; staff_2 must get it
    expect(JSON.stringify(sseStaff1.frames)).not.toContain('Top Secret Campaign');
    expect(JSON.stringify(sseStaff2.frames)).toContain('Top Secret Campaign');

    // Replay SSE from cursor 0
    const replayS1 = await openSseStream(srv.baseUrl, 'tok-staff-1', 0);
    closers.push(async () => replayS1.close());
    await new Promise((r) => setTimeout(r, 100));
    expect(JSON.stringify(replayS1.frames)).not.toContain('Top Secret Campaign');

    // Restore delta & full reconcile
    const deltaS1 = await (
      await fetch(`${srv.baseUrl}/api/workspaces/${WS_ID}/sync/restore?sinceSeq=0`, {
        headers: { Authorization: 'Bearer tok-staff-1' },
      })
    ).json();
    expect(JSON.stringify(deltaS1)).not.toContain('Top Secret Campaign');

    const deltaS2 = await (
      await fetch(`${srv.baseUrl}/api/workspaces/${WS_ID}/sync/restore?sinceSeq=${campSeq - 1}`, {
        headers: { Authorization: 'Bearer tok-staff-2' },
      })
    ).json();
    expect(JSON.stringify(deltaS2)).toContain('Top Secret Campaign');
  });

  it('6. Staff cannot resolve unauthorized conflicts (unassigned, auditLogs, customRoles, teamSettings, other notification) with zero payload leak', async () => {
    const pglite = new PGlite();
    const srv = await startStage1Server(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    await setAssignedVisibilityMode(srv.baseUrl);

    const targets: Array<{ module: string; recordId: string; payload: Record<string, unknown> }> = [
      {
        module: 'deals',
        recordId: 'deal_other',
        payload: { id: 'deal_other', title: 'Other Deal', ownerId: 'uid_staff_2' },
      },
      {
        module: 'auditLogs',
        recordId: 'audit_1',
        payload: { id: 'audit_1', action: 'ADMIN_SECRET_ACTION' },
      },
      {
        module: 'customRoles',
        recordId: 'role_1',
        payload: { id: 'role_1', name: 'Super Secret Role' },
      },
      {
        module: 'teamSettings',
        recordId: 'ts_1',
        payload: { id: 'ts_1', policy: 'STRICT_ADMIN' },
      },
      {
        module: 'teamNotifications',
        recordId: 'notif_s2',
        payload: { id: 'notif_s2', recipientUid: 'uid_staff_2', title: 'For Staff 2 Only' },
      },
    ];

    const conflictIds: string[] = [];
    for (const t of targets) {
      const c = await postOp(srv.baseUrl, 'tok-admin', {
        operationId: `op_seed_${t.recordId}`,
        module: t.module,
        recordId: t.recordId,
        opType: 'create',
        baseRevision: 0,
        payload: t.payload,
      });
      expect(c.status).toBe(200);
      const rev1 = Number((c.json.record as { currentRevision: number }).currentRevision);

      const u = await postOp(srv.baseUrl, 'tok-admin', {
        operationId: `op_adv_${t.recordId}`,
        module: t.module,
        recordId: t.recordId,
        opType: 'update',
        baseRevision: rev1,
        payload: { ...t.payload, marker: 'remote_v2' },
      });
      expect(u.status).toBe(200);

      // Admin creates a stale same-field conflict directly
      const cf = await postOp(srv.baseUrl, 'tok-admin', {
        operationId: `op_cf_${t.recordId}`,
        module: t.module,
        recordId: t.recordId,
        opType: 'update',
        baseRevision: rev1,
        payload: { ...t.payload, marker: 'local_conflict' },
      });
      expect(cf.status).toBe(409);
      conflictIds.push(String((cf.json.conflict as { conflictId: string }).conflictId));
    }

    // Staff 1 attempts to resolve each unauthorized conflict
    for (const cid of conflictIds) {
      const res = await fetch(
        `${srv.baseUrl}/api/workspaces/${WS_ID}/sync/conflicts/${cid}/resolve`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer tok-staff-1',
          },
          body: JSON.stringify({ strategy: 'keep_remote' }),
        }
      );
      expect(res.status).toBe(403);
      const bodyStr = await res.text();
      expect(bodyStr).not.toContain('Other Deal');
      expect(bodyStr).not.toContain('ADMIN_SECRET_ACTION');
      expect(bodyStr).not.toContain('Super Secret Role');
      expect(bodyStr).not.toContain('STRICT_ADMIN');
      expect(bodyStr).not.toContain('For Staff 2 Only');
    }
  });

  it('7. Staff cannot create, update, or delete auditLogs (or customRoles/teamSettings) via /operations or /operations/batch', async () => {
    const pglite = new PGlite();
    const srv = await startStage1Server(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    for (const mod of ['auditLogs', 'customRoles', 'teamSettings']) {
      for (const opType of ['create', 'update', 'delete'] as const) {
        const single = await postOp(srv.baseUrl, 'tok-staff-1', {
          operationId: `op_deny_${mod}_${opType}`,
          module: mod,
          recordId: `${mod}_rec`,
          opType,
          baseRevision: 0,
          payload: { id: `${mod}_rec`, evil: true },
        });
        expect(single.status).toBe(403);

        const batch = await postBatch(srv.baseUrl, 'tok-staff-1', [
          {
            operationId: `op_batch_deny_${mod}_${opType}`,
            module: mod,
            recordId: `${mod}_rec`,
            opType,
            baseRevision: 0,
            payload: { id: `${mod}_rec`, evil: true },
          },
        ]);
        expect(batch.status).toBe(200);
        const batchResults = batch.json.results as Array<{
          ok: boolean;
          status: string;
          httpStatus: number;
        }>;
        expect(batchResults[0].ok).toBe(false);
        expect(batchResults[0].status).toBe('rejected');
        expect(batchResults[0].httpStatus).toBe(403);
      }
    }
  });

  it('8. Staff cannot update or delete unassigned records across all 6 restricted modules while keeping ownerId unchanged', async () => {
    const pglite = new PGlite();
    const srv = await startStage1Server(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    await setAssignedVisibilityMode(srv.baseUrl);

    const modules = ['companies', 'contacts', 'deals', 'activities', 'campaigns', 'quotes'];
    for (const mod of modules) {
      const seed = await postOp(srv.baseUrl, 'tok-admin', {
        operationId: `op_seed_own_${mod}`,
        module: mod,
        recordId: `${mod}_s2`,
        opType: 'create',
        baseRevision: 0,
        payload: { id: `${mod}_s2`, name: `Owned ${mod}`, ownerId: 'uid_staff_2' },
      });
      expect(seed.status).toBe(200);
      const rev = Number((seed.json.record as { currentRevision: number }).currentRevision);

      // Update keeping ownerId unchanged
      const upd = await postOp(srv.baseUrl, 'tok-staff-1', {
        operationId: `op_hijack_upd_${mod}`,
        module: mod,
        recordId: `${mod}_s2`,
        opType: 'update',
        baseRevision: rev,
        payload: { id: `${mod}_s2`, name: `Tampered ${mod}`, ownerId: 'uid_staff_2' },
      });
      expect(upd.status).toBe(403);

      // Delete keeping ownerId unchanged
      const del = await postOp(srv.baseUrl, 'tok-staff-1', {
        operationId: `op_hijack_del_${mod}`,
        module: mod,
        recordId: `${mod}_s2`,
        opType: 'delete',
        baseRevision: rev,
        payload: { id: `${mod}_s2`, ownerId: 'uid_staff_2' },
      });
      expect(del.status).toBe(403);

      // Also verify batch path enforces same 403
      const batchUpd = await postBatch(srv.baseUrl, 'tok-staff-1', [
        {
          operationId: `op_batch_hijack_${mod}`,
          module: mod,
          recordId: `${mod}_s2`,
          opType: 'update',
          baseRevision: rev,
          payload: { id: `${mod}_s2`, name: `Batch Tampered ${mod}`, ownerId: 'uid_staff_2' },
        },
      ]);
      const batchResults = batchUpd.json.results as Array<{
        ok: boolean;
        status: string;
        httpStatus: number;
      }>;
      expect(batchResults[0].ok).toBe(false);
      expect(batchResults[0].status).toBe('rejected');
      expect(batchResults[0].httpStatus).toBe(403);
    }
  });

  it('9 & 10. Empty-recipient teamNotifications blocked for Staff (403), broadcast allowed for Admin (200)', async () => {
    const pglite = new PGlite();
    const srv = await startStage1Server(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    // Staff create with empty recipientUid and ownerUid -> 403
    const staffEmptyCreate = await postOp(srv.baseUrl, 'tok-staff-1', {
      operationId: 'op_notif_staff_empty_create',
      module: 'teamNotifications',
      recordId: 'notif_empty_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'notif_empty_1', title: 'Spoofed broadcast', recipientUid: '', ownerUid: '' },
    });
    expect(staffEmptyCreate.status).toBe(403);

    // Admin broadcast with empty recipientUid and ownerUid -> 200
    const adminBroadcast = await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_notif_admin_broadcast',
      module: 'teamNotifications',
      recordId: 'notif_broadcast_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'notif_broadcast_1', title: 'All hands', recipientUid: '', ownerUid: '' },
    });
    expect(adminBroadcast.status).toBe(200);
    const rev = Number((adminBroadcast.json.record as { currentRevision: number }).currentRevision);

    // Staff update on Admin broadcast (empty recipient) -> 403
    const staffEmptyUpdate = await postOp(srv.baseUrl, 'tok-staff-1', {
      operationId: 'op_notif_staff_empty_upd',
      module: 'teamNotifications',
      recordId: 'notif_broadcast_1',
      opType: 'update',
      baseRevision: rev,
      payload: { id: 'notif_broadcast_1', read: true, recipientUid: '', ownerUid: '' },
    });
    expect(staffEmptyUpdate.status).toBe(403);

    // Staff update claiming their own uid on Admin broadcast -> still 403 (existing record has no recipient)
    const staffClaimUpdate = await postOp(srv.baseUrl, 'tok-staff-1', {
      operationId: 'op_notif_staff_claim_upd',
      module: 'teamNotifications',
      recordId: 'notif_broadcast_1',
      opType: 'update',
      baseRevision: rev,
      payload: { id: 'notif_broadcast_1', read: true, recipientUid: 'uid_staff_1' },
    });
    expect(staffClaimUpdate.status).toBe(403);
  });

  it('11. emptyTrash enforces assignment visibility for companies, contacts, deals, activities, and quotes', async () => {
    const useCrmDataSrc = fs.readFileSync(path.resolve('src/hooks/useCrmData.ts'), 'utf8');
    const emptyTrashStart = useCrmDataSrc.indexOf('const emptyTrash =');
    expect(emptyTrashStart).toBeGreaterThan(-1);
    const emptyTrashBlock = useCrmDataSrc.slice(emptyTrashStart, emptyTrashStart + 2500);

    expect(emptyTrashBlock).toContain('canAccessAssignedRecord(accessContext, c.ownerId');
    expect(emptyTrashBlock).toContain('canAccessAssignedRecord(accessContext, d.ownerId');
    expect(emptyTrashBlock).toContain('canAccessAssignedRecord(accessContext, a.ownerId');
    expect(emptyTrashBlock).toContain('canAccessAssignedRecord(accessContext, q.ownerId');
    expect(emptyTrashBlock).toContain('sharedWithUids');

    const pglite = new PGlite();
    const srv = await startStage1Server(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });
    await setAssignedVisibilityMode(srv.baseUrl);

    for (const mod of ['companies', 'contacts', 'deals', 'activities', 'quotes']) {
      const seed = await postOp(srv.baseUrl, 'tok-admin', {
        operationId: `op_trash_seed_${mod}`,
        module: mod,
        recordId: `${mod}_trash_s2`,
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: `${mod}_trash_s2`,
          ownerId: 'uid_staff_2',
          isDeleted: true,
        },
      });
      expect(seed.status).toBe(200);
      const rev = Number((seed.json.record as { currentRevision: number }).currentRevision);

      const staffDel = await postOp(srv.baseUrl, 'tok-staff-1', {
        operationId: `op_trash_del_${mod}`,
        module: mod,
        recordId: `${mod}_trash_s2`,
        opType: 'delete',
        baseRevision: rev,
        payload: { id: `${mod}_trash_s2`, ownerId: 'uid_staff_2' },
      });
      expect(staffDel.status).toBe(403);
    }
  });

  it('12 & 13. Intentional identical CSV re-import works after deletion; retrying same import deduplicates', async () => {
    const pglite = new PGlite();
    const srv = await startStage1Server(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    const csvRow = { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' };

    // Import 1 generates a recordId and a per-import actionId
    const imp1 = createLogicalActionId('imp_ct');
    const row1 = { id: 'ct_csv_1', ...csvRow };
    const key1 = buildDeterministicIdempotencyKey([
      'import_contact',
      WS_ID,
      imp1,
      csvRow.email,
      csvRow.firstName.toLowerCase(),
      csvRow.lastName.toLowerCase(),
      '0',
    ]);

    const first = await postBatch(srv.baseUrl, 'tok-admin', [
      {
        operationId: key1,
        module: 'contacts',
        recordId: row1.id,
        opType: 'create',
        baseRevision: 0,
        payload: row1,
      },
    ]);
    expect((first.json.results as Array<{ status: string }>)[0].status).toBe('accepted');

    // Retry exact same Import 1 -> duplicate (no duplication)
    const retry = await postBatch(srv.baseUrl, 'tok-admin', [
      {
        operationId: key1,
        module: 'contacts',
        recordId: row1.id,
        opType: 'create',
        baseRevision: 0,
        payload: row1,
      },
    ]);
    expect((retry.json.results as Array<{ status: string }>)[0].status).toBe('duplicate');

    // Delete first imported contact
    const recAfterImp1 = await getRecord(srv.syncHub, 'contacts', row1.id);
    const del = await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_del_csv_1',
      module: 'contacts',
      recordId: row1.id,
      opType: 'delete',
      baseRevision: recAfterImp1?.currentRevision ?? 1,
      payload: { id: row1.id },
    });
    expect(del.status).toBe(200);

    // Import 2 (new logical action ID + new contact ID, identical CSV row data) -> accepted cleanly!
    const imp2 = createLogicalActionId('imp_ct');
    expect(imp2).not.toBe(imp1);
    const row2 = { id: 'ct_csv_2', ...csvRow };
    const key2 = buildDeterministicIdempotencyKey([
      'import_contact',
      WS_ID,
      imp2,
      csvRow.email,
      csvRow.firstName.toLowerCase(),
      csvRow.lastName.toLowerCase(),
      '0',
    ]);
    expect(key2).not.toBe(key1);

    const second = await postBatch(srv.baseUrl, 'tok-admin', [
      {
        operationId: key2,
        module: 'contacts',
        recordId: row2.id,
        opType: 'create',
        baseRevision: 0,
        payload: row2,
      },
    ]);
    expect((second.json.results as Array<{ status: string }>)[0].status).toBe('accepted');
    const reimported = await getRecord(srv.syncHub, 'contacts', row2.id);
    expect(reimported?.isDeleted).toBe(false);
    expect(reimported?.data?.email).toBe('ada@example.com');
  });

  it('14. Concurrent notification writes do not restore stale UI state and gate saved status accurately', () => {
    const useCrmDataSrc = fs.readFileSync(path.resolve('src/hooks/useCrmData.ts'), 'utf8');

    const pushStart = useCrmDataSrc.indexOf('const pushTeamNotification =');
    expect(pushStart).toBeGreaterThan(-1);
    const pushBlock = useCrmDataSrc.slice(pushStart, pushStart + 4200);
    expect(pushBlock).toContain('removeNotificationById');
    expect(pushBlock).toContain('snap.pendingMemoryDraftsCount === 0');
    expect(pushBlock).not.toContain('setTeamNotifications(prevItems)');

    const markStart = useCrmDataSrc.indexOf('const markTeamNotificationsRead =');
    expect(markStart).toBeGreaterThan(-1);
    const markBlock = useCrmDataSrc.slice(markStart, markStart + 3800);
    expect(markBlock).toContain("setSyncStatus('error')");
    expect(markBlock).toContain('latestCrmStateRef.current.teamNotifications');
  });

  it('15. Failed batch operations preserve full retry metadata including baseSnapshot', async () => {
    const pglite = new PGlite();
    const srv = await startStage1Server(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    const realFetch = srv.makeFetch();
    let failBatch = true;
    const capturedRetryBodies: Array<Record<string, unknown>> = [];

    const interceptFetch: typeof fetch = async (input, init) => {
      const urlStr =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (failBatch && urlStr.includes('/sync/operations/batch')) {
        return new Response(JSON.stringify({ error: 'Temporary outage' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (!failBatch && urlStr.includes('/sync/operations') && !urlStr.includes('/batch')) {
        if (init?.body && typeof init.body === 'string') {
          capturedRetryBodies.push(JSON.parse(init.body) as Record<string, unknown>);
        }
      }
      return realFetch(input, init);
    };

    const ctrl = makeController({ fetchImpl: interceptFetch, token: 'tok-admin' });
    closers.push(async () => ctrl.destroy());
    await ctrl.initializeAndRestore();

    const baseSnapshot = { id: 'deal_retry_1', title: 'Original Deal', value: 100 };

    // First seed the deal cleanly via real server and refresh controller revision cache
    const seed = await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_seed_retry_deal',
      module: 'deals',
      recordId: 'deal_retry_1',
      opType: 'create',
      baseRevision: 0,
      payload: baseSnapshot,
    });
    expect(seed.status).toBe(200);
    const rev1 = Number((seed.json.record as { currentRevision: number }).currentRevision);
    await ctrl.initializeAndRestore();

    const batchRes = await ctrl.commitDirectBatch([
      {
        entityType: 'deal',
        operation: 'update',
        recordId: 'deal_retry_1',
        payload: { id: 'deal_retry_1', title: 'Updated Deal', value: 250 },
        baseSnapshot,
        changedFields: ['title', 'value'],
        idempotencyKey: 'idem_batch_retry_base_snap_1',
      },
    ]);
    expect(batchRes.allConfirmed).toBe(false);
    expect(batchRes.transientFailureCount).toBe(1);

    // Recover and flush pending drafts
    failBatch = false;
    const retryRes = await ctrl.retryPendingDrafts();
    expect(retryRes.confirmedCount).toBe(1);
    expect(capturedRetryBodies).toHaveLength(1);
    expect(capturedRetryBodies[0].operationId).toBe('idem_batch_retry_base_snap_1');
    expect(capturedRetryBodies[0].baseSnapshot).toEqual(baseSnapshot);
    expect(capturedRetryBodies[0].baseRevision).toBe(rev1);
  });

  it('16. Repeated workspace backup restore persists automations & outboundWebhooks without breaking retry idempotency', async () => {
    const useCrmDataSrc = fs.readFileSync(path.resolve('src/hooks/useCrmData.ts'), 'utf8');
    const restoreStart = useCrmDataSrc.indexOf('const restoreWorkspaceBackup =');
    expect(restoreStart).toBeGreaterThan(-1);
    const restoreBlock = useCrmDataSrc.slice(restoreStart, restoreStart + 30000);
    expect(restoreBlock).toContain('cleanAutomations');
    expect(restoreBlock).toContain('cleanOutboundWebhooks');
    expect(restoreBlock).toContain("createLogicalActionId('rst_bak')");

    const pglite = new PGlite();
    const srv = await startStage1Server(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    const autoRec = { id: 'auto_1', name: 'Lead Auto', enabled: true };
    const whRec = { id: 'wh_1', url: 'https://hooks.example.test/crm', enabled: true };

    const run1Id = createLogicalActionId('rst_bak');
    const r1 = await postBatch(srv.baseUrl, 'tok-admin', [
      {
        operationId: buildDeterministicIdempotencyKey([
          'restore_auto',
          WS_ID,
          run1Id,
          autoRec.id,
        ]),
        module: 'automations',
        recordId: autoRec.id,
        opType: 'create',
        baseRevision: 0,
        payload: autoRec,
      },
      {
        operationId: buildDeterministicIdempotencyKey([
          'restore_whk',
          WS_ID,
          run1Id,
          whRec.id,
        ]),
        module: 'outboundWebhooks',
        recordId: whRec.id,
        opType: 'create',
        baseRevision: 0,
        payload: whRec,
      },
    ]);
    expect(r1.status).toBe(200);
    expect((r1.json.results as Array<{ ok: boolean }>).every((x) => x.ok)).toBe(true);

    // Edit automation
    const recAuto = await getRecord(srv.syncHub, 'automations', autoRec.id);
    const edit = await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_edit_auto_1',
      module: 'automations',
      recordId: autoRec.id,
      opType: 'update',
      baseRevision: recAuto?.currentRevision ?? 1,
      payload: { ...autoRec, name: 'Edited Auto' },
    });
    expect(edit.status).toBe(200);

    // Repeat restore with same backup content -> new logical action ID reapplies original name
    const run2Id = createLogicalActionId('rst_bak');
    expect(run2Id).not.toBe(run1Id);
    const editedRev = Number((edit.json.record as { currentRevision: number }).currentRevision);
    const r2Key = buildDeterministicIdempotencyKey(['restore_auto', WS_ID, run2Id, autoRec.id]);
    const r2 = await postBatch(srv.baseUrl, 'tok-admin', [
      {
        operationId: r2Key,
        module: 'automations',
        recordId: autoRec.id,
        opType: 'update',
        baseRevision: editedRev,
        payload: autoRec,
      },
    ]);
    expect((r2.json.results as Array<{ status: string }>)[0].status).toBe('accepted');

    const finalAuto = await getRecord(srv.syncHub, 'automations', autoRec.id);
    const finalWh = await getRecord(srv.syncHub, 'outboundWebhooks', whRec.id);
    expect(finalAuto?.data?.name).toBe('Lead Auto');
    expect(finalWh?.data?.url).toBe('https://hooks.example.test/crm');

    // Retry of run2 returns duplicate (no re-apply)
    const r2Retry = await postBatch(srv.baseUrl, 'tok-admin', [
      {
        operationId: r2Key,
        module: 'automations',
        recordId: autoRec.id,
        opType: 'update',
        baseRevision: editedRev,
        payload: autoRec,
      },
    ]);
    expect((r2Retry.json.results as Array<{ status: string }>)[0].status).toBe('duplicate');
  });
});
