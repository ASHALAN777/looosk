import crypto from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { DRIVE_FOLDER_MIME, DriveFolderRepairError } from '../../src/lib/driveFolderRegistry';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';
import {
  ByosCredentialStoreError,
  type CloudByosProviderId,
  type GoogleByosTokenStore,
  type StoredGoogleByosToken,
  createGoogleByosTokenStore,
  decryptGoogleRefreshToken,
  encryptGoogleRefreshToken,
} from '../../src/lib/googleByosTokens';
import {
  OAuthStateStoreError,
  createOAuthPendingStateStore,
  createWorkspaceDistributedLockRunner,
} from '../../src/lib/oauthPendingStateStore';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations';
import { createPgliteExecutor } from '../../src/lib/postgresPool';
import type { RedisLockBackend } from '../../src/lib/redisLock';
import { createServerByosBroker } from '../../src/lib/serverByosBroker';
import { TeamHubService } from '../../src/lib/teamHubService';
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
  parents?: string[];
  appProperties?: Record<string, string>;
  bytes?: Buffer;
  contentType?: string;
}

function createMockGoogleDriveApi() {
  const nodes = new Map<string, MockDriveNode>();
  let seq = 1;
  let createCalls = 0;
  let deleteCalls = 0;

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

    // Multipart upload
    if (url.pathname.startsWith('/upload/drive/v3/files') && method === 'POST') {
      const id = `file_${seq++}`;
      const bodyBuf = Buffer.isBuffer(init?.body)
        ? init.body
        : Buffer.from(String(init?.body || ''), 'utf8');
      const bodyStr = bodyBuf.toString('utf8');
      const metaMatch = bodyStr.match(/Content-Type: application\/json; charset=UTF-8\r\n\r\n(\{[^\r\n]+\})/);
      const meta = metaMatch
        ? (JSON.parse(metaMatch[1]) as {
            name?: string;
            parents?: string[];
            appProperties?: Record<string, string>;
          })
        : {};
      const payloadMarker = '\r\n\r\n';
      const jsonEnd = metaMatch ? (metaMatch.index ?? 0) + metaMatch[0].length : 0;
      const contentTypeIdx = bodyStr.indexOf('\r\nContent-Type:', jsonEnd);
      const payloadStart =
        contentTypeIdx >= 0 ? bodyStr.indexOf(payloadMarker, contentTypeIdx) : -1;
      const tailMarker = '\r\n--veylo_';
      const endIdx = payloadStart >= 0 ? bodyStr.lastIndexOf(tailMarker) : -1;
      const contentBytes =
        payloadStart >= 0 && endIdx > payloadStart
          ? Buffer.from(bodyStr.slice(payloadStart + payloadMarker.length, endIdx), 'utf8')
          : bodyBuf;

      const node: MockDriveNode = {
        id,
        name: meta.name || id,
        mimeType: 'application/octet-stream',
        trashed: false,
        parents: meta.parents || [],
        appProperties: meta.appProperties || {},
        bytes: contentBytes,
      };
      nodes.set(id, node);
      return new Response(JSON.stringify(node), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // File download / metadata GET / DELETE
    const byIdMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (byIdMatch && method === 'GET') {
      const id = decodeURIComponent(byIdMatch[1]);
      const node = nodes.get(id);
      if (!node) {
        return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
      }
      if (url.searchParams.get('alt') === 'media') {
        const raw = node.bytes ?? Buffer.alloc(0);
        return new Response(new Uint8Array(raw), {
          status: 200,
          headers: { 'Content-Type': node.contentType || 'application/octet-stream' },
        });
      }
      return new Response(JSON.stringify(node), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (byIdMatch && method === 'DELETE') {
      const id = decodeURIComponent(byIdMatch[1]);
      deleteCalls += 1;
      if (!nodes.has(id)) {
        return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
      }
      nodes.delete(id);
      return new Response(null, { status: 204 });
    }

    // List / search by appProperties
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const rawQ = url.searchParams.get('q') || '';
      const { expectedParent, appProps } = parseQuery(rawQ);
      const files = Array.from(nodes.values()).filter((node) => {
        if (node.trashed || node.mimeType !== DRIVE_FOLDER_MIME) return false;
        if (expectedParent && !(node.parents || []).includes(expectedParent)) return false;
        for (const [k, v] of appProps) {
          if (node.appProperties?.[k] !== v) return false;
        }
        return true;
      });
      return new Response(JSON.stringify({ files }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Create folder
    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const payload = JSON.parse(String(init?.body || '{}')) as {
        name: string;
        mimeType: string;
        parents?: string[];
        appProperties?: Record<string, string>;
      };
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
    getDeleteCalls: () => deleteCalls,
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
  };
}

function createInMemoryRedisLockBackend(): RedisLockBackend & {
  store: Map<string, { value: string; expiresAt: number }>;
  acquireCount: number;
  maxConcurrent: number;
} {
  const store = new Map<string, { value: string; expiresAt: number }>();
  let acquireCount = 0;
  let currentHeld = 0;
  let maxConcurrent = 0;

  return {
    store,
    get acquireCount() {
      return acquireCount;
    },
    get maxConcurrent() {
      return maxConcurrent;
    },
    async setNxPx(key: string, value: string, ttlMs: number) {
      const existing = store.get(key);
      if (existing && existing.expiresAt > Date.now()) {
        return false;
      }
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
      acquireCount += 1;
      currentHeld += 1;
      if (currentHeld > maxConcurrent) maxConcurrent = currentHeld;
      return true;
    },
    async compareAndDelete(key: string, value: string) {
      const existing = store.get(key);
      if (!existing || existing.value !== value) return false;
      store.delete(key);
      currentHeld = Math.max(0, currentHeld - 1);
      return true;
    },
    async compareAndExtend(key: string, value: string, ttlMs: number) {
      const existing = store.get(key);
      if (!existing || existing.value !== value) return false;
      store.set(key, { value, expiresAt: Date.now() + ttlMs });
      return true;
    },
    async ping() {
      return true;
    },
    async close() {},
  };
}

function makeTestTokenStore(
  initial: Array<{ workspaceId: string; uid: string; accessToken: string; refreshToken?: string }>
): GoogleByosTokenStore & { tokens: Map<string, StoredGoogleByosToken> } {
  const tokens = new Map<string, StoredGoogleByosToken>();
  for (const item of initial) {
    tokens.set(`${item.workspaceId}::google-drive`, {
      workspaceId: item.workspaceId,
      uid: item.uid,
      provider: 'google-drive',
      credentialScope: 'owner_workspace_shared',
      email: 'owner@ws.test',
      refreshToken: item.refreshToken ?? 'ref_tok_secret_123',
      accessToken: item.accessToken,
      accessTokenExpiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
      keyVersion: 1,
      updatedAtIso: new Date().toISOString(),
    });
  }
  return {
    tokens,
    resolveStorageReference({ workspaceId, provider = 'google-drive' }) {
      const key = crypto
        .createHash('sha256')
        .update(`${workspaceId}:${provider}`)
        .digest('hex')
        .slice(0, 32);
      return {
        backend: 'test-memory',
        storageKey: key,
        reference: `test-memory:${key}`,
      };
    },
    async saveToken(params) {
      const provider: CloudByosProviderId = params.provider || 'google-drive';
      tokens.set(`${params.workspaceId}::${provider}`, {
        workspaceId: params.workspaceId,
        uid: params.uid,
        provider,
        credentialScope: params.credentialScope || 'owner_workspace_shared',
        email: params.email,
        refreshToken: params.refreshToken,
        accessToken: params.accessToken,
        accessTokenExpiresAtIso: params.accessTokenExpiresAtIso,
        keyVersion: 1,
        updatedAtIso: new Date().toISOString(),
      });
    },
    async getToken({ workspaceId, provider = 'google-drive' }) {
      return tokens.get(`${workspaceId}::${provider}`) || null;
    },
    async getWorkspaceSharedToken({ workspaceId, provider = 'google-drive' }) {
      return tokens.get(`${workspaceId}::${provider}`) || null;
    },
    async deleteToken({ workspaceId, provider = 'google-drive' }) {
      tokens.delete(`${workspaceId}::${provider}`);
    },
    async deleteWorkspaceTokens(workspaceId) {
      for (const [k, v] of tokens.entries()) {
        if (v.workspaceId === workspaceId) tokens.delete(k);
      }
    },
  };
}

describe('Stage 2 Remediation — Security, OAuth, Folder Integrity & Lifecycle', () => {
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

  // ---------------------------------------------------------------------------
  // PHASE 1: HTTP-level authorization on POST /api/byos/:workspaceId/drive/provision-member
  // ---------------------------------------------------------------------------
  describe('Phase 1 — provision-member HTTP authorization', () => {
    function buildHttpFixtures(members: Record<string, { role: string; status: string }>) {
      const callers: Record<string, VerifiedCaller> = {
        'tok-admin-a': {
          uid: 'uid_admin_a',
          email: 'admin@a.test',
          displayName: 'Admin A',
          emailVerified: true,
          companyId: 'ws_alpha',
          role: 'company_admin',
        },
        'tok-staff-a1': {
          uid: 'uid_staff_a1',
          email: 'staff1@a.test',
          displayName: 'Staff A1',
          emailVerified: true,
          companyId: 'ws_alpha',
          role: 'company_staff',
        },
        'tok-admin-b': {
          uid: 'uid_admin_b',
          email: 'admin@b.test',
          displayName: 'Admin B',
          emailVerified: true,
          companyId: 'ws_beta',
          role: 'company_admin',
        },
      };

      const firestoreApi = {
        verifyToken: async (tok: string) => callers[tok] || null,
        isWorkspacePassActive: async () => true,
        isWorkspaceSuspended: async () => false,
        transport: async ({ method, url }: { method: string; url: string }) => {
          if (url.endsWith('workspaces/ws_alpha') && method === 'GET') {
            return {
              ok: true,
              status: 200,
              data: {
                fields: {
                  ownerId: { stringValue: 'uid_admin_a' },
                  storageProvider: { stringValue: 'google-drive' },
                  storageConnected: { booleanValue: true },
                },
              },
            };
          }
          if (url.includes('workspaces/ws_alpha/members/') && method === 'GET') {
            const uid = url.split('/').pop()!;
            const m = members[uid];
            if (!m) return { ok: false, status: 404, data: { error: 'Not found' } };
            return {
              ok: true,
              status: 200,
              data: {
                fields: {
                  uid: { stringValue: uid },
                  role: { stringValue: m.role },
                  status: { stringValue: m.status },
                },
              },
            };
          }
          return { ok: true, status: 200, data: { documents: [] } };
        },
      };

      return { callers, firestoreApi };
    }

    it('enforces Company Admin auth, ignores spoofed req.body.role, rejects cross-workspace/revoked/suspended targets', async () => {
      const { executor, repo } = await setupDb();
      const drive = createMockGoogleDriveApi();
      const provisioner = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: drive.fetchImpl,
      });
      await provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_alpha',
        adminUid: 'uid_admin_a',
        accessToken: 'tok_google_live_stub',
      });

      const { callers, firestoreApi } = buildHttpFixtures({
        uid_admin_a: { role: 'company_admin', status: 'active' },
        uid_staff_a1: { role: 'company_staff', status: 'active' },
        uid_staff_revoked: { role: 'company_staff', status: 'revoked' },
        uid_staff_suspended: { role: 'company_staff', status: 'suspended' },
      });

      const tokenStore = makeTestTokenStore([
        { workspaceId: 'ws_alpha', uid: 'uid_admin_a', accessToken: 'tok_google_live_stub' },
      ]);

      const teamHubService = new TeamHubService();
      const wsState = teamHubService.getOrSeedWorkspace('ws_alpha');
      wsState.members.set('uid_admin_a', {
        uid: 'uid_admin_a',
        email: 'admin@a.test',
        displayName: 'Admin A',
        workspaceId: 'ws_alpha',
        companyId: 'ws_alpha',
        systemRole: 'company_admin',
        status: 'active',
        joinedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      wsState.members.set('uid_staff_a1', {
        uid: 'uid_staff_a1',
        email: 'staff1@a.test',
        displayName: 'Staff A1',
        workspaceId: 'ws_alpha',
        companyId: 'ws_alpha',
        systemRole: 'company_staff',
        status: 'active',
        joinedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      wsState.members.set('uid_staff_revoked', {
        uid: 'uid_staff_revoked',
        email: 'revoked@a.test',
        displayName: 'Staff Revoked',
        workspaceId: 'ws_alpha',
        companyId: 'ws_alpha',
        systemRole: 'company_staff',
        status: 'revoked',
        joinedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });
      wsState.members.set('uid_staff_suspended', {
        uid: 'uid_staff_suspended',
        email: 'suspended@a.test',
        displayName: 'Staff Suspended',
        workspaceId: 'ws_alpha',
        companyId: 'ws_alpha',
        systemRole: 'company_staff',
        status: 'suspended',
        joinedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      });

      const app = await createApp({
        enableVite: false,
        requireAuthForPaidRoutes: true,
        verifyMasterToken: async (t) => callers[t] || null,
        firestoreApi,
        googleByosTokenStore: tokenStore,
        postgresExecutor: executor,
        workspaceDriveProvisioner: provisioner,
        teamHubService,
        oauthFetch: drive.fetchImpl,
      });

      // 1. Authorized Company Admin provisioning an active Staff member with spoofed role: 'company_admin'
      const okRes = await request(app)
        .post('/api/byos/ws_alpha/drive/provision-member')
        .set('Authorization', 'Bearer tok-admin-a')
        .send({ userId: 'uid_staff_a1', role: 'company_admin' })
        .expect(200);
      expect(okRes.body.ok).toBe(true);
      expect(okRes.body.status).toBe('completed');
      // Role MUST be derived strictly from authoritative membership ('company_staff'), NOT req.body.role
      expect(okRes.body.memberFolder.memberRole).toBe('company_staff');

      // 2. Staff attempting to provision another member -> 403
      await request(app)
        .post('/api/byos/ws_alpha/drive/provision-member')
        .set('Authorization', 'Bearer tok-staff-a1')
        .send({ userId: 'uid_staff_a1' })
        .expect(403);

      // 3. Staff supplying role: 'company_admin' -> 403
      await request(app)
        .post('/api/byos/ws_alpha/drive/provision-member')
        .set('Authorization', 'Bearer tok-staff-a1')
        .send({ userId: 'uid_staff_a1', role: 'company_admin' })
        .expect(403);

      // 4. Staff supplying another UID -> 403
      await request(app)
        .post('/api/byos/ws_alpha/drive/provision-member')
        .set('Authorization', 'Bearer tok-staff-a1')
        .send({ userId: 'uid_admin_a' })
        .expect(403);

      // 5. Admin supplying a UID from another workspace (not a member of ws_alpha) -> 404
      const missingRes = await request(app)
        .post('/api/byos/ws_alpha/drive/provision-member')
        .set('Authorization', 'Bearer tok-admin-a')
        .send({ userId: 'uid_admin_b' })
        .expect(404);
      expect(missingRes.body.code).toBe('MEMBER_NOT_FOUND_IN_WORKSPACE');

      // 6. Provisioning a revoked member -> 403
      const revokedRes = await request(app)
        .post('/api/byos/ws_alpha/drive/provision-member')
        .set('Authorization', 'Bearer tok-admin-a')
        .send({ userId: 'uid_staff_revoked' })
        .expect(403);
      expect(revokedRes.body.code).toBe('MEMBER_ACCESS_REVOKED');

      // 7. Provisioning a suspended member -> 403
      const suspendedRes = await request(app)
        .post('/api/byos/ws_alpha/drive/provision-member')
        .set('Authorization', 'Bearer tok-admin-a')
        .send({ userId: 'uid_staff_suspended' })
        .expect(403);
      expect(suspendedRes.body.code).toBe('MEMBER_ACCESS_SUSPENDED');

      // 8. Forged workspace / invalid userId -> 400 / 403
      await request(app)
        .post('/api/byos/ws_alpha/drive/provision-member')
        .set('Authorization', 'Bearer tok-admin-b')
        .send({ userId: 'uid_staff_a1' })
        .expect(403);
      await request(app)
        .post('/api/byos/ws_alpha/drive/provision-member')
        .set('Authorization', 'Bearer tok-admin-a')
        .send({ userId: 'bad/id with spaces!' })
        .expect(400);
    });
  });

  // ---------------------------------------------------------------------------
  // PHASE 2: Revocation / Suspension / Explicit Reactivation lifecycle
  // ---------------------------------------------------------------------------
  describe('Phase 2 — Revocation, suspension, and explicit reactivation', () => {
    it('prevents revoked and suspended members from auto-reactivating via any provisioning or repository path', async () => {
      const { repo } = await setupDb();
      const drive = createMockGoogleDriveApi();
      const provisioner = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: drive.fetchImpl,
      });

      await provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_rev',
        adminUid: 'admin_1',
        accessToken: 'tok_test',
      });
      const staffRev = await provisioner.provisionMemberFolder({
        workspaceId: 'ws_rev',
        userId: 'staff_revoked',
        role: 'company_staff',
        accessToken: 'tok_test',
      });
      const staffSus = await provisioner.provisionMemberFolder({
        workspaceId: 'ws_rev',
        userId: 'staff_suspended',
        role: 'company_staff',
        accessToken: 'tok_test',
      });

      await provisioner.handleStaffDeparture({ workspaceId: 'ws_rev', departingUserId: 'staff_revoked' });
      await provisioner.handleStaffSuspension({ workspaceId: 'ws_rev', userId: 'staff_suspended' });

      // Historical folder IDs MUST remain intact
      expect((await repo.getMemberFolder('ws_rev', 'staff_revoked'))?.memberRootFolderId).toBe(
        staffRev.memberFolder.memberRootFolderId
      );
      expect((await repo.getMemberFolder('ws_rev', 'staff_suspended'))?.memberRootFolderId).toBe(
        staffSus.memberFolder.memberRootFolderId
      );

      // Provisioning attempts MUST fail closed
      await expect(
        provisioner.provisionMemberFolder({
          workspaceId: 'ws_rev',
          userId: 'staff_revoked',
          role: 'company_staff',
          accessToken: 'tok_test',
        })
      ).rejects.toMatchObject({ status: 403, code: 'MEMBER_ACCESS_REVOKED' });

      await expect(
        provisioner.provisionMemberFolder({
          workspaceId: 'ws_rev',
          userId: 'staff_suspended',
          role: 'company_staff',
          accessToken: 'tok_test',
        })
      ).rejects.toMatchObject({ status: 403, code: 'MEMBER_ACCESS_SUSPENDED' });

      // Even direct repo upsertMemberFolder / recordPendingMemberFolder MUST NOT reset revoked/suspended rows
      const afterUpsertRev = await repo.upsertMemberFolder({
        workspaceId: 'ws_rev',
        userId: 'staff_revoked',
        memberRole: 'company_staff',
        provisionStatus: 'completed',
        accessStatus: 'active',
      });
      expect(afterUpsertRev.accessStatus).toBe('revoked');

      const afterPendingSus = await repo.recordPendingMemberFolder({
        workspaceId: 'ws_rev',
        userId: 'staff_suspended',
        memberRole: 'company_staff',
      });
      expect(afterPendingSus.accessStatus).toBe('suspended');

      // Pending backfill MUST NOT pick up revoked/suspended users
      const backfill = await provisioner.provisionPendingMembersAfterConnect({
        workspaceId: 'ws_rev',
        accessToken: 'tok_test',
      });
      expect(backfill.succeeded).toEqual([]);

      // Shared folder access MUST also fail closed for suspended/revoked members
      await expect(
        provisioner.resolveAuthorizedMemberSubfolder({
          workspaceId: 'ws_rev',
          authenticatedUserId: 'staff_revoked',
          requestedSubfolder: 'shared_files',
          allowShared: true,
        })
      ).rejects.toMatchObject({ status: 403, code: 'MEMBER_ACCESS_REVOKED' });

      // Explicit authorized reactivation restores access while keeping the EXACT same folder ID
      await expect(
        provisioner.explicitlyReactivateMember({
          workspaceId: 'ws_rev',
          userId: 'staff_revoked',
          authorizedByAdminUid: '',
        })
      ).rejects.toMatchObject({ status: 403, code: 'REACTIVATION_AUTH_REQUIRED' });

      const reactivated = await provisioner.explicitlyReactivateMember({
        workspaceId: 'ws_rev',
        userId: 'staff_revoked',
        authorizedByAdminUid: 'admin_1',
      });
      expect(reactivated?.accessStatus).toBe('active');
      expect(reactivated?.memberRootFolderId).toBe(staffRev.memberFolder.memberRootFolderId);

      const resolved = await provisioner.resolveAuthorizedMemberSubfolder({
        workspaceId: 'ws_rev',
        authenticatedUserId: 'staff_revoked',
        requestedSubfolder: 'crm',
      });
      expect(resolved.folderId).toBe(staffRev.memberFolder.crmFolderId);
    });
  });

  // ---------------------------------------------------------------------------
  // PHASE 3: Strict canonical Drive folder verification (parents + appProperties)
  // ---------------------------------------------------------------------------
  describe('Phase 3 — Strict canonical Drive folder verification', () => {
    it('fails closed on missing/mismatched parents and missing/mismatched appProperties', async () => {
      const { repo } = await setupDb();
      const drive = createMockGoogleDriveApi();
      const provisioner = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: drive.fetchImpl,
      });

      const root = await provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_strict',
        adminUid: 'admin_s',
        accessToken: 'tok_test',
      });
      const wsId = root.connection.workspaceRootFolderId!;
      const wsNode = drive.nodes.get(wsId)!;
      const origParents = [...(wsNode.parents || [])];
      const origProps = { ...(wsNode.appProperties || {}) };

      // 1. Missing parents array -> fails closed
      wsNode.parents = undefined;
      await expect(
        provisioner.provisionWorkspaceRootAndAdmin({
          workspaceId: 'ws_strict',
          adminUid: 'admin_s',
          accessToken: 'tok_test',
        })
      ).rejects.toBeInstanceOf(DriveFolderRepairError);
      const recMissingParents = await provisioner.reconcileWorkspaceFolders({
        workspaceId: 'ws_strict',
        accessToken: 'tok_test',
      });
      expect(recMissingParents.ok).toBe(false);

      // 2. Mismatched parents -> fails closed
      wsNode.parents = ['wrong_parent_id'];
      await expect(
        provisioner.provisionWorkspaceRootAndAdmin({
          workspaceId: 'ws_strict',
          adminUid: 'admin_s',
          accessToken: 'tok_test',
        })
      ).rejects.toBeInstanceOf(DriveFolderRepairError);

      // 3. Mismatched veyloWorkspaceId -> fails closed
      wsNode.parents = origParents;
      wsNode.appProperties = { ...origProps, veyloWorkspaceId: 'ws_other' };
      await expect(
        provisioner.provisionWorkspaceRootAndAdmin({
          workspaceId: 'ws_strict',
          adminUid: 'admin_s',
          accessToken: 'tok_test',
        })
      ).rejects.toBeInstanceOf(DriveFolderRepairError);

      // 4. Mismatched veyloNodeKey -> fails closed
      wsNode.appProperties = { ...origProps, veyloNodeKey: 'tampered_key' };
      await expect(
        provisioner.provisionWorkspaceRootAndAdmin({
          workspaceId: 'ws_strict',
          adminUid: 'admin_s',
          accessToken: 'tok_test',
        })
      ).rejects.toBeInstanceOf(DriveFolderRepairError);

      // 5. Missing appProperties -> fails closed
      wsNode.appProperties = undefined;
      await expect(
        provisioner.provisionWorkspaceRootAndAdmin({
          workspaceId: 'ws_strict',
          adminUid: 'admin_s',
          accessToken: 'tok_test',
        })
      ).rejects.toBeInstanceOf(DriveFolderRepairError);

      // Restore valid metadata + rename folder -> succeeds!
      wsNode.appProperties = origProps;
      wsNode.name = 'Renamed Workspace Folder';
      const repaired = await provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_strict',
        adminUid: 'admin_s',
        accessToken: 'tok_test',
      });
      expect(repaired.connection.workspaceRootFolderId).toBe(wsId);

      // 6. Verify veyloUserId / veyloSubfolder tampering on a member subfolder fails closed
      const importsNode = drive.nodes.get(root.adminFolder.importsFolderId!)!;
      importsNode.appProperties = { ...importsNode.appProperties, veyloUserId: 'wrong_user' };
      await expect(
        provisioner.provisionMemberFolder({
          workspaceId: 'ws_strict',
          userId: 'admin_s',
          role: 'company_admin',
          accessToken: 'tok_test',
        })
      ).rejects.toBeInstanceOf(DriveFolderRepairError);

      importsNode.appProperties = {
        ...importsNode.appProperties,
        veyloUserId: 'admin_s',
        veyloSubfolder: 'exports',
      };
      await expect(
        provisioner.provisionMemberFolder({
          workspaceId: 'ws_strict',
          userId: 'admin_s',
          role: 'company_admin',
          accessToken: 'tok_test',
        })
      ).rejects.toBeInstanceOf(DriveFolderRepairError);
    });
  });

  // ---------------------------------------------------------------------------
  // PHASE 4: Durable single-use OAuth state store (PG & Redis & fail-closed)
  // ---------------------------------------------------------------------------
  describe('Phase 4 — Durable single-use OAuth pending state store', () => {
    it('persists hashed OAuth state in PostgreSQL across simulated restart, prevents replay, rejects expiry, and fails closed when unconfigured', async () => {
      const { executor } = await setupDb();
      const rawState = 'state_secret_xyz_123456';

      const storeInstance1 = createOAuthPendingStateStore({
        postgresExecutor: executor,
        allowInMemoryForTest: false,
      });
      expect(storeInstance1.mode).toBe('postgres');

      await storeInstance1.save(rawState, {
        provider: 'google-drive',
        uid: 'uid_admin_1',
        workspaceId: 'ws_oauth',
        codeVerifier: 'pkce_verifier_abc',
        redirectUri: 'https://app.test/api/byos/google/callback',
        openerOrigin: 'https://app.test',
        expiresAtMs: Date.now() + 300_000,
      });

      // Raw state must NEVER be stored verbatim in PostgreSQL
      const dbRows = await executor.query<{ state_hash: string }>(
        `SELECT state_hash FROM oauth_pending_states`
      );
      expect(dbRows.rows).toHaveLength(1);
      expect(dbRows.rows[0].state_hash).not.toBe(rawState);
      expect(dbRows.rows[0].state_hash).toMatch(/^[a-f0-9]{64}$/);

      // Simulate server restart with a brand-new store instance sharing the same PG DB
      const storeInstance2 = createOAuthPendingStateStore({
        postgresExecutor: executor,
        allowInMemoryForTest: false,
      });
      const consumed = await storeInstance2.consume(rawState);
      expect(consumed).toMatchObject({
        provider: 'google-drive',
        uid: 'uid_admin_1',
        workspaceId: 'ws_oauth',
        codeVerifier: 'pkce_verifier_abc',
      });

      // Replay attempt MUST return null
      expect(await storeInstance2.consume(rawState)).toBeNull();

      // Expired state MUST return null
      await storeInstance1.save('expired_state_tok', {
        provider: 'google-drive',
        uid: 'uid_admin_1',
        workspaceId: 'ws_oauth',
        codeVerifier: 'pkce_verifier_exp',
        redirectUri: 'https://app.test/api/byos/google/callback',
        openerOrigin: 'https://app.test',
        expiresAtMs: Date.now() - 5_000,
      });
      expect(await storeInstance2.consume('expired_state_tok')).toBeNull();

      // Unconfigured store without test memory fallback MUST fail closed with 503
      const unconfigured = createOAuthPendingStateStore({ allowInMemoryForTest: false });
      expect(unconfigured.mode).toBe('unconfigured');
      await expect(
        unconfigured.save('s', {
          provider: 'google-drive',
          uid: 'u',
          workspaceId: 'w',
          codeVerifier: 'v',
          redirectUri: 'https://app.test/cb',
          openerOrigin: 'https://app.test',
          expiresAtMs: Date.now() + 60_000,
        })
      ).rejects.toMatchObject({ status: 503, code: 'OAUTH_STATE_STORE_UNAVAILABLE' });
      await expect(unconfigured.consume('s')).rejects.toBeInstanceOf(OAuthStateStoreError);
    });

    it('supports atomic single-use Redis OAuth state backend', async () => {
      const redisMap = new Map<string, string>();
      const store = createOAuthPendingStateStore({
        redisClient: {
          async set(key, value) {
            redisMap.set(key, value);
            return true;
          },
          async getDel(key) {
            const v = redisMap.get(key) ?? null;
            redisMap.delete(key);
            return v;
          },
        },
      });
      expect(store.mode).toBe('redis');
      await store.save('redis_state_1', {
        provider: 'google-drive',
        uid: 'uid_r',
        workspaceId: 'ws_r',
        codeVerifier: 'ver_r',
        redirectUri: 'https://app.test/cb',
        openerOrigin: 'https://app.test',
        expiresAtMs: Date.now() + 60_000,
      });
      const first = await store.consume('redis_state_1');
      expect(first?.workspaceId).toBe('ws_r');
      const second = await store.consume('redis_state_1');
      expect(second).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // PHASE 5: Token ref, dedicated production key, invalid_grant sync, disconnect
  // ---------------------------------------------------------------------------
  describe('Phase 5 — Token refs, dedicated encryption key, invalid_grant sync, and disconnect', () => {
    it('requires dedicated BYOS_TOKEN_ENCRYPTION_KEY in production and preserves legacy decryption fallback', async () => {
      const prevEnv = {
        NODE_ENV: process.env.NODE_ENV,
        VITEST: process.env.VITEST,
        VITEST_WORKER_ID: process.env.VITEST_WORKER_ID,
        BYOS_TOKEN_ENCRYPTION_KEY: process.env.BYOS_TOKEN_ENCRYPTION_KEY,
        APP_SECRET: process.env.APP_SECRET,
      };
      try {
        // Encrypt a legacy envelope using APP_SECRET
        const legacySecret = 'legacy-app-secret-for-compat-test';
        const legacyEnvelope = encryptGoogleRefreshToken('my_legacy_refresh_tok', legacySecret, 1);

        // Simulate strict production without BYOS_TOKEN_ENCRYPTION_KEY
        process.env.NODE_ENV = 'production';
        delete process.env.VITEST;
        delete process.env.VITEST_WORKER_ID;
        delete process.env.BYOS_TOKEN_ENCRYPTION_KEY;
        process.env.APP_SECRET = legacySecret;

        expect(() => encryptGoogleRefreshToken('new_refresh_tok')).toThrowError(
          ByosCredentialStoreError
        );
        try {
          encryptGoogleRefreshToken('new_refresh_tok');
        } catch (err) {
          expect(err).toMatchObject({ status: 503, code: 'BYOS_CREDENTIAL_KEY_MISSING' });
        }

        // Now configure dedicated key — new writes succeed, legacy envelope still decrypts via previousSecrets
        process.env.BYOS_TOKEN_ENCRYPTION_KEY = 'dedicated-prod-byos-key-v2';
        const decrypted = decryptGoogleRefreshToken(legacyEnvelope, undefined, [legacySecret]);
        expect(decrypted).toBe('my_legacy_refresh_tok');

        // Verify resolveStorageReference returns actual HMAC key & backend (never literal /google-drive)
        const store = createGoogleByosTokenStore({
          encryptionSecret: 'dedicated-prod-byos-key-v2',
        });
        const ref = store.resolveStorageReference!({
          workspaceId: 'ws_ref_test',
          uid: 'uid_owner',
          provider: 'google-drive',
          credentialScope: 'owner_workspace_shared',
        });
        expect(ref.reference).toMatch(
          /^firestore:workspaces\/ws_ref_test\/byos_tokens\/byos_googledrive_[a-f0-9]{40}$/
        );
        expect(ref.reference).not.toContain('google-drive');
      } finally {
        process.env.NODE_ENV = prevEnv.NODE_ENV;
        if (prevEnv.VITEST === undefined) delete process.env.VITEST;
        else process.env.VITEST = prevEnv.VITEST;
        if (prevEnv.VITEST_WORKER_ID === undefined) delete process.env.VITEST_WORKER_ID;
        else process.env.VITEST_WORKER_ID = prevEnv.VITEST_WORKER_ID;
        if (prevEnv.BYOS_TOKEN_ENCRYPTION_KEY === undefined) delete process.env.BYOS_TOKEN_ENCRYPTION_KEY;
        else process.env.BYOS_TOKEN_ENCRYPTION_KEY = prevEnv.BYOS_TOKEN_ENCRYPTION_KEY;
        if (prevEnv.APP_SECRET === undefined) delete process.env.APP_SECRET;
        else process.env.APP_SECRET = prevEnv.APP_SECRET;
      }
    });

    it('syncs invalid_grant to PG needs_reconnect and blocks subsequent Drive operations', async () => {
      const { repo } = await setupDb();
      const drive = createMockGoogleDriveApi();
      const provisioner = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: drive.fetchImpl,
      });

      await provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_grant',
        adminUid: 'uid_admin',
        accessToken: 'tok_initial',
      });

      const expiredStore = makeTestTokenStore([
        { workspaceId: 'ws_grant', uid: 'uid_admin', accessToken: 'tok_expired' },
      ]);
      // Force access token expiry so broker triggers refresh -> Google returns 400 invalid_grant
      const rec = expiredStore.tokens.get('ws_grant::google-drive')!;
      rec.accessTokenExpiresAtIso = new Date(Date.now() - 60_000).toISOString();

      const broker = createServerByosBroker({
        tokenStore: expiredStore,
        getOAuthCreds: () => ({ googleClientId: 'cid', googleClientSecret: 'csec' }),
        onNeedsReconnect: async (workspaceId, reason) => {
          await repo.markConnectionStatus(workspaceId, 'needs_reconnect', { lastError: reason });
        },
        oauthFetch: async (url) => {
          if (String(url).includes('oauth2.googleapis.com/token')) {
            return new Response(
              JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been revoked.' }),
              { status: 400 }
            );
          }
          return new Response('unexpected', { status: 500 });
        },
      });

      await expect(broker.getValidGoogleAccessToken('ws_grant')).rejects.toMatchObject({
        status: 401,
        code: 'DRIVE_RECONNECT_REQUIRED',
      });

      const conn = await repo.getConnection('ws_grant');
      expect(conn?.connectionStatus).toBe('needs_reconnect');

      await expect(
        provisioner.resolveAuthorizedMemberSubfolder({
          workspaceId: 'ws_grant',
          authenticatedUserId: 'uid_admin',
          requestedSubfolder: 'crm',
        })
      ).rejects.toMatchObject({ status: 401, code: 'DRIVE_RECONNECT_REQUIRED' });
    });

    it('disconnect marks PG disconnected, calls Google revoke, reports accurate googleRevoked status, deletes local credential, and preserves folder IDs', async () => {
      const { executor, repo } = await setupDb();
      const drive = createMockGoogleDriveApi();
      const provisioner = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: drive.fetchImpl,
      });
      const initial = await provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_disc',
        adminUid: 'ws_disc',
        accessToken: 'tok_d',
      });

      const callers: Record<string, VerifiedCaller> = {
        'tok-owner-d': {
          uid: 'ws_disc',
          email: 'owner@disc.test',
          displayName: 'Owner D',
          emailVerified: true,
          companyId: 'ws_disc',
          role: 'company_admin',
        },
      };
      const firestoreApi = {
        verifyToken: async (tok: string) => callers[tok] || null,
        isWorkspacePassActive: async () => true,
        isWorkspaceSuspended: async () => false,
        transport: async ({ method, url }: { method: string; url: string }) => {
          if (url.endsWith('workspaces/ws_disc') && method === 'GET') {
            return {
              ok: true,
              status: 200,
              data: {
                fields: {
                  ownerId: { stringValue: 'ws_disc' },
                  storageProvider: { stringValue: 'google-drive' },
                  storageConnected: { booleanValue: true },
                },
              },
            };
          }
          if (url.includes('workspaces/ws_disc/members/ws_disc') && method === 'GET') {
            return {
              ok: true,
              status: 200,
              data: {
                fields: {
                  uid: { stringValue: 'ws_disc' },
                  role: { stringValue: 'company_admin' },
                  status: { stringValue: 'active' },
                },
              },
            };
          }
          return { ok: true, status: 200, data: { documents: [] } };
        },
      };

      const revokedTokens: string[] = [];
      let revokeStatus = 200;
      const oauthFetch: typeof fetch = async (input, init) => {
        if (String(input).includes('oauth2.googleapis.com/revoke')) {
          revokedTokens.push(String(init?.body || ''));
          return new Response('', { status: revokeStatus });
        }
        return drive.fetchImpl(input, init);
      };

      // Case A: Google revoke returns 200
      const storeA = makeTestTokenStore([
        { workspaceId: 'ws_disc', uid: 'ws_disc', accessToken: 'tok_d', refreshToken: 'ref_ok' },
      ]);
      const appA = await createApp({
        enableVite: false,
        requireAuthForPaidRoutes: true,
        verifyMasterToken: async (t) => callers[t] || null,
        firestoreApi,
        googleByosTokenStore: storeA,
        postgresExecutor: executor,
        workspaceDriveProvisioner: provisioner,
        oauthFetch,
      });
      const resA = await request(appA)
        .post('/api/byos/google/disconnect')
        .set('Authorization', 'Bearer tok-owner-d')
        .send({ workspaceId: 'ws_disc' })
        .expect(200);
      expect(resA.body.googleRevoked).toBe(true);
      expect(resA.body.connectionStatus).toBe('disconnected');
      expect(storeA.tokens.size).toBe(0);
      expect(revokedTokens[0]).toContain('ref_ok');
      const connAfterA = await repo.getConnection('ws_disc');
      expect(connAfterA?.connectionStatus).toBe('disconnected');
      expect(connAfterA?.workspaceRootFolderId).toBe(initial.connection.workspaceRootFolderId);

      // Case B: Google revoke returns 500 -> MUST NOT fake googleRevoked: true
      revokeStatus = 500;
      await repo.markConnectionStatus('ws_disc', 'ready');
      const storeB = makeTestTokenStore([
        { workspaceId: 'ws_disc', uid: 'ws_disc', accessToken: 'tok_d2', refreshToken: 'ref_fail' },
      ]);
      const appB = await createApp({
        enableVite: false,
        requireAuthForPaidRoutes: true,
        verifyMasterToken: async (t) => callers[t] || null,
        firestoreApi,
        googleByosTokenStore: storeB,
        postgresExecutor: executor,
        workspaceDriveProvisioner: provisioner,
        oauthFetch,
      });
      const resB = await request(appB)
        .post('/api/byos/google/disconnect')
        .set('Authorization', 'Bearer tok-owner-d')
        .send({ workspaceId: 'ws_disc' })
        .expect(200);
      expect(resB.body.googleRevoked).toBe(false);
      expect(resB.body.warning).toMatch(/500/);
      expect(storeB.tokens.size).toBe(0);
      expect((await repo.getConnection('ws_disc'))?.connectionStatus).toBe('disconnected');
    });
  });

  // ---------------------------------------------------------------------------
  // PHASE 6: Redis distributed lock serialization across concurrent instances
  // ---------------------------------------------------------------------------
  describe('Phase 6 — Distributed workspace lock serialization', () => {
    it('serializes concurrent provisioning across two instances sharing a lock backend with zero duplicate folders', async () => {
      const { repo } = await setupDb();
      const drive = createMockGoogleDriveApi();
      const lockBackend = createInMemoryRedisLockBackend();
      const distributedLock = createWorkspaceDistributedLockRunner({
        lockBackend,
        ttlMs: 10_000,
        waitTimeoutMs: 10_000,
        pollIntervalMs: 25,
      });

      const provisionerA = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: drive.fetchImpl,
        withDistributedLock: distributedLock,
      });
      const provisionerB = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: drive.fetchImpl,
        withDistributedLock: distributedLock,
      });

      const [resA, resB] = await Promise.all([
        provisionerA.provisionWorkspaceRootAndAdmin({
          workspaceId: 'ws_lock',
          adminUid: 'admin_lock',
          accessToken: 'tok_test',
        }),
        provisionerB.provisionWorkspaceRootAndAdmin({
          workspaceId: 'ws_lock',
          adminUid: 'admin_lock',
          accessToken: 'tok_test',
        }),
      ]);

      expect(lockBackend.acquireCount).toBe(2);
      expect(lockBackend.maxConcurrent).toBe(1);
      expect(resA.connection.workspaceRootFolderId).toBe(resB.connection.workspaceRootFolderId);
      expect(resA.adminFolder.memberRootFolderId).toBe(resB.adminFolder.memberRootFolderId);
      expect(drive.getCreateCalls()).toBe(12); // Exactly one complete tree
    });

    it('prevents stale lock owner from deleting a newly acquired lock', async () => {
      const backend = createInMemoryRedisLockBackend();
      expect(await backend.setNxPx('veylo:drive:lock:ws_1', 'owner_a', 5_000)).toBe(true);
      // Stale release attempt with wrong token MUST return false and keep the lock intact
      expect(await backend.compareAndDelete('veylo:drive:lock:ws_1', 'owner_stale')).toBe(false);
      expect(await backend.setNxPx('veylo:drive:lock:ws_1', 'owner_b', 5_000)).toBe(false);
      // Real owner releases cleanly
      expect(await backend.compareAndDelete('veylo:drive:lock:ws_1', 'owner_a')).toBe(true);
      expect(await backend.setNxPx('veylo:drive:lock:ws_1', 'owner_b', 5_000)).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // PHASE 7 & 8: Admin replacement + canonical PG-authorized file APIs
  // ---------------------------------------------------------------------------
  describe('Phases 7 & 8 — Admin replacement and canonical file APIs (list / download / delete)', () => {
    it('enforces workspace scope, ownership, shared-file rules, and rejects raw cross-workspace Drive file IDs', async () => {
      const { executor, repo } = await setupDb();
      const drive = createMockGoogleDriveApi();
      const provisioner = createWorkspaceDriveProvisioner({
        repository: repo,
        fetchImpl: drive.fetchImpl,
      });

      const ws1Root = await provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_files_1',
        adminUid: 'admin_1',
        accessToken: 'tok_f',
      });
      await provisioner.provisionMemberFolder({
        workspaceId: 'ws_files_1',
        userId: 'staff_1',
        role: 'company_staff',
        accessToken: 'tok_f',
      });
      await provisioner.provisionMemberFolder({
        workspaceId: 'ws_files_1',
        userId: 'staff_2',
        role: 'company_staff',
        accessToken: 'tok_f',
      });

      await provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId: 'ws_files_2',
        adminUid: 'admin_2',
        accessToken: 'tok_f',
      });

      const staff1File = await provisioner.uploadFileToAuthorizedSubfolder({
        workspaceId: 'ws_files_1',
        authenticatedUserId: 'staff_1',
        subfolder: 'attachments',
        filename: 'staff1-private.txt',
        contentType: 'text/plain',
        bytes: Buffer.from('private-staff1-data', 'utf8'),
        accessToken: 'tok_f',
      });
      const sharedFile = await provisioner.uploadFileToAuthorizedSubfolder({
        workspaceId: 'ws_files_1',
        authenticatedUserId: 'admin_1',
        subfolder: 'shared_documents',
        filename: 'handbook.txt',
        contentType: 'text/plain',
        bytes: Buffer.from('company-handbook', 'utf8'),
        allowShared: true,
        accessToken: 'tok_f',
      });
      const ws2File = await provisioner.uploadFileToAuthorizedSubfolder({
        workspaceId: 'ws_files_2',
        authenticatedUserId: 'admin_2',
        subfolder: 'documents',
        filename: 'other-ws.txt',
        contentType: 'text/plain',
        bytes: Buffer.from('other-workspace-secret', 'utf8'),
        accessToken: 'tok_f',
      });

      // Staff 1 sees own file (and shared when requested), never Staff 2 or WS2 files
      const s1Own = await provisioner.listAuthorizedFiles({
        workspaceId: 'ws_files_1',
        authenticatedUserId: 'staff_1',
        isWorkspaceAdmin: false,
      });
      expect(s1Own.map((f) => f.driveFileId)).toEqual([staff1File.driveFileId]);

      const s1WithShared = await provisioner.listAuthorizedFiles({
        workspaceId: 'ws_files_1',
        authenticatedUserId: 'staff_1',
        isWorkspaceAdmin: false,
        includeWorkspaceShared: true,
      });
      expect(s1WithShared.map((f) => f.driveFileId).sort()).toEqual(
        [staff1File.driveFileId, sharedFile.driveFileId].sort()
      );

      // Staff 2 CANNOT download or delete Staff 1's private file
      await expect(
        provisioner.downloadAuthorizedFile({
          workspaceId: 'ws_files_1',
          authenticatedUserId: 'staff_2',
          isWorkspaceAdmin: false,
          driveFileId: staff1File.driveFileId,
          accessToken: 'tok_f',
        })
      ).rejects.toMatchObject({ status: 403, code: 'CROSS_USER_FILE_FORBIDDEN' });
      await expect(
        provisioner.deleteAuthorizedFile({
          workspaceId: 'ws_files_1',
          authenticatedUserId: 'staff_2',
          isWorkspaceAdmin: false,
          driveFileId: staff1File.driveFileId,
          accessToken: 'tok_f',
        })
      ).rejects.toMatchObject({ status: 403, code: 'CROSS_USER_FILE_FORBIDDEN' });

      // Staff 2 CANNOT delete workspace shared file
      await expect(
        provisioner.deleteAuthorizedFile({
          workspaceId: 'ws_files_1',
          authenticatedUserId: 'staff_2',
          isWorkspaceAdmin: false,
          driveFileId: sharedFile.driveFileId,
          accessToken: 'tok_f',
        })
      ).rejects.toMatchObject({ status: 403, code: 'SHARED_FOLDER_FORBIDDEN' });

      // Raw cross-workspace Drive file ID MUST be rejected with 404 even by Admin
      await expect(
        provisioner.downloadAuthorizedFile({
          workspaceId: 'ws_files_1',
          authenticatedUserId: 'admin_1',
          isWorkspaceAdmin: true,
          driveFileId: ws2File.driveFileId,
          accessToken: 'tok_f',
        })
      ).rejects.toMatchObject({ status: 404, code: 'DRIVE_FILE_NOT_FOUND' });

      // Admin replacement preserves all canonical folders and existing file mappings
      const replaced = await provisioner.replaceCompanyAdmin({
        workspaceId: 'ws_files_1',
        newAdminUid: 'admin_1_new',
        accessToken: 'tok_f',
      });
      expect(replaced.connection.workspaceRootFolderId).toBe(ws1Root.connection.workspaceRootFolderId);
      expect(replaced.connection.membersFolderId).toBe(ws1Root.connection.membersFolderId);
      expect(replaced.sharedFolders.sharedRootFolderId).toBe(ws1Root.sharedFolders.sharedRootFolderId);

      // Owner downloads own file cleanly via HTTP endpoint
      const callers: Record<string, VerifiedCaller> = {
        'tok-staff-1': {
          uid: 'staff_1',
          email: 's1@ws1.test',
          displayName: 'Staff 1',
          emailVerified: true,
          companyId: 'ws_files_1',
          role: 'company_staff',
        },
        'tok-staff-2': {
          uid: 'staff_2',
          email: 's2@ws1.test',
          displayName: 'Staff 2',
          emailVerified: true,
          companyId: 'ws_files_1',
          role: 'company_staff',
        },
      };
      const app = await createApp({
        enableVite: false,
        requireAuthForPaidRoutes: true,
        verifyMasterToken: async (t) => callers[t] || null,
        firestoreApi: {
          verifyToken: async (t: string) => callers[t] || null,
          isWorkspacePassActive: async () => true,
          isWorkspaceSuspended: async () => false,
          transport: async ({ method, url }: { method: string; url: string }) => {
            if (url.endsWith('workspaces/ws_files_1') && method === 'GET') {
              return { ok: true, status: 200, data: { fields: { ownerId: { stringValue: 'admin_1_new' } } } };
            }
            if (url.includes('workspaces/ws_files_1/members/') && method === 'GET') {
              const uid = url.split('/').pop()!;
              return {
                ok: true,
                status: 200,
                data: {
                  fields: {
                    uid: { stringValue: uid },
                    role: { stringValue: 'company_staff' },
                    status: { stringValue: 'active' },
                  },
                },
              };
            }
            return { ok: true, status: 200, data: { documents: [] } };
          },
        },
        googleByosTokenStore: makeTestTokenStore([
          { workspaceId: 'ws_files_1', uid: 'admin_1_new', accessToken: 'tok_f' },
        ]),
        postgresExecutor: executor,
        workspaceDriveProvisioner: provisioner,
        oauthFetch: drive.fetchImpl,
      });

      const listHttp = await request(app)
        .get('/api/byos/ws_files_1/drive/files')
        .set('Authorization', 'Bearer tok-staff-1')
        .expect(200);
      expect(listHttp.body.files).toHaveLength(1);

      const dlHttp = await request(app)
        .get(`/api/byos/ws_files_1/drive/files/${staff1File.driveFileId}/download`)
        .set('Authorization', 'Bearer tok-staff-1')
        .expect(200);
      expect(dlHttp.text).toBe('private-staff1-data');

      await request(app)
        .delete(`/api/byos/ws_files_1/drive/files/${staff1File.driveFileId}`)
        .set('Authorization', 'Bearer tok-staff-2')
        .expect(403);

      await request(app)
        .delete(`/api/byos/ws_files_1/drive/files/${staff1File.driveFileId}`)
        .set('Authorization', 'Bearer tok-staff-1')
        .expect(200);
      expect(drive.getDeleteCalls()).toBe(1);
    });
  });
});
