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
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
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

const USERS: Record<string, TestUser> = {
  'tok-admin': {
    uid: 'uid_admin',
    email: 'admin@acme.test',
    displayName: 'Admin',
    role: 'company_admin',
    workspaceId: 'ws_final_1',
  },
  'tok-staff-1': {
    uid: 'uid_staff_1',
    email: 'staff1@acme.test',
    displayName: 'Staff One',
    role: 'company_staff',
    workspaceId: 'ws_final_1',
  },
  'tok-staff-2': {
    uid: 'uid_staff_2',
    email: 'staff2@acme.test',
    displayName: 'Staff Two',
    role: 'company_staff',
    workspaceId: 'ws_final_1',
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
    workspaceId: 'ws_final_1',
    workspaceKey: 'ws_final_1',
    storageProvider: 'none',
    directPostgresMode: true,
    getAuthHeaders: async () => ({ Authorization: `Bearer ${params.token}` }),
    onRemoteStateApplied: (snap) => params.onSnapshot?.(snap),
    onSyncUiStateChange: () => {},
    fetchImpl: params.fetchImpl,
  });
}

describe('Stage 1 Final Fixes — Idempotency, emptyTrash, Staff History/Audit, Notifications (PGlite)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()!();
    }
  });

  it('1. supports A→B→A→B bulk updates, trash→restore→re-trash, failed retry with same key, duplicate delivery, and multi-record batches', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv = await startStage1Server(pglite);
    closers.push(srv.close);

    const admin = makeController({ fetchImpl: srv.makeFetch(), token: 'tok-admin' });
    closers.push(async () => admin.destroy());
    await admin.initializeAndRestore();

    await admin.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'create',
        recordId: 'ct_toggle_1',
        payload: { id: 'ct_toggle_1', firstName: 'Alpha', lifecycleStage: 'Lead', ownerId: 'uid_admin' },
      },
      {
        entityType: 'contact',
        operation: 'create',
        recordId: 'ct_toggle_2',
        payload: { id: 'ct_toggle_2', firstName: 'Beta', lifecycleStage: 'Lead', ownerId: 'uid_admin' },
      },
    ]);

    // A -> B -> A -> B with unique per-action IDs
    const stages = ['Customer', 'Lead', 'Customer'] as const;
    const seenKeys = new Set<string>();
    for (const nextStage of stages) {
      const actionId = createLogicalActionId('bulk_ct');
      const res = await admin.commitDirectBatch(
        ['ct_toggle_1', 'ct_toggle_2'].map((id) => {
          const key = buildDeterministicIdempotencyKey(['bulk_upd_contact', 'ws_final_1', actionId, id]);
          seenKeys.add(key);
          return {
            entityType: 'contact' as const,
            operation: 'update' as const,
            recordId: id,
            payload: { id, lifecycleStage: nextStage, ownerId: 'uid_admin' },
            changedFields: ['lifecycleStage'],
            idempotencyKey: key,
          };
        })
      );
      expect(res.allConfirmed).toBe(true);
      expect(res.acceptedCount).toBe(2);
      expect(res.duplicateCount).toBe(0);
    }
    expect(seenKeys.size).toBe(6);

    let pgRecs = await srv.syncHub.listRecordsSince('ws_final_1', 0);
    expect(pgRecs.find((r) => r.recordId === 'ct_toggle_1')?.data.lifecycleStage).toBe('Customer');
    expect(pgRecs.find((r) => r.recordId === 'ct_toggle_2')?.data.lifecycleStage).toBe('Customer');

    // Trash -> Restore -> Re-trash
    const trashAction1 = createLogicalActionId('bulk_tr');
    const delAt1 = '2026-12-28T09:00:00.000Z';
    const trash1 = await admin.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'update',
        recordId: 'ct_toggle_1',
        payload: { id: 'ct_toggle_1', deletedAt: delAt1 },
        changedFields: ['deletedAt'],
        idempotencyKey: buildDeterministicIdempotencyKey(['bulk_trash', 'ws_final_1', trashAction1, 'contacts', 'ct_toggle_1', delAt1]),
      },
    ]);
    expect(trash1.acceptedCount).toBe(1);

    const restore1 = await admin.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'ct_toggle_1',
      payload: { id: 'ct_toggle_1', deletedAt: null },
      changedFields: ['deletedAt'],
    });
    expect(restore1.confirmed).toBe(true);

    const trashAction2 = createLogicalActionId('bulk_tr');
    const delAt2 = '2026-12-28T09:05:00.000Z';
    const trash2 = await admin.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'update',
        recordId: 'ct_toggle_1',
        payload: { id: 'ct_toggle_1', deletedAt: delAt2 },
        changedFields: ['deletedAt'],
        idempotencyKey: buildDeterministicIdempotencyKey(['bulk_trash', 'ws_final_1', trashAction2, 'contacts', 'ct_toggle_1', delAt2]),
      },
    ]);
    expect(trash2.acceptedCount).toBe(1);
    expect(trash2.duplicateCount).toBe(0);

    pgRecs = await srv.syncHub.listRecordsSince('ws_final_1', 0);
    expect(pgRecs.find((r) => r.recordId === 'ct_toggle_1')?.data.deletedAt).toBe(delAt2);

    // Failed retry reuses EXACT same idempotency key; duplicate delivery is deduplicated
    let fail503 = true;
    const submittedKeys: string[] = [];
    const baseFetch = srv.makeFetch();
    const flakyFetch: typeof fetch = async (input, init) => {
      if (String(input).includes('/sync/operations') && init?.method === 'POST') {
        const raw = JSON.parse(String(init.body || '{}')) as {
          idempotencyKey?: string;
          operations?: Array<{ idempotencyKey?: string }>;
        };
        if (raw.idempotencyKey) submittedKeys.push(raw.idempotencyKey);
        if (Array.isArray(raw.operations)) {
          for (const op of raw.operations) {
            if (op.idempotencyKey) submittedKeys.push(op.idempotencyKey);
          }
        }
        if (fail503) {
          return new Response(JSON.stringify({ error: 'PG unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return baseFetch(input, init);
    };

    const retryClient = makeController({ fetchImpl: flakyFetch, token: 'tok-admin' });
    closers.push(async () => retryClient.destroy());
    await retryClient.initializeAndRestore();

    const fixedActionId = createLogicalActionId('bulk_ct');
    const fixedKey = buildDeterministicIdempotencyKey(['bulk_upd_contact', 'ws_final_1', fixedActionId, 'ct_toggle_2']);
    const failed = await retryClient.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'update',
        recordId: 'ct_toggle_2',
        payload: { id: 'ct_toggle_2', lifecycleStage: 'Evangelist', ownerId: 'uid_admin' },
        changedFields: ['lifecycleStage'],
        idempotencyKey: fixedKey,
      },
    ]);
    expect(failed.allConfirmed).toBe(false);
    expect(failed.transientFailureCount).toBe(1);

    fail503 = false;
    const retryRes = await retryClient.retryPendingDrafts();
    expect(retryRes).toEqual({ confirmedCount: 1, failedCount: 0 });
    expect(submittedKeys).toEqual([fixedKey, fixedKey]);

    const dup = await retryClient.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'update',
        recordId: 'ct_toggle_2',
        payload: { id: 'ct_toggle_2', lifecycleStage: 'Evangelist', ownerId: 'uid_admin' },
        changedFields: ['lifecycleStage'],
        idempotencyKey: fixedKey,
      },
    ]);
    expect(dup.allConfirmed).toBe(true);
    expect(dup.duplicateCount).toBe(1);
    expect(dup.acceptedCount).toBe(0);
  });

  it('2. verifies emptyTrash rollback safety, dependencies, partial failure, and successful deletion + retry', async () => {
    const root = process.cwd();
    const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useCrmData.ts'), 'utf8');

    // Static guard for emptyTrash non-optimistic commit, catch rollback, and complete deps
    const emptyIdx = hookSrc.indexOf('const emptyTrash = useCallback');
    expect(emptyIdx).toBeGreaterThan(-1);
    const emptyBlock = hookSrc.slice(emptyIdx, emptyIdx + 8000);
    expect(emptyBlock.indexOf('commitDirectBatchOperations(deleteInputs)')).toBeLessThan(
      emptyBlock.indexOf('setCompanies(confirmedCompanies)')
    );
    expect(emptyBlock).toContain('catch (err)');
    expect(emptyBlock).toContain('setCompanies(prevCompanies)');
    expect(emptyBlock).toContain('workspaceKey,');
    expect(emptyBlock).toContain('commitDirectBatchOperations,');

    // Static guard for bulkUpdateDeals canPerformPermission dep
    const bulkDealsIdx = hookSrc.indexOf('const bulkUpdateDeals = useCallback');
    const bulkDealsEnd = hookSrc.indexOf('const bulkMoveToTrash = useCallback', bulkDealsIdx);
    expect(bulkDealsIdx).toBeGreaterThan(-1);
    expect(bulkDealsEnd).toBeGreaterThan(bulkDealsIdx);
    const bulkDealsDeps = hookSrc.slice(bulkDealsIdx, bulkDealsEnd);
    expect(bulkDealsDeps).toContain('canPerformPermission,');

    // Runtime PGlite test: partial failure (403 on teamSettings mixed in) + success + retry
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv = await startStage1Server(pglite);
    closers.push(srv.close);

    const admin = makeController({ fetchImpl: srv.makeFetch(), token: 'tok-admin' });
    closers.push(async () => admin.destroy());
    await admin.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'create',
        recordId: 'tr_1',
        payload: { id: 'tr_1', firstName: 'TrashMe', deletedAt: '2026-12-28T01:00:00.000Z', ownerId: 'uid_staff_1' },
      },
      {
        entityType: 'deal',
        operation: 'create',
        recordId: 'tr_2',
        payload: { id: 'tr_2', title: 'TrashDeal', status: 'Open', deletedAt: '2026-12-28T01:00:00.000Z', ownerId: 'uid_staff_1' },
      },
    ]);

    const staff = makeController({ fetchImpl: srv.makeFetch(), token: 'tok-staff-1' });
    closers.push(async () => staff.destroy());
    await staff.initializeAndRestore();

    const partial = await staff.commitDirectBatch([
      { entityType: 'contact', operation: 'delete', recordId: 'tr_1', payload: { id: 'tr_1' } },
      { entityType: 'teamSettings', operation: 'settings_update', recordId: 'team_settings', payload: { id: 'team_settings' } },
    ]);
    expect(partial.allConfirmed).toBe(false);
    expect(partial.acceptedCount).toBe(1);
    expect(partial.rejectedCount).toBe(1);

    const deleteRemaining = await staff.commitDirectBatch([
      { entityType: 'deal', operation: 'delete', recordId: 'tr_2', payload: { id: 'tr_2' } },
    ]);
    expect(deleteRemaining.allConfirmed).toBe(true);
    const pgRecs = await srv.syncHub.listRecordsSince('ws_final_1', 0);
    expect(pgRecs.find((r) => r.recordId === 'tr_1')?.isDeleted).toBe(true);
    expect(pgRecs.find((r) => r.recordId === 'tr_2')?.isDeleted).toBe(true);
  });

  it('3. enforces server-side Staff visibility for crmHistory and auditLogs on BOTH full_reconcile and incremental_delta responses', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv = await startStage1Server(pglite);
    closers.push(srv.close);

    const admin = makeController({ fetchImpl: srv.makeFetch(), token: 'tok-admin' });
    closers.push(async () => admin.destroy());

    const seeded = await admin.commitDirectBatch([
      {
        entityType: 'workspace',
        operation: 'update',
        recordId: 'ws_final_1',
        payload: {
          id: 'ws_final_1',
          name: 'Strict Co',
          staffVisibilityMode: 'assigned',
          privateWorkspaceNotes: 'ADMIN_WS_SECRET',
        },
      },
      {
        entityType: 'contact',
        operation: 'create',
        recordId: 'ct_s1',
        payload: { id: 'ct_s1', firstName: 'Own', ownerId: 'uid_staff_1' },
      },
      {
        entityType: 'contact',
        operation: 'create',
        recordId: 'ct_s2',
        payload: { id: 'ct_s2', firstName: 'Other', ownerId: 'uid_staff_2' },
      },
      {
        entityType: 'crmHistory',
        operation: 'create',
        recordId: 'contact:ct_s1:created',
        payload: {
          id: 'h_s1',
          eventKey: 'contact:ct_s1:created',
          entityKind: 'contact',
          entityId: 'ct_s1',
          action: 'Created',
        },
      },
      {
        entityType: 'crmHistory',
        operation: 'create',
        recordId: 'contact:ct_s2:created',
        payload: {
          id: 'h_s2',
          eventKey: 'contact:ct_s2:created',
          entityKind: 'contact',
          entityId: 'ct_s2',
          action: 'SecretOtherContactEvent',
        },
      },
      {
        entityType: 'crmHistory',
        operation: 'create',
        recordId: 'team:handover:batch_99',
        payload: {
          id: 'h_team',
          eventKey: 'team:handover:batch_99',
          entityKind: 'team',
          entityId: 'batch_99',
          action: 'Departure Handover Secret',
        },
      },
      {
        entityType: 'crmHistory',
        operation: 'create',
        recordId: 'orphan:unknown:1',
        payload: {
          id: 'h_orphan',
          eventKey: 'orphan:unknown:1',
          entityKind: 'unknown_kind',
          entityId: 'x',
          action: 'Orphan Secret',
        },
      },
      {
        entityType: 'auditLog',
        operation: 'create',
        recordId: 'audit_secret_1',
        payload: {
          id: 'audit_secret_1',
          action: 'OWNERSHIP_TRANSFERRED',
          entityName: 'ADMIN_AUDIT_SECRET',
        },
      },
    ]);
    expect(seeded.allConfirmed).toBe(true);

    // Inspect serialized JSON responses for Staff on BOTH full_reconcile and incremental_delta
    for (const qs of ['?forceFull=1', '?localVerifiedWatermark=0&localLastSeqNo=0']) {
      const resp = await srv.makeFetch()(`/api/workspaces/ws_final_1/sync/restore${qs}`, {
        headers: { Authorization: 'Bearer tok-staff-1' },
      });
      expect(resp.status).toBe(200);
      const rawText = await resp.text();
      const json = JSON.parse(rawText) as {
        mode: string;
        snapshot: WorkspaceBackupSnapshot | null;
        pendingRecords: Array<{ module: string; recordId: string }>;
        pendingOperations: Array<{ module: string; recordId: string }>;
      };
      expect(rawText).not.toContain('ADMIN_WS_SECRET');
      expect(rawText).not.toContain('SecretOtherContactEvent');
      expect(rawText).not.toContain('Departure Handover Secret');
      expect(rawText).not.toContain('Orphan Secret');
      expect(rawText).not.toContain('ADMIN_AUDIT_SECRET');
      expect(json.pendingRecords.some((r) => r.recordId === 'contact:ct_s1:created')).toBe(true);
      expect(json.pendingRecords.some((r) => r.module === 'auditLogs')).toBe(false);
      expect(json.pendingOperations.some((o) => o.module === 'auditLogs')).toBe(false);
      if (json.snapshot) {
        expect(json.snapshot.auditLogs ?? []).toHaveLength(0);
        expect(json.snapshot.crmHistory?.map((h) => h.eventKey)).toEqual(['contact:ct_s1:created']);
      }
    }

    // Admin still sees ALL records, history (including team), and auditLogs
    const adminResp = await srv.makeFetch()('/api/workspaces/ws_final_1/sync/restore?forceFull=1', {
      headers: { Authorization: 'Bearer tok-admin' },
    });
    const adminText = await adminResp.text();
    expect(adminText).toContain('SecretOtherContactEvent');
    expect(adminText).toContain('Departure Handover Secret');
    expect(adminText).toContain('ADMIN_AUDIT_SECRET');
    expect(adminText).toContain('ADMIN_WS_SECRET');
  });

  it('4. persists teamNotifications create + read status across refresh/restart, enforces ownership, and handles failed retry idempotently', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv1 = await startStage1Server(pglite);
    closers.push(srv1.close);

    let fail503 = true;
    const baseFetch1 = srv1.makeFetch();
    const flakyFetch: typeof fetch = async (input, init) => {
      if (String(input).includes('/sync/operations') && fail503) {
        return new Response(JSON.stringify({ error: 'PG offline' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return baseFetch1(input, init);
    };

    const staff1 = makeController({ fetchImpl: flakyFetch, token: 'tok-staff-1' });
    closers.push(async () => staff1.destroy());

    const notifKey = buildDeterministicIdempotencyKey(['team_notif_create', 'ws_final_1', 'tn_101']);
    const failedCreate = await staff1.commitDirectOperation({
      entityType: 'teamNotifications',
      operation: 'create',
      recordId: 'tn_101',
      payload: {
        id: 'tn_101',
        kind: 'assignment',
        title: 'Lead Assigned',
        message: 'Assigned to you',
        read: false,
        ownerUid: 'uid_staff_1',
        recipientUid: 'uid_staff_1',
        createdAt: '2026-12-28T08:00:00.000Z',
        updatedAt: '2026-12-28T08:00:00.000Z',
      },
      idempotencyKey: notifKey,
    });
    expect(failedCreate.confirmed).toBe(false);
    expect(staff1.getState().pendingMemoryDraftsCount).toBe(1);

    // Retry succeeds and duplicate replay does not duplicate notification
    fail503 = false;
    expect(await staff1.retryPendingDrafts()).toEqual({ confirmedCount: 1, failedCount: 0 });
    const dupCreate = await staff1.commitDirectOperation({
      entityType: 'teamNotifications',
      operation: 'create',
      recordId: 'tn_101',
      payload: {
        id: 'tn_101',
        kind: 'assignment',
        title: 'Lead Assigned',
        message: 'Assigned to you',
        read: false,
        ownerUid: 'uid_staff_1',
        recipientUid: 'uid_staff_1',
        createdAt: '2026-12-28T08:00:00.000Z',
        updatedAt: '2026-12-28T08:00:00.000Z',
      },
      idempotencyKey: notifKey,
    });
    expect(dupCreate.confirmed).toBe(true);
    expect(dupCreate.status).toBe('duplicate');

    // Staff 2 CANNOT see or mark Staff 1's notification as read (403 on single AND batch)
    const staff2 = makeController({ fetchImpl: baseFetch1, token: 'tok-staff-2' });
    closers.push(async () => staff2.destroy());
    let s2Snap: WorkspaceBackupSnapshot | null = null;
    const staff2View = makeController({
      fetchImpl: baseFetch1,
      token: 'tok-staff-2',
      onSnapshot: (s) => {
        s2Snap = s;
      },
    });
    closers.push(async () => staff2View.destroy());
    await staff2View.initializeAndRestore();
    expect((s2Snap!.teamNotifications || []).some((n) => n.id === 'tn_101')).toBe(false);

    const hijackSingle = await staff2.commitDirectOperation({
      entityType: 'teamNotifications',
      operation: 'update',
      recordId: 'tn_101',
      payload: { id: 'tn_101', read: true },
      changedFields: ['read'],
    });
    expect(hijackSingle.confirmed).toBe(false);
    expect(hijackSingle.httpStatus).toBe(403);

    const hijackBatch = await staff2.commitDirectBatch([
      {
        entityType: 'teamNotifications',
        operation: 'update',
        recordId: 'tn_101',
        payload: { id: 'tn_101', read: true },
        changedFields: ['read'],
      },
    ]);
    expect(hijackBatch.allConfirmed).toBe(false);
    expect(hijackBatch.rejectedCount).toBe(1);

    // Staff 1 marks notification read; survives backend restart
    const markRead = await staff1.commitDirectBatch([
      {
        entityType: 'teamNotifications',
        operation: 'update',
        recordId: 'tn_101',
        payload: {
          id: 'tn_101',
          read: true,
          updatedAt: '2026-12-28T08:10:00.000Z',
        },
        changedFields: ['read', 'updatedAt'],
      },
    ]);
    expect(markRead.allConfirmed).toBe(true);

    staff1.destroy();
    staff2.destroy();
    staff2View.destroy();
    await srv1.close();

    const srv2 = await startStage1Server(pglite);
    closers.push(srv2.close);

    let afterRestart: WorkspaceBackupSnapshot | null = null;
    const staff1Reloaded = makeController({
      fetchImpl: srv2.makeFetch(),
      token: 'tok-staff-1',
      onSnapshot: (s) => {
        afterRestart = s;
      },
    });
    closers.push(async () => staff1Reloaded.destroy());
    await staff1Reloaded.initializeAndRestore();

    const persisted = (afterRestart!.teamNotifications || []).find((n) => n.id === 'tn_101');
    expect(persisted).toBeDefined();
    expect(persisted!.read).toBe(true);
    expect(persisted!.createdAt).toBe('2026-12-28T08:00:00.000Z');
    expect(persisted!.updatedAt).toBe('2026-12-28T08:10:00.000Z');
  });
});
