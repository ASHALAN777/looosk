import { describe, expect, it, vi, afterEach } from 'vitest';
import request from 'supertest';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../../server.ts';
import {
  DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES,
  DrivePersistenceConfigError,
  formatIdleDurationLabel,
  resolveDrivePersistenceIdleConfig,
} from '../../src/lib/drivePersistenceConfig.ts';
import {
  CONNECTION_PERSISTENCE_STATES,
  deriveConnectionPersistenceState,
  getConnectionPersistencePresentation,
} from '../../src/lib/connectionStateMachine.ts';
import {
  SYNC_TIMING_STAGES,
  SyncTimingRecorder,
} from '../../src/lib/syncTimingTelemetry.ts';
import { createGoogleByosTokenStore } from '../../src/lib/googleByosTokens.ts';
import { createByosWorkspaceCoordinator } from '../../src/lib/byosExclusivity.ts';
import { BillingHttpError } from '../../src/lib/dodoBilling.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter.ts';
import { createSyncSseBroker } from '../../src/lib/syncSseBroker.ts';
import { createCloudArchiveEngine } from '../../src/lib/cloudArchiveEngine.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import express from 'express';

function createPgliteExecutor(db: PGlite): PostgresExecutor {
  const queryable = (client: { query: PGlite['query'] }): PostgresQueryable => ({
    async query<T = Record<string, unknown>>(text: string, params?: unknown[]) {
      const res = await client.query(text, params as unknown[] | undefined);
      return {
        rows: res.rows as T[],
        rowCount: res.affectedRows ?? res.rows.length,
      };
    },
  });
  return {
    backendKind: 'pglite',
    isConfigured: () => true,
    ...queryable(db),
    async transaction<T>(fn: (tx: PostgresQueryable) => Promise<T>): Promise<T> {
      return db.transaction(async (tx) => fn(queryable(tx as unknown as PGlite)));
    },
    async withAdvisoryLock<T>(_lockKey: string, fn: () => Promise<T>): Promise<{ acquired: boolean; result?: T }> {
      return { acquired: true, result: await fn() };
    },
    async healthCheck() {
      return { ok: true, latencyMs: 1 };
    },
    getStats() {
      return {
        configured: true,
        connected: true,
        backendKind: 'pglite' as const,
        totalCount: 1,
        idleCount: 1,
        waitingCount: 0,
        lastError: null,
        lastHealthCheckAt: null,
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
      await db.close();
    },
  };
}

function makeMemoryTokenStore() {
  const map = new Map<string, { v: 2; alg: 'aes-256-gcm'; keyVersion: number; workspaceId: string; uid: string; provider: 'google-drive'; credentialScope: 'owner_workspace_shared' | 'user_scoped'; email: string | null; iv: string; authTag: string; ciphertext: string; updatedAtIso: string }>();
  return createGoogleByosTokenStore({
    backend: {
      name: 'test-memory',
      async put(k, env) {
        map.set(k, env);
      },
      async get(k) {
        return map.get(k) ?? null;
      },
      async delete(k) {
        map.delete(k);
      },
      async deleteByWorkspace(wsId) {
        for (const [k, v] of map.entries()) {
          if (v.workspaceId === wsId) map.delete(k);
        }
      },
    },
    encryptionSecret: 'unit-test-encryption-secret-32chars!',
  });
}

describe('VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES validation', () => {
  const originalEnv = process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES;
    } else {
      process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES = originalEnv;
    }
  });

  it('defaults to 3 minutes when unset or blank', () => {
    expect(resolveDrivePersistenceIdleConfig({})).toEqual({
      idleMinutes: DEFAULT_DRIVE_PERSISTENCE_IDLE_MINUTES,
      idleMs: 180_000,
      source: 'default',
    });
    expect(resolveDrivePersistenceIdleConfig({ VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES: '   ' }).idleMinutes).toBe(3);
  });

  it.each([1, 3, 5, 15, 60, 240])('accepts valid positive integer %i', (minutes) => {
    const cfg = resolveDrivePersistenceIdleConfig({
      VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES: String(minutes),
    });
    expect(cfg).toEqual({
      idleMinutes: minutes,
      idleMs: minutes * 60_000,
      source: 'env',
    });
  });

  it.each(['0', '-1', '-15', '2.5', '3.0', 'abc', '3m', 'NaN', 'Infinity', '03'])(
    'throws DrivePersistenceConfigError for invalid value %j',
    (badValue) => {
      expect(() =>
        resolveDrivePersistenceIdleConfig({
          VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES: badValue,
        })
      ).toThrow(DrivePersistenceConfigError);
    }
  );

  it('formats labels cleanly', () => {
    expect(formatIdleDurationLabel(3)).toBe('3m');
    expect(formatIdleDurationLabel(60)).toBe('1h');
    expect(formatIdleDurationLabel(240)).toBe('4h');
  });

  it('fails server startup immediately when VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES is invalid', async () => {
    process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES = '0';
    await expect(createApp({ enableVite: false })).rejects.toThrow(DrivePersistenceConfigError);
  });
});

describe('13-state authoritative connection & persistence state machine', () => {
  it('defines all 13 required states with distinct labels', () => {
    expect(CONNECTION_PERSISTENCE_STATES).toHaveLength(13);
    const labels = new Set(
      CONNECTION_PERSISTENCE_STATES.map((s) => getConnectionPersistencePresentation(s).label)
    );
    expect(labels.size).toBe(13);
  });

  it('transitions deterministically across key operational states', () => {
    expect(
      deriveConnectionPersistenceState({
        driveConnected: false,
        postgresAvailable: true,
        archivalStatus: 'idle',
        pendingTemporaryOpsCount: 0,
        lastAcceptedSeqNo: 0,
        lastVerifiedSeqWatermark: 0,
      })
    ).toBe('workspace-ready');

    expect(
      deriveConnectionPersistenceState({
        driveConnected: false,
        postgresAvailable: false,
        archivalStatus: 'idle',
        pendingTemporaryOpsCount: 0,
        lastAcceptedSeqNo: 0,
        lastVerifiedSeqWatermark: 0,
      })
    ).toBe('postgres-unavailable');

    expect(
      deriveConnectionPersistenceState({
        driveConnected: true,
        driveVerificationFailed: true,
        postgresAvailable: true,
        archivalStatus: 'idle',
        pendingTemporaryOpsCount: 0,
        lastAcceptedSeqNo: 0,
        lastVerifiedSeqWatermark: 0,
      })
    ).toBe('drive-verification-failed');

    expect(
      deriveConnectionPersistenceState({
        driveConnected: true,
        postgresAvailable: false,
        archivalStatus: 'idle',
        pendingTemporaryOpsCount: 0,
        lastAcceptedSeqNo: 0,
        lastVerifiedSeqWatermark: 0,
      })
    ).toBe('postgres-unavailable');

    expect(
      deriveConnectionPersistenceState({
        driveConnected: true,
        postgresAvailable: true,
        archivalStatus: 'idle',
        pendingTemporaryOpsCount: 2,
        lastAcceptedSeqNo: 2,
        lastVerifiedSeqWatermark: 0,
      })
    ).toBe('drive-persistence-pending');

    expect(
      deriveConnectionPersistenceState({
        driveConnected: true,
        postgresAvailable: true,
        archivalStatus: 'archiving',
        pendingTemporaryOpsCount: 2,
        lastAcceptedSeqNo: 2,
        lastVerifiedSeqWatermark: 0,
      })
    ).toBe('drive-persistence-in-progress');

    expect(
      deriveConnectionPersistenceState({
        driveConnected: true,
        postgresAvailable: true,
        archivalStatus: 'idle',
        pendingTemporaryOpsCount: 0,
        lastAcceptedSeqNo: 5,
        lastVerifiedSeqWatermark: 5,
      })
    ).toBe('drive-persistence-verified');

    expect(
      deriveConnectionPersistenceState({
        driveConnected: true,
        postgresAvailable: true,
        archivalStatus: 'error',
        pendingTemporaryOpsCount: 1,
        lastAcceptedSeqNo: 6,
        lastVerifiedSeqWatermark: 5,
      })
    ).toBe('recovery-required');
  });
});

describe('12-stage redacted timing telemetry', () => {
  it('supports all 12 stages and redacts sensitive secrets', () => {
    expect(SYNC_TIMING_STAGES).toHaveLength(12);
    const recorder = new SyncTimingRecorder({ logger: null });
    for (const stage of SYNC_TIMING_STAGES) {
      recorder.record({
        requestId: 'req_1',
        workspaceId: 'ws_demo',
        stage,
        durationMs: 12,
        outcome: 'ok',
        errorCode: stage === 'first_save' ? 'ya29.secret_token_value' : null,
      });
    }
    const events = recorder.getRecentForWorkspace('ws_demo', 20);
    expect(events).toHaveLength(12);
    expect(events.map((e) => e.stage)).toEqual([...SYNC_TIMING_STAGES]);
    const saveEvent = events.find((e) => e.stage === 'first_save');
    expect(saveEvent?.errorCode).not.toContain('ya29.secret_token_value');
  });
});

describe('Billing sync-entitlements, OAuth verification gate, token reuse & status API', () => {
  const prevIdle = process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES;
  const prevClientId = process.env.GOOGLE_CLIENT_ID;
  const prevClientSecret = process.env.GOOGLE_CLIENT_SECRET;

  afterEach(() => {
    if (prevIdle === undefined) delete process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES;
    else process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES = prevIdle;
    if (prevClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevClientId;
    if (prevClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevClientSecret;
  });

  it('returns structured 404 WORKSPACE_NOT_FOUND on sync-entitlements when workspace does not exist', async () => {
    process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES = '5';
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (tok: string) =>
        tok === 'owner-tok'
          ? { uid: 'uid_owner', email: 'owner@acme.test', emailVerified: true, status: 'active' }
          : null,
      billingStore: {
        recalculateWorkspaceEntitlements: async () => {
          throw new BillingHttpError(404, 'Workspace not found.', 'WORKSPACE_NOT_FOUND');
        },
      } as unknown as NonNullable<Parameters<typeof createApp>[0]>['billingStore'],
    });

    const res = await request(app)
      .post('/api/billing/sync-entitlements')
      .set('Authorization', 'Bearer owner-tok')
      .send({ workspaceId: 'ws_missing_1' })
      .expect(404);

    expect(res.body.code).toBe('WORKSPACE_NOT_FOUND');
    expect(res.body.error).toContain('Workspace not found');
  });

  it('withholds OAuth Connected when Drive folder check fails, succeeds only when both pass, and isolates Staff status', async () => {
    process.env.VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES = '3';
    process.env.GOOGLE_CLIENT_ID = 'test-client-id';
    process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';

    const tokenStore = makeMemoryTokenStore();
    const coordinator = createByosWorkspaceCoordinator({
      tokenStore,
      useFirestore: false,
    });

    let folderShouldFail = true;
    const fakeFolderRegistry: Record<string, { rootFolderId: string; employeeFolders: Record<string, { driveFolderId: string }>; hierarchyVersion: number; repairRequired: boolean; repairReason: string | null }> = {};

    const oauthFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        const bodyStr = String(init?.body || '');
        if (bodyStr.includes('code=code-with-refresh')) {
          return new Response(
            JSON.stringify({
              access_token: 'access-1',
              refresh_token: 'refresh-1',
              expires_in: 3600,
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            access_token: 'access-2',
            expires_in: 3600,
          }),
          { status: 200 }
        );
      }
      if (url.includes('drive/v3/about')) {
        return new Response(JSON.stringify({ user: { emailAddress: 'owner@acme.test' } }), {
          status: 200,
        });
      }
      return new Response('{}', { status: 200 });
    });

    const app = await createApp({
      enableVite: false,
      googleByosTokenStore: tokenStore,
      byosCoordinator: coordinator,
      oauthFetch: oauthFetch as unknown as typeof fetch,
      verifyMasterToken: async (tok: string) => {
        if (tok === 'owner-tok') {
          return {
            uid: 'uid_owner',
            email: 'owner@acme.test',
            emailVerified: true,
            status: 'active',
            role: 'company_admin',
            companyId: 'uid_owner',
            admin: true,
          };
        }
        if (tok === 'staff-tok') {
          return {
            uid: 'uid_staff',
            email: 'staff@acme.test',
            emailVerified: true,
            status: 'active',
            role: 'company_staff',
            companyId: 'uid_owner',
          };
        }
        return null;
      },
      provisionAdminDriveRoot: async ({ workspaceId, adminUid }) => {
        if (folderShouldFail) {
          throw new Error('Root folder verification failed due to permissions.');
        }
        fakeFolderRegistry[workspaceId] = {
          rootFolderId: 'drive_root_123',
          employeeFolders: {
            [adminUid]: { driveFolderId: 'drive_admin_456' },
          },
          hierarchyVersion: 2,
          repairRequired: false,
          repairReason: null,
        };
        return {
          rootFolderId: 'drive_root_123',
          adminFolderId: 'drive_admin_456',
        };
      },
    });

    // 1. Token endpoint before connect -> structured 404 GOOGLE_REFRESH_TOKEN_MISSING
    const missingTokRes = await request(app)
      .post('/api/byos/google/token')
      .set('Authorization', 'Bearer owner-tok')
      .send({})
      .expect(404);
    expect(missingTokRes.body.code).toBe('GOOGLE_REFRESH_TOKEN_MISSING');

    // 2. Staff calling token endpoint -> 403 OWNER_CREDENTIAL_ISOLATED
    const staffTokRes = await request(app)
      .post('/api/byos/google/token')
      .set('Authorization', 'Bearer staff-tok')
      .set('X-Workspace-Id', 'uid_owner')
      .send({})
      .expect(403);
    expect(staffTokRes.body.code).toBe('OWNER_CREDENTIAL_ISOLATED');

    // 3. Staff calling status endpoint -> isolated, zero Admin tokens
    const staffStatus = await request(app)
      .get('/api/byos/google/status')
      .set('Authorization', 'Bearer staff-tok')
      .set('X-Workspace-Id', 'uid_owner')
      .expect(200);
    expect(staffStatus.body.ownerCredentialIsolated).toBe(true);
    expect(staffStatus.body.connected).toBe(false);
    expect(JSON.stringify(staffStatus.body)).not.toContain('refresh-1');

    // 4. OAuth callback with failing Drive folder verification -> MUST return 502 VEYLO_OAUTH_ERROR (NOT Connected!)
    const authUrl1 = await request(app)
      .get('/api/byos/google/auth-url')
      .set('Authorization', 'Bearer owner-tok')
      .expect(200);
    const state1 = new URL(authUrl1.body.url).searchParams.get('state')!;
    const cbFail = await request(app)
      .get('/api/byos/google/callback')
      .query({ code: 'code-with-refresh', state: state1 })
      .expect(502);
    expect(cbFail.text).toContain('VEYLO_OAUTH_ERROR');
    expect(cbFail.text).not.toContain('VEYLO_OAUTH_SUCCESS');

    // 5. Re-auth omitting refresh_token reuses stored refresh-1, updates access_token, and passes folder check -> VEYLO_OAUTH_SUCCESS!
    folderShouldFail = false;
    const authUrl2 = await request(app)
      .get('/api/byos/google/auth-url')
      .set('Authorization', 'Bearer owner-tok')
      .expect(200);
    const state2 = new URL(authUrl2.body.url).searchParams.get('state')!;
    const cbPass = await request(app)
      .get('/api/byos/google/callback')
      .query({ code: 'code-without-refresh', state: state2 })
      .expect(200);
    expect(cbPass.text).toContain('VEYLO_OAUTH_SUCCESS');
    expect(cbPass.text).toContain('"verified":true');

    const saved = await tokenStore.getToken({
      workspaceId: 'uid_owner',
      uid: 'uid_owner',
      provider: 'google-drive',
    });
    expect(saved?.refreshToken).toBe('refresh-1');
    expect(saved?.accessToken).toBe('access-2');
  });
});

describe('Online-first syncApiRouter dedupe, error messages & idle timer reset rules', () => {
  it('removes legacy offline claims on unconfigured PostgreSQL 503', async () => {
    const app = express();
    app.use(express.json());
    app.use(
      createSyncApiRouter({
        syncHub: null,
        sseBroker: null,
        archiveEngine: null,
        postgresConfigured: false,
        postgresConfigError: null,
        enforcePaidPass: false,
        isValidWorkspaceId: () => true,
        verifyWorkspaceCaller: async () => ({
          caller: { uid: 'u1', email: 'u1@test.dev' },
          idToken: 'tok',
          teamCaller: { uid: 'u1', email: 'u1@test.dev', role: 'company_admin' },
        }),
        getEffectivePermissions: async () => ({} as never),
      })
    );

    const res = await request(app)
      .get('/api/workspaces/ws_1/sync/restore')
      .expect(503);
    expect(res.body.code).toBe('POSTGRES_UNCONFIGURED');
    expect(res.body.error).not.toContain('Local device edits remain safely saved');
    expect(res.body.error).toContain('CRM saves are blocked');
  });

  it('deduplicates concurrent restore requests per workspace and resets configurable idle timer only on accepted writes', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    await runPostgresSyncMigrations(executor);

    try {
      let fakeNowMs = Date.parse('2026-12-27T12:00:00.000Z');
      const syncHub = createPostgresSyncHub(executor, {
        nowMs: () => fakeNowMs,
        archiveInactivityMs: 5 * 60_000, // 5 minutes
      });

      const sseBroker = createSyncSseBroker();
      let resolveCalls = 0;
      const archiveEngine = createCloudArchiveEngine({
        executor,
        syncHub,
        nowMs: () => fakeNowMs,
        cloudBroker: {
          async resolveActiveCloudConnection() {
            resolveCalls += 1;
            await new Promise((r) => setTimeout(r, 40));
            return null;
          },
          async uploadBinaryBuffer() {
            return {};
          },
          async downloadBinaryBuffer() {
            return null;
          },
        },
      });

      const app = express();
      app.use(express.json());
      app.use(
        createSyncApiRouter({
          syncHub,
          sseBroker,
          archiveEngine,
          postgresConfigured: true,
          postgresConfigError: null,
          enforcePaidPass: false,
          isValidWorkspaceId: () => true,
          verifyWorkspaceCaller: async () => ({
            caller: { uid: 'uid_a', email: 'a@test.dev' },
            idToken: 'tok',
            teamCaller: { uid: 'uid_a', email: 'a@test.dev', role: 'company_admin' },
          }),
          getEffectivePermissions: async () => ({} as never),
        })
      );

      // Fire 3 identical concurrent restores -> should dedupe into 1 backend execution
      const [r1, r2, r3] = await Promise.all([
        request(app).get('/api/workspaces/ws_dedupe/sync/restore'),
        request(app).get('/api/workspaces/ws_dedupe/sync/restore'),
        request(app).get('/api/workspaces/ws_dedupe/sync/restore'),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(200);
      expect(resolveCalls).toBe(1);

      // Accepted write sets idle timer to +5 min
      const op1 = await syncHub.commitOperation({
        workspaceId: 'ws_dedupe',
        operationId: 'op_timer_1',
        actorUid: 'uid_a',
        module: 'contacts',
        recordId: 'c1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'c1', firstName: 'Grace' },
      });
      expect(op1.status).toBe('accepted');
      expect(op1.workspaceState.archiveDueAt).toBe('2026-12-27T12:05:00.000Z');

      // Advance 2 min and replay duplicate op -> MUST NOT reset timer!
      fakeNowMs += 2 * 60_000;
      const dup = await syncHub.commitOperation({
        workspaceId: 'ws_dedupe',
        operationId: 'op_timer_1',
        actorUid: 'uid_a',
        module: 'contacts',
        recordId: 'c1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'c1', firstName: 'Grace' },
      });
      expect(dup.status).toBe('duplicate');
      expect(dup.workspaceState.archiveDueAt).toBe('2026-12-27T12:05:00.000Z');

      // Reading status reports drivePersistenceIdleMinutes = 5
      const statusRes = await request(app)
        .get('/api/workspaces/ws_dedupe/sync/status')
        .expect(200);
      expect(statusRes.body.drivePersistenceIdleMinutes).toBe(5);
    } finally {
      await executor.drain();
    }
  });
});
