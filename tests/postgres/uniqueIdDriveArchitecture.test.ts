import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it, vi } from 'vitest';
import { DRIVE_FOLDER_MIME } from '../../src/lib/driveFolderRegistry.ts';
import {
  DriveIdentityError,
  createDriveIdentityRegistry,
  createInMemoryDriveIdentityFirestore,
  createRequestScopedDriveIdentityResolver,
  type DriveIdentityFirestoreLike,
} from '../../src/lib/driveIdentityRegistry.ts';
import { isParquetBuffer } from '../../src/lib/parquetCodec.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub.ts';
import { createStage2DriveSyncEngine } from '../../src/lib/stage2DriveSyncEngine.ts';
import { createWorkspaceDriveProvisioner } from '../../src/lib/workspaceDriveProvisioner.ts';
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
    withAdvisoryLock: async <T>(_lockKey: string, fn: () => Promise<T>) => ({
      acquired: true,
      result: await fn(),
    }),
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
  let listByNameCalls = 0;
  const nodes = new Map<string, MockNode>();

  const seedNode = (node: MockNode) => {
    nodes.set(node.id, { ...node, parents: [...node.parents] });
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

    const fileMatch = url.pathname.match(/\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch && method === 'DELETE') {
      const id = decodeURIComponent(fileMatch[1]);
      if (!nodes.has(id)) return new Response('Not found', { status: 404 });
      nodes.delete(id);
      return new Response(null, { status: 204 });
    }

    if (fileMatch && method === 'GET' && url.searchParams.get('alt') === 'media') {
      const id = decodeURIComponent(fileMatch[1]);
      const node = nodes.get(id);
      if (!node || node.trashed) return new Response('Not found', { status: 404 });
      return new Response(new Uint8Array(node.bytes ?? Buffer.alloc(0)), { status: 200 });
    }

    if (fileMatch && method === 'GET') {
      const id = decodeURIComponent(fileMatch[1]);
      const node = nodes.get(id);
      if (!node) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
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

    const uploadPatchMatch = url.pathname.match(/\/upload\/drive\/v3\/files\/([^/]+)$/);
    if (uploadPatchMatch && method === 'PATCH') {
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

    if (url.pathname.endsWith('/upload/drive/v3/files') && method === 'POST') {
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

    if (url.pathname.endsWith('/drive/v3/files') && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const parsed = parseQuery(q);
      if (parsed.name) listByNameCalls += 1;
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

    if (url.pathname.endsWith('/drive/v3/files') && method === 'POST') {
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
    getListByNameCalls: () => listByNameCalls,
    resetListByNameCalls: () => {
      listByNameCalls = 0;
    },
  };
}

async function setupEnv() {
  const db = new PGlite();
  const executor = createPgliteExecutor(db);
  await runPostgresSyncMigrations(executor);
  const repo = new WorkspaceDriveRepository(executor);
  const syncHub = createPostgresSyncHub(executor);
  const firestore = createInMemoryDriveIdentityFirestore();
  const identityRegistry = createDriveIdentityRegistry(() => firestore);
  const mockDrive = createMockDriveServer();
  return { db, executor, repo, syncHub, firestore, identityRegistry, mockDrive };
}

describe('Complete Unique-ID-Based Identity and Google Drive Architecture', () => {
  it('persists separate workspaceId, firebaseUid, rootFolderId, and driveFolderId mappings in Firestore, reuses original root, and preserves IDs on reconnect & admin replacement', async () => {
    const { repo, firestore, identityRegistry, mockDrive } = await setupEnv();
    const ORIGINAL_ROOT = 'drive_root_orig_001';
    const wsId = 'ws_acme_001';
    const adminUid = 'uid_admin_001';
    const staffUid = 'uid_staff_001';
    const newAdminUid = 'uid_admin_002';

    mockDrive.seedNode({
      id: ORIGINAL_ROOT,
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
    });

    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
      identityRegistry,
      getLegacyRootFolderId: async () => ({
        rootFolderId: ORIGINAL_ROOT,
        driveAccountEmail: 'owner@acme.test',
      }),
    });

    const first = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'tok_1',
    });
    const staffRes = await provisioner.provisionMemberFolder({
      workspaceId: wsId,
      userId: staffUid,
      role: 'company_staff',
      accessToken: 'tok_1',
    });

    const wsIdentity = await identityRegistry.getWorkspaceIdentity(wsId);
    expect(wsIdentity).toMatchObject({
      workspaceId: wsId,
      rootFolderId: ORIGINAL_ROOT,
      workspaceFolderId: first.connection.workspaceRootFolderId,
      membersFolderId: first.connection.membersFolderId,
      sharedFolderId: first.sharedFolders.sharedRootFolderId,
      driveAccountEmail: 'owner@acme.test',
    });

    const adminIdentity = await identityRegistry.getUserIdentity(adminUid);
    expect(adminIdentity).toMatchObject({
      uid: adminUid,
      workspaceId: wsId,
      driveFolderId: first.adminFolder.memberRootFolderId,
    });
    const staffIdentity = await identityRegistry.getUserIdentity(staffUid);
    expect(staffIdentity).toMatchObject({
      uid: staffUid,
      workspaceId: wsId,
      driveFolderId: staffRes.memberFolder.memberRootFolderId,
    });

    // Separate identities
    expect(wsIdentity!.workspaceId).not.toBe(wsIdentity!.rootFolderId);
    expect(adminIdentity!.uid).not.toBe(adminIdentity!.driveFolderId);
    expect(staffIdentity!.driveFolderId).not.toBe(adminIdentity!.driveFolderId);

    // Zero duplicate roots
    expect(mockDrive.listByName('Veylo CRM')).toHaveLength(1);
    const createsAfterInitial = mockDrive.getCreateCalls();

    // Rename root + workspace + staff folder on Google Drive — reconnect still resolves purely by ID
    mockDrive.nodes.get(ORIGINAL_ROOT)!.name = 'Renamed Company Root';
    mockDrive.nodes.get(first.connection.workspaceRootFolderId!)!.name = 'Renamed WS Folder';
    mockDrive.nodes.get(staffRes.memberFolder.memberRootFolderId!)!.name = 'Renamed Staff Folder';

    mockDrive.resetListByNameCalls();
    const reconnect = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'tok_2',
    });
    expect(reconnect.connection.rootFolderId).toBe(ORIGINAL_ROOT);
    expect(mockDrive.getCreateCalls()).toBe(createsAfterInitial);
    expect(mockDrive.getListByNameCalls()).toBe(0);

    // Replace Company Admin — workspace, root, and existing staff mappings stay intact
    const replaced = await provisioner.replaceCompanyAdmin({
      workspaceId: wsId,
      newAdminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'tok_3',
    });
    expect(replaced.connection.rootFolderId).toBe(ORIGINAL_ROOT);
    expect(replaced.connection.workspaceRootFolderId).toBe(first.connection.workspaceRootFolderId);
    expect((await identityRegistry.getUserIdentity(staffUid))?.driveFolderId).toBe(
      staffRes.memberFolder.memberRootFolderId
    );
    expect((await identityRegistry.getUserIdentity(newAdminUid))?.driveFolderId).toBe(
      replaced.adminFolder.memberRootFolderId
    );
    expect(firestore.dump('workspaces').get(wsId)?.rootFolderId).toBe(ORIGINAL_ROOT);
  });

  it('refuses silent overwrite of established rootFolderId or user driveFolderId/workspaceId unless allowReplace is explicit', async () => {
    const { identityRegistry } = await setupEnv();
    await identityRegistry.recordWorkspaceDriveIdentity({
      workspaceId: 'ws_lock',
      rootFolderId: 'root_original',
      workspaceFolderId: 'ws_fld_original',
      driveConnectionStatus: 'ready',
    });

    await expect(
      identityRegistry.recordWorkspaceDriveIdentity({
        workspaceId: 'ws_lock',
        rootFolderId: 'root_sneaky_duplicate',
      })
    ).rejects.toMatchObject({
      code: 'DRIVE_IDENTITY_ROOT_ALREADY_BOUND',
    });

    await identityRegistry.recordUserDriveIdentity({
      firebaseUid: 'uid_lock',
      workspaceId: 'ws_lock',
      driveFolderId: 'fld_original',
    });
    await expect(
      identityRegistry.recordUserDriveIdentity({
        firebaseUid: 'uid_lock',
        workspaceId: 'ws_other',
        driveFolderId: 'fld_original',
      })
    ).rejects.toMatchObject({
      code: 'DRIVE_IDENTITY_USER_WORKSPACE_MISMATCH',
    });
    await expect(
      identityRegistry.recordUserDriveIdentity({
        firebaseUid: 'uid_lock',
        workspaceId: 'ws_lock',
        driveFolderId: 'fld_other',
      })
    ).rejects.toMatchObject({
      code: 'DRIVE_IDENTITY_FOLDER_ALREADY_BOUND',
    });

    // Explicit authorized recovery succeeds
    const updated = await identityRegistry.recordWorkspaceDriveIdentity({
      workspaceId: 'ws_lock',
      rootFolderId: 'root_recovered',
      allowReplace: true,
    });
    expect(updated.rootFolderId).toBe('root_recovered');
  });

  it('distinguishes identical filenames strictly by driveFileId, tolerates rename, and rejects moved/trashed/deleted files with zero name fallback', async () => {
    const { repo, identityRegistry, mockDrive } = await setupEnv();
    const wsId = 'ws_files';
    const adminUid = 'uid_admin_f';
    const staffUid = 'uid_staff_f';
    const rootId = 'root_files';

    mockDrive.seedNode({
      id: rootId,
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
    });

    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
      identityRegistry,
      getLegacyRootFolderId: async () => ({
        rootFolderId: rootId,
        driveAccountEmail: 'admin@acme.test',
      }),
    });
    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'admin@acme.test',
      accessToken: 'tok',
    });
    await provisioner.provisionMemberFolder({
      workspaceId: wsId,
      userId: staffUid,
      role: 'company_staff',
      accessToken: 'tok',
    });

    // Upload two files with identical filename "contacts.parquet" into Admin vs Staff folders
    const adminBytes = Buffer.from('ADMIN_CONTACTS_PAYLOAD_V1', 'utf8');
    const staffBytes = Buffer.from('STAFF_CONTACTS_PAYLOAD_V1', 'utf8');
    const adminFile = await provisioner.uploadFileToAuthorizedSubfolder({
      workspaceId: wsId,
      authenticatedUserId: adminUid,
      subfolder: 'crm',
      filename: 'contacts.parquet',
      contentType: 'application/octet-stream',
      bytes: adminBytes,
      accessToken: 'tok',
    });
    const staffFile = await provisioner.uploadFileToAuthorizedSubfolder({
      workspaceId: wsId,
      authenticatedUserId: staffUid,
      subfolder: 'crm',
      filename: 'contacts.parquet',
      contentType: 'application/octet-stream',
      bytes: staffBytes,
      accessToken: 'tok',
    });

    expect(adminFile.driveFileId).not.toBe(staffFile.driveFileId);
    const fsAdminMeta = await identityRegistry.getCanonicalFile(adminFile.driveFileId);
    const fsStaffMeta = await identityRegistry.getCanonicalFile(staffFile.driveFileId);
    expect(fsAdminMeta?.ownerUid).toBe(adminUid);
    expect(fsStaffMeta?.ownerUid).toBe(staffUid);
    expect(fsAdminMeta?.sha256Checksum).toBe(crypto.createHash('sha256').update(adminBytes).digest('hex'));

    // Rename both files on Drive — retrieval strictly by driveFileId still returns exact bytes
    mockDrive.nodes.get(adminFile.driveFileId)!.name = 'totally_renamed_admin.bin';
    mockDrive.nodes.get(staffFile.driveFileId)!.name = 'totally_renamed_staff.bin';
    mockDrive.resetListByNameCalls();

    const dlAdmin = await provisioner.downloadAuthorizedFile({
      workspaceId: wsId,
      authenticatedUserId: adminUid,
      isWorkspaceAdmin: true,
      driveFileId: adminFile.driveFileId,
      accessToken: 'tok',
    });
    expect((await dlAdmin.bytes()).toString('utf8')).toBe('ADMIN_CONTACTS_PAYLOAD_V1');

    const dlStaff = await provisioner.downloadAuthorizedFile({
      workspaceId: wsId,
      authenticatedUserId: staffUid,
      isWorkspaceAdmin: false,
      driveFileId: staffFile.driveFileId,
      accessToken: 'tok',
    });
    expect((await dlStaff.bytes()).toString('utf8')).toBe('STAFF_CONTACTS_PAYLOAD_V1');
    expect(mockDrive.getListByNameCalls()).toBe(0);

    // Staff cannot download or delete Admin's private file by guessing its driveFileId
    await expect(
      provisioner.downloadAuthorizedFile({
        workspaceId: wsId,
        authenticatedUserId: staffUid,
        isWorkspaceAdmin: false,
        driveFileId: adminFile.driveFileId,
        accessToken: 'tok',
      })
    ).rejects.toMatchObject({ code: 'DRIVE_IDENTITY_FILE_FORBIDDEN' });
    await expect(
      provisioner.deleteAuthorizedFile({
        workspaceId: wsId,
        authenticatedUserId: staffUid,
        isWorkspaceAdmin: false,
        driveFileId: adminFile.driveFileId,
        accessToken: 'tok',
      })
    ).rejects.toMatchObject({ code: 'DRIVE_IDENTITY_FILE_FORBIDDEN' });

    // Cross-workspace access rejected
    await expect(
      identityRegistry.resolveAuthorizedDriveFile({
        workspaceId: 'ws_other_tenant',
        firebaseUid: adminUid,
        isCompanyAdmin: true,
        driveFileId: adminFile.driveFileId,
      })
    ).rejects.toMatchObject({ code: 'DRIVE_IDENTITY_FILE_FORBIDDEN' });

    // Moving a file outside its registered parent folder fails closed (DRIVE_IDENTITY_PARENT_MISMATCH)
    const originalParent = mockDrive.nodes.get(staffFile.driveFileId)!.parents[0];
    mockDrive.nodes.get(staffFile.driveFileId)!.parents = ['attacker_moved_folder'];
    await expect(
      provisioner.downloadAuthorizedFile({
        workspaceId: wsId,
        authenticatedUserId: staffUid,
        isWorkspaceAdmin: false,
        driveFileId: staffFile.driveFileId,
        accessToken: 'tok',
      })
    ).rejects.toMatchObject({ code: 'DRIVE_IDENTITY_PARENT_MISMATCH' });

    // Restore parent and trash file -> rejected with 404, zero fallback by filename
    mockDrive.nodes.get(staffFile.driveFileId)!.parents = [originalParent];
    mockDrive.nodes.get(staffFile.driveFileId)!.trashed = true;
    await expect(
      provisioner.downloadAuthorizedFile({
        workspaceId: wsId,
        authenticatedUserId: staffUid,
        isWorkspaceAdmin: false,
        driveFileId: staffFile.driveFileId,
        accessToken: 'tok',
      })
    ).rejects.toMatchObject({ code: 'DRIVE_FILE_NOT_FOUND' });

    // Explicit delete removes Drive node and marks Firestore registry deleted
    await provisioner.deleteAuthorizedFile({
      workspaceId: wsId,
      authenticatedUserId: adminUid,
      isWorkspaceAdmin: true,
      driveFileId: adminFile.driveFileId,
      accessToken: 'tok',
    });
    expect(mockDrive.nodes.has(adminFile.driveFileId)).toBe(false);
    expect((await identityRegistry.getCanonicalFile(adminFile.driveFileId))?.status).toBe('deleted');
    await expect(
      provisioner.downloadAuthorizedFile({
        workspaceId: wsId,
        authenticatedUserId: adminUid,
        isWorkspaceAdmin: true,
        driveFileId: adminFile.driveFileId,
        accessToken: 'tok',
      })
    ).rejects.toMatchObject({ code: 'DRIVE_IDENTITY_FILE_DELETED' });
  });

  it('registers all 4 Stage 2 sync artifacts in Firestore workspace_drive_files and blocks stale PostgreSQL overrides', async () => {
    const { executor, repo, syncHub, identityRegistry, mockDrive } = await setupEnv();
    const wsId = 'ws_stage2_ids';
    const adminUid = 'uid_admin_s2';
    const rootId = 'root_s2_001';

    mockDrive.seedNode({
      id: rootId,
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
    });

    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
      identityRegistry,
      getLegacyRootFolderId: async () => ({
        rootFolderId: rootId,
        driveAccountEmail: 'owner@acme.test',
      }),
    });
    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'owner@acme.test',
      accessToken: 'tok',
    });

    await syncHub.commitOperation({
      workspaceId: wsId,
      operationId: 'op_s2_1',
      actorUid: adminUid,
      module: 'contacts',
      recordId: 'cnt_s2_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'cnt_s2_1', ownerId: adminUid, firstName: 'Linus', email: 'linus@acme.test' },
      clientCreatedAt: new Date().toISOString(),
    });

    const engine = createStage2DriveSyncEngine({
      executor,
      repository: repo,
      syncHub,
      identityRegistry,
      getAccessToken: async () => ({ accessToken: 'tok', email: 'owner@acme.test' }),
      fetchImpl: mockDrive.fetchImpl,
    });

    const syncRes = await engine.syncWorkspaceNow({ workspaceId: wsId, force: true });
    expect(syncRes.synced).toBe(true);
    expect(syncRes.filesUploaded.length).toBeGreaterThanOrEqual(4);

    const col = await repo.getCollectionSync(wsId, adminUid, 'contacts');
    expect(col?.syncStatus).toBe('synced');
    const artifactIds = [
      col!.schemaFileId!,
      col!.latestSnapshotFileId!,
      col!.journalFileId!,
      col!.manifestFileId!,
    ];
    for (const id of artifactIds) {
      const reg = await identityRegistry.getCanonicalFile(id);
      expect(reg).not.toBeNull();
      expect(reg?.workspaceId).toBe(wsId);
      expect(reg?.ownerUid).toBe(adminUid);
      expect(reg?.driveFileId).toBe(id);
      expect(reg?.status).toBe('active');
    }
    expect(isParquetBuffer(mockDrive.nodes.get(col!.latestSnapshotFileId!)!.bytes!)).toBe(true);

    // Tamper PostgreSQL with a stale root_folder_id — both provisioner and sync engine MUST fail closed
    await executor.query(
      `UPDATE workspace_drive_connections SET root_folder_id = 'stale_pg_root' WHERE workspace_id = $1`,
      [wsId]
    );
    await expect(
      provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: wsId,
        adminUid,
        googleAccountId: 'owner@acme.test',
        accessToken: 'tok',
      })
    ).rejects.toMatchObject({ code: 'DRIVE_IDENTITY_MISMATCH' });

    const mismatchSync = await engine.syncWorkspaceNow({ workspaceId: wsId, force: true });
    expect(mismatchSync.synced).toBe(false);
    expect(mismatchSync.errorCode).toBe('DRIVE_IDENTITY_MISMATCH');
  });

  it('fails closed when Firestore canonical registration fails during upload and deduplicates reads with request-scoped cache', async () => {
    const { repo, identityRegistry, mockDrive } = await setupEnv();
    const wsId = 'ws_fail_closed';
    const adminUid = 'uid_fail_closed';
    const rootId = 'root_fail_closed';

    mockDrive.seedNode({
      id: rootId,
      name: 'Veylo CRM',
      mimeType: DRIVE_FOLDER_MIME,
      parents: ['root'],
      trashed: false,
    });

    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
      identityRegistry,
      getLegacyRootFolderId: async () => ({
        rootFolderId: rootId,
        driveAccountEmail: 'admin@acme.test',
      }),
    });
    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: wsId,
      adminUid,
      googleAccountId: 'admin@acme.test',
      accessToken: 'tok',
    });

    // Inject failing Firestore registry for upload
    const failingRegistry = {
      ...identityRegistry,
      registerCanonicalDriveFile: async () => {
        throw new DriveIdentityError(503, 'DRIVE_IDENTITY_UNAVAILABLE', 'Simulated Firestore outage');
      },
    };
    const failingProvisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: mockDrive.fetchImpl,
      identityRegistry: failingRegistry,
    });

    await expect(
      failingProvisioner.uploadFileToAuthorizedSubfolder({
        workspaceId: wsId,
        authenticatedUserId: adminUid,
        subfolder: 'crm',
        filename: 'report.pdf',
        contentType: 'application/pdf',
        bytes: Buffer.from('PDF_DATA', 'utf8'),
        accessToken: 'tok',
      })
    ).rejects.toMatchObject({ code: 'DRIVE_IDENTITY_UNAVAILABLE' });

    // PG must NOT claim the file succeeded when Firestore registration failed
    const pgFiles = await repo.listDriveFilesForWorkspace(wsId);
    expect(pgFiles).toHaveLength(0);

    // Missing Firestore mapping fails closed without silent fallback
    const emptyRegistry = createDriveIdentityRegistry(() => createInMemoryDriveIdentityFirestore());
    await expect(
      emptyRegistry.resolveUserDriveContext({ workspaceId: wsId, firebaseUid: adminUid })
    ).rejects.toMatchObject({ code: 'DRIVE_IDENTITY_WORKSPACE_MISSING' });

    // Request-scoped resolver performs exactly 1 workspace read and 1 user read across repeated calls
    const baseDb = createInMemoryDriveIdentityFirestore();
    const wsGetSpy = vi.fn();
    const userGetSpy = vi.fn();
    const spiedDb: DriveIdentityFirestoreLike = {
      collection(name: string) {
        const col = baseDb.collection(name);
        return {
          doc(id: string) {
            const ref = col.doc(id);
            return {
              async get() {
                if (name === 'workspaces') wsGetSpy(id);
                if (name === 'users') userGetSpy(id);
                return ref.get();
              },
              set: ref.set.bind(ref),
            };
          },
        };
      },
    };
    const spiedRegistry = createDriveIdentityRegistry(() => spiedDb);
    await spiedRegistry.recordWorkspaceDriveIdentity({
      workspaceId: wsId,
      rootFolderId: rootId,
      driveConnectionStatus: 'ready',
    });
    await spiedRegistry.recordUserDriveIdentity({
      firebaseUid: adminUid,
      workspaceId: wsId,
      driveFolderId: 'fld_admin_cached',
    });
    wsGetSpy.mockClear();
    userGetSpy.mockClear();

    const scoped = createRequestScopedDriveIdentityResolver(spiedRegistry);
    await scoped.resolveUserDriveContext({ workspaceId: wsId, firebaseUid: adminUid });
    await scoped.resolveUserDriveContext({ workspaceId: wsId, firebaseUid: adminUid });
    await scoped.resolveUserDriveContext({ workspaceId: wsId, firebaseUid: adminUid });
    expect(wsGetSpy).toHaveBeenCalledTimes(1);
    expect(userGetSpy).toHaveBeenCalledTimes(1);
  });

  it('locks Drive identity fields and workspace_drive_files strictly to server Admin SDK in firestore.rules', async () => {
    const rules = await fs.readFile('firestore.rules', 'utf8');

    // workspace_drive_files completely closed to all client SDK reads and writes
    const filesBlockMatch = rules.match(/match\s+\/workspace_drive_files\/\{driveFileId\}\s*\{[^}]*\}/);
    expect(filesBlockMatch?.[0]).toContain('allow read, write: if false;');

    // Workspace create & update block client mutation of Drive identity fields
    for (const field of [
      'workspaceId',
      'rootFolderId',
      'workspaceFolderId',
      'membersFolderId',
      'sharedFolderId',
      'driveConnectionStatus',
      'driveAccountEmail',
      'driveIdentityUpdatedAt',
    ]) {
      expect(rules).toContain(`!('${field}' in incoming())`);
      expect(rules).toContain(`!('${field}' in changed)`);
    }

    // User profile create & update block client mutation of Drive identity fields
    for (const field of ['workspaceId', 'driveFolderId', 'driveFolderUpdatedAt']) {
      expect(rules).toContain(`!('${field}' in incoming())`);
      expect(rules).toContain(`!('${field}' in incoming().diff(existing()).affectedKeys())`);
    }
  });
});
