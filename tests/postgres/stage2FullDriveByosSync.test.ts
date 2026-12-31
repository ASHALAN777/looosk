import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DRIVE_FOLDER_MIME } from '../../src/lib/driveFolderRegistry.ts';
import { isParquetBuffer, readParquetTable } from '../../src/lib/parquetCodec.ts';
import {
  getPostgresMigrationStatus,
  REQUIRED_SYNC_TABLES,
  runPostgresSyncMigrations,
} from '../../src/lib/postgresMigrations.ts';
import { createPgliteExecutor, type PostgresExecutor } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub, type PostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import {
  createStage2DriveSyncEngine,
  type Stage2CollectionManifest,
} from '../../src/lib/stage2DriveSyncEngine.ts';
import { createSyncApiRouter, type VerifiedSyncCaller } from '../../src/lib/syncApiRouter.ts';
import { createSyncSseBroker } from '../../src/lib/syncSseBroker.ts';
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

function createInMemoryGoogleDrive() {
  let seq = 1;
  const files = new Map<string, MockDriveFile>();
  let failStatus: number | null = null;
  let tokenError: string | null = null;
  let createdFolderCount = 0;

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

    if (failStatus !== null) {
      return new Response(JSON.stringify({ error: { message: `Simulated Drive ${failStatus}` } }), {
        status: failStatus,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Search / list files
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?') && method === 'GET') {
      const parsed = new URL(url);
      const q = parsed.searchParams.get('q') || '';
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

    // Download media bytes
    const downloadMatch = url.match(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)\?alt=media$/);
    if (downloadMatch && method === 'GET') {
      const id = decodeURIComponent(downloadMatch[1]!);
      const f = files.get(id);
      if (!f || f.trashed) return new Response('Not found', { status: 404 });
      return new Response(new Uint8Array(f.bytes), {
        status: 200,
        headers: { 'Content-Type': f.mimeType },
      });
    }

    // Get metadata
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

    // Create folder (JSON)
    if (url.startsWith('https://www.googleapis.com/drive/v3/files') && method === 'POST' && !url.includes('/upload/')) {
      const body = JSON.parse(String(init?.body || '{}')) as {
        name: string;
        mimeType: string;
        parents: string[];
        appProperties: Record<string, string>;
      };
      const id = `drv_fld_${seq++}`;
      createdFolderCount += 1;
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

    // Multipart upload (new file)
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

    // PATCH media update
    const patchMatch = url.match(/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\/([^?]+)/);
    if (patchMatch && method === 'PATCH') {
      const id = decodeURIComponent(patchMatch[1]!);
      const existing = files.get(id);
      if (!existing) return new Response('Not found', { status: 404 });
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
    setFailStatus: (s: number | null) => {
      failStatus = s;
    },
    setTokenError: (e: string | null) => {
      tokenError = e;
    },
    getTokenError: () => tokenError,
    getCreatedFolderCount: () => createdFolderCount,
    reset: () => {
      files.clear();
      seq = 1;
      failStatus = null;
      tokenError = null;
      createdFolderCount = 0;
    },
    listByName: (name: string) => Array.from(files.values()).filter((f) => f.name === name && !f.trashed),
  };
}

describe('Stage 2 Complete Google Drive BYOS Sync (PGlite + Mock Drive + Express)', () => {
  let pg: PGlite;
  let executor: PostgresExecutor;
  let syncHub: PostgresSyncHub;
  let repo: WorkspaceDriveRepository;
  const mockDrive = createInMemoryGoogleDrive();
  let clockMs = Date.parse('2026-12-30T10:00:00.000Z');

  const WS_A = 'ws_stage2_alpha';
  const WS_B = 'ws_stage2_beta';
  const ADMIN_UID = 'uid_admin_1';
  const STAFF_UID = 'uid_staff_1';
  const REVOKED_UID = 'uid_revoked_1';

  const makeEngine = () =>
    createStage2DriveSyncEngine({
      executor,
      repository: repo,
      syncHub,
      getAccessToken: async () => {
        const err = mockDrive.getTokenError();
        if (err) throw new Error(err);
        return { accessToken: 'mock-valid-token', email: 'admin@alpha.test' };
      },
      fetchImpl: mockDrive.fetchImpl,
      nowMs: () => clockMs,
    });

  const makeTestApp = (engine: ReturnType<typeof makeEngine>) => {
    const app = express();
    app.use(express.json());
    const sseBroker = createSyncSseBroker();
    const callers: Record<string, VerifiedSyncCaller> = {
      admin_a: {
        caller: { uid: ADMIN_UID, email: 'admin@alpha.test', displayName: 'Alice Admin' },
        idToken: 'tok-admin',
        teamCaller: {
          uid: ADMIN_UID,
          email: 'admin@alpha.test',
          displayName: 'Alice Admin',
          role: 'company_admin',
          companyId: WS_A,
        },
      },
      staff_a: {
        caller: { uid: STAFF_UID, email: 'staff@alpha.test', displayName: 'Sam Staff' },
        idToken: 'tok-staff',
        teamCaller: {
          uid: STAFF_UID,
          email: 'staff@alpha.test',
          displayName: 'Sam Staff',
          role: 'company_staff',
          companyId: WS_A,
        },
      },
      revoked_a: {
        caller: { uid: REVOKED_UID, email: 'revoked@alpha.test', displayName: 'Revoked User' },
        idToken: 'tok-revoked',
        teamCaller: {
          uid: REVOKED_UID,
          email: 'revoked@alpha.test',
          displayName: 'Revoked User',
          role: 'company_staff',
          companyId: WS_A,
        },
      },
    };

    app.use(
      createSyncApiRouter({
        syncHub,
        sseBroker,
        archiveEngine: {
          archiveWorkspaceNow: async () => ({
            archived: false,
            errorCode: 'should_not_use_stage1',
            message: 'Stage 2 should handle this workspace.',
          }),
        } as never,
        stage2DriveSyncEngine: engine,
        postgresConfigured: true,
        postgresConfigError: null,
        enforcePaidPass: false,
        isValidWorkspaceId: (id) => /^[a-zA-Z0-9_-]{3,80}$/.test(id),
        verifyWorkspaceCaller: async (req, res, wsId, opts) => {
          const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
          const c = callers[token];
          if (!c) {
            res.status(401).json({ error: 'Unauthorized' });
            return null;
          }
          if (c.caller.uid === REVOKED_UID) {
            res.status(403).json({ error: 'Member access has been revoked.' });
            return null;
          }
          if (c.teamCaller.companyId !== wsId) {
            res.status(403).json({ error: 'Cross-workspace access denied.' });
            return null;
          }
          if (opts?.requireCompanyAdmin && c.teamCaller.role !== 'company_admin') {
            res.status(403).json({ error: 'Company Admin required.' });
            return null;
          }
          return c;
        },
        getEffectivePermissions: async () => ({
          isAdmin: true,
          permissions: new Set([
            'create_leads',
            'create_contacts',
            'create_companies',
            'manage_deals',
            'manage_sales_pipeline',
            'reassign_ownership',
          ]),
        } as never),
      })
    );
    return app;
  };

  const seedStage2Workspace = async () => {
    mockDrive.seedFolder({
      id: 'fld_ws_root_alpha',
      name: 'ws_stage2_alpha',
      parentId: 'fld_veylo_parent',
      appProperties: { veyloWorkspaceId: WS_A, veyloNodeKey: 'workspace_root' },
    });
    mockDrive.seedFolder({
      id: 'fld_admin_crm',
      name: 'CRM',
      parentId: 'fld_admin_root',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: ADMIN_UID, veyloNodeKey: `member:${ADMIN_UID}:crm` },
    });
    mockDrive.seedFolder({
      id: 'fld_staff_crm',
      name: 'CRM',
      parentId: 'fld_staff_root',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: STAFF_UID, veyloNodeKey: `member:${STAFF_UID}:crm` },
    });

    await repo.upsertConnection({
      workspaceId: WS_A,
      connectedByUserId: ADMIN_UID,
      googleAccountId: 'admin@alpha.test',
      workspaceRootFolderId: 'fld_ws_root_alpha',
      connectionStatus: 'ready',
    });
    await repo.upsertMemberFolder({
      workspaceId: WS_A,
      userId: ADMIN_UID,
      memberRole: 'company_admin',
      memberRootFolderId: 'fld_admin_root',
      crmFolderId: 'fld_admin_crm',
      attachmentsFolderId: 'fld_admin_att',
      exportsFolderId: 'fld_admin_exp',
      importsFolderId: 'fld_admin_imp',
      provisionStatus: 'completed',
    });
    await repo.upsertMemberFolder({
      workspaceId: WS_A,
      userId: STAFF_UID,
      memberRole: 'company_staff',
      memberRootFolderId: 'fld_staff_root',
      crmFolderId: 'fld_staff_crm',
      attachmentsFolderId: 'fld_staff_att',
      exportsFolderId: 'fld_staff_exp',
      importsFolderId: 'fld_staff_imp',
      provisionStatus: 'completed',
    });
  };

  beforeAll(async () => {
    pg = new PGlite();
    executor = createPgliteExecutor(pg);
    await runPostgresSyncMigrations(executor);
    syncHub = createPostgresSyncHub(executor, { nowMs: () => clockMs });
    repo = new WorkspaceDriveRepository(executor);
  });

  afterAll(async () => {
    await pg.close();
  });

  beforeEach(async () => {
    mockDrive.reset();
    clockMs = Date.parse('2026-12-30T10:00:00.000Z');
    await executor.query(`DELETE FROM workspace_drive_collection_sync`);
    await executor.query(`DELETE FROM workspace_drive_files`);
    await executor.query(`DELETE FROM workspace_member_drive_folders`);
    await executor.query(`DELETE FROM workspace_drive_connections`);
    await executor.query(`DELETE FROM sync_conflicts`);
    await executor.query(`DELETE FROM sync_operations`);
    await executor.query(`DELETE FROM sync_records`);
    await executor.query(`DELETE FROM sync_workspace_state`);
  });

  it('applies Migration 006 with workspace_drive_collection_sync and outbox columns', async () => {
    const status = await getPostgresMigrationStatus(executor);
    expect(status.currentVersion).toBeGreaterThanOrEqual(6);
    expect(status.upToDate).toBe(true);
    expect(REQUIRED_SYNC_TABLES).toContain('workspace_drive_collection_sync');
  });

  it('commits PostgreSQL-first, syncs real ZSTD Parquet + JSON + JSONL to canonical member folders, and preserves PG records', async () => {
    await seedStage2Workspace();
    const engine = makeEngine();
    const app = makeTestApp(engine);

    // 1. Admin creates Contact + Deal + custom campaign ("OtherCollections")
    const r1 = await request(app)
      .post(`/api/workspaces/${WS_A}/sync/operations`)
      .set('Authorization', 'Bearer admin_a')
      .send({
        operationId: 'op_adm_cnt_1',
        module: 'contacts',
        recordId: 'cnt_adm_1',
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: 'cnt_adm_1',
          ownerId: ADMIN_UID,
          firstName: 'Ada',
          lastName: 'Lovelace',
          email: 'ada@acme.test',
          leadScore: 92,
        },
      });
    expect(r1.status).toBe(200);

    // Staff creates their own Contact
    const r2 = await request(app)
      .post(`/api/workspaces/${WS_A}/sync/operations`)
      .set('Authorization', 'Bearer staff_a')
      .send({
        operationId: 'op_stf_cnt_1',
        module: 'contacts',
        recordId: 'cnt_stf_1',
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: 'cnt_stf_1',
          ownerId: STAFF_UID,
          firstName: 'Sam',
          lastName: 'Prospect',
          email: 'prospect@staff.test',
        },
      });
    expect(r2.status).toBe(200);

    // Admin creates a campaign (goes under OtherCollections/campaigns)
    const r3 = await request(app)
      .post(`/api/workspaces/${WS_A}/sync/operations`)
      .set('Authorization', 'Bearer admin_a')
      .send({
        operationId: 'op_adm_cmp_1',
        module: 'campaigns',
        recordId: 'cmp_1',
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: 'cmp_1',
          ownerId: ADMIN_UID,
          name: 'Q1 Launch',
        },
      });
    expect(r3.status).toBe(200);

    // Verify PG marked ops as pending before Drive sync
    const beforeStatus = await request(app)
      .get(`/api/workspaces/${WS_A}/sync/drive-status`)
      .set('Authorization', 'Bearer admin_a');
    expect(beforeStatus.status).toBe(200);
    expect(beforeStatus.body.driveSyncStatus).toBe('pending');
    expect(beforeStatus.body.pendingOpsCount).toBe(3);

    // 2. Run Stage 2 sync via archive-now (must route to Stage 2, NOT Stage 1)
    const syncResp = await request(app)
      .post(`/api/workspaces/${WS_A}/sync/archive-now`)
      .set('Authorization', 'Bearer admin_a')
      .send({});
    expect(syncResp.status).toBe(200);
    expect(syncResp.body.stage).toBe(2);
    expect(syncResp.body.synced).toBe(true);
    expect(syncResp.body.syncedOpsCount).toBe(3);

    // 3. Verify lazy folders: Contacts created under BOTH members; OtherCollections/campaigns under Admin only; Deals NOT created!
    const contactFolders = mockDrive.listByName('Contacts');
    expect(contactFolders).toHaveLength(2);
    expect(contactFolders.map((f) => f.parents[0]).sort()).toEqual(['fld_admin_crm', 'fld_staff_crm']);
    expect(mockDrive.listByName('Deals')).toHaveLength(0);
    expect(mockDrive.listByName('OtherCollections')).toHaveLength(1);
    expect(mockDrive.listByName('campaigns')).toHaveLength(1);

    // 4. Verify real Parquet + ZSTD snapshot contents for Admin Contacts
    const adminColSync = await repo.getCollectionSync(WS_A, ADMIN_UID, 'contacts');
    expect(adminColSync?.syncStatus).toBe('synced');
    expect(adminColSync?.latestSnapshotCodec).toBe('ZSTD');
    expect(adminColSync?.latestSnapshotFilename).toBe('contacts_part_0001.parquet');

    const pqFile = mockDrive.files.get(adminColSync!.latestSnapshotFileId!);
    expect(pqFile).toBeDefined();
    expect(isParquetBuffer(pqFile!.bytes)).toBe(true);
    const decoded = readParquetTable(pqFile!.bytes);
    expect(decoded.metadata.codec).toBe('ZSTD');
    expect(decoded.rows).toHaveLength(1);
    expect(decoded.rows[0]?.record_id).toBe('cnt_adm_1');
    expect(decoded.rows[0]?.email).toBe('ada@acme.test');
    expect(decoded.rows[0]?.lead_score).toBe(92);

    // 5. Verify schema.json, manifest.json, and changes.jsonl exist and parse cleanly
    const schemaJson = JSON.parse(mockDrive.files.get(adminColSync!.schemaFileId!)!.bytes.toString('utf8'));
    expect(schemaJson.format).toBe('parquet');
    expect(schemaJson.compressionCodec).toBe('ZSTD');

    const manifest = JSON.parse(
      mockDrive.files.get(adminColSync!.manifestFileId!)!.bytes.toString('utf8')
    ) as Stage2CollectionManifest;
    expect(manifest.manifestVersion).toBe(2);
    expect(manifest.latestSnapshot.sha256Checksum).toBe(adminColSync!.latestSnapshotSha256);

    const journalLines = mockDrive.files
      .get(adminColSync!.journalFileId!)!
      .bytes.toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { operationId: string });
    expect(journalLines).toHaveLength(1);
    expect(journalLines[0]?.operationId).toBe('op_adm_cnt_1');

    // 6. Verify PostgreSQL records AND sync_operations are PRESERVED (never deleted in Stage 2!)
    const pgRecs = await executor.query('SELECT COUNT(*) AS cnt FROM sync_records WHERE workspace_id = $1', [WS_A]);
    expect(Number((pgRecs.rows[0] as { cnt: string }).cnt)).toBe(3);
    const pgOps = await executor.query(
      `SELECT COUNT(*) AS cnt FROM sync_operations WHERE workspace_id = $1 AND drive_sync_status = 'synced'`,
      [WS_A]
    );
    expect(Number((pgOps.rows[0] as { cnt: string }).cnt)).toBe(3);

    // 7. Re-running sync creates NO duplicate folders or duplicate journal entries
    const folderCountBefore = mockDrive.getCreatedFolderCount();
    const rerun = await engine.syncWorkspaceNow({ workspaceId: WS_A, force: true });
    expect(rerun.syncedOpsCount).toBe(0);
    expect(mockDrive.getCreatedFolderCount()).toBe(folderCountBefore);

    // 8. Check /sync/status enriches response with truthful driveSync summary
    const statusRes = await request(app)
      .get(`/api/workspaces/${WS_A}/sync/status`)
      .set('Authorization', 'Bearer admin_a');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.driveSync).toMatchObject({
      driveConnectionStatus: 'ready',
      driveSyncStatus: 'synced',
      driveReconnectRequired: false,
      pendingOpsCount: 0,
      failedOpsCount: 0,
      syncedOpsCount: 3,
      parquetCodec: 'ZSTD',
    });
  });

  it('handles temporary Drive 503 failure, expired 401 auth, reconnect, and restart recovery safely', async () => {
    await seedStage2Workspace();
    const engine1 = makeEngine();
    const app1 = makeTestApp(engine1);

    await request(app1)
      .post(`/api/workspaces/${WS_A}/sync/operations`)
      .set('Authorization', 'Bearer admin_a')
      .send({
        operationId: 'op_outage_1',
        module: 'contacts',
        recordId: 'cnt_outage_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cnt_outage_1', ownerId: ADMIN_UID, firstName: 'Resilient', lastName: 'User' },
      });

    // Simulate Drive 503 transient failure
    mockDrive.setFailStatus(503);
    const fail503 = await engine1.syncWorkspaceNow({ workspaceId: WS_A, force: true });
    expect(fail503.synced).toBe(false);
    expect(fail503.failedCollections).toHaveLength(1);

    const statusAfter503 = await engine1.getDriveSyncStatus(WS_A);
    expect(statusAfter503.driveSyncStatus).toBe('failed');
    expect(statusAfter503.failedOpsCount).toBe(1);
    expect(statusAfter503.lastSyncedSeqNo).toBe(0);

    // Simulate backend restart with a fresh engine instance after Drive recovers
    mockDrive.setFailStatus(null);
    clockMs += 60_000; // advance past retry backoff
    const engine2 = makeEngine();
    const pendingList = await engine2.listWorkspacesWithPendingDriveSync();
    expect(pendingList).toContain(WS_A);

    const recovered = await engine2.runPendingSyncCycle();
    expect(recovered[0]?.synced).toBe(true);
    expect(recovered[0]?.syncedOpsCount).toBe(1);

    // Now simulate 401 auth expiry on next write
    await request(app1)
      .post(`/api/workspaces/${WS_A}/sync/operations`)
      .set('Authorization', 'Bearer admin_a')
      .send({
        operationId: 'op_auth_exp_1',
        module: 'contacts',
        recordId: 'cnt_outage_1',
        opType: 'update',
        baseRevision: 1,
        payload: {
          id: 'cnt_outage_1',
          ownerId: ADMIN_UID,
          firstName: 'Updated',
          lastName: 'User',
        },
        changedFields: ['firstName'],
      });
    mockDrive.setTokenError('401 invalid_grant: Google Drive token expired');
    const authRes = await request(app1)
      .post(`/api/workspaces/${WS_A}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer admin_a')
      .send({});
    expect(authRes.status).toBe(401);
    expect(authRes.body.reconnectRequired).toBe(true);

    const stAuth = await engine2.getDriveSyncStatus(WS_A);
    expect(stAuth.driveConnectionStatus).toBe('needs_reconnect');
    expect(stAuth.driveReconnectRequired).toBe(true);
    expect(stAuth.pendingOpsCount).toBe(1);

    // Reconnect and verify pending op syncs cleanly into v2 snapshot preserving v1 in previousSnapshots
    mockDrive.setTokenError(null);
    await repo.markConnectionStatus(WS_A, 'ready');
    const postReconnect = await engine2.syncWorkspaceNow({ workspaceId: WS_A, force: true });
    expect(postReconnect.synced).toBe(true);

    const colAfter = await repo.getCollectionSync(WS_A, ADMIN_UID, 'contacts');
    expect(colAfter?.latestSnapshotVersion).toBe(2);
    expect(colAfter?.previousSnapshots).toHaveLength(1);
    expect(colAfter?.previousSnapshots[0]?.filename).toBe('contacts_part_0001.parquet');
  });

  it('enforces Staff isolation, revoked/cross-workspace denials, Admin-only reconcile, and mismatched appProperties fail-closed', async () => {
    await seedStage2Workspace();
    const engine = makeEngine();
    const app = makeTestApp(engine);

    // Create Admin & Staff records
    await request(app)
      .post(`/api/workspaces/${WS_A}/sync/operations`)
      .set('Authorization', 'Bearer admin_a')
      .send({
        operationId: 'op_sec_adm',
        module: 'contacts',
        recordId: 'cnt_sec_adm',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cnt_sec_adm', ownerId: ADMIN_UID, firstName: 'Secret', lastName: 'Admin' },
      });
    await request(app)
      .post(`/api/workspaces/${WS_A}/sync/operations`)
      .set('Authorization', 'Bearer staff_a')
      .send({
        operationId: 'op_sec_stf',
        module: 'contacts',
        recordId: 'cnt_sec_stf',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cnt_sec_stf', ownerId: STAFF_UID, firstName: 'Own', lastName: 'Staff' },
      });

    // Staff triggers drive-sync-now with spoofed body ownerUid -> MUST only sync Staff's own folder
    const staffSync = await request(app)
      .post(`/api/workspaces/${WS_A}/sync/drive-sync-now`)
      .set('Authorization', 'Bearer staff_a')
      .send({ ownerUid: ADMIN_UID });
    expect(staffSync.status).toBe(200);
    expect(staffSync.body.collectionsUpdated).toEqual([`${STAFF_UID}:contacts`]);

    // Staff drive-status must NOT leak Admin's collection metadata
    const staffStatus = await request(app)
      .get(`/api/workspaces/${WS_A}/sync/drive-status`)
      .set('Authorization', 'Bearer staff_a');
    expect(staffStatus.status).toBe(200);
    expect(
      (staffStatus.body.collections as Array<{ ownerUid: string }>).every((c) => c.ownerUid === STAFF_UID)
    ).toBe(true);

    // Staff denied Admin-only reconcile
    const staffReconcile = await request(app)
      .post(`/api/workspaces/${WS_A}/sync/drive-reconcile`)
      .set('Authorization', 'Bearer staff_a')
      .send({ applyMode: 'preview' });
    expect(staffReconcile.status).toBe(403);

    // Revoked user denied
    const revokedStatus = await request(app)
      .get(`/api/workspaces/${WS_A}/sync/drive-status`)
      .set('Authorization', 'Bearer revoked_a');
    expect(revokedStatus.status).toBe(403);

    // Cross-workspace access denied
    const crossWs = await request(app)
      .get(`/api/workspaces/${WS_B}/sync/drive-status`)
      .set('Authorization', 'Bearer admin_a');
    expect(crossWs.status).toBe(403);

    // Controlled reconcile: delete Staff contact from PG -> preview finds it -> fill_missing restores it
    await executor.query(`DELETE FROM sync_records WHERE workspace_id = $1 AND record_id = $2`, [
      WS_A,
      'cnt_sec_stf',
    ]);
    const preview = await request(app)
      .post(`/api/workspaces/${WS_A}/sync/drive-reconcile`)
      .set('Authorization', 'Bearer admin_a')
      .send({ applyMode: 'preview' });
    expect(preview.status).toBe(200);
    expect(preview.body.onlyInDrive).toHaveLength(1);
    expect(preview.body.restoredCount).toBe(0);

    const fill = await request(app)
      .post(`/api/workspaces/${WS_A}/sync/drive-reconcile`)
      .set('Authorization', 'Bearer admin_a')
      .send({ applyMode: 'fill_missing' });
    expect(fill.status).toBe(200);
    expect(fill.body.restoredCount).toBe(1);

    const restoredRec = await syncHub.getRecordByKey(WS_A, 'contacts', 'cnt_sec_stf');
    expect(restoredRec).not.toBeNull();
    expect(restoredRec?.data.firstName).toBe('Own');

    // Mismatched folder appProperties must fail closed rather than writing to wrong folder
    const staffCol = await repo.getCollectionSync(WS_A, STAFF_UID, 'contacts');
    mockDrive.files.get(staffCol!.collectionFolderId!)!.appProperties.veyloUserId = 'someone_else';
    await request(app)
      .post(`/api/workspaces/${WS_A}/sync/operations`)
      .set('Authorization', 'Bearer staff_a')
      .send({
        operationId: 'op_tamper_1',
        module: 'contacts',
        recordId: 'cnt_sec_stf',
        opType: 'update',
        baseRevision: 1,
        payload: { id: 'cnt_sec_stf', ownerId: STAFF_UID, firstName: 'TamperCheck', lastName: 'Staff' },
        changedFields: ['firstName'],
      });
    const tamperRes = await engine.syncWorkspaceNow({
      workspaceId: WS_A,
      force: true,
      restrictToOwnerUid: STAFF_UID,
    });
    expect(tamperRes.synced).toBe(false);
    expect(tamperRes.failedCollections[0]?.error).toMatch(/appProperties check/i);
  });

  it('keeps PostgreSQL clean when a transaction rolls back before commit', async () => {
    await expect(
      executor.transaction(async (tx) => {
        await tx.query(
          `INSERT INTO sync_workspace_state (workspace_id) VALUES ($1) ON CONFLICT DO NOTHING`,
          [WS_A]
        );
        await tx.query(
          `INSERT INTO sync_operations
             (workspace_id, operation_id, idempotency_key, seq_no, actor_uid, actor_name,
              module, record_id, op_type, base_revision, resulting_revision, payload_json,
              changed_fields_json, schema_version, client_created_at, server_received_at)
           VALUES ($1, 'op_rb_1', 'op_rb_1', 1, $2, 'Admin', 'contacts', 'cnt_rb_1',
                   'create', 0, 1, '{}'::jsonb, '[]'::jsonb, 2, NOW(), NOW())`,
          [WS_A, ADMIN_UID]
        );
        throw new Error('Simulated transaction failure');
      })
    ).rejects.toThrow('Simulated transaction failure');

    const ops = await executor.query(
      `SELECT COUNT(*) AS cnt FROM sync_operations WHERE workspace_id = $1 AND operation_id = 'op_rb_1'`,
      [WS_A]
    );
    expect(Number((ops.rows[0] as { cnt: string }).cnt)).toBe(0);
  });
});
