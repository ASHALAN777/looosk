import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server';
import { createBullMqAiQueueManager, createInMemoryAiQueueManager } from '../../src/lib/aiQueue';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';
import { createGoogleByosTokenStore } from '../../src/lib/googleByosTokens';
import { safeClosePopup, safeIsPopupClosed } from '../../src/lib/oauthPopup';
import { classifyPostgresError } from '../../src/lib/postgresPool';
import type { PostgresSyncHub } from '../../src/lib/postgresSyncHub';
import type { SqliteWorkspaceStore } from '../../src/lib/sqliteWorkspaceStore';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter';
import { WorkspaceSyncController } from '../../src/lib/syncClient';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

const OWNER_CALLER: VerifiedCaller = {
  uid: 'uid_inc_owner',
  email: 'owner@incident.test',
  displayName: 'Incident Owner',
  emailVerified: true,
  companyId: 'ws_inc_owner',
  role: 'company_admin',
};

describe('Production incident regressions', () => {
  it('classifies ENETUNREACH (IPv6 Supabase), EHOSTUNREACH, and EADDRNOTAVAIL as 503 POSTGRES_UNAVAILABLE', async () => {
    const ipv6Err = Object.assign(
      new Error(
        'connect ENETUNREACH 2a05:d018:ea6:fe00:7baa:dd98:d08e:6bc0:5432 - Local (:::0)'
      ),
      { code: 'ENETUNREACH' }
    );
    const classified = classifyPostgresError(ipv6Err);
    expect(classified).not.toBeNull();
    expect(classified!.code).toBe('POSTGRES_UNAVAILABLE');
    expect(classified!.message).toContain('IPv6');
    expect(classified!.message).toContain('Session Pooler');

    const hostErr = Object.assign(new Error('connect EHOSTUNREACH 10.0.0.1:5432'), {
      code: 'EHOSTUNREACH',
    });
    expect(classifyPostgresError(hostErr)?.code).toBe('POSTGRES_UNAVAILABLE');

    const addrErr = Object.assign(new Error('connect EADDRNOTAVAIL 127.0.0.1:5432'), {
      code: 'EADDRNOTAVAIL',
    });
    expect(classifyPostgresError(addrErr)?.code).toBe('POSTGRES_UNAVAILABLE');

    // Sync router must map ENETUNREACH to HTTP 503 POSTGRES_UNAVAILABLE, not unhandled HTTP 500
    const failingSyncHub = {
      restoreWorkspace: async () => {
        throw ipv6Err;
      },
      getStatusSnapshot: async () => {
        throw ipv6Err;
      },
      getWorkspaceStatus: async () => {
        throw ipv6Err;
      },
      getWorkspaceStatusSummary: async () => {
        throw ipv6Err;
      },
      commitOperation: async () => {
        throw ipv6Err;
      },
      submitOperation: async () => {
        throw ipv6Err;
      },
      getPendingOperationsCount: async () => {
        throw ipv6Err;
      },
      listOpenConflicts: async () => {
        throw ipv6Err;
      },
      listOperationsSince: async () => {
        throw ipv6Err;
      },
      getRecordByKey: async () => {
        throw ipv6Err;
      },
      getRecordsByKeys: async () => {
        throw ipv6Err;
      },
      getLatestWorkspaceSettingsRecord: async () => {
        throw ipv6Err;
      },
    } as unknown as PostgresSyncHub;

    const app = express();
    app.use(express.json());
    app.use(
      createSyncApiRouter({
        syncHub: failingSyncHub,
        sseBroker: {
          issueTicket: () => ({ ticket: 't', expiresAt: new Date().toISOString() }),
          consumeTicket: () => null,
          addClient: () => {},
          removeClient: () => {},
          broadcast: () => {},
        } as never,
        archiveEngine: {
          runWorkspaceArchive: async () => ({ ok: true }),
          getLatestVerifiedManifest: async () => null,
          restoreWorkspaceForCaller: async () => {
            throw ipv6Err;
          },
        } as never,
        postgresConfigured: true,
        postgresConfigError: null,
        enforcePaidPass: false,
        isValidWorkspaceId: (id) => /^[a-zA-Z0-9_-]{3,128}$/.test(id),
        verifyWorkspaceCaller: async (_req, _res, _wsId) => ({
          caller: {
            uid: OWNER_CALLER.uid,
            email: OWNER_CALLER.email,
            displayName: OWNER_CALLER.displayName,
            role: OWNER_CALLER.role,
          },
          idToken: 'owner-tok',
          teamCaller: {
            uid: OWNER_CALLER.uid,
            email: OWNER_CALLER.email,
            displayName: OWNER_CALLER.displayName,
            role: 'company_admin',
            companyId: OWNER_CALLER.companyId,
          },
        }),
        getEffectivePermissions: async () => ({
          isOwnerOrAdmin: true,
          roleId: 'owner',
          roleName: 'Owner',
          permissions: {},
        }) as never,
      })
    );

    const restoreRes = await request(app)
      .get('/api/workspaces/ws_inc_owner/sync/restore')
      .set('Authorization', 'Bearer owner-tok')
      .expect(503);
    expect(restoreRes.body.code).toBe('POSTGRES_UNAVAILABLE');

    const statusRes = await request(app)
      .get('/api/workspaces/ws_inc_owner/sync/status')
      .set('Authorization', 'Bearer owner-tok')
      .expect(503);
    expect(statusRes.body.code).toBe('POSTGRES_UNAVAILABLE');

    const opsRes = await request(app)
      .post('/api/workspaces/ws_inc_owner/sync/operations')
      .set('Authorization', 'Bearer owner-tok')
      .send({
        operationId: 'op_test_1',
        module: 'deals',
        recordId: 'deal_1',
        opType: 'create',
        baseRevision: 0,
        payload: { title: 'Test deal' },
      })
      .expect(503);
    expect(opsRes.body.code).toBe('POSTGRES_UNAVAILABLE');
  });

  it('bounds SSE retries on persistent 500 errors, pauses on 401/403, and preserves local outbox ops', async () => {
    vi.useFakeTimers();
    const originalEventSource = globalThis.EventSource;
    globalThis.EventSource = class MockEventSource {
      constructor(_url: string) {}
      addEventListener() {}
      close() {}
      onerror: (() => void) | null = null;
    } as unknown as typeof EventSource;

    try {
      const pendingOps = [
        {
          operationId: 'op_preserve_1',
          module: 'deals',
          recordId: 'deal_1',
          opType: 'update',
          baseRevision: 0,
          payload: { title: 'Keep me safe' },
          changedFields: ['title'],
          baseSnapshot: null,
          clientCreatedAt: new Date().toISOString(),
          attempts: 0,
          status: 'pending' as const,
        },
      ];
      let ackCalled = false;
      const markedFailed: string[] = [];

      const sqliteStore = {
        getEngineKind: () => 'sqlite-opfs' as const,
        migrateFromIndexedDbIfNeeded: async () => {},
        getMeta: async () => ({
          lastAcceptedSeqNo: 0,
          lastVerifiedWatermark: 0,
          lastVerifiedManifestSha256: null,
          lastVerifiedAt: null,
        }),
        getPendingOutboxOperations: async () => pendingOps,
        markOutboxOperationFailed: async ({ operationId }: { operationId: string }) => {
          markedFailed.push(operationId);
        },
        markOutboxOperationAcked: async () => {
          ackCalled = true;
        },
      } as unknown as SqliteWorkspaceStore;

      let ticketCalls = 0;
      const uiStates: Array<{ postgresAvailable: boolean; detailedState: string }> = [];
      const controller = new WorkspaceSyncController({
        workspaceId: 'ws_inc_owner',
        workspaceKey: 'ws_inc_owner',
        storageProvider: 'google-drive',
        sqliteStore,
        getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
        onRemoteStateApplied: () => {},
        onSyncUiStateChange: (st) => {
          uiStates.push({
            postgresAvailable: st.postgresAvailable,
            detailedState: st.detailedState,
          });
        },
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes('/sync/restore')) {
            return new Response(JSON.stringify({ error: 'internal error' }), { status: 500 });
          }
          if (url.includes('/sync/operations')) {
            return new Response(JSON.stringify({ error: 'internal error' }), { status: 500 });
          }
          if (url.includes('/sync/sse-ticket')) {
            ticketCalls += 1;
            return new Response(JSON.stringify({ error: 'internal error' }), { status: 500 });
          }
          return new Response('{}', { status: 404 });
        },
      });

      // initializeAndRestore stops before spamming flush/SSE when restore returns 500
      await controller.initializeAndRestore();
      expect(uiStates.at(-1)?.postgresAvailable).toBe(false);
      expect(uiStates.at(-1)?.detailedState).toBe('pg-unavailable');
      expect(ticketCalls).toBe(0);

      // Flush preserves pending op in local outbox when backend returns 500
      await controller.flushOutbox();
      expect(ackCalled).toBe(false);
      expect(markedFailed).toEqual(['op_preserve_1']);

      // Persistent 500 SSE ticket failures stop after bounded max retries (1 initial + 6 retries = 7)
      await controller.connectSseStream();
      for (let i = 0; i < 15; i += 1) {
        await vi.advanceTimersByTimeAsync(70_000);
      }
      expect(ticketCalls).toBe(7);

      // 401 pauses SSE immediately with zero retries
      let authTicketCalls = 0;
      const authController = new WorkspaceSyncController({
        workspaceId: 'ws_inc_owner',
        workspaceKey: 'ws_inc_owner',
        storageProvider: 'google-drive',
        sqliteStore,
        getAuthHeaders: async () => ({ Authorization: 'Bearer expired-tok' }),
        onRemoteStateApplied: () => {},
        onSyncUiStateChange: () => {},
        fetchImpl: async () => {
          authTicketCalls += 1;
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
        },
      });
      await authController.connectSseStream();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(authTicketCalls).toBe(1);

      controller.destroy();
      authController.destroy();
    } finally {
      globalThis.EventSource = originalEventSource;
    }
  });

  it('distinguishes missing vs undecryptable Google BYOS credentials and refuses OAuth callback without refresh token', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'veylo-byos-inc-'));
    tempDirs.push(tmpDir);

    const encryptionSecret = 'key-version-a-secret-material-123456';
    const store = createGoogleByosTokenStore({
      durableStoreDir: tmpDir,
      encryptionSecret,
    });
    await store.saveToken({
      workspaceId: 'ws_inc_owner',
      uid: 'ws_inc_owner',
      provider: 'google-drive',
      credentialScope: 'owner_workspace_shared',
      email: 'drive@incident.test',
      refreshToken: 'refresh-tok-secret-value',
    });

    // Tamper with authTag inside the stored envelope file (skip any index file)
    const files = await fs.readdir(tmpDir);
    let credFile: string | undefined;
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const content = JSON.parse(await fs.readFile(path.join(tmpDir, f), 'utf8'));
      if (content && typeof content === 'object' && 'authTag' in content) {
        credFile = f;
        break;
      }
    }
    expect(credFile).toBeTruthy();
    const credPath = path.join(tmpDir, credFile!);
    const parsed = JSON.parse(await fs.readFile(credPath, 'utf8'));
    parsed.authTag = Buffer.alloc(16, 0xaa).toString('base64');
    await fs.writeFile(credPath, JSON.stringify(parsed), 'utf8');

    // Undecryptable envelope must throw 503 BYOS_CREDENTIAL_DECRYPT_FAILED (never silently return null -> 404)
    await expect(
      store.getWorkspaceSharedToken({
        workspaceId: 'ws_inc_owner',
        provider: 'google-drive',
      })
    ).rejects.toMatchObject({
      status: 503,
      code: 'BYOS_CREDENTIAL_DECRYPT_FAILED',
    });

    const app = await createApp({
      enableVite: false,
      appBaseUrl: 'https://crm.veylo.example.com',
      verifyMasterToken: async (tok) =>
        tok === 'owner-tok'
          ? {
              ...OWNER_CALLER,
              uid: 'ws_inc_owner',
              admin: true,
            }
          : null,
      googleByosTokenStore: store,
      oauthCredentials: {
        googleClientId: 'test-client-id',
        googleClientSecret: 'test-client-secret',
      },
      oauthFetch: async (url) => {
        if (String(url).includes('oauth2.googleapis.com/token')) {
          return new Response(
            JSON.stringify({ access_token: 'access-no-refresh', expires_in: 3600 }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ user: { emailAddress: 'drive@incident.test' } }),
          { status: 200 }
        );
      },
    });

    // Token endpoint must return 503 BYOS_CREDENTIAL_DECRYPT_FAILED, NOT 404 GOOGLE_REFRESH_TOKEN_MISSING
    const tokenRes = await request(app)
      .post('/api/byos/google/token')
      .set('Authorization', 'Bearer owner-tok')
      .send({})
      .expect(503);
    expect(tokenRes.body.code).toBe('BYOS_CREDENTIAL_DECRYPT_FAILED');

    // Status endpoint reports credentialErrorCode without crashing
    const statusRes = await request(app)
      .get('/api/byos/ws_inc_owner/status')
      .set('Authorization', 'Bearer owner-tok')
      .expect(200);
    expect(statusRes.body.credentialErrorCode).toBe('BYOS_CREDENTIAL_DECRYPT_FAILED');

    // Callback without refresh_token when existing envelope cannot be decrypted must return VEYLO_OAUTH_ERROR (400)
    const authUrlRes = await request(app)
      .get('/api/byos/google/auth-url')
      .set('Authorization', 'Bearer owner-tok')
      .expect(200);
    const state = new URL(authUrlRes.body.url).searchParams.get('state')!;
    const cbRes = await request(app)
      .get('/api/byos/google/callback')
      .query({ code: 'no-refresh-code', state })
      .expect(400);
    expect(cbRes.text).toContain('VEYLO_OAUTH_ERROR');
    expect(cbRes.text).toContain('offline refresh token');
  });

  it('exposes AI workerRunning/workerReady telemetry independently from Redis connectivity', async () => {
    const memQueue = createInMemoryAiQueueManager({
      concurrency: 2,
      processor: async () => ({ status: 'completed' }),
    });
    const memTel = await memQueue.getTelemetry();
    expect(memTel.workerRunning).toBe(true);
    expect(memTel.workerReady).toBe(true);
    expect(memTel.workerError).toBeNull();
    await memQueue.close();

    const unconfiguredRedis = createBullMqAiQueueManager('', { startInProcessWorker: false });
    const redisTel = await unconfiguredRedis.getTelemetry();
    expect(redisTel.workerRunning).toBe(false);
    expect(redisTel.workerReady).toBe(false);
    await unconfiguredRedis.close();
  });

  it('handles COOP-restricted popup.closed and popup.close() safely without throwing', () => {
    const blockedPopup = {
      get closed(): boolean {
        throw new Error('Blocked by Cross-Origin-Opener-Policy');
      },
      close() {
        throw new Error('Blocked by Cross-Origin-Opener-Policy');
      },
    };
    expect(() => safeIsPopupClosed(blockedPopup)).not.toThrow();
    expect(safeIsPopupClosed(blockedPopup)).toBe(false);
    expect(() => safeClosePopup(blockedPopup)).not.toThrow();
  });

  it('ensures only one active SSE connection attempt runs at a time (mutex lock)', async () => {
    const originalEventSource = globalThis.EventSource;
    globalThis.EventSource = class MockEventSource {
      constructor(_url: string) {}
      addEventListener() {}
      close() {}
      onerror: (() => void) | null = null;
    } as unknown as typeof EventSource;

    try {
      let ticketCalls = 0;
      let resolveTicket: (() => void) | null = null;
      const pendingTicketPromise = new Promise<void>((r) => {
        resolveTicket = r;
      });

      const controller = new WorkspaceSyncController({
        workspaceId: 'ws_inc_mutex',
        workspaceKey: 'ws_inc_mutex',
        storageProvider: 'google-drive',
        sqliteStore: {
          getEngineKind: () => 'sqlite-opfs' as const,
          getPendingOutboxOperations: async () => [],
        } as unknown as SqliteWorkspaceStore,
        getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
        onRemoteStateApplied: () => {},
        onSyncUiStateChange: () => {},
        fetchImpl: async (input) => {
          if (String(input).includes('/sync/sse-ticket')) {
            ticketCalls += 1;
            await pendingTicketPromise;
            return new Response(JSON.stringify({ ticket: 'tok_1' }), { status: 200 });
          }
          return new Response('{}', { status: 200 });
        },
      });

      // Fire 3 simultaneous connectSseStream calls
      const p1 = controller.connectSseStream();
      const p2 = controller.connectSseStream();
      const p3 = controller.connectSseStream();

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(ticketCalls).toBe(1);
      resolveTicket!();
      await Promise.all([p1, p2, p3]);
      expect(ticketCalls).toBe(1);
      controller.destroy();
    } finally {
      globalThis.EventSource = originalEventSource;
    }
  });

  it('stops restore retries on permanent 404/400/403 and bounds transient 500 restore retries', async () => {
    vi.useFakeTimers();
    let restoreCalls = 0;
    const notFoundController = new WorkspaceSyncController({
      workspaceId: 'ws_not_found',
      workspaceKey: 'ws_not_found',
      storageProvider: 'google-drive',
      sqliteStore: {
        getEngineKind: () => 'sqlite-opfs' as const,
        migrateFromIndexedDbIfNeeded: async () => {},
        getMeta: async () => ({
          lastAcceptedSeqNo: 0,
          lastVerifiedWatermark: 0,
          lastVerifiedManifestSha256: null,
          lastVerifiedAt: null,
        }),
        getPendingOutboxOperations: async () => [],
      } as unknown as SqliteWorkspaceStore,
      getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
      onRemoteStateApplied: () => {},
      onSyncUiStateChange: () => {},
      fetchImpl: async () => {
        restoreCalls += 1;
        return new Response(JSON.stringify({ error: 'Workspace not found' }), { status: 404 });
      },
    });

    await notFoundController.initializeAndRestore();
    expect(notFoundController.isPausedForPermanentError()).toBe(true);
    expect(notFoundController.getPermanentErrorCode()).toBe(404);
    expect(restoreCalls).toBe(1);

    // Advancing timers should NOT trigger another restore call
    await vi.advanceTimersByTimeAsync(300_000);
    expect(restoreCalls).toBe(1);
    notFoundController.destroy();

    // Transient 500 restore retries: bounds at maxRestoreRetries (1 initial + 6 retries = 7 total calls)
    let transientCalls = 0;
    const transientController = new WorkspaceSyncController({
      workspaceId: 'ws_transient',
      workspaceKey: 'ws_transient',
      storageProvider: 'google-drive',
      sqliteStore: {
        getEngineKind: () => 'sqlite-opfs' as const,
        migrateFromIndexedDbIfNeeded: async () => {},
        getMeta: async () => ({
          lastAcceptedSeqNo: 0,
          lastVerifiedWatermark: 0,
          lastVerifiedManifestSha256: null,
          lastVerifiedAt: null,
        }),
        getPendingOutboxOperations: async () => [],
      } as unknown as SqliteWorkspaceStore,
      getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
      onRemoteStateApplied: () => {},
      onSyncUiStateChange: () => {},
      fetchImpl: async () => {
        transientCalls += 1;
        return new Response(JSON.stringify({ error: 'Postgres busy' }), { status: 500 });
      },
    });

    await transientController.initializeAndRestore();
    expect(transientCalls).toBe(1);

    // Advance through all retry intervals
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(70_000);
    }
    expect(transientController.isRestoreExhausted()).toBe(true);
    expect(transientCalls).toBe(7); // 1 initial + 6 max retries

    // Calling retryConnection() resets exhausted and retries
    transientController.retryConnection();
    expect(transientController.isRestoreExhausted()).toBe(false);
    transientController.destroy();
  });

  it('preserves outbox ops during 500 and synchronizes them successfully after backend recovery', async () => {
    let serverFailing = true;
    const opsSent: string[] = [];
    const opsAcked: string[] = [];
    const pending = [
      {
        operationId: 'op_recover_1',
        module: 'deals',
        recordId: 'deal_10',
        opType: 'create' as const,
        baseRevision: 0,
        payload: { title: 'Durable deal' },
        changedFields: ['title'],
        clientCreatedAt: new Date().toISOString(),
        attempts: 0,
        status: 'pending' as const,
      },
    ];

    const mockSqlite = {
      getEngineKind: () => 'sqlite-opfs' as const,
      getPendingOutboxOperations: async () =>
        pending.filter((p) => !opsAcked.includes(p.operationId)),
      markOutboxOperationFailed: async () => {},
      markOutboxOperationAcked: async ({ operationId }: { operationId: string }) => {
        opsAcked.push(operationId);
      },
    } as unknown as SqliteWorkspaceStore;

    const controller = new WorkspaceSyncController({
      workspaceId: 'ws_recover',
      workspaceKey: 'ws_recover',
      storageProvider: 'google-drive',
      sqliteStore: mockSqlite,
      getAuthHeaders: async () => ({ Authorization: 'Bearer owner-tok' }),
      onRemoteStateApplied: () => {},
      onSyncUiStateChange: () => {},
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes('/sync/operations')) {
          if (serverFailing) {
            return new Response(JSON.stringify({ error: 'DB down' }), { status: 500 });
          }
          opsSent.push('op_recover_1');
          return new Response(
            JSON.stringify({
              operation: { seqNo: 1, resultingRevision: 1, payload: {} },
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 200 });
      },
    });

    // First attempt fails: 500
    await controller.flushOutbox();
    expect(opsAcked.length).toBe(0);
    expect(pending.length).toBe(1); // Not deleted from local outbox

    // Server recovers: flush succeeds
    serverFailing = false;
    await controller.flushOutbox();
    expect(opsSent).toContain('op_recover_1');
    expect(opsAcked).toContain('op_recover_1');

    controller.destroy();
  });
});
