import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCloudArchiveEngine } from '../../src/lib/cloudArchiveEngine.ts';
import {
  createDriveFolderRegistry,
  DRIVE_FOLDER_MIME,
  type DriveFolderRegistryBackend,
  type DriveFolderRegistryRecord,
} from '../../src/lib/driveFolderRegistry.ts';
import { readParquetTable } from '../../src/lib/parquetCodec.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import {
  createPgliteExecutor,
  type PostgresExecutor,
  PostgresUnavailableError,
} from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub, type PostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createServerByosBroker } from '../../src/lib/serverByosBroker.ts';
import {
  createStage2DriveSyncEngine,
  type Stage2CollectionManifest,
} from '../../src/lib/stage2DriveSyncEngine.ts';
import { createSyncApiRouter, type VerifiedSyncCaller } from '../../src/lib/syncApiRouter.ts';
import {
  deriveDetailedSyncState,
  WorkspaceSyncController,
} from '../../src/lib/syncClient.ts';
import type { WorkspaceSyncUiState } from '../../src/types/crm.ts';
import { createSyncSseBroker } from '../../src/lib/syncSseBroker.ts';
import {
  createWorkspaceDriveProvisioner,
  WorkspaceDriveAccessError,
} from '../../src/lib/workspaceDriveProvisioner.ts';
import { WorkspaceDriveRepository } from '../../src/lib/workspaceDriveRepository.ts';

interface MockDriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
  trashed: boolean;
  bytes: Buffer;
}

function createControllableMockDrive() {
  let seq = 1;
  const files = new Map<string, MockDriveFile>();
  let failHandler:
    | ((method: string, url: string, meta?: { name?: string; parents?: string[] }) => number | null)
    | null = null;
  let corruptReadOnce: ((file: MockDriveFile) => Buffer | null) | null = null;
  let folderCreateCount = 0;
  let folderSearchCount = 0;

  const seedFolder = (params: {
    id: string;
    name: string;
    parentId: string;
    appProperties: Record<string, string>;
  }) => {
    files.set(params.id, {
      id: params.id,
      name: params.name,
      mimeType: DRIVE_FOLDER_MIME,
      parents: [params.parentId],
      appProperties: { ...params.appProperties },
      trashed: false,
      bytes: Buffer.alloc(0),
    });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = String(init?.method || 'GET').toUpperCase();

    if (url.startsWith('https://www.googleapis.com/drive/v3/files?') && method === 'GET') {
      const parsed = new URL(url);
      const q = parsed.searchParams.get('q') || '';
      if (q.includes(`mimeType = '${DRIVE_FOLDER_MIME}'`)) {
        folderSearchCount += 1;
      }
      if (failHandler) {
        const status = failHandler(method, url);
        if (status) {
          return new Response(JSON.stringify({ error: { message: `Simulated Drive ${status}` } }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      const matches = Array.from(files.values()).filter((f) => {
        if (q.includes('trashed = false') && f.trashed) return false;
        if (q.includes(`mimeType = '${DRIVE_FOLDER_MIME}'`) && f.mimeType !== DRIVE_FOLDER_MIME) return false;
        if (q.includes(`mimeType != '${DRIVE_FOLDER_MIME}'`) && f.mimeType === DRIVE_FOLDER_MIME) return false;
        const parentMatch = q.match(/'([^']+)' in parents/);
        if (parentMatch && !f.parents.includes(parentMatch[1]!)) return false;
        const propRe = /appProperties has \{ key='([^']+)' and value='([^']+)' \}/g;
        let m: RegExpExecArray | null;
        while ((m = propRe.exec(q)) !== null) {
          if (f.appProperties[m[1]!] !== m[2]) return false;
        }
        return true;
      });
      return new Response(
        JSON.stringify({
          files: matches.map((f) => ({
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            trashed: f.trashed,
            parents: f.parents,
            appProperties: f.appProperties,
            size: String(f.bytes.byteLength),
          })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const downloadMatch = url.match(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)\?alt=media$/);
    if (downloadMatch && method === 'GET') {
      const id = decodeURIComponent(downloadMatch[1]!);
      const f = files.get(id);
      if (!f || f.trashed) return new Response('Not found', { status: 404 });
      if (corruptReadOnce) {
        const corrupted = corruptReadOnce(f);
        if (corrupted) {
          return new Response(new Uint8Array(corrupted), {
            status: 200,
            headers: { 'Content-Type': f.mimeType },
          });
        }
      }
      return new Response(new Uint8Array(f.bytes), {
        status: 200,
        headers: { 'Content-Type': f.mimeType },
      });
    }

    const metaMatch = url.match(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)/);
    if (metaMatch && method === 'GET' && !url.includes('/upload/')) {
      const id = decodeURIComponent(metaMatch[1]!);
      const f = files.get(id);
      if (!f) return new Response('Not found', { status: 404 });
      return new Response(
        JSON.stringify({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          trashed: f.trashed,
          parents: f.parents,
          appProperties: f.appProperties,
          size: String(f.bytes.byteLength),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.startsWith('https://www.googleapis.com/drive/v3/files') && method === 'POST' && !url.includes('/upload/')) {
      const body = JSON.parse(String(init?.body || '{}')) as {
        name: string;
        mimeType: string;
        parents: string[];
        appProperties: Record<string, string>;
      };
      if (failHandler) {
        const status = failHandler(method, url, { name: body.name, parents: body.parents });
        if (status) {
          return new Response(JSON.stringify({ error: { message: `Simulated Drive ${status}` } }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      const id = `drv_fld_${seq++}`;
      folderCreateCount += 1;
      const node: MockDriveFile = {
        id,
        name: body.name,
        mimeType: body.mimeType,
        parents: body.parents || [],
        appProperties: body.appProperties || {},
        trashed: false,
        bytes: Buffer.alloc(0),
      };
      files.set(id, node);
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          trashed: false,
          parents: node.parents,
          appProperties: node.appProperties,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart') && method === 'POST') {
      const contentType = String((init?.headers as Record<string, string> | undefined)?.['Content-Type'] || '');
      const boundaryMatch = contentType.match(/boundary=([^\s;]+)/);
      const boundary = boundaryMatch ? boundaryMatch[1]! : '';
      const rawBuf = Buffer.from(init?.body as Uint8Array);
      const delim = Buffer.from(`--${boundary}\r\n`);
      const parts: Buffer[] = [];
      let idx = rawBuf.indexOf(delim);
      while (idx !== -1) {
        const nextIdx = rawBuf.indexOf(Buffer.from(`\r\n--${boundary}`), idx + delim.length);
        if (nextIdx === -1) break;
        parts.push(rawBuf.subarray(idx + delim.length, nextIdx));
        idx = rawBuf.indexOf(delim, nextIdx);
      }
      const metaRaw = parts[0]!.toString('utf8').split('\r\n\r\n').slice(1).join('\r\n\r\n');
      const meta = JSON.parse(metaRaw) as {
        name: string;
        parents: string[];
        mimeType: string;
        appProperties: Record<string, string>;
      };
      if (failHandler) {
        const status = failHandler(method, url, { name: meta.name, parents: meta.parents });
        if (status) {
          return new Response(JSON.stringify({ error: { message: `Simulated Drive ${status}` } }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      const filePart = parts[1]!;
      const headerEnd = filePart.indexOf(Buffer.from('\r\n\r\n'));
      const fileBytes = Buffer.from(filePart.subarray(headerEnd + 4));
      const id = `drv_file_${seq++}`;
      files.set(id, {
        id,
        name: meta.name,
        mimeType: meta.mimeType,
        parents: meta.parents || [],
        appProperties: meta.appProperties || {},
        trashed: false,
        bytes: fileBytes,
      });
      return new Response(JSON.stringify({ id }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const patchMatch = url.match(/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\/([^?]+)/);
    if (patchMatch && method === 'PATCH') {
      const id = decodeURIComponent(patchMatch[1]!);
      const existing = files.get(id);
      if (!existing) return new Response('Not found', { status: 404 });
      if (failHandler) {
        const status = failHandler(method, url, { name: existing.name, parents: existing.parents });
        if (status) {
          return new Response(JSON.stringify({ error: { message: `Simulated Drive ${status}` } }), {
            status,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      existing.bytes = Buffer.from(init?.body as Uint8Array);
      return new Response(JSON.stringify({ id }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(`Unhandled mock Drive call: ${method} ${url}`, { status: 500 });
  };

  return {
    files,
    fetchImpl,
    seedFolder,
    setFailHandler: (fn: typeof failHandler) => {
      failHandler = fn;
    },
    setCorruptReadOnce: (fn: typeof corruptReadOnce) => {
      corruptReadOnce = fn;
    },
    getFolderCreateCount: () => folderCreateCount,
    getFolderSearchCount: () => folderSearchCount,
    resetFolderSearchCount: () => {
      folderSearchCount = 0;
    },
    reset: () => {
      files.clear();
      seq = 1;
      failHandler = null;
      corruptReadOnce = null;
      folderCreateCount = 0;
      folderSearchCount = 0;
    },
    listByName: (name: string) => Array.from(files.values()).filter((f) => f.name === name && !f.trashed),
  };
}

describe('Stage 2 Critical Remediation Regressions (PGlite + Mock Drive)', () => {
  let pg: PGlite;
  let executor: PostgresExecutor;
  let syncHub: PostgresSyncHub;
  let repo: WorkspaceDriveRepository;
  const mockDrive = createControllableMockDrive();
  let clockMs = Date.parse('2026-12-30T10:00:00.000Z');

  const WS_S2 = 'ws_rem_stage2';
  const WS_S1 = 'ws_rem_stage1_legacy';
  const ADMIN_UID = 'uid_rem_admin';
  const STAFF_UID = 'uid_rem_staff';
  const STAFF2_UID = 'uid_rem_staff_unprov';

  const seedStage2Workspace = async (workspaceId = WS_S2, includeStaff = true) => {
    mockDrive.seedFolder({
      id: `fld_root_${workspaceId}`,
      name: workspaceId,
      parentId: 'fld_veylo_parent',
      appProperties: { veyloWorkspaceId: workspaceId, veyloNodeKey: 'workspace_root' },
    });
    mockDrive.seedFolder({
      id: `fld_admin_crm_${workspaceId}`,
      name: 'CRM',
      parentId: `fld_admin_root_${workspaceId}`,
      appProperties: { veyloWorkspaceId: workspaceId, veyloUserId: ADMIN_UID, veyloNodeKey: `member:${ADMIN_UID}:crm` },
    });
    await repo.upsertConnection({
      workspaceId,
      connectedByUserId: ADMIN_UID,
      googleAccountId: 'admin@rem.test',
      workspaceRootFolderId: `fld_root_${workspaceId}`,
      connectionStatus: 'ready',
    });
    await repo.upsertMemberFolder({
      workspaceId,
      userId: ADMIN_UID,
      memberRole: 'company_admin',
      memberRootFolderId: `fld_admin_root_${workspaceId}`,
      crmFolderId: `fld_admin_crm_${workspaceId}`,
      attachmentsFolderId: `fld_admin_att_${workspaceId}`,
      exportsFolderId: `fld_admin_exp_${workspaceId}`,
      importsFolderId: `fld_admin_imp_${workspaceId}`,
      provisionStatus: 'completed',
    });
    if (includeStaff) {
      mockDrive.seedFolder({
        id: `fld_staff_crm_${workspaceId}`,
        name: 'CRM',
        parentId: `fld_staff_root_${workspaceId}`,
        appProperties: { veyloWorkspaceId: workspaceId, veyloUserId: STAFF_UID, veyloNodeKey: `member:${STAFF_UID}:crm` },
      });
      await repo.upsertMemberFolder({
        workspaceId,
        userId: STAFF_UID,
        memberRole: 'company_staff',
        memberRootFolderId: `fld_staff_root_${workspaceId}`,
        crmFolderId: `fld_staff_crm_${workspaceId}`,
        attachmentsFolderId: `fld_staff_att_${workspaceId}`,
        exportsFolderId: `fld_staff_exp_${workspaceId}`,
        importsFolderId: `fld_staff_imp_${workspaceId}`,
        provisionStatus: 'completed',
      });
    }
  };

  const makeEngine = (overrides?: Partial<Parameters<typeof createStage2DriveSyncEngine>[0]>) =>
    createStage2DriveSyncEngine({
      executor,
      repository: repo,
      syncHub,
      getAccessToken: async () => ({ accessToken: 'mock-tok', email: 'admin@rem.test' }),
      fetchImpl: mockDrive.fetchImpl,
      nowMs: () => clockMs,
      ...overrides,
    });

  beforeAll(async () => {
    pg = new PGlite();
    executor = createPgliteExecutor(pg);
    await runPostgresSyncMigrations(executor);
    syncHub = createPostgresSyncHub(executor, { nowMs: () => clockMs });
    repo = new WorkspaceDriveRepository(executor);
  });

  afterAll(async () => {
    await executor.drain();
  });

  beforeEach(async () => {
    mockDrive.reset();
    clockMs = Date.parse('2026-12-30T10:00:00.000Z');
    await executor.query('DELETE FROM workspace_drive_files');
    await executor.query('DELETE FROM workspace_drive_collection_sync');
    await executor.query('DELETE FROM workspace_shared_drive_folders');
    await executor.query('DELETE FROM workspace_member_drive_folders');
    await executor.query('DELETE FROM workspace_drive_connections');
    await executor.query('DELETE FROM sync_operations');
    await executor.query('DELETE FROM sync_records');
    await executor.query('DELETE FROM sync_conflicts');
    await executor.query('DELETE FROM sync_workspace_state');
  });

  describe('Priority 1 — Stage 1 / Stage 2 isolation', () => {
    it('excludes Stage 2 workspaces from Stage 1 archival and blocks direct archival & cleanup while keeping Stage 1 legacy eligible', async () => {
      await seedStage2Workspace(WS_S2);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_s2_1',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_s2_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_s2_1', firstName: 'Alice', ownerId: ADMIN_UID },
      });
      await syncHub.commitOperation({
        workspaceId: WS_S1,
        operationId: 'op_s1_1',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_s1_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_s1_1', firstName: 'Legacy', ownerId: ADMIN_UID },
      });
      await executor.query(
        `UPDATE sync_workspace_state SET archive_due_at = $1`,
        [new Date(clockMs - 3600_000).toISOString()]
      );

      expect(await syncHub.isStage2Workspace(WS_S2)).toBe(true);
      expect(await syncHub.isStage2Workspace(WS_S1)).toBe(false);

      const due = await syncHub.listWorkspacesDueForArchival(20);
      expect(due).toContain(WS_S1);
      expect(due).not.toContain(WS_S2);

      // Direct Stage 1 engine call on Stage 2 workspace must abort before touching transport or data
      let transportCalled = false;
      const archiveEngine = createCloudArchiveEngine({
        executor,
        syncHub,
        nowMs: () => clockMs,
        cloudBroker: {
          resolveActiveCloudConnection: async () => {
            transportCalled = true;
            return null;
          },
          uploadBinaryBuffer: async () => ({}),
          downloadBinaryBuffer: async () => null,
        },
      });
      const s2Attempt = await archiveEngine.archiveWorkspaceNow(WS_S2, { forceFullSnapshot: true });
      expect(s2Attempt.archived).toBe(false);
      expect(s2Attempt.errorCode).toBe('stage2_workspace_protected');
      expect(transportCalled).toBe(false);

      // Direct markArchiveVerifiedAndCleanup must throw STAGE2_WORKSPACE_PROTECTED without deleting records
      await expect(
        syncHub.markArchiveVerifiedAndCleanup({
          workspaceId: WS_S2,
          archiveId: 'arch_test_1',
          provider: 'google-drive',
          manifestVersion: 1,
          watermarkSeq: 1,
          manifestPath: 'crm_manifest.json',
          manifestSha256: 'abc',
          checksums: {},
          driveFiles: [],
          opCount: 1,
          recordCount: 1,
          tombstoneCount: 0,
        })
      ).rejects.toThrow(/STAGE2_WORKSPACE_PROTECTED/);

      const recCount = await executor.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM sync_records WHERE workspace_id = $1`,
        [WS_S2]
      );
      expect(Number(recCount.rows[0]?.cnt)).toBe(1);
    });

    it('rejects POST /sync/archive-now with mode=stage1 with HTTP 409 for active or provisioning Stage 2 workspaces', async () => {
      await repo.upsertConnection({
        workspaceId: WS_S2,
        connectedByUserId: ADMIN_UID,
        googleAccountId: 'admin@rem.test',
        connectionStatus: 'provisioning',
      });
      const app = express();
      app.use(express.json());
      app.use(
        createSyncApiRouter({
          syncHub,
          sseBroker: createSyncSseBroker(),
          archiveEngine: {
            archiveWorkspaceNow: async () => ({ archived: true }),
          } as never,
          stage2DriveSyncEngine: makeEngine(),
          postgresConfigured: true,
          postgresConfigError: null,
          enforcePaidPass: false,
          isValidWorkspaceId: (id) => /^[a-zA-Z0-9_-]{3,80}$/.test(id),
          verifyWorkspaceCaller: async (_req, _res, wsId) => ({
            caller: { uid: ADMIN_UID, email: 'admin@rem.test', displayName: 'Admin' },
            idToken: 'tok',
            teamCaller: {
              uid: ADMIN_UID,
              email: 'admin@rem.test',
              displayName: 'Admin',
              role: 'company_admin',
              companyId: wsId,
            },
          }) satisfies VerifiedSyncCaller,
          getEffectivePermissions: async () => ({ isAdmin: true, permissions: new Set() }) as never,
        })
      );

      const res = await request(app)
        .post(`/api/workspaces/${WS_S2}/sync/archive-now`)
        .send({ mode: 'stage1' });
      expect(res.status).toBe(409);
      expect(res.body.errorCode || res.body.code).toBe('stage2_workspace_protected');
    });
  });

  describe('Priority 2 — Redis outage fallback, leases, concurrency & watermarks', () => {
    it('falls back to PG advisory lock when Redis times out/fails, while reporting SYNC_IN_PROGRESS on genuine busy lock', async () => {
      await seedStage2Workspace(WS_S2);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_lock_1',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_lock_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_lock_1', firstName: 'LockTest', ownerId: ADMIN_UID },
      });

      const busyEngine = makeEngine({
        redisLock: {
          withLock: async () => ({ acquired: false, unavailable: false, errorReason: 'busy' }),
        },
      });
      const busyRes = await busyEngine.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(busyRes.synced).toBe(false);
      expect(busyRes.errorCode).toBe('SYNC_IN_PROGRESS');

      const timeoutEngine = makeEngine({
        redisLock: {
          withLock: async () => ({
            acquired: false,
            unavailable: true,
            errorReason: 'timeout',
            errorMessage: 'Redis ping timed out',
          }),
        },
      });
      const timeoutRes = await timeoutEngine.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(timeoutRes.synced).toBe(true);
      expect(timeoutRes.syncedOpsCount).toBe(1);

      const throwingEngine = makeEngine({
        redisLock: {
          withLock: async () => {
            throw new Error('ECONNRESET');
          },
        },
      });
      const throwRes = await throwingEngine.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(throwRes.synced).toBe(true);
    });

    it('falls back to PG advisory lock in CloudArchiveEngine when Redis lock is unavailable', async () => {
      await syncHub.commitOperation({
        workspaceId: WS_S1,
        operationId: 'op_arch_lock_1',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_arch_lock_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_arch_lock_1', firstName: 'ArchFallback', ownerId: ADMIN_UID },
      });
      let brokerCalled = false;
      const archiveEngine = createCloudArchiveEngine({
        executor,
        syncHub,
        nowMs: () => clockMs,
        redisLock: {
          withLock: async () => ({ acquired: false, unavailable: true, errorReason: 'connection_failed' }),
        },
        cloudBroker: {
          resolveActiveCloudConnection: async () => {
            brokerCalled = true;
            return null;
          },
          uploadBinaryBuffer: async () => ({}),
          downloadBinaryBuffer: async () => null,
        },
      });
      const res = await archiveEngine.archiveWorkspaceNow(WS_S1, { forceFullSnapshot: true });
      expect(brokerCalled).toBe(true);
      expect(res.errorCode).not.toBe('archive_in_progress');
    });

    it('reclaims expired syncing leases idempotently without touching active leases', async () => {
      await seedStage2Workspace(WS_S2);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_stale_lease',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_stale',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_stale', firstName: 'Stale', ownerId: ADMIN_UID },
      });
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_active_lease',
        actorUid: ADMIN_UID,
        module: 'leads',
        recordId: 'ld_active',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['name'],
        payload: { id: 'ld_active', name: 'Active', ownerId: ADMIN_UID },
      });

      await executor.query(
        `UPDATE sync_operations
            SET drive_sync_status = 'syncing',
                drive_sync_started_at = $2::timestamptz,
                drive_sync_lease_expires_at = $3::timestamptz,
                drive_sync_lease_owner = 'dead-worker'
          WHERE workspace_id = $1 AND operation_id = 'op_stale_lease'`,
        [
          WS_S2,
          new Date(clockMs - 10 * 60_000).toISOString(),
          new Date(clockMs - 2 * 60_000).toISOString(),
        ]
      );
      await executor.query(
        `UPDATE sync_operations
            SET drive_sync_status = 'syncing',
                drive_sync_started_at = $2::timestamptz,
                drive_sync_lease_expires_at = $3::timestamptz,
                drive_sync_lease_owner = 'live-worker'
          WHERE workspace_id = $1 AND operation_id = 'op_active_lease'`,
        [
          WS_S2,
          new Date(clockMs).toISOString(),
          new Date(clockMs + 5 * 60_000).toISOString(),
        ]
      );

      const engine = makeEngine({ workerId: 'recovery-worker' });
      const pendingWs = await engine.listWorkspacesWithPendingDriveSync(10);
      expect(pendingWs).toContain(WS_S2);

      const res = await engine.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(res.synced).toBe(true);
      expect(res.syncedOpsCount).toBe(1);

      const opRows = await executor.query<{
        operation_id: string;
        drive_sync_status: string;
        drive_sync_lease_owner: string | null;
      }>(
        `SELECT operation_id, drive_sync_status, drive_sync_lease_owner
           FROM sync_operations WHERE workspace_id = $1 ORDER BY seq_no ASC`,
        [WS_S2]
      );
      expect(opRows.rows[0]?.operation_id).toBe('op_stale_lease');
      expect(opRows.rows[0]?.drive_sync_status).toBe('synced');
      expect(opRows.rows[0]?.drive_sync_lease_owner).toBeNull();
      expect(opRows.rows[1]?.operation_id).toBe('op_active_lease');
      expect(opRows.rows[1]?.drive_sync_status).toBe('syncing');
      expect(opRows.rows[1]?.drive_sync_lease_owner).toBe('live-worker');
    });

    it('advances watermark only across contiguous synced sequences and populates drive_next_retry_at on gap', async () => {
      await seedStage2Workspace(WS_S2);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_gap_1',
        actorUid: ADMIN_UID,
        module: 'companies',
        recordId: 'cmp_gap_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['name'],
        payload: { id: 'cmp_gap_1', name: 'FailCorp', ownerId: ADMIN_UID },
      });
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_gap_2',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_gap_2',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_gap_2', firstName: 'PassPerson', ownerId: ADMIN_UID },
      });

      mockDrive.setFailHandler((method, _url, meta) => {
        if (method === 'POST' && meta?.name === 'Companies') return 503;
        return null;
      });
      const engine = makeEngine();
      const firstRun = await engine.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(firstRun.synced).toBe(false);
      expect(firstRun.syncedOpsCount).toBe(1);
      expect(firstRun.failedCollections.length).toBeGreaterThan(0);

      const wsState1 = await executor.query<{
        drive_last_synced_seq: string;
        last_verified_seq_watermark: string;
        drive_next_retry_at: string | null;
      }>(
        `SELECT drive_last_synced_seq::text, last_verified_seq_watermark::text, drive_next_retry_at
           FROM sync_workspace_state WHERE workspace_id = $1`,
        [WS_S2]
      );
      expect(Number(wsState1.rows[0]?.drive_last_synced_seq)).toBe(0);
      expect(Number(wsState1.rows[0]?.last_verified_seq_watermark)).toBe(0);
      expect(wsState1.rows[0]?.drive_next_retry_at).toBeTruthy();

      mockDrive.setFailHandler(null);
      clockMs += 60_000;
      const secondRun = await engine.syncWorkspaceNow({ workspaceId: WS_S2, force: true });
      expect(secondRun.synced).toBe(true);
      expect(secondRun.syncedOpsCount).toBe(1);

      const wsState2 = await executor.query<{
        drive_last_synced_seq: string;
        last_verified_seq_watermark: string;
        drive_next_retry_at: string | null;
      }>(
        `SELECT drive_last_synced_seq::text, last_verified_seq_watermark::text, drive_next_retry_at
           FROM sync_workspace_state WHERE workspace_id = $1`,
        [WS_S2]
      );
      expect(Number(wsState2.rows[0]?.drive_last_synced_seq)).toBe(2);
      expect(Number(wsState2.rows[0]?.last_verified_seq_watermark)).toBe(2);
      expect(wsState2.rows[0]?.drive_next_retry_at).toBeNull();
    });

    it('caps retries on permanent errors so auto-polling stops while manual force retry still runs', async () => {
      await seedStage2Workspace(WS_S2);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_perm_fail',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_perm_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_perm_1', firstName: 'PermFail', ownerId: ADMIN_UID },
      });
      mockDrive.setFailHandler((method, _url, meta) => {
        if (method === 'POST' && meta?.name === 'Contacts') return 403;
        return null;
      });
      const engine = makeEngine({ maxRetryAttempts: 5 });
      const res = await engine.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(res.synced).toBe(false);

      const opRow = await executor.query<{ drive_sync_attempts: number; drive_next_retry_at: string | null }>(
        `SELECT drive_sync_attempts, drive_next_retry_at FROM sync_operations WHERE operation_id = 'op_perm_fail'`
      );
      expect(opRow.rows[0]?.drive_sync_attempts).toBeGreaterThanOrEqual(5);
      expect(opRow.rows[0]?.drive_next_retry_at).toBeNull();

      const pending = await engine.listWorkspacesWithPendingDriveSync(10);
      expect(pending).not.toContain(WS_S2);

      mockDrive.setFailHandler(null);
      const forced = await engine.syncWorkspaceNow({ workspaceId: WS_S2, force: true });
      expect(forced.synced).toBe(true);
      expect(forced.syncedOpsCount).toBe(1);
    });

    it('serializes concurrent syncWorkspaceNow calls across two workers with zero duplicate journal entries', async () => {
      await seedStage2Workspace(WS_S2);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_conc_1',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_conc_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_conc_1', firstName: 'Concurrent', ownerId: ADMIN_UID },
      });

      const workerA = makeEngine({ workerId: 'worker-A' });
      const workerB = makeEngine({ workerId: 'worker-B' });
      const [resA, resB] = await Promise.all([
        workerA.syncWorkspaceNow({ workspaceId: WS_S2 }),
        workerB.syncWorkspaceNow({ workspaceId: WS_S2 }),
      ]);

      expect(resA.syncedOpsCount + resB.syncedOpsCount).toBe(1);
      const journalFile = mockDrive.listByName('changes.jsonl')[0]!;
      const lines = journalFile.bytes
        .toString('utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      expect(lines).toHaveLength(1);
    });

    it('keeps resolveConflict functional on Stage 2 workspaces while blocking Stage 1 cleanup', async () => {
      await seedStage2Workspace(WS_S2);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_conf_base',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_conf_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_conf_1', firstName: 'Base', ownerId: ADMIN_UID },
      });
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_conf_win',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_conf_1',
        opType: 'update',
        baseRevision: 1,
        changedFields: ['firstName'],
        payload: { id: 'cnt_conf_1', firstName: 'Rev2', ownerId: ADMIN_UID },
      });
      const conflictCommit = await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_conf_stale',
        actorUid: STAFF_UID,
        module: 'contacts',
        recordId: 'cnt_conf_1',
        opType: 'update',
        baseRevision: 1,
        changedFields: ['firstName'],
        payload: { id: 'cnt_conf_1', firstName: 'StaleEdit', ownerId: ADMIN_UID },
      });
      if (conflictCommit.status !== 'conflict') {
        throw new Error(`Expected conflict, got ${conflictCommit.status}`);
      }
      const resolved = await syncHub.resolveConflict({
        workspaceId: WS_S2,
        conflictId: conflictCommit.conflict.conflictId,
        resolvedByUid: ADMIN_UID,
        strategy: 'keep_local',
      });
      expect(resolved?.conflict.status).toBe('resolved');
    });
  });

  describe('Priority 3 — Canonical ownership, Drive integrity, OtherCollections ID & safe reconciliation', () => {
    it('routes strictly by sync_records.owner_uid and refuses silent Admin fallback for unprovisioned staff', async () => {
      await seedStage2Workspace(WS_S2, true);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_spoof_1',
        actorUid: STAFF_UID,
        module: 'contacts',
        recordId: 'cnt_staff_owned',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_staff_owned', firstName: 'StaffSecret', ownerId: STAFF_UID },
      });
      // Simulate spoofed payload_json.ownerId/ownerUid in pending op while sync_records.owner_uid remains STAFF_UID
      await executor.query(
        `UPDATE sync_operations
            SET payload_json = $2::jsonb
          WHERE workspace_id = $1 AND operation_id = 'op_spoof_1'`,
        [
          WS_S2,
          JSON.stringify({ id: 'cnt_staff_owned', firstName: 'StaffSecret', ownerId: ADMIN_UID, ownerUid: ADMIN_UID }),
        ]
      );
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_unprov_1',
        actorUid: STAFF2_UID,
        module: 'leads',
        recordId: 'ld_unprov_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['name'],
        payload: { id: 'ld_unprov_1', name: 'NoFolderYet', ownerId: STAFF2_UID },
      });

      const engine = makeEngine();
      const res = await engine.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(res.synced).toBe(false);
      expect(
        res.failedCollections.some((f) => f.ownerUid === STAFF2_UID || f.collection === 'leads')
      ).toBe(true);

      const staffContactsFolder = Array.from(mockDrive.files.values()).find(
        (f) => f.name === 'Contacts' && f.parents.includes(`fld_staff_crm_${WS_S2}`)
      );
      const adminContactsFolder = Array.from(mockDrive.files.values()).find(
        (f) => f.name === 'Contacts' && f.parents.includes(`fld_admin_crm_${WS_S2}`)
      );
      expect(staffContactsFolder).toBeTruthy();
      expect(adminContactsFolder).toBeFalsy();

      const adminLeadsFolder = Array.from(mockDrive.files.values()).find(
        (f) => f.name === 'Leads' && f.parents.includes(`fld_admin_crm_${WS_S2}`)
      );
      expect(adminLeadsFolder).toBeFalsy();
    });

    it('fails on tampered schema.json read-back and corrupt JSONL without dropping history', async () => {
      await seedStage2Workspace(WS_S2, false);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_int_1',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_int_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_int_1', firstName: 'Original', ownerId: ADMIN_UID },
      });

      const engine = makeEngine();
      const ok1 = await engine.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(ok1.synced).toBe(true);

      const contactsManifestFile = mockDrive.listByName('manifest.json')[0]!;
      const prevManifest = JSON.parse(contactsManifestFile.bytes.toString('utf8')) as Stage2CollectionManifest;

      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_int_2',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_int_1',
        opType: 'update',
        baseRevision: 1,
        changedFields: ['firstName'],
        payload: { id: 'cnt_int_1', firstName: 'Updated', ownerId: ADMIN_UID },
      });
      mockDrive.setCorruptReadOnce((f) =>
        f.name === 'schema.json' ? Buffer.from('{"corrupted":true}') : null
      );
      const badSchema = await engine.syncWorkspaceNow({ workspaceId: WS_S2, force: true });
      expect(badSchema.synced).toBe(false);
      const afterBadSchemaManifest = JSON.parse(
        mockDrive.listByName('manifest.json')[0]!.bytes.toString('utf8')
      ) as Stage2CollectionManifest;
      expect(afterBadSchemaManifest.latestSnapshot.filename).toBe(prevManifest.latestSnapshot.filename);

      mockDrive.setCorruptReadOnce(null);
      const journalFile = mockDrive.listByName('changes.jsonl')[0]!;
      const validJournalBytes = Buffer.from(journalFile.bytes);
      journalFile.bytes = Buffer.concat([validJournalBytes, Buffer.from('{bad-json-line\n')]);
      const badJournal = await engine.syncWorkspaceNow({ workspaceId: WS_S2, force: true });
      expect(badJournal.synced).toBe(false);
      expect(badJournal.failedCollections.some((f) => /corrupt|invalid json/i.test(f.error))).toBe(true);

      const prevSnap = Array.from(mockDrive.files.values()).find(
        (f) => f.name === prevManifest.latestSnapshot.filename
      )!;
      const decoded = readParquetTable(prevSnap.bytes);
      expect(decoded.rows.length).toBe(1);
    });

    it('persists OtherCollections folder ID and reuses it on subsequent syncs without recreating folders', async () => {
      await seedStage2Workspace(WS_S2, false);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_other_1',
        actorUid: ADMIN_UID,
        module: 'invoices',
        recordId: 'inv_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['number'],
        payload: { id: 'inv_1', number: 'INV-001', ownerId: ADMIN_UID },
      });

      const engine = makeEngine();
      const first = await engine.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(first.synced).toBe(true);

      const memberRow = await repo.getMemberFolder(WS_S2, ADMIN_UID);
      expect(memberRow?.otherCollectionsFolderId).toBeTruthy();

      const otherFolderId = memberRow!.otherCollectionsFolderId!;
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_other_2',
        actorUid: ADMIN_UID,
        module: 'quotes',
        recordId: 'qt_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['number'],
        payload: { id: 'qt_1', number: 'QT-001', ownerId: ADMIN_UID },
      });
      mockDrive.resetFolderSearchCount();
      const second = await engine.syncWorkspaceNow({ workspaceId: WS_S2, force: true });
      expect(second.synced).toBe(true);

      const afterRow = await repo.getMemberFolder(WS_S2, ADMIN_UID);
      expect(afterRow?.otherCollectionsFolderId).toBe(otherFolderId);
      const otherFolders = mockDrive.listByName('OtherCollections');
      expect(otherFolders).toHaveLength(1);
    });

    it('rejects tampered manifestChecksum and restores missing Staff record preserving owner_uid & exact revision', async () => {
      await seedStage2Workspace(WS_S2, true);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_rec_1',
        actorUid: STAFF_UID,
        module: 'contacts',
        recordId: 'cnt_rec_staff',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_rec_staff', firstName: 'Rev1', ownerId: STAFF_UID },
      });
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_rec_2',
        actorUid: STAFF_UID,
        module: 'contacts',
        recordId: 'cnt_rec_staff',
        opType: 'update',
        baseRevision: 1,
        changedFields: ['firstName'],
        payload: { id: 'cnt_rec_staff', firstName: 'Rev2', ownerId: STAFF_UID },
      });
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_rec_3',
        actorUid: STAFF_UID,
        module: 'contacts',
        recordId: 'cnt_rec_staff',
        opType: 'update',
        baseRevision: 2,
        changedFields: ['firstName'],
        payload: { id: 'cnt_rec_staff', firstName: 'Rev3', ownerId: STAFF_UID },
      });

      const engine = makeEngine();
      expect((await engine.syncWorkspaceNow({ workspaceId: WS_S2 })).synced).toBe(true);

      const manifestFile = mockDrive.listByName('manifest.json')[0]!;
      const validManifestBytes = Buffer.from(manifestFile.bytes);
      const parsed = JSON.parse(validManifestBytes.toString('utf8')) as Stage2CollectionManifest;
      parsed.manifestChecksum = crypto.createHash('sha256').update('tampered').digest('hex');
      manifestFile.bytes = Buffer.from(JSON.stringify(parsed, null, 2));

      const tamperedDiff = await engine.reconcileFromDrive({
        workspaceId: WS_S2,
        applyMode: 'preview',
        actorUid: ADMIN_UID,
      });
      expect(tamperedDiff.errors.some((e) => /checksum/i.test(e.error))).toBe(true);

      manifestFile.bytes = validManifestBytes;
      await executor.query(
        `DELETE FROM sync_records WHERE workspace_id = $1 AND record_id = 'cnt_rec_staff'`,
        [WS_S2]
      );

      const diff = await engine.reconcileFromDrive({
        workspaceId: WS_S2,
        applyMode: 'fill_missing',
        actorUid: ADMIN_UID,
      });
      expect(diff.restoredCount).toBe(1);

      const restored = await executor.query<{ owner_uid: string; current_revision: number }>(
        `SELECT owner_uid, current_revision FROM sync_records WHERE workspace_id = $1 AND record_id = 'cnt_rec_staff'`,
        [WS_S2]
      );
      expect(restored.rows[0]?.owner_uid).toBe(STAFF_UID);
      expect(restored.rows[0]?.current_revision).toBe(3);
    });
  });

  describe('Priority 4 & 5 — Staff status scoping & frontend sync status accuracy', () => {
    it('scopes GET /sync/drive-status and GET /sync/status driveSync strictly to Staff caller', async () => {
      await seedStage2Workspace(WS_S2, true);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_adm_priv',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_adm_priv',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_adm_priv', firstName: 'AdminOnly', ownerId: ADMIN_UID },
      });
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_stf_own',
        actorUid: STAFF_UID,
        module: 'contacts',
        recordId: 'cnt_stf_own',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_stf_own', firstName: 'StaffOnly', ownerId: STAFF_UID },
      });

      mockDrive.setFailHandler((method, _url, meta) => {
        if (method === 'POST' && meta?.parents?.includes(`fld_admin_crm_${WS_S2}`)) return 503;
        return null;
      });
      const engine = makeEngine();
      await engine.syncWorkspaceNow({ workspaceId: WS_S2 });

      const app = express();
      app.use(express.json());
      app.use(
        createSyncApiRouter({
          syncHub,
          sseBroker: createSyncSseBroker(),
          archiveEngine: { archiveWorkspaceNow: async () => ({ archived: false }) } as never,
          stage2DriveSyncEngine: engine,
          postgresConfigured: true,
          postgresConfigError: null,
          enforcePaidPass: false,
          isValidWorkspaceId: (id) => /^[a-zA-Z0-9_-]{3,80}$/.test(id),
          verifyWorkspaceCaller: async (req, _res, wsId) => {
            const asStaff = req.headers['x-role'] === 'staff';
            const uid = asStaff ? STAFF_UID : ADMIN_UID;
            const role = asStaff ? 'company_staff' : 'company_admin';
            return {
              caller: { uid, email: `${uid}@rem.test`, displayName: uid },
              idToken: 'tok',
              teamCaller: { uid, email: `${uid}@rem.test`, displayName: uid, role, companyId: wsId },
            } satisfies VerifiedSyncCaller;
          },
          getEffectivePermissions: async () => ({ isAdmin: true, permissions: new Set() }) as never,
        })
      );

      const adminRes = await request(app).get(`/api/workspaces/${WS_S2}/sync/drive-status`).set('x-role', 'admin');
      const staffRes = await request(app).get(`/api/workspaces/${WS_S2}/sync/drive-status`).set('x-role', 'staff');
      expect(adminRes.status).toBe(200);
      expect(staffRes.status).toBe(200);

      expect(adminRes.body.failedOpsCount).toBe(1);
      expect(staffRes.body.failedOpsCount).toBe(0);
      expect(staffRes.body.syncedOpsCount).toBe(1);
      expect(staffRes.body.collections.every((c: { ownerUid: string }) => c.ownerUid === STAFF_UID)).toBe(true);
      expect(staffRes.body.lastError).toBeNull();

      const adminStatusRes = await request(app).get(`/api/workspaces/${WS_S2}/sync/status`).set('x-role', 'admin');
      const staffStatusRes = await request(app).get(`/api/workspaces/${WS_S2}/sync/status`).set('x-role', 'staff');
      expect(adminStatusRes.status).toBe(200);
      expect(staffStatusRes.status).toBe(200);
      expect(adminStatusRes.body.driveSync.failedOpsCount).toBe(1);
      expect(staffStatusRes.body.driveSync.failedOpsCount).toBe(0);
      expect(staffStatusRes.body.driveSync.syncedOpsCount).toBe(1);
      expect(staffStatusRes.body.driveSync.lastError).toBeNull();
    });

    it('reports drive-sync-failed in deriveDetailedSyncState and preserves lastVerifiedDriveSaveAt on refreshStatus', async () => {
      const failedState = deriveDetailedSyncState({
        restoring: false,
        isOnline: true,
        postgresAvailable: true,
        pendingOutboxCount: 0,
        archivalStatus: 'idle',
        openConflictsCount: 0,
        lastAcceptedSeqNo: 10,
        lastVerifiedSeqWatermark: 8,
        pendingTemporaryOpsCount: 0,
        sseConnected: true,
        storageProvider: 'google-drive',
        driveSyncStatus: 'failed',
        pendingDriveOpsCount: 0,
        failedDriveOpsCount: 2,
      });
      expect(failedState).toBe('drive-sync-failed');

      const uiSnapshots: WorkspaceSyncUiState[] = [];
      const driveVerifiedAt = '2026-12-30T09:55:00.000Z';
      const staleStage1VerifiedAt = '2026-12-20T00:00:00.000Z';
      const controller = new WorkspaceSyncController({
        workspaceId: WS_S2,
        workspaceKey: `key_${WS_S2}`,
        storageProvider: 'google-drive',
        directPostgresMode: true,
        getAuthHeaders: async () => ({ Authorization: 'Bearer tok' }),
        onRemoteStateApplied: () => {},
        onSyncUiStateChange: (s) => uiSnapshots.push(s),
        isBrowserOnline: () => true,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              postgresAvailable: true,
              pendingTemporaryOpsCount: 0,
              state: {
                workspaceId: WS_S2,
                lastAcceptedSeqNo: 5,
                lastVerifiedSeqWatermark: 5,
                dirtySinceAt: null,
                archiveDueAt: null,
                lastVerifiedAt: staleStage1VerifiedAt,
                archivalStatus: 'idle',
                archivalAttemptCount: 0,
                nextRetryAt: null,
                lastErrorCode: null,
                lastErrorMessage: null,
                snapshotPath: null,
                manifestSha256: null,
              },
              conflicts: [],
              driveSync: {
                driveConnectionStatus: 'ready',
                driveSyncStatus: 'synced',
                driveReconnectRequired: false,
                pendingOpsCount: 0,
                failedOpsCount: 0,
                syncedOpsCount: 5,
                lastSyncedSeqNo: 5,
                lastVerifiedDriveSaveAt: driveVerifiedAt,
                nextRetryAt: null,
                lastError: null,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          ),
      });

      await controller.refreshStatus();
      const latest = uiSnapshots[uiSnapshots.length - 1]!;
      expect(latest.detailedState).toBe('backed-up');
      expect(latest.lastVerifiedBackupAt).toBe(driveVerifiedAt);
    });
  });

  describe('Final Stage 2 Verification — Crash Recovery, Provisioner Lock Fallback & Stage 1 Compatibility', () => {
    it('recovers across all crash points (lease claim, Drive upload, transient recovery lookup 503, journal verify, post-manifest crash) with zero duplicate files', async () => {
      await seedStage2Workspace(WS_S2, false);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_crash_1',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_crash_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_crash_1', firstName: 'Crash', email: 'crash@rem.test', ownerId: ADMIN_UID },
      });

      const crashClaimFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'POST' && url.includes('/drive/v3/files') && !url.includes('/upload/')) {
          throw new Error('ECONNRESET: simulated worker crash right after claim');
        }
        return mockDrive.fetchImpl(input, init);
      };
      const worker1 = makeEngine({ workerId: 'worker-crash-1', fetchImpl: crashClaimFetch });
      const res1 = await worker1.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(res1.synced).toBe(false);

      await executor.query(
        `UPDATE sync_operations
            SET drive_sync_status = 'syncing',
                drive_sync_started_at = $2::timestamptz,
                drive_sync_lease_expires_at = $3::timestamptz,
                drive_sync_lease_owner = 'crashed-worker-1'
          WHERE workspace_id = $1 AND operation_id = 'op_crash_1'`,
        [
          WS_S2,
          new Date(clockMs).toISOString(),
          new Date(clockMs + 120_000).toISOString(),
        ]
      );

      clockMs += 130_000;
      let abortedOnJournal = false;
      const crashAfterParquetFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'POST' && url.includes('uploadType=multipart') && !abortedOnJournal) {
          const raw = Buffer.from(init?.body as Uint8Array).toString('utf8');
          if (raw.includes('changes.jsonl')) {
            abortedOnJournal = true;
            throw new Error('SIGKILL: simulated crash after Parquet upload before DB commit');
          }
        }
        return mockDrive.fetchImpl(input, init);
      };
      const worker2 = makeEngine({ workerId: 'worker-crash-2', fetchImpl: crashAfterParquetFetch });
      const res2 = await worker2.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(res2.synced).toBe(false);
      expect(abortedOnJournal).toBe(true);
      const colMidCrash = await repo.getCollectionSync(WS_S2, ADMIN_UID, 'contacts');
      expect(colMidCrash?.latestSnapshotVersion ?? 0).toBe(0);
      expect(mockDrive.listByName('contacts_part_0001.parquet')).toHaveLength(1);

      clockMs += 60_000;
      let blockedRecoveryLookup = false;
      const lookup503Fetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'GET' && url.includes('veyloArtifact') && !blockedRecoveryLookup) {
          blockedRecoveryLookup = true;
          return new Response(JSON.stringify({ error: { message: 'Transient Drive 503' } }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return mockDrive.fetchImpl(input, init);
      };
      const worker3 = makeEngine({ workerId: 'worker-crash-3', fetchImpl: lookup503Fetch });
      const res3 = await worker3.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(res3.synced).toBe(false);
      expect(blockedRecoveryLookup).toBe(true);
      expect(mockDrive.listByName('contacts_part_0001.parquet')).toHaveLength(1);
      expect(mockDrive.listByName('schema.json')).toHaveLength(1);

      clockMs += 60_000;
      mockDrive.setCorruptReadOnce((f) => {
        if (f.name === 'changes.jsonl') {
          mockDrive.setCorruptReadOnce(null);
          return Buffer.from('corrupted_journal_bytes', 'utf8');
        }
        return null;
      });
      const worker4 = makeEngine({ workerId: 'worker-crash-4' });
      const res4 = await worker4.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(res4.synced).toBe(false);
      const colAfterCorrupt = await repo.getCollectionSync(WS_S2, ADMIN_UID, 'contacts');
      expect(colAfterCorrupt?.lastSyncedSeq ?? 0).toBe(0);

      clockMs += 15 * 60_000;
      const worker5 = makeEngine({ workerId: 'worker-crash-5' });
      const res5 = await worker5.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(res5.synced).toBe(true);
      expect(res5.syncedOpsCount).toBe(1);
      expect(mockDrive.listByName('contacts_part_0001.parquet')).toHaveLength(1);
      expect(mockDrive.listByName('schema.json')).toHaveLength(1);
      expect(mockDrive.listByName('changes.jsonl')).toHaveLength(1);
      expect(mockDrive.listByName('manifest.json')).toHaveLength(1);

      await executor.query(
        `UPDATE sync_operations SET drive_sync_status = 'pending' WHERE operation_id = 'op_crash_1'`
      );
      await executor.query(
        `UPDATE sync_workspace_state SET drive_sync_status = 'pending', drive_last_synced_seq = 0 WHERE workspace_id = $1`,
        [WS_S2]
      );
      const worker6 = makeEngine({ workerId: 'worker-crash-6' });
      const res6 = await worker6.syncWorkspaceNow({ workspaceId: WS_S2 });
      expect(res6.synced).toBe(true);
      const colFinal = await repo.getCollectionSync(WS_S2, ADMIN_UID, 'contacts');
      expect(colFinal?.latestSnapshotVersion).toBe(1);
      expect(mockDrive.listByName('contacts_part_0001.parquet')).toHaveLength(1);
      expect(mockDrive.listByName('contacts_part_0002.parquet')).toHaveLength(0);
    });

    it('falls back from Redis failure to PostgreSQL advisory lock in workspaceDriveProvisioner and fails closed when PG is also unavailable', async () => {
      const wsLock = 'ws_prov_lock_fallback';
      let pgLockCalls = 0;
      const provisionerFallback = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: mockDrive.fetchImpl,
        withDistributedLock: async () => {
          throw new Error('Redis connection timed out');
        },
        withPgAdvisoryLock: async (key, fn) => {
          pgLockCalls += 1;
          return executor.withAdvisoryLock(key, fn);
        },
      });

      const okRes = await provisionerFallback.provisionWorkspaceRootAndAdmin({
        workspaceId: wsLock,
        adminUid: ADMIN_UID,
        googleAccountId: 'admin@rem.test',
        accessToken: 'tok-ok',
      });
      expect(pgLockCalls).toBe(1);
      expect(okRes.connection.connectionStatus).toBe('ready');

      const busyProvisioner = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: mockDrive.fetchImpl,
        withDistributedLock: async () => {
          throw Object.assign(new Error('Lock busy'), { code: 'DRIVE_PROVISION_LOCK_BUSY', status: 409 });
        },
        withPgAdvisoryLock: async () => {
          throw new Error('Should not invoke PG when Redis reports busy');
        },
      });
      await expect(
        busyProvisioner.provisionWorkspaceRootAndAdmin({
          workspaceId: wsLock,
          adminUid: ADMIN_UID,
          accessToken: 'tok-ok',
        })
      ).rejects.toMatchObject({ code: 'DRIVE_PROVISION_LOCK_BUSY' });

      const folderCountBefore = mockDrive.getFolderCreateCount();
      const dualOutageProvisioner = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: mockDrive.fetchImpl,
        withDistributedLock: async () => {
          throw new Error('Redis ECONNREFUSED');
        },
        withPgAdvisoryLock: async () => {
          throw new PostgresUnavailableError('PG connection pool exhausted');
        },
      });
      await expect(
        dualOutageProvisioner.provisionWorkspaceRootAndAdmin({
          workspaceId: 'ws_dual_outage',
          adminUid: ADMIN_UID,
          accessToken: 'tok-ok',
        })
      ).rejects.toThrowError(WorkspaceDriveAccessError);
      expect(mockDrive.getFolderCreateCount()).toBe(folderCountBefore);
    });

    it('preserves legacy Stage 1 legacy_three_level hierarchyMode in serverByosBroker without creating Stage 2 trees', async () => {
      const wsLegacy = 'ws_legacy_3level';
      const createdFolders: Array<{ name: string; parents?: string[] }> = [];
      const legacyDriveFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'GET' && url.includes('drive/v3/files?')) {
          return new Response(JSON.stringify({ files: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'POST' && url.includes('drive/v3/files') && !url.includes('/upload/')) {
          const body = JSON.parse(String(init?.body || '{}')) as { name: string; parents?: string[] };
          createdFolders.push(body);
          return new Response(JSON.stringify({ id: `fld_leg_${createdFolders.length}` }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (method === 'POST' && url.includes('uploadType=multipart')) {
          return new Response(JSON.stringify({ id: 'file_leg_1', version: 'v1' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Unhandled', { status: 500 });
      };

      const registryRecords = new Map<string, DriveFolderRegistryRecord>();
      registryRecords.set(wsLegacy, {
        workspaceId: wsLegacy,
        adminUid: ADMIN_UID,
        provider: 'google-drive',
        driveAccountEmail: 'legacy@rem.test',
        rootFolderId: null,
        rootFolderName: 'Veylo CRM',
        rootMimeType: DRIVE_FOLDER_MIME,
        rootParentId: null,
        registryVersion: 1,
        hierarchyMode: 'legacy_three_level',
        connectionStatus: 'connected',
        verificationStatus: 'verified',
        workspaceFolderId: null,
        sharedWorkspaceFolderId: null,
        adminFolderId: null,
        adminFolderMeta: null,
        memberFolderIds: {},
        memberFolderMeta: {},
        canonicalFileIds: {},
        subfolders: {},
        status: 'healthy',
        repairReason: null,
        duplicateRootFolderIds: [],
        lastVerifiedAtIso: null,
        updatedAtIso: new Date().toISOString(),
      });
      const registryBackend: DriveFolderRegistryBackend = {
        name: 'test-memory',
        get: async (id) => registryRecords.get(id) ?? null,
        set: async (rec) => {
          registryRecords.set(rec.workspaceId, rec);
        },
        delete: async (id) => {
          registryRecords.delete(id);
        },
      };
      const folderRegistry = createDriveFolderRegistry({ backend: registryBackend });
      const futureIso = new Date(Date.now() + 3600_000).toISOString();
      const broker = createServerByosBroker({
        tokenStore: {
          getWorkspaceSharedToken: async () => ({
            workspaceId: wsLegacy,
            uid: ADMIN_UID,
            email: 'legacy@rem.test',
            refreshToken: 'ref_leg',
            provider: 'google-drive',
            credentialScope: 'workspace_shared',
            accessToken: 'tok_leg',
            accessTokenExpiresAtIso: futureIso,
            updatedAtIso: futureIso,
          }),
          saveToken: async () => undefined,
        } as never,
        folderRegistry,
        oauthFetch: legacyDriveFetch,
        getStage2DriveRepository: () => repo,
      });

      const resolved = await broker.resolveActiveCloudConnection(wsLegacy);
      expect(resolved).not.toBeNull();
      await resolved!.transport.writeFileConditional(`user_${ADMIN_UID}/contacts.json`, '{}');
      const createdNames = createdFolders.map((f) => f.name);
      expect(createdNames).toEqual(['Veylo CRM', `ws_${wsLegacy}`, `user_${ADMIN_UID}`]);
    });

    it('keeps Stage 1 archival & cleanup strictly blocked for Stage 2 workspaces across pending, failed, and ready Drive sync states', async () => {
      await seedStage2Workspace(WS_S2, false);
      await syncHub.commitOperation({
        workspaceId: WS_S2,
        operationId: 'op_iso_1',
        actorUid: ADMIN_UID,
        module: 'contacts',
        recordId: 'cnt_iso_1',
        opType: 'create',
        baseRevision: 0,
        changedFields: ['firstName'],
        payload: { id: 'cnt_iso_1', firstName: 'Iso', ownerId: ADMIN_UID },
      });
      await executor.query(
        `UPDATE sync_operations SET drive_sync_status = 'failed' WHERE workspace_id = $1 AND operation_id = 'op_iso_1'`,
        [WS_S2]
      );

      let stage1UploadCalled = false;
      const archiveEngine = createCloudArchiveEngine({
        executor,
        syncHub,
        nowMs: () => clockMs + 365 * 86_400_000,
        cloudBroker: {
          resolveActiveCloudConnection: async () => ({
            provider: 'google-drive',
            transport: {} as never,
          }),
          uploadBinaryBuffer: async () => {
            stage1UploadCalled = true;
            return { externalId: 'unexpected' };
          },
          downloadBinaryBuffer: async () => null,
        },
      });

      const archRes = await archiveEngine.archiveWorkspaceNow(WS_S2, { forceFullSnapshot: true });
      expect(archRes.archived).toBe(false);
      expect(archRes.errorCode).toBe('stage2_workspace_protected');
      expect(stage1UploadCalled).toBe(false);

      await expect(
        syncHub.markArchiveVerifiedAndCleanup({
          workspaceId: WS_S2,
          archiveId: 'arch_iso_illegal',
          provider: 'google-drive',
          manifestVersion: 1,
          watermarkSeq: 999,
          manifestPath: 'illegal_manifest.json',
          manifestSha256: 'abc',
          checksums: {},
          driveFiles: [],
          opCount: 1,
          recordCount: 1,
          tombstoneCount: 0,
        })
      ).rejects.toThrowError(/Stage 2/i);

      const recCount = await executor.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM sync_records WHERE workspace_id = $1`,
        [WS_S2]
      );
      expect(Number(recCount.rows[0]?.cnt)).toBe(1);
    });
  });
});
