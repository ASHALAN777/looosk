import { PGlite } from '@electric-sql/pglite';
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DRIVE_FOLDER_MIME } from '../../src/lib/driveFolderRegistry.ts';
import {
  createDriveIdentityRegistry,
  createInMemoryDriveIdentityFirestore,
} from '../../src/lib/driveIdentityRegistry.ts';
import { writeParquetTable, type ParquetColumnSchema } from '../../src/lib/parquetCodec.ts';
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
import { createCloudArchiveEngine } from '../../src/lib/cloudArchiveEngine.ts';
import { createSyncApiRouter, type VerifiedSyncCaller } from '../../src/lib/syncApiRouter.ts';
import { WorkspaceSyncController } from '../../src/lib/syncClient.ts';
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

function sha256Hex(buf: Uint8Array | Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const TEST_PARQUET_SCHEMA: ParquetColumnSchema[] = [
  { name: 'record_id', type: 'UTF8', nullable: false },
  { name: 'workspace_id', type: 'UTF8', nullable: false },
  { name: 'owner_uid', type: 'UTF8', nullable: true },
  { name: 'module', type: 'UTF8', nullable: false },
  { name: 'revision', type: 'INT64', nullable: false },
  { name: 'last_seq_no', type: 'INT64', nullable: false },
  { name: 'is_deleted', type: 'BOOLEAN', nullable: false },
  { name: 'updated_at', type: 'UTF8', nullable: false },
  { name: 'deleted_at', type: 'UTF8', nullable: true },
  { name: 'data_json', type: 'UTF8', nullable: false },
];

function createInMemoryGoogleDrive() {
  let seq = 1;
  const files = new Map<string, MockDriveFile>();
  let failStatus: number | null = null;
  let tokenError: string | null = null;
  const accessedFileIds: string[] = [];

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

  const seedFile = (params: {
    id?: string;
    name: string;
    mimeType: string;
    parents: string[];
    appProperties: Record<string, string>;
    bytes: Buffer;
  }) => {
    const id = params.id ?? `drv_file_${seq++}`;
    files.set(id, {
      id,
      name: params.name,
      mimeType: params.mimeType,
      parents: params.parents,
      appProperties: { ...params.appProperties },
      trashed: false,
      bytes: Buffer.from(params.bytes),
    });
    return id;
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

    if (url.startsWith('https://www.googleapis.com/drive/v3/files?') && method === 'GET') {
      const parsed = new URL(url);
      const q = parsed.searchParams.get('q') || '';
      const matches = Array.from(files.values()).filter((f) => {
        if (q.includes('trashed = false') && f.trashed) return false;
        if (q.includes(`mimeType = '${DRIVE_FOLDER_MIME}'`) && f.mimeType !== DRIVE_FOLDER_MIME) {
          return false;
        }
        if (q.includes(`mimeType != '${DRIVE_FOLDER_MIME}'`) && f.mimeType === DRIVE_FOLDER_MIME) {
          return false;
        }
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

    const downloadMatch = url.match(
      /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)\?alt=media$/
    );
    if (downloadMatch && method === 'GET') {
      const id = decodeURIComponent(downloadMatch[1]!);
      accessedFileIds.push(id);
      const f = files.get(id);
      if (!f || f.trashed) return new Response('Not found', { status: 404 });
      return new Response(new Uint8Array(f.bytes), {
        status: 200,
        headers: { 'Content-Type': f.mimeType },
      });
    }

    const metaMatch = url.match(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)/);
    if (metaMatch && method === 'GET' && !url.includes('/upload/')) {
      const id = decodeURIComponent(metaMatch[1]!);
      accessedFileIds.push(id);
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

    if (
      url.startsWith('https://www.googleapis.com/drive/v3/files') &&
      method === 'POST' &&
      !url.includes('/upload/')
    ) {
      const body = JSON.parse(String(init?.body || '{}')) as {
        name: string;
        mimeType: string;
        parents: string[];
        appProperties: Record<string, string>;
      };
      const id = `drv_fld_${seq++}`;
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

    if (
      url.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart') &&
      method === 'POST'
    ) {
      const contentType = String(
        (init?.headers as Record<string, string> | undefined)?.['Content-Type'] || ''
      );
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
    seedFile,
    accessedFileIds,
    setFailStatus: (s: number | null) => {
      failStatus = s;
    },
    setTokenError: (e: string | null) => {
      tokenError = e;
    },
    getTokenError: () => tokenError,
    reset: () => {
      files.clear();
      accessedFileIds.length = 0;
      seq = 1;
      failStatus = null;
      tokenError = null;
    },
  };
}

describe('Google Drive Non-Destructive Pull Recovery & Reconciliation', () => {
  let pg: PGlite;
  let executor: PostgresExecutor;
  let syncHub: PostgresSyncHub;
  let repo: WorkspaceDriveRepository;
  const mockDrive = createInMemoryGoogleDrive();
  let firestoreDb = createInMemoryDriveIdentityFirestore();
  let identityRegistry = createDriveIdentityRegistry(() => firestoreDb);
  let clockMs = Date.parse('2026-12-30T15:00:00.000Z');

  const WS_A = 'ws_pull_recovery';
  const WS_B = 'ws_pull_other';
  const ADMIN_UID = 'uid_admin_pull';
  const STAFF_1_UID = 'uid_staff_one';
  const STAFF_2_UID = 'uid_staff_two';

  const makeEngine = (extra?: {
    redisLock?: Parameters<typeof createStage2DriveSyncEngine>[0]['redisLock'];
    loadStage1ArchiveSnapshot?: Parameters<typeof createStage2DriveSyncEngine>[0]['loadStage1ArchiveSnapshot'];
    withIdentityRegistry?: boolean;
  }) =>
    createStage2DriveSyncEngine({
      executor,
      repository: repo,
      syncHub,
      getAccessToken: async () => {
        const err = mockDrive.getTokenError();
        if (err) throw new Error(err);
        return { accessToken: 'mock-valid-pull-token', email: 'admin@pull.test' };
      },
      fetchImpl: mockDrive.fetchImpl,
      nowMs: () => clockMs,
      redisLock: extra?.redisLock,
      loadStage1ArchiveSnapshot: extra?.loadStage1ArchiveSnapshot,
      identityRegistry: extra?.withIdentityRegistry === false ? undefined : identityRegistry,
    });

  const makeTestApp = (engine: ReturnType<typeof makeEngine>) => {
    const app = express();
    app.use(express.json());
    const sseBroker = createSyncSseBroker();
    const archiveEngine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: {
        resolveActiveCloudConnection: async () => null,
        resolveLegacyStage1Transport: async () => null,
        uploadBinaryBuffer: async () => ({ fileId: '', webViewLink: null }),
        downloadBinaryBuffer: async () => null,
      },
      sseBroker,
      nowMs: () => clockMs,
    });
    const callers: Record<string, VerifiedSyncCaller> = {
      admin_tok: {
        caller: { uid: ADMIN_UID, email: 'admin@pull.test', displayName: 'Alice Admin' },
        idToken: 'admin_tok',
        teamCaller: {
          uid: ADMIN_UID,
          email: 'admin@pull.test',
          displayName: 'Alice Admin',
          role: 'company_admin',
          companyId: WS_A,
        },
      },
      staff1_tok: {
        caller: { uid: STAFF_1_UID, email: 'staff1@pull.test', displayName: 'Sam Staff' },
        idToken: 'staff1_tok',
        teamCaller: {
          uid: STAFF_1_UID,
          email: 'staff1@pull.test',
          displayName: 'Sam Staff',
          role: 'company_staff',
          companyId: WS_A,
        },
      },
      other_ws_tok: {
        caller: { uid: 'uid_outsider', email: 'outsider@other.test', displayName: 'Outsider' },
        idToken: 'other_ws_tok',
        teamCaller: {
          uid: 'uid_outsider',
          email: 'outsider@other.test',
          displayName: 'Outsider',
          role: 'company_admin',
          companyId: WS_B,
        },
      },
    };

    app.use(
      createSyncApiRouter({
        syncHub,
        sseBroker,
        archiveEngine,
        stage2DriveSyncEngine: engine,
        postgresConfigured: true,
        postgresConfigError: null,
        enforcePaidPass: false,
        isValidWorkspaceId: (id) => /^[a-zA-Z0-9_-]{3,80}$/.test(id),
        verifyWorkspaceCaller: async (req, res, wsId, opts) => {
          const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
          const caller = callers[token];
          if (!caller) {
            res.status(401).json({ error: 'Unauthorized' });
            return null;
          }
          if (caller.teamCaller.companyId !== wsId) {
            res.status(403).json({ error: 'Forbidden workspace.' });
            return null;
          }
          if (opts?.requireCompanyAdmin && caller.teamCaller.role !== 'company_admin') {
            res.status(403).json({ error: 'Company Admin required.' });
            return null;
          }
          return caller;
        },
        getEffectivePermissions: async (wsId, caller) =>
          ({
            workspaceId: wsId,
            uid: caller.uid,
            isAdmin: caller.role === 'company_admin',
            permissions: new Set([
              'create_leads',
              'create_contacts',
              'create_companies',
              'manage_deals',
              'manage_sales_pipeline',
            ]),
          }) as never,
      })
    );
    return { app, sseBroker };
  };

  const seedStage2Hierarchy = async () => {
    mockDrive.seedFolder({
      id: 'fld_global_root',
      name: 'Veylo CRM',
      parentId: 'root',
      appProperties: { veyloNodeKey: 'global_root' },
    });
    mockDrive.seedFolder({
      id: 'fld_ws_root',
      name: `Workspace_${WS_A}`,
      parentId: 'fld_global_root',
      appProperties: { veyloWorkspaceId: WS_A, veyloNodeKey: 'workspace_root' },
    });
    mockDrive.seedFolder({
      id: 'fld_members',
      name: 'Members',
      parentId: 'fld_ws_root',
      appProperties: { veyloWorkspaceId: WS_A, veyloNodeKey: 'members_root' },
    });
    mockDrive.seedFolder({
      id: 'fld_shared',
      name: 'WorkspaceShared',
      parentId: 'fld_ws_root',
      appProperties: { veyloWorkspaceId: WS_A, veyloNodeKey: 'shared_root' },
    });
    mockDrive.seedFolder({
      id: 'fld_admin_root',
      name: `Admin_${ADMIN_UID}`,
      parentId: 'fld_members',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: ADMIN_UID, veyloNodeKey: `member:${ADMIN_UID}` },
    });
    mockDrive.seedFolder({
      id: 'fld_admin_crm',
      name: 'CRM',
      parentId: 'fld_admin_root',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: ADMIN_UID, veyloNodeKey: `member:${ADMIN_UID}:crm` },
    });
    mockDrive.seedFolder({
      id: 'fld_staff1_root',
      name: `Staff_${STAFF_1_UID}`,
      parentId: 'fld_members',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: STAFF_1_UID, veyloNodeKey: `member:${STAFF_1_UID}` },
    });
    mockDrive.seedFolder({
      id: 'fld_staff1_crm',
      name: 'CRM',
      parentId: 'fld_staff1_root',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: STAFF_1_UID, veyloNodeKey: `member:${STAFF_1_UID}:crm` },
    });
    mockDrive.seedFolder({
      id: 'fld_staff2_root',
      name: `Staff_${STAFF_2_UID}`,
      parentId: 'fld_members',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: STAFF_2_UID, veyloNodeKey: `member:${STAFF_2_UID}` },
    });
    mockDrive.seedFolder({
      id: 'fld_staff2_crm',
      name: 'CRM',
      parentId: 'fld_staff2_root',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: STAFF_2_UID, veyloNodeKey: `member:${STAFF_2_UID}:crm` },
    });

    await repo.upsertConnection({
      workspaceId: WS_A,
      connectedByUserId: ADMIN_UID,
      googleAccountId: 'admin@pull.test',
      rootFolderId: 'fld_global_root',
      workspaceRootFolderId: 'fld_ws_root',
      membersFolderId: 'fld_members',
      encryptedRefreshTokenReference: `ws:${WS_A}:google-drive`,
      connectionStatus: 'ready',
      verifiedAt: new Date(clockMs).toISOString(),
    });
    await repo.upsertSharedFolders({
      workspaceId: WS_A,
      sharedRootFolderId: 'fld_shared',
      sharedFilesFolderId: 'fld_shared_files',
      sharedDocumentsFolderId: 'fld_shared_docs',
      verifiedAt: new Date(clockMs).toISOString(),
    });

    for (const m of [
      { uid: ADMIN_UID, role: 'company_admin' as const, root: 'fld_admin_root', crm: 'fld_admin_crm' },
      { uid: STAFF_1_UID, role: 'company_staff' as const, root: 'fld_staff1_root', crm: 'fld_staff1_crm' },
      { uid: STAFF_2_UID, role: 'company_staff' as const, root: 'fld_staff2_root', crm: 'fld_staff2_crm' },
    ]) {
      await repo.upsertMemberFolder({
        workspaceId: WS_A,
        userId: m.uid,
        memberRole: m.role,
        memberRootFolderId: m.root,
        crmFolderId: m.crm,
        attachmentsFolderId: `${m.root}_att`,
        exportsFolderId: `${m.root}_exp`,
        importsFolderId: `${m.root}_imp`,
        documentsFolderId: `${m.root}_doc`,
        provisionStatus: 'completed',
        verifiedAt: new Date(clockMs).toISOString(),
      });
      await identityRegistry.recordUserDriveIdentity({
        firebaseUid: m.uid,
        workspaceId: WS_A,
        driveFolderId: m.root,
        allowReplace: true,
      });
    }

    await identityRegistry.recordWorkspaceDriveIdentity({
      workspaceId: WS_A,
      rootFolderId: 'fld_global_root',
      workspaceFolderId: 'fld_ws_root',
      membersFolderId: 'fld_members',
      sharedFolderId: 'fld_shared',
      driveConnectionStatus: 'ready',
      driveAccountEmail: 'admin@pull.test',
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
    firestoreDb = createInMemoryDriveIdentityFirestore();
    identityRegistry = createDriveIdentityRegistry(() => firestoreDb);
    clockMs = Date.parse('2026-12-30T15:00:00.000Z');
    await executor.query(`DELETE FROM drive_pull_audits`);
    await executor.query(`DELETE FROM workspace_drive_collection_sync`);
    await executor.query(`DELETE FROM workspace_drive_files`);
    await executor.query(`DELETE FROM workspace_shared_drive_folders`);
    await executor.query(`DELETE FROM workspace_member_drive_folders`);
    await executor.query(`DELETE FROM workspace_drive_connections`);
    await executor.query(`DELETE FROM sync_conflicts`);
    await executor.query(`DELETE FROM sync_operations`);
    await executor.query(`DELETE FROM sync_records`);
    await executor.query(`DELETE FROM sync_workspace_state`);
  });

  it('applies migration 008 (drive_pull_audits) alongside all required sync tables', async () => {
    const status = await getPostgresMigrationStatus(executor);
    expect(status.currentVersion).toBeGreaterThanOrEqual(8);
    expect(status.upToDate).toBe(true);
    expect(status.requiredTablesPresent).toBe(true);
    expect(status.missingTables).toHaveLength(0);
    expect(REQUIRED_SYNC_TABLES).toContain('drive_pull_audits');
  });

  it('recovers missing Stage 2 contacts, companies, and deals from Google Drive Parquet+JSONL for Company Admin while preserving record IDs and original owners', async () => {
    await seedStage2Hierarchy();
    const engine = makeEngine();

    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_seed_c_admin',
      idempotencyKey: 'op_seed_c_admin',
      module: 'contacts',
      recordId: 'con_hist_admin_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_hist_admin_1', firstName: 'Clara', lastName: 'Oswald', email: 'clara@tardis.io', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Alice Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_seed_c_staff',
      idempotencyKey: 'op_seed_c_staff',
      module: 'contacts',
      recordId: 'con_hist_staff_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_hist_staff_1', firstName: 'Sam', lastName: 'Wilson', email: 'sam@shield.io', ownerId: STAFF_1_UID },
      actorUid: STAFF_1_UID,
      actorName: 'Sam Staff',
    });
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_seed_deal_1',
      idempotencyKey: 'op_seed_deal_1',
      module: 'deals',
      recordId: 'deal_hist_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_hist_1', title: 'Enterprise Renewal', value: 48000, stage: 'Negotiation', ownerId: STAFF_1_UID },
      actorUid: STAFF_1_UID,
      actorName: 'Sam Staff',
    });

    const syncRes = await engine.syncWorkspaceNow({ workspaceId: WS_A });
    expect(syncRes.synced).toBe(true);
    expect(syncRes.syncedOpsCount).toBe(3);

    // Simulate historical PG data loss (e.g., Stage 1 purge or fresh PG cluster) AND clear collection_sync to force canonical folder traversal
    await executor.query(
      `DELETE FROM sync_records WHERE workspace_id = $1`,
      [WS_A]
    );
    await executor.query(
      `DELETE FROM sync_operations WHERE workspace_id = $1`,
      [WS_A]
    );
    await executor.query(
      `DELETE FROM workspace_drive_collection_sync WHERE workspace_id = $1`,
      [WS_A]
    );

    const beforeCount = await executor.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM sync_records WHERE workspace_id = $1`,
      [WS_A]
    );
    expect(Number(beforeCount.rows[0]?.cnt)).toBe(0);

    const pullRes = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });

    expect(pullRes.errorCode).toBeUndefined();
    expect(pullRes.errors).toHaveLength(0);
    expect(pullRes.restoredCount).toBe(3);
    expect(pullRes.scope).toBe('workspace');

    const restoredContacts = await executor.query<{ record_id: string; owner_uid: string; data_json: Record<string, unknown> }>(
      `SELECT record_id, owner_uid, data_json FROM sync_records WHERE workspace_id = $1 AND module = 'contacts' ORDER BY record_id`,
      [WS_A]
    );
    expect(restoredContacts.rows.map((r) => [r.record_id, r.owner_uid])).toEqual([
      ['con_hist_admin_1', ADMIN_UID],
      ['con_hist_staff_1', STAFF_1_UID],
    ]);

    const restoredDeals = await executor.query<{ record_id: string; owner_uid: string; data_json: Record<string, unknown> }>(
      `SELECT record_id, owner_uid, data_json FROM sync_records WHERE workspace_id = $1 AND module = 'deals'`,
      [WS_A]
    );
    expect(restoredDeals.rows).toHaveLength(1);
    expect(restoredDeals.rows[0]?.record_id).toBe('deal_hist_1');
    expect(restoredDeals.rows[0]?.owner_uid).toBe(STAFF_1_UID);
    expect(restoredDeals.rows[0]?.data_json.value).toBe(48000);

    // Durable drive_pull_audits row recorded
    const auditRes = await executor.query<{ status: string; restored_count: number; actor_role: string }>(
      `SELECT status, restored_count, actor_role FROM drive_pull_audits WHERE pull_id = $1`,
      [pullRes.pullId]
    );
    expect(auditRes.rows[0]).toEqual({
      status: 'completed',
      restored_count: 3,
      actor_role: 'company_admin',
    });

    // Repeat pull is completely idempotent
    const secondPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(secondPull.restoredCount).toBe(0);
    expect(secondPull.skippedIdenticalCount).toBe(3);
    expect(secondPull.upToDate).toBe(true);
  });

  it('enforces Company Staff strict isolation (own folder + permitted WorkspaceShared only; blocks sibling member & admin-only folders)', async () => {
    await seedStage2Hierarchy();
    const engine = makeEngine();

    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_s1_own',
      idempotencyKey: 'op_s1_own',
      module: 'contacts',
      recordId: 'con_staff1_priv',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_staff1_priv', firstName: 'StaffOne', email: 's1@test.io', ownerId: STAFF_1_UID },
      actorUid: STAFF_1_UID,
      actorName: 'Staff One',
    });
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_s2_priv',
      idempotencyKey: 'op_s2_priv',
      module: 'contacts',
      recordId: 'con_staff2_secret',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_staff2_secret', firstName: 'TopSecret', email: 'secret@staff2.io', ownerId: STAFF_2_UID },
      actorUid: STAFF_2_UID,
      actorName: 'Staff Two',
    });
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_adm_role',
      idempotencyKey: 'op_adm_role',
      module: 'customRoles',
      recordId: 'role_admin_only',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'role_admin_only', name: 'Finance Controller', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Alice Admin',
    });

    const syncRes = await engine.syncWorkspaceNow({ workspaceId: WS_A });
    expect(syncRes.synced).toBe(true);

    // Seed an authorized WorkspaceShared collection manifest + Parquet snapshot
    mockDrive.seedFolder({
      id: 'fld_shared_notes',
      name: 'shared_notes',
      parentId: 'fld_shared',
      appProperties: { veyloWorkspaceId: WS_A, veyloNodeKey: 'shared:notes' },
    });
    const sharedParquet = writeParquetTable({
      schema: TEST_PARQUET_SCHEMA,
      rows: [
        {
          record_id: 'note_shared_1',
          workspace_id: WS_A,
          module: 'notes',
          owner_uid: ADMIN_UID,
          revision: 1,
          last_seq_no: 50,
          is_deleted: false,
          deleted_at: null,
          updated_at: '2026-12-30T15:05:00.000Z',
          data_json: JSON.stringify({ id: 'note_shared_1', title: 'Shared Handbook Note', ownerId: ADMIN_UID }),
        },
      ],
    }).bytes;
    const sharedSnapId = mockDrive.seedFile({
      name: 'shared_notes_v1.parquet',
      mimeType: 'application/vnd.apache.parquet',
      parents: ['fld_shared_notes'],
      appProperties: { veyloWorkspaceId: WS_A, veyloShared: 'true' },
      bytes: sharedParquet,
    });
    const sharedManifestBody = {
      schemaVersion: 2,
      workspaceId: WS_A,
      ownerUid: ADMIN_UID,
      collection: 'notes',
      parquetCodec: 'ZSTD' as const,
      lastSyncedSeqNo: 50,
      totalRowCount: 1,
      activeRowCount: 1,
      deletedRowCount: 0,
      generatedAt: '2026-12-30T15:05:00.000Z',
      schemaFile: { driveFileId: '', name: 'schema.json', sha256Checksum: '' },
      latestSnapshot: {
        driveFileId: sharedSnapId,
        name: 'shared_notes_v1.parquet',
        revision: 1,
        sha256Checksum: sha256Hex(sharedParquet),
        byteLength: sharedParquet.byteLength,
      },
      journal: {
        driveFileId: '',
        name: 'changes.jsonl',
        lineCount: 0,
        lastSeqNo: 50,
        sha256Checksum: '',
      },
    };
    const sharedManifestBytes = Buffer.from(
      JSON.stringify({
        ...sharedManifestBody,
        manifestChecksum: sha256Hex(JSON.stringify(sharedManifestBody)),
      }),
      'utf8'
    );
    const sharedManifestId = mockDrive.seedFile({
      name: 'manifest.json',
      mimeType: 'application/json',
      parents: ['fld_shared_notes'],
      appProperties: { veyloWorkspaceId: WS_A, veyloShared: 'true' },
      bytes: sharedManifestBytes,
    });
    await repo.registerDriveFile({
      workspaceId: WS_A,
      ownerUid: ADMIN_UID,
      parentFolderId: 'fld_shared_notes',
      subfolderKind: 'shared_files',
      driveFileId: sharedManifestId,
      originalFilename: 'manifest.json',
      contentType: 'application/json',
      sizeBytes: sharedManifestBytes.byteLength,
      sha256Checksum: sha256Hex(sharedManifestBytes),
      revision: 1,
      sourceCategory: 'crm_manifest_notes',
      isShared: true,
    });

    const staff2ManifestFileId = (await repo.getCollectionSync(WS_A, STAFF_2_UID, 'contacts'))
      ?.manifestFileId;

    // Wipe PG CRM records
    await executor.query(`DELETE FROM sync_records WHERE workspace_id = $1`, [WS_A]);
    mockDrive.accessedFileIds.length = 0;

    const staffPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: STAFF_1_UID,
      actorRole: 'company_staff',
      applyMode: 'apply',
    });

    expect(staffPull.scope).toBe('member_and_shared');
    expect(staffPull.restoredCount).toBe(2); // own con_staff1_priv + shared note_shared_1
    expect(staffPull.errors).toHaveLength(0);

    // Must never access Staff 2's Drive files!
    expect(mockDrive.accessedFileIds).not.toContain(staff2ManifestFileId);

    const inPg = await executor.query<{ module: string; record_id: string }>(
      `SELECT module, record_id FROM sync_records WHERE workspace_id = $1 ORDER BY record_id`,
      [WS_A]
    );
    expect(inPg.rows).toEqual([
      { module: 'contacts', record_id: 'con_staff1_priv' },
      { module: 'notes', record_id: 'note_shared_1' },
    ]);
  });

  it('replays Parquet snapshot + incremental changes.jsonl in seqNo order without resurrecting deleted records', async () => {
    await seedStage2Hierarchy();
    const engine = makeEngine();

    // Manually seed a Stage 2 collection where Parquet only has seq 1 (v1), and changes.jsonl has seq 2..4!
    mockDrive.seedFolder({
      id: 'fld_c_col',
      name: 'contacts',
      parentId: 'fld_admin_crm',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: ADMIN_UID, veyloNodeKey: `member:${ADMIN_UID}:crm:contacts` },
    });
    mockDrive.seedFolder({
      id: 'fld_c_snaps',
      name: 'snapshots',
      parentId: 'fld_c_col',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: ADMIN_UID },
    });
    mockDrive.seedFolder({
      id: 'fld_c_journal',
      name: 'journal',
      parentId: 'fld_c_col',
      appProperties: { veyloWorkspaceId: WS_A, veyloUserId: ADMIN_UID },
    });

    const snapParquet = writeParquetTable({
      schema: TEST_PARQUET_SCHEMA,
      rows: [
        {
          record_id: 'con_j_1',
          workspace_id: WS_A,
          module: 'contacts',
          owner_uid: ADMIN_UID,
          revision: 1,
          last_seq_no: 1,
          is_deleted: false,
          deleted_at: null,
          updated_at: '2026-12-30T10:00:00.000Z',
          data_json: JSON.stringify({ id: 'con_j_1', firstName: 'OldName', email: 'old@j.test', ownerId: ADMIN_UID }),
        },
        {
          record_id: 'con_j_del',
          workspace_id: WS_A,
          module: 'contacts',
          owner_uid: ADMIN_UID,
          revision: 1,
          last_seq_no: 2,
          is_deleted: false,
          deleted_at: null,
          updated_at: '2026-12-30T10:01:00.000Z',
          data_json: JSON.stringify({ id: 'con_j_del', firstName: 'ToDelete', ownerId: ADMIN_UID }),
        },
      ],
    }).bytes;
    const snapId = mockDrive.seedFile({
      name: 'contacts_v1.parquet',
      mimeType: 'application/vnd.apache.parquet',
      parents: ['fld_c_snaps'],
      appProperties: { veyloWorkspaceId: WS_A, veyloOwnerUid: ADMIN_UID },
      bytes: snapParquet,
    });

    // Out-of-order lines intentionally testing seqNo ASC sorting + delete + new create
    const journalLines = [
      JSON.stringify({
        seqNo: 4,
        opType: 'delete',
        recordId: 'con_j_del',
        resultingRevision: 2,
        actorUid: ADMIN_UID,
        timestamp: '2026-12-30T10:05:00.000Z',
        payload: { id: 'con_j_del', deletedAt: '2026-12-30T10:05:00.000Z' },
      }),
      JSON.stringify({
        seqNo: 3,
        opType: 'update',
        recordId: 'con_j_1',
        resultingRevision: 2,
        actorUid: ADMIN_UID,
        timestamp: '2026-12-30T10:03:00.000Z',
        payload: { firstName: 'UpdatedFromJournal' },
      }),
      JSON.stringify({
        seqNo: 5,
        opType: 'create',
        recordId: 'con_j_new',
        resultingRevision: 1,
        actorUid: STAFF_1_UID,
        timestamp: '2026-12-30T10:06:00.000Z',
        payload: { id: 'con_j_new', firstName: 'JournalOnlyLead', ownerId: STAFF_1_UID },
      }),
    ].join('\n');
    const journalBytes = Buffer.from(`${journalLines}\n`, 'utf8');
    const journalId = mockDrive.seedFile({
      name: 'changes.jsonl',
      mimeType: 'application/x-ndjson',
      parents: ['fld_c_journal'],
      appProperties: { veyloWorkspaceId: WS_A, veyloOwnerUid: ADMIN_UID },
      bytes: journalBytes,
    });

    const manifestBody: Omit<Stage2CollectionManifest, 'manifestChecksum'> = {
      manifestVersion: 2,
      app: 'Veylo CRM',
      workspaceId: WS_A,
      ownerUid: ADMIN_UID,
      collection: 'contacts',
      schemaVersion: 2,
      format: 'parquet',
      compressionCodec: 'ZSTD',
      schemaFile: { driveFileId: '', filename: 'schema.json', sha256Checksum: '' },
      latestSnapshot: {
        version: 1,
        filename: 'contacts_v1.parquet',
        driveFileId: snapId,
        sha256Checksum: sha256Hex(snapParquet),
        sizeBytes: snapParquet.byteLength,
        recordCount: 2,
        watermarkSeq: 2,
        codec: 'ZSTD',
        verifiedAt: '2026-12-30T10:01:00.000Z',
      },
      previousSnapshots: [],
      journal: {
        driveFileId: journalId,
        filename: 'changes.jsonl',
        entryCount: 3,
        lastSeqNo: 5,
        sha256Checksum: sha256Hex(journalBytes),
      },
      updatedAt: '2026-12-30T10:06:00.000Z',
    };
    const manifestBytes = Buffer.from(
      JSON.stringify({
        ...manifestBody,
        manifestChecksum: sha256Hex(JSON.stringify(manifestBody)),
      }),
      'utf8'
    );
    const manifestId = mockDrive.seedFile({
      name: 'manifest.json',
      mimeType: 'application/json',
      parents: ['fld_c_col'],
      appProperties: {
        veyloWorkspaceId: WS_A,
        veyloOwnerUid: ADMIN_UID,
        veyloArtifact: 'manifest:contacts',
      },
      bytes: manifestBytes,
    });

    await repo.upsertCollectionSync({
      workspaceId: WS_A,
      ownerUid: ADMIN_UID,
      collectionName: 'contacts',
      collectionFolderId: 'fld_c_col',
      snapshotsFolderId: 'fld_c_snaps',
      journalFolderId: 'fld_c_journal',
      manifestFileId: manifestId,
      lastSyncedSeq: 5,
      latestRecordCount: 3,
      syncStatus: 'synced',
      lastVerifiedAt: '2026-12-30T10:06:00.000Z',
    });

    const res = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });

    expect(res.restoredCount).toBe(2); // con_j_1 + con_j_new
    expect(res.tombstonesPreservedCount).toBe(1); // con_j_del kept deleted

    const pgRows = await executor.query<{
      record_id: string;
      owner_uid: string;
      current_revision: number;
      is_deleted: boolean;
      data_json: Record<string, unknown>;
    }>(
      `SELECT record_id, owner_uid, current_revision, is_deleted, data_json FROM sync_records WHERE workspace_id = $1 ORDER BY record_id`,
      [WS_A]
    );
    const byId = new Map(pgRows.rows.map((r) => [r.record_id, r]));
    expect(byId.get('con_j_1')?.data_json.firstName).toBe('UpdatedFromJournal');
    expect(byId.get('con_j_1')?.current_revision).toBe(2);
    expect(byId.get('con_j_1')?.is_deleted).toBe(false);
    expect(byId.get('con_j_new')?.owner_uid).toBe(STAFF_1_UID);
    expect(byId.get('con_j_del')?.is_deleted).toBe(true);
  });

  it('supports Stage 1 verified archive fallback recovery for Admin only and preserves Stage 1 tombstones', async () => {
    await seedStage2Hierarchy();
    const engine = makeEngine({
      loadStage1ArchiveSnapshot: async () => ({
        source: 'stage1_archive',
        manifestVersion: 7,
        watermarkSeq: 42,
        snapshot: {
          contacts: [
            { id: 'con_s1_legacy', firstName: 'Legacy', lastName: 'Customer', ownerId: ADMIN_UID },
          ],
          companies: [
            { id: 'comp_s1_legacy', name: 'Old Stage1 Corp', ownerId: ADMIN_UID },
          ],
        },
        tombstones: [
          {
            module: 'contacts',
            recordId: 'con_s1_deleted',
            deletedAt: '2026-11-01T00:00:00.000Z',
            revision: 3,
            seqNo: 40,
          },
        ],
      }),
    });

    // Staff pull must NOT invoke admin-only Stage 1 workspace fallback
    const staffPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: STAFF_1_UID,
      actorRole: 'company_staff',
      applyMode: 'apply',
    });
    expect(staffPull.stage1FallbackUsed).toBe(false);
    expect(staffPull.restoredCount).toBe(0);

    // Admin pull recovers Stage 1 archive items cleanly
    const adminPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(adminPull.stage1FallbackUsed).toBe(true);
    expect(adminPull.restoredCount).toBe(2);
    expect(adminPull.tombstonesPreservedCount).toBe(1);

    const recRows = await executor.query<{ record_id: string; is_deleted: boolean }>(
      `SELECT record_id, is_deleted FROM sync_records WHERE workspace_id = $1 ORDER BY record_id`,
      [WS_A]
    );
    expect(recRows.rows).toEqual([
      { record_id: 'comp_s1_legacy', is_deleted: false },
      { record_id: 'con_s1_deleted', is_deleted: true },
      { record_id: 'con_s1_legacy', is_deleted: false },
    ]);
  });

  it('preserves newer PostgreSQL edits, protects PG tombstones, and flags diverging Drive changes as open conflicts without overwriting PG', async () => {
    await seedStage2Hierarchy();
    const engine = makeEngine();

    // Commit initial versions and sync to Drive
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_c_newer_pg',
      idempotencyKey: 'op_c_newer_pg',
      module: 'contacts',
      recordId: 'con_newer_pg',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_newer_pg', firstName: 'DriveOlder', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_c_diverge',
      idempotencyKey: 'op_c_diverge',
      module: 'contacts',
      recordId: 'con_diverge',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_diverge', firstName: 'DriveModified', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_c_tombstone',
      idempotencyKey: 'op_c_tombstone',
      module: 'contacts',
      recordId: 'con_tombstone',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_tombstone', firstName: 'AliveOnDrive', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    expect((await engine.syncWorkspaceNow({ workspaceId: WS_A })).synced).toBe(true);

    // Mutate PostgreSQL afterward (without re-syncing to Drive!):
    // 1. con_newer_pg is rev 2 in PG (> Drive rev 1)
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_c_newer_pg_2',
      idempotencyKey: 'op_c_newer_pg_2',
      module: 'contacts',
      recordId: 'con_newer_pg',
      opType: 'update',
      baseRevision: 1,
      payload: { firstName: 'PostgresNewer' },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    // 2. con_diverge has same rev 1 in PG as Drive, but diverging payload!
    await executor.query(
      `UPDATE sync_records SET data_json = $1 WHERE workspace_id = $2 AND module = 'contacts' AND record_id = 'con_diverge'`,
      [JSON.stringify({ id: 'con_diverge', firstName: 'PostgresLocalEdit', ownerId: ADMIN_UID }), WS_A]
    );
    // 3. con_tombstone was soft-deleted in PG (rev 2, is_deleted = true)
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_c_tombstone_del',
      idempotencyKey: 'op_c_tombstone_del',
      module: 'contacts',
      recordId: 'con_tombstone',
      opType: 'delete',
      baseRevision: 1,
      payload: { deletedAt: '2026-12-30T15:10:00.000Z' },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });

    const pullRes = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });

    expect(pullRes.preservedPostgresCount).toBe(2); // con_newer_pg + con_tombstone
    expect(pullRes.tombstonesPreservedCount).toBe(1);
    expect(pullRes.conflictCount).toBe(1); // con_diverge

    // Verify PG records were NOT overwritten
    const pgAfter = await executor.query<{
      record_id: string;
      is_deleted: boolean;
      data_json: Record<string, unknown>;
    }>(
      `SELECT record_id, is_deleted, data_json FROM sync_records WHERE workspace_id = $1 AND module = 'contacts' ORDER BY record_id`,
      [WS_A]
    );
    const map = new Map(pgAfter.rows.map((r) => [r.record_id, r]));
    expect(map.get('con_newer_pg')?.data_json.firstName).toBe('PostgresNewer');
    expect(map.get('con_diverge')?.data_json.firstName).toBe('PostgresLocalEdit');
    expect(map.get('con_tombstone')?.is_deleted).toBe(true);

    // Open conflict persisted in sync_conflicts (idempotent on repeated pull!)
    const conflicts = await syncHub.listOpenConflicts(WS_A);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.recordId).toBe('con_diverge');
    expect((conflicts[0]?.localData as Record<string, unknown>).firstName).toBe('DriveModified');
    expect((conflicts[0]?.remoteData as Record<string, unknown>).firstName).toBe('PostgresLocalEdit');
  });

  it('rejects corrupt SHA-256 artifacts, wrong-workspace appProperties, and Firestore identity mismatches cleanly without corrupting PG', async () => {
    await seedStage2Hierarchy();
    const engine = makeEngine();

    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_integrity_1',
      idempotencyKey: 'op_integrity_1',
      module: 'contacts',
      recordId: 'con_integrity',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_integrity', firstName: 'OriginalValid', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    expect((await engine.syncWorkspaceNow({ workspaceId: WS_A })).synced).toBe(true);
    await executor.query(`DELETE FROM sync_records WHERE workspace_id = $1`, [WS_A]);

    // 1. Corrupt Parquet bytes on Drive (fails SHA-256 verification)
    const colSync = await repo.getCollectionSync(WS_A, ADMIN_UID, 'contacts');
    const manifestNode = mockDrive.files.get(colSync!.manifestFileId!)!;
    const manifestObj = JSON.parse(manifestNode.bytes.toString('utf8')) as Stage2CollectionManifest;
    const snapNode = mockDrive.files.get(manifestObj.latestSnapshot.driveFileId)!;
    const originalSnapBytes = Buffer.from(snapNode.bytes);
    snapNode.bytes = Buffer.from('corrupt-bytes');

    const badChecksumPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(badChecksumPull.restoredCount).toBe(0);
    expect(badChecksumPull.errors.length).toBeGreaterThan(0);
    expect(badChecksumPull.errors[0]?.error).toMatch(/SHA-256|checksum/i);

    // Restore valid Parquet bytes, but tamper Firestore identity rootFolderId mismatch!
    snapNode.bytes = originalSnapBytes;
    await firestoreDb.collection('workspaces').doc(WS_A).set(
      { rootFolderId: 'fld_tampered_different_root' },
      { merge: true }
    );

    const mismatchPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(mismatchPull.errorCode).toBe('DRIVE_IDENTITY_MISMATCH');
    expect(mismatchPull.restoredCount).toBe(0);

    // Restore matching Firestore root, but tamper Drive file appProperties workspaceId -> wrong workspace rejected!
    await firestoreDb.collection('workspaces').doc(WS_A).set(
      { rootFolderId: 'fld_global_root' },
      { merge: true }
    );
    manifestNode.appProperties.veyloWorkspaceId = WS_B;
    const wrongWsPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(wrongWsPull.restoredCount).toBe(0);
    expect(wrongWsPull.errors[0]?.error).toMatch(/different workspace|workspace mismatch/i);
  });

  it('prevents concurrent overlapping pulls via Redis lock, falls back to PG advisory lock when Redis is down, and supports REST + WorkspaceSyncController refresh without auto-pull on boot', async () => {
    await seedStage2Hierarchy();
    const busyEngine = makeEngine({
      redisLock: {
        async withLock() {
          return { acquired: false, errorReason: 'busy' };
        },
      },
    });
    const busyRes = await busyEngine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
    });
    expect(busyRes.errorCode).toBe('PULL_IN_PROGRESS');

    // Redis down -> falls back to PG advisory lock and succeeds cleanly!
    const fallbackEngine = makeEngine({
      redisLock: {
        async withLock() {
          return { acquired: false, unavailable: true, errorReason: 'connection_failed' };
        },
      },
    });
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_rest_rec',
      idempotencyKey: 'op_rest_rec',
      module: 'contacts',
      recordId: 'con_rest_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_rest_1', firstName: 'RestoredViaApi', ownerId: STAFF_1_UID },
      actorUid: STAFF_1_UID,
      actorName: 'Sam Staff',
    });
    expect((await fallbackEngine.syncWorkspaceNow({ workspaceId: WS_A })).synced).toBe(true);
    await executor.query(`DELETE FROM sync_records WHERE workspace_id = $1`, [WS_A]);

    const { app } = makeTestApp(fallbackEngine);

    // Unauthorized caller rejected; Staff & Admin authorized; lock busy returns 409
    await request(app)
      .post(`/api/workspaces/${WS_A}/sync/drive-pull`)
      .set('Authorization', 'Bearer other_ws_tok')
      .send({ applyMode: 'apply' })
      .expect(403);

    const busyApp = makeTestApp(busyEngine).app;
    const busyHttp = await request(busyApp)
      .post(`/api/workspaces/${WS_A}/sync/drive-pull`)
      .set('Authorization', 'Bearer admin_tok')
      .send({ applyMode: 'apply' })
      .expect(409);
    expect(busyHttp.body.code).toBe('PULL_IN_PROGRESS');

    // Start ephemeral HTTP server to verify WorkspaceSyncController.initializeAndRestore() does NOT auto-pull,
    // and explicit controller.pullFromGoogleDrive() restores PG + refreshes client snapshot cleanly!
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const requestedUrls: string[] = [];
      const snapshotsApplied: Array<{ contactsCount: number }> = [];

      const controller = new WorkspaceSyncController({
        workspaceId: WS_A,
        workspaceKey: `${STAFF_1_UID}::${WS_A}`,
        storageProvider: 'google-drive',
        directPostgresMode: true,
        getAuthHeaders: async () => ({
          Authorization: 'Bearer staff1_tok',
          'X-Workspace-Id': WS_A,
        }),
        onRemoteStateApplied: (snap) => {
          snapshotsApplied.push({ contactsCount: snap.contacts.length });
        },
        onSyncUiStateChange: () => undefined,
        fetchImpl: (input, init) => {
          const url = String(input);
          requestedUrls.push(url);
          const resolved = url.startsWith('/') ? `${baseUrl}${url}` : url;
          return fetch(resolved, init);
        },
      });

      await controller.initializeAndRestore();
      // Never auto-pulls on startup!
      expect(requestedUrls.some((u) => u.includes('/sync/drive-pull'))).toBe(false);
      expect(snapshotsApplied[snapshotsApplied.length - 1]?.contactsCount).toBe(0);

      // Explicit user action triggers pullFromGoogleDrive -> restores record -> refreshes client snapshot!
      const pullOutcome = await controller.pullFromGoogleDrive({ applyMode: 'apply' });
      expect(pullOutcome.restoredCount).toBe(1);
      expect(requestedUrls.some((u) => u.includes('/sync/drive-pull'))).toBe(true);
      expect(snapshotsApplied[snapshotsApplied.length - 1]?.contactsCount).toBe(1);
      controller.destroy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('recovers from partial collection failures on retry without duplicates, rejects owner mismatch, and never modifies Drive files during pull', async () => {
    await seedStage2Hierarchy();
    const engine = makeEngine();

    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_part_c',
      idempotencyKey: 'op_part_c',
      module: 'contacts',
      recordId: 'con_part_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_part_1', firstName: 'PartialContact', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_A,
      operationId: 'op_part_d',
      idempotencyKey: 'op_part_d',
      module: 'deals',
      recordId: 'deal_part_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_part_1', title: 'PartialDeal', value: 12000, ownerId: STAFF_1_UID },
      actorUid: STAFF_1_UID,
      actorName: 'Sam Staff',
    });
    expect((await engine.syncWorkspaceNow({ workspaceId: WS_A })).synced).toBe(true);
    await executor.query(`DELETE FROM sync_records WHERE workspace_id = $1`, [WS_A]);

    // Snapshot checksums of all Drive files before pull -> prove pull NEVER alters Drive
    const driveBeforeChecksums = new Map<string, string>(
      Array.from(mockDrive.files.entries()).map(([id, f]) => [id, sha256Hex(f.bytes)])
    );

    // Tamper deal manifest ownerUid temporarily to simulate owner mismatch + partial collection failure
    const dealSync = await repo.getCollectionSync(WS_A, STAFF_1_UID, 'deals');
    const dealManifestNode = mockDrive.files.get(dealSync!.manifestFileId!)!;
    const origDealOwnerProp = dealManifestNode.appProperties.veyloOwnerUid;
    dealManifestNode.appProperties.veyloOwnerUid = 'uid_wrong_owner';

    const partialPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(partialPull.restoredCount).toBe(1); // contacts succeeded
    expect(partialPull.errors).toHaveLength(1); // deals failed owner mismatch
    expect(partialPull.errors[0]?.error).toMatch(/owner mismatch/i);

    const auditPartial = await executor.query<{ status: string; error_count: number }>(
      `SELECT status, error_count FROM drive_pull_audits WHERE pull_id = $1`,
      [partialPull.pullId]
    );
    expect(auditPartial.rows[0]).toEqual({ status: 'completed_with_errors', error_count: 1 });

    // Restore valid owner property and retry pull -> resumes cleanly without duplicating con_part_1
    dealManifestNode.appProperties.veyloOwnerUid = origDealOwnerProp!;
    const retryPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_A,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(retryPull.errors).toHaveLength(0);
    expect(retryPull.restoredCount).toBe(1); // deal_part_1 now restored
    expect(retryPull.skippedIdenticalCount).toBe(1); // con_part_1 skipped as identical

    // Verify exact Drive file count and checksums unchanged
    expect(mockDrive.files.size).toBe(driveBeforeChecksums.size);
    for (const [id, beforeHash] of driveBeforeChecksums.entries()) {
      expect(sha256Hex(mockDrive.files.get(id)!.bytes)).toBe(beforeHash);
    }
  });
});
