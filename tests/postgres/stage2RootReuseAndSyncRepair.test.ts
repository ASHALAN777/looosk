import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import {
  CANONICAL_ROOT_FOLDER_NAME,
  DRIVE_FOLDER_MIME,
  DriveFolderRepairError,
  createDriveFolderRegistry,
} from '../../src/lib/driveFolderRegistry.ts';
import { isParquetBuffer, readParquetTable } from '../../src/lib/parquetCodec.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import {
  createStage2DriveSyncEngine,
  type Stage2CollectionManifest,
} from '../../src/lib/stage2DriveSyncEngine.ts';
import { createSyncApiRouter } from '../../src/lib/syncApiRouter.ts';
import {
  WORKSPACE_ROOT_PARENT_NAME,
  createWorkspaceDriveProvisioner,
} from '../../src/lib/workspaceDriveProvisioner.ts';
import { WorkspaceDriveRepository } from '../../src/lib/workspaceDriveRepository.ts';

function createPgliteExecutor(db: PGlite): PostgresExecutor {
  const execOn =
    (target: Pick<PGlite, 'query'>): PostgresQueryable['query'] =>
    async <Row extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[]
    ) => {
      const res = await target.query<Row>(sql, params ? [...params] : undefined);
      return {
        rows: res.rows,
        rowCount: res.affectedRows ?? res.rows.length,
      };
    };

  const baseQuery = execOn(db);
  return {
    backendKind: 'pglite',
    isConfigured: () => true,
    query: baseQuery,
    transaction: async <T>(fn: (tx: PostgresQueryable) => Promise<T>): Promise<T> => {
      await db.exec('BEGIN');
      try {
        const result = await fn({ query: baseQuery });
        await db.exec('COMMIT');
        return result;
      } catch (err) {
        await db.exec('ROLLBACK');
        throw err;
      }
    },
    withAdvisoryLock: async <T>(_lockKey: string, fn: () => Promise<T>) => {
      const result = await fn();
      return { acquired: true, result };
    },
    healthCheck: async () => ({ ok: true, latencyMs: 1 }),
    getStats: () => ({
      backendKind: 'pglite',
      configured: true,
      connected: true,
      totalCount: 1,
      idleCount: 1,
      waitingCount: 0,
      lastError: null,
      lastHealthCheckAt: null,
      configSummary: {
        configured: true,
        host: 'pglite',
        port: null,
        database: 'memory',
        sanitizedUrl: 'pglite://memory',
        pool: {
          minConnections: 1,
          maxConnections: 1,
          idleTimeoutMs: 0,
          connectionTimeoutMs: 5000,
          statementTimeoutMs: 30000,
          queryTimeoutMs: 30000,
          sslMode: 'disable',
        },
      },
    }),
    drain: async () => {
      await db.close();
    },
  };
}

interface MockNode {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  appProperties?: Record<string, string>;
  bytes?: Buffer;
}

function createMockDriveServer() {
  let seq = 1;
  let createCalls = 0;
  let corruptNextParquet = false;
  let failUploadStatus: number | null = null;
  let failAuthStatus: number | null = null;
  const nodes = new Map<string, MockNode>();

  const seedNode = (node: MockNode) => {
    nodes.set(node.id, { ...node });
  };

  const listByName = (name: string) =>
    Array.from(nodes.values()).filter((n) => n.name === name && !n.trashed);

  const parseQuery = (q: string) => {
    const nameMatch = q.match(/name\s*=\s*'([^']+)'/);
    const parentMatch = q.match(/'([^']+)'\s+in\s+parents/);
    const isFolder = q.includes(`mimeType = '${DRIVE_FOLDER_MIME}'`);
    const appPropMatches = Array.from(
      q.matchAll(/appProperties\s+has\s+\{\s*key='([^']+)'\s+and\s+value='([^']+)'\s*\}/g)
    ).map((m) => [m[1], m[2]] as const);
    return {
      name: nameMatch?.[1],
      parentId: parentMatch?.[1],
      isFolder,
      appProps: appPropMatches,
    };
  };

  const extractMultipartUpload = (body: unknown): { meta: Record<string, unknown>; bytes: Buffer } => {
    const rawBuf = Buffer.isBuffer(body)
      ? body
      : body instanceof Uint8Array
        ? Buffer.from(body)
        : Buffer.from(String(body ?? ''), 'utf8');
    const raw = rawBuf.toString('latin1');
    const boundaryMatch = raw.match(/^--([^\r\n]+)/);
    if (!boundaryMatch) {
      return { meta: JSON.parse(rawBuf.toString('utf8')) as Record<string, unknown>, bytes: Buffer.alloc(0) };
    }
    const boundary = `--${boundaryMatch[1]}`;
    const parts = raw.split(boundary).slice(1, -1);
    let meta: Record<string, unknown> = {};
    let foundMeta = false;
    let fileBytes = Buffer.alloc(0);
    for (const part of parts) {
      const sepIdx = part.indexOf('\r\n\r\n');
      if (sepIdx === -1) continue;
      const bodyStr = part.slice(sepIdx + 4).replace(/\r\n$/, '');
      if (!foundMeta) {
        meta = JSON.parse(Buffer.from(bodyStr, 'latin1').toString('utf8')) as Record<string, unknown>;
        foundMeta = true;
      } else {
        fileBytes = Buffer.from(bodyStr, 'latin1');
      }
    }
    return { meta, bytes: fileBytes };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();

    if (failAuthStatus !== null) {
      return new Response(JSON.stringify({ error: { message: 'Token expired' } }), {
        status: failAuthStatus,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Download bytes: GET /drive/v3/files/:id?alt=media
    const fileMatch = url.pathname.match(/\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch && method === 'GET' && url.searchParams.get('alt') === 'media') {
      const id = decodeURIComponent(fileMatch[1]);
      const node = nodes.get(id);
      if (!node || node.trashed) {
        return new Response('Not found', { status: 404 });
      }
      let out = node.bytes ?? Buffer.alloc(0);
      if (corruptNextParquet && node.name.endsWith('.parquet')) {
        corruptNextParquet = false;
        out = Buffer.from(out);
        if (out.length > 0) out[0] = out[0] ^ 0xff;
      }
      return new Response(new Uint8Array(out), { status: 200 });
    }

    // Get metadata: GET /drive/v3/files/:id
    if (fileMatch && method === 'GET') {
      const id = decodeURIComponent(fileMatch[1]);
      const node = nodes.get(id);
      if (!node) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          trashed: node.trashed,
          parents: node.parents,
          appProperties: node.appProperties,
          size: String(node.bytes?.byteLength ?? 0),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Update file (multipart PATCH): PATCH /upload/drive/v3/files/:id
    const uploadPatchMatch = url.pathname.match(/\/upload\/drive\/v3\/files\/([^/]+)$/);
    if (uploadPatchMatch && method === 'PATCH') {
      if (failUploadStatus !== null) {
        return new Response(JSON.stringify({ error: { message: 'Forbidden' } }), {
          status: failUploadStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const id = decodeURIComponent(uploadPatchMatch[1]);
      const node = nodes.get(id);
      if (!node) return new Response('Not found', { status: 404 });
      if (url.searchParams.get('uploadType') === 'media') {
        const raw = init?.body;
        node.bytes = Buffer.isBuffer(raw)
          ? raw
          : raw instanceof Uint8Array
            ? Buffer.from(raw)
            : Buffer.from(String(raw ?? ''), 'utf8');
      } else {
        const { meta, bytes } = extractMultipartUpload(init?.body);
        if (typeof meta.name === 'string') node.name = meta.name;
        if (meta.appProperties && typeof meta.appProperties === 'object') {
          node.appProperties = {
            ...(node.appProperties || {}),
            ...(meta.appProperties as Record<string, string>),
          };
        }
        node.bytes = bytes;
      }
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          parents: node.parents,
          size: String(node.bytes?.byteLength ?? 0),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Create file (multipart POST): POST /upload/drive/v3/files
    if (url.pathname.endsWith('/upload/drive/v3/files') && method === 'POST') {
      if (failUploadStatus !== null) {
        return new Response(JSON.stringify({ error: { message: 'Forbidden' } }), {
          status: failUploadStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      createCalls += 1;
      const { meta, bytes } = extractMultipartUpload(init?.body);
      const id = `drv_file_${seq++}`;
      const node: MockNode = {
        id,
        name: String(meta.name || id),
        mimeType: String(meta.mimeType || 'application/octet-stream'),
        parents: Array.isArray(meta.parents) ? meta.parents.map(String) : ['root'],
        trashed: false,
        appProperties:
          meta.appProperties && typeof meta.appProperties === 'object'
            ? { ...(meta.appProperties as Record<string, string>) }
            : undefined,
        bytes,
      };
      nodes.set(id, node);
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          parents: node.parents,
          size: String(bytes.byteLength),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // List files: GET /drive/v3/files?q=...
    if (url.pathname.endsWith('/drive/v3/files') && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const parsed = parseQuery(q);
      const files = Array.from(nodes.values()).filter((n) => {
        if (n.trashed) return false;
        if (parsed.isFolder && n.mimeType !== DRIVE_FOLDER_MIME) return false;
        if (parsed.name && n.name !== parsed.name) return false;
        if (parsed.parentId && !n.parents.includes(parsed.parentId)) return false;
        for (const [k, v] of parsed.appProps) {
          if (n.appProperties?.[k] !== v) return false;
        }
        return true;
      });
      return new Response(
        JSON.stringify({
          files: files.map((f) => ({
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            trashed: f.trashed,
            parents: f.parents,
            appProperties: f.appProperties,
          })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Create folder: POST /drive/v3/files
    if (url.pathname.endsWith('/drive/v3/files') && method === 'POST') {
      if (failUploadStatus !== null) {
        return new Response(JSON.stringify({ error: { message: 'Forbidden' } }), {
          status: failUploadStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      createCalls += 1;
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      const id = `drv_fld_${seq++}`;
      const node: MockNode = {
        id,
        name: String(body.name || id),
        mimeType: String(body.mimeType || DRIVE_FOLDER_MIME),
        parents: Array.isArray(body.parents) ? body.parents.map(String) : ['root'],
        trashed: false,
        appProperties:
          body.appProperties && typeof body.appProperties === 'object'
            ? { ...(body.appProperties as Record<string, string>) }
            : undefined,
      };
      nodes.set(id, node);
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          trashed: node.trashed,
          parents: node.parents,
          appProperties: node.appProperties,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(`Unhandled ${method} ${url.pathname}`, { status: 404 });
  };

  return {
    nodes,
    seedNode,
    listByName,
    fetchImpl,
    getCreateCalls: () => createCalls,
    corruptNextParquetReadBack: () => {
      corruptNextParquet = true;
    },
    setFailUploadStatus: (status: number | null) => {
      failUploadStatus = status;
    },
    setFailAuthStatus: (status: number | null) => {
      failAuthStatus = status;
    },
  };
}

async function setupPglite() {
  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  await runPostgresSyncMigrations(executor);
  const repo = new WorkspaceDriveRepository(executor);
  const syncHub = createPostgresSyncHub(executor);
  return { executor, repo, syncHub };
}

describe('Stage 2 Root Folder Reuse & BYOS Sync Repair', () => {
  it('uses canonical "Veylo CRM" root name instead of parallel "Veylo" root', () => {
    expect(WORKSPACE_ROOT_PARENT_NAME).toBe(CANONICAL_ROOT_FOLDER_NAME);
    expect(WORKSPACE_ROOT_PARENT_NAME).toBe('Veylo CRM');
  });

  it('reuses the original pre-Stage-2 "Veylo CRM" root folder (with existing files & no Stage 2 appProperties) and never creates a second root', async () => {
    const { repo } = await setupPglite();
    const mockDrive = createMockDriveServer();
    const ORIGINAL_ROOT_ID = 'orig_veylo_crm_root_123';
    const EXISTING_FILE_ID = 'orig_customer_doc_456';

    mockDrive.seedNode({
      id: ORIGINAL_ROOT_ID,
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
    });
    mockDrive.seedNode({
      id: EXISTING_FILE_ID,
      name: 'existing_legacy_export.json',
      mimeType: 'application/json',
      parents: [ORIGINAL_ROOT_ID],
      trashed: false,
      bytes: Buffer.from('{"legacy":true}', 'utf8'),
    });

    const legacyRegistry = createDriveFolderRegistry({ useFirestore: false });
    await legacyRegistry.saveRecord({
      workspaceId: 'ws_legacy',
      adminUid: 'admin_1',
      provider: 'google-drive',
      driveAccountEmail: 'owner@acme.test',
      rootFolderId: ORIGINAL_ROOT_ID,
      rootFolderName: CANONICAL_ROOT_FOLDER_NAME,
      rootMimeType: DRIVE_FOLDER_MIME,
      rootParentId: 'root',
      registryVersion: 1,
      hierarchyMode: 'two_level',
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
      lastVerifiedAtIso: new Date().toISOString(),
      updatedAtIso: new Date().toISOString(),
    });

    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
      getLegacyRootFolderId: async (wsId) => {
        const rec = await legacyRegistry.getRecord(wsId);
        return rec
          ? { rootFolderId: rec.rootFolderId ?? null, driveAccountEmail: rec.driveAccountEmail ?? null }
          : null;
      },
    });

    const first = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: 'ws_legacy',
      adminUid: 'admin_1',
      googleAccountId: 'owner@acme.test',
      accessToken: 'tok_ok',
    });

    expect(first.connection.rootFolderId).toBe(ORIGINAL_ROOT_ID);
    expect(mockDrive.listByName('Veylo CRM')).toHaveLength(1);
    expect(mockDrive.listByName('Veylo')).toHaveLength(0);
    const wsNode = mockDrive.nodes.get(first.connection.workspaceRootFolderId!)!;
    expect(wsNode.parents).toEqual([ORIGINAL_ROOT_ID]);
    // Existing customer file untouched inside original root
    const legacyFile = mockDrive.nodes.get(EXISTING_FILE_ID)!;
    expect(legacyFile.parents).toEqual([ORIGINAL_ROOT_ID]);
    expect(legacyFile.bytes!.toString('utf8')).toBe('{"legacy":true}');

    // Reconnect is strictly idempotent (zero new folders created)
    const createsAfterFirst = mockDrive.getCreateCalls();
    const second = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: 'ws_legacy',
      adminUid: 'admin_1',
      googleAccountId: 'owner@acme.test',
      accessToken: 'tok_ok_refreshed',
    });
    expect(second.connection.rootFolderId).toBe(ORIGINAL_ROOT_ID);
    expect(mockDrive.getCreateCalls()).toBe(createsAfterFirst);
    expect((await repo.getConnection('ws_legacy'))?.rootFolderId).toBe(ORIGINAL_ROOT_ID);
  });

  it('fails closed when unmapped "Veylo CRM" folder(s) exist without PG or legacy binding (never creates a duplicate)', async () => {
    const { repo } = await setupPglite();
    const mockDrive = createMockDriveServer();
    mockDrive.seedNode({
      id: 'unmapped_1',
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
    });

    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
    });

    await expect(
      provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_unmapped',
        adminUid: 'admin_1',
        googleAccountId: 'owner@acme.test',
        accessToken: 'tok_ok',
      })
    ).rejects.toMatchObject({
      code: 'DRIVE_FOLDER_REPAIR_REQUIRED',
    });
    expect(mockDrive.listByName('Veylo CRM')).toHaveLength(1);
    expect(mockDrive.listByName('Veylo')).toHaveLength(0);

    mockDrive.seedNode({
      id: 'unmapped_2',
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
    });

    await expect(
      provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_unmapped',
        adminUid: 'admin_1',
        googleAccountId: 'owner@acme.test',
        accessToken: 'tok_ok',
      })
    ).rejects.toMatchObject({
      code: 'DUPLICATE_DRIVE_FOLDERS_DETECTED',
    });
    expect(mockDrive.listByName('Veylo CRM')).toHaveLength(2);
  });

  it('fails closed if legacy root account email mismatches connected Google account', async () => {
    const { repo } = await setupPglite();
    const mockDrive = createMockDriveServer();
    mockDrive.seedNode({
      id: 'orig_root_email',
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
    });
    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
      getLegacyRootFolderId: async () => ({
        rootFolderId: 'orig_root_email',
        driveAccountEmail: 'alice@acme.test',
      }),
    });

    await expect(
      provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_email',
        adminUid: 'admin_1',
        googleAccountId: 'bob@other.test',
        accessToken: 'tok_ok',
      })
    ).rejects.toMatchObject({
      code: 'DRIVE_ACCOUNT_MISMATCH',
    });
  });

  it('fails closed if legacy root folder carries conflicting workspace appProperties', async () => {
    const { repo } = await setupPglite();
    const mockDrive = createMockDriveServer();
    mockDrive.seedNode({
      id: 'orig_root_conflict',
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
      appProperties: {
        veyloWorkspaceId: 'ws_some_other_tenant',
      },
    });
    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
      getLegacyRootFolderId: async () => ({
        rootFolderId: 'orig_root_conflict',
        driveAccountEmail: 'owner@acme.test',
      }),
    });

    await expect(
      provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_mine',
        adminUid: 'admin_1',
        googleAccountId: 'owner@acme.test',
        accessToken: 'tok_ok',
      })
    ).rejects.toBeInstanceOf(DriveFolderRepairError);
  });

  it('syncs PostgreSQL records into original Veylo CRM root with Parquet + schema + manifest + JSONL + SHA-256 read-back, handles errors honestly, and preserves Staff isolation', async () => {
    const { executor, repo, syncHub } = await setupPglite();
    const mockDrive = createMockDriveServer();
    const wsId = 'ws_sync_repair';
    const adminUid = 'admin_sync';
    const staffUid = 'staff_sync';
    const ORIGINAL_ROOT_ID = 'orig_root_sync_999';

    mockDrive.seedNode({
      id: ORIGINAL_ROOT_ID,
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
    });

    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
      getLegacyRootFolderId: async () => ({
        rootFolderId: ORIGINAL_ROOT_ID,
        driveAccountEmail: 'owner@acme.test',
      }),
    });

    const prov = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'tok_ok',
    });
    await provisioner.provisionMemberFolder({
      workspaceId: wsId,
      userId: staffUid,
      role: 'company_staff',
      accessToken: 'tok_ok',
    });

    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_admin_contact_1',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'cnt_admin_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'cnt_admin_1', ownerId: adminUid, firstName: 'Grace', lastName: 'Hopper', email: 'grace@acme.test' },
      clientCreatedAt: new Date().toISOString(),
    });
    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_staff_deal_1',
      actorUid: staffUid,
      module: 'deals',
      recordId: 'deal_staff_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_staff_1', ownerId: staffUid, title: 'Renewal Q2', value: 12000 },
      clientCreatedAt: new Date().toISOString(),
    });

    const engine = createStage2DriveSyncEngine({
      executor,
      repository: repo,
      syncHub,
      getAccessToken: async () => ({ accessToken: 'tok_ok', email: 'owner@acme.test' }),
      fetchImpl: mockDrive.fetchImpl,
    });

    const app = express();
    app.use(express.json());
    app.use(
      createSyncApiRouter({
        isValidWorkspaceId: () => true,
        postgresExecutor: executor,
        syncHub,
        sseBroker: null,
        cloudArchiveEngine: null,
        stage2DriveSyncEngine: engine,
        verifyWorkspaceCaller: async (
          req: express.Request,
          res: express.Response,
          _wsId: string,
          opts?: { requireCompanyAdmin?: boolean }
        ) => {
          const auth = req.headers.authorization || '';
          const uid = auth.includes('staff') ? staffUid : adminUid;
          const isAdmin = uid === adminUid;
          if (opts?.requireCompanyAdmin && !isAdmin) {
            res.status(403).json({ error: 'Forbidden' });
            return null;
          }
          return {
            caller: { uid, email: isAdmin ? 'owner@acme.test' : 'staff@acme.test' },
            teamCaller: { uid, role: isAdmin ? 'company_admin' : 'company_staff', isMaster: false },
          };
        },
      } as unknown as Parameters<typeof createSyncApiRouter>[0])
    );

    mockDrive.corruptNextParquetReadBack();
    const corruptRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });
    expect(corruptRes.status).toBe(502);
    expect(corruptRes.body.failedCollections.length).toBeGreaterThan(0);
    expect(corruptRes.body.failedCollections[0].error).toMatch(/SHA-256 mismatch/i);

    const pendingAfterCorrupt = await executor.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM sync_operations WHERE workspace_id = $1 AND drive_sync_status = 'synced'`,
      [wsId]
    );
    expect(Number(pendingAfterCorrupt.rows[0].cnt)).toBeLessThan(2);

    mockDrive.setFailUploadStatus(403);
    const permFailRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });
    expect(permFailRes.status).toBe(502);
    mockDrive.setFailUploadStatus(null);

    // Commit a fresh Staff deal right before Staff triggers drive-sync-now with spoofed ownerUid
    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_staff_deal_2',
      actorUid: staffUid,
      module: 'deals',
      recordId: 'deal_staff_2',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_staff_2', ownerId: staffUid, title: 'Expansion Q3', value: 24000 },
      clientCreatedAt: new Date().toISOString(),
    });
    const staffSyncRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer staff')
      .send({ force: true, ownerUid: adminUid });
    expect(staffSyncRes.body.failedCollections ?? []).toEqual([]);
    expect(staffSyncRes.status).toBe(200);
    expect(staffSyncRes.body.synced).toBe(true);
    expect(staffSyncRes.body.collectionsUpdated).toEqual([`${staffUid}:deals`]);

    // Staff sync when Staff has 0 pending ops (while Admin still has failed op) must return 200, NOT 409
    const staffIdleRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer staff')
      .send({ force: true, ownerUid: adminUid });
    expect(staffIdleRes.status).toBe(200);
    expect(staffIdleRes.body.synced).toBe(true);
    expect(staffIdleRes.body.syncedOpsCount).toBe(0);

    const adminSyncRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });
    expect(adminSyncRes.status).toBe(200);
    expect(adminSyncRes.body.synced).toBe(true);

    expect(mockDrive.listByName('Veylo CRM')).toHaveLength(1);
    expect(mockDrive.listByName('Veylo')).toHaveLength(0);
    const adminContacts = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(adminContacts?.syncStatus).toBe('synced');
    const pqBytes = mockDrive.nodes.get(adminContacts!.latestSnapshotFileId!)!.bytes!;
    expect(isParquetBuffer(pqBytes)).toBe(true);
    const decoded = readParquetTable(pqBytes);
    expect(decoded.rows).toHaveLength(1);
    expect(decoded.rows[0]?.email).toBe('grace@acme.test');

    const manifest = JSON.parse(
      mockDrive.nodes.get(adminContacts!.manifestFileId!)!.bytes!.toString('utf8')
    ) as Stage2CollectionManifest;
    const expectedSha = crypto.createHash('sha256').update(pqBytes).digest('hex');
    expect(manifest.latestSnapshot.sha256Checksum).toBe(expectedSha);
    expect(adminContacts!.latestSnapshotSha256).toBe(expectedSha);

    const journalText = mockDrive.nodes.get(adminContacts!.journalFileId!)!.bytes!.toString('utf8').trim();
    const journalEntry = JSON.parse(journalText) as { operationId: string };
    expect(journalEntry.operationId).toBe('op_admin_contact_1');

    expect(prov.connection.rootFolderId).toBe(ORIGINAL_ROOT_ID);
    const wsNode = mockDrive.nodes.get(prov.connection.workspaceRootFolderId!)!;
    expect(wsNode.parents).toEqual([ORIGINAL_ROOT_ID]);

    const createsBeforeRerun = mockDrive.getCreateCalls();
    const rerunRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });
    expect(rerunRes.status).toBe(200);
    expect(rerunRes.body.syncedOpsCount).toBe(0);
    expect(mockDrive.getCreateCalls()).toBe(createsBeforeRerun);

    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_admin_contact_2',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'cnt_admin_2',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'cnt_admin_2', ownerId: adminUid, firstName: 'Ada', lastName: 'Lovelace', email: 'ada@acme.test' },
      clientCreatedAt: new Date().toISOString(),
    });
    mockDrive.setFailAuthStatus(401);
    const expiredRes = await request(app)
      .post(`/api/workspaces/${wsId}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin')
      .send({ force: true });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.reconnectRequired).toBe(true);
    const afterExpiredConn = await repo.getConnection(wsId);
    expect(afterExpiredConn?.connectionStatus).toBe('needs_reconnect');
  });

  it('baseline forced sync uploads pre-existing sync_records with no pending sync_operations and creates zero duplicates on rerun', async () => {
    const { executor, repo, syncHub } = await setupPglite();
    const mockDrive = createMockDriveServer();
    const wsId = 'ws_baseline';
    const adminUid = 'admin_base';

    mockDrive.seedNode({
      id: 'orig_base_root',
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
    });

    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
      getLegacyRootFolderId: async () => ({
        rootFolderId: 'orig_base_root',
        driveAccountEmail: 'owner@acme.test',
      }),
    });
    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'tok_ok',
    });

    await executor.query(
      `INSERT INTO sync_records (
         workspace_id, module, record_id, owner_uid, current_revision, last_seq_no, last_operation_id,
         data_json, is_deleted, updated_at
       ) VALUES ($1, 'contacts', 'cnt_legacy_1', $2, 1, 1, 'op_legacy_1', $3::jsonb, false, NOW())`,
      [wsId, adminUid, JSON.stringify({ id: 'cnt_legacy_1', firstName: 'Alan', email: 'alan@acme.test' })]
    );

    const engine = createStage2DriveSyncEngine({
      executor,
      repository: repo,
      syncHub,
      getAccessToken: async () => ({ accessToken: 'tok_ok', email: 'owner@acme.test' }),
      fetchImpl: mockDrive.fetchImpl,
    });

    const firstSync = await engine.syncWorkspaceNow({ workspaceId: wsId, force: true });
    expect({ synced: firstSync.synced, errorCode: firstSync.errorCode, errorMessage: firstSync.errorMessage, failedCollections: firstSync.failedCollections }).toMatchObject({ synced: true, failedCollections: [] });
    expect(firstSync.collectionsUpdated).toEqual([`${adminUid}:contacts`]);
    expect(firstSync.filesUploaded.length).toBeGreaterThanOrEqual(4);

    const col = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(col?.syncStatus).toBe('synced');
    expect(col?.latestRecordCount).toBe(1);

    const createsBefore = mockDrive.getCreateCalls();
    const secondSync = await engine.syncWorkspaceNow({ workspaceId: wsId, force: true });
    expect(secondSync.synced).toBe(true);
    expect(secondSync.filesUploaded).toHaveLength(0);
    expect(mockDrive.getCreateCalls()).toBe(createsBefore);
  });

  it('wires Settings retryByosSync to real Stage 2 drive-sync-now endpoint', async () => {
    const src = await fs.readFile('src/hooks/useCrmData.ts', 'utf8');
    const fnStart = src.indexOf('const retryByosSync =');
    expect(fnStart).toBeGreaterThan(-1);
    const fnSlice = src.slice(fnStart, fnStart + 3500);
    expect(fnSlice).toContain('/drive/provision-retry');
    expect(fnSlice).toContain('/sync/drive-sync-now');
    expect(fnSlice).toContain('force: true');
  });
});
