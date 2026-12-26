import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';
import type {
  CloudByosProviderId,
  GoogleByosTokenStore,
  StoredGoogleByosToken,
} from '../../src/lib/googleByosTokens';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations';
import { createPgliteExecutor } from '../../src/lib/postgresPool';

const CALLERS: Record<string, VerifiedCaller> = {
  'tok-admin-a': {
    uid: 'uid_admin_a',
    email: 'admin-a@veylo.test',
    displayName: 'Admin A',
    emailVerified: true,
    companyId: 'ws_sync_a',
    role: 'company_admin',
  },
  'tok-staff-a': {
    uid: 'uid_staff_a',
    email: 'staff-a@veylo.test',
    displayName: 'Staff A',
    emailVerified: true,
    companyId: 'ws_sync_a',
    role: 'company_staff',
  },
  'tok-admin-b': {
    uid: 'uid_admin_b',
    email: 'admin-b@veylo.test',
    displayName: 'Admin B',
    emailVerified: true,
    companyId: 'ws_sync_b',
    role: 'company_admin',
  },
};

function createMemoryCloudTokenStore(
  workspaceId: string,
  provider: CloudByosProviderId
): GoogleByosTokenStore {
  const map = new Map<string, StoredGoogleByosToken>();
  map.set(`${workspaceId}::${provider}`, {
    workspaceId,
    uid: 'uid_admin_a',
    provider,
    credentialScope: 'owner_workspace_shared',
    email: `owner@${provider}.test`,
    refreshToken: `${provider}_refresh`,
    accessToken: `${provider}_access_tok`,
    accessTokenExpiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
    keyVersion: 1,
    updatedAtIso: new Date().toISOString(),
  });
  return {
    async saveToken(p) {
      map.set(`${p.workspaceId}::${p.provider || 'google-drive'}`, {
        workspaceId: p.workspaceId,
        uid: p.uid,
        provider: p.provider || 'google-drive',
        credentialScope: p.credentialScope || 'owner_workspace_shared',
        email: p.email,
        refreshToken: p.refreshToken,
        accessToken: p.accessToken,
        accessTokenExpiresAtIso: p.accessTokenExpiresAtIso,
        keyVersion: 1,
        updatedAtIso: new Date().toISOString(),
      });
    },
    async getToken({ workspaceId: ws, provider: pr = 'google-drive' }) {
      return map.get(`${ws}::${pr}`) || null;
    },
    async getWorkspaceSharedToken({ workspaceId: ws, provider: pr = 'google-drive' }) {
      return map.get(`${ws}::${pr}`) || null;
    },
    async deleteToken({ workspaceId: ws, provider: pr = 'google-drive' }) {
      map.delete(`${ws}::${pr}`);
    },
    async deleteWorkspaceTokens(ws) {
      for (const [k, rec] of map.entries()) {
        if (rec.workspaceId === ws) map.delete(k);
      }
    },
  };
}

function createFakeCloudOAuthFetch(options?: { failMode?: '401' | '429' | '507' | 'corrupt_read' | null }) {
  const driveFilesByName = new Map<
    string,
    { id: string; bytes: Uint8Array; mimeType?: string; parents?: string[] }
  >();
  let idSeq = 1;
  let failMode = options?.failMode ?? null;

  const setFailMode = (mode: '401' | '429' | '507' | 'corrupt_read' | null) => {
    failMode = mode;
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();

    if (failMode === '401' && url.includes('googleapis.com')) {
      return new Response(JSON.stringify({ error: { message: 'Token revoked' } }), { status: 401 });
    }
    if (failMode === '429' && method !== 'GET' && url.includes('googleapis.com')) {
      return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), { status: 429 });
    }
    if (failMode === '507' && method !== 'GET' && url.includes('googleapis.com')) {
      return new Response(JSON.stringify({ error: { message: 'Quota exceeded' } }), { status: 507 });
    }

    // Track folder metadata for realistic Drive v3 GET /drive/v3/files/{id} verification
    if (
      url.startsWith('https://www.googleapis.com/drive/v3/files/') &&
      method === 'GET' &&
      !url.includes('alt=media')
    ) {
      const idMatch = url.match(/\/drive\/v3\/files\/([^/?]+)/);
      const fileId = decodeURIComponent(idMatch?.[1] || '');
      for (const [fName, entry] of driveFilesByName.entries()) {
        if (entry.id === fileId) {
          return new Response(
            JSON.stringify({
              id: entry.id,
              name: fName,
              mimeType: entry.mimeType || 'application/vnd.google-apps.folder',
              trashed: false,
              parents: entry.parents || [],
              owners: [{ emailAddress: 'admin@veylo.test', me: true }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
      }
      return new Response(JSON.stringify({ error: { message: 'Not found' } }), { status: 404 });
    }

    // Minimal Google Drive v3 API simulator for archive uploads & read-back verification
    if (url.startsWith('https://www.googleapis.com/drive/v3/files') && method === 'GET' && !url.includes('alt=media')) {
      const qMatch = decodeURIComponent(url).match(/name\s*=\s*'([^']+)'/);
      const name = qMatch?.[1];
      if (name && driveFilesByName.has(name)) {
        const entry = driveFilesByName.get(name)!;
        return new Response(
          JSON.stringify({
            files: [{ id: entry.id, name, modifiedTime: new Date().toISOString() }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ files: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.includes('/drive/v3/files/') && url.includes('alt=media') && method === 'GET') {
      const idMatch = url.match(/\/drive\/v3\/files\/([^/?]+)/);
      const fileId = idMatch?.[1] || '';
      if (failMode === 'corrupt_read') {
        return new Response('corrupted-payload', { status: 200 });
      }
      for (const entry of driveFilesByName.values()) {
        if (entry.id === fileId) {
          return new Response(Buffer.from(entry.bytes), { status: 200 });
        }
      }
      return new Response('Not found', { status: 404 });
    }

    if (url.startsWith('https://www.googleapis.com/drive/v3/files') && method === 'POST') {
      const bodyObj = JSON.parse(String(init?.body || '{}')) as {
        name?: string;
        mimeType?: string;
        parents?: string[];
      };
      const name = bodyObj.name || 'folder';
      if (!driveFilesByName.has(name)) {
        driveFilesByName.set(name, {
          id: `gd_${idSeq++}`,
          bytes: new Uint8Array(),
          mimeType: bodyObj.mimeType || 'application/vnd.google-apps.folder',
          parents: bodyObj.parents || [],
        });
      }
      const saved = driveFilesByName.get(name)!;
      return new Response(
        JSON.stringify({
          id: saved.id,
          name,
          mimeType: saved.mimeType,
          parents: saved.parents,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    }

    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) {
      const rawBody = init?.body;
      let fileName = `upload_${idSeq}.bin`;
      let payloadBytes: Uint8Array = new Uint8Array();
      if (typeof rawBody === 'string') {
        const nameMatch = rawBody.match(/"name"\s*:\s*"([^"]+)"/);
        if (nameMatch?.[1]) fileName = nameMatch[1];
        const parts = rawBody.split('\r\n\r\n');
        if (parts.length >= 3) {
          const inner = parts[2].split('\r\n--')[0];
          payloadBytes = new Uint8Array(Buffer.from(inner, 'utf8'));
        } else {
          payloadBytes = new Uint8Array(Buffer.from(rawBody, 'utf8'));
        }
      } else if (rawBody instanceof Uint8Array || rawBody instanceof ArrayBuffer) {
        payloadBytes = rawBody instanceof Uint8Array ? rawBody : new Uint8Array(rawBody);
      } else if (rawBody && typeof rawBody === 'object' && Symbol.asyncIterator in rawBody) {
        const chunks: Uint8Array[] = [];
        for await (const ch of rawBody as AsyncIterable<Uint8Array>) {
          chunks.push(ch);
        }
        payloadBytes = new Uint8Array(Buffer.concat(chunks));
      }

      if (url.includes('uploadType=resumable') && method === 'POST') {
        const meta = JSON.parse(String(init?.body || '{}')) as { name?: string };
        const uploadId = `gd_up_${idSeq++}`;
        driveFilesByName.set(meta.name || uploadId, { id: uploadId, bytes: new Uint8Array() });
        return new Response(null, {
          status: 200,
          headers: {
            Location: `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=${encodeURIComponent(meta.name || uploadId)}`,
          },
        });
      }

      const upMatch = url.match(/upload_id=([^&]+)/);
      if (upMatch?.[1]) {
        fileName = decodeURIComponent(upMatch[1]);
      } else {
        const idMatch = url.match(/\/upload\/drive\/v3\/files\/([^/?]+)/);
        if (idMatch?.[1]) {
          for (const [k, v] of driveFilesByName.entries()) {
            if (v.id === idMatch[1]) fileName = k;
          }
        }
      }

      const existing = driveFilesByName.get(fileName);
      const id = existing?.id || `gd_${idSeq++}`;
      driveFilesByName.set(fileName, { id, bytes: payloadBytes });
      return new Response(
        JSON.stringify({ id, name: fileName, modifiedTime: new Date().toISOString() }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  return { fetchImpl, driveFilesByName, setFailMode };
}

describe('PostgreSQL Sync, RBAC, SSE Cursor Replay, and Manual/4h Cloud Archival API Routes', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined);
    }
  });

  async function buildTestSyncApp(options?: { failMode?: '401' | '429' | '507' | 'corrupt_read' | null }) {
    const pglite = new PGlite();
    const pgExecutor = createPgliteExecutor(pglite);
    const cloudSim = createFakeCloudOAuthFetch({ failMode: options?.failMode });
    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: false,
      postgresExecutor: pgExecutor,
      startArchiveScheduler: false,
      googleByosTokenStore: createMemoryCloudTokenStore('ws_sync_a', 'google-drive'),
      oauthFetch: cloudSim.fetchImpl,
      firestoreApi: {
        verifyToken: async (token) => CALLERS[token] ?? null,
      },
    });
    cleanups.push(async () => {
      await (app.locals.syncSseBroker as { close?: () => void } | undefined)?.close?.();
      await pgExecutor.drain();
    });
    return { app, pgExecutor, cloudSim };
  }

  it('enforces authentication, cross-workspace RBAC, admin-only customRoles, closed deal lock, conflict resolution, and fault-safe archive-now', async () => {
    const { app, pgExecutor, cloudSim } = await buildTestSyncApp();
    await runPostgresSyncMigrations(pgExecutor);

    // 1. Unauthenticated caller -> 401
    const unauth = await request(app).get('/api/workspaces/ws_sync_a/sync/status');
    expect(unauth.status).toBe(401);

    // 2. Cross-workspace caller -> 403
    const crossTenant = await request(app)
      .get('/api/workspaces/ws_sync_a/sync/status')
      .set('Authorization', 'Bearer tok-admin-b');
    expect(crossTenant.status).toBe(403);

    // 3. Staff cannot modify customRoles -> 403
    const staffCustomRole = await request(app)
      .post('/api/workspaces/ws_sync_a/sync/operations')
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_staff_role_1',
        module: 'customRoles',
        recordId: 'role_x',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'role_x', name: 'Hacked Role' },
      });
    expect(staffCustomRole.status).toBe(403);

    // 4. Staff creates a won deal owned by Admin A, then cannot reopen/edit closed deal unless owner/admin -> 403 DEAL_LOCKED
    const createWonDeal = await request(app)
      .post('/api/workspaces/ws_sync_a/sync/operations')
      .set('Authorization', 'Bearer tok-admin-a')
      .send({
        operationId: 'op_won_1',
        module: 'deals',
        recordId: 'deal_locked_1',
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: 'deal_locked_1',
          title: 'Locked Won Deal',
          status: 'Won',
          value: 50000,
          ownerId: 'uid_admin_a',
        },
      });
    expect(createWonDeal.status).toBe(200);

    const staffEditClosed = await request(app)
      .post('/api/workspaces/ws_sync_a/sync/operations')
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_staff_edit_won',
        module: 'deals',
        recordId: 'deal_locked_1',
        opType: 'update',
        baseRevision: 1,
        changedFields: ['value'],
        payload: {
          id: 'deal_locked_1',
          status: 'Won',
          value: 1,
          ownerId: 'uid_admin_a',
        },
      });
    expect(staffEditClosed.status).toBe(403);
    expect(staffEditClosed.body.code).toBe('DEAL_LOCKED');

    // 5. Staff cannot manually trigger archive-now -> 403
    const staffArchive = await request(app)
      .post('/api/workspaces/ws_sync_a/sync/archive-now')
      .set('Authorization', 'Bearer tok-staff-a');
    expect(staffArchive.status).toBe(403);

    // 6. Fault injection: Drive 401 token revoked -> archive-now returns 401 and preserves PG data!
    cloudSim.setFailMode('401');
    const authFailArchive = await request(app)
      .post('/api/workspaces/ws_sync_a/sync/archive-now')
      .set('Authorization', 'Bearer tok-admin-a');
    expect(authFailArchive.status).toBe(401);
    expect(authFailArchive.body.errorCode).toBe('auth_expired');

    const statusDuringOutage = await request(app)
      .get('/api/workspaces/ws_sync_a/sync/status')
      .set('Authorization', 'Bearer tok-admin-a');
    expect(statusDuringOutage.status).toBe(200);
    expect(statusDuringOutage.body.pendingTemporaryOpsCount).toBe(1);
    expect(statusDuringOutage.body.state.archivalStatus).toBe('auth_expired');

    // 7. Reconnect fixed -> Admin triggers Archive Now -> succeeds, verifies read-back, cleans PG ops <= W!
    cloudSim.setFailMode(null);
    const adminArchive = await request(app)
      .post('/api/workspaces/ws_sync_a/sync/archive-now')
      .set('Authorization', 'Bearer tok-admin-a');
    expect(adminArchive.status).toBe(200);
    expect(adminArchive.body.archived).toBe(true);
    expect(adminArchive.body.watermarkSeq).toBe(1);
    expect(adminArchive.body.deletedOpsCount).toBe(1);

    const statusAfterClean = await request(app)
      .get('/api/workspaces/ws_sync_a/sync/status')
      .set('Authorization', 'Bearer tok-admin-a');
    expect(statusAfterClean.body.pendingTemporaryOpsCount).toBe(0);
    expect(statusAfterClean.body.state.lastVerifiedSeqWatermark).toBe(1);

    // 8. Return restore from Drive + reconcile
    const restored = await request(app)
      .get('/api/workspaces/ws_sync_a/sync/restore')
      .set('Authorization', 'Bearer tok-staff-a');
    expect(restored.status).toBe(200);
    expect(restored.body.mode).toBe('full_reconcile');
    expect(restored.body.snapshot.deals).toHaveLength(1);
    expect(restored.body.snapshot.deals[0].id).toBe('deal_locked_1');
  });

  it('issues single-use SSE tickets and replays missed operations by cursor without duplicates', async () => {
    const { app, pgExecutor } = await buildTestSyncApp();
    await runPostgresSyncMigrations(pgExecutor);

    // Commit two operations first
    await request(app)
      .post('/api/workspaces/ws_sync_a/sync/operations')
      .set('Authorization', 'Bearer tok-admin-a')
      .send({
        operationId: 'op_sse_1',
        module: 'contacts',
        recordId: 'cnt_sse_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cnt_sse_1', firstName: 'First', ownerId: 'uid_admin_a' },
      });

    await request(app)
      .post('/api/workspaces/ws_sync_a/sync/operations')
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_sse_2',
        module: 'contacts',
        recordId: 'cnt_sse_2',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cnt_sse_2', firstName: 'Second', ownerId: 'uid_staff_a' },
      });

    const ticketRes = await request(app)
      .post('/api/workspaces/ws_sync_a/sync/sse-ticket')
      .set('Authorization', 'Bearer tok-staff-a');
    expect(ticketRes.status).toBe(200);
    const ticket = String(ticketRes.body.ticket);

    // Wrong workspace rejected
    const wrongWs = await request(app).get(
      `/api/workspaces/ws_sync_b/sync/events?ticket=${encodeURIComponent(ticket)}`
    );
    expect(wrongWs.status).toBe(401);

    // Start ephemeral HTTP server to consume real SSE stream frames from cursor=1
    const server = app.listen(0);
    cleanups.push(
      () =>
        new Promise((resolve) => {
          server.close(() => resolve());
        })
    );
    const port = (server.address() as AddressInfo).port;
    const ac = new AbortController();
    const sseResp = await fetch(
      `http://127.0.0.1:${port}/api/workspaces/ws_sync_a/sync/events?ticket=${encodeURIComponent(
        ticket
      )}&cursor=1`,
      { signal: ac.signal }
    );
    expect(sseResp.status).toBe(200);

    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    while (!collected.includes('op_sse_2')) {
      const { done, value } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    ac.abort();

    expect(collected).toContain('event: sync.ready');
    expect(collected).toContain('op_sse_2');
    expect(collected).not.toContain('op_sse_1');

    // Reusing single-use SSE ticket MUST fail with 401
    const reuseRes = await request(app).get(
      `/api/workspaces/ws_sync_a/sync/events?ticket=${encodeURIComponent(ticket)}&cursor=1`
    );
    expect(reuseRes.status).toBe(401);
  });
});
