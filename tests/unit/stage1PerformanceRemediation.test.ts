import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server';
import { createCloudArchiveEngine } from '../../src/lib/cloudArchiveEngine';
import {
  computeBackoffDelayMs,
  createInFlightDeduplicator,
  fetchWithRetryAfter,
  isPermanentClientErrorStatus,
  parseRetryAfterMs,
} from '../../src/lib/httpRetry';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations';
import { createPgliteExecutor } from '../../src/lib/postgresPool';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter';
import { TeamHubService } from '../../src/lib/teamHubService';

function buildFullAdminPerms() {
  return {
    role: 'company_admin',
    customRoleId: null,
    isAdmin: true,
    visibilityMode: 'all',
    modules: {
      dashboard: { view: true, create: true, edit: true, delete: true, export: true },
      contacts: { view: true, create: true, edit: true, delete: true, export: true },
      companies: { view: true, create: true, edit: true, delete: true, export: true },
      deals: { view: true, create: true, edit: true, delete: true, export: true },
      tasks: { view: true, create: true, edit: true, delete: true, export: true },
      activities: { view: true, create: true, edit: true, delete: true, export: true },
      tickets: { view: true, create: true, edit: true, delete: true, export: true },
      quotes: { view: true, create: true, edit: true, delete: true, export: true },
      invoices: { view: true, create: true, edit: true, delete: true, export: true },
      products: { view: true, create: true, edit: true, delete: true, export: true },
      campaigns: { view: true, create: true, edit: true, delete: true, export: true },
      workflows: { view: true, create: true, edit: true, delete: true, export: true },
      reports: { view: true, create: true, edit: true, delete: true, export: true },
      settings: { view: true, create: true, edit: true, delete: true, export: true },
      team: { view: true, create: true, edit: true, delete: true, export: true },
      documents: { view: true, create: true, edit: true, delete: true, export: true },
      emailTemplates: { view: true, create: true, edit: true, delete: true, export: true },
      leadForms: { view: true, create: true, edit: true, delete: true, export: true },
      customFields: { view: true, create: true, edit: true, delete: true, export: true },
      auditLogs: { view: true, create: true, edit: true, delete: true, export: true },
      crmHistory: { view: true, create: true, edit: true, delete: true, export: true },
      integrations: { view: true, create: true, edit: true, delete: true, export: true },
      billing: { view: true, create: true, edit: true, delete: true, export: true },
    },
  };
}

function buildStaffPerms() {
  return {
    role: 'staff',
    customRoleId: null,
    isAdmin: false,
    visibilityMode: 'assigned',
    modules: {
      dashboard: { view: true, create: false, edit: false, delete: false, export: false },
      contacts: { view: true, create: true, edit: true, delete: false, export: false },
      companies: { view: true, create: true, edit: true, delete: false, export: false },
      deals: { view: true, create: true, edit: true, delete: false, export: false },
      tasks: { view: true, create: true, edit: true, delete: false, export: false },
      activities: { view: true, create: true, edit: true, delete: false, export: false },
      tickets: { view: true, create: true, edit: true, delete: false, export: false },
      quotes: { view: true, create: true, edit: true, delete: false, export: false },
      invoices: { view: true, create: false, edit: false, delete: false, export: false },
      products: { view: true, create: false, edit: false, delete: false, export: false },
      campaigns: { view: false, create: false, edit: false, delete: false, export: false },
      workflows: { view: false, create: false, edit: false, delete: false, export: false },
      reports: { view: true, create: false, edit: false, delete: false, export: false },
      settings: { view: false, create: false, edit: false, delete: false, export: false },
      team: { view: false, create: false, edit: false, delete: false, export: false },
      documents: { view: true, create: true, edit: false, delete: false, export: false },
      emailTemplates: { view: true, create: false, edit: false, delete: false, export: false },
      leadForms: { view: false, create: false, edit: false, delete: false, export: false },
      customFields: { view: false, create: false, edit: false, delete: false, export: false },
      auditLogs: { view: false, create: false, edit: false, delete: false, export: false },
      crmHistory: { view: true, create: true, edit: false, delete: false, export: false },
      integrations: { view: false, create: false, edit: false, delete: false, export: false },
      billing: { view: false, create: false, edit: false, delete: false, export: false },
    },
  };
}

describe('HTTP retry, Retry-After, and in-flight deduplication helpers', () => {
  it('parses Retry-After seconds, HTTP dates, and invalid headers safely', () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    expect(parseRetryAfterMs('3', now)).toBe(3000);
    expect(parseRetryAfterMs('120', now, 15_000)).toBe(15_000);
    expect(parseRetryAfterMs(new Date(now + 4000).toUTCString(), now)).toBe(4000);
    expect(parseRetryAfterMs(new Date(now - 2000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfterMs('not-a-valid-header', now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
    expect(parseRetryAfterMs('   ', now)).toBeNull();
  });

  it('computes bounded exponential backoff with jitter and honors Retry-After', () => {
    const suggested = computeBackoffDelayMs(0, '2', {
      randomImpl: () => 0.5,
      maxDelayMs: 15_000,
    });
    expect(suggested).toBeGreaterThanOrEqual(2000);
    expect(suggested).toBeLessThanOrEqual(2250);

    const a0 = computeBackoffDelayMs(0, null, { baseDelayMs: 500, randomImpl: () => 0.4 });
    const a1 = computeBackoffDelayMs(1, null, { baseDelayMs: 500, randomImpl: () => 0.4 });
    const a2 = computeBackoffDelayMs(2, null, { baseDelayMs: 500, randomImpl: () => 0.4 });
    expect(a1).toBeGreaterThan(a0);
    expect(a2).toBeGreaterThan(a1);

    const capped = computeBackoffDelayMs(10, '999', { maxDelayMs: 5000, randomImpl: () => 0.9 });
    expect(capped).toBeLessThanOrEqual(5000);
  });

  it('classifies permanent 4xx errors vs retryable 429/408', () => {
    expect(isPermanentClientErrorStatus(400)).toBe(true);
    expect(isPermanentClientErrorStatus(401)).toBe(true);
    expect(isPermanentClientErrorStatus(403)).toBe(true);
    expect(isPermanentClientErrorStatus(404)).toBe(true);
    expect(isPermanentClientErrorStatus(409)).toBe(true);
    expect(isPermanentClientErrorStatus(422)).toBe(true);
    expect(isPermanentClientErrorStatus(429)).toBe(false);
    expect(isPermanentClientErrorStatus(408)).toBe(false);
    expect(isPermanentClientErrorStatus(500)).toBe(false);
  });

  it('retries HTTP 429 with bounded attempts and Retry-After, never retries permanent 4xx, and respects AbortSignal', async () => {
    const sleeps: number[] = [];
    let callCount = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      callCount += 1;
      if (callCount <= 2) {
        return new Response(JSON.stringify({ error: 'slow down' }), {
          status: 429,
          headers: { 'Retry-After': '1' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const okRes = await fetchWithRetryAfter('https://example.test/api', undefined, {
      maxRetries: 2,
      fetchImpl: fetchMock,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      randomImpl: () => 0,
    });
    expect(okRes.status).toBe(200);
    expect(callCount).toBe(3);
    expect(sleeps).toEqual([1000, 1000]);

    for (const status of [400, 401, 403, 404, 409, 422]) {
      const permanentFetch = vi.fn<typeof fetch>(async () => new Response('{}', { status }));
      const res = await fetchWithRetryAfter('https://example.test/perm', undefined, {
        maxRetries: 3,
        fetchImpl: permanentFetch,
        sleepImpl: async () => undefined,
      });
      expect(res.status).toBe(status);
      expect(permanentFetch).toHaveBeenCalledTimes(1);
    }

    const controller = new AbortController();
    const abortFetch = vi.fn<typeof fetch>(async () => {
      return new Response('{}', { status: 429, headers: { 'Retry-After': '5' } });
    });
    const promise = fetchWithRetryAfter(
      'https://example.test/abort',
      { signal: controller.signal },
      {
        maxRetries: 2,
        fetchImpl: abortFetch,
        sleepImpl: async (_ms, sig) => {
          controller.abort(new DOMException('Workspace switched', 'AbortError'));
          if (sig?.aborted) throw sig.reason;
        },
      }
    );
    await expect(promise).rejects.toThrow();
    expect(abortFetch).toHaveBeenCalledTimes(1);
  });

  it('deduplicates simultaneous in-flight calls and clears after settlement', async () => {
    const dedupe = createInFlightDeduplicator<string>();
    let runs = 0;
    const work = async () => {
      runs += 1;
      await new Promise((r) => setTimeout(r, 15));
      return `run-${runs}`;
    };

    const [a, b, c] = await Promise.all([
      dedupe.run('ws_1', work),
      dedupe.run('ws_1', work),
      dedupe.run('ws_1', work),
    ]);
    expect(runs).toBe(1);
    expect(a).toBe('run-1');
    expect(b).toBe('run-1');
    expect(c).toBe('run-1');
    expect(dedupe.has('ws_1')).toBe(false);

    const next = await dedupe.run('ws_1', work);
    expect(runs).toBe(2);
    expect(next).toBe('run-2');
  });
});

describe('TeamHubService hydrateWorkspace deduplication', () => {
  it('shares a single loadTeamHubBundle call for concurrent hydration requests', async () => {
    let bundleCalls = 0;
    const mockAdapter = {
      getPersistenceMode: vi.fn(() => ({ mode: 'byos_disconnected' as const, provider: 'none' as const })),
      loadTeamHubBundle: vi.fn(async () => {
        bundleCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return {
          mode: 'byos_disconnected' as const,
          provider: null,
          bundle: null,
          teamSettings: null,
        };
      }),
    };

    const svc = new TeamHubService({
      byosPersistence: mockAdapter as unknown as NonNullable<
        ConstructorParameters<typeof TeamHubService>[0]
      >['byosPersistence'],
    });

    await Promise.all([
      svc.hydrateWorkspace('ws_dedupe_1'),
      svc.hydrateWorkspace('ws_dedupe_1'),
      svc.hydrateWorkspace('ws_dedupe_1'),
    ]);
    expect(bundleCalls).toBe(1);
  });
});

describe('Express rate-limit isolation and Retry-After behavior', () => {
  it('isolates /team/* read endpoints from authInviteRouteLimiter (45/min) and keys by caller token', async () => {
    const app = await createApp({ enableVite: false, startArchiveScheduler: false });
    const teamReadPaths = [
      '/api/workspaces/ws_rate_test/team/seats',
      '/api/workspaces/ws_rate_test/team/members',
      '/api/workspaces/ws_rate_test/team/custom-roles',
      '/api/workspaces/ws_rate_test/team/shares',
      '/api/workspaces/ws_rate_test/team/assignments',
      '/api/workspaces/ws_rate_test/team/transfers',
      '/api/workspaces/ws_rate_test/team/performance',
    ];
    const tokenA = 'Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.token_alpha_padding_123456';
    const tokenB = 'Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.token_bravo_padding_654321';

    // 56 reads (> authInviteRouteLimiter's 45/min cap) must never trigger HTTP 429
    for (let i = 0; i < 8; i += 1) {
      for (const p of teamReadPaths) {
        const res = await request(app).get(p).set('Authorization', tokenA);
        expect(res.status).not.toBe(429);
      }
    }

    // Distinct Bearer token behind the same IP remains unaffected
    const resB = await request(app)
      .get('/api/workspaces/ws_rate_test/team/seats')
      .set('Authorization', tokenB)
      .set('X-Workspace-Id', 'spoofed_header_ws');
    expect(resB.status).not.toBe(429);

    // Exhaust authInviteRouteLimiter (45/min) on an invite endpoint; verify 429 + Retry-After
    // and verify /team/seats read bucket is STILL completely isolated.
    let hit429: request.Response | null = null;
    for (let i = 0; i < 50; i += 1) {
      const res = await request(app)
        .post('/api/workspaces/ws_rate_test/team/invites')
        .set('Authorization', tokenA)
        .set('Content-Type', 'application/json')
        .set('X-Workspace-Id', `spoofed_ws_${i}`)
        .send({ email: `u${i}@example.test`, role: 'staff' });
      if (res.status === 429) {
        hit429 = res;
        break;
      }
    }
    expect(hit429).not.toBeNull();
    expect(hit429!.headers['retry-after'] || hit429!.headers['ratelimit']).toBeTruthy();

    const stillOpen = await request(app)
      .get('/api/workspaces/ws_rate_test/team/seats')
      .set('Authorization', tokenA);
    expect(stillOpen.status).not.toBe(429);
  }, 30_000);
});

describe('PostgreSQL single-record lookups, RBAC preservation, and PGlite timing benchmark', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  it('uses PK lookups instead of listRecordsSince(0), preserves Staff RBAC, workspace isolation, and idempotency', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    cleanups.push(() => executor.drain());

    await runPostgresSyncMigrations(executor);
    const syncHub = createPostgresSyncHub(executor);

    // Seed workspace A with 1 deal + settings (visMode = assigned) + 1 conflict, and workspace B with same recordId
    await syncHub.commitOperation({
      workspaceId: 'ws_a',
      operationId: 'op_seed_deal_1',
      actorUid: 'admin_1',
      actorName: 'Admin',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_1', title: 'Alpha Deal', value: 12000, ownerId: 'admin_1' },
    });
    await syncHub.commitOperation({
      workspaceId: 'ws_b',
      operationId: 'op_seed_deal_b',
      actorUid: 'admin_b',
      actorName: 'Admin B',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_1', title: 'Beta Deal', value: 99999, ownerId: 'admin_b' },
    });
    await syncHub.commitOperation({
      workspaceId: 'ws_a',
      operationId: 'op_seed_settings',
      actorUid: 'admin_1',
      actorName: 'Admin',
      module: 'workspace',
      recordId: 'workspace',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'workspace', staffVisibilityMode: 'assigned' },
    });

    // Direct workspace isolation check
    const recA = await syncHub.getRecordByKey('ws_a', 'deals', 'deal_1');
    const recB = await syncHub.getRecordByKey('ws_b', 'deals', 'deal_1');
    expect(recA?.data?.title).toBe('Alpha Deal');
    expect(recB?.data?.title).toBe('Beta Deal');
    const missing = await syncHub.getRecordByKey('ws_a', 'deals', 'nonexistent');
    expect(missing).toBeNull();

    // Idempotency check
    const dup = await syncHub.commitOperation({
      workspaceId: 'ws_a',
      operationId: 'op_seed_deal_1',
      actorUid: 'admin_1',
      actorName: 'Admin',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_1', title: 'Alpha Deal', value: 12000, ownerId: 'admin_1' },
    });
    expect(dup.status).toBe('duplicate');

    const fullScanSpy = vi.spyOn(syncHub, 'listRecordsSince');
    const singleKeySpy = vi.spyOn(syncHub, 'getRecordByKey');
    const batchKeysSpy = vi.spyOn(syncHub, 'getRecordsByKeys');

    let callerIsAdmin = true;
    const app = express();
    app.use(express.json());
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
            uid: callerIsAdmin ? 'admin_1' : 'staff_1',
            email: callerIsAdmin ? 'admin@example.test' : 'staff@example.test',
            displayName: callerIsAdmin ? 'Admin' : 'Staff',
          },
          idToken: 'tok',
          teamCaller: {
            uid: callerIsAdmin ? 'admin_1' : 'staff_1',
            email: callerIsAdmin ? 'admin@example.test' : 'staff@example.test',
            role: callerIsAdmin ? 'company_admin' : 'company_staff',
          },
        }),
        getEffectivePermissions: async () =>
          (callerIsAdmin ? buildFullAdminPerms() : buildStaffPerms()) as never,
      })
    );

    // 1. Admin single-record update uses getRecordByKey and skips listRecordsSince(ws, 0)
    fullScanSpy.mockClear();
    singleKeySpy.mockClear();
    const updRes = await request(app)
      .post('/api/workspaces/ws_a/sync/operations')
      .send({
        operationId: 'op_upd_deal_1',
        module: 'deals',
        recordId: 'deal_1',
        opType: 'update',
        baseRevision: 1,
        payload: { id: 'deal_1', title: 'Alpha Deal v2', value: 15000, ownerId: 'admin_1' },
      });
    expect(updRes.status).toBe(200);
    expect(singleKeySpy).toHaveBeenCalled();
    expect(fullScanSpy.mock.calls.filter((c) => c[1] === 0)).toHaveLength(0);

    // 2. Admin batch write uses getRecordsByKeys and skips listRecordsSince(ws, 0)
    fullScanSpy.mockClear();
    batchKeysSpy.mockClear();
    const batchRes = await request(app)
      .post('/api/workspaces/ws_a/sync/operations/batch')
      .send({
        operations: [
          {
            operationId: 'op_batch_contact_1',
            module: 'contacts',
            recordId: 'contact_1',
            opType: 'create',
            baseRevision: 0,
            payload: { id: 'contact_1', firstName: 'Ada', ownerId: 'admin_1' },
          },
        ],
      });
    expect(batchRes.status).toBe(200);
    expect(batchKeysSpy).toHaveBeenCalled();
    expect(fullScanSpy.mock.calls.filter((c) => c[1] === 0)).toHaveLength(0);

    // 3. Non-admin (assigned visibility) trying to update Admin-owned deal is still denied (403)
    callerIsAdmin = false;
    fullScanSpy.mockClear();
    const staffDenied = await request(app)
      .post('/api/workspaces/ws_a/sync/operations')
      .send({
        operationId: 'op_staff_denied',
        module: 'deals',
        recordId: 'deal_1',
        opType: 'update',
        baseRevision: 2,
        payload: { id: 'deal_1', title: 'Hijack', value: 1, ownerId: 'admin_1' },
      });
    expect(staffDenied.status).toBe(403);
    expect(fullScanSpy.mock.calls.filter((c) => c[1] === 0)).toHaveLength(0);

    // 4. Non-admin crmHistory write still safely calls listRecordsSince(ws, 0) to enforce visibility map
    fullScanSpy.mockClear();
    await request(app)
      .post('/api/workspaces/ws_a/sync/operations')
      .send({
        operationId: 'op_staff_history',
        module: 'crmHistory',
        recordId: 'hist_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'hist_1', entityType: 'deal', entityId: 'deal_1', action: 'note' },
      });
    expect(fullScanSpy.mock.calls.filter((c) => c[1] === 0).length).toBeGreaterThanOrEqual(1);

    // 5. Incremental admin restore skips listRecordsSince(ws, 0)
    const archiveEngine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: {
        resolveActiveCloudConnection: async () => null,
        uploadBinaryBuffer: async () => ({ relativePath: '', sizeBytes: 0 }),
        downloadBinaryBuffer: async () => null,
      },
    });
    const state = await syncHub.getWorkspaceState('ws_a');
    fullScanSpy.mockClear();
    const restoreRes = await archiveEngine.restoreWorkspaceForCaller({
      workspaceId: 'ws_a',
      caller: { uid: 'admin_1', role: 'company_admin' },
      localVerifiedWatermark: state.lastVerifiedSeqWatermark,
      localLastSeqNo: 2,
    });
    expect(restoreRes.mode).toBe('incremental_delta');
    expect(fullScanSpy.mock.calls.filter((c) => c[1] === 0)).toHaveLength(0);

    fullScanSpy.mockClear();
    const restoreFromZero = await archiveEngine.restoreWorkspaceForCaller({
      workspaceId: 'ws_a',
      caller: { uid: 'admin_1', role: 'company_admin' },
      localVerifiedWatermark: state.lastVerifiedSeqWatermark,
      localLastSeqNo: 0,
    });
    expect(restoreFromZero.mode).toBe('incremental_delta');
    // Previously called listRecordsSince(ws, 0) twice in parallel; now only once.
    expect(fullScanSpy.mock.calls.filter((c) => c[1] === 0)).toHaveLength(1);

    // 6. Seed 500 records and measure real PGlite single-key lookup vs full workspace scan
    for (let i = 0; i < 500; i += 1) {
      await syncHub.commitOperation({
        workspaceId: 'ws_bench',
        operationId: `op_bench_${i}`,
        actorUid: 'admin_1',
        actorName: 'Admin',
        module: 'contacts',
        recordId: `c_${i}`,
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: `c_${i}`,
          firstName: `User${i}`,
          lastName: 'Benchmark',
          email: `user${i}@example.test`,
          notes: 'benchmark payload '.repeat(8),
        },
      });
    }

    const tScan0 = performance.now();
    for (let i = 0; i < 20; i += 1) {
      const all = await syncHub.listRecordsSince('ws_bench', 0);
      if (all.length !== 500) throw new Error(`expected 500, got ${all.length}`);
    }
    const scanAvgMs = (performance.now() - tScan0) / 20;

    const tPk0 = performance.now();
    for (let i = 0; i < 20; i += 1) {
      const one = await syncHub.getRecordByKey('ws_bench', 'contacts', `c_${i * 20}`);
      if (!one) throw new Error('missing benchmark record');
    }
    const pkAvgMs = (performance.now() - tPk0) / 20;

    console.info(
      `[PGlite benchmark 500 records] listRecordsSince(0): ${scanAvgMs.toFixed(2)}ms avg | getRecordByKey: ${pkAvgMs.toFixed(2)}ms avg`
    );
    expect(pkAvgMs).toBeLessThan(scanAvgMs);
  }, 45_000);
});

describe('Stage 1 static guards: no legacy Drive polling, no redundant custom-roles fetch, lazy PDF export', () => {
  it('ensures useCrmData pauses Drive drain when disconnected and avoids redundant custom-roles fetch', () => {
    const useCrmDataSrc = fs.readFileSync(path.resolve('src/hooks/useCrmData.ts'), 'utf8');
    expect(useCrmDataSrc).toContain('!activeProvider || !activeProvider.isConnected() || !autoSync');
    expect(useCrmDataSrc).toContain('fetchWithRetryAfter');
    expect(useCrmDataSrc).toContain('refreshTeamHub: false');
    expect(useCrmDataSrc).toContain('lastTeamHubFocusRefreshRef');
  });

  it('ensures QuotesView and PublicQuotePage lazily load pdfExport', () => {
    const quotesView = fs.readFileSync(path.resolve('src/components/QuotesView.tsx'), 'utf8');
    const publicQuote = fs.readFileSync(path.resolve('src/components/PublicQuotePage.tsx'), 'utf8');
    expect(quotesView).not.toMatch(/^import\s+.*from\s+['"]\.\.\/lib\/pdfExport['"]/m);
    expect(publicQuote).not.toMatch(/^import\s+.*from\s+['"]\.\.\/lib\/pdfExport['"]/m);
    expect(quotesView).toContain("import('../lib/pdfExport')");
    expect(publicQuote).toContain("import('../lib/pdfExport')");
  });
});
