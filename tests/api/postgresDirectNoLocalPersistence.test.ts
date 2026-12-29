import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import express, { type Request, type Response } from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCloudArchiveEngine } from '../../src/lib/cloudArchiveEngine';
import {
  deriveConnectionPersistenceState,
  getConnectionPersistencePresentation,
} from '../../src/lib/connectionStateMachine';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter';
import {
  WorkspaceSyncController,
  formatPostgresNetworkError,
} from '../../src/lib/syncClient';
import { createSyncSseBroker } from '../../src/lib/syncSseBroker';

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

describe('Direct PostgreSQL-First Persistence (Zero Browser Local-First CRM Fallback)', () => {
  let pglite: PGlite;
  let executor: PostgresExecutor;
  let prevIdleEnv: string | undefined;
  const openServers: Array<{ close: () => Promise<void> }> = [];

  beforeEach(async () => {
    prevIdleEnv = process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES;
    process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES = '5';
    pglite = new PGlite();
    executor = createPgliteExecutor(pglite);
    await runPostgresSyncMigrations(executor);
  });

  afterEach(async () => {
    for (const s of openServers.splice(0, openServers.length)) {
      await s.close().catch(() => undefined);
    }
    await pglite.close().catch(() => undefined);
    if (prevIdleEnv === undefined) {
      delete process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES;
    } else {
      process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES = prevIdleEnv;
    }
  });

  async function startTestBackend(options?: {
    blockPgWrites?: { value: boolean };
    blockPgReads?: { value: boolean };
  }) {
    const syncHub = createPostgresSyncHub(executor);
    const sseBroker = createSyncSseBroker();
    const driveBroker = {
      resolveActiveCloudConnection: async () => null,
      uploadBinaryBuffer: async () => {
        throw new Error('Drive disconnected');
      },
      downloadBinaryBuffer: async () => {
        throw new Error('Drive disconnected');
      },
    };
    const archiveEngine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: driveBroker,
      sseBroker,
    });

    const guardedSyncHub = new Proxy(syncHub, {
      get(target, prop, receiver) {
        if (options?.blockPgWrites?.value && (prop === 'commitOperation' || prop === 'commitOperationsBatch')) {
          return async () => {
            throw new Error('ECONNREFUSED PostgreSQL unreachable');
          };
        }
        if (options?.blockPgReads?.value && prop === 'buildFullRestoreSnapshot') {
          return async () => {
            throw new Error('ECONNREFUSED PostgreSQL unreachable');
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use(
      createSyncApiRouter({
        syncHub: guardedSyncHub,
        sseBroker,
        archiveEngine,
        postgresConfigured: true,
        postgresConfigError: null,
        enforcePaidPass: false,
        isValidWorkspaceId: (id) => /^[a-zA-Z0-9_-]{3,80}$/.test(id),
        verifyWorkspaceCaller: async (req, res, workspaceId) => {
          const authHeader = String(req.headers.authorization || '');
          const tok = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
          if (tok !== 'owner-tok') {
            res.status(401).json({ error: 'Unauthorized' });
            return null;
          }
          if (workspaceId !== 'ws_pg_direct') {
            res.status(403).json({ error: 'Forbidden: cross-workspace access blocked.' });
            return null;
          }
          return {
            caller: {
              uid: 'uid_owner_pg1',
              email: 'owner@veylo.test',
              displayName: 'Workspace Owner',
              role: 'company_admin',
            },
            idToken: tok,
            teamCaller: {
              uid: 'uid_owner_pg1',
              email: 'owner@veylo.test',
              displayName: 'Workspace Owner',
              role: 'company_admin',
              companyId: 'ws_pg_direct',
              isMaster: false,
            },
          };
        },
        getEffectivePermissions: async () => ({
          isCompanyAdmin: true,
          hasCustomRole: false,
          customRoleId: null,
          customRoleName: null,
          permissions: ['create_leads', 'create_contacts', 'create_companies', 'manage_deals'],
        }),
        getWorkspaceStaffVisibilityMode: async () => 'all',
      })
    );

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const close = async () => {
      await sseBroker.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    openServers.push({ close });
    return { baseUrl, close, syncHub };
  }

  function makeControllerFetch(baseUrl: string, simulateNetworkFail?: { value: boolean }): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (simulateNetworkFail?.value) {
        throw new TypeError('Failed to fetch');
      }
      const rawUrl = typeof input === 'string' ? input : input.toString();
      const targetUrl = rawUrl.startsWith('/') ? `${baseUrl}${rawUrl}` : rawUrl;
      return fetch(targetUrl, init);
    }) as typeof fetch;
  }

  it('Scenarios A, B, C: commits online CRM mutations directly to PostgreSQL, survives controller refresh and full server restart', async () => {
    const server1 = await startTestBackend();
    const uiStates: Array<{ detailedState: string; postgresAvailable: boolean; pendingMemoryDraftsCount?: number }> = [];
    let latestSnapshot: any = null;

    const controller1 = new WorkspaceSyncController({
      workspaceId: 'ws_pg_direct',
      workspaceKey: 'ws_pg_direct::uid_owner_pg1',
      storageProvider: 'none',
      directPostgresMode: true,
      fetchImpl: makeControllerFetch(server1.baseUrl),
      getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
      onRemoteStateApplied: (snap) => {
        latestSnapshot = snap;
      },
      onSyncUiStateChange: (ui) => {
        uiStates.push({
          detailedState: ui.detailedState,
          postgresAvailable: ui.postgresAvailable,
          pendingMemoryDraftsCount: ui.pendingMemoryDraftsCount,
        });
      },
    });

    await controller1.initializeAndRestore();
    expect(controller1.hasInitialRestoreCompleted()).toBe(true);
    expect(controller1.getRestoreError()).toBeNull();

    // Create company, contact, deal, activity, quote directly to PG
    const compRes = await controller1.commitDirectOperation({
      entityType: 'company',
      operation: 'create',
      recordId: 'cmp_pg_1',
      payload: { id: 'cmp_pg_1', name: 'Northstar Logistics', industry: 'Freight', ownerId: 'uid_owner_pg1' },
    });
    expect(compRes.confirmed).toBe(true);
    expect(compRes.serverSeq).toBe(1);

    const contactRes = await controller1.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_pg_1',
      payload: {
        id: 'cnt_pg_1',
        firstName: 'Jordan',
        lastName: 'Hayes',
        email: 'jordan@northstar.test',
        companyId: 'cmp_pg_1',
        ownerId: 'uid_owner_pg1',
      },
    });
    expect(contactRes.confirmed).toBe(true);

    // Update contact & confirm monotonic revision
    const updateRes = await controller1.commitDirectOperation({
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_pg_1',
      baseRevision: 1,
      payload: {
        id: 'cnt_pg_1',
        firstName: 'Jordan',
        lastName: 'Hayes-Updated',
        email: 'jordan@northstar.test',
        companyId: 'cmp_pg_1',
        ownerId: 'uid_owner_pg1',
      },
    });
    expect(updateRes.confirmed).toBe(true);
    expect(controller1.getRecordRevision('contacts', 'cnt_pg_1')).toBe(2);

    // Scenario B: Simulate full browser reload via brand-new controller (zero localStorage/SQLite)
    controller1.destroy();
    let refreshedSnapshot: any = null;
    const controller2 = new WorkspaceSyncController({
      workspaceId: 'ws_pg_direct',
      workspaceKey: 'ws_pg_direct::uid_owner_pg1',
      storageProvider: 'none',
      directPostgresMode: true,
      fetchImpl: makeControllerFetch(server1.baseUrl),
      getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
      onRemoteStateApplied: (snap) => {
        refreshedSnapshot = snap;
      },
      onSyncUiStateChange: () => undefined,
    });
    await controller2.initializeAndRestore();
    expect(refreshedSnapshot?.companies.map((c: any) => c.name)).toEqual(['Northstar Logistics']);
    expect(refreshedSnapshot?.contacts.map((c: any) => c.lastName)).toEqual(['Hayes-Updated']);
    expect(controller2.getRecordRevision('contacts', 'cnt_pg_1')).toBe(2);
    controller2.destroy();

    // Scenario C: Full backend server restart backed by the same PostgreSQL database
    await server1.close();
    const server2 = await startTestBackend();
    let restartedSnapshot: any = null;
    const controller3 = new WorkspaceSyncController({
      workspaceId: 'ws_pg_direct',
      workspaceKey: 'ws_pg_direct::uid_owner_pg1',
      storageProvider: 'none',
      directPostgresMode: true,
      fetchImpl: makeControllerFetch(server2.baseUrl),
      getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
      onRemoteStateApplied: (snap) => {
        restartedSnapshot = snap;
      },
      onSyncUiStateChange: () => undefined,
    });
    await controller3.initializeAndRestore();
    expect(restartedSnapshot?.companies).toHaveLength(1);
    expect(restartedSnapshot?.contacts).toHaveLength(1);
    expect(restartedSnapshot?.contacts[0].lastName).toBe('Hayes-Updated');
    controller3.destroy();
    void latestSnapshot;
  });

  it('Scenario D: normalizes Failed to fetch, blocks unconfirmed saves in memory only, and retries with zero duplicates', async () => {
    const networkDown = { value: true };
    const server = await startTestBackend();
    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_pg_direct',
      workspaceKey: 'ws_pg_direct::uid_owner_pg1',
      storageProvider: 'none',
      directPostgresMode: true,
      fetchImpl: makeControllerFetch(server.baseUrl, networkDown),
      getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: () => undefined,
    });

    // Initial restore fails with raw TypeError: Failed to fetch -> must be translated cleanly
    await controller.initializeAndRestore();
    expect(controller.getState().postgresAvailable).toBe(false);
    expect(controller.getRestoreError()).toBe(
      'Unable to connect to your CRM database. Changes have not been confirmed as saved.'
    );
    expect(controller.getRestoreError()).not.toContain('Local Browser Storage');

    // Attempt mutation while PG unreachable: never confirmed, held temporarily in memory only
    const failSave = await controller.commitDirectOperation({
      entityType: 'contact',
      operation: 'create',
      recordId: 'cnt_retry_1',
      payload: { id: 'cnt_retry_1', firstName: 'Offline', lastName: 'Draft', email: 'draft@test.io' },
    });
    expect(failSave.confirmed).toBe(false);
    expect(failSave.blocked).toBe(true);
    expect(failSave.error).toContain('Unable to connect to your CRM database');
    expect(controller.getState().pendingMemoryDraftsCount).toBe(1);

    // Recover network and retry explicitly — reuses idempotency key with zero duplicates
    networkDown.value = false;
    const retryRes = await controller.retryPendingDrafts();
    expect(retryRes.confirmedCount).toBe(1);
    expect(retryRes.failedCount).toBe(0);
    expect(controller.getState().pendingMemoryDraftsCount).toBe(0);

    // Re-invoking retryPendingDrafts after flush must produce 0 extra writes
    const secondRetry = await controller.retryPendingDrafts();
    expect(secondRetry.confirmedCount).toBe(0);

    const recs = await server.syncHub.listRecordsSince('ws_pg_direct', 0);
    expect(recs.filter((r) => r.module === 'contacts' && r.recordId === 'cnt_retry_1')).toHaveLength(1);
    controller.destroy();
  });

  it('Scenario D2: destroy() aborts in-flight restore safely without surfacing false Failed to fetch error, and healthy retryConnection() skips redundant restore', async () => {
    const server = await startTestBackend();
    let restoreCallCount = 0;
    const trackedFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sync/restore')) {
        restoreCallCount += 1;
      }
      const targetUrl = url.startsWith('/') ? `${server.baseUrl}${url}` : url;
      return fetch(targetUrl, init);
    }) as typeof fetch;

    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_pg_direct',
      workspaceKey: 'ws_pg_direct::uid_owner_pg1',
      storageProvider: 'none',
      directPostgresMode: true,
      fetchImpl: trackedFetch,
      getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: () => undefined,
    });

    await controller.initializeAndRestore();
    expect(restoreCallCount).toBe(1);
    // Calling retryConnection() on a healthy controller (e.g. tab switch) must NOT trigger another /sync/restore storm
    controller.retryConnection();
    await new Promise((r) => setTimeout(r, 40));
    expect(restoreCallCount).toBe(1);
    controller.destroy();

    // Test destroy() during slow/aborting restore does not flip restoreError
    let rejectSlowFetch: ((reason?: any) => void) | null = null;
    const abortingController = new WorkspaceSyncController({
      workspaceId: 'ws_pg_direct',
      workspaceKey: 'ws_pg_direct::uid_owner_pg1',
      storageProvider: 'none',
      directPostgresMode: true,
      fetchImpl: (() =>
        new Promise<Response>((_, reject) => {
          rejectSlowFetch = reject;
        })) as unknown as typeof fetch,
      getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
      onRemoteStateApplied: () => undefined,
      onSyncUiStateChange: () => undefined,
    });
    const pendingRestore = abortingController.initializeAndRestore();
    abortingController.destroy();
    if (rejectSlowFetch) {
      (rejectSlowFetch as (err: Error) => void)(new TypeError('Failed to fetch'));
    }
    await pendingRestore;
    expect(abortingController.getRestoreError()).toBeNull();
    expect(
      formatPostgresNetworkError(new TypeError('Failed to fetch'), 'restore')
    ).toBe('Unable to connect to your CRM database. Changes have not been confirmed as saved.');
  });

  it('Scenario E: UI, hook, and state machine enforce PostgreSQL-first status and remove localStorage CRM fallback', () => {
    const root = process.cwd();
    const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useCrmData.ts'), 'utf8');
    const workspaceSrc = fs.readFileSync(path.join(root, 'src/components/CrmWorkspace.tsx'), 'utf8');
    const settingsSrc = fs.readFileSync(path.join(root, 'src/components/SettingsView.tsx'), 'utf8');
    const topBarSrc = fs.readFileSync(path.join(root, 'src/components/TopBar.tsx'), 'utf8');
    const syncControlSrc = fs.readFileSync(path.join(root, 'src/components/SyncStatusControl.tsx'), 'utf8');

    // No browser local-first CRM persistence or legacy storage banners
    expect(hookSrc).not.toContain('function loadLocalState');
    expect(hookSrc).not.toContain('function saveLocalState');
    expect(hookSrc).not.toContain('setLocalCacheError(nextUi.restoreError)');
    expect(hookSrc).toContain('readyWorkspaceId !== activeWorkspaceId');

    expect(workspaceSrc).not.toContain('Your data is stored locally');
    expect(workspaceSrc).not.toContain('Local Browser Storage Issue Detected');
    expect(workspaceSrc).toContain('postgres-unavailable-banner');
    expect(settingsSrc).not.toContain('Your data is stored locally');
    expect(settingsSrc).toContain('Your CRM data is securely stored in PostgreSQL.');
    expect(topBarSrc).not.toContain('>Local only<');
    expect(syncControlSrc).toContain('PostgreSQL Connected');

    // Connection state machine reports workspace-ready for healthy Stage 1 PG without Drive
    const readyState = deriveConnectionPersistenceState({
      driveConnected: false,
      postgresAvailable: true,
      archivalStatus: 'idle',
      pendingTemporaryOpsCount: 0,
      lastAcceptedSeqNo: 5,
      lastVerifiedSeqWatermark: 0,
    });
    expect(readyState).toBe('workspace-ready');
    expect(getConnectionPersistencePresentation(readyState).blocksCrmSaves).toBe(false);

    // And reports postgres-unavailable immediately when PG goes down
    const downState = deriveConnectionPersistenceState({
      driveConnected: false,
      postgresAvailable: false,
      archivalStatus: 'idle',
      pendingTemporaryOpsCount: 0,
      lastAcceptedSeqNo: 5,
      lastVerifiedSeqWatermark: 0,
    });
    expect(downState).toBe('postgres-unavailable');
    expect(getConnectionPersistencePresentation(downState).blocksCrmSaves).toBe(true);
  });
});
