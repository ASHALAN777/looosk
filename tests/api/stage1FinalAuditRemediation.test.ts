import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server.ts';
import {
  applySyncRecordsOntoSnapshot,
  createCloudArchiveEngine,
  type CloudArchiveConnectionBroker,
} from '../../src/lib/cloudArchiveEngine.ts';
import type { VerifiedCaller } from '../../src/lib/firestoreApi.ts';
import { createInMemoryHandoverStoreForTests } from '../../src/lib/handoverPersistence.ts';
import {
  applyConfirmedRecordToSnapshot,
  createEmptyWorkspaceSnapshot,
} from '../../src/lib/pgCrmMapper.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { filterSnapshotForCallerVisibility } from '../../src/lib/serverByosBroker.ts';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter.ts';
import { WorkspaceSyncController } from '../../src/lib/syncClient.ts';
import { createSyncSseBroker } from '../../src/lib/syncSseBroker.ts';
import { TeamHubService } from '../../src/lib/teamHubService.ts';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm.ts';

function createTestPgliteExecutor(pglite: PGlite): PostgresExecutor {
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

function createDisconnectedDriveBroker(): CloudArchiveConnectionBroker {
  return {
    async resolveActiveCloudConnection() {
      return null;
    },
    async uploadBinaryBuffer() {
      throw new Error('Google Drive is disconnected in Stage 1.');
    },
    async downloadBinaryBuffer() {
      throw new Error('Google Drive is disconnected in Stage 1.');
    },
  };
}

interface HarnessUser {
  uid: string;
  email: string;
  displayName: string;
  role: 'company_admin' | 'company_staff';
  workspaceId: string;
}

const WS_ID = 'ws_stage1_final_audit';

const USERS: Record<string, HarnessUser> = {
  'tok-admin': {
    uid: 'uid_admin',
    email: 'admin@veylo.test',
    displayName: 'Workspace Admin',
    role: 'company_admin',
    workspaceId: WS_ID,
  },
  'tok-staff-1': {
    uid: 'uid_staff_1',
    email: 'staff1@veylo.test',
    displayName: 'Staff One',
    role: 'company_staff',
    workspaceId: WS_ID,
  },
  'tok-staff-2': {
    uid: 'uid_staff_2',
    email: 'staff2@veylo.test',
    displayName: 'Staff Two',
    role: 'company_staff',
    workspaceId: WS_ID,
  },
};

function openRawSseStream(url: string): {
  chunks: string[];
  waitForSubstring: (needle: string, timeoutMs?: number) => Promise<void>;
  waitForClose: (timeoutMs?: number) => Promise<void>;
  getStatus: () => Promise<number>;
  close: () => void;
} {
  const chunks: string[] = [];
  let closed = false;
  const closeListeners: Array<() => void> = [];
  const dataListeners: Array<() => void> = [];
  let resolveStatus!: (status: number) => void;
  const statusPromise = new Promise<number>((r) => {
    resolveStatus = r;
  });

  const req = http.get(url, (res) => {
    resolveStatus(res.statusCode || 0);
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      chunks.push(chunk);
      for (const fn of dataListeners) fn();
    });
    res.on('end', () => {
      closed = true;
      for (const fn of closeListeners) fn();
    });
    res.on('close', () => {
      closed = true;
      for (const fn of closeListeners) fn();
    });
  });
  req.on('error', () => {
    closed = true;
    for (const fn of closeListeners) fn();
  });

  return {
    chunks,
    getStatus: () => statusPromise,
    async waitForSubstring(needle: string, timeoutMs = 4_000) {
      if (chunks.join('').includes(needle)) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for SSE chunk containing "${needle}". Got:\n${chunks.join('')}`));
        }, timeoutMs);
        const check = () => {
          if (chunks.join('').includes(needle)) {
            clearTimeout(timer);
            resolve();
          }
        };
        dataListeners.push(check);
      });
    },
    async waitForClose(timeoutMs = 4_000) {
      if (closed) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Timed out waiting for SSE stream to close.'));
        }, timeoutMs);
        closeListeners.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    close() {
      req.destroy();
    },
  };
}

async function startRouterHarness(pglite: PGlite) {
  const executor = createTestPgliteExecutor(pglite);
  await runPostgresSyncMigrations(executor);
  const syncHub = createPostgresSyncHub(executor);
  const sseBroker = createSyncSseBroker({ heartbeatIntervalMs: 30_000 });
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

  return {
    app,
    server,
    baseUrl,
    executor,
    syncHub,
    sseBroker,
    async postJson(pathUrl: string, token: string, body: unknown) {
      const resp = await fetch(`${baseUrl}${pathUrl}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
    },
    async getJson(pathUrl: string, token: string) {
      const resp = await fetch(`${baseUrl}${pathUrl}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return { status: resp.status, body: (await resp.json().catch(() => ({}))) as Record<string, unknown> };
    },
    async close() {
      await sseBroker.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pglite.close();
    },
  };
}

describe('Stage 1 Final Critical Security & PostgreSQL Persistence Remediation', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  // =========================================================================
  // 1. HIGH: Prevent Staff access to outbound webhook secrets
  // =========================================================================
  it('blocks outboundWebhooks secrets from Staff across PG restore, delta, status, conflict, SSE, and snapshot filtering while preserving Admin access', async () => {
    const pglite = new PGlite();
    const h = await startRouterHarness(pglite);
    cleanups.push(() => h.close());

    // Open live SSE streams for both Admin and Staff BEFORE creating webhooks
    const adminTicketRes = await h.postJson(`/api/workspaces/${WS_ID}/sync/sse-ticket`, 'tok-admin', {});
    const staffTicketRes = await h.postJson(`/api/workspaces/${WS_ID}/sync/sse-ticket`, 'tok-staff-1', {});
    expect(adminTicketRes.status).toBe(200);
    expect(staffTicketRes.status).toBe(200);

    const adminSse = openRawSseStream(
      `${h.baseUrl}/api/workspaces/${WS_ID}/sync/events?ticket=${encodeURIComponent(String(adminTicketRes.body.ticket))}`
    );
    const staffSse = openRawSseStream(
      `${h.baseUrl}/api/workspaces/${WS_ID}/sync/events?ticket=${encodeURIComponent(String(staffTicketRes.body.ticket))}`
    );
    cleanups.push(async () => {
      adminSse.close();
      staffSse.close();
    });

    await Promise.all([adminSse.waitForSubstring('sync.ready'), staffSse.waitForSubstring('sync.ready')]);

    // Admin creates an outbound webhook with signingSecret + automation + teamActivity
    const webhookRes = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-admin', {
      operationId: 'op_wh_create_1',
      module: 'outboundWebhooks',
      recordId: 'wh_1',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'wh_1',
        name: 'CRM Lead Sync',
        url: 'https://hooks.acme.example/secret-ingest',
        events: ['contact.created'],
        signingSecret: 'whsec_ultra_secret_987654321',
        active: true,
      },
    });
    expect(webhookRes.status).toBe(200);

    const autoRes = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-admin', {
      operationId: 'op_auto_create_1',
      module: 'automations',
      recordId: 'auto_1',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'auto_1',
        name: 'Auto-assign deal',
        trigger: 'deal_won',
        actionType: 'send_notification',
        active: true,
      },
    });
    expect(autoRes.status).toBe(200);

    const teamActRes = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-staff-1', {
      operationId: 'op_team_act_1',
      module: 'teamActivity',
      recordId: 'ta_1',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'ta_1',
        type: 'share',
        actorUid: 'uid_staff_1',
        summary: 'Shared contact with team',
      },
    });
    expect(teamActRes.status).toBe(200);

    // Wait for Admin SSE to receive outboundWebhooks & teamActivity, and Staff SSE to receive teamActivity
    await adminSse.waitForSubstring('whsec_ultra_secret_987654321');
    await staffSse.waitForSubstring('ta_1');

    const staffStreamText = staffSse.chunks.join('');
    expect(staffStreamText).not.toContain('whsec_ultra_secret_987654321');
    expect(staffStreamText).not.toContain('https://hooks.acme.example/secret-ingest');
    expect(staffStreamText).not.toContain('"outboundWebhooks"');

    // Admin creates a genuine conflict on outboundWebhooks (update at stale baseRevision 0)
    const conflictRes = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-admin', {
      operationId: 'op_wh_conflict_1',
      module: 'outboundWebhooks',
      recordId: 'wh_1',
      opType: 'update',
      baseRevision: 0,
      payload: {
        id: 'wh_1',
        name: 'Conflicting Webhook Update',
        url: 'https://hooks.acme.example/conflict-url',
        signingSecret: 'whsec_conflict_secret_000',
      },
      changedFields: ['name', 'url', 'signingSecret'],
    });
    expect(conflictRes.status).toBe(409);
    const conflictId = String((conflictRes.body.conflict as { conflictId: string }).conflictId);

    // Staff full restore, incremental delta, and status MUST NEVER contain outboundWebhooks or signingSecret
    const staffFullRestore = await h.getJson(
      `/api/workspaces/${WS_ID}/sync/restore?forceFullSnapshot=true`,
      'tok-staff-1'
    );
    expect(staffFullRestore.status).toBe(200);
    const staffFullJson = JSON.stringify(staffFullRestore.body);
    expect(staffFullJson).not.toContain('whsec_ultra_secret_987654321');
    expect(staffFullJson).not.toContain('https://hooks.acme.example');
    expect(staffFullJson).not.toContain('whsec_conflict_secret_000');
    expect((staffFullRestore.body.snapshot as WorkspaceBackupSnapshot).outboundWebhooks).toEqual([]);
    expect((staffFullRestore.body.snapshot as WorkspaceBackupSnapshot).automations).toHaveLength(1);
    expect((staffFullRestore.body.snapshot as WorkspaceBackupSnapshot).teamActivity).toHaveLength(1);
    expect(staffFullRestore.body.openConflicts).toEqual([]);

    const staffDeltaRestore = await h.getJson(
      `/api/workspaces/${WS_ID}/sync/restore?localVerifiedWatermark=0&localLastSeqNo=0`,
      'tok-staff-1'
    );
    expect(staffDeltaRestore.status).toBe(200);
    expect(staffDeltaRestore.body.mode).toBe('incremental_delta');
    const staffDeltaJson = JSON.stringify(staffDeltaRestore.body);
    expect(staffDeltaJson).not.toContain('whsec_ultra_secret_987654321');
    expect(staffDeltaJson).not.toContain('https://hooks.acme.example');
    expect(staffDeltaRestore.body.openConflicts).toEqual([]);

    const staffStatus = await h.getJson(`/api/workspaces/${WS_ID}/sync/status`, 'tok-staff-1');
    expect(staffStatus.status).toBe(200);
    expect(staffStatus.body.openConflictCount).toBe(0);
    expect(staffStatus.body.openConflicts).toEqual([]);
    expect(JSON.stringify(staffStatus.body)).not.toContain('whsec_ultra_secret_987654321');

    // Admin sees full webhook config + conflict on restore and status
    const adminRestore = await h.getJson(
      `/api/workspaces/${WS_ID}/sync/restore?forceFullSnapshot=true`,
      'tok-admin'
    );
    expect(adminRestore.status).toBe(200);
    expect((adminRestore.body.snapshot as WorkspaceBackupSnapshot).outboundWebhooks).toHaveLength(1);
    expect(
      (adminRestore.body.snapshot as WorkspaceBackupSnapshot).outboundWebhooks?.[0]?.signingSecret
    ).toBe('whsec_ultra_secret_987654321');
    expect(adminRestore.body.openConflicts).toHaveLength(1);

    // Staff cannot mutate outboundWebhooks via single op, batch op, or conflict resolution
    const staffCreateWh = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-staff-1', {
      operationId: 'op_staff_wh_try',
      module: 'outboundWebhooks',
      recordId: 'wh_1',
      opType: 'update',
      baseRevision: 0,
      payload: { id: 'wh_1', name: 'Hacked', signingSecret: 'evil' },
      changedFields: ['name'],
    });
    expect(staffCreateWh.status).toBe(403);

    const staffBatchWh = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations/batch`, 'tok-staff-1', {
      operations: [
        {
          operationId: 'op_staff_wh_batch',
          module: 'outboundWebhooks',
          recordId: 'wh_1',
          opType: 'delete',
          baseRevision: 1,
          payload: { id: 'wh_1' },
        },
      ],
    });
    expect(staffBatchWh.status).toBe(200);
    expect(staffBatchWh.body.rejectedCount).toBe(1);
    expect((staffBatchWh.body.results as Array<{ httpStatus: number }>)[0]?.httpStatus).toBe(403);

    const staffResolveWh = await h.postJson(
      `/api/workspaces/${WS_ID}/sync/conflicts/${conflictId}/resolve`,
      'tok-staff-1',
      { strategy: 'keep_local' }
    );
    expect(staffResolveWh.status).toBe(403);

    // SSE replay for a freshly connecting Staff member must also strip outboundWebhooks & conflict count
    const staffReplayTicket = await h.postJson(`/api/workspaces/${WS_ID}/sync/sse-ticket`, 'tok-staff-2', {});
    const staffReplaySse = openRawSseStream(
      `${h.baseUrl}/api/workspaces/${WS_ID}/sync/events?ticket=${encodeURIComponent(String(staffReplayTicket.body.ticket))}&cursor=0`
    );
    cleanups.push(async () => staffReplaySse.close());
    await staffReplaySse.waitForSubstring('ta_1');
    const replayText = staffReplaySse.chunks.join('');
    expect(replayText).not.toContain('whsec_ultra_secret_987654321');
    expect(replayText).not.toContain('"outboundWebhooks"');
    expect(replayText).toContain('"openConflictCount":0');

    // Direct broker filterSnapshotForCallerVisibility test (used by /byos/snapshot)
    const rawSnap = createEmptyWorkspaceSnapshot(WS_ID);
    rawSnap.outboundWebhooks = [
      {
        id: 'wh_direct',
        ownerId: 'uid_admin',
        name: 'Direct Secret Webhook',
        url: 'https://hooks.acme.example/direct',
        events: ['deal.won'],
        signingSecret: 'whsec_direct_secret',
        enabled: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];
    const filteredForStaff = filterSnapshotForCallerVisibility(rawSnap, {
      uid: 'uid_staff_1',
      role: 'company_staff',
    });
    expect(filteredForStaff.outboundWebhooks).toEqual([]);
    const filteredForAdmin = filterSnapshotForCallerVisibility(rawSnap, {
      uid: 'uid_admin',
      role: 'company_admin',
    });
    expect(filteredForAdmin.outboundWebhooks?.[0]?.signingSecret).toBe('whsec_direct_secret');
  });

  // =========================================================================
  // 2. HIGH: Fix single-record Recycle Bin soft delete & restore persistence
  // =========================================================================
  it('verifies single-record delete methods in useCrmData.ts use soft-delete updates and restoreRecord uses operation restore', () => {
    const useCrmDataSource = fs.readFileSync(
      path.join(process.cwd(), 'src/hooks/useCrmData.ts'),
      'utf8'
    );

    const extractBlock = (fnName: string) => {
      const idx = useCrmDataSource.indexOf(`const ${fnName} =`);
      expect(idx).toBeGreaterThan(-1);
      const nextIdx = useCrmDataSource.indexOf('\n  const ', idx + 20);
      return useCrmDataSource.slice(idx, nextIdx > idx ? nextIdx : idx + 5000);
    };

    for (const fnName of ['deleteCompany', 'deleteContact', 'deleteDeal', 'deleteActivity', 'deleteQuote']) {
      const block = extractBlock(fnName);
      expect(block).toContain("operation: 'update'");
      expect(block).not.toMatch(/enqueueByosOperation\(\{[\s\S]*?operation:\s*'delete'/);
      expect(block).toContain('deletedAt, updatedAt: deletedAt');
    }

    const restoreBlock = extractBlock('restoreRecord');
    expect(restoreBlock).toContain("operation: 'restore'");
    expect(restoreBlock).toContain('deletedAt: null, updatedAt: now.toISOString()');
  });

  it('persists Trash -> Reload -> Restore -> Trash across PostgreSQL for all 5 entities, handles 503 idempotent retry, and clears stale deletedAt', async () => {
    const pglite = new PGlite();
    const h = await startRouterHarness(pglite);
    cleanups.push(() => h.close());

    const entitySpecs: Array<{
      entityType: 'company' | 'contact' | 'deal' | 'activity' | 'quote';
      module: 'companies' | 'contacts' | 'deals' | 'activities' | 'quotes';
      id: string;
      payload: Record<string, unknown>;
    }> = [
      {
        entityType: 'company',
        module: 'companies',
        id: 'comp_rb_1',
        payload: { id: 'comp_rb_1', name: 'Acme Corp', ownerId: 'uid_admin' },
      },
      {
        entityType: 'contact',
        module: 'contacts',
        id: 'cont_rb_1',
        payload: { id: 'cont_rb_1', firstName: 'Ada', lastName: 'Lovelace', ownerId: 'uid_admin' },
      },
      {
        entityType: 'deal',
        module: 'deals',
        id: 'deal_rb_1',
        payload: { id: 'deal_rb_1', title: 'Enterprise Plan', value: 5000, stage: 'Proposal', status: 'Open', ownerId: 'uid_admin' },
      },
      {
        entityType: 'activity',
        module: 'activities',
        id: 'act_rb_1',
        payload: { id: 'act_rb_1', subject: 'Kickoff Call', type: 'call', ownerId: 'uid_admin' },
      },
      {
        entityType: 'quote',
        module: 'quotes',
        id: 'quote_rb_1',
        payload: { id: 'quote_rb_1', title: 'Q1 Quote', number: 'Q-100', kind: 'quote', total: 5000, ownerId: 'uid_admin' },
      },
    ];

    let injectedFailuresRemaining = 0;
    let latestSnap = createEmptyWorkspaceSnapshot(WS_ID);
    const makeController = () =>
      new WorkspaceSyncController({
        workspaceId: WS_ID,
        workspaceKey: `${WS_ID}::uid_admin`,
        storageProvider: 'postgres',
        directPostgresMode: true,
        getAuthHeaders: async () => ({ Authorization: 'Bearer tok-admin' }),
        onRemoteStateApplied: (next) => {
          latestSnap = next;
        },
        onSyncUiStateChange: () => undefined,
        fetchImpl: async (input, init) => {
          const url = typeof input === 'string' && input.startsWith('/') ? `${h.baseUrl}${input}` : String(input);
          if (url.includes('/sync/operations') && injectedFailuresRemaining > 0) {
            injectedFailuresRemaining -= 1;
            return new Response(JSON.stringify({ error: 'Temporary PG outage' }), { status: 503 });
          }
          return fetch(url, init);
        },
      });

    const controller1 = makeController();
    cleanups.push(async () => controller1.destroy());
    await controller1.initializeAndRestore();

    // 1. Create all 5 entities -> Active
    for (const spec of entitySpecs) {
      const res = await controller1.commitDirectOperation({
        entityType: spec.entityType,
        operation: 'create',
        recordId: spec.id,
        payload: spec.payload,
      });
      expect(res.confirmed).toBe(true);
    }

    // 2. Single-record soft delete for each entity (with a 503 retry test on company delete)
    const deletedAtIso = '2026-12-20T10:00:00.000Z';
    injectedFailuresRemaining = 1;
    const failedTry = await controller1.commitDirectOperation({
      entityType: 'company',
      operation: 'update',
      recordId: 'comp_rb_1',
      payload: { ...entitySpecs[0]!.payload, deletedAt: deletedAtIso, updatedAt: deletedAtIso },
      changedFields: ['deletedAt', 'updatedAt'],
      idempotencyKey: 'idem_company_trash_once',
    });
    expect(failedTry.confirmed).toBe(false);

    // Retry with identical idempotencyKey -> accepted cleanly
    const retryCompanyTrash = await controller1.commitDirectOperation({
      entityType: 'company',
      operation: 'update',
      recordId: 'comp_rb_1',
      payload: { ...entitySpecs[0]!.payload, deletedAt: deletedAtIso, updatedAt: deletedAtIso },
      changedFields: ['deletedAt', 'updatedAt'],
      idempotencyKey: 'idem_company_trash_once',
    });
    expect(retryCompanyTrash.confirmed).toBe(true);

    // Duplicate replay of same idempotencyKey -> deduplicated without error or duplicate PG row
    const dupRes = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-admin', {
      operationId: 'op_dup_company_trash_replay',
      idempotencyKey: 'idem_company_trash_once',
      module: 'companies',
      recordId: 'comp_rb_1',
      opType: 'update',
      baseRevision: 1,
      payload: { ...entitySpecs[0]!.payload, deletedAt: deletedAtIso, updatedAt: deletedAtIso },
      changedFields: ['deletedAt', 'updatedAt'],
    });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.status).toBe('duplicate');

    for (const spec of entitySpecs.slice(1)) {
      const res = await controller1.commitDirectOperation({
        entityType: spec.entityType,
        operation: 'update',
        recordId: spec.id,
        payload: { ...spec.payload, deletedAt: deletedAtIso, updatedAt: deletedAtIso },
        changedFields: ['deletedAt', 'updatedAt'],
      });
      expect(res.confirmed).toBe(true);
    }

    // Verify PostgreSQL sync_records rows keep is_deleted = false AND data_json.deletedAt set
    const pgRows = await h.syncHub.listRecordsSince(WS_ID, 0);
    for (const spec of entitySpecs) {
      const row = pgRows.find((r) => r.module === spec.module && r.recordId === spec.id);
      expect(row).toBeDefined();
      expect(row?.isDeleted).toBe(false);
      expect(row?.data.deletedAt).toBe(deletedAtIso);
    }

    // 3. Simulate full reload into a new controller + backend router on same PGlite -> Recycle Bin survives!
    const controller2 = makeController();
    cleanups.push(async () => controller2.destroy());
    await controller2.initializeAndRestore();
    const restoredOnReload = latestSnap;
    for (const spec of entitySpecs) {
      const list = restoredOnReload[spec.module] as Array<Record<string, unknown>>;
      const rec = list.find((r) => r.id === spec.id);
      expect(rec).toBeDefined();
      expect(rec?.deletedAt).toBe(deletedAtIso);
    }

    // 4. Restore all 5 from Recycle Bin using operation: 'restore' -> clears deletedAt in memory AND PG
    const restoreIso = '2026-12-20T11:00:00.000Z';
    for (const spec of entitySpecs) {
      const restoreRes = await controller2.commitDirectOperation({
        entityType: spec.entityType,
        operation: 'restore',
        recordId: spec.id,
        payload: { ...spec.payload, deletedAt: null, updatedAt: restoreIso },
        changedFields: ['deletedAt', 'updatedAt'],
      });
      expect(restoreRes.confirmed).toBe(true);
    }

    // Check in-memory snapshot immediately after restore has NO stale deletedAt
    const memSnapAfterRestore = controller2.getInMemorySnapshot();
    expect(memSnapAfterRestore).not.toBeNull();
    for (const spec of entitySpecs) {
      const activeList = memSnapAfterRestore![spec.module] as Array<Record<string, unknown>>;
      const activeRec = activeList.find((r) => r.id === spec.id);
      expect(activeRec).toBeDefined();
      expect(activeRec?.deletedAt).toBeUndefined();
    }

    // Check a brand new browser reload from PG shows all 5 Active with no deletedAt
    const controller3 = makeController();
    cleanups.push(async () => controller3.destroy());
    await controller3.initializeAndRestore();
    const afterRestoreReload = latestSnap;
    for (const spec of entitySpecs) {
      const activeList = afterRestoreReload![spec.module] as Array<Record<string, unknown>>;
      const activeRec = activeList.find((r) => r.id === spec.id);
      expect(activeRec).toBeDefined();
      expect(activeRec?.deletedAt).toBeUndefined();
    }

    // 5. Re-trash after restore -> Recycle Bin again, and confirm baseline snapshot stale deletedAt is cleared
    const secondTrashIso = '2026-12-20T12:00:00.000Z';
    const reTrashRes = await controller3.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cont_rb_1',
      payload: { ...entitySpecs[1]!.payload, deletedAt: secondTrashIso, updatedAt: secondTrashIso },
      changedFields: ['deletedAt', 'updatedAt'],
    });
    expect(reTrashRes.confirmed).toBe(true);

    // Verify applyConfirmedRecordToSnapshot + applySyncRecordsOntoSnapshot clear stale baseline deletedAt on restore
    const baselineWithTrash = createEmptyWorkspaceSnapshot(WS_ID);
    baselineWithTrash.companies = [
      { id: 'comp_rb_1', name: 'Acme Corp', ownerId: 'uid_admin', deletedAt: deletedAtIso } as never,
    ];
    const mapperRestored = applyConfirmedRecordToSnapshot(baselineWithTrash, {
      workspaceId: WS_ID,
      module: 'companies',
      recordId: 'comp_rb_1',
      opType: 'restore',
      data: { id: 'comp_rb_1', name: 'Acme Corp', ownerId: 'uid_admin' },
    });
    expect(mapperRestored.companies[0]?.deletedAt).toBeUndefined();

    const engineRestored = applySyncRecordsOntoSnapshot({
      workspaceId: WS_ID,
      baselineSnapshot: baselineWithTrash,
      records: [
        {
          workspaceId: WS_ID,
          module: 'companies',
          recordId: 'comp_rb_1',
          currentRevision: 3,
          fieldRevisions: {},
          lastSeqNo: 99,
          lastOperationId: 'op_restore_engine_test',
          isDeleted: false,
          ownerUid: 'uid_admin',
          deletedAt: null,
          updatedAt: restoreIso,
          data: { id: 'comp_rb_1', name: 'Acme Corp', ownerId: 'uid_admin' },
        },
      ],
      nowIso: restoreIso,
    });
    expect(engineRestored.snapshot.companies[0]?.deletedAt).toBeUndefined();
  });

  // =========================================================================
  // 3. HIGH: Close view-only collaborator opType: 'restore' bypass
  // =========================================================================
  it('blocks view-only collaborators across create, update, delete, and restore on active and trashed records in single, batch, and conflict-resolve routes', async () => {
    const pglite = new PGlite();
    const h = await startRouterHarness(pglite);
    cleanups.push(() => h.close());

    // Test across both 'assigned' and 'all' visibility modes
    for (const visMode of ['assigned', 'all'] as const) {
      const wsRes = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-admin', {
        operationId: `op_ws_vis_${visMode}`,
        module: 'workspace',
        recordId: WS_ID,
        opType: 'settings_update',
        baseRevision: visMode === 'assigned' ? 0 : 1,
        payload: { id: WS_ID, staffVisibilityMode: visMode },
      });
      expect(wsRes.status).toBe(200);

      const activeId = `cont_active_${visMode}`;
      const trashedId = `cont_trashed_${visMode}`;
      const softDeletedId = `cont_soft_trash_${visMode}`;

      // Owner (staff1) creates active record with staff2 as view-only collaborator
      const createActive = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-staff-1', {
        operationId: `op_create_active_${visMode}`,
        module: 'contacts',
        recordId: activeId,
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: activeId,
          firstName: 'Protected',
          lastName: 'Contact',
          ownerId: 'uid_staff_1',
          sharedWithUids: ['uid_staff_2'],
          collaborators: [{ uid: 'uid_staff_2', email: 'staff2@veylo.test', permission: 'view' }],
        },
      });
      expect(createActive.status).toBe(200);

      // Owner (staff1) creates record and hard-deletes it (sync_records.is_deleted = true)
      await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-staff-1', {
        operationId: `op_create_trashed_${visMode}`,
        module: 'contacts',
        recordId: trashedId,
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: trashedId,
          firstName: 'HardDeleted',
          lastName: 'Target',
          ownerId: 'uid_staff_1',
          sharedWithUids: ['uid_staff_2'],
          collaborators: [{ uid: 'uid_staff_2', email: 'staff2@veylo.test', permission: 'view' }],
        },
      });
      await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-staff-1', {
        operationId: `op_del_trashed_${visMode}`,
        module: 'contacts',
        recordId: trashedId,
        opType: 'delete',
        baseRevision: 1,
        payload: { id: trashedId },
      });

      // Owner (staff1) creates soft-trashed Recycle Bin record (deletedAt set)
      await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-staff-1', {
        operationId: `op_create_soft_${visMode}`,
        module: 'contacts',
        recordId: softDeletedId,
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: softDeletedId,
          firstName: 'SoftTrashed',
          lastName: 'Target',
          ownerId: 'uid_staff_1',
          sharedWithUids: ['uid_staff_2'],
          collaborators: [{ uid: 'uid_staff_2', email: 'staff2@veylo.test', permission: 'view' }],
          deletedAt: '2026-12-20T09:00:00.000Z',
        },
      });

      const opsBefore = await h.syncHub.listOperationsSince(WS_ID, 0, 500);

      // View-only collaborator (staff2) is blocked from create, update, delete, and restore on BOTH active & trashed records
      for (const targetId of [activeId, trashedId, softDeletedId]) {
        for (const opType of ['create', 'update', 'delete', 'restore'] as const) {
          const attempt = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-staff-2', {
            operationId: `op_vonly_${visMode}_${targetId}_${opType}`,
            module: 'contacts',
            recordId: targetId,
            opType,
            baseRevision: 0,
            payload: {
              id: targetId,
              firstName: 'TamperedByViewOnly',
              ownerId: 'uid_staff_1',
              deletedAt: opType === 'restore' ? null : undefined,
            },
          });
          expect(attempt.status).toBe(403);
        }
      }

      // Batch endpoint also blocks view-only collaborator across restore & update
      const batchAttempt = await h.postJson(
        `/api/workspaces/${WS_ID}/sync/operations/batch`,
        'tok-staff-2',
        {
          operations: [
            {
              operationId: `op_vonly_batch_restore_${visMode}`,
              module: 'contacts',
              recordId: trashedId,
              opType: 'restore',
              baseRevision: 0,
              payload: { id: trashedId, firstName: 'Tampered', deletedAt: null },
            },
            {
              operationId: `op_vonly_batch_update_${visMode}`,
              module: 'contacts',
              recordId: activeId,
              opType: 'update',
              baseRevision: 1,
              payload: { id: activeId, firstName: 'Tampered' },
            },
          ],
        }
      );
      expect(batchAttempt.status).toBe(200);
      expect(batchAttempt.body.rejectedCount).toBe(2);
      expect(batchAttempt.body.acceptedCount).toBe(0);

      const opsAfter = await h.syncHub.listOperationsSince(WS_ID, 0, 500);
      expect(opsAfter.length).toBe(opsBefore.length);
    }

    // Conflict resolution (restore_deleted & keep_local) also blocks view-only collaborator
    // First seed an open conflict by Admin on cont_active_assigned (baseRevision: 0)
    const seededConflict = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-admin', {
      operationId: 'op_seed_vonly_conflict',
      module: 'contacts',
      recordId: 'cont_active_assigned',
      opType: 'update',
      baseRevision: 0,
      payload: { id: 'cont_active_assigned', firstName: 'AdminEdit', ownerId: 'uid_staff_1' },
      changedFields: ['firstName'],
    });
    expect(seededConflict.status).toBe(409);
    const conflictId = String((seededConflict.body.conflict as { conflictId: string }).conflictId);

    const resolveByViewOnly = await h.postJson(
      `/api/workspaces/${WS_ID}/sync/conflicts/${conflictId}/resolve`,
      'tok-staff-2',
      { strategy: 'restore_deleted', mergedData: { firstName: 'ViewOnlyBypass' } }
    );
    expect(resolveByViewOnly.status).toBe(403);
    const openAfterDeny = await h.syncHub.listOpenConflicts(WS_ID);
    expect(openAfterDeny.some((c) => c.conflictId === conflictId)).toBe(true);

    // Owner (staff1) and Admin can legitimately restore their trashed records
    const ownerRestore = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-staff-1', {
      operationId: 'op_owner_restore_ok',
      module: 'contacts',
      recordId: 'cont_trashed_assigned',
      opType: 'restore',
      baseRevision: 2,
      payload: { id: 'cont_trashed_assigned', firstName: 'RestoredByOwner', deletedAt: null },
    });
    expect(ownerRestore.status).toBe(200);

    const adminRestore = await h.postJson(`/api/workspaces/${WS_ID}/sync/operations`, 'tok-admin', {
      operationId: 'op_admin_restore_ok',
      module: 'contacts',
      recordId: 'cont_soft_trash_all',
      opType: 'restore',
      baseRevision: 1,
      payload: { id: 'cont_soft_trash_all', firstName: 'RestoredByAdmin', deletedAt: null },
    });
    expect(adminRestore.status).toBe(200);
  });

  // =========================================================================
  // 4. MEDIUM: Immediate SSE termination & permission invalidation
  // =========================================================================
  it('immediately terminates revoked/suspended Staff SSE streams, invalidates pre-minted tickets, and disconnects non-admin streams on role updates', async () => {
    const pglite = new PGlite();
    const executor = createTestPgliteExecutor(pglite);
    await runPostgresSyncMigrations(executor);

    const teamHub = new TeamHubService();
    const handoverStore = createInMemoryHandoverStoreForTests();
    const wsId = 'ws_sse_revocation';
    const callers: Record<string, VerifiedCaller> = {
      'tok-owner': {
        uid: 'uid_owner',
        email: 'owner@sse.test',
        displayName: 'Owner',
        emailVerified: true,
        companyId: wsId,
        role: 'company_admin',
      },
      'tok-staff-a': {
        uid: 'uid_staff_a',
        email: 'staff-a@sse.test',
        displayName: 'Staff A',
        emailVerified: true,
        companyId: wsId,
        role: 'company_staff',
      },
      'tok-staff-b': {
        uid: 'uid_staff_b',
        email: 'staff-b@sse.test',
        displayName: 'Staff B',
        emailVerified: true,
        companyId: wsId,
        role: 'company_staff',
      },
    };

    teamHub.getOrSeedWorkspace(wsId, {
      ownerId: 'uid_owner',
      ownerEmail: 'owner@sse.test',
      ownerName: 'Owner',
      plan: 'team',
      licenseStatus: 'active',
      baseSeats: 5,
    });
    // Add active Staff A & Staff B via direct member invite acceptance
    const invA = teamHub.createInvite(
      wsId,
      { uid: 'uid_owner', email: 'owner@sse.test', role: 'company_admin', companyId: wsId },
      { email: 'staff-a@sse.test' }
    );
    teamHub.acceptInvite(wsId, invA.code, {
      uid: 'uid_staff_a',
      email: 'staff-a@sse.test',
      displayName: 'Staff A',
    });
    const invB = teamHub.createInvite(
      wsId,
      { uid: 'uid_owner', email: 'owner@sse.test', role: 'company_admin', companyId: wsId },
      { email: 'staff-b@sse.test' }
    );
    teamHub.acceptInvite(wsId, invB.code, {
      uid: 'uid_staff_b',
      email: 'staff-b@sse.test',
      displayName: 'Staff B',
    });

    handoverStore.seedMember({
      uid: 'uid_staff_a',
      workspaceId: wsId,
      companyId: wsId,
      email: 'staff-a@sse.test',
      displayName: 'Staff A',
      role: 'company_staff',
      status: 'active',
      handoverPending: false,
      handoverOperationId: null,
      handoverStage: null,
      handoverReason: null,
      handoverReplacementUid: null,
      handoverSuspendedAt: null,
      handoverCompletedAt: null,
      updatedAt: new Date().toISOString(),
    });
    handoverStore.seedMember({
      uid: 'uid_staff_b',
      workspaceId: wsId,
      companyId: wsId,
      email: 'staff-b@sse.test',
      displayName: 'Staff B',
      role: 'company_staff',
      status: 'active',
      handoverPending: false,
      handoverOperationId: null,
      handoverStage: null,
      handoverReason: null,
      handoverReplacementUid: null,
      handoverSuspendedAt: null,
      handoverCompletedAt: null,
      updatedAt: new Date().toISOString(),
    });

    const app = await createApp({
      postgresExecutor: executor,
      enableVite: false,
      startArchiveScheduler: false,
      requireAuthForPaidRoutes: false,
      teamHubService: teamHub,
      handoverPersistenceStore: handoverStore,
      firestoreApi: {
        verifyToken: async (token: string) => callers[token] || null,
      },
      checkWorkspaceMember: async (targetWs, uid) => {
        if (targetWs !== wsId) return 'none';
        if (uid === 'uid_owner') return 'owner';
        const st = teamHub.getMemberLiveStatus(targetWs, uid);
        return st === 'active' ? 'active' : 'inactive';
      },
    });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await (app.locals.syncSseBroker as { close: () => Promise<void> } | null)?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pglite.close();
    });

    // Connect Admin, Staff A, and Staff B to SSE; also mint a spare unused ticket for Staff A before suspension
    const adminTicketResp = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/sync/sse-ticket`)
      .set('Authorization', 'Bearer tok-owner')
      .send({});
    const staffATicket1 = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/sync/sse-ticket`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({});
    const staffAPreMintedTicket = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/sync/sse-ticket`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({});
    const staffBTicket1 = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/sync/sse-ticket`)
      .set('Authorization', 'Bearer tok-staff-b')
      .send({});

    expect(adminTicketResp.status).toBe(200);
    expect(staffATicket1.status).toBe(200);
    expect(staffAPreMintedTicket.status).toBe(200);
    expect(staffBTicket1.status).toBe(200);

    const adminSse = openRawSseStream(
      `${baseUrl}/api/workspaces/${wsId}/sync/events?ticket=${encodeURIComponent(adminTicketResp.body.ticket)}`
    );
    const staffASse = openRawSseStream(
      `${baseUrl}/api/workspaces/${wsId}/sync/events?ticket=${encodeURIComponent(staffATicket1.body.ticket)}`
    );
    const staffBSse = openRawSseStream(
      `${baseUrl}/api/workspaces/${wsId}/sync/events?ticket=${encodeURIComponent(staffBTicket1.body.ticket)}`
    );
    cleanups.push(async () => {
      adminSse.close();
      staffASse.close();
      staffBSse.close();
    });

    await Promise.all([
      adminSse.waitForSubstring('sync.ready'),
      staffASse.waitForSubstring('sync.ready'),
      staffBSse.waitForSubstring('sync.ready'),
    ]);

    // Before suspension, Staff A receives normal workspace events
    const preOp = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/sync/operations`)
      .set('Authorization', 'Bearer tok-owner')
      .send({
        operationId: 'op_before_suspend',
        module: 'contacts',
        recordId: 'cont_sse_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cont_sse_1', firstName: 'BeforeSuspend', ownerId: 'uid_owner' },
      });
    expect(preOp.status).toBe(200);
    await staffASse.waitForSubstring('BeforeSuspend');

    // A) PATCH team/members/:uid status=suspended -> immediately terminates Staff A's SSE stream
    const suspendA = await request(baseUrl)
      .patch(`/api/workspaces/${wsId}/team/members/uid_staff_a`)
      .set('Authorization', 'Bearer tok-owner')
      .send({ status: 'suspended' });
    expect(suspendA.status).toBe(200);

    await staffASse.waitForClose();
    expect(staffASse.chunks.join('')).toContain('sync.session_invalidated');

    // Subsequent CRM write MUST NOT reach Staff A, while Staff B & Admin still receive it
    const afterSuspendOp = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/sync/operations`)
      .set('Authorization', 'Bearer tok-owner')
      .send({
        operationId: 'op_after_suspend_a',
        module: 'contacts',
        recordId: 'cont_sse_secret_post',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cont_sse_secret_post', firstName: 'SecretPostSuspend', ownerId: 'uid_owner' },
      });
    expect(afterSuspendOp.status).toBe(200);
    await Promise.all([
      adminSse.waitForSubstring('SecretPostSuspend'),
      staffBSse.waitForSubstring('SecretPostSuspend'),
    ]);
    expect(staffASse.chunks.join('')).not.toContain('SecretPostSuspend');

    // Suspended Staff A cannot request a new ticket OR redeem the pre-minted ticket
    const deniedNewTicket = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/sync/sse-ticket`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({});
    expect(deniedNewTicket.status).toBe(403);

    const deniedPreMinted = await request(baseUrl)
      .get(`/api/workspaces/${wsId}/sync/events`)
      .query({ ticket: staffAPreMintedTicket.body.ticket });
    expect([401, 403]).toContain(deniedPreMinted.status);

    // B) Custom role creation/update immediately disconnects active non-admin SSE streams (Staff B), while Admin stays connected
    const createRole = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/team/custom-roles`)
      .set('Authorization', 'Bearer tok-owner')
      .send({
        name: 'Restricted Closer',
        permissions: ['create_leads', 'manage_deals'],
      });
    expect(createRole.status).toBe(201);
    await staffBSse.waitForClose();
    expect(staffBSse.chunks.join('')).toContain('permissions_changed');

    // Reconnect Staff B cleanly after permission change, then test emergency-suspend
    const staffBTicket2 = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/sync/sse-ticket`)
      .set('Authorization', 'Bearer tok-staff-b')
      .send({});
    expect(staffBTicket2.status).toBe(200);
    const staffBSse2 = openRawSseStream(
      `${baseUrl}/api/workspaces/${wsId}/sync/events?ticket=${encodeURIComponent(staffBTicket2.body.ticket)}`
    );
    cleanups.push(async () => staffBSse2.close());
    await staffBSse2.waitForSubstring('sync.ready');

    const emergSuspendB = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/team/members/uid_staff_b/emergency-suspend`)
      .set('Authorization', 'Bearer tok-owner')
      .send({
        operationId: `emerg_${crypto.randomBytes(4).toString('hex')}`,
        reason: 'Offboarding security check',
      });
    expect(emergSuspendB.status).toBe(200);
    await staffBSse2.waitForClose();
    expect(staffBSse2.chunks.join('')).toContain('access_revoked');

    // Confirm Admin SSE stream remained alive through all Staff revocations & role updates
    const adminPingOp = await request(baseUrl)
      .post(`/api/workspaces/${wsId}/sync/operations`)
      .set('Authorization', 'Bearer tok-owner')
      .send({
        operationId: 'op_admin_still_connected',
        module: 'contacts',
        recordId: 'cont_admin_alive',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cont_admin_alive', firstName: 'AdminAlive', ownerId: 'uid_owner' },
      });
    expect(adminPingOp.status).toBe(200);
    await adminSse.waitForSubstring('AdminAlive');
    expect(staffBSse2.chunks.join('')).not.toContain('AdminAlive');
  });
});
