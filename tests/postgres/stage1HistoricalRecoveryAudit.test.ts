import { PGlite } from '@electric-sql/pglite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createCloudArchiveEngine,
  type CloudArchiveManifest,
} from '../../src/lib/cloudArchiveEngine.ts';
import {
  createDriveFolderRegistry,
  DRIVE_FOLDER_MIME,
  type DriveFolderRegistryBackend,
  type DriveFolderRegistryRecord,
} from '../../src/lib/driveFolderRegistry.ts';
import {
  createDriveIdentityRegistry,
  createInMemoryDriveIdentityFirestore,
  type DriveIdentityRegistry,
} from '../../src/lib/driveIdentityRegistry.ts';
import { writeParquetTable, type ParquetColumnSchema } from '../../src/lib/parquetCodec.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import { createPgliteExecutor, type PostgresExecutor } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub, type PostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createServerByosBroker } from '../../src/lib/serverByosBroker.ts';
import {
  createStage2DriveSyncEngine,
  type Stage2CollectionManifest,
} from '../../src/lib/stage2DriveSyncEngine.ts';
import { WorkspaceDriveRepository } from '../../src/lib/workspaceDriveRepository.ts';

interface MockDriveEntry {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
  trashed: boolean;
  bytes: Buffer;
  modifiedTime: string;
  version: string;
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

function createFullMockGoogleDrive() {
  let seq = 1;
  const entries = new Map<string, MockDriveEntry>();
  const accessedDownloads: string[] = [];
  const resumableSessions = new Map<
    string,
    { targetFileId?: string; name: string; parents: string[]; mimeType: string }
  >();

  const seedFolder = (params: {
    id: string;
    name: string;
    parentId?: string;
    appProperties?: Record<string, string>;
  }) => {
    entries.set(params.id, {
      id: params.id,
      name: params.name,
      mimeType: DRIVE_FOLDER_MIME,
      parents: params.parentId ? [params.parentId] : [],
      appProperties: { ...(params.appProperties || {}) },
      trashed: false,
      bytes: Buffer.alloc(0),
      modifiedTime: '2026-12-31T06:00:00.000Z',
      version: '1',
    });
  };

  const seedFile = (params: {
    id?: string;
    name: string;
    mimeType?: string;
    parents: string[];
    appProperties?: Record<string, string>;
    bytes: Buffer | Uint8Array | string;
  }) => {
    const id = params.id ?? `drv_file_${seq++}`;
    const buf =
      typeof params.bytes === 'string'
        ? Buffer.from(params.bytes, 'utf8')
        : Buffer.from(params.bytes);
    entries.set(id, {
      id,
      name: params.name,
      mimeType: params.mimeType || 'application/octet-stream',
      parents: [...params.parents],
      appProperties: { ...(params.appProperties || {}) },
      trashed: false,
      bytes: buf,
      modifiedTime: '2026-12-31T06:18:00.000Z',
      version: '1',
    });
    return id;
  };

  const findFileByName = (parentId: string, name: string): MockDriveEntry | undefined => {
    for (const entry of entries.values()) {
      if (!entry.trashed && entry.parents.includes(parentId) && entry.name === name) {
        return entry;
      }
    }
    return undefined;
  };

  const parseMultipart = (contentType: string, body: unknown) => {
    const boundaryMatch = contentType.match(/boundary=([^\s;]+)/);
    const boundary = boundaryMatch ? boundaryMatch[1]! : '';
    const rawBuf = Buffer.from(body as Uint8Array);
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
      parents?: string[];
      mimeType?: string;
      appProperties?: Record<string, string>;
    };
    const filePart = parts[1]!;
    const headerEnd = filePart.indexOf(Buffer.from('\r\n\r\n'));
    const fileBytes = Buffer.from(filePart.subarray(headerEnd + 4));
    return { meta, fileBytes };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = String(init?.method || 'GET').toUpperCase();

    if (url.startsWith('https://www.googleapis.com/drive/v3/files?') && method === 'GET') {
      const parsed = new URL(url);
      const q = parsed.searchParams.get('q') || '';
      const matches = Array.from(entries.values()).filter((f) => {
        if (/trashed\s*=\s*false/.test(q) && f.trashed) return false;
        if (
          q.includes(`mimeType='${DRIVE_FOLDER_MIME}'`) ||
          q.includes(`mimeType = '${DRIVE_FOLDER_MIME}'`)
        ) {
          if (f.mimeType !== DRIVE_FOLDER_MIME) return false;
        }
        if (q.includes(`mimeType != '${DRIVE_FOLDER_MIME}'`) && f.mimeType === DRIVE_FOLDER_MIME) {
          return false;
        }
        const nameMatch = q.match(/name\s*=\s*'((?:\\'|[^'])*)'/);
        if (nameMatch) {
          const expectedName = nameMatch[1]!.replace(/\\'/g, "'");
          if (f.name !== expectedName) return false;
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
            modifiedTime: f.modifiedTime,
            version: f.version,
            headRevisionId: f.version,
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
      const f = entries.get(id);
      accessedDownloads.push(f?.name || id);
      if (!f || f.trashed) return new Response('Not found', { status: 404 });
      return new Response(new Uint8Array(f.bytes), {
        status: 200,
        headers: {
          'Content-Type': f.mimeType,
          ETag: f.version,
        },
      });
    }

    const metaMatch = url.match(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)/);
    if (metaMatch && method === 'GET' && !url.includes('/upload/')) {
      const id = decodeURIComponent(metaMatch[1]!);
      const f = entries.get(id);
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
          modifiedTime: f.modifiedTime,
          version: f.version,
          headRevisionId: f.version,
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
        parents?: string[];
        appProperties?: Record<string, string>;
      };
      const id = `drv_fld_${seq++}`;
      const node: MockDriveEntry = {
        id,
        name: body.name,
        mimeType: body.mimeType || DRIVE_FOLDER_MIME,
        parents: body.parents || [],
        appProperties: body.appProperties || {},
        trashed: false,
        bytes: Buffer.alloc(0),
        modifiedTime: '2026-12-31T06:18:00.000Z',
        version: '1',
      };
      entries.set(id, node);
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
      url.startsWith('https://www.googleapis.com/upload/drive/v3/files') &&
      url.includes('uploadType=multipart') &&
      method === 'POST'
    ) {
      const contentType = String(
        (init?.headers as Record<string, string> | undefined)?.['Content-Type'] || ''
      );
      const { meta, fileBytes } = parseMultipart(contentType, init?.body);
      const id = `drv_file_${seq++}`;
      const node: MockDriveEntry = {
        id,
        name: meta.name,
        mimeType: meta.mimeType || 'application/octet-stream',
        parents: meta.parents || [],
        appProperties: meta.appProperties || {},
        trashed: false,
        bytes: fileBytes,
        modifiedTime: new Date().toISOString(),
        version: '1',
      };
      entries.set(id, node);
      return new Response(
        JSON.stringify({
          id: node.id,
          size: String(fileBytes.byteLength),
          modifiedTime: node.modifiedTime,
          version: node.version,
          headRevisionId: node.version,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (
      url.startsWith('https://www.googleapis.com/upload/drive/v3/files') &&
      url.includes('uploadType=resumable') &&
      (method === 'POST' || method === 'PATCH')
    ) {
      const targetMatch = url.match(/\/upload\/drive\/v3\/files\/([^?]+)/);
      const targetFileId = targetMatch ? decodeURIComponent(targetMatch[1]!) : undefined;
      const body = JSON.parse(String(init?.body || '{}')) as {
        name?: string;
        parents?: string[];
        mimeType?: string;
      };
      const sessionId = `sess_${seq++}`;
      resumableSessions.set(sessionId, {
        targetFileId,
        name: body.name || 'unnamed',
        parents: body.parents || [],
        mimeType: body.mimeType || 'application/octet-stream',
      });
      return new Response(null, {
        status: 200,
        headers: { Location: `https://resumable.mock.drive/upload/${sessionId}` },
      });
    }

    const resumablePutMatch = url.match(/^https:\/\/resumable\.mock\.drive\/upload\/([^?]+)$/);
    if (resumablePutMatch && method === 'PUT') {
      const sessionId = resumablePutMatch[1]!;
      const session = resumableSessions.get(sessionId);
      if (!session) return new Response('Session not found', { status: 404 });
      resumableSessions.delete(sessionId);
      const ab = await new Response(init?.body as BodyInit).arrayBuffer();
      const fileBytes = Buffer.from(ab);
      if (session.targetFileId && entries.has(session.targetFileId)) {
        const existing = entries.get(session.targetFileId)!;
        existing.bytes = fileBytes;
        existing.version = String(Number(existing.version) + 1);
        existing.modifiedTime = new Date().toISOString();
        return new Response(
          JSON.stringify({
            id: existing.id,
            size: String(fileBytes.byteLength),
            modifiedTime: existing.modifiedTime,
            version: existing.version,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const id = `drv_file_${seq++}`;
      const node: MockDriveEntry = {
        id,
        name: session.name,
        mimeType: session.mimeType,
        parents: session.parents,
        appProperties: {},
        trashed: false,
        bytes: fileBytes,
        modifiedTime: new Date().toISOString(),
        version: '1',
      };
      entries.set(id, node);
      return new Response(
        JSON.stringify({
          id: node.id,
          size: String(fileBytes.byteLength),
          modifiedTime: node.modifiedTime,
          version: node.version,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const patchUploadMatch = url.match(
      /^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\/([^?]+)/
    );
    if (patchUploadMatch && method === 'PATCH') {
      const id = decodeURIComponent(patchUploadMatch[1]!);
      const existing = entries.get(id);
      if (!existing) return new Response('Not found', { status: 404 });
      const rawBody = init?.body;
      existing.bytes =
        typeof rawBody === 'string'
          ? Buffer.from(rawBody, 'utf8')
          : Buffer.from(rawBody as Uint8Array);
      existing.version = String(Number(existing.version) + 1);
      existing.modifiedTime = new Date().toISOString();
      return new Response(
        JSON.stringify({
          id: existing.id,
          size: String(existing.bytes.byteLength),
          modifiedTime: existing.modifiedTime,
          version: existing.version,
          headRevisionId: existing.version,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(`Unhandled mock Drive request: ${method} ${url}`, { status: 500 });
  };

  return {
    entries,
    accessedDownloads,
    seedFolder,
    seedFile,
    findFileByName,
    fetchImpl,
    reset: () => {
      entries.clear();
      accessedDownloads.length = 0;
      resumableSessions.clear();
      seq = 1;
    },
  };
}

function createMemoryFolderRegistry(initial?: DriveFolderRegistryRecord[]) {
  const map = new Map<string, DriveFolderRegistryRecord>();
  for (const r of initial || []) map.set(r.workspaceId, r);
  const backend: DriveFolderRegistryBackend = {
    name: 'test-memory',
    get: async (workspaceId) => map.get(workspaceId) ?? null,
    set: async (record) => {
      map.set(record.workspaceId, record);
    },
    delete: async (workspaceId) => {
      map.delete(workspaceId);
    },
  };
  return {
    map,
    registry: createDriveFolderRegistry({ backend }),
  };
}

describe('Stage 1 Historical Google Drive Recovery Remediation Suite (Synthetic Local)', () => {
  let pg: PGlite;
  let executor: PostgresExecutor;
  let syncHub: PostgresSyncHub;
  let repo: WorkspaceDriveRepository;
  const mockDrive = createFullMockGoogleDrive();
  let clockMs = Date.parse('2026-12-31T06:00:00.000Z');

  const WS_ID = 'ws_stage1_hist_audit';
  const ADMIN_UID = 'uid_hist_admin';
  const STAFF_UID = 'uid_hist_staff';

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
    clockMs = Date.parse('2026-12-31T06:00:00.000Z');
    await executor.query('DELETE FROM drive_pull_audits');
    await executor.query('DELETE FROM workspace_drive_files');
    await executor.query('DELETE FROM workspace_drive_collection_sync');
    await executor.query('DELETE FROM workspace_member_drive_folders');
    await executor.query('DELETE FROM workspace_shared_drive_folders');
    await executor.query('DELETE FROM workspace_drive_connections');
    await executor.query('DELETE FROM sync_archives');
    await executor.query('DELETE FROM sync_conflicts');
    await executor.query('DELETE FROM sync_records');
    await executor.query('DELETE FROM sync_operations');
    await executor.query('DELETE FROM sync_workspace_state');
  });

  function makeBroker(params: {
    folderRegistry: ReturnType<typeof createDriveFolderRegistry>;
    useStage2Repo?: boolean;
    identityRegistry?: DriveIdentityRegistry | null;
  }) {
    const expiresIso = new Date(Date.now() + 3600_000).toISOString();
    return createServerByosBroker({
      tokenStore: {
        getWorkspaceSharedToken: async () => ({
          workspaceId: WS_ID,
          uid: ADMIN_UID,
          email: 'admin@hist-audit.test',
          refreshToken: 'ref_hist_audit',
          provider: 'google-drive',
          credentialScope: 'workspace_shared',
          accessToken: 'tok_hist_audit',
          accessTokenExpiresAtIso: expiresIso,
          updatedAtIso: expiresIso,
        }),
        saveToken: async () => undefined,
      } as never,
      folderRegistry: params.folderRegistry,
      oauthFetch: mockDrive.fetchImpl,
      getStage2DriveRepository: params.useStage2Repo ? () => repo : undefined,
      getDriveIdentityRegistry: params.identityRegistry !== undefined ? () => params.identityRegistry ?? null : undefined,
    });
  }

  function makeRegistryRecord(overrides?: Partial<DriveFolderRegistryRecord>): DriveFolderRegistryRecord {
    return {
      workspaceId: WS_ID,
      adminUid: ADMIN_UID,
      provider: 'google-drive',
      driveAccountEmail: 'admin@hist-audit.test',
      rootFolderId: 'fld_legacy_root',
      rootFolderName: 'Veylo CRM',
      rootMimeType: DRIVE_FOLDER_MIME,
      rootParentId: null,
      registryVersion: 1,
      hierarchyMode: 'legacy_three_level',
      connectionStatus: 'connected',
      verificationStatus: 'verified',
      workspaceFolderId: 'fld_legacy_ws',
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
      lastVerifiedAtIso: '2026-12-31T06:00:00.000Z',
      updatedAtIso: '2026-12-31T06:00:00.000Z',
      ...overrides,
    };
  }

  function seedLegacyFolders() {
    mockDrive.seedFolder({ id: 'fld_legacy_root', name: 'Veylo CRM', parentId: 'root' });
    mockDrive.seedFolder({
      id: 'fld_legacy_ws',
      name: `ws_${WS_ID}`,
      parentId: 'fld_legacy_root',
    });
  }

  async function seedFirestoreWorkspaceIdentity(rootFolderId = 'fld_legacy_root') {
    const db = createInMemoryDriveIdentityFirestore();
    const idReg = createDriveIdentityRegistry(() => db);
    await idReg.recordWorkspaceDriveIdentity({
      workspaceId: WS_ID,
      rootFolderId,
      workspaceFolderId: 'fld_s2_ws',
      membersFolderId: 'fld_s2_members',
      sharedFolderId: 'fld_s2_shared',
      driveAccountEmail: 'admin@hist-audit.test',
    });
    return idReg;
  }

  async function seedStage2ConnectionHierarchy(rootFolderId = 'fld_legacy_root') {
    if (!mockDrive.entries.has(rootFolderId)) {
      mockDrive.seedFolder({
        id: rootFolderId,
        name: 'Veylo CRM',
        parentId: 'root',
        appProperties: { veyloNodeKey: 'global_root' },
      });
    }
    mockDrive.seedFolder({
      id: 'fld_s2_ws',
      name: `Workspace_${WS_ID}`,
      parentId: rootFolderId,
      appProperties: { veyloWorkspaceId: WS_ID, veyloNodeKey: 'workspace_root' },
    });
    mockDrive.seedFolder({
      id: 'fld_s2_members',
      name: 'Members',
      parentId: 'fld_s2_ws',
      appProperties: { veyloWorkspaceId: WS_ID, veyloNodeKey: 'members_root' },
    });
    mockDrive.seedFolder({
      id: 'fld_s2_shared',
      name: 'WorkspaceShared',
      parentId: 'fld_s2_ws',
      appProperties: { veyloWorkspaceId: WS_ID, veyloNodeKey: 'shared_root' },
    });
    mockDrive.seedFolder({
      id: 'fld_s2_admin_root',
      name: `Admin_${ADMIN_UID}`,
      parentId: 'fld_s2_members',
      appProperties: {
        veyloWorkspaceId: WS_ID,
        veyloUserId: ADMIN_UID,
        veyloNodeKey: `member:${ADMIN_UID}`,
      },
    });
    mockDrive.seedFolder({
      id: 'fld_s2_admin_crm',
      name: 'CRM',
      parentId: 'fld_s2_admin_root',
      appProperties: {
        veyloWorkspaceId: WS_ID,
        veyloUserId: ADMIN_UID,
        veyloNodeKey: `member:${ADMIN_UID}:crm`,
      },
    });
    mockDrive.seedFolder({
      id: 'fld_s2_staff_root',
      name: `Staff_${STAFF_UID}`,
      parentId: 'fld_s2_members',
      appProperties: {
        veyloWorkspaceId: WS_ID,
        veyloUserId: STAFF_UID,
        veyloNodeKey: `member:${STAFF_UID}`,
      },
    });
    mockDrive.seedFolder({
      id: 'fld_s2_staff_crm',
      name: 'CRM',
      parentId: 'fld_s2_staff_root',
      appProperties: {
        veyloWorkspaceId: WS_ID,
        veyloUserId: STAFF_UID,
        veyloNodeKey: `member:${STAFF_UID}:crm`,
      },
    });

    await repo.upsertConnection({
      workspaceId: WS_ID,
      connectedByUserId: ADMIN_UID,
      googleAccountId: 'admin@hist-audit.test',
      rootFolderId,
      workspaceRootFolderId: 'fld_s2_ws',
      membersFolderId: 'fld_s2_members',
      encryptedRefreshTokenReference: `ws:${WS_ID}:google-drive`,
      connectionStatus: 'ready',
      verifiedAt: new Date(clockMs).toISOString(),
    });
    await repo.upsertSharedFolders({
      workspaceId: WS_ID,
      sharedRootFolderId: 'fld_s2_shared',
      sharedFilesFolderId: 'fld_s2_shared_files',
      sharedDocumentsFolderId: 'fld_s2_shared_docs',
      verifiedAt: new Date(clockMs).toISOString(),
    });
    await repo.upsertMemberFolder({
      workspaceId: WS_ID,
      userId: ADMIN_UID,
      memberRole: 'company_admin',
      memberRootFolderId: 'fld_s2_admin_root',
      crmFolderId: 'fld_s2_admin_crm',
      attachmentsFolderId: 'fld_s2_admin_att',
      exportsFolderId: 'fld_s2_admin_exp',
      importsFolderId: 'fld_s2_admin_imp',
      documentsFolderId: 'fld_s2_admin_doc',
      provisionStatus: 'completed',
      verifiedAt: new Date(clockMs).toISOString(),
    });
    await repo.upsertMemberFolder({
      workspaceId: WS_ID,
      userId: STAFF_UID,
      memberRole: 'company_staff',
      memberRootFolderId: 'fld_s2_staff_root',
      crmFolderId: 'fld_s2_staff_crm',
      attachmentsFolderId: 'fld_s2_staff_att',
      exportsFolderId: 'fld_s2_staff_exp',
      importsFolderId: 'fld_s2_staff_imp',
      documentsFolderId: 'fld_s2_staff_doc',
      provisionStatus: 'completed',
      verifiedAt: new Date(clockMs).toISOString(),
    });
  }

  async function generateRealStage1Archive(folderRegistry: ReturnType<typeof createDriveFolderRegistry>) {
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_s1_1',
      idempotencyKey: 'op_s1_1',
      module: 'contacts',
      recordId: 'con_admin_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_admin_1', firstName: 'Ada', lastName: 'Lovelace', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_s1_2',
      idempotencyKey: 'op_s1_2',
      module: 'contacts',
      recordId: 'con_staff_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_staff_1', firstName: 'Grace', lastName: 'Hopper', ownerId: STAFF_UID },
      actorUid: STAFF_UID,
      actorName: 'Staff',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_s1_3',
      idempotencyKey: 'op_s1_3',
      module: 'companies',
      recordId: 'comp_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'comp_1', name: 'Analytical Engines Ltd', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_s1_4',
      idempotencyKey: 'op_s1_4',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_1', title: 'Enterprise License', value: 45000, ownerId: STAFF_UID },
      actorUid: STAFF_UID,
      actorName: 'Staff',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_s1_5',
      idempotencyKey: 'op_s1_5',
      module: 'contacts',
      recordId: 'con_deleted_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_deleted_1', firstName: 'Deleted', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_s1_6',
      idempotencyKey: 'op_s1_6',
      module: 'contacts',
      recordId: 'con_deleted_1',
      opType: 'delete',
      baseRevision: 1,
      payload: { id: 'con_deleted_1', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_s1_7',
      idempotencyKey: 'op_s1_7',
      module: 'customRoles',
      recordId: 'role_mgr',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'role_mgr', name: 'Sales Manager', permissions: ['manage_deals'] },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_s1_8',
      idempotencyKey: 'op_s1_8',
      module: 'teamNotifications',
      recordId: 'notif_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'notif_1', title: 'Quota Alert', recipientUid: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_s1_9',
      idempotencyKey: 'op_s1_9',
      module: 'crmHistory',
      recordId: 'hist_evt_1',
      opType: 'create',
      baseRevision: 0,
      payload: { eventKey: 'hist_evt_1', action: 'created_contact', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });

    const stage1Broker = makeBroker({ folderRegistry, useStage2Repo: false });
    const archiveEngine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: stage1Broker,
      nowMs: () => clockMs + 60_000,
    });
    const archiveRes = await archiveEngine.archiveWorkspaceNow(WS_ID, { forceFullSnapshot: true });
    expect(archiveRes.archived, JSON.stringify(archiveRes)).toBe(true);
    return { archiveRes, stage1Broker, archiveEngine };
  }

  it('T1-T4: resolves canonical Stage 1 root from Firestore, fails closed on PG/registry mismatch, and rejects unresolved verified archive', async () => {
    seedLegacyFolders();
    const { registry: s1Reg } = createMemoryFolderRegistry([makeRegistryRecord()]);
    await generateRealStage1Archive(s1Reg);

    // Clear PG operational rows (keep sync_archives!)
    await executor.query('DELETE FROM sync_records WHERE workspace_id = $1', [WS_ID]);
    await executor.query('DELETE FROM sync_operations WHERE workspace_id = $1', [WS_ID]);
    await seedStage2ConnectionHierarchy('fld_legacy_root');

    // T1: Empty folderRegistry recovered via authoritative Firestore rootFolderId
    const idReg = await seedFirestoreWorkspaceIdentity('fld_legacy_root');
    const { registry: emptyReg } = createMemoryFolderRegistry([]);
    const brokerViaFirestore = makeBroker({
      folderRegistry: emptyReg,
      useStage2Repo: true,
      identityRegistry: idReg,
    });
    const resolved = await brokerViaFirestore.resolveLegacyStage1Transport(WS_ID);
    expect(resolved).not.toBeNull();
    expect(resolved?.rootFolderId).toBe('fld_legacy_root');
    expect(resolved?.archiveFolderId).toBe('fld_legacy_ws');
    expect(resolved?.layoutMode).toBe('legacy_three_level');
    expect(resolved?.identitySource).toBe('firestore');

    // T2: PostgreSQL rootFolderId disagrees with Firestore -> FAIL CLOSED (DRIVE_IDENTITY_MISMATCH)
    await executor.query(
      `UPDATE workspace_drive_connections SET root_folder_id = 'fld_stale_pg_root' WHERE workspace_id = $1`,
      [WS_ID]
    );
    await expect(brokerViaFirestore.resolveLegacyStage1Transport(WS_ID)).rejects.toThrow(
      /disagrees|mismatch/i
    );
    await executor.query(
      `UPDATE workspace_drive_connections SET root_folder_id = 'fld_legacy_root' WHERE workspace_id = $1`,
      [WS_ID]
    );

    // T3: Legacy folderRegistry.rootFolderId disagrees with Firestore -> FAIL CLOSED
    const { registry: badReg } = createMemoryFolderRegistry([
      makeRegistryRecord({ rootFolderId: 'fld_wrong_legacy_root' }),
    ]);
    const brokerBadReg = makeBroker({
      folderRegistry: badReg,
      useStage2Repo: true,
      identityRegistry: idReg,
    });
    await expect(brokerBadReg.resolveLegacyStage1Transport(WS_ID)).rejects.toThrow(
      /disagrees|mismatch/i
    );

    // T4: Neither Firestore nor folderRegistry nor PG resolves a valid Stage 1 root while sync_archives exists -> explicit error, upToDate: false!
    await executor.query(
      `UPDATE workspace_drive_connections SET root_folder_id = 'fld_nonexistent_root' WHERE workspace_id = $1`,
      [WS_ID]
    );
    const brokerMissingAll = makeBroker({
      folderRegistry: emptyReg,
      useStage2Repo: true,
      identityRegistry: null,
    });
    const archiveMissingAll = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: brokerMissingAll,
      nowMs: () => clockMs,
    });
    const engineMissingAll = createStage2DriveSyncEngine({
      executor,
      repository: repo,
      syncHub,
      getAccessToken: async () => ({ accessToken: 'tok_hist_audit', email: 'admin@hist-audit.test' }),
      fetchImpl: mockDrive.fetchImpl,
      loadStage1ArchiveSnapshot: (ws) => archiveMissingAll.loadVerifiedStage1RecoverySnapshot(ws),
      nowMs: () => clockMs,
    });
    const missPull = await engineMissingAll.pullFromGoogleDrive({
      workspaceId: WS_ID,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(missPull.stage1FallbackUsed).toBe(false);
    expect(missPull.restoredCount).toBe(0);
    expect(missPull.upToDate).toBe(false);
    expect(missPull.verifiedArchiveExists).toBe(true);
    expect(missPull.folderIdentityErrors.length).toBeGreaterThan(0);
    expect(missPull.errors.length).toBeGreaterThan(0);
  });

  it('T5-T6: supports two_level and legacy_three_level layouts and rejects Stage 2 Admin CRM folder collision', async () => {
    seedLegacyFolders();
    const { registry: s1Reg } = createMemoryFolderRegistry([makeRegistryRecord()]);
    await generateRealStage1Archive(s1Reg);

    // T5: two_level layout (archive files directly inside Veylo CRM root folder)
    const twoLevelRootId = 'fld_two_level_root';
    mockDrive.seedFolder({ id: twoLevelRootId, name: 'Veylo CRM', parentId: 'root' });
    for (const entry of Array.from(mockDrive.entries.values())) {
      if (entry.parents.includes('fld_legacy_ws') && entry.mimeType !== DRIVE_FOLDER_MIME) {
        mockDrive.seedFile({
          name: entry.name,
          mimeType: entry.mimeType,
          parents: [twoLevelRootId],
          bytes: entry.bytes,
        });
      }
    }
    const twoLevelIdDb = createInMemoryDriveIdentityFirestore();
    const twoLevelIdReg = createDriveIdentityRegistry(() => twoLevelIdDb);
    await twoLevelIdReg.recordWorkspaceDriveIdentity({
      workspaceId: WS_ID,
      rootFolderId: twoLevelRootId,
      driveAccountEmail: 'admin@hist-audit.test',
    });
    const { registry: emptyReg } = createMemoryFolderRegistry([]);
    const twoLevelBroker = makeBroker({
      folderRegistry: emptyReg,
      useStage2Repo: false,
      identityRegistry: twoLevelIdReg,
    });
    const twoLevelResolved = await twoLevelBroker.resolveLegacyStage1Transport(WS_ID);
    expect(twoLevelResolved?.layoutMode).toBe('two_level');
    expect(twoLevelResolved?.archiveFolderId).toBe(twoLevelRootId);
    expect(twoLevelResolved?.manifestFound).toBe(true);

    // Read-only invariant: mutating methods on legacy transport must fail closed
    await expect(
      twoLevelResolved!.transport.writeFileConditional('crm_manifest.json', '{}')
    ).rejects.toThrow(/read-only/i);

    // T6: Stage 2 Admin CRM folder collision rejected as Stage 1 root!
    await seedStage2ConnectionHierarchy('fld_s2_admin_crm');
    const badCollisionDb = createInMemoryDriveIdentityFirestore();
    const badCollisionReg = createDriveIdentityRegistry(() => badCollisionDb);
    await badCollisionReg.recordWorkspaceDriveIdentity({
      workspaceId: WS_ID,
      rootFolderId: 'fld_s2_admin_crm',
      driveAccountEmail: 'admin@hist-audit.test',
    });
    const collisionBroker = makeBroker({
      folderRegistry: emptyReg,
      useStage2Repo: true,
      identityRegistry: badCollisionReg,
    });
    await expect(collisionBroker.resolveLegacyStage1Transport(WS_ID)).rejects.toThrow(
      /Stage 2|collision|mismatch/i
    );
  });

  it('T7-T10: verifies all 14 collections + checksums + schema + PG manifest SHA-256, accepts empty gzip collections, fails closed on corrupt collection/metadata, and allows collection-only fallback when ONLY snapshot is corrupt/missing', async () => {
    seedLegacyFolders();
    const { registry } = createMemoryFolderRegistry([makeRegistryRecord()]);
    await generateRealStage1Archive(registry);

    // Verify empty collection gzip determinism
    const checksumsRaw = mockDrive.findFileByName('fld_legacy_ws', 'crm_checksums.json')!.bytes;
    const checksumsJson = JSON.parse(checksumsRaw.toString('utf8')) as {
      files: Record<string, { gzipSha256: string; uncompressedSha256: string; uncompressedBytes: number; recordCount: number }>;
    };
    const quotesEntry = checksumsJson.files['quotes_data.jsonl.gz']!;
    const campaignsEntry = checksumsJson.files['campaigns_data.jsonl.gz']!;
    expect(quotesEntry.recordCount).toBe(0);
    expect(quotesEntry.uncompressedBytes).toBe(0);
    expect(quotesEntry.uncompressedSha256).toBe(sha256Hex(''));
    expect(quotesEntry.gzipSha256).toBe(campaignsEntry.gzipSha256);

    await seedStage2ConnectionHierarchy('fld_legacy_root');
    const idReg = await seedFirestoreWorkspaceIdentity('fld_legacy_root');
    const broker = makeBroker({
      folderRegistry: registry,
      useStage2Repo: true,
      identityRegistry: idReg,
    });
    const archiveReader = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: broker,
      nowMs: () => clockMs,
    });
    const engine = createStage2DriveSyncEngine({
      executor,
      repository: repo,
      syncHub,
      getAccessToken: async () => ({ accessToken: 'tok_hist_audit', email: 'admin@hist-audit.test' }),
      fetchImpl: mockDrive.fetchImpl,
      identityRegistry: idReg,
      loadStage1ArchiveSnapshot: (ws) => archiveReader.loadVerifiedStage1RecoverySnapshot(ws),
      nowMs: () => clockMs,
    });

    // T7: Full happy path reads & verifies manifest + schema + checksums + all 14 jsonl.gz + snapshot
    mockDrive.accessedDownloads.length = 0;
    const okSnap = await archiveReader.loadVerifiedStage1RecoverySnapshot(WS_ID);
    expect(okSnap?.source).toBe('stage1_archive');
    expect(okSnap?.collectionFallbackUsed).toBe(false);
    expect(okSnap?.verifiedFilesCount).toBe(18); // manifest + schema + checksums + 14 jsonl.gz + snapshot
    expect(mockDrive.accessedDownloads).toContain('crm_schema_version.json');
    expect(mockDrive.accessedDownloads).toContain('crm_checksums.json');
    expect(mockDrive.accessedDownloads).toContain('contacts_data.jsonl.gz');
    expect(mockDrive.accessedDownloads).toContain('quotes_data.jsonl.gz');
    expect(mockDrive.accessedDownloads).toContain('crm_snapshot_v001.json.gz');

    // T9a: Corrupt contacts_data.jsonl.gz -> MUST FAIL CLOSED with explicit checksumFailures
    const contactsJsonl = mockDrive.findFileByName('fld_legacy_ws', 'contacts_data.jsonl.gz')!;
    const origContactsBytes = Buffer.from(contactsJsonl.bytes);
    contactsJsonl.bytes = Buffer.from('corrupt-jsonl-bytes');
    const badColPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_ID,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(badColPull.restoredCount).toBe(0);
    expect(badColPull.upToDate).toBe(false);
    expect(badColPull.checksumFailures.some((f) => f.path === 'contacts_data.jsonl.gz')).toBe(true);
    contactsJsonl.bytes = origContactsBytes;

    // T9b: Missing crm_checksums.json & crm_schema_version.json -> MUST FAIL CLOSED with explicit missingFiles
    const checksumsFile = mockDrive.findFileByName('fld_legacy_ws', 'crm_checksums.json')!;
    const schemaFile = mockDrive.findFileByName('fld_legacy_ws', 'crm_schema_version.json')!;
    mockDrive.entries.get(checksumsFile.id)!.trashed = true;
    mockDrive.entries.get(schemaFile.id)!.trashed = true;
    const missingMetaPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_ID,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(missingMetaPull.restoredCount).toBe(0);
    expect(missingMetaPull.upToDate).toBe(false);
    expect(missingMetaPull.missingFiles).toContain('crm_checksums.json');
    expect(missingMetaPull.missingFiles).toContain('crm_schema_version.json');
    mockDrive.entries.get(checksumsFile.id)!.trashed = false;
    mockDrive.entries.get(schemaFile.id)!.trashed = false;

    // T9c: PG sync_archives.manifest_sha256 mismatch -> MUST FAIL CLOSED
    await executor.query(
      `UPDATE sync_archives SET manifest_sha256 = 'deadbeef' WHERE workspace_id = $1`,
      [WS_ID]
    );
    const pgShaMismatch = await engine.pullFromGoogleDrive({
      workspaceId: WS_ID,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(pgShaMismatch.restoredCount).toBe(0);
    expect(pgShaMismatch.upToDate).toBe(false);
    expect(pgShaMismatch.checksumFailures.some((f) => f.path === 'crm_manifest.json')).toBe(true);
    const manifestObj = JSON.parse(
      mockDrive.findFileByName('fld_legacy_ws', 'crm_manifest.json')!.bytes.toString('utf8')
    ) as CloudArchiveManifest;
    await executor.query(
      `UPDATE sync_archives SET manifest_sha256 = $2 WHERE workspace_id = $1`,
      [WS_ID, manifestObj.manifestChecksum]
    );

    // T10a: ONLY snapshot file corrupted while manifest + schema + checksums + ALL 14 jsonl.gz valid -> SAFE COLLECTION FALLBACK!
    const snapFile = mockDrive.findFileByName('fld_legacy_ws', 'crm_snapshot_v001.json.gz')!;
    const origSnapBytes = Buffer.from(snapFile.bytes);
    snapFile.bytes = Buffer.from('corrupt-snapshot-only');
    const fallbackSnapRes = await archiveReader.loadVerifiedStage1RecoverySnapshot(WS_ID);
    expect(fallbackSnapRes?.source).toBe('stage1_archive_collections');
    expect(fallbackSnapRes?.collectionFallbackUsed).toBe(true);
    expect(fallbackSnapRes?.snapshot.contacts).toHaveLength(2);
    expect(fallbackSnapRes?.customRoles).toHaveLength(1);

    // T10b: Missing snapshot ALSO recovers via collection-only fallback
    mockDrive.entries.get(snapFile.id)!.trashed = true;
    const fallbackPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_ID,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(fallbackPull.stage1FallbackUsed).toBe(true);
    expect(fallbackPull.stage1CollectionFallbackUsed).toBe(true);
    expect(fallbackPull.errors).toHaveLength(0);
    expect(fallbackPull.restoredCount).toBeGreaterThanOrEqual(6);
    expect(fallbackPull.stage1ScheduledForStage2Count).toBe(fallbackPull.restoredCount);

    // T10c: Snapshot missing AND one collection file corrupt -> MUST FAIL CLOSED (NO partial fallback!)
    contactsJsonl.bytes = Buffer.from('corrupt-again');
    const failedFallback = await engine.pullFromGoogleDrive({
      workspaceId: WS_ID,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(failedFallback.errors.length).toBeGreaterThan(0);
    expect(failedFallback.missingFiles).toContain('crm_snapshot_v001.json.gz');
    expect(failedFallback.checksumFailures.some((f) => f.path === 'contacts_data.jsonl.gz')).toBe(true);
    contactsJsonl.bytes = origContactsBytes;
    mockDrive.entries.get(snapFile.id)!.trashed = false;
    snapFile.bytes = origSnapBytes;
  });

  it('T11-T15: deduplicates Stage 2/Stage 1, keeps seq 110 untouched, restores teamNotifications & eventKey crmHistory, preserves newer PG & tombstones, queues Stage 1 restores as pending for Stage 2, stays idempotent, and satisfies SettingsView UI error contract', async () => {
    seedLegacyFolders();
    const { registry } = createMemoryFolderRegistry([makeRegistryRecord()]);
    await generateRealStage1Archive(registry);

    // Inject an eventKey-only crmHistory entry (no .id field) into snapshot & checksums so we test legacy eventKey fallback
    const snapEntry = mockDrive.findFileByName('fld_legacy_ws', 'crm_snapshot_v001.json.gz')!;
    const rawSnap = JSON.parse(gunzipSync(snapEntry.bytes).toString('utf8')) as {
      snapshot: { crmHistory: Array<Record<string, unknown>> };
    };
    rawSnap.snapshot.crmHistory.push({
      eventKey: 'hist_eventkey_only_2',
      action: 'legacy_import',
      ownerId: ADMIN_UID,
    });
    const newSnapGz = gzipSync(Buffer.from(JSON.stringify(rawSnap), 'utf8'));
    snapEntry.bytes = Buffer.from(newSnapGz);
    const manifestEntry = mockDrive.findFileByName('fld_legacy_ws', 'crm_manifest.json')!;
    const manifestObj = JSON.parse(manifestEntry.bytes.toString('utf8')) as CloudArchiveManifest;
    manifestObj.snapshotSha256 = sha256Hex(newSnapGz);
    const checksumsEntry = mockDrive.findFileByName('fld_legacy_ws', 'crm_checksums.json')!;
    const checksumsObj = JSON.parse(checksumsEntry.bytes.toString('utf8')) as {
      files: Record<string, { gzipSha256: string; uncompressedSha256: string; compressedBytes: number; uncompressedBytes: number }>;
    };
    const newSnapRaw = gunzipSync(newSnapGz);
    checksumsObj.files[manifestObj.snapshotPath] = {
      ...checksumsObj.files[manifestObj.snapshotPath]!,
      gzipSha256: sha256Hex(newSnapGz),
      uncompressedSha256: sha256Hex(newSnapRaw),
      compressedBytes: newSnapGz.byteLength,
      uncompressedBytes: newSnapRaw.byteLength,
    };
    const newChecksumsStr = JSON.stringify(checksumsObj);
    checksumsEntry.bytes = Buffer.from(newChecksumsStr, 'utf8');
    manifestObj.checksumsSha256 = sha256Hex(Buffer.from(newChecksumsStr, 'utf8'));
    const { manifestChecksum: _old, ...mBody } = manifestObj;
    const newManifestChecksum = sha256Hex(JSON.stringify(mBody));
    manifestObj.manifestChecksum = newManifestChecksum;
    manifestEntry.bytes = Buffer.from(JSON.stringify(manifestObj), 'utf8');
    await executor.query(
      `UPDATE sync_archives SET manifest_sha256 = $2 WHERE workspace_id = $1`,
      [WS_ID, newManifestChecksum]
    );

    // Seed Stage 2 + simulate sequence 110 surviving in PostgreSQL after archival cleanup <= 109
    await seedStage2ConnectionHierarchy('fld_legacy_root');
    const idReg = await seedFirestoreWorkspaceIdentity('fld_legacy_root');
    await executor.query('DELETE FROM sync_records WHERE workspace_id = $1', [WS_ID]);
    await executor.query('DELETE FROM sync_operations WHERE workspace_id = $1', [WS_ID]);
    await executor.query(
      `UPDATE sync_workspace_state
       SET next_seq_no = 110,
           last_accepted_seq_no = 109,
           last_verified_seq_watermark = 109,
           drive_sync_status = 'synced'
       WHERE workspace_id = $1`,
      [WS_ID]
    );

    // Sequence 110 active contact
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_seq_110',
      idempotencyKey: 'op_seq_110',
      module: 'contacts',
      recordId: 'con_seq_110',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'con_seq_110', firstName: 'Seq110', lastName: 'Fresh', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await executor.query(
      `UPDATE sync_operations SET drive_sync_status = 'synced' WHERE workspace_id = $1 AND seq_no = 110`,
      [WS_ID]
    );

    // Upload Stage 2 Parquet with con_seq_110 + newer con_admin_1 (rev 2)
    mockDrive.seedFolder({ id: 'fld_s2_con_col', name: 'contacts', parentId: 'fld_s2_admin_crm' });
    mockDrive.seedFolder({ id: 'fld_s2_con_snaps', name: 'snapshots', parentId: 'fld_s2_con_col' });
    mockDrive.seedFolder({ id: 'fld_s2_con_journal', name: 'journal', parentId: 'fld_s2_con_col' });
    const s2Rows = [
      {
        record_id: 'con_seq_110',
        workspace_id: WS_ID,
        owner_uid: ADMIN_UID,
        module: 'contacts',
        revision: 1,
        last_seq_no: 110,
        is_deleted: false,
        updated_at: '2026-12-31T09:54:34.000Z',
        deleted_at: null,
        data_json: JSON.stringify({ id: 'con_seq_110', firstName: 'Seq110', lastName: 'Fresh', ownerId: ADMIN_UID }),
      },
      {
        record_id: 'con_admin_1',
        workspace_id: WS_ID,
        owner_uid: ADMIN_UID,
        module: 'contacts',
        revision: 2,
        last_seq_no: 111,
        is_deleted: false,
        updated_at: '2026-12-31T09:50:00.000Z',
        deleted_at: null,
        data_json: JSON.stringify({ id: 'con_admin_1', firstName: 'Ada-Stage2Newer', ownerId: ADMIN_UID }),
      },
    ];
    const parquetBuf = Buffer.from(
      writeParquetTable({ schema: TEST_PARQUET_SCHEMA, rows: s2Rows }).bytes
    );
    const snapFileId = mockDrive.seedFile({
      name: 'snapshot_0001.parquet',
      mimeType: 'application/vnd.apache.parquet',
      parents: ['fld_s2_con_snaps'],
      appProperties: { veyloWorkspaceId: WS_ID, veyloOwnerUid: ADMIN_UID, veyloArtifact: 'snapshot:contacts' },
      bytes: parquetBuf,
    });
    const schemaBytes = Buffer.from(
      JSON.stringify({ collection: 'contacts', schemaVersion: 1 }),
      'utf8'
    );
    const schemaFileId = mockDrive.seedFile({
      name: 'schema.json',
      mimeType: 'application/json',
      parents: ['fld_s2_con_col'],
      appProperties: { veyloWorkspaceId: WS_ID, veyloOwnerUid: ADMIN_UID, veyloArtifact: 'schema:contacts' },
      bytes: schemaBytes,
    });
    const journalBytes = Buffer.from('', 'utf8');
    const journalFileId = mockDrive.seedFile({
      name: 'changes.jsonl',
      mimeType: 'application/x-ndjson',
      parents: ['fld_s2_con_journal'],
      appProperties: { veyloWorkspaceId: WS_ID, veyloOwnerUid: ADMIN_UID, veyloArtifact: 'journal:contacts' },
      bytes: journalBytes,
    });
    const s2ManifestBody: Omit<Stage2CollectionManifest, 'manifestChecksum'> = {
      manifestVersion: 2,
      app: 'Veylo CRM',
      workspaceId: WS_ID,
      ownerUid: ADMIN_UID,
      collection: 'contacts',
      schemaVersion: 1,
      format: 'parquet',
      compressionCodec: 'ZSTD',
      schemaFile: {
        driveFileId: schemaFileId,
        filename: 'schema.json',
        sha256Checksum: sha256Hex(schemaBytes),
      },
      latestSnapshot: {
        version: 1,
        filename: 'snapshot_0001.parquet',
        driveFileId: snapFileId,
        sha256Checksum: sha256Hex(parquetBuf),
        sizeBytes: parquetBuf.byteLength,
        recordCount: 2,
        watermarkSeq: 111,
        codec: 'ZSTD',
        verifiedAt: '2026-12-31T09:55:00.000Z',
      },
      previousSnapshots: [],
      journal: {
        filename: 'changes.jsonl',
        driveFileId: journalFileId,
        sha256Checksum: sha256Hex(journalBytes),
        entryCount: 0,
        lastSeqNo: 111,
      },
      updatedAt: '2026-12-31T09:55:00.000Z',
    };
    const s2ManifestObj: Stage2CollectionManifest = {
      ...s2ManifestBody,
      manifestChecksum: sha256Hex(JSON.stringify(s2ManifestBody)),
    };
    const s2ManifestFileId = mockDrive.seedFile({
      name: 'manifest.json',
      mimeType: 'application/json',
      parents: ['fld_s2_con_col'],
      appProperties: { veyloWorkspaceId: WS_ID, veyloOwnerUid: ADMIN_UID, veyloArtifact: 'manifest:contacts' },
      bytes: JSON.stringify(s2ManifestObj),
    });
    await repo.upsertCollectionSync({
      workspaceId: WS_ID,
      ownerUid: ADMIN_UID,
      collectionName: 'contacts',
      collectionFolderId: 'fld_s2_con_col',
      snapshotsFolderId: 'fld_s2_con_snaps',
      journalFolderId: 'fld_s2_con_journal',
      manifestFileId: s2ManifestFileId,
      lastSyncedSeq: 111,
      latestRecordCount: 2,
      syncStatus: 'synced',
      lastVerifiedAt: '2026-12-31T09:55:00.000Z',
    });

    // Newer PG revision (rev 2) for comp_1 + PG tombstone for deal_1
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_pg_newer_comp',
      idempotencyKey: 'op_pg_newer_comp',
      module: 'companies',
      recordId: 'comp_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'comp_1', name: 'Local PG Revision 1', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_pg_newer_comp_2',
      idempotencyKey: 'op_pg_newer_comp_2',
      module: 'companies',
      recordId: 'comp_1',
      opType: 'update',
      baseRevision: 1,
      changedFields: ['name'],
      payload: { id: 'comp_1', name: 'Newer Local Company Name', ownerId: ADMIN_UID },
      actorUid: ADMIN_UID,
      actorName: 'Admin',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_pg_del_deal_1',
      idempotencyKey: 'op_pg_del_deal_1',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_1', title: 'Deal', ownerId: STAFF_UID },
      actorUid: STAFF_UID,
      actorName: 'Staff',
    });
    await syncHub.commitOperation({
      workspaceId: WS_ID,
      operationId: 'op_pg_del_deal_2',
      idempotencyKey: 'op_pg_del_deal_2',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'delete',
      baseRevision: 1,
      payload: { id: 'deal_1', ownerId: STAFF_UID },
      actorUid: STAFF_UID,
      actorName: 'Staff',
    });

    const driveHashesBefore = new Map<string, string>(
      Array.from(mockDrive.entries.entries()).map(([id, e]) => [id, sha256Hex(e.bytes)])
    );

    const broker = makeBroker({
      folderRegistry: registry,
      useStage2Repo: true,
      identityRegistry: idReg,
    });
    const archiveEngine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: broker,
      nowMs: () => clockMs,
    });
    const engine = createStage2DriveSyncEngine({
      executor,
      repository: repo,
      syncHub,
      getAccessToken: async () => ({ accessToken: 'tok_hist_audit', email: 'admin@hist-audit.test' }),
      fetchImpl: mockDrive.fetchImpl,
      identityRegistry: idReg,
      loadStage1ArchiveSnapshot: (ws) => archiveEngine.loadVerifiedStage1RecoverySnapshot(ws),
      nowMs: () => clockMs,
    });

    const firstPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_ID,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });

    // Restored:
    //  Stage 2 (1): con_admin_1 (rev 2)
    //  Stage 1 (6): con_staff_1, role_mgr, notif_1 (teamNotifications FIXED!), hist_evt_1, hist_eventkey_only_2, workspace
    expect(firstPull.stage1FallbackUsed).toBe(true);
    expect(firstPull.errors).toHaveLength(0);
    expect(firstPull.restoredCount).toBe(7);
    expect(firstPull.stage1ScheduledForStage2Count).toBe(6);
    expect(firstPull.skippedIdenticalCount).toBe(1); // con_seq_110
    expect(firstPull.preservedPostgresCount).toBeGreaterThanOrEqual(1); // comp_1
    expect(firstPull.tombstonesPreservedCount).toBe(2); // deal_1 + con_deleted_1

    // Verify teamNotifications and eventKey-only crmHistory were restored with original IDs
    const notifRow = await executor.query<{ record_id: string; owner_uid: string | null }>(
      `SELECT record_id, owner_uid FROM sync_records WHERE workspace_id = $1 AND module = 'teamNotifications'`,
      [WS_ID]
    );
    expect(notifRow.rows).toEqual([{ record_id: 'notif_1', owner_uid: ADMIN_UID }]);

    const histRows = await executor.query<{ record_id: string }>(
      `SELECT record_id FROM sync_records WHERE workspace_id = $1 AND module = 'crmHistory' ORDER BY record_id`,
      [WS_ID]
    );
    expect(histRows.rows.map((r) => r.record_id)).toEqual(['hist_eventkey_only_2', 'hist_evt_1']);

    // Verify Stage 1 restored ops entered durable Stage 2 outbox as 'pending' with NULL drive_verified_at,
    // while Stage 2 restored op (con_admin_1) entered as 'synced'!
    const opStatuses = await executor.query<{
      record_id: string;
      drive_sync_status: string;
      drive_verified_at: string | null;
    }>(
      `SELECT record_id, drive_sync_status, drive_verified_at
       FROM sync_operations
       WHERE workspace_id = $1 AND operation_id LIKE 'drive_restore_%'
       ORDER BY record_id`,
      [WS_ID]
    );
    const adminOp = opStatuses.rows.find((r) => r.record_id === 'con_admin_1');
    const staffOp = opStatuses.rows.find((r) => r.record_id === 'con_staff_1');
    const notifOp = opStatuses.rows.find((r) => r.record_id === 'notif_1');
    expect(adminOp?.drive_sync_status).toBe('synced');
    expect(adminOp?.drive_verified_at).not.toBeNull();
    expect(staffOp?.drive_sync_status).toBe('pending');
    expect(staffOp?.drive_verified_at).toBeNull();
    expect(notifOp?.drive_sync_status).toBe('pending');

    // Verify sync_workspace_state flipped to 'pending' so Stage 2 background worker picks it up
    const wsState = await executor.query<{ drive_sync_status: string }>(
      `SELECT drive_sync_status FROM sync_workspace_state WHERE workspace_id = $1`,
      [WS_ID]
    );
    expect(wsState.rows[0]?.drive_sync_status).toBe('pending');

    // Verify seq 110 untouched
    const seq110After = await executor.query<{
      last_seq_no: number;
      last_operation_id: string;
      data_json: Record<string, unknown>;
    }>(
      `SELECT last_seq_no, last_operation_id, data_json FROM sync_records WHERE workspace_id = $1 AND record_id = 'con_seq_110'`,
      [WS_ID]
    );
    expect(seq110After.rows[0]).toEqual({
      last_seq_no: 110,
      last_operation_id: 'op_seq_110',
      data_json: { id: 'con_seq_110', firstName: 'Seq110', lastName: 'Fresh', ownerId: ADMIN_UID },
    });

    // Verify Stage 2 con_admin_1 won & con_staff_1 kept STAFF_UID
    const adminConAfter = await executor.query<{
      current_revision: number;
      data_json: Record<string, unknown>;
    }>(
      `SELECT current_revision, data_json FROM sync_records WHERE workspace_id = $1 AND record_id = 'con_admin_1'`,
      [WS_ID]
    );
    expect(adminConAfter.rows[0]?.current_revision).toBe(2);
    expect(adminConAfter.rows[0]?.data_json.firstName).toBe('Ada-Stage2Newer');

    const staffConAfter = await executor.query<{ owner_uid: string }>(
      `SELECT owner_uid FROM sync_records WHERE workspace_id = $1 AND record_id = 'con_staff_1'`,
      [WS_ID]
    );
    expect(staffConAfter.rows[0]?.owner_uid).toBe(STAFF_UID);

    // Newer PG comp_1 untouched & deleted deal_1 not resurrected
    const compAfter = await executor.query<{ current_revision: number; data_json: Record<string, unknown> }>(
      `SELECT current_revision, data_json FROM sync_records WHERE workspace_id = $1 AND record_id = 'comp_1'`,
      [WS_ID]
    );
    expect(compAfter.rows[0]?.current_revision).toBe(2);
    expect(compAfter.rows[0]?.data_json.name).toBe('Newer Local Company Name');
    const dealAfter = await executor.query<{ is_deleted: boolean }>(
      `SELECT is_deleted FROM sync_records WHERE workspace_id = $1 AND record_id = 'deal_1'`,
      [WS_ID]
    );
    expect(dealAfter.rows[0]?.is_deleted).toBe(true);

    // Idempotency: repeat pull restores 0 records
    const secondPull = await engine.pullFromGoogleDrive({
      workspaceId: WS_ID,
      actorUid: ADMIN_UID,
      actorRole: 'company_admin',
      applyMode: 'apply',
    });
    expect(secondPull.restoredCount).toBe(0);
    expect(secondPull.errors).toHaveLength(0);

    // Drive immutability
    expect(mockDrive.entries.size).toBe(driveHashesBefore.size);
    for (const [id, hash] of driveHashesBefore.entries()) {
      expect(sha256Hex(mockDrive.entries.get(id)!.bytes)).toBe(hash);
    }

    // UI contract check on SettingsView.tsx for explicit error boxes, double-submit guard, and accurate status copy
    const settingsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/SettingsView.tsx'),
      'utf8'
    );
    expect(settingsSrc).toContain('drivePullInFlightRef');
    expect(settingsSrc).toContain('data-testid="drive-pull-folder-identity-errors"');
    expect(settingsSrc).toContain('data-testid="drive-pull-missing-files"');
    expect(settingsSrc).toContain('data-testid="drive-pull-checksum-failures"');
    expect(settingsSrc).toContain('data-testid="drive-pull-recovery-errors"');
    expect(settingsSrc).toContain('Queued for Stage 2');
    expect(settingsSrc).toContain('Collection Fallback Used');
    expect(settingsSrc).toContain('Skipped Newer (PG)');
    expect(settingsSrc).toContain('Already Existing');
  });
});
