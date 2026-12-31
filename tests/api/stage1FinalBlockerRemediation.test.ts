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
import {
  getPostgresMigrationStatus,
  runPostgresSyncMigrations,
} from '../../src/lib/postgresMigrations.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub, type PostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { canDeleteSharedRecord, canEditSharedRecord, canViewAuditLogs } from '../../src/lib/rbac.ts';
import { filterSnapshotForCallerVisibility } from '../../src/lib/serverByosBroker.ts';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter.ts';
import { WorkspaceSyncController } from '../../src/lib/syncClient.ts';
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

const WS_ID = 'ws_blocker_rem';

const USERS = {
  'tok-admin': {
    uid: 'uid_admin',
    email: 'admin@veylo.test',
    displayName: 'Workspace Admin',
    role: 'company_admin' as const,
    workspaceId: WS_ID,
  },
  'tok-staff-1': {
    uid: 'uid_staff_1',
    email: 'staff1@veylo.test',
    displayName: 'Staff One',
    role: 'company_staff' as const,
    workspaceId: WS_ID,
  },
  'tok-staff-2': {
    uid: 'uid_staff_2',
    email: 'staff2@veylo.test',
    displayName: 'Staff Two',
    role: 'company_staff' as const,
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

async function startTestServer(pglite: PGlite) {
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
        const u = USERS[token as keyof typeof USERS];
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
    executor,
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

async function postOp(baseUrl: string, token: string, body: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/workspaces/${WS_ID}/sync/operations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function postBatch(
  baseUrl: string,
  token: string,
  operations: Array<Record<string, unknown>>
) {
  const res = await fetch(`${baseUrl}/api/workspaces/${WS_ID}/sync/operations/batch`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ operations }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function openSseStream(baseUrl: string, token: string, cursor = 0) {
  const ticketRes = await fetch(`${baseUrl}/api/workspaces/${WS_ID}/sync/sse-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(ticketRes.status).toBe(200);
  const { ticket } = (await ticketRes.json()) as { ticket: string };

  const frames: Array<{ event: string; id?: string; data: unknown }> = [];
  const abortController = new AbortController();
  const res = await fetch(
    `${baseUrl}/api/workspaces/${WS_ID}/sync/events?ticket=${encodeURIComponent(ticket)}&cursor=${cursor}`,
    { signal: abortController.signal }
  );
  expect(res.status).toBe(200);
  const reader = res.body!.getReader();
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
      // expected on close
    }
  };
  void pump();

  return {
    frames,
    close: () => abortController.abort(),
    waitFor: async (predicate: () => boolean, timeoutMs = 2000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
    },
  };
}

describe('Stage 1 Final Blocker Remediation Regressions', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      if (fn) await fn();
    }
  });

  it('1 & 2. Staff primary CRM save stays confirmed & saved while unauthorized auditLog writes stay isolated; Admin audit logging still succeeds', async () => {
    const pglite = new PGlite();
    const srv = await startTestServer(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    const staffCtrl = new WorkspaceSyncController({
      workspaceId: WS_ID,
      workspaceKey: WS_ID,
      storageProvider: 'none',
      directPostgresMode: true,
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok-staff-1' }),
      onRemoteStateApplied: () => {},
      onSyncUiStateChange: () => {},
      fetchImpl: srv.makeFetch(),
    });
    closers.push(async () => staffCtrl.destroy());
    await staffCtrl.initializeAndRestore();

    // Primary Staff CRM write succeeds and confirms in PostgreSQL
    const primaryRes = await staffCtrl.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_staff_1',
      payload: {
        id: 'cnt_staff_1',
        firstName: 'Grace',
        lastName: 'Hopper',
        email: 'grace@veylo.test',
        ownerId: 'uid_staff_1',
      },
      idempotencyKey: 'idem_staff_primary_1',
    });
    expect(primaryRes.confirmed).toBe(true);
    expect(staffCtrl.getState().pendingMemoryDraftsCount).toBe(0);

    // Server keeps immutable primary actor audit trail in sync_operations
    const ops = await srv.syncHub.listOperationsSince(WS_ID, 0, 50);
    expect(ops.some((o) => o.recordId === 'cnt_staff_1' && o.actorUid === 'uid_staff_1')).toBe(
      true
    );

    // Denied secondary auditLog write returns 403 permanent rejection without queuing retries
    const deniedAudit = await staffCtrl.commitDirectOperation({
      entityType: 'auditLog',
      operation: 'create',
      recordId: 'log_staff_1',
      payload: { id: 'log_staff_1', action: 'CONTACT_CREATED', entityId: 'cnt_staff_1' },
      idempotencyKey: 'idem_staff_audit_1',
    });
    expect(deniedAudit.confirmed).toBe(false);
    expect(deniedAudit.permanent).toBe(true);
    expect(deniedAudit.httpStatus).toBe(403);
    // Permanent 403 is discarded from pending memory drafts (never retried indefinitely)
    expect(staffCtrl.getState().pendingMemoryDraftsCount).toBe(0);

    // Admin audit logging remains fully operational
    const adminCtrl = new WorkspaceSyncController({
      workspaceId: WS_ID,
      workspaceKey: WS_ID,
      storageProvider: 'none',
      directPostgresMode: true,
      getAuthHeaders: async () => ({ Authorization: 'Bearer tok-admin' }),
      onRemoteStateApplied: () => {},
      onSyncUiStateChange: () => {},
      fetchImpl: srv.makeFetch(),
    });
    closers.push(async () => adminCtrl.destroy());
    await adminCtrl.initializeAndRestore();

    const adminAudit = await adminCtrl.commitDirectOperation({
      entityType: 'auditLog',
      operation: 'create',
      recordId: 'log_admin_1',
      payload: { id: 'log_admin_1', action: 'CONTACT_CREATED', entityId: 'cnt_staff_1' },
      idempotencyKey: 'idem_admin_audit_1',
    });
    expect(adminAudit.confirmed).toBe(true);

    // useCrmData skips client auditLog PG write for non-admin Staff and treats auditLog/nonFatalSecondary non-fatally
    const hookSrc = fs.readFileSync(path.resolve('src/hooks/useCrmData.ts'), 'utf8');
    const recAuditIdx = hookSrc.indexOf('const recordAuditLog =');
    expect(recAuditIdx).toBeGreaterThan(-1);
    const recAuditBlock = hookSrc.slice(recAuditIdx, recAuditIdx + 2400);
    expect(recAuditBlock).toContain('!canViewAuditLogs(accessContext)');
    expect(recAuditBlock).toContain('nonFatalSecondary: true');

    const enqIdx = hookSrc.indexOf('const enqueueByosOperation =');
    expect(enqIdx).toBeGreaterThan(-1);
    const enqBlock = hookSrc.slice(enqIdx, enqIdx + 3200);
    expect(enqBlock).toContain("params.entityType === 'auditLog' || Boolean(params.nonFatalSecondary)");
    expect(enqBlock).toContain('if (isSecondaryAuditLog)');
  });

  it('3. SSE sync.ready openConflictCount is filtered to caller-visible conflicts for non-admin Staff', async () => {
    const pglite = new PGlite();
    const srv = await startTestServer(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_vis_assigned',
      module: 'workspace',
      recordId: WS_ID,
      opType: 'update',
      baseRevision: 0,
      payload: { staffVisibilityMode: 'assigned', companyName: 'Acme' },
    });

    // Seed conflicts on Staff1's deal, Staff2's deal, and admin-only teamSettings
    const seedConflict = async (mod: string, id: string, payload: Record<string, unknown>) => {
      const c = await postOp(srv.baseUrl, 'tok-admin', {
        operationId: `seed_${id}`,
        module: mod,
        recordId: id,
        opType: 'create',
        baseRevision: 0,
        payload,
      });
      const rev1 = Number((c.json.record as { currentRevision: number }).currentRevision);
      await postOp(srv.baseUrl, 'tok-admin', {
        operationId: `adv_${id}`,
        module: mod,
        recordId: id,
        opType: 'update',
        baseRevision: rev1,
        payload: { ...payload, marker: 'remote' },
      });
      const cf = await postOp(srv.baseUrl, 'tok-admin', {
        operationId: `cf_${id}`,
        module: mod,
        recordId: id,
        opType: 'update',
        baseRevision: rev1,
        payload: { ...payload, marker: 'local' },
      });
      expect(cf.status).toBe(409);
    };

    await seedConflict('deals', 'deal_s1_own', { id: 'deal_s1_own', title: 'S1 Deal', ownerId: 'uid_staff_1' });
    await seedConflict('deals', 'deal_s2_other', { id: 'deal_s2_other', title: 'S2 Deal', ownerId: 'uid_staff_2' });
    await seedConflict('teamSettings', 'team_settings', { id: 'team_settings', roundRobinEnabled: true });

    const sseStaff1 = await openSseStream(srv.baseUrl, 'tok-staff-1', 999);
    const sseAdmin = await openSseStream(srv.baseUrl, 'tok-admin', 999);
    closers.push(async () => {
      sseStaff1.close();
      sseAdmin.close();
    });

    await sseStaff1.waitFor(() => sseStaff1.frames.some((f) => f.event === 'sync.ready'));
    await sseAdmin.waitFor(() => sseAdmin.frames.some((f) => f.event === 'sync.ready'));

    const staffReady = sseStaff1.frames.find((f) => f.event === 'sync.ready')!.data as {
      openConflictCount: number;
    };
    const adminReady = sseAdmin.frames.find((f) => f.event === 'sync.ready')!.data as {
      openConflictCount: number;
    };
    expect(staffReady.openConflictCount).toBe(1);
    expect(adminReady.openConflictCount).toBe(3);
  });

  it('4 & 5. Live SSE dynamically updates visibleRecordIdsByKind on grant/revocation and forwards existingRecord into publishConflict', async () => {
    const pglite = new PGlite();
    const srv = await startTestServer(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_sse_assigned',
      module: 'workspace',
      recordId: WS_ID,
      opType: 'update',
      baseRevision: 0,
      payload: { staffVisibilityMode: 'assigned' },
    });

    // Staff 1 & Staff 2 connect BEFORE deal_dyn exists
    const sseStaff1 = await openSseStream(srv.baseUrl, 'tok-staff-1', 999);
    const sseStaff2 = await openSseStream(srv.baseUrl, 'tok-staff-2', 999);
    closers.push(async () => {
      sseStaff1.close();
      sseStaff2.close();
    });
    await sseStaff1.waitFor(() => sseStaff1.frames.some((f) => f.event === 'sync.ready'));
    await sseStaff2.waitFor(() => sseStaff2.frames.some((f) => f.event === 'sync.ready'));

    // Admin creates deal_dyn owned by Staff 1
    const cDeal = await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_create_dyn_deal',
      module: 'deals',
      recordId: 'deal_dyn',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_dyn', title: 'Dynamic Deal', ownerId: 'uid_staff_1' },
    });
    expect(cDeal.status).toBe(200);
    const dealRev1 = Number((cDeal.json.record as { currentRevision: number }).currentRevision);

    // Emit crmHistory for newly assigned deal_dyn -> Staff 1 MUST receive it!
    await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_hist_dyn_1',
      module: 'crmHistory',
      recordId: 'hist_dyn_1',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'hist_dyn_1',
        eventKey: 'hist_dyn_1',
        entityKind: 'deal',
        entityId: 'deal_dyn',
        entityLabel: 'Dynamic Deal',
        action: 'CREATED',
      },
    });

    await sseStaff1.waitFor(() =>
      sseStaff1.frames.some(
        (f) => f.event === 'sync.operation' && JSON.stringify(f.data).includes('hist_dyn_1')
      )
    );
    expect(JSON.stringify(sseStaff1.frames)).toContain('hist_dyn_1');
    expect(JSON.stringify(sseStaff2.frames)).not.toContain('hist_dyn_1');

    // Admin reassigns deal_dyn from Staff 1 to Staff 2
    const rDeal = await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_reassign_dyn_deal',
      module: 'deals',
      recordId: 'deal_dyn',
      opType: 'update',
      baseRevision: dealRev1,
      payload: { id: 'deal_dyn', title: 'Reassigned Deal', ownerId: 'uid_staff_2' },
    });
    expect(rDeal.status).toBe(200);

    // Emit second crmHistory event -> Staff 1 MUST NOT receive it; Staff 2 MUST receive it!
    await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_hist_dyn_2',
      module: 'crmHistory',
      recordId: 'hist_dyn_2',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'hist_dyn_2',
        eventKey: 'hist_dyn_2',
        entityKind: 'deal',
        entityId: 'deal_dyn',
        entityLabel: 'Reassigned Deal',
        action: 'REASSIGNED_SECRET_NOTE',
      },
    });

    await sseStaff2.waitFor(() =>
      sseStaff2.frames.some(
        (f) => f.event === 'sync.operation' && JSON.stringify(f.data).includes('hist_dyn_2')
      )
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(JSON.stringify(sseStaff1.frames)).not.toContain('REASSIGNED_SECRET_NOTE');
    expect(JSON.stringify(sseStaff2.frames)).toContain('REASSIGNED_SECRET_NOTE');

    // Direct broker publishConflict test with partial conflict snapshots + existingRecord owned by Staff 2
    srv.sseBroker.publishConflict(
      {
        conflictId: 'cf_partial_existing',
        workspaceId: WS_ID,
        module: 'deals',
        recordId: 'deal_dyn',
        conflictType: 'same_field',
        baseData: {},
        localData: { title: 'Partial Update' },
        remoteData: { title: 'Partial Remote', privateWorkspaceNotes: 'SSE_SECRET' },
        conflictingFields: ['title'],
        localOpId: 'op_local_partial',
        remoteOpId: 'op_remote_partial',
        localActorUid: 'uid_admin',
        remoteActorUid: 'uid_admin',
        status: 'open',
        resolutionData: null,
        resolvedByUid: null,
        resolvedAt: null,
        createdAt: new Date().toISOString(),
      },
      'assigned',
      { ownerUid: 'uid_staff_2', data: { id: 'deal_dyn', ownerId: 'uid_staff_2', privateWorkspaceNotes: 'SSE_SECRET' } }
    );

    await sseStaff2.waitFor(() => sseStaff2.frames.some((f) => f.event === 'sync.conflict'));
    await new Promise((r) => setTimeout(r, 60));
    expect(sseStaff1.frames.filter((f) => f.event === 'sync.conflict')).toHaveLength(0);
    const s2Cf = sseStaff2.frames.filter((f) => f.event === 'sync.conflict');
    expect(s2Cf).toHaveLength(1);
    expect(JSON.stringify(s2Cf[0].data)).not.toContain('SSE_SECRET');
  });

  it('6 & 7. Full restore & snapshot filtering strip customRoles and teamSettings for Staff, while keeping automations & outboundWebhooks state parity', async () => {
    const pglite = new PGlite();
    const srv = await startTestServer(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    // Seed customRoles, teamSettings, auditLogs, automations, outboundWebhooks, and a Staff1 contact
    const seedRes = await postBatch(srv.baseUrl, 'tok-admin', [
      {
        operationId: 'op_seed_role',
        module: 'customRoles',
        recordId: 'role_exec',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'role_exec', name: 'SECRET_ROLE_POLICY', permissions: ['manage_deals'] },
      },
      {
        operationId: 'op_seed_ts',
        module: 'teamSettings',
        recordId: 'team_settings',
        opType: 'settings_update',
        baseRevision: 0,
        payload: { id: 'team_settings', roundRobinEnabled: true, allowMemberShares: false },
      },
      {
        operationId: 'op_seed_audit',
        module: 'auditLogs',
        recordId: 'log_secret_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'log_secret_1', action: 'ADMIN_SECRET_AUDIT' },
      },
      {
        operationId: 'op_seed_auto',
        module: 'automations',
        recordId: 'auto_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'auto_1', name: 'Auto Close', enabled: true },
      },
      {
        operationId: 'op_seed_whk',
        module: 'outboundWebhooks',
        recordId: 'whk_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'whk_1', name: 'Hook One', url: 'https://hooks.example.test/one', enabled: true },
      },
      {
        operationId: 'op_seed_cnt_s1',
        module: 'contacts',
        recordId: 'cnt_s1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cnt_s1', firstName: 'Linus', lastName: 'Torvalds', ownerId: 'uid_staff_1' },
      },
    ]);
    expect(seedRes.status).toBe(200);

    // Full restore as Staff 1 must omit customRoles, teamSettings, auditLogs
    const fullStaffRes = await (
      await fetch(`${srv.baseUrl}/api/workspaces/${WS_ID}/sync/restore?forceFullSnapshot=true`, {
        headers: { Authorization: 'Bearer tok-staff-1' },
      })
    ).json();
    expect(fullStaffRes.mode).toBe('full_reconcile');
    expect(fullStaffRes.customRoles).toEqual([]);
    expect(fullStaffRes.snapshot.auditLogs).toEqual([]);
    expect('teamSettings' in fullStaffRes.snapshot).toBe(false);
    expect(JSON.stringify(fullStaffRes)).not.toContain('SECRET_ROLE_POLICY');
    expect(JSON.stringify(fullStaffRes)).not.toContain('ADMIN_SECRET_AUDIT');
    expect(JSON.stringify(fullStaffRes)).not.toContain('allowMemberShares');

    // Incremental delta restore as Staff 1 matches full restore restrictions
    const incStaffRes = await (
      await fetch(
        `${srv.baseUrl}/api/workspaces/${WS_ID}/sync/restore?localVerifiedWatermark=0&localLastSeqNo=0`,
        {
          headers: { Authorization: 'Bearer tok-staff-1' },
        }
      )
    ).json();
    expect(incStaffRes.mode).toBe('incremental_delta');
    expect(incStaffRes.customRoles).toEqual([]);
    expect(JSON.stringify(incStaffRes)).not.toContain('SECRET_ROLE_POLICY');
    expect(JSON.stringify(incStaffRes)).not.toContain('ADMIN_SECRET_AUDIT');
    expect(JSON.stringify(incStaffRes)).not.toContain('allowMemberShares');

    // Admin full restore retains full customRoles, teamSettings, automations, outboundWebhooks
    const fullAdminRes = await (
      await fetch(`${srv.baseUrl}/api/workspaces/${WS_ID}/sync/restore?forceFullSnapshot=true`, {
        headers: { Authorization: 'Bearer tok-admin' },
      })
    ).json();
    expect(fullAdminRes.customRoles).toHaveLength(1);
    expect(fullAdminRes.snapshot.teamSettings).toMatchObject({ roundRobinEnabled: true });
    expect(fullAdminRes.snapshot.automations).toHaveLength(1);
    expect(fullAdminRes.snapshot.outboundWebhooks).toHaveLength(1);

    // Direct filterSnapshotForCallerVisibility strips teamSettings for Staff and preserves for Admin
    const sampleSnap: WorkspaceBackupSnapshot = {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      workspace: {
        name: 'Test',
        industry: 'SaaS',
        currency: 'USD',
        monthlyGoal: 0,
        interfaceMode: 'complete',
        customStages: [],
        pipelines: [],
        customFields: [],
        serviceCatalog: [],
        savedViews: [],
        fileLinks: [],
        dashboardLayout: [],
      },
      companies: [],
      contacts: [],
      deals: [],
      activities: [],
      campaigns: [],
      quotes: [],
      automations: [],
      bookingLinks: [],
      teamMembers: [],
      teamSettings: {
        roundRobinEnabled: true,
        requireSharePreviewBeforeAccept: true,
        notifyOnInvite: true,
        notifyOnShare: true,
        notifyOnTransfer: true,
        attributionRule: 'Closed-Won Deal Value',
        allowMemberShares: true,
        allowMemberTransfers: false,
        updatedAt: new Date().toISOString(),
      },
    };
    const staffFiltered = filterSnapshotForCallerVisibility(sampleSnap, {
      uid: 'uid_staff_1',
      role: 'company_staff',
    });
    expect('teamSettings' in staffFiltered).toBe(false);

    // Verify useCrmData state + snapshot parity for automations & outboundWebhooks
    const hookSrc = fs.readFileSync(path.resolve('src/hooks/useCrmData.ts'), 'utf8');
    expect(hookSrc).toContain('const [automations, setAutomations] = useState<AutomationRule[]>(');
    expect(hookSrc).toContain(
      'const [outboundWebhooks, setOutboundWebhooks] = useState<OutboundWebhookConfig[]>('
    );
    expect(hookSrc).toContain('setAutomations(cleanAutomations);');
    expect(hookSrc).toContain('setOutboundWebhooks(cleanOutboundWebhooks);');
    expect(hookSrc).toContain('setAutomations(nextAutomations);');
    expect(hookSrc).toContain('setOutboundWebhooks(nextOutboundWebhooks);');
    expect(hookSrc).toContain('automations: s.automations.map(');
    expect(hookSrc).toContain('outboundWebhooks: s.outboundWebhooks.map(');
  });

  it('8. Bulk permission parity (client helpers + server-side assigned/view-only/closed-deal enforcement)', async () => {
    const staffCtx = {
      uid: 'uid_staff_1',
      email: 'staff1@veylo.test',
      emailVerified: true,
      systemRole: 'company_staff' as const,
      companyId: WS_ID,
      isMasterAdmin: false,
      isAdminStaff: false,
      isCompanyAdmin: false,
      isCompanyStaff: true,
    };
    const viewSharedCompany = {
      ownerId: 'uid_staff_2',
      collaborators: [{ uid: 'uid_staff_1', permission: 'view' as const }],
    };
    const editSharedContact = {
      ownerId: 'uid_staff_2',
      sharedWithUids: ['uid_staff_1'],
    };
    expect(canEditSharedRecord(staffCtx, viewSharedCompany, 'all')).toBe(false);
    expect(canDeleteSharedRecord(staffCtx, viewSharedCompany, 'all')).toBe(false);
    expect(canDeleteSharedRecord(staffCtx, editSharedContact, 'assigned')).toBe(false);

    // Server enforcement test
    const pglite = new PGlite();
    const srv = await startTestServer(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_bulk_perm_vis',
      module: 'workspace',
      recordId: WS_ID,
      opType: 'update',
      baseRevision: 0,
      payload: { staffVisibilityMode: 'assigned' },
    });

    // Seed company with Staff 1 as view-only collaborator, contact shared edit-only with Staff 1, and closed deal owned by Staff 1
    const s1 = await postBatch(srv.baseUrl, 'tok-admin', [
      {
        operationId: 'op_seed_co_view',
        module: 'companies',
        recordId: 'co_view_only',
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: 'co_view_only',
          name: 'View Only Co',
          ownerId: 'uid_staff_2',
          collaborators: [{ uid: 'uid_staff_1', permission: 'view' }],
        },
      },
      {
        operationId: 'op_seed_ct_shared',
        module: 'contacts',
        recordId: 'ct_shared_edit',
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: 'ct_shared_edit',
          firstName: 'Shared',
          lastName: 'Contact',
          ownerId: 'uid_staff_2',
          sharedWithUids: ['uid_staff_1'],
        },
      },
      {
        operationId: 'op_seed_dl_won',
        module: 'deals',
        recordId: 'deal_won_locked',
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: 'deal_won_locked',
          title: 'Won Locked',
          ownerId: 'uid_staff_2',
          sharedWithUids: ['uid_staff_1'],
          status: 'Won',
        },
      },
    ]);
    expect(s1.status).toBe(200);

    // View-only collaborator blocked from bulk update
    const viewUpd = await postBatch(srv.baseUrl, 'tok-staff-1', [
      {
        operationId: 'op_try_view_upd',
        module: 'companies',
        recordId: 'co_view_only',
        opType: 'update',
        baseRevision: 1,
        payload: { id: 'co_view_only', name: 'Tampered', ownerId: 'uid_staff_2' },
        changedFields: ['name'],
      },
    ]);
    expect((viewUpd.json.results as Array<{ httpStatus: number }>)[0].httpStatus).toBe(403);

    // Shared non-owner blocked from bulk trash (deletedAt update) in assigned mode
    const sharedTrash = await postBatch(srv.baseUrl, 'tok-staff-1', [
      {
        operationId: 'op_try_shared_trash',
        module: 'contacts',
        recordId: 'ct_shared_edit',
        opType: 'update',
        baseRevision: 1,
        payload: { id: 'ct_shared_edit', deletedAt: new Date().toISOString() },
        changedFields: ['deletedAt', 'updatedAt'],
      },
    ]);
    expect((sharedTrash.json.results as Array<{ httpStatus: number }>)[0].httpStatus).toBe(403);

    // Closed deal hard-delete / trash blocked
    const wonDel = await postOp(srv.baseUrl, 'tok-staff-1', {
      operationId: 'op_try_won_del',
      module: 'deals',
      recordId: 'deal_won_locked',
      opType: 'delete',
      baseRevision: 1,
      payload: { id: 'deal_won_locked' },
    });
    expect(wonDel.status).toBe(403);

    // Client useCrmData bulk functions enforce parity too
    const hookSrc = fs.readFileSync(path.resolve('src/hooks/useCrmData.ts'), 'utf8');
    const coIdx = hookSrc.indexOf('const bulkUpdateCompanies =');
    const coBlock = hookSrc.slice(coIdx, coIdx + 900);
    expect(coBlock).toContain('canEditSharedRecord(accessContext, c, workspace?.staffVisibilityMode)');

    const trashIdx = hookSrc.indexOf('const bulkMoveToTrash =');
    const trashBlock = hookSrc.slice(trashIdx, trashIdx + 2500);
    expect(trashBlock).toContain('canDeleteSharedRecord(accessContext, c, workspace?.staffVisibilityMode)');
    expect(trashBlock).toContain('!isClosedDealStatus(d.status)');
  });

  it('9. Successful 200 OK POST /sync/operations and /batch responses strip private notes for Staff while keeping Admin full access', async () => {
    const pglite = new PGlite();
    const srv = await startTestServer(pglite);
    closers.push(async () => {
      await srv.close();
      await pglite.close();
    });

    const createRes = await postOp(srv.baseUrl, 'tok-admin', {
      operationId: 'op_seed_priv_deal',
      module: 'deals',
      recordId: 'deal_priv_200',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'deal_priv_200',
        title: 'Private Deal',
        ownerId: 'uid_staff_1',
        privateWorkspaceNotes: 'TOP_SECRET_WORKSPACE_NOTE',
        internalOwnerOnlyNotes: 'TOP_SECRET_OWNER_NOTE',
      },
    });
    expect(createRes.status).toBe(200);
    // Admin gets private fields back
    expect(JSON.stringify(createRes.json)).toContain('TOP_SECRET_WORKSPACE_NOTE');
    const rev1 = Number((createRes.json.record as { currentRevision: number }).currentRevision);

    // Staff updates title -> PG record still contains Admin's privateWorkspaceNotes, so raw record.data must be stripped in 200 OK!
    const staffSingle = await postOp(srv.baseUrl, 'tok-staff-1', {
      operationId: 'op_staff_single_200',
      module: 'deals',
      recordId: 'deal_priv_200',
      opType: 'update',
      baseRevision: rev1,
      changedFields: ['title'],
      payload: { id: 'deal_priv_200', title: 'Updated By Staff', ownerId: 'uid_staff_1' },
    });
    expect(staffSingle.status).toBe(200);
    expect(JSON.stringify(staffSingle.json)).not.toContain('TOP_SECRET_WORKSPACE_NOTE');
    expect(JSON.stringify(staffSingle.json)).not.toContain('TOP_SECRET_OWNER_NOTE');
    expect((staffSingle.json.record as { currentRevision: number }).currentRevision).toBe(rev1 + 1);

    // Staff duplicate retry & batch update strip private notes in 200 OK while preserving metadata
    const staffBatch = await postBatch(srv.baseUrl, 'tok-staff-1', [
      {
        operationId: 'op_staff_single_200',
        module: 'deals',
        recordId: 'deal_priv_200',
        opType: 'update',
        baseRevision: rev1,
        payload: { id: 'deal_priv_200', title: 'Updated By Staff', ownerId: 'uid_staff_1' },
      },
    ]);
    expect(staffBatch.status).toBe(200);
    const batchResults = staffBatch.json.results as Array<Record<string, unknown>>;
    expect(batchResults[0].status).toBe('duplicate');
    expect(JSON.stringify(batchResults[0])).not.toContain('TOP_SECRET_WORKSPACE_NOTE');
    expect(JSON.stringify(batchResults[0])).not.toContain('TOP_SECRET_OWNER_NOTE');

    // Verify Admin's private notes remain intact inside PostgreSQL
    const dbRec = (await srv.syncHub.listRecordsSince(WS_ID, 0)).find(
      (r) => r.recordId === 'deal_priv_200'
    );
    expect(dbRec?.data.privateWorkspaceNotes).toBe('TOP_SECRET_WORKSPACE_NOTE');
  });

  it('10. PGlite schema v2 migration succeeds and internal AI Studio artifacts are kept out of public/', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    try {
      await runPostgresSyncMigrations(executor);
      const status = await getPostgresMigrationStatus(executor);
      expect(status.upToDate).toBe(true);
      expect(status.currentVersion).toBe(8);
      expect(status.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    } finally {
      await executor.drain();
    }

    expect(fs.existsSync(path.resolve('public/assets/aistudio'))).toBe(false);
    expect(fs.existsSync(path.resolve('docs/internal-aistudio-assets'))).toBe(true);
    const viteSrc = fs.readFileSync(path.resolve('vite.config.ts'), 'utf8');
    expect(viteSrc).toContain('stripInternalArtifactsFromDistPlugin');
  });
});
