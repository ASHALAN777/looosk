import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearGoogleDriveTransportFolderCache,
  createGoogleDriveByosTransport,
  createPartitionedStorageProvider,
} from '../../src/lib/byosProviderTransports';
import {
  createDriveFolderRegistry,
  createInMemoryFolderRegistryBackend,
  DriveFolderRepairError,
} from '../../src/lib/driveFolderRegistry';
import {
  clearInMemoryGoogleToken,
  setInMemoryGoogleToken,
} from '../../src/lib/googleWorkspaceAuth';
import { buildPartitionKey } from '../../src/lib/indexedDbStore';
import { createFullServerCloudByosTransport } from '../../src/lib/serverByosBroker';
import {
  createGoogleDriveStorageProvider,
  DRIVE_FOLDER_NAME,
  extractCanonicalWorkspaceId,
  sanitizeWorkspaceFolderSlug,
} from '../../src/lib/storageProviders';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm';

interface FakeDriveNode {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  ownerEmail: string;
  createdTime: string;
  modifiedTime: string;
  content?: string;
}

function createFakeDrive(initial: FakeDriveNode[] = []) {
  const nodes = new Map<string, FakeDriveNode>();
  for (const n of initial) nodes.set(n.id, { ...n, parents: [...n.parents] });
  let nextSeq = 1;
  let folderCreateCalls = 0;
  let folderDeleteCalls = 0;
  let folderMoveOrRenameCalls = 0;
  const createdFolderNames: Array<{ id: string; name: string; parents: string[] }> = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method || 'GET').toUpperCase();

    if (method === 'DELETE') {
      folderDeleteCalls += 1;
      return new Response(null, { status: 204 });
    }

    // Metadata PATCH (rename/move)
    if (method === 'PATCH' && url.pathname.startsWith('/drive/v3/files/') && !url.pathname.startsWith('/upload/')) {
      folderMoveOrRenameCalls += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    // File upload multipart POST
    if (method === 'POST' && url.pathname === '/upload/drive/v3/files') {
      const bodyStr = String(init?.body || '');
      const metaMatch = bodyStr.match(/\{"name":"([^"]+)","parents":\["([^"]+)"\]/);
      const name = metaMatch?.[1] || 'file.json';
      const parentId = metaMatch?.[2] || '';
      const id = `drv_file_${nextSeq++}`;
      const jsonStart = bodyStr.indexOf('\r\n\r\n', bodyStr.indexOf('application/json', bodyStr.indexOf('application/json') + 1));
      const content = jsonStart >= 0 ? bodyStr.slice(jsonStart + 4).replace(/\r\n--[\s\S]*$/, '') : '';
      const now = new Date().toISOString();
      nodes.set(id, {
        id,
        name,
        mimeType: 'application/json',
        parents: parentId ? [parentId] : [],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: now,
        modifiedTime: now,
        content,
      });
      return new Response(JSON.stringify({ id, modifiedTime: now, version: '1', headRevisionId: 'rev1' }), { status: 200 });
    }

    // File upload PATCH
    if (method === 'PATCH' && url.pathname.startsWith('/upload/drive/v3/files/')) {
      const id = decodeURIComponent(url.pathname.split('/').pop() || '');
      const node = nodes.get(id);
      if (node) {
        node.content = String(init?.body || '');
        node.modifiedTime = new Date().toISOString();
      }
      return new Response(JSON.stringify({ id, modifiedTime: new Date().toISOString(), version: '2', headRevisionId: 'rev2' }), { status: 200 });
    }

    // Folder creation POST
    if (method === 'POST' && url.pathname === '/drive/v3/files') {
      // Simulate real async network jitter so concurrent races surface if un-locked
      await new Promise((r) => setTimeout(r, 10));
      const body = JSON.parse(String(init?.body || '{}')) as {
        name: string;
        mimeType: string;
        parents?: string[];
      };
      folderCreateCalls += 1;
      const id = `drv_folder_${nextSeq++}`;
      const parents = body.parents || [];
      const now = new Date().toISOString();
      nodes.set(id, {
        id,
        name: body.name,
        mimeType: body.mimeType,
        parents,
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: now,
        modifiedTime: now,
      });
      createdFolderNames.push({ id, name: body.name, parents });
      return new Response(JSON.stringify({ id, name: body.name, parents, owners: [{ emailAddress: 'admin@veylo.test', me: true }] }), { status: 200 });
    }

    // Drive search GET
    if (method === 'GET' && url.pathname === '/drive/v3/files') {
      await new Promise((r) => setTimeout(r, 5));
      const q = url.searchParams.get('q') || '';
      const nameMatch = q.match(/name='([^']+)'/);
      const parentMatch = q.match(/'([^']+)' in parents/);
      const onlyFolders = q.includes("mimeType='application/vnd.google-apps.folder'");
      const excludeFolders = q.includes("mimeType != 'application/vnd.google-apps.folder'");
      const filtered = Array.from(nodes.values()).filter((n) => {
        if (q.includes('trashed=false') && n.trashed) return false;
        if (nameMatch && n.name !== nameMatch[1]) return false;
        if (parentMatch && !n.parents.includes(parentMatch[1]!)) return false;
        if (onlyFolders && n.mimeType !== 'application/vnd.google-apps.folder') return false;
        if (excludeFolders && n.mimeType === 'application/vnd.google-apps.folder') return false;
        return true;
      });
      return new Response(
        JSON.stringify({
          files: filtered.map((f) => ({
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            parents: f.parents,
            createdTime: f.createdTime,
            modifiedTime: f.modifiedTime,
            version: '1',
            owners: [{ emailAddress: f.ownerEmail, me: f.ownerEmail === 'admin@veylo.test' }],
          })),
        }),
        { status: 200 }
      );
    }

    // Get file/folder by ID
    const fileMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (method === 'GET' && fileMatch) {
      const id = decodeURIComponent(fileMatch[1]!);
      const node = nodes.get(id);
      if (!node) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      if (url.searchParams.get('alt') === 'media') {
        return new Response(node.content || '', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: node.id,
          name: node.name,
          mimeType: node.mimeType,
          trashed: node.trashed,
          parents: node.parents,
          createdTime: node.createdTime,
          modifiedTime: node.modifiedTime,
          owners: [{ emailAddress: node.ownerEmail, me: node.ownerEmail === 'admin@veylo.test' }],
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({ error: `Unexpected ${method} ${url.pathname}` }), { status: 500 });
  };

  return {
    fetchImpl,
    nodes,
    getStats: () => ({
      folderCreateCalls,
      folderDeleteCalls,
      folderMoveOrRenameCalls,
      createdFolderNames,
    }),
  };
}

function makeSnapshot(workspaceId: string): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 2,
    exportedAt: '2026-12-26T12:00:00Z',
    workspace: {
      id: workspaceId,
      name: 'Acme CRM',
      industry: 'SaaS',
      currency: 'USD',
      monthlyGoal: 10000,
      interfaceMode: 'complete',
      customStages: [],
      pipelines: [],
      customFields: [],
      serviceCatalog: [],
      savedViews: [],
      fileLinks: [],
      dashboardLayout: [],
    },
    companies: [],
    contacts: [],
    deals: [],
    activities: [],
    campaigns: [],
    quotes: [],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
    outboundWebhooks: [],
    auditLogs: [],
    teamActivity: [],
    crmHistory: [],
  };
}

beforeEach(() => {
  clearGoogleDriveTransportFolderCache();
  clearInMemoryGoogleToken();
  setInMemoryGoogleToken('tok_test_valid', 3600, 'admin@veylo.test');
});

describe('P0: Duplicate Google Drive workspace folder prevention', () => {
  const realUid = '6qfbBRMPJzYXLR1ZOcUPEuWfyMx1';
  const partitionKey = buildPartitionKey(realUid, realUid); // "6qfbBRMPJzYXLR1ZOcUPEuWfyMx1::6qfbBRMPJzYXLR1ZOcUPEuWfyMx1"

  it('never mixes Firebase UID partition key into Drive folder slugs or names', () => {
    expect(partitionKey).toBe(`${realUid}::${realUid}`);
    expect(extractCanonicalWorkspaceId(partitionKey)).toBe(realUid);
    expect(extractCanonicalWorkspaceId(`staffUid::ws_company_1`)).toBe('ws_company_1');
    expect(sanitizeWorkspaceFolderSlug(partitionKey)).toBe(`ws_${realUid}`);
    expect(sanitizeWorkspaceFolderSlug(partitionKey)).not.toContain('__');
    expect(sanitizeWorkspaceFolderSlug('ws-tenant/01')).toBe('ws_ws-tenant_01');
  });

  it('creates or reuses one canonical workspace folder even if a caller passes uid::workspaceId partition key', async () => {
    const drive = createFakeDrive();
    const provider = createPartitionedStorageProvider({
      providerId: 'google-drive',
      workspaceId: partitionKey,
      localPartitionKey: partitionKey,
      accountId: realUid,
      fetchImpl: drive.fetchImpl,
    });

    await provider.connect({ accessToken: 'tok_test_valid' });
    await provider.saveWorkspace(makeSnapshot(realUid));

    const names = drive.getStats().createdFolderNames.map((f) => f.name);
    expect(names).toContain(DRIVE_FOLDER_NAME);
    expect(names).toContain(`ws_${realUid}`);
    expect(names.some((n) => n.includes('__'))).toBe(false);
    expect(new Set(names.filter((n) => n.startsWith('ws_'))).size).toBe(1);
  });

  it('does not create any folder during read-only sync/restore checks (listFiles, readFile, loadWorkspace)', async () => {
    const drive = createFakeDrive();
    const transport = createGoogleDriveByosTransport(drive.fetchImpl, realUid);

    expect(await transport.listFiles()).toEqual([]);
    expect(await transport.readFile('manifest.json')).toBeNull();
    expect(drive.getStats().folderCreateCalls).toBe(0);

    const provider = createGoogleDriveStorageProvider(drive.fetchImpl, partitionKey);
    expect(await provider.loadWorkspace()).toEqual({ snapshot: null });
    expect(await provider.listFiles!()).toEqual([]);
    expect(drive.getStats().folderCreateCalls).toBe(0);
  });

  it('prevents concurrent initialization/sync requests from creating duplicate folders on both client and server', async () => {
    const drive = createFakeDrive();
    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });

    // Simulate 6 concurrent client transport writes (even mixing raw ID and partition key)
    await Promise.all(
      Array.from({ length: 6 }, (_, i) => {
        const t = createGoogleDriveByosTransport(
          drive.fetchImpl,
          i % 2 === 0 ? realUid : partitionKey
        );
        return t.writeFileConditional(`_journal/op-${i}.json`, JSON.stringify({ i }));
      })
    );

    // Simulate 4 concurrent server broker writes using the same canonical registry
    const srvTransport = createFullServerCloudByosTransport({
      workspaceId: realUid,
      provider: 'google-drive',
      accessToken: 'tok_test_valid',
      fetchImpl: drive.fetchImpl,
      folderRegistry: registry,
      driveAccountEmail: 'admin@veylo.test',
    });
    await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        srvTransport.writeFileConditional(`meta/doc-${i}.json`, JSON.stringify({ i }))
      )
    );

    const roots = drive.getStats().createdFolderNames.filter((f) => f.name === DRIVE_FOLDER_NAME);
    const wsFolders = drive.getStats().createdFolderNames.filter((f) => f.name === `ws_${realUid}`);
    expect(roots.length).toBe(1);
    expect(wsFolders.length).toBe(1);
    expect(wsFolders[0]!.parents).toEqual([roots[0]!.id]);
    expect(drive.getStats().createdFolderNames.some((f) => f.name.includes('__'))).toBe(false);
  });

  it('reuses canonical Drive folder IDs across app refresh and OAuth reconnection', async () => {
    const drive = createFakeDrive();
    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });

    // First connection creates root + workspace + member folders
    const srv1 = createFullServerCloudByosTransport({
      workspaceId: realUid,
      provider: 'google-drive',
      accessToken: 'tok_1',
      fetchImpl: drive.fetchImpl,
      folderRegistry: registry,
      driveAccountEmail: 'admin@veylo.test',
    });
    await srv1.writeFileConditional(`user_staffA/notes.json`, '{}');
    const regAfterConnect = await registry.getRecord(realUid);
    const createdBeforeRefresh = drive.getStats().folderCreateCalls;

    // Simulate app refresh + OAuth reconnect (brand-new transport instance + new token)
    clearGoogleDriveTransportFolderCache();
    const srv2 = createFullServerCloudByosTransport({
      workspaceId: realUid,
      provider: 'google-drive',
      accessToken: 'tok_reconnected',
      fetchImpl: drive.fetchImpl,
      folderRegistry: registry,
      driveAccountEmail: 'admin@veylo.test',
    });
    await srv2.writeFileConditional(`user_staffA/notes-2.json`, '{}');
    const regAfterReconnect = await registry.getRecord(realUid);

    expect(drive.getStats().folderCreateCalls).toBe(createdBeforeRefresh);
    expect(regAfterReconnect.rootFolderId).toBe(regAfterConnect.rootFolderId);
    expect(regAfterReconnect.workspaceFolderId).toBe(regAfterConnect.workspaceFolderId);
    expect(regAfterReconnect.memberFolderIds['staffA']).toBe(regAfterConnect.memberFolderIds['staffA']);
  });

  it('enforces Admin/Staff parent hierarchy and enters repair_required if a staff folder is reparented', async () => {
    const drive = createFakeDrive();
    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });

    const srv = createFullServerCloudByosTransport({
      workspaceId: realUid,
      provider: 'google-drive',
      accessToken: 'tok',
      fetchImpl: drive.fetchImpl,
      folderRegistry: registry,
      driveAccountEmail: 'admin@veylo.test',
    });
    await srv.writeFileConditional('user_staffB/deals.json', '{}');

    const reg = await registry.getRecord(realUid);
    const staffFolderId = reg.memberFolderIds['staffB']!;
    expect(drive.nodes.get(staffFolderId)?.parents).toEqual([reg.workspaceFolderId!]);
    expect(drive.nodes.get(reg.workspaceFolderId!)?.parents).toEqual([reg.rootFolderId!]);

    // Reparent staff folder outside canonical workspace folder
    drive.nodes.get(staffFolderId)!.parents = ['wrong_parent_id'];

    await expect(
      registry.resolveOrCreateCanonicalFolder({
        workspaceId: realUid,
        nodeKey: 'member:staffB',
        folderName: 'user_staffB',
        parentId: reg.workspaceFolderId!,
        driveAccountEmail: 'admin@veylo.test',
        fetchImpl: drive.fetchImpl,
        accessToken: 'tok',
      })
    ).rejects.toThrowError(DriveFolderRepairError);

    expect((await registry.getRecord(realUid)).status).toBe('repair_required');
  });

  it('detects duplicate ws_<id> and ws_<id>__<id> folders under ONE root without deleting/moving/creating and recommends by manifest watermark (not newest)', async () => {
    const dupSlug = `ws_${realUid}__${realUid}`;
    const drive = createFakeDrive([
      {
        id: 'root_1',
        name: DRIVE_FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-01-01T00:00:00Z',
        modifiedTime: '2026-01-01T00:00:00Z',
      },
      // Older folder has higher verified manifest watermark
      {
        id: 'ws_folder_canonical',
        name: `ws_${realUid}`,
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['root_1'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-02-01T00:00:00Z',
        modifiedTime: '2026-02-01T00:00:00Z',
      },
      {
        id: 'arch_canonical',
        name: 'archive',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['ws_folder_canonical'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-02-01T00:00:00Z',
        modifiedTime: '2026-02-01T00:00:00Z',
      },
      {
        id: 'manifest_canonical',
        name: 'manifest.json',
        mimeType: 'application/json',
        parents: ['arch_canonical'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-02-02T00:00:00Z',
        modifiedTime: '2026-02-02T00:00:00Z',
        content: JSON.stringify({
          manifestVersion: 5,
          watermarkSeq: 120,
          verifiedAt: '2026-05-01T00:00:00Z',
          counts: { totalActiveRecords: 85 },
        }),
      },
      // Newer duplicate created from leaked partition key
      {
        id: 'ws_folder_dup',
        name: dupSlug,
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['root_1'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-12-20T00:00:00Z',
        modifiedTime: '2026-12-20T00:00:00Z',
      },
      {
        id: 'arch_dup',
        name: 'archive',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['ws_folder_dup'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-12-20T00:00:00Z',
        modifiedTime: '2026-12-20T00:00:00Z',
      },
      {
        id: 'manifest_dup',
        name: 'manifest.json',
        mimeType: 'application/json',
        parents: ['arch_dup'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-12-20T00:00:00Z',
        modifiedTime: '2026-12-20T00:00:00Z',
        content: JSON.stringify({
          manifestVersion: 1,
          watermarkSeq: 3,
          verifiedAt: '2026-12-20T00:00:00Z',
          counts: { totalActiveRecords: 2 },
        }),
      },
    ]);

    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });

    const report = await registry.inspectDuplicateRootFolders({
      workspaceId: realUid,
      rootFolderName: DRIVE_FOLDER_NAME,
      fetchImpl: drive.fetchImpl,
      accessToken: 'tok',
    });

    expect(report.hasDuplicates).toBe(true);
    expect(report.hasWorkspaceDuplicates).toBe(true);
    expect(report.duplicateWorkspaceFolders?.length).toBe(2);
    expect(report.recommendedWorkspaceFolderId).toBe('ws_folder_canonical');
    expect(report.requiresApprovalForCleanup).toBe(true);
    expect(drive.getStats().folderDeleteCalls).toBe(0);
    expect(drive.getStats().folderMoveOrRenameCalls).toBe(0);
    expect(drive.getStats().folderCreateCalls).toBe(0);

    // Explicitly bind canonical workspace folder ID after inspection
    const bound = await registry.bindCanonicalWorkspaceFolderId({
      workspaceId: realUid,
      workspaceFolderId: 'ws_folder_canonical',
      expectedRootFolderId: 'root_1',
      driveAccountEmail: 'admin@veylo.test',
      fetchImpl: drive.fetchImpl,
      accessToken: 'tok',
    });
    expect(bound.rootFolderId).toBe('root_1');
    expect(bound.workspaceFolderId).toBe('ws_folder_canonical');
    expect(bound.status).toBe('healthy');
  });
});
