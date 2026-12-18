import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { savePartitionedWorkspace } from '../../src/lib/byosPartitionEngine';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';
import type {
  CloudByosProviderId,
  GoogleByosTokenStore,
  StoredGoogleByosToken,
} from '../../src/lib/googleByosTokens';
import { createFullServerCloudByosTransport } from '../../src/lib/serverByosBroker';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm';

const TEST_CALLERS: Record<string, VerifiedCaller> = {
  'tok-owner-a': {
    uid: 'uid_owner_a',
    email: 'owner-a@team.test',
    displayName: 'Owner A',
    emailVerified: true,
    companyId: 'ws_team_a',
    role: 'company_admin',
  },
  'tok-staff-a1': {
    uid: 'uid_staff_a1',
    email: 'staff1@team.test',
    displayName: 'Staff One',
    emailVerified: true,
    companyId: 'ws_team_a',
    role: 'company_staff',
  },
  'tok-staff-a2': {
    uid: 'uid_staff_a2',
    email: 'staff2@team.test',
    displayName: 'Staff Two',
    emailVerified: true,
    companyId: 'ws_team_a',
    role: 'company_staff',
  },
  'tok-owner-b': {
    uid: 'uid_owner_b',
    email: 'owner-b@other.test',
    displayName: 'Owner B',
    emailVerified: true,
    companyId: 'ws_team_b',
    role: 'company_admin',
  },
};

function createMemoryByosTokenStore(
  initial: Array<{ workspaceId: string; provider: CloudByosProviderId; uid: string; accessToken: string }>
): GoogleByosTokenStore {
  const map = new Map<string, StoredGoogleByosToken>();
  for (const item of initial) {
    map.set(`${item.workspaceId}::${item.provider}`, {
      workspaceId: item.workspaceId,
      uid: item.uid,
      provider: item.provider,
      credentialScope: 'owner_workspace_shared',
      email: `${item.provider}-owner@team.test`,
      refreshToken: `${item.provider}_refresh_secret`,
      accessToken: item.accessToken,
      accessTokenExpiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
      keyVersion: 1,
      updatedAtIso: new Date().toISOString(),
    });
  }
  return {
    async saveToken(params) {
      map.set(`${params.workspaceId}::${params.provider || 'google-drive'}`, {
        workspaceId: params.workspaceId,
        uid: params.uid,
        provider: params.provider || 'google-drive',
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
      return map.get(`${workspaceId}::${provider}`) || null;
    },
    async getWorkspaceSharedToken({ workspaceId, provider = 'google-drive' }) {
      return map.get(`${workspaceId}::${provider}`) || null;
    },
    async deleteToken({ workspaceId, provider = 'google-drive' }) {
      map.delete(`${workspaceId}::${provider}`);
    },
    async deleteWorkspaceTokens(workspaceId) {
      for (const [k, rec] of map.entries()) {
        if (rec.workspaceId === workspaceId) map.delete(k);
      }
    },
  };
}

interface StoredCloudItem {
  id: string;
  name: string;
  bytes: Uint8Array;
  mimeType: string;
  version: string;
  modifiedTime: string;
}

function createStatefulMultiCloudOAuthFetch(options?: { failManifestWritesRemaining?: number }) {
  const filesByKey = new Map<string, StoredCloudItem>();
  const filesById = new Map<string, { key: string; item: StoredCloudItem }>();
  const uploadSessions = new Map<string, { key: string; name: string; mimeType: string }>();
  let idCounter = 1;
  let versionCounter = 1;
  let failWrites = options?.failManifestWritesRemaining || 0;

  const driveFoldersById = new Map<string, string>();
  const driveFoldersByPath = new Map<string, string>();

  const ensureDriveFolder = (pathStr: string): string => {
    const existing = driveFoldersByPath.get(pathStr);
    if (existing) return existing;
    const id = `gdir_${idCounter++}`;
    driveFoldersByPath.set(pathStr, id);
    driveFoldersById.set(id, pathStr);
    return id;
  };

  const toStorageKey = (rawPath: string) =>
    rawPath
      .replace(/^\/?Veylo CRM\//, '')
      .replace(/^\/?veylo_crm\//, '')
      .replace(/^\/+/, '');

  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();

    if (
      url.includes('oauth2.googleapis.com/token') ||
      url.includes('login.microsoftonline.com') ||
      url.includes('api.dropboxapi.com/oauth2/token')
    ) {
      return new Response(
        JSON.stringify({ access_token: 'refreshed_tok', expires_in: 3600 }),
        { status: 200 }
      );
    }

    // --- Google Drive API mock ---
    if (url.startsWith('https://www.googleapis.com/')) {
      if (url.includes('/drive/v3/files?q=')) {
        const q = decodeURIComponent(new URL(url).searchParams.get('q') || '');
        const nameMatch = q.match(/name='([^']+)'/);
        const parentMatch = q.match(/'([^']+)' in parents/);
        const parentPath = parentMatch ? driveFoldersById.get(parentMatch[1]) || '' : '';
        const name = nameMatch ? nameMatch[1].replace(/\\'/g, "'") : '';
        const isFolderQuery = q.includes("mimeType='application/vnd.google-apps.folder'");

        if (isFolderQuery) {
          const folderRel = name === 'Veylo CRM' ? '' : parentPath ? `${parentPath}/${name}` : name;
          const folderId = driveFoldersByPath.get(folderRel);
          return new Response(JSON.stringify({ files: folderId ? [{ id: folderId }] : [] }), { status: 200 });
        }

        const key = parentPath ? `${parentPath}/${name}` : name;
        const item = filesByKey.get(key);
        return new Response(
          JSON.stringify({
            files: item
              ? [{ id: item.id, name: item.name, modifiedTime: item.modifiedTime, version: item.version, headRevisionId: item.version }]
              : [],
          }),
          { status: 200 }
        );
      }

      if (url.endsWith('/drive/v3/files?fields=id') && method === 'POST') {
        const body = JSON.parse(String(init?.body || '{}')) as { name: string; parents?: string[] };
        const parentPath = body.parents?.[0] ? driveFoldersById.get(body.parents[0]) || '' : '';
        const rel = body.name === 'Veylo CRM' ? '' : parentPath ? `${parentPath}/${body.name}` : body.name;
        const id = ensureDriveFolder(rel);
        return new Response(JSON.stringify({ id }), { status: 200 });
      }

      if (url.includes('uploadType=resumable') && (method === 'POST' || method === 'PATCH')) {
        const sessionId = `gup_${idCounter++}`;
        const body = JSON.parse(String(init?.body || '{}')) as { name: string; parents?: string[]; mimeType?: string };
        let key = '';
        if (method === 'PATCH') {
          const existingId = decodeURIComponent(url.split('/files/')[1].split('?')[0]);
          key = filesById.get(existingId)?.key || body.name;
        } else {
          const parentPath = body.parents?.[0] ? driveFoldersById.get(body.parents[0]) || '' : '';
          key = parentPath ? `${parentPath}/${body.name}` : body.name;
        }
        uploadSessions.set(sessionId, { key, name: body.name, mimeType: body.mimeType || 'application/octet-stream' });
        return new Response(null, {
          status: 200,
          headers: { Location: `https://www.googleapis.com/upload/session/${sessionId}` },
        });
      }

      if (url.startsWith('https://www.googleapis.com/upload/session/')) {
        const sessionId = url.split('/').pop()!;
        const meta = uploadSessions.get(sessionId)!;
        const ab = await new Response(init?.body as BodyInit).arrayBuffer();
        const item: StoredCloudItem = {
          id: filesByKey.get(meta.key)?.id || `gd_${idCounter++}`,
          name: meta.name,
          bytes: new Uint8Array(ab),
          mimeType: meta.mimeType,
          version: `v_${versionCounter++}`,
          modifiedTime: new Date().toISOString(),
        };
        filesByKey.set(meta.key, item);
        filesById.set(item.id, { key: meta.key, item });
        return new Response(
          JSON.stringify({ id: item.id, name: item.name, mimeType: item.mimeType, size: String(item.bytes.byteLength), modifiedTime: item.modifiedTime }),
          { status: 200 }
        );
      }

      if (url.includes('uploadType=multipart') && method === 'POST') {
        const raw = String(init?.body || '');
        const parts = raw.split('\r\n\r\n');
        const meta = JSON.parse(parts[1].split('\r\n--')[0]) as { name: string; parents?: string[] };
        const jsonBody = parts[2].split('\r\n--veylo_srv_boundary_8x2--')[0];
        const parentPath = meta.parents?.[0] ? driveFoldersById.get(meta.parents[0]) || '' : '';
        const key = parentPath ? `${parentPath}/${meta.name}` : meta.name;
        if (failWrites > 0 && key.endsWith('/manifest.json')) {
          failWrites -= 1;
          return new Response('Simulated manifest failure', { status: 500 });
        }
        const item: StoredCloudItem = {
          id: `gd_${idCounter++}`,
          name: meta.name,
          bytes: new TextEncoder().encode(jsonBody),
          mimeType: 'application/json',
          version: `v_${versionCounter++}`,
          modifiedTime: new Date().toISOString(),
        };
        filesByKey.set(key, item);
        filesById.set(item.id, { key, item });
        return new Response(JSON.stringify({ id: item.id, modifiedTime: item.modifiedTime, version: item.version, headRevisionId: item.version }), { status: 200 });
      }

      if (url.includes('uploadType=media') && method === 'PATCH') {
        const id = decodeURIComponent(url.split('/files/')[1].split('?')[0]);
        const found = filesById.get(id);
        if (!found) return new Response('Not found', { status: 404 });
        if (failWrites > 0 && found.key.endsWith('/manifest.json')) {
          failWrites -= 1;
          return new Response('Simulated manifest failure', { status: 500 });
        }
        found.item.bytes = new TextEncoder().encode(String(init?.body || ''));
        found.item.version = `v_${versionCounter++}`;
        found.item.modifiedTime = new Date().toISOString();
        return new Response(JSON.stringify({ id, modifiedTime: found.item.modifiedTime, version: found.item.version, headRevisionId: found.item.version }), { status: 200 });
      }

      if (url.includes('?alt=media') && method === 'GET') {
        const id = decodeURIComponent(url.split('/files/')[1].split('?')[0]);
        const found = filesById.get(id);
        if (!found) return new Response('Not Found', { status: 404 });
        return new Response(found.item.bytes.slice(), {
          status: 200,
          headers: {
            ETag: found.item.version,
            'Content-Type': found.item.mimeType,
            'Content-Length': String(found.item.bytes.byteLength),
          },
        });
      }

      if (url.includes('/drive/v3/files/') && method === 'DELETE') {
        const id = decodeURIComponent(url.split('/files/')[1].split('?')[0]);
        const found = filesById.get(id);
        if (found) {
          filesByKey.delete(found.key);
          filesById.delete(id);
        }
        return new Response(null, { status: 204 });
      }
    }

    // --- OneDrive Graph API mock ---
    if (url.startsWith('https://graph.microsoft.com/')) {
      if (url.includes(':/children') && method === 'POST') {
        return new Response(JSON.stringify({ id: `od_dir_${idCounter++}` }), { status: 201 });
      }
      if (url.includes('/approot:/')) {
        const inner = url.split('/approot:/')[1];
        const relEncoded = inner.split(':/')[0];
        const key = toStorageKey(relEncoded.split('/').map(decodeURIComponent).join('/'));

        if (url.endsWith(':/createUploadSession') && method === 'POST') {
          const sessionId = `odup_${idCounter++}`;
          uploadSessions.set(sessionId, { key, name: key.split('/').pop()!, mimeType: 'application/octet-stream' });
          return new Response(JSON.stringify({ uploadUrl: `https://graph.microsoft.com/uploadSession/${sessionId}` }), { status: 200 });
        }
        if (url.endsWith(':/content') && method === 'PUT') {
          if (failWrites > 0 && key.endsWith('/manifest.json')) {
            failWrites -= 1;
            return new Response('Simulated manifest failure', { status: 500 });
          }
          const ab = init?.body
            ? await new Response(init.body as BodyInit).arrayBuffer()
            : new ArrayBuffer(0);
          const item: StoredCloudItem = {
            id: filesByKey.get(key)?.id || `od_${idCounter++}`,
            name: key.split('/').pop()!,
            bytes: new Uint8Array(ab),
            mimeType: 'application/json',
            version: `odv_${versionCounter++}`,
            modifiedTime: new Date().toISOString(),
          };
          filesByKey.set(key, item);
          filesById.set(item.id, { key, item });
          return new Response(JSON.stringify({ id: item.id, eTag: item.version, lastModifiedDateTime: item.modifiedTime }), { status: 200 });
        }
        if (url.endsWith(':/content') && method === 'GET') {
          const item = filesByKey.get(key);
          if (!item) return new Response('Not Found', { status: 404 });
          return new Response(item.bytes.slice(), { status: 200, headers: { ETag: item.version } });
        }
        if (method === 'GET') {
          const item = filesByKey.get(key);
          if (!item) return new Response('Not Found', { status: 404 });
          return new Response(JSON.stringify({ id: item.id, eTag: item.version, lastModifiedDateTime: item.modifiedTime }), { status: 200 });
        }
        if (method === 'DELETE') {
          const item = filesByKey.get(key);
          if (item) {
            filesByKey.delete(key);
            filesById.delete(item.id);
          }
          return new Response(null, { status: 204 });
        }
      }
      if (url.startsWith('https://graph.microsoft.com/uploadSession/')) {
        const sid = url.split('/').pop()!;
        const meta = uploadSessions.get(sid)!;
        const ab = await new Response(init?.body as BodyInit).arrayBuffer();
        const item: StoredCloudItem = {
          id: filesByKey.get(meta.key)?.id || `od_${idCounter++}`,
          name: meta.name,
          bytes: new Uint8Array(ab),
          mimeType: meta.mimeType,
          version: `odv_${versionCounter++}`,
          modifiedTime: new Date().toISOString(),
        };
        filesByKey.set(meta.key, item);
        filesById.set(item.id, { key: meta.key, item });
        return new Response(JSON.stringify({ id: item.id, name: item.name, size: item.bytes.byteLength, lastModifiedDateTime: item.modifiedTime }), { status: 201 });
      }
      if (url.includes('/drive/items/') && url.endsWith('/content') && method === 'GET') {
        const id = decodeURIComponent(url.split('/drive/items/')[1].replace('/content', ''));
        const found = filesById.get(id);
        if (!found) return new Response('Not Found', { status: 404 });
        return new Response(found.item.bytes.slice(), {
          status: 200,
          headers: { 'Content-Type': found.item.mimeType, 'Content-Length': String(found.item.bytes.byteLength) },
        });
      }
      if (url.includes('/drive/items/') && method === 'DELETE') {
        const id = decodeURIComponent(url.split('/drive/items/')[1]);
        const found = filesById.get(id);
        if (found) {
          filesByKey.delete(found.key);
          filesById.delete(id);
        }
        return new Response(null, { status: 204 });
      }
    }

    // --- Dropbox API mock ---
    if (url.includes('dropboxapi.com')) {
      const hdrs = (init?.headers || {}) as Record<string, string>;
      if (url.includes('/2/files/get_metadata')) {
        const body = JSON.parse(String(init?.body || '{}')) as { path: string };
        const key = toStorageKey(body.path);
        const item = filesByKey.get(key);
        if (!item) return new Response(JSON.stringify({ error_summary: 'path/not_found' }), { status: 409 });
        return new Response(JSON.stringify({ id: item.id, rev: item.version, size: item.bytes.byteLength, server_modified: item.modifiedTime }), { status: 200 });
      }
      if (url.includes('/2/files/upload')) {
        const arg = JSON.parse(hdrs['Dropbox-API-Arg']) as { path: string };
        const key = toStorageKey(arg.path);
        if (failWrites > 0 && key.endsWith('/manifest.json')) {
          failWrites -= 1;
          return new Response('Simulated manifest failure', { status: 500 });
        }
        const ab = await new Response(init?.body as BodyInit).arrayBuffer();
        const item: StoredCloudItem = {
          id: `id:${arg.path}`,
          name: key.split('/').pop()!,
          bytes: new Uint8Array(ab),
          mimeType: 'application/octet-stream',
          version: `rev_${versionCounter++}`,
          modifiedTime: new Date().toISOString(),
        };
        filesByKey.set(key, item);
        filesById.set(item.id, { key, item });
        return new Response(
          JSON.stringify({
            id: item.id,
            rev: item.version,
            path_display: arg.path,
            path_lower: arg.path.toLowerCase(),
            size: item.bytes.byteLength,
            server_modified: item.modifiedTime,
          }),
          { status: 200 }
        );
      }
      if (url.includes('/2/files/download')) {
        const arg = JSON.parse(hdrs['Dropbox-API-Arg']) as { path: string };
        const lookup = arg.path.startsWith('id:')
          ? filesById.get(arg.path)?.item
          : filesByKey.get(toStorageKey(arg.path)) ||
            Array.from(filesByKey.entries()).find(
              ([k]) => k.toLowerCase() === toStorageKey(arg.path).toLowerCase()
            )?.[1];
        if (!lookup) return new Response(JSON.stringify({ error_summary: 'path/not_found' }), { status: 409 });
        return new Response(lookup.bytes.slice(), {
          status: 200,
          headers: {
            'Dropbox-API-Result': JSON.stringify({ rev: lookup.version, server_modified: lookup.modifiedTime }),
            'Content-Length': String(lookup.bytes.byteLength),
          },
        });
      }
      if (url.includes('/2/files/delete_v2')) {
        const body = JSON.parse(String(init?.body || '{}')) as { path: string };
        const key = body.path.startsWith('id:') ? filesById.get(body.path)?.key : toStorageKey(body.path);
        if (key) {
          const item = filesByKey.get(key);
          filesByKey.delete(key);
          if (item) filesById.delete(item.id);
        }
        return new Response(JSON.stringify({ metadata: {} }), { status: 200 });
      }
    }

    return new Response(`Unhandled URL: ${url}`, { status: 500 });
  };

  const seedSnapshot = async (
    workspaceId: string,
    providerId: CloudByosProviderId,
    accessToken: string,
    snapshot: WorkspaceBackupSnapshot
  ) => {
    const transport = createFullServerCloudByosTransport({
      workspaceId,
      provider: providerId,
      accessToken,
      fetchImpl: fetchMock,
    });
    await savePartitionedWorkspace(transport, snapshot, { workspaceId });
  };

  return { fetchMock, seedSnapshot, filesByKey };
}

function makeFirestoreMockForTeam(staffVisibilityMode: 'all' | 'assigned', storageProvider: CloudByosProviderId) {
  return {
    verifyToken: async (tok: string) => TEST_CALLERS[tok] || null,
    isWorkspacePassActive: async () => true,
    isWorkspaceSuspended: async () => false,
    transport: async ({ method, url }: { method: string; url: string }) => {
      if (url.endsWith('workspaces/ws_team_a') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          data: {
            fields: {
              ownerId: { stringValue: 'uid_owner_a' },
              storageProvider: { stringValue: storageProvider },
              storageConnected: { booleanValue: true },
              staffVisibilityMode: { stringValue: staffVisibilityMode },
            },
          },
        };
      }
      if (url.includes('workspaces/ws_team_a/members/') && method === 'GET') {
        const uid = url.split('/').pop()!;
        const role = uid === 'uid_owner_a' ? 'company_admin' : 'company_staff';
        return {
          ok: true,
          status: 200,
          data: {
            fields: {
              uid: { stringValue: uid },
              role: { stringValue: role },
              status: { stringValue: 'active' },
            },
          },
        };
      }
      return { ok: true, status: 200, data: { documents: [] } };
    },
  };
}

function makeSampleWorkspaceSnapshot(storageProvider: CloudByosProviderId, staffVisibilityMode: 'all' | 'assigned'): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 1,
    exportedAt: '2026-12-18T10:00:00.000Z',
    workspace: {
      name: 'Team Attachment WS',
      industry: 'SaaS',
      currency: 'USD',
      monthlyGoal: 50000,
      interfaceMode: 'complete',
      customStages: [],
      pipelines: [],
      customFields: [],
      dashboardLayout: ['kpis'],
      storageProvider,
      storageConnected: true,
      staffVisibilityMode,
      fileLinks: [],
    },
    companies: [
      {
        id: 'co_shared',
        name: 'Acme Co',
        domain: 'acme.test',
        industry: 'SaaS',
        size: '11-50',
        annualRevenue: 100000,
        phone: '',
        city: '',
        country: '',
        accountType: 'Prospect',
        notes: '',
        customValues: {},
        sharedWithUids: ['uid_staff_a1'],
      },
    ],
    contacts: [
      {
        id: 'ct_staff1',
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@acme.test',
        phone: '',
        jobTitle: 'VP',
        companyId: 'co_shared',
        companyName: 'Acme Co',
        lifecycleStage: 'Opportunity',
        leadStatus: 'Connected',
        leadScore: 80,
        source: 'Inbound Form',
        tags: [],
        notes: '',
        lastContactedAt: '2026-12-18',
        customValues: {},
        sharedWithUids: ['uid_staff_a1'],
      },
    ],
    deals: [
      {
        id: 'deal_staff1',
        title: 'Staff 1 Restricted Deal',
        value: 15000,
        stage: 'Proposal',
        pipelineId: 'default',
        companyId: 'co_shared',
        companyName: 'Acme Co',
        contactId: 'ct_staff1',
        contactName: 'Ada Lovelace',
        probability: 60,
        priority: 'High',
        expectedCloseDate: '2026-12-31',
        source: 'Inbound Form',
        lostReason: '',
        notes: '',
        customValues: {},
        sharedWithUids: ['uid_staff_a1'],
        status: 'Open',
      },
      {
        id: 'deal_staff2',
        title: 'Staff 2 Restricted Deal',
        value: 19000,
        stage: 'Discovery',
        pipelineId: 'default',
        companyId: '',
        companyName: '',
        contactId: '',
        contactName: '',
        probability: 20,
        priority: 'Medium',
        expectedCloseDate: '2026-12-31',
        source: 'Outbound',
        lostReason: '',
        notes: '',
        customValues: {},
        sharedWithUids: ['uid_staff_a2'],
        status: 'Open',
      },
    ],
    activities: [],
    campaigns: [],
    quotes: [
      {
        id: 'qt_staff1',
        number: 'QT-1001',
        kind: 'Quote',
        title: 'Annual License Quote',
        dealId: 'deal_staff1',
        dealTitle: 'Staff 1 Restricted Deal',
        companyId: 'co_shared',
        companyName: 'Acme Co',
        contactId: 'ct_staff1',
        contactName: 'Ada Lovelace',
        status: 'Draft',
        issueDate: '2026-12-18',
        dueDate: '2026-12-31',
        items: [],
        taxRate: 0,
        discount: 0,
        total: 15000,
        notes: '',
      },
    ],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
  };
}

describe('Server-Brokered BYOS Cloud Attachments API (Multi-Cloud, RBAC, Concurrency & Recovery)', () => {
  it.each<CloudByosProviderId>(['google-drive', 'onedrive', 'dropbox'])(
    'streams upload, retrieval, headers, and RBAC deletion on %s without leaking owner tokens',
    async (providerId) => {
      const { fetchMock, seedSnapshot } = createStatefulMultiCloudOAuthFetch();
      const accessToken = `secret_owner_${providerId}_tok`;
      await seedSnapshot(
        'ws_team_a',
        providerId,
        accessToken,
        makeSampleWorkspaceSnapshot(providerId, 'assigned')
      );
      const tokenStore = createMemoryByosTokenStore([
        {
          workspaceId: 'ws_team_a',
          provider: providerId,
          uid: 'uid_owner_a',
          accessToken,
        },
      ]);

      const app = await createApp({
        enableVite: false,
        requireAuthForPaidRoutes: true,
        verifyMasterToken: async (t) => TEST_CALLERS[t] || null,
        firestoreApi: makeFirestoreMockForTeam('assigned', providerId),
        googleByosTokenStore: tokenStore,
        oauthFetch: fetchMock,
      });

      const binaryPayload = Buffer.from(`%PDF-1.4\nQuote binary for ${providerId}\n%%EOF`, 'utf8');

      // Staff 1 uploads an attachment to their Quote using owner's server-held OAuth credentials
      const upRes = await request(app)
        .post('/api/workspaces/ws_team_a/byos/files/upload')
        .set('Authorization', 'Bearer tok-staff-a1')
        .set('Content-Type', 'application/octet-stream')
        .set('x-attachment-filename', encodeURIComponent('Annual License "Quote".pdf'))
        .set('x-attachment-mime', encodeURIComponent('application/pdf'))
        .set('x-attachment-size', String(binaryPayload.byteLength))
        .set('x-linked-entity-type', 'quote')
        .set('x-linked-entity-id', 'qt_staff1')
        .set('x-linked-entity-name', encodeURIComponent('QT-1001'))
        .send(binaryPayload)
        .expect(201);

      expect(upRes.body.ok).toBe(true);
      const attachmentId = upRes.body.fileLink.id;
      expect(upRes.body.fileLink.provider).toBe(providerId);
      expect(upRes.body.fileLink.uploadedByUid).toBe('uid_staff_a1');
      // Never leak owner OAuth token to staff response
      expect(JSON.stringify(upRes.body)).not.toContain(accessToken);

      // Staff 1 lists & sees attachment after simulated refresh / re-login
      const listStaff1 = await request(app)
        .get('/api/workspaces/ws_team_a/byos/files')
        .set('Authorization', 'Bearer tok-staff-a1')
        .expect(200);
      expect(listStaff1.body.files).toHaveLength(1);
      expect(listStaff1.body.files[0].id).toBe(attachmentId);

      // Staff 2 in assigned-only visibility mode CANNOT see, download, relink, or delete Staff 1's quote attachment
      const listStaff2 = await request(app)
        .get('/api/workspaces/ws_team_a/byos/files')
        .set('Authorization', 'Bearer tok-staff-a2')
        .expect(200);
      expect(listStaff2.body.files).toHaveLength(0);

      await request(app)
        .get(`/api/workspaces/ws_team_a/byos/files/${attachmentId}/content`)
        .set('Authorization', 'Bearer tok-staff-a2')
        .expect(403);

      await request(app)
        .delete(`/api/workspaces/ws_team_a/byos/files/${attachmentId}`)
        .set('Authorization', 'Bearer tok-staff-a2')
        .expect(403);

      // Cross-tenant isolation: Owner B from ws_team_b rejected with 403
      await request(app)
        .get(`/api/workspaces/ws_team_a/byos/files/${attachmentId}/content`)
        .set('Authorization', 'Bearer tok-owner-b')
        .expect(403);

      // Staff 1 downloads exact original binary bytes with safe security headers
      const dlRes = await request(app)
        .get(`/api/workspaces/ws_team_a/byos/files/${attachmentId}/content?download=1`)
        .set('Authorization', 'Bearer tok-staff-a1')
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);

      expect(dlRes.headers['x-content-type-options']).toBe('nosniff');
      expect(dlRes.headers['cache-control']).toContain('no-store');
      expect(dlRes.headers['content-disposition']).toContain('attachment;');
      expect((dlRes.body as Buffer).equals(binaryPayload)).toBe(true);

      // Admin can delete Staff 1's attachment
      await request(app)
        .delete(`/api/workspaces/ws_team_a/byos/files/${attachmentId}`)
        .set('Authorization', 'Bearer tok-owner-a')
        .expect(200);

      const listAfterDelete = await request(app)
        .get('/api/workspaces/ws_team_a/byos/files')
        .set('Authorization', 'Bearer tok-owner-a')
        .expect(200);
      expect(listAfterDelete.body.files).toHaveLength(0);
    }
  );

  it('prevents concurrent team uploads from overwriting each other and handles multiple same-name files', async () => {
    const { fetchMock, seedSnapshot } = createStatefulMultiCloudOAuthFetch();
    await seedSnapshot(
      'ws_team_a',
      'google-drive',
      'owner_gd_concurrent_tok',
      makeSampleWorkspaceSnapshot('google-drive', 'all')
    );
    const tokenStore = createMemoryByosTokenStore([
      {
        workspaceId: 'ws_team_a',
        provider: 'google-drive',
        uid: 'uid_owner_a',
        accessToken: 'owner_gd_concurrent_tok',
      },
    ]);

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: true,
      verifyMasterToken: async (t) => TEST_CALLERS[t] || null,
      firestoreApi: makeFirestoreMockForTeam('all', 'google-drive'),
      googleByosTokenStore: tokenStore,
      oauthFetch: fetchMock,
    });

    const uploadOne = (tok: string, content: string) => {
      const buf = Buffer.from(content, 'utf8');
      return request(app)
        .post('/api/workspaces/ws_team_a/byos/files/upload')
        .set('Authorization', `Bearer ${tok}`)
        .set('Content-Type', 'application/octet-stream')
        .set('x-attachment-filename', 'Proposal.pdf')
        .set('x-attachment-mime', 'application/pdf')
        .set('x-attachment-size', String(buf.byteLength))
        .set('x-linked-entity-type', 'deal')
        .set('x-linked-entity-id', 'deal_staff1')
        .send(buf);
    };

    const [r1, r2, r3] = await Promise.all([
      uploadOne('tok-owner-a', 'PDF_V1_OWNER'),
      uploadOne('tok-staff-a1', 'PDF_V2_STAFF1'),
      uploadOne('tok-staff-a2', 'PDF_V3_STAFF2'),
    ]);

    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r3.status).toBe(201);

    const listRes = await request(app)
      .get('/api/workspaces/ws_team_a/byos/files')
      .set('Authorization', 'Bearer tok-owner-a')
      .expect(200);

    expect(listRes.body.files).toHaveLength(3);
    const ids = new Set(listRes.body.files.map((f: { id: string }) => f.id));
    expect(ids.size).toBe(3);

    // Staff 2 cannot delete Staff 1's attachment even when staffVisibilityMode is 'all'
    await request(app)
      .delete(`/api/workspaces/ws_team_a/byos/files/${r2.body.fileLink.id}`)
      .set('Authorization', 'Bearer tok-staff-a2')
      .expect(403);

    // Original uploader Staff 1 can delete their own
    await request(app)
      .delete(`/api/workspaces/ws_team_a/byos/files/${r2.body.fileLink.id}`)
      .set('Authorization', 'Bearer tok-staff-a1')
      .expect(200);
  });

  it('rejects oversized (>25 MB) and disallowed uploads server-side and cleans up or returns recovery on commit failure', async () => {
    const { fetchMock, seedSnapshot, filesByKey } = createStatefulMultiCloudOAuthFetch({
      failManifestWritesRemaining: 1,
    });
    // Seed before failWrites kicks in? Reset failWrites after seed:
    const seededMock = createStatefulMultiCloudOAuthFetch();
    await seededMock.seedSnapshot(
      'ws_team_a',
      'google-drive',
      'owner_gd_fail_tok',
      makeSampleWorkspaceSnapshot('google-drive', 'all')
    );

    // Create fail-after-seed fetch wrapper
    let remainingManifestFailures = 1;
    const failOnManifestFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (
        remainingManifestFailures > 0 &&
        url.includes('uploadType=media') &&
        (init?.method || '').toUpperCase() === 'PATCH'
      ) {
        remainingManifestFailures -= 1;
        return new Response('Simulated manifest commit outage', { status: 500 });
      }
      return seededMock.fetchMock(input, init);
    };

    const tokenStore = createMemoryByosTokenStore([
      {
        workspaceId: 'ws_team_a',
        provider: 'google-drive',
        uid: 'uid_owner_a',
        accessToken: 'owner_gd_fail_tok',
      },
    ]);

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: true,
      verifyMasterToken: async (t) => TEST_CALLERS[t] || null,
      firestoreApi: makeFirestoreMockForTeam('all', 'google-drive'),
      googleByosTokenStore: tokenStore,
      oauthFetch: failOnManifestFetch,
    });

    // Reject declared > 25 MB upload immediately with 413
    await request(app)
      .post('/api/workspaces/ws_team_a/byos/files/upload')
      .set('Authorization', 'Bearer tok-owner-a')
      .set('Content-Type', 'application/octet-stream')
      .set('x-attachment-filename', 'huge.pdf')
      .set('x-attachment-mime', 'application/pdf')
      .set('x-attachment-size', String(26 * 1024 * 1024))
      .send(Buffer.from('small-body'))
      .expect(413);

    // Reject disallowed script extension
    await request(app)
      .post('/api/workspaces/ws_team_a/byos/files/upload')
      .set('Authorization', 'Bearer tok-owner-a')
      .set('Content-Type', 'application/octet-stream')
      .set('x-attachment-filename', 'malware.exe')
      .set('x-attachment-mime', 'application/x-msdownload')
      .set('x-attachment-size', '10')
      .send(Buffer.from('0123456789'))
      .expect(400);

    // Unused variables silence check
    void fetchMock;
    void seedSnapshot;
    void filesByKey;

    // Simulate manifest write failing while binary upload succeeded -> cleans up binary safely
    const buf = Buffer.from('CLEANUP_ON_FAIL_BYTES');
    const failRes = await request(app)
      .post('/api/workspaces/ws_team_a/byos/files/upload')
      .set('Authorization', 'Bearer tok-owner-a')
      .set('Content-Type', 'application/octet-stream')
      .set('x-attachment-filename', 'RollbackTest.pdf')
      .set('x-attachment-mime', 'application/pdf')
      .set('x-attachment-size', String(buf.byteLength))
      .set('x-linked-entity-type', 'contact')
      .set('x-linked-entity-id', 'ct_staff1')
      .send(buf)
      .expect(502);

    expect(failRes.body.code).toBe('ATTACHMENT_METADATA_COMMIT_FAILED');
    expect(failRes.body.cleanedUp).toBe(true);
    expect(
      Array.from(seededMock.filesByKey.keys()).some((k) => k.includes('RollbackTest.pdf'))
    ).toBe(false);

    // Recovery commit endpoint commits metadata idempotently if recoveryRecord exists
    const recoveryRec = failRes.body.recoveryRecord;
    const commitRes = await request(app)
      .post('/api/workspaces/ws_team_a/byos/files/commit-metadata')
      .set('Authorization', 'Bearer tok-owner-a')
      .send({ recoveryRecord: recoveryRec })
      .expect(200);
    expect(commitRes.body.fileLink.id).toBe(recoveryRec.attachmentId);
  });
});
