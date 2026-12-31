import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { DRIVE_FOLDER_MIME, DriveFolderRepairError } from '../../src/lib/driveFolderRegistry';
import {
  getPostgresMigrationStatus,
  runPostgresSyncMigrations,
} from '../../src/lib/postgresMigrations';
import { createPgliteExecutor } from '../../src/lib/postgresPool';
import {
  WorkspaceDriveAccessError,
  createWorkspaceDriveProvisioner,
} from '../../src/lib/workspaceDriveProvisioner';
import { WorkspaceDriveRepository } from '../../src/lib/workspaceDriveRepository';

interface MockDriveNode {
  id: string;
  name: string;
  mimeType: string;
  trashed: boolean;
  parents: string[];
  appProperties: Record<string, string>;
  bytes?: Buffer;
}

function createMockGoogleDriveApi() {
  const nodes = new Map<string, MockDriveNode>();
  let seq = 1;
  let createCalls = 0;
  let failNextCreateCount = 0;
  let failOnCreateSubstring: string | null = null;

  const parseQuery = (rawQ: string) => {
    const q = decodeURIComponent(rawQ);
    const parentMatch = q.match(/'([^']+)'\s+in\s+parents/);
    const expectedParent = parentMatch ? parentMatch[1] : null;
    const appProps: Array<[string, string]> = [];
    const propRegex = /key='([^']+)'\s+and\s+value='([^']+)'/g;
    let m: RegExpExecArray | null;
    while ((m = propRegex.exec(q)) !== null) {
      appProps.push([m[1], m[2]]);
    }
    return { expectedParent, appProps };
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const method = (init?.method || 'GET').toUpperCase();

    // Multipart file upload
    if (url.pathname.startsWith('/upload/drive/v3/files') && method === 'POST') {
      const id = `file_${seq++}`;
      const bodyBuf = Buffer.isBuffer(init?.body)
        ? init.body
        : Buffer.from(String(init?.body || ''), 'utf8');
      const bodyStr = bodyBuf.toString('utf8');
      const metaMatch = bodyStr.match(/Content-Type: application\/json; charset=UTF-8\r\n\r\n(\{[^\r\n]+\})/);
      const meta = metaMatch ? (JSON.parse(metaMatch[1]) as {
        name?: string;
        parents?: string[];
        appProperties?: Record<string, string>;
      }) : {};
      const node: MockDriveNode = {
        id,
        name: meta.name || id,
        mimeType: 'application/octet-stream',
        trashed: false,
        parents: meta.parents || [],
        appProperties: meta.appProperties || {},
        bytes: bodyBuf,
      };
      nodes.set(id, node);
      return new Response(JSON.stringify(node), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // GET /drive/v3/files/{id}
    const byIdMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (byIdMatch && method === 'GET') {
      const id = decodeURIComponent(byIdMatch[1]);
      const node = nodes.get(id);
      if (!node) {
        return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
      }
      return new Response(JSON.stringify(node), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // List / search by appProperties
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const rawQ = url.searchParams.get('q') || '';
      const { expectedParent, appProps } = parseQuery(rawQ);
      const files = Array.from(nodes.values()).filter((node) => {
        if (node.trashed || node.mimeType !== DRIVE_FOLDER_MIME) return false;
        if (expectedParent && !node.parents.includes(expectedParent)) return false;
        for (const [k, v] of appProps) {
          if (node.appProperties[k] !== v) return false;
        }
        return true;
      });
      return new Response(JSON.stringify({ files }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // POST create folder
    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const payload = JSON.parse(String(init?.body || '{}')) as {
        name: string;
        mimeType: string;
        parents?: string[];
        appProperties?: Record<string, string>;
      };
      if (failNextCreateCount > 0) {
        failNextCreateCount -= 1;
        return new Response(JSON.stringify({ error: { message: 'Transient Drive 503' } }), { status: 503 });
      }
      if (failOnCreateSubstring && payload.name.includes(failOnCreateSubstring)) {
        return new Response(JSON.stringify({ error: { message: 'Simulated folder create failure' } }), {
          status: 500,
        });
      }
      createCalls += 1;
      const id = `fld_${seq++}`;
      const node: MockDriveNode = {
        id,
        name: payload.name,
        mimeType: payload.mimeType,
        trashed: false,
        parents: payload.parents || [],
        appProperties: payload.appProperties || {},
      };
      nodes.set(id, node);
      return new Response(JSON.stringify(node), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: { message: `Unhandled mock URL: ${method} ${urlStr}` } }), {
      status: 400,
    });
  };

  return {
    nodes,
    fetchImpl,
    getCreateCalls: () => createCalls,
    injectDuplicateNameFolder(name: string, parentId: string, appProps: Record<string, string> = {}) {
      const id = `dup_${seq++}`;
      nodes.set(id, {
        id,
        name,
        mimeType: DRIVE_FOLDER_MIME,
        trashed: false,
        parents: [parentId],
        appProperties: appProps,
      });
      return id;
    },
    renameFolder(id: string, newName: string) {
      const node = nodes.get(id);
      if (node) node.name = newName;
    },
    setFailNextCreates(count: number) {
      failNextCreateCount = count;
    },
    setFailOnCreateSubstring(substr: string | null) {
      failOnCreateSubstring = substr;
    },
  };
}

describe('Stage 2 — Workspace-Rooted Google Drive Folder Architecture (PostgreSQL / PGlite)', () => {
  let db: PGlite | null = null;

  afterEach(async () => {
    if (db) {
      await db.close();
      db = null;
    }
  });

  async function setupDb() {
    db = new PGlite();
    const executor = createPgliteExecutor(db);
    await runPostgresSyncMigrations(executor);
    const repo = new WorkspaceDriveRepository(executor);
    return { executor, repo };
  }

  it('applies migration v4 cleanly with all canonical Drive tables and UNIQUE(workspace_id, user_id)', async () => {
    const { executor } = await setupDb();
    const status = await getPostgresMigrationStatus(executor);
    expect(status.upToDate).toBe(true);
    expect(status.currentVersion).toBeGreaterThanOrEqual(4);
    expect(status.missingTables).toEqual([]);

    // Verify UNIQUE(workspace_id, user_id) rejects direct duplicate inserts
    await executor.query(
      `INSERT INTO workspace_drive_connections (workspace_id, connection_status) VALUES ('ws_1', 'disconnected')`
    );
    await executor.query(
      `INSERT INTO workspace_member_drive_folders (workspace_id, user_id, provision_status)
       VALUES ('ws_1', 'uid_staff_1', 'pending_drive_connection')`
    );
    await expect(
      executor.query(
        `INSERT INTO workspace_member_drive_folders (workspace_id, user_id, provision_status)
         VALUES ('ws_1', 'uid_staff_1', 'pending_drive_connection')`
      )
    ).rejects.toThrow();
  });

  it('provisions Veylo / Workspace_{id} / Members / Admin_{uid} + 5 subfolders + WorkspaceShared idempotently', async () => {
    const { repo } = await setupDb();
    const drive = createMockGoogleDriveApi();
    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: drive.fetchImpl,
    });

    const first = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: 'ws_acme',
      adminUid: 'admin_001',
      googleAccountId: 'admin@acme.test',
      encryptedRefreshTokenReference: 'workspaces/ws_acme/byos_tokens/google-drive',
      accessToken: 'tok_test',
    });

    expect(first.connection.connectionStatus).toBe('ready');
    expect(first.connection.rootFolderId).toBeTruthy();
    expect(first.connection.workspaceRootFolderId).toBeTruthy();
    expect(first.connection.membersFolderId).toBeTruthy();
    expect(first.sharedFolders.sharedRootFolderId).toBeTruthy();
    expect(first.sharedFolders.sharedFilesFolderId).toBeTruthy();
    expect(first.sharedFolders.sharedDocumentsFolderId).toBeTruthy();
    expect(first.adminFolder.memberRootFolderId).toBeTruthy();
    expect(first.adminFolder.crmFolderId).toBeTruthy();
    expect(first.adminFolder.importsFolderId).toBeTruthy();
    expect(first.adminFolder.attachmentsFolderId).toBeTruthy();
    expect(first.adminFolder.exportsFolderId).toBeTruthy();
    expect(first.adminFolder.documentsFolderId).toBeTruthy();

    // Verify exact Drive parent chain
    const wsNode = drive.nodes.get(first.connection.workspaceRootFolderId!)!;
    const membersNode = drive.nodes.get(first.connection.membersFolderId!)!;
    const sharedNode = drive.nodes.get(first.sharedFolders.sharedRootFolderId!)!;
    const adminNode = drive.nodes.get(first.adminFolder.memberRootFolderId!)!;
    expect(wsNode.parents).toEqual([first.connection.rootFolderId]);
    expect(membersNode.parents).toEqual([first.connection.workspaceRootFolderId]);
    expect(sharedNode.parents).toEqual([first.connection.workspaceRootFolderId]);
    expect(adminNode.parents).toEqual([first.connection.membersFolderId]);

    const createsAfterFirst = drive.getCreateCalls();
    expect(createsAfterFirst).toBe(12); // Veylo + Workspace + Members + Shared + 2 shared subs + Admin + 5 member subs

    // Second run must be 100% idempotent — ZERO new Drive folders
    const second = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: 'ws_acme',
      adminUid: 'admin_001',
      accessToken: 'tok_test',
    });
    expect(drive.getCreateCalls()).toBe(createsAfterFirst);
    expect(second.connection.workspaceRootFolderId).toBe(first.connection.workspaceRootFolderId);
    expect(second.adminFolder.memberRootFolderId).toBe(first.adminFolder.memberRootFolderId);
    expect(second.reusedExistingWorkspaceRoot).toBe(true);
  });

  it('creates independent Staff folders under the SAME workspace root and isolates uploads strictly by UID', async () => {
    const { repo } = await setupDb();
    const drive = createMockGoogleDriveApi();
    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: drive.fetchImpl,
    });

    const root = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: 'ws_iso',
      adminUid: 'admin_uid',
      accessToken: 'tok_test',
    });

    const staff1 = await provisioner.provisionMemberFolder({
      workspaceId: 'ws_iso',
      userId: 'staff_uid_1',
      role: 'company_staff',
      accessToken: 'tok_test',
    });
    const staff2 = await provisioner.provisionMemberFolder({
      workspaceId: 'ws_iso',
      userId: 'staff_uid_2',
      role: 'company_staff',
      accessToken: 'tok_test',
    });

    expect(staff1.status).toBe('completed');
    expect(staff2.status).toBe('completed');
    expect(staff1.workspaceRootFolderId).toBe(root.connection.workspaceRootFolderId);
    expect(staff2.workspaceRootFolderId).toBe(root.connection.workspaceRootFolderId);
    expect(staff1.memberFolder.memberRootFolderId).not.toBe(staff2.memberFolder.memberRootFolderId);
    expect(staff1.memberFolder.memberRootFolderId).not.toBe(root.adminFolder.memberRootFolderId);

    // Upload CSV into Staff 1 Imports and verify parent ID matches Staff 1 Imports strictly
    const csvRecord = await provisioner.uploadFileToAuthorizedSubfolder({
      workspaceId: 'ws_iso',
      authenticatedUserId: 'staff_uid_1',
      subfolder: 'imports',
      filename: 'leads.csv',
      contentType: 'text/csv',
      bytes: Buffer.from('name,email\nAlice,alice@example.com\n', 'utf8'),
      accessToken: 'tok_test',
    });
    expect(csvRecord.parentFolderId).toBe(staff1.memberFolder.importsFolderId);
    expect(csvRecord.ownerUid).toBe('staff_uid_1');
    expect(csvRecord.sha256Checksum).toMatch(/^[a-f0-9]{64}$/);

    // Path traversal must fail closed
    await expect(
      provisioner.uploadFileToAuthorizedSubfolder({
        workspaceId: 'ws_iso',
        authenticatedUserId: 'staff_uid_1',
        subfolder: 'attachments',
        filename: '../secret.pdf',
        contentType: 'application/pdf',
        bytes: Buffer.from('pdf', 'utf8'),
        accessToken: 'tok_test',
      })
    ).rejects.toBeInstanceOf(WorkspaceDriveAccessError);

    // Staff cannot access shared folder without allowShared=true
    await expect(
      provisioner.resolveAuthorizedMemberSubfolder({
        workspaceId: 'ws_iso',
        authenticatedUserId: 'staff_uid_1',
        requestedSubfolder: 'shared_files',
        allowShared: false,
      })
    ).rejects.toMatchObject({ status: 403, code: 'SHARED_FOLDER_FORBIDDEN' });

    // Unknown user in workspace cannot access any folder
    await expect(
      provisioner.resolveAuthorizedMemberSubfolder({
        workspaceId: 'ws_iso',
        authenticatedUserId: 'intruder_uid',
        requestedSubfolder: 'crm',
      })
    ).rejects.toMatchObject({ status: 404, code: 'MEMBER_FOLDER_NOT_PROVISIONED' });
  });

  it('ignores duplicate same-name folders and survives folder renames using stored canonical Drive IDs', async () => {
    const { repo } = await setupDb();
    const drive = createMockGoogleDriveApi();
    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: drive.fetchImpl,
    });

    const root = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: 'ws_dup',
      adminUid: 'admin_dup',
      accessToken: 'tok_test',
    });
    const staff = await provisioner.provisionMemberFolder({
      workspaceId: 'ws_dup',
      userId: 'staff_dup',
      role: 'company_staff',
      accessToken: 'tok_test',
    });

    // Inject decoy folders with identical display names
    const decoyWs = drive.injectDuplicateNameFolder('Workspace_ws_dup', root.connection.rootFolderId!);
    const decoyStaff = drive.injectDuplicateNameFolder(
      'Staff_staff_dup',
      root.connection.membersFolderId!
    );
    expect(decoyWs).not.toBe(root.connection.workspaceRootFolderId);
    expect(decoyStaff).not.toBe(staff.memberFolder.memberRootFolderId);

    // Rename ALL canonical folders in Google Drive
    drive.renameFolder(root.connection.rootFolderId!, 'Renamed By Customer Root');
    drive.renameFolder(root.connection.workspaceRootFolderId!, 'My Renamed Company');
    drive.renameFolder(staff.memberFolder.memberRootFolderId!, 'John Doe Renamed');
    drive.renameFolder(staff.memberFolder.importsFolderId!, 'My CSVs');

    const resolvedImports = await provisioner.resolveAuthorizedMemberSubfolder({
      workspaceId: 'ws_dup',
      authenticatedUserId: 'staff_dup',
      requestedSubfolder: 'imports',
    });
    expect(resolvedImports.folderId).toBe(staff.memberFolder.importsFolderId);

    const reconcile = await provisioner.reconcileWorkspaceFolders({
      workspaceId: 'ws_dup',
      accessToken: 'tok_test',
    });
    expect(reconcile.ok).toBe(true);
    expect(reconcile.issues).toEqual([]);
  });

  it('queues pending Staff folders accepted BEFORE Drive connect and auto-provisions them when Admin connects Drive', async () => {
    const { repo } = await setupDb();
    const drive = createMockGoogleDriveApi();
    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: drive.fetchImpl,
    });

    // Staff accepts invite while Drive is NOT connected yet
    const pendingRes = await provisioner.provisionMemberFolder({
      workspaceId: 'ws_pending',
      userId: 'staff_early',
      role: 'company_staff',
      accessToken: null,
    });
    expect(pendingRes.status).toBe('pending_drive_connection');
    expect(pendingRes.memberFolder.provisionStatus).toBe('pending_drive_connection');
    expect(pendingRes.memberFolder.memberRootFolderId).toBeNull();

    // Admin now connects Drive
    const root = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: 'ws_pending',
      adminUid: 'admin_late',
      accessToken: 'tok_test',
    });
    const backfill = await provisioner.provisionPendingMembersAfterConnect({
      workspaceId: 'ws_pending',
      accessToken: 'tok_test',
    });
    expect(backfill.failed).toEqual([]);
    expect(backfill.succeeded).toHaveLength(1);
    expect(backfill.succeeded[0].userId).toBe('staff_early');
    expect(backfill.succeeded[0].provisionStatus).toBe('completed');
    expect(
      drive.nodes.get(backfill.succeeded[0].memberRootFolderId!)?.parents
    ).toEqual([root.connection.membersFolderId]);
  });

  it('recovers cleanly via appProperties when a PG write fails after Drive folder creation (zero duplicates)', async () => {
    const { executor, repo } = await setupDb();
    const drive = createMockGoogleDriveApi();

    // Simulate PG failure on upsertMemberFolder once after Drive already created the folders
    let failOnce = true;
    const origUpsert = repo.upsertMemberFolder.bind(repo);
    repo.upsertMemberFolder = async (input) => {
      if (failOnce && input.userId === 'staff_recover' && input.provisionStatus === 'completed') {
        failOnce = false;
        throw new Error('Simulated PG transient disconnect');
      }
      return origUpsert(input);
    };

    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: drive.fetchImpl,
    });

    await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: 'ws_rec',
      adminUid: 'admin_rec',
      accessToken: 'tok_test',
    });

    await expect(
      provisioner.provisionMemberFolder({
        workspaceId: 'ws_rec',
        userId: 'staff_recover',
        role: 'company_staff',
        accessToken: 'tok_test',
      })
    ).rejects.toThrow('Simulated PG transient disconnect');

    const createsAfterCrash = drive.getCreateCalls();

    // Retry — must recover the exact Drive folders created before the PG failure, ZERO new creates!
    const retry = await provisioner.provisionMemberFolder({
      workspaceId: 'ws_rec',
      userId: 'staff_recover',
      role: 'company_staff',
      accessToken: 'tok_test',
    });
    expect(retry.status).toBe('completed');
    expect(drive.getCreateCalls()).toBe(createsAfterCrash);

    const rowCount = await executor.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM workspace_member_drive_folders WHERE workspace_id = 'ws_rec' AND user_id = 'staff_recover'`
    );
    expect(Number(rowCount.rows[0].c)).toBe(1);
  });

  it('fails closed if multiple duplicate folders share identical appProperties (never guesses by search order)', async () => {
    const { repo } = await setupDb();
    const drive = createMockGoogleDriveApi();
    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: drive.fetchImpl,
    });

    drive.injectDuplicateNameFolder('Veylo CRM', 'root', {
      veyloScope: 'veylo_global_root',
      veyloNodeKey: 'veylo_root',
    });
    drive.injectDuplicateNameFolder('Veylo CRM', 'root', {
      veyloScope: 'veylo_global_root',
      veyloNodeKey: 'veylo_root',
    });

    await expect(
      provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_ambig',
        adminUid: 'admin_ambig',
        accessToken: 'tok_test',
      })
    ).rejects.toBeInstanceOf(DriveFolderRepairError);
  });

  it('handles Staff departure without deleting folders, replacement Staff gets new folder, and Admin replacement preserves all IDs', async () => {
    const { repo } = await setupDb();
    const drive = createMockGoogleDriveApi();
    const provisioner = createWorkspaceDriveProvisioner({
      repository: repo,
      fetchImpl: drive.fetchImpl,
    });

    const initial = await provisioner.provisionWorkspaceRootAndAdmin({
      workspaceId: 'ws_life',
      adminUid: 'admin_v1',
      accessToken: 'tok_test',
    });
    const staff1 = await provisioner.provisionMemberFolder({
      workspaceId: 'ws_life',
      userId: 'staff_leaving',
      role: 'company_staff',
      accessToken: 'tok_test',
    });

    // Staff departs
    const revoked = await provisioner.handleStaffDeparture({
      workspaceId: 'ws_life',
      departingUserId: 'staff_leaving',
    });
    expect(revoked?.accessStatus).toBe('revoked');
    expect(revoked?.memberRootFolderId).toBe(staff1.memberFolder.memberRootFolderId);
    // Drive folder still exists (never deleted!)
    expect(drive.nodes.has(staff1.memberFolder.memberRootFolderId!)).toBe(true);

    // Departed staff immediately blocked
    await expect(
      provisioner.resolveAuthorizedMemberSubfolder({
        workspaceId: 'ws_life',
        authenticatedUserId: 'staff_leaving',
        requestedSubfolder: 'crm',
      })
    ).rejects.toMatchObject({ status: 403, code: 'MEMBER_ACCESS_REVOKED' });

    // Replacement staff gets a brand new folder under the same workspace root
    const staff2 = await provisioner.provisionMemberFolder({
      workspaceId: 'ws_life',
      userId: 'staff_replacement',
      role: 'company_staff',
      accessToken: 'tok_test',
    });
    expect(staff2.memberFolder.memberRootFolderId).not.toBe(staff1.memberFolder.memberRootFolderId);
    expect(staff2.workspaceRootFolderId).toBe(initial.connection.workspaceRootFolderId);

    // Admin replacement keeps workspace ID, root ID, Members ID, Shared IDs, and all existing member folders!
    const replacedAdmin = await provisioner.replaceCompanyAdmin({
      workspaceId: 'ws_life',
      newAdminUid: 'admin_v2',
      accessToken: 'tok_test',
    });
    expect(replacedAdmin.connection.workspaceRootFolderId).toBe(initial.connection.workspaceRootFolderId);
    expect(replacedAdmin.connection.membersFolderId).toBe(initial.connection.membersFolderId);
    expect(replacedAdmin.sharedFolders.sharedRootFolderId).toBe(
      initial.sharedFolders.sharedRootFolderId
    );
    expect(replacedAdmin.connection.connectedByUserId).toBe('admin_v2');
    expect(replacedAdmin.adminFolder.memberRootFolderId).not.toBe(
      initial.adminFolder.memberRootFolderId
    );
    const oldAdminFolderStillThere = await repo.getMemberFolder('ws_life', 'admin_v1');
    expect(oldAdminFolderStillThere?.memberRootFolderId).toBe(
      initial.adminFolder.memberRootFolderId
    );
  });

  it('keeps firestore.rules strictly blocking client access to CRM data, OAuth tokens, and byos_folders', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    expect(rules).toMatch(/match \/byos_tokens\/\{tokenId\}\s*\{\s*allow read, write: if false;/);
    expect(rules).toMatch(/match \/byos_folders\/\{folderDocId\}\s*\{\s*allow read, write: if false;/);
    expect(rules).toMatch(/match \/byos_google_tokens\/\{tokenId\}\s*\{\s*allow read, write: if false;/);
    expect(rules).toMatch(/match \/contacts\/\{contactId\}\s*\{\s*allow read, write: if false;/);
    expect(rules).toMatch(/match \/companies\/\{companyId\}\s*\{\s*allow read, write: if false;/);
    expect(rules).toMatch(/match \/deals\/\{dealId\}\s*\{\s*allow read, write: if false;/);
  });

  it('never leaks raw Google Drive accessToken in OAuth callback postMessage payload', () => {
    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
    const match = serverSrc.match(
      /renderOAuthCallbackHtml\(\s*\{\s*type: 'VEYLO_OAUTH_SUCCESS',\s*provider: 'google-drive',[\s\S]{0,240}\},\s*targetOrigin/
    );
    expect(match).toBeTruthy();
    expect(match![0]).not.toContain('accessToken: tokenData.access_token');
    expect(match![0]).toContain('verified: true');
  });
});
