import { describe, expect, it } from 'vitest';
import {
  CANONICAL_ROOT_FOLDER_NAME,
  createDriveFolderRegistry,
  createInMemoryFolderRegistryBackend,
  DRIVE_FOLDER_MIME,
  DriveFolderRepairError,
  LEGACY_ROOT_FOLDER_NAME,
} from '../../src/lib/driveFolderRegistry';
import { createFullServerCloudByosTransport } from '../../src/lib/serverByosBroker';
import { DRIVE_FOLDER_NAME } from '../../src/lib/storageProviders';

interface FakeDriveNode {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  ownerEmail: string;
  createdTime: string;
  content?: string;
}

function createFakeDrive(initial: FakeDriveNode[] = []) {
  const nodes = new Map<string, FakeDriveNode>(initial.map((n) => [n.id, { ...n }]));
  let seq = 1;
  let folderCreateCalls = 0;
  let fileCreateCalls = 0;
  let fileUpdateCalls = 0;
  let searchCalls = 0;
  let deleteCalls = 0;

  const jsonResp = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const rawUrl = String(input);
    const url = new URL(rawUrl);
    const method = (init?.method || 'GET').toUpperCase();

    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      searchCalls += 1;
      const q = decodeURIComponent(url.searchParams.get('q') || '');
      const nameMatch = q.match(/name='([^']+)'/);
      const parentMatch = q.match(/'([^']+)' in parents/);
      const requireFolder = q.includes(`mimeType='${DRIVE_FOLDER_MIME}'`);
      const requireNotTrashed = q.includes('trashed=false');

      const files = Array.from(nodes.values())
        .filter((n) => {
          if (nameMatch && n.name !== nameMatch[1]) return false;
          if (parentMatch && !n.parents.includes(parentMatch[1]!)) return false;
          if (requireFolder && n.mimeType !== DRIVE_FOLDER_MIME) return false;
          if (requireNotTrashed && n.trashed) return false;
          return true;
        })
        .map((n) => ({
          id: n.id,
          name: n.name,
          mimeType: n.mimeType,
          parents: n.parents,
          trashed: n.trashed,
          owners: [{ emailAddress: n.ownerEmail, me: true }],
          createdTime: n.createdTime,
          modifiedTime: n.createdTime,
          version: '1',
        }));
      return jsonResp(200, { files });
    }

    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        name: string;
        mimeType?: string;
        parents?: string[];
      };
      const id = `drv_id_${seq++}`;
      const mimeType = body.mimeType || 'application/octet-stream';
      if (mimeType === DRIVE_FOLDER_MIME) folderCreateCalls += 1;
      else fileCreateCalls += 1;
      const node: FakeDriveNode = {
        id,
        name: body.name,
        mimeType,
        parents: body.parents || [],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: new Date().toISOString(),
      };
      nodes.set(id, node);
      return jsonResp(200, {
        id: node.id,
        name: node.name,
        mimeType: node.mimeType,
        parents: node.parents,
        owners: [{ emailAddress: node.ownerEmail, me: true }],
      });
    }

    if (url.pathname === '/upload/drive/v3/files' && method === 'POST') {
      const rawBody = String(init?.body || '');
      const metaMatch = rawBody.match(/\{"name":"[^"]+",.*?"mimeType":"[^"]+"\}/);
      const meta = metaMatch
        ? (JSON.parse(metaMatch[0]) as { name: string; parents?: string[]; mimeType?: string })
        : { name: 'file.json', parents: [], mimeType: 'application/json' };
      const id = `drv_file_${seq++}`;
      fileCreateCalls += 1;
      const node: FakeDriveNode = {
        id,
        name: meta.name,
        mimeType: meta.mimeType || 'application/json',
        parents: meta.parents || [],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: new Date().toISOString(),
        content: rawBody,
      };
      nodes.set(id, node);
      return jsonResp(200, {
        id,
        modifiedTime: node.createdTime,
        version: '1',
      });
    }

    const uploadMatch = url.pathname.match(/^\/upload\/drive\/v3\/files\/([^/]+)$/);
    if (uploadMatch && method === 'PATCH') {
      const id = decodeURIComponent(uploadMatch[1]!);
      const node = nodes.get(id);
      if (!node) return jsonResp(404, { error: 'Not found' });
      fileUpdateCalls += 1;
      node.content = String(init?.body || '');
      return jsonResp(200, { id, modifiedTime: new Date().toISOString(), version: '2' });
    }

    const fileMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (fileMatch) {
      const id = decodeURIComponent(fileMatch[1]!);
      if (method === 'DELETE') {
        deleteCalls += 1;
        nodes.delete(id);
        return new Response(null, { status: 204 });
      }
      const node = nodes.get(id);
      if (!node) return jsonResp(404, { error: 'Not found' });
      if (url.searchParams.get('alt') === 'media') {
        return new Response(node.content || '', { status: 200 });
      }
      return jsonResp(200, {
        id: node.id,
        name: node.name,
        mimeType: node.mimeType,
        parents: node.parents,
        trashed: node.trashed,
        owners: [{ emailAddress: node.ownerEmail, me: true }],
        createdTime: node.createdTime,
        modifiedTime: node.createdTime,
        version: '1',
      });
    }

    return jsonResp(404, { error: `Unhandled ${method} ${url.pathname}` });
  };

  return {
    fetchImpl,
    nodes,
    getStats: () => ({ folderCreateCalls, fileCreateCalls, fileUpdateCalls, searchCalls, deleteCalls }),
  };
}

describe('Two-Level Veylo CRM Google Drive Hierarchy & Canonical File IDs', () => {
  it('uses canonical root folder name "Veylo CRM"', () => {
    expect(DRIVE_FOLDER_NAME).toBe('Veylo CRM');
    expect(CANONICAL_ROOT_FOLDER_NAME).toBe('Veylo CRM');
  });

  it('creates exact two-level structure: Veylo CRM -> Admin UID & Staff UID (no ws_ folder, Staff not nested inside Admin)', async () => {
    const drive = createFakeDrive();
    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });

    const adminRes = await registry.ensureTwoLevelRootAndAdminFolder({
      workspaceId: 'ws_acme',
      adminUid: 'uid_admin_1',
      driveAccountEmail: 'admin@veylo.test',
      fetchImpl: drive.fetchImpl,
      accessToken: 'tok_admin',
    });

    const staffRes = await registry.ensureTwoLevelMemberFolder({
      workspaceId: 'ws_acme',
      memberUid: 'uid_staff_1',
      driveAccountEmail: 'admin@veylo.test',
      fetchImpl: drive.fetchImpl,
      accessToken: 'tok_admin',
    });

    const allFolders = Array.from(drive.nodes.values()).filter((n) => n.mimeType === DRIVE_FOLDER_MIME);
    expect(allFolders).toHaveLength(3);

    const rootNode = drive.nodes.get(adminRes.rootFolderId)!;
    const adminNode = drive.nodes.get(adminRes.adminFolderId)!;
    const staffNode = drive.nodes.get(staffRes.folderId)!;

    expect(rootNode.name).toBe('Veylo CRM');
    expect(adminNode.name).toBe('uid_admin_1');
    expect(staffNode.name).toBe('uid_staff_1');
    expect(adminNode.parents).toEqual([rootNode.id]);
    expect(staffNode.parents).toEqual([rootNode.id]);
    expect(staffNode.parents).not.toContain(adminNode.id);
    expect(allFolders.some((f) => f.name.startsWith('ws_'))).toBe(false);

    // Real Google Drive file IDs stored, never Firebase UIDs
    expect(adminRes.adminFolderId).not.toBe('uid_admin_1');
    expect(staffRes.folderId).not.toBe('uid_staff_1');
    expect(adminRes.record.hierarchyMode).toBe('two_level');
    expect(staffRes.record.memberFolderMeta.uid_staff_1?.verificationStatus).toBe('verified');
  });

  it('prevents duplicate folders under concurrent provisioning calls for the same Staff UID', async () => {
    const drive = createFakeDrive();
    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });
    await registry.ensureTwoLevelRootAndAdminFolder({
      workspaceId: 'ws_conc',
      adminUid: 'uid_admin',
      driveAccountEmail: 'admin@veylo.test',
      fetchImpl: drive.fetchImpl,
      accessToken: 'tok',
    });

    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        registry.ensureTwoLevelMemberFolder({
          workspaceId: 'ws_conc',
          memberUid: 'uid_staff_race',
          driveAccountEmail: 'admin@veylo.test',
          fetchImpl: drive.fetchImpl,
          accessToken: 'tok',
        })
      )
    );

    expect(new Set(results.map((r) => r.folderId)).size).toBe(1);
    const staffFolders = Array.from(drive.nodes.values()).filter((n) => n.name === 'uid_staff_race');
    expect(staffFolders).toHaveLength(1);
  });

  it('rejects mappedFolderId === Firebase UID and wrong parent folder without creating replacements', async () => {
    const drive = createFakeDrive([
      {
        id: 'root_1',
        name: 'Veylo CRM',
        mimeType: DRIVE_FOLDER_MIME,
        parents: [],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-01-01T00:00:00Z',
      },
      {
        id: 'other_parent',
        name: 'WrongParent',
        mimeType: DRIVE_FOLDER_MIME,
        parents: [],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-01-01T00:00:00Z',
      },
      {
        id: 'misplaced_staff_folder',
        name: 'uid_staff_bad',
        mimeType: DRIVE_FOLDER_MIME,
        parents: ['other_parent'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-01-01T00:00:00Z',
      },
    ]);
    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });

    // Guard 1: mappedFolderId === uid
    await registry.saveRecord({
      ...(await registry.getRecord('ws_sec')),
      rootFolderId: 'root_1',
      driveAccountEmail: 'admin@veylo.test',
      memberFolderIds: { uid_spoof: 'uid_spoof' },
    });
    await expect(
      registry.resolveCanonicalEmployeeFolderId({
        workspaceId: 'ws_sec',
        uid: 'uid_spoof',
        fetchImpl: drive.fetchImpl,
        accessToken: 'tok',
      })
    ).rejects.toThrowError(DriveFolderRepairError);

    // Guard 2: wrong parent triggers repair_required instead of recreating
    await registry.saveRecord({
      ...(await registry.getRecord('ws_sec')),
      rootFolderId: 'root_1',
      driveAccountEmail: 'admin@veylo.test',
      memberFolderIds: { uid_staff_bad: 'misplaced_staff_folder' },
    });
    await expect(
      registry.resolveCanonicalEmployeeFolderId({
        workspaceId: 'ws_sec',
        uid: 'uid_staff_bad',
        fetchImpl: drive.fetchImpl,
        accessToken: 'tok',
      })
    ).rejects.toThrowError(DriveFolderRepairError);

    expect(drive.getStats().folderCreateCalls).toBe(0);
    expect((await registry.getRecord('ws_sec')).status).toBe('repair_required');
  });

  it('reuses canonical Drive file IDs on updates in serverByosBroker transport without duplicating files', async () => {
    const drive = createFakeDrive();
    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });

    const transport = createFullServerCloudByosTransport({
      workspaceId: 'ws_files',
      provider: 'google-drive',
      accessToken: 'tok_admin',
      fetchImpl: drive.fetchImpl,
      folderRegistry: registry,
      driveAccountEmail: 'admin@veylo.test',
    });

    await transport.writeFileConditional('user_uid_staff_9/leads.json', JSON.stringify([{ id: '1' }]));
    await transport.writeFileConditional('user_uid_staff_9/leads.json', JSON.stringify([{ id: '1' }, { id: '2' }]));

    expect(drive.getStats().fileCreateCalls).toBe(1);
    expect(drive.getStats().fileUpdateCalls).toBe(1);

    const entry = await registry.getCanonicalFileId({
      workspaceId: 'ws_files',
      uid: 'uid_staff_9',
      relativePath: 'user_uid_staff_9/leads.json',
    });
    expect(entry?.fileId).toBeTruthy();

    // Verify no ws_ folder was created
    expect(
      Array.from(drive.nodes.values()).some((n) => n.name.startsWith('ws_'))
    ).toBe(false);
  });

  it('detects legacy three-level Veylo_CRM_Data hierarchy non-destructively', async () => {
    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });
    await registry.saveRecord({
      ...(await registry.getRecord('ws_legacy')),
      rootFolderName: LEGACY_ROOT_FOLDER_NAME,
      workspaceFolderId: 'legacy_ws_folder_1',
      hierarchyMode: 'legacy_three_level',
    });

    const check = await registry.detectLegacyHierarchy('ws_legacy');
    expect(check.isLegacyThreeLevel).toBe(true);
    expect(check.legacyRootFolderName).toBe('Veylo_CRM_Data');
    expect(check.legacyWorkspaceFolderId).toBe('legacy_ws_folder_1');
  });
});
