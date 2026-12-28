import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCloudArchiveEngine,
  filterSyncRecordsForCallerVisibility,
  type CloudArchiveConnectionBroker,
} from '../../src/lib/cloudArchiveEngine.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter.ts';
import {
  WorkspaceSyncController,
  buildDeterministicIdempotencyKey,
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
  'tok-admin-a': {
    uid: 'uid_admin_a',
    email: 'admin-a@acme.test',
    displayName: 'Admin A',
    role: 'company_admin',
    workspaceId: 'ws_complete_a',
  },
  'tok-staff-a1': {
    uid: 'uid_staff_a1',
    email: 'staff-a1@acme.test',
    displayName: 'Staff A1',
    role: 'company_staff',
    workspaceId: 'ws_complete_a',
  },
  'tok-staff-a2': {
    uid: 'uid_staff_a2',
    email: 'staff-a2@acme.test',
    displayName: 'Staff A2',
    role: 'company_staff',
    workspaceId: 'ws_complete_a',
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

async function startStage1Server(params: { pglite: PGlite }) {
  const executor = createPgliteExecutor(params.pglite);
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
        permissions:
          teamCaller.role === 'company_admin'
            ? [
                'create_leads',
                'create_contacts',
                'create_companies',
                'manage_deals',
                'manage_sales_pipeline',
                'transfer_records',
              ]
            : ['create_contacts', 'create_companies', 'manage_deals'],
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
    archiveEngine,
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
    workspaceId: 'ws_complete_a',
    workspaceKey: 'ws_complete_a',
    storageProvider: 'none',
    directPostgresMode: true,
    getAuthHeaders: async () => ({ Authorization: `Bearer ${params.token}` }),
    onRemoteStateApplied: (snap) => {
      params.onSnapshot?.(snap);
    },
    onSyncUiStateChange: () => {},
    fetchImpl: params.fetchImpl,
  });
}

describe('Stage 1 Complete — Authoritative PostgreSQL Persistence (PGlite)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop()!;
      await close();
    }
  });

  it('1 & 2. persists every actual imported contact and company via /sync/operations/batch without synthetic bulk_import_N IDs', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv = await startStage1Server({ pglite });
    closers.push(srv.close);

    const admin = makeController({ fetchImpl: srv.makeFetch(), token: 'tok-admin-a' });
    closers.push(async () => admin.destroy());
    await admin.initializeAndRestore();

    const importedContacts = [
      { id: 'imp_ct_1', firstName: 'Alice', lastName: 'Ng', email: 'alice@one.test', ownerId: 'uid_admin_a' },
      { id: 'imp_ct_2', firstName: 'Ben', lastName: 'Diaz', email: 'ben@two.test', ownerId: 'uid_admin_a' },
      { id: 'imp_ct_3', firstName: 'Cara', lastName: 'Singh', email: 'cara@three.test', ownerId: 'uid_admin_a' },
    ];
    const contactBatch = await admin.commitDirectBatch(
      importedContacts.map((c) => ({
        entityType: 'contact' as const,
        operation: 'create' as const,
        recordId: c.id,
        payload: c,
        idempotencyKey: buildDeterministicIdempotencyKey(['import_contact', 'ws_complete_a', c.id, c.email]),
      })),
      { chunkSize: 2 }
    );
    expect(contactBatch.allConfirmed).toBe(true);
    expect(contactBatch.acceptedCount).toBe(3);

    const importedCompanies = [
      { id: 'imp_co_1', name: 'Northstar Labs', domain: 'northstar.test', ownerId: 'uid_admin_a' },
      { id: 'imp_co_2', name: 'Beacon Health', domain: 'beacon.test', ownerId: 'uid_admin_a' },
    ];
    const companyBatch = await admin.commitDirectBatch(
      importedCompanies.map((c) => ({
        entityType: 'company' as const,
        operation: 'create' as const,
        recordId: c.id,
        payload: c,
        idempotencyKey: buildDeterministicIdempotencyKey(['import_company', 'ws_complete_a', c.id, c.name]),
      }))
    );
    expect(companyBatch.allConfirmed).toBe(true);
    expect(companyBatch.acceptedCount).toBe(2);

    const pgRecs = await srv.syncHub.listRecordsSince('ws_complete_a', 0);
    const contactIds = pgRecs.filter((r) => r.module === 'contacts').map((r) => r.recordId).sort();
    const companyIds = pgRecs.filter((r) => r.module === 'companies').map((r) => r.recordId).sort();
    expect(contactIds).toEqual(['imp_ct_1', 'imp_ct_2', 'imp_ct_3']);
    expect(companyIds).toEqual(['imp_co_1', 'imp_co_2']);
    expect(pgRecs.some((r) => r.recordId.startsWith('bulk_import_'))).toBe(false);
  });

  it('3, 4 & 5. persists bulk updates, soft-delete Recycle Bin (deletedAt), and real per-record emptyTrash deletions across refresh', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv = await startStage1Server({ pglite });
    closers.push(srv.close);

    const admin = makeController({ fetchImpl: srv.makeFetch(), token: 'tok-admin-a' });
    closers.push(async () => admin.destroy());
    await admin.initializeAndRestore();

    await admin.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'create',
        recordId: 'ct_b1',
        payload: { id: 'ct_b1', firstName: 'Old', status: 'New', ownerId: 'uid_admin_a' },
      },
      {
        entityType: 'company',
        operation: 'create',
        recordId: 'co_b1',
        payload: { id: 'co_b1', name: 'OldCo', industry: 'SaaS', ownerId: 'uid_admin_a' },
      },
      {
        entityType: 'deal',
        operation: 'create',
        recordId: 'dl_b1',
        payload: { id: 'dl_b1', title: 'Deal 1', stage: 'Lead', status: 'Open', value: 5000, ownerId: 'uid_admin_a' },
      },
    ]);

    const updated = await admin.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'update',
        recordId: 'ct_b1',
        payload: { id: 'ct_b1', firstName: 'Updated', status: 'Qualified', ownerId: 'uid_admin_a' },
        changedFields: ['firstName', 'status'],
      },
      {
        entityType: 'company',
        operation: 'update',
        recordId: 'co_b1',
        payload: { id: 'co_b1', name: 'UpdatedCo', industry: 'FinTech', ownerId: 'uid_admin_a' },
        changedFields: ['name', 'industry'],
      },
      {
        entityType: 'deal',
        operation: 'update',
        recordId: 'dl_b1',
        payload: { id: 'dl_b1', title: 'Deal 1', stage: 'Proposal', status: 'Open', value: 9000, ownerId: 'uid_admin_a' },
        changedFields: ['stage', 'value'],
      },
    ]);
    expect(updated.allConfirmed).toBe(true);

    // Bulk move to trash uses operation: 'update' with deletedAt so records stay in Recycle Bin after refresh
    const deletedAtIso = '2026-12-28T10:00:00.000Z';
    const trashed = await admin.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'update',
        recordId: 'ct_b1',
        payload: { id: 'ct_b1', firstName: 'Updated', status: 'Qualified', ownerId: 'uid_admin_a', deletedAt: deletedAtIso },
        changedFields: ['deletedAt'],
      },
    ]);
    expect(trashed.allConfirmed).toBe(true);

    let afterTrashSnap: WorkspaceBackupSnapshot | null = null;
    const afterTrashClient = makeController({
      fetchImpl: srv.makeFetch(),
      token: 'tok-admin-a',
      onSnapshot: (s) => {
        afterTrashSnap = s;
      },
    });
    closers.push(async () => afterTrashClient.destroy());
    await afterTrashClient.initializeAndRestore();
    expect(afterTrashSnap!.contacts.find((c) => c.id === 'ct_b1')?.deletedAt).toBeTruthy();
    expect(afterTrashSnap!.companies.find((c) => c.id === 'co_b1')?.industry).toBe('FinTech');
    expect(afterTrashSnap!.deals.find((d) => d.id === 'dl_b1')?.stage).toBe('Proposal');

    // Empty trash permanently deletes actual trashed record ID (no synthetic trash_N)
    const emptied = await afterTrashClient.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'delete',
        recordId: 'ct_b1',
        payload: { id: 'ct_b1', deletedAt: deletedAtIso },
        idempotencyKey: buildDeterministicIdempotencyKey(['empty_trash', 'ws_complete_a', 'contact', 'ct_b1', deletedAtIso]),
      },
    ]);
    expect(emptied.allConfirmed).toBe(true);

    const pgRecs = await srv.syncHub.listRecordsSince('ws_complete_a', 0);
    expect(pgRecs.find((r) => r.module === 'contacts' && r.recordId === 'ct_b1')?.isDeleted).toBe(true);
    expect(pgRecs.some((r) => r.recordId.startsWith('trash_'))).toBe(false);

    let afterEmptySnap: WorkspaceBackupSnapshot | null = null;
    const afterEmptyClient = makeController({
      fetchImpl: srv.makeFetch(),
      token: 'tok-admin-a',
      onSnapshot: (s) => {
        afterEmptySnap = s;
      },
    });
    closers.push(async () => afterEmptyClient.destroy());
    await afterEmptyClient.initializeAndRestore();
    expect(afterEmptySnap!.contacts.find((c) => c.id === 'ct_b1')).toBeUndefined();
  });

  it('6, 7, 9, 10 & 15. persists workspace backup restore, crmHistory (eventKey), teamSettings, and teamActivity across backend restart', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv1 = await startStage1Server({ pglite });
    closers.push(srv1.close);

    const admin = makeController({ fetchImpl: srv1.makeFetch(), token: 'tok-admin-a' });
    closers.push(async () => admin.destroy());
    await admin.initializeAndRestore();

    const restoreBatch = await admin.commitDirectBatch([
      {
        entityType: 'workspace',
        operation: 'update',
        recordId: 'ws_complete_a',
        payload: { id: 'ws_complete_a', name: 'Acme HQ', staffVisibilityMode: 'all' },
      },
      {
        entityType: 'company',
        operation: 'create',
        recordId: 'res_co_1',
        payload: { id: 'res_co_1', name: 'Restored Corp', ownerId: 'uid_admin_a' },
      },
      {
        entityType: 'contact',
        operation: 'create',
        recordId: 'res_ct_1',
        payload: { id: 'res_ct_1', firstName: 'Restored', lastName: 'User', ownerId: 'uid_admin_a' },
      },
      {
        entityType: 'deal',
        operation: 'create',
        recordId: 'res_dl_1',
        payload: { id: 'res_dl_1', title: 'Restored Deal', value: 24000, status: 'Open', ownerId: 'uid_admin_a' },
      },
      {
        entityType: 'activity',
        operation: 'create',
        recordId: 'res_ac_1',
        payload: { id: 'res_ac_1', subject: 'Restored Call', ownerId: 'uid_admin_a' },
      },
      {
        entityType: 'campaign',
        operation: 'create',
        recordId: 'res_cp_1',
        payload: { id: 'res_cp_1', name: 'Q4 Outreach' },
      },
      {
        entityType: 'quote',
        operation: 'create',
        recordId: 'res_qt_1',
        payload: { id: 'res_qt_1', number: 'Q-77', total: 24000, ownerId: 'uid_admin_a' },
      },
      {
        entityType: 'bookingLink',
        operation: 'create',
        recordId: 'res_bl_1',
        payload: { id: 'res_bl_1', label: 'Intro 30m', url: 'https://cal.example.com/intro' },
      },
      {
        entityType: 'teamMember',
        operation: 'create',
        recordId: 'uid_staff_a1',
        payload: { id: 'uid_staff_a1', email: 'staff-a1@acme.test', displayName: 'Staff A1', role: 'company_staff' },
      },
      {
        entityType: 'auditLog',
        operation: 'create',
        recordId: 'res_au_1',
        payload: { id: 'res_au_1', action: 'backup_restored', actorUid: 'uid_admin_a' },
      },
      {
        entityType: 'crmHistory',
        operation: 'create',
        recordId: 'team:handover:ws_complete_a:uid_staff_a2',
        payload: {
          id: 'hist_1',
          eventKey: 'team:handover:ws_complete_a:uid_staff_a2',
          entityKind: 'team',
          entityId: 'uid_staff_a2',
          eventType: 'team_handover',
          title: 'Handover completed for Staff A2',
          occurredAt: '2026-12-28T09:00:00.000Z',
        },
      },
      {
        entityType: 'teamSettings',
        operation: 'settings_update',
        recordId: 'team_settings',
        payload: {
          id: 'team_settings',
          allowStaffExport: false,
          requireDealCloseReason: true,
        },
      },
      {
        entityType: 'teamNotifications',
        operation: 'create',
        recordId: 'notif_1',
        payload: { id: 'notif_1', title: 'Workspace restored', read: false },
      },
      {
        entityType: 'teamActivity',
        operation: 'create',
        recordId: 'tact_1',
        payload: {
          id: 'tact_1',
          actorUid: 'uid_admin_a',
          action: 'updated_settings',
          summary: 'Updated team settings',
          createdAt: '2026-12-28T09:05:00.000Z',
        },
      },
    ]);
    expect(restoreBatch.allConfirmed).toBe(true);
    expect(restoreBatch.acceptedCount).toBe(14);

    // Simulate full backend restart + fresh browser session against same PGlite DB
    admin.destroy();
    await srv1.close();

    const srv2 = await startStage1Server({ pglite });
    closers.push(srv2.close);

    let restartedSnap: WorkspaceBackupSnapshot | null = null;
    const restartedClient = makeController({
      fetchImpl: srv2.makeFetch(),
      token: 'tok-admin-a',
      onSnapshot: (s) => {
        restartedSnap = s;
      },
    });
    closers.push(async () => restartedClient.destroy());
    await restartedClient.initializeAndRestore();

    expect(restartedSnap).not.toBeNull();
    expect(restartedSnap!.workspace?.name).toBe('Acme HQ');
    expect(restartedSnap!.companies.map((c) => c.id)).toContain('res_co_1');
    expect(restartedSnap!.contacts.map((c) => c.id)).toContain('res_ct_1');
    expect(restartedSnap!.deals.map((d) => d.id)).toContain('res_dl_1');
    expect(restartedSnap!.activities.map((a) => a.id)).toContain('res_ac_1');
    expect(restartedSnap!.campaigns.map((c) => c.id)).toContain('res_cp_1');
    expect(restartedSnap!.quotes.map((q) => q.id)).toContain('res_qt_1');
    expect(restartedSnap!.bookingLinks.map((b) => b.id)).toContain('res_bl_1');
    expect(restartedSnap!.teamMembers.map((m) => m.id)).toContain('uid_staff_a1');
    expect(restartedSnap!.auditLogs?.map((l) => l.id)).toContain('res_au_1');
    expect(restartedSnap!.teamNotifications?.map((n) => n.id)).toContain('notif_1');
    expect(restartedSnap!.teamActivity?.map((t) => t.id)).toContain('tact_1');
    expect((restartedSnap!.teamSettings as Record<string, unknown> | undefined)?.requireDealCloseReason).toBe(true);
    expect(
      restartedSnap!.crmHistory?.some(
        (h) => h.eventKey === 'team:handover:ws_complete_a:uid_staff_a2'
      )
    ).toBe(true);
  });

  it('8 & 11. enforces HistoryView PG-only default and isolates PG-direct pendingSyncCount from legacy IndexedDB outbox', () => {
    const root = process.cwd();
    const historySrc = fs.readFileSync(path.join(root, 'src/components/HistoryView.tsx'), 'utf8');
    const workspaceSrc = fs.readFileSync(path.join(root, 'src/components/CrmWorkspace.tsx'), 'utf8');
    const departureSrc = fs.readFileSync(path.join(root, 'src/components/TeamDepartureWizard.tsx'), 'utf8');
    const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useCrmData.ts'), 'utf8');

    expect(historySrc).toContain('useLegacyIndexedDbHistory = false');
    expect(historySrc).toContain('if (!useLegacyIndexedDbHistory)');
    expect(workspaceSrc).toContain('persistedHistoryEvents={crmHistoryEvents}');
    expect(workspaceSrc).toContain("activeStorageProvider === 'local-folder'");
    expect(departureSrc).not.toContain('appendByosCrmHistoryEventAsync');
    expect(departureSrc).toContain('actions.recordCrmHistoryEvent');

    const refreshIdx = hookSrc.indexOf('const refreshConflictCopies = useCallback');
    expect(refreshIdx).toBeGreaterThan(-1);
    const refreshBlock = hookSrc.slice(refreshIdx, refreshIdx + 900);
    expect(refreshBlock).toContain("activeStorageProvider !== 'local-folder'");
    expect(refreshBlock).toContain('pendingMemoryDraftsCount');
    expect(refreshBlock.indexOf("activeStorageProvider !== 'local-folder'")).toBeLessThan(
      refreshBlock.indexOf('getPendingSyncOperations')
    );
  });

  it('12. filters unauthorized pendingRecords and privateWorkspaceNotes from Staff restore in BOTH full_reconcile and incremental_delta modes', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv = await startStage1Server({ pglite });
    closers.push(srv.close);

    const admin = makeController({ fetchImpl: srv.makeFetch(), token: 'tok-admin-a' });
    closers.push(async () => admin.destroy());

    const seed = await admin.commitDirectBatch([
      {
        entityType: 'workspace',
        operation: 'update',
        recordId: 'ws_complete_a',
        payload: {
          id: 'ws_complete_a',
          name: 'Private Co',
          staffVisibilityMode: 'assigned',
          privateWorkspaceNotes: 'TOP_SECRET_ADMIN_NOTE',
          fileLinks: [
            { id: 'fl_pub', linkedEntityType: 'contact', linkedEntityId: 'ct_a1' },
            { id: 'fl_priv', linkedEntityType: 'contact', linkedEntityId: 'ct_a2' },
          ],
        },
      },
      {
        entityType: 'contact',
        operation: 'create',
        recordId: 'ct_a1',
        payload: {
          id: 'ct_a1',
          firstName: 'Mine',
          ownerId: 'uid_staff_a1',
          internalOwnerOnlyNotes: 'OWNER_ONLY_SECRET',
        },
      },
      {
        entityType: 'contact',
        operation: 'create',
        recordId: 'ct_a2',
        payload: {
          id: 'ct_a2',
          firstName: 'OtherStaff',
          ownerId: 'uid_staff_a2',
          internalOwnerOnlyNotes: 'OTHER_SECRET',
        },
      },
      {
        entityType: 'deal',
        operation: 'create',
        recordId: 'dl_a2',
        payload: { id: 'dl_a2', title: 'Other Deal', ownerId: 'uid_staff_a2', status: 'Open', value: 50000 },
      },
    ]);
    expect(seed.allConfirmed).toBe(true);

    // full_reconcile for Staff A1
    const fullResp = await srv.makeFetch()('/api/workspaces/ws_complete_a/sync/restore?forceFull=1', {
      headers: { Authorization: 'Bearer tok-staff-a1' },
    });
    expect(fullResp.status).toBe(200);
    const fullJson = (await fullResp.json()) as {
      mode: string;
      pendingRecords: Array<{ module: string; recordId: string; data: Record<string, unknown> }>;
      snapshot: WorkspaceBackupSnapshot;
    };
    expect(fullJson.mode).toBe('full_reconcile');
    expect(fullJson.pendingRecords.some((r) => r.recordId === 'ct_a1')).toBe(true);
    expect(fullJson.pendingRecords.some((r) => r.recordId === 'ct_a2')).toBe(false);
    expect(fullJson.pendingRecords.some((r) => r.recordId === 'dl_a2')).toBe(false);
    const fullWsRec = fullJson.pendingRecords.find((r) => r.module === 'workspace');
    expect(fullWsRec?.data?.privateWorkspaceNotes).toBeUndefined();
    expect(JSON.stringify(fullJson.pendingRecords)).not.toContain('TOP_SECRET_ADMIN_NOTE');
    expect(JSON.stringify(fullJson.pendingRecords)).not.toContain('OWNER_ONLY_SECRET');
    expect(JSON.stringify(fullJson.pendingRecords)).not.toContain('fl_priv');

    // incremental_delta for Staff A1
    const incResp = await srv.makeFetch()(
      '/api/workspaces/ws_complete_a/sync/restore?localVerifiedWatermark=0&localLastSeqNo=0',
      {
        headers: { Authorization: 'Bearer tok-staff-a1' },
      }
    );
    expect(incResp.status).toBe(200);
    const incJson = (await incResp.json()) as {
      mode: string;
      pendingRecords: Array<{ module: string; recordId: string; data: Record<string, unknown> }>;
    };
    expect(incJson.mode).toBe('incremental_delta');
    expect(incJson.pendingRecords.some((r) => r.recordId === 'ct_a1')).toBe(true);
    expect(incJson.pendingRecords.some((r) => r.recordId === 'ct_a2')).toBe(false);
    expect(incJson.pendingRecords.some((r) => r.recordId === 'dl_a2')).toBe(false);
    expect(JSON.stringify(incJson.pendingRecords)).not.toContain('TOP_SECRET_ADMIN_NOTE');
    expect(JSON.stringify(incJson.pendingRecords)).not.toContain('OWNER_ONLY_SECRET');
    expect(JSON.stringify(incJson.pendingRecords)).not.toContain('fl_priv');

    // Admin still receives all records
    const adminResp = await srv.makeFetch()('/api/workspaces/ws_complete_a/sync/restore?forceFull=1', {
      headers: { Authorization: 'Bearer tok-admin-a' },
    });
    const adminJson = (await adminResp.json()) as {
      pendingRecords: Array<{ module: string; recordId: string }>;
    };
    expect(adminJson.pendingRecords.some((r) => r.recordId === 'ct_a1')).toBe(true);
    expect(adminJson.pendingRecords.some((r) => r.recordId === 'ct_a2')).toBe(true);
    expect(adminJson.pendingRecords.some((r) => r.recordId === 'dl_a2')).toBe(true);

    // Direct helper check: fail-closed denies 'team' governance crmHistory events to Staff callers
    const filteredDirect = filterSyncRecordsForCallerVisibility(
      [
        {
          workspaceId: 'ws_complete_a',
          module: 'crmHistory',
          recordId: 'team:handover:1',
          currentRevision: 1,
          ownerUid: 'uid_admin_a',
          fieldRevisions: {},
          lastSeqNo: 1,
          lastOperationId: 'op_hist_1',
          isDeleted: false,
          deletedAt: null,
          updatedAt: new Date().toISOString(),
          data: { eventKey: 'team:handover:1', entityKind: 'team' },
        },
      ],
      { uid: 'uid_staff_a1', role: 'company_staff' },
      'assigned'
    );
    expect(filteredDirect).toHaveLength(0);
  });

  it('13 & 14. handles partial batch 403 rejection and 503 outage without false success, and deduplicates deterministic idempotency retries', async () => {
    const pglite = new PGlite();
    closers.push(() => pglite.close());
    const srv = await startStage1Server({ pglite });
    closers.push(srv.close);

    // Staff batch containing 1 allowed contact + 1 forbidden teamSettings write
    const staff = makeController({ fetchImpl: srv.makeFetch(), token: 'tok-staff-a1' });
    closers.push(async () => staff.destroy());

    const partial = await staff.commitDirectBatch([
      {
        entityType: 'contact',
        operation: 'create',
        recordId: 'ct_staff_ok',
        payload: { id: 'ct_staff_ok', firstName: 'Allowed', ownerId: 'uid_staff_a1' },
      },
      {
        entityType: 'teamSettings',
        operation: 'settings_update',
        recordId: 'team_settings',
        payload: { id: 'team_settings', allowStaffExport: true },
      },
    ]);
    expect(partial.allConfirmed).toBe(false);
    expect(partial.ok).toBe(false);
    expect(partial.acceptedCount).toBe(1);
    expect(partial.rejectedCount).toBe(1);

    // Simulated 503 outage preserves transient drafts in browser memory only
    let fail503 = true;
    const baseFetch = srv.makeFetch();
    const flakyFetch: typeof fetch = async (input, init) => {
      if (String(input).includes('/sync/operations/batch') && fail503) {
        return new Response(
          JSON.stringify({ code: 'POSTGRES_UNAVAILABLE', error: 'DB offline' }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return baseFetch(input, init);
    };

    const admin = makeController({ fetchImpl: flakyFetch, token: 'tok-admin-a' });
    closers.push(async () => admin.destroy());

    const detKey = buildDeterministicIdempotencyKey(['crm_history', 'ws_complete_a', 'team:handover:x']);
    const failed = await admin.commitDirectBatch([
      {
        entityType: 'crmHistory',
        operation: 'create',
        recordId: 'team:handover:x',
        payload: { id: 'hx', eventKey: 'team:handover:x', title: 'Handover X' },
        idempotencyKey: detKey,
      },
    ]);
    expect(failed.allConfirmed).toBe(false);
    expect(failed.transientFailureCount).toBe(1);
    expect(admin.getState().pendingMemoryDraftsCount).toBe(1);
    expect(admin.getCoordinatorSnapshot().usesOfflineSqliteFallback).toBe(false);

    // Explicit retry succeeds and repeating same deterministic key is deduplicated
    fail503 = false;
    const retryRes = await admin.retryPendingDrafts();
    expect(retryRes).toEqual({ confirmedCount: 1, failedCount: 0 });
    expect(admin.getState().pendingMemoryDraftsCount).toBe(0);

    const dup = await admin.commitDirectBatch([
      {
        entityType: 'crmHistory',
        operation: 'create',
        recordId: 'team:handover:x',
        payload: { id: 'hx', eventKey: 'team:handover:x', title: 'Handover X' },
        idempotencyKey: detKey,
      },
    ]);
    expect(dup.allConfirmed).toBe(true);
    expect(dup.duplicateCount).toBe(1);
    expect(dup.acceptedCount).toBe(0);

    const pgRecs = await srv.syncHub.listRecordsSince('ws_complete_a', 0);
    expect(pgRecs.filter((r) => r.module === 'crmHistory' && r.recordId === 'team:handover:x')).toHaveLength(1);
  });
});
