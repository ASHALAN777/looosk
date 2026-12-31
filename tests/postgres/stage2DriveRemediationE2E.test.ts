import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server.ts';
import { createByosWorkspaceCoordinator } from '../../src/lib/byosExclusivity.ts';
import {
  createDriveIdentityRegistry,
  createInMemoryDriveIdentityFirestore,
} from '../../src/lib/driveIdentityRegistry.ts';
import {
  createGoogleByosTokenStore,
  type DurableCredentialBackend,
  type EncryptedCredentialEnvelope,
} from '../../src/lib/googleByosTokens.ts';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations.ts';
import { createPgliteExecutor, type PostgresExecutor } from '../../src/lib/postgresPool.ts';
import { createServerByosBroker } from '../../src/lib/serverByosBroker.ts';
import { WorkspaceDriveRepository } from '../../src/lib/workspaceDriveRepository.ts';

function createMemoryTokenBackend(): DurableCredentialBackend {
  const map = new Map<string, EncryptedCredentialEnvelope>();
  return {
    name: 'test-memory',
    async put(storageKey, envelope) {
      map.set(storageKey, envelope);
    },
    async get(storageKey) {
      return map.get(storageKey) ?? null;
    },
    async delete(storageKey) {
      map.delete(storageKey);
    },
    async deleteByWorkspace(workspaceId) {
      for (const [k, v] of map.entries()) {
        if (v.workspaceId === workspaceId) {
          map.delete(k);
        }
      }
    },
  };
}

interface MockDriveNode {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  appProperties: Record<string, string>;
  trashed: boolean;
  content?: string;
}

function createMockDriveServer() {
  let seq = 1;
  const nodes = new Map<string, MockDriveNode>();
  let failFolderCreateStatus: number | null = null;
  let failAllDriveStatus: number | null = null;
  const createdFolderNames: string[] = [];

  const handleFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = String(init?.method || 'GET').toUpperCase();

    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(
        JSON.stringify({
          access_token: 'mock-access-token',
          refresh_token: 'mock-refresh-token',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('googleapis.com/drive/v3/about')) {
      return new Response(
        JSON.stringify({ user: { emailAddress: 'owner@acme.test' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (failAllDriveStatus !== null && url.includes('googleapis.com/drive/v3/files')) {
      return new Response(
        JSON.stringify({ error: { message: `Simulated Drive auth failure ${failAllDriveStatus}` } }),
        { status: failAllDriveStatus, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // List / query files or folders
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?') && method === 'GET') {
      const parsed = new URL(url);
      const q = parsed.searchParams.get('q') || '';
      const all = Array.from(nodes.values()).filter((n) => !n.trashed);
      const filtered = all.filter((n) => {
        if (q.includes("mimeType = 'application/vnd.google-apps.folder'") || q.includes("mimeType='application/vnd.google-apps.folder'")) {
          if (n.mimeType !== 'application/vnd.google-apps.folder') return false;
        }
        const parentMatch = q.match(/'([^']+)' in parents/);
        if (parentMatch && !n.parents.includes(parentMatch[1])) return false;
        const nameMatch = q.match(/name\s*=\s*'([^']+)'/);
        if (nameMatch && n.name !== nameMatch[1]) return false;
        const propRegex = /appProperties has \{ key='([^']+)' and value='([^']+)' \}/g;
        let m: RegExpExecArray | null;
        while ((m = propRegex.exec(q)) !== null) {
          if (n.appProperties[m[1]] !== m[2]) return false;
        }
        return true;
      });
      return new Response(
        JSON.stringify({
          files: filtered.map((f) => ({
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            trashed: f.trashed,
            parents: f.parents,
            appProperties: f.appProperties,
            modifiedTime: '2026-12-30T00:00:00.000Z',
            version: '1',
          })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Create folder (JSON)
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?') && method === 'POST') {
      if (failFolderCreateStatus !== null) {
        return new Response(
          JSON.stringify({ error: { message: `Simulated Drive failure ${failFolderCreateStatus}` } }),
          { status: failFolderCreateStatus, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const body = JSON.parse(String(init?.body || '{}')) as {
        name: string;
        mimeType: string;
        parents?: string[];
        appProperties?: Record<string, string>;
      };
      const id = `drv_${seq++}`;
      const node: MockDriveNode = {
        id,
        name: body.name,
        mimeType: body.mimeType,
        parents: body.parents || [],
        appProperties: body.appProperties || {},
        trashed: false,
      };
      nodes.set(id, node);
      createdFolderNames.push(body.name);
      return new Response(JSON.stringify(node), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Multipart file upload
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart') && method === 'POST') {
      const raw = String(init?.body || '');
      const jsonMatch = raw.match(/Content-Type: application\/json; charset=UTF-8\r\n\r\n(\{[^\r\n]+\})/);
      const meta = jsonMatch ? (JSON.parse(jsonMatch[1]) as { name: string; parents?: string[]; mimeType?: string }) : { name: 'file.json' };
      const id = `file_${seq++}`;
      const node: MockDriveNode = {
        id,
        name: meta.name,
        mimeType: meta.mimeType || 'application/json',
        parents: meta.parents || [],
        appProperties: {},
        trashed: false,
        content: raw,
      };
      nodes.set(id, node);
      return new Response(
        JSON.stringify({
          id,
          name: node.name,
          modifiedTime: '2026-12-30T00:00:00.000Z',
          version: '1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Get node by ID
    const getMatch = url.match(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([^?]+)/);
    if (getMatch && method === 'GET') {
      const id = decodeURIComponent(getMatch[1]);
      const node = nodes.get(id);
      if (!node || node.trashed) {
        return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify(node), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
  };

  return {
    nodes,
    createdFolderNames,
    setFailFolderCreateStatus(status: number | null) {
      failFolderCreateStatus = status;
    },
    setFailAllDriveStatus(status: number | null) {
      failAllDriveStatus = status;
    },
    fetch: handleFetch,
  };
}

describe('Stage 2 Google Drive BYOS remediation (PGlite-backed)', () => {
  let db: PGlite;
  let executor: PostgresExecutor;
  let repo: WorkspaceDriveRepository;

  beforeAll(async () => {
    db = new PGlite();
    executor = createPgliteExecutor(db);
    await runPostgresSyncMigrations(executor);
    repo = new WorkspaceDriveRepository(executor);
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await db.query('DELETE FROM workspace_drive_files');
    await db.query('DELETE FROM workspace_shared_drive_folders');
    await db.query('DELETE FROM workspace_member_drive_folders');
    await db.query('DELETE FROM workspace_drive_connections');
    await db.query('DELETE FROM oauth_pending_states');
  });

  it('markConnectionStatus upserts when row does not exist yet and preserves folder IDs on update', async () => {
    const inserted = await repo.markConnectionStatus('ws_new_1', 'provisioning_failed', {
      lastError: 'Temporary Drive 503',
      connectedByUserId: 'owner_1',
    });
    expect(inserted).not.toBeNull();
    expect(inserted?.connectionStatus).toBe('provisioning_failed');
    expect(inserted?.lastError).toBe('Temporary Drive 503');

    await repo.upsertConnection({
      workspaceId: 'ws_new_1',
      rootFolderId: 'drv_root',
      workspaceRootFolderId: 'drv_ws',
      membersFolderId: 'drv_members',
      connectionStatus: 'ready',
      encryptedRefreshTokenReference: 'ref_1',
      connectedByUserId: 'owner_1',
    });

    const updated = await repo.markConnectionStatus('ws_new_1', 'provisioning_failed', {
      lastError: 'Transient error',
    });
    expect(updated?.rootFolderId).toBe('drv_root');
    expect(updated?.workspaceRootFolderId).toBe('drv_ws');
    expect(updated?.encryptedRefreshTokenReference).toBe('ref_1');
    expect(updated?.connectionStatus).toBe('provisioning_failed');
  });

  it('allows workspace owner without role claim to run Company Admin routes while blocking staff/admin_staff', async () => {
    const mockDrive = createMockDriveServer();
    const tokenStore = createGoogleByosTokenStore({
      backend: createMemoryTokenBackend(),
      encryptionSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    });
    const coordinator = createByosWorkspaceCoordinator({ tokenStore });
    const app = await createApp({
      enableVite: false,
      postgresExecutor: executor,
      firestoreApi: {
        isWorkspacePassActive: async () => true,
        isWorkspaceSuspended: async () => false,
      },
      googleByosTokenStore: tokenStore,
      byosCoordinator: coordinator,
      oauthFetch: mockDrive.fetch,
      oauthCredentials: {
        googleClientId: 'cid',
        googleClientSecret: 'csecret',
      },
      appBaseUrl: 'https://veylo.example.test',
      verifyMasterToken: async (tok) => {
        if (tok === 'owner-no-role-claim') {
          return {
            uid: 'ws_owner_1',
            email: 'owner@acme.test',
            emailVerified: true,
            status: 'active',
          };
        }
        if (tok === 'staff-tok') {
          return {
            uid: 'staff_1',
            email: 'staff@acme.test',
            emailVerified: true,
            role: 'company_staff',
            companyId: 'ws_owner_1',
            status: 'active',
          };
        }
        if (tok === 'admin-staff-tok') {
          return {
            uid: 'support_1',
            email: 'support@veylo.test',
            emailVerified: true,
            role: 'admin_staff',
            status: 'active',
          };
        }
        return null;
      },
      checkWorkspaceMember: async (wsId, uid) => {
        if (wsId === 'ws_owner_1' && uid === 'ws_owner_1') return 'owner';
        if (wsId === 'ws_owner_1' && uid === 'staff_1') return 'active';
        return 'none';
      },
    });

    // Owner WITHOUT role: 'company_admin' claim must NOT get 403 on admin routes!
    const foldersRes = await request(app)
      .get('/api/byos/ws_owner_1/drive/folders')
      .set('Authorization', 'Bearer owner-no-role-claim');
    expect(foldersRes.status).toBe(200);

    const archiveRes = await request(app)
      .post('/api/workspaces/ws_owner_1/sync/archive-now')
      .set('Authorization', 'Bearer owner-no-role-claim')
      .send({});
    // 409 cloud_disconnected is expected because Drive isn't connected yet — NOT 403 Forbidden!
    expect(archiveRes.status).toBe(409);

    // Staff & admin_staff MUST still be denied with 403
    await request(app)
      .post('/api/workspaces/ws_owner_1/sync/archive-now')
      .set('Authorization', 'Bearer staff-tok')
      .send({})
      .expect(403);

    await request(app)
      .get('/api/byos/ws_owner_1/drive/folders')
      .set('Authorization', 'Bearer admin-staff-tok')
      .expect(403);
  });

  it('distinguishes provisioning_failed vs needs_reconnect, reads Stage 2 status, retries without re-OAuth, and routes broker to Stage 2 CRM folder', async () => {
    const mockDrive = createMockDriveServer();
    const tokenStore = createGoogleByosTokenStore({
      backend: createMemoryTokenBackend(),
      encryptionSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    });
    const coordinator = createByosWorkspaceCoordinator({ tokenStore });
    const identityFirestore = createInMemoryDriveIdentityFirestore();
    const driveIdentityRegistry = createDriveIdentityRegistry(() => identityFirestore);
    const app = await createApp({
      enableVite: false,
      postgresExecutor: executor,
      driveIdentityRegistry,
      firestoreApi: {
        isWorkspacePassActive: async () => true,
        isWorkspaceSuspended: async () => false,
      },
      googleByosTokenStore: tokenStore,
      byosCoordinator: coordinator,
      oauthFetch: mockDrive.fetch,
      oauthCredentials: {
        googleClientId: 'cid',
        googleClientSecret: 'csecret',
      },
      appBaseUrl: 'https://veylo.example.test',
      verifyMasterToken: async (tok) =>
        tok === 'owner-tok'
          ? {
              uid: 'ws_s2_owner',
              email: 'owner@acme.test',
              emailVerified: true,
              status: 'active',
            }
          : null,
      checkWorkspaceMember: async (wsId, uid) =>
        wsId === 'ws_s2_owner' && uid === 'ws_s2_owner' ? 'owner' : 'none',
    });

    // 1. Start OAuth & fail folder creation with 503 (NOT auth error!)
    mockDrive.setFailFolderCreateStatus(503);
    const authUrlRes = await request(app)
      .get('/api/byos/google/auth-url')
      .set('Authorization', 'Bearer owner-tok')
      .query({ origin: 'https://veylo.example.test' })
      .expect(200);
    const state = new URL(authUrlRes.body.url).searchParams.get('state')!;
    const cbFail = await request(app)
      .get('/api/byos/google/callback')
      .query({ code: 'code-1', state })
      .expect(502);
    expect(cbFail.text).toContain('VEYLO_OAUTH_ERROR');
    expect(cbFail.text).toContain('"connectionStatus":"provisioning_failed"');
    expect(cbFail.text).toContain('"retryableProvisioning":true');

    // Token MUST remain saved; PG MUST show provisioning_failed (NOT needs_reconnect)
    const connAfterFail = await repo.getConnection('ws_s2_owner');
    expect(connAfterFail?.connectionStatus).toBe('provisioning_failed');

    // /api/byos/google/status MUST report tokenAvailable=true, connected=false, provisioningStatus='provisioning_failed'
    const googleStatusFail = await request(app)
      .get('/api/byos/google/status')
      .set('Authorization', 'Bearer owner-tok')
      .expect(200);
    expect(googleStatusFail.body).toMatchObject({
      connected: false,
      tokenAvailable: true,
      provisioningStatus: 'provisioning_failed',
      retryableProvisioning: true,
      errorCode: 'DRIVE_PROVISIONING_FAILED',
    });

    // /api/byos/:workspaceId/status MUST NOT falsely report connected=true
    const wsStatusFail = await request(app)
      .get('/api/byos/ws_s2_owner/status')
      .set('Authorization', 'Bearer owner-tok')
      .expect(200);
    expect(wsStatusFail.body.connected).toBe(false);
    expect(wsStatusFail.body.tokenStored).toBe(true);
    expect(wsStatusFail.body.driveProvisioning?.status).toBe('provisioning_failed');

    // Broker MUST return null while Stage 2 is provisioning_failed (never fall back to legacy `Veylo CRM`)
    const standaloneBroker = createServerByosBroker({
      tokenStore,
      byosCoordinator: coordinator,
      oauthFetch: mockDrive.fetch,
      getStage2DriveRepository: () => repo,
    });
    expect(await standaloneBroker.resolveActiveCloudConnection('ws_s2_owner')).toBeNull();

    // 2. Drive recovers -> retry provisioning using stored token (NO new OAuth!)
    mockDrive.setFailFolderCreateStatus(null);
    const retryRes = await request(app)
      .post('/api/byos/ws_s2_owner/drive/provision-retry')
      .set('Authorization', 'Bearer owner-tok')
      .send({})
      .expect(200);
    expect(retryRes.body.ok).toBe(true);
    expect(retryRes.body.connection.connectionStatus).toBe('ready');
    expect(retryRes.body.adminFolder.crmFolderId).toBeTruthy();
    expect(mockDrive.createdFolderNames).toContain('Veylo CRM');
    expect(mockDrive.createdFolderNames).toContain('Workspace_ws_s2_owner');
    expect(mockDrive.createdFolderNames).toContain('Members');
    expect(mockDrive.createdFolderNames).toContain('WorkspaceShared');
    expect(mockDrive.createdFolderNames).toContain('Admin_ws_s2_owner');
    expect(mockDrive.createdFolderNames).not.toContain('Veylo');

    const wsIdentity = await driveIdentityRegistry.getWorkspaceIdentity('ws_s2_owner');
    expect(wsIdentity?.rootFolderId).toBe(retryRes.body.connection.rootFolderId);
    expect(wsIdentity?.workspaceFolderId).toBe(retryRes.body.connection.workspaceRootFolderId);
    const userIdentity = await driveIdentityRegistry.getUserIdentity('ws_s2_owner');
    expect(userIdentity?.driveFolderId).toBe(retryRes.body.adminFolder.memberRootFolderId);

    const countAfterFirst = mockDrive.createdFolderNames.length;

    // 3. Re-running provision-retry is strictly idempotent (zero duplicate folders)
    const retryRes2 = await request(app)
      .post('/api/byos/ws_s2_owner/drive/provision-retry')
      .set('Authorization', 'Bearer owner-tok')
      .send({})
      .expect(200);
    expect(retryRes2.body.adminFolder.crmFolderId).toBe(retryRes.body.adminFolder.crmFolderId);
    expect(mockDrive.createdFolderNames.length).toBe(countAfterFirst);

    // 4. /api/byos/google/status & /api/byos/:workspaceId/status NOW report connected=true (Stage 2!)
    const googleStatusOk = await request(app)
      .get('/api/byos/google/status')
      .set('Authorization', 'Bearer owner-tok')
      .expect(200);
    expect(googleStatusOk.body).toMatchObject({
      connected: true,
      tokenAvailable: true,
      provisioningStatus: 'ready',
      folderCheck: {
        verified: true,
        stage2: true,
        hierarchyVersion: 3,
      },
    });

    const wsStatusOk = await request(app)
      .get('/api/byos/ws_s2_owner/status')
      .set('Authorization', 'Bearer owner-tok')
      .expect(200);
    expect(wsStatusOk.body.connected).toBe(true);
    expect(wsStatusOk.body.driveProvisioning?.foldersVerified).toBe(true);

    // 5. Broker writes directly into Stage 2 Admin CRM folder & registers file in workspace_drive_files
    const activeConn = await standaloneBroker.resolveActiveCloudConnection('ws_s2_owner');
    expect(activeConn).not.toBeNull();
    await activeConn!.transport.writeFileConditional('crm_manifest.json', '{"ok":true}');
    const files = await repo.listDriveFilesForWorkspace('ws_s2_owner', 'crm');
    expect(files.length).toBe(1);
    expect(files[0].originalFilename).toBe('crm_manifest.json');
    expect(files[0].parentFolderId).toBe(retryRes.body.adminFolder.crmFolderId);
    expect(mockDrive.createdFolderNames).not.toContain('Veylo');

    // 5b. Stage 2 downloadBinaryStream blocks unregistered foreign Drive file IDs (403 workspace_mismatch)
    const binaryTransport = activeConn!.transport as unknown as {
      downloadBinaryStream: (p: { externalId: string; relativePath?: string }) => Promise<unknown>;
    };
    await expect(
      binaryTransport.downloadBinaryStream({ externalId: 'foreign_ws_file_999' })
    ).rejects.toMatchObject({
      code: 'workspace_mismatch',
      status: 403,
    });

    // 6. Auth failure (401) during OAuth provisioning marks needs_reconnect (NOT provisioning_failed)
    mockDrive.setFailAllDriveStatus(401);
    const authUrlAuthFail = await request(app)
      .get('/api/byos/google/auth-url')
      .set('Authorization', 'Bearer owner-tok')
      .query({ origin: 'https://veylo.example.test' })
      .expect(200);
    const stateAuthFail = new URL(authUrlAuthFail.body.url).searchParams.get('state')!;
    const cbAuthFail = await request(app)
      .get('/api/byos/google/callback')
      .query({ code: 'code-auth-fail', state: stateAuthFail })
      .expect(401);
    expect(cbAuthFail.text).toContain('"connectionStatus":"needs_reconnect"');
    expect(cbAuthFail.text).toContain('"retryableProvisioning":false');
    const connAfterAuthFail = await repo.getConnection('ws_s2_owner');
    expect(connAfterAuthFail?.connectionStatus).toBe('needs_reconnect');

    // 7. When Drive connection row is missing and no Stage 1 verified folder exists, status MUST report connected=false
    await db.query('DELETE FROM workspace_drive_files');
    await db.query('DELETE FROM workspace_shared_drive_folders');
    await db.query('DELETE FROM workspace_member_drive_folders');
    await db.query('DELETE FROM workspace_drive_connections');
    const wsStatusNoFolders = await request(app)
      .get('/api/byos/ws_s2_owner/status')
      .set('Authorization', 'Bearer owner-tok')
      .expect(200);
    expect(wsStatusNoFolders.body.connected).toBe(false);
  });
});
