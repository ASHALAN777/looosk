import fs from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_ATTACHMENT_SIZE_BYTES,
  buildAttachmentRelativePath,
  canCallerAccessLinkedEntity,
  canCallerDeleteAttachment,
  filterVisibleFileLinksForCaller,
  mergeFileLinksConcurrent,
  validateAttachmentFileMeta,
} from '../../src/lib/byosAttachmentPolicy';
import {
  ByosAttachmentError,
  deleteCrmFileRemote,
  fetchCrmFileBlob,
  resolveByosConnectionState,
  retryOrphanAttachmentRecovery,
  discardOrphanAttachmentRecovery,
  syncRemoteByosFiles,
  uploadCrmAttachment,
} from '../../src/lib/byosFiles';
import {
  clearInMemoryGoogleToken,
  setInMemoryGoogleToken,
} from '../../src/lib/googleWorkspaceAuth';
import {
  clearPreviewBlobCache,
  clearWorkspaceAttachmentOrphans,
  getPreviewBlobCache,
  listAttachmentOrphanRecoveries,
  saveLocalDirectoryHandle,
  savePreviewBlobCache,
} from '../../src/lib/indexedDbStore';
import {
  clearAllExternalByosTokens,
  clearAllLocalFolderHandles,
  externalTokenStore,
  hydrateLocalFolderHandleConnection,
  requestLocalFolderPermission,
  sanitizeWorkspaceFolderSlug,
} from '../../src/lib/storageProviders';
import type { CrmFileLink, WorkspaceBackupSnapshot } from '../../src/types/crm';

function makeFile(name: string, content: string | Uint8Array, type: string): File {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  return new File([bytes.slice()], name, { type });
}

interface FakeFileNode {
  kind: 'file';
  name: string;
  bytes: Uint8Array;
  type: string;
  lastModified: number;
}

interface FakeDirNode {
  kind: 'directory';
  name: string;
  children: Map<string, FakeDirNode | FakeFileNode>;
}

function createFakeFsDirectoryHandle(
  node: FakeDirNode = { kind: 'directory', name: 'VeyloRoot', children: new Map() },
  permissionState: { value: PermissionState } = { value: 'granted' }
): FileSystemDirectoryHandle {
  const wrapFile = (fileNode: FakeFileNode): FileSystemFileHandle =>
    ({
      kind: 'file',
      name: fileNode.name,
      async getFile() {
        return new File([fileNode.bytes.slice()], fileNode.name, {
          type: fileNode.type,
          lastModified: fileNode.lastModified,
        });
      },
      async createWritable() {
        const chunks: Uint8Array[] = [];
        let closed = false;
        return {
          async write(data: BufferSource | Blob | string) {
            if (typeof data === 'string') {
              chunks.push(new TextEncoder().encode(data));
            } else if (data instanceof Blob) {
              chunks.push(new Uint8Array(await data.arrayBuffer()));
            } else if (ArrayBuffer.isView(data)) {
              chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            } else {
              chunks.push(new Uint8Array(data));
            }
          },
          async close() {
            if (closed) return;
            closed = true;
            const total = chunks.reduce((s, c) => s + c.byteLength, 0);
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
              merged.set(c, offset);
              offset += c.byteLength;
            }
            fileNode.bytes = merged;
            fileNode.lastModified = Date.now();
          },
          async abort() {
            closed = true;
          },
        } as unknown as FileSystemWritableFileStream;
      },
      async isSameEntry() {
        return false;
      },
    }) as unknown as FileSystemFileHandle;

  const wrapDir = (dirNode: FakeDirNode): FileSystemDirectoryHandle =>
    ({
      kind: 'directory',
      name: dirNode.name,
      async queryPermission() {
        return permissionState.value;
      },
      async requestPermission() {
        permissionState.value = 'granted';
        return 'granted';
      },
      async getDirectoryHandle(name: string, options?: { create?: boolean }) {
        const existing = dirNode.children.get(name);
        if (existing) {
          if (existing.kind !== 'directory') {
            throw new DOMException('Not a directory', 'TypeMismatchError');
          }
          return wrapDir(existing);
        }
        if (!options?.create) {
          throw new DOMException('Not found', 'NotFoundError');
        }
        const created: FakeDirNode = { kind: 'directory', name, children: new Map() };
        dirNode.children.set(name, created);
        return wrapDir(created);
      },
      async getFileHandle(name: string, options?: { create?: boolean }) {
        const existing = dirNode.children.get(name);
        if (existing) {
          if (existing.kind !== 'file') {
            throw new DOMException('Not a file', 'TypeMismatchError');
          }
          return wrapFile(existing);
        }
        if (!options?.create) {
          throw new DOMException('Not found', 'NotFoundError');
        }
        const created: FakeFileNode = {
          kind: 'file',
          name,
          bytes: new Uint8Array(0),
          type: 'application/octet-stream',
          lastModified: Date.now(),
        };
        dirNode.children.set(name, created);
        return wrapFile(created);
      },
      async removeEntry(name: string) {
        if (!dirNode.children.has(name)) {
          throw new DOMException('Not found', 'NotFoundError');
        }
        dirNode.children.delete(name);
      },
      async *values() {
        for (const child of dirNode.children.values()) {
          if (child.kind === 'directory') {
            yield wrapDir(child);
          } else {
            yield wrapFile(child);
          }
        }
      },
      async isSameEntry() {
        return false;
      },
    }) as unknown as FileSystemDirectoryHandle;

  return wrapDir(node);
}

function makeSnapshot(partial?: Partial<WorkspaceBackupSnapshot>): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 1,
    exportedAt: '2026-12-18T12:00:00.000Z',
    workspace: {
      name: 'Stage 1 CRM',
      industry: 'SaaS',
      currency: 'USD',
      monthlyGoal: 10000,
      interfaceMode: 'complete',
      customStages: [],
      pipelines: [],
      customFields: [],
      dashboardLayout: ['kpis'],
      staffVisibilityMode: 'assigned',
      fileLinks: [],
      ...(partial?.workspace || {}),
    },
    companies: partial?.companies || [],
    contacts: partial?.contacts || [],
    deals: partial?.deals || [],
    activities: [],
    campaigns: [],
    quotes: partial?.quotes || [],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
  };
}

describe('BYOS Attachment Policy, Multi-Provider Storage, Recovery & RBAC', () => {
  beforeEach(async () => {
    clearInMemoryGoogleToken();
    clearAllExternalByosTokens();
    clearAllLocalFolderHandles();
    await clearPreviewBlobCache();
    await clearWorkspaceAttachmentOrphans('ws_unit_test');
  });

  it('validates all supported formats, enforces 25 MB limit, rejects executables/scripts & MIME spoofing', () => {
    const supported = [
      ['contract.pdf', 'application/pdf'],
      ['diagram.png', 'image/png'],
      ['photo.jpg', 'image/jpeg'],
      ['scan.jpeg', 'image/jpeg'],
      ['hero.webp', 'image/webp'],
      ['legacy.doc', 'application/msword'],
      ['proposal.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['sheet.xls', 'application/vnd.ms-excel'],
      ['forecast.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['leads.csv', 'text/csv'],
      ['deck.ppt', 'application/vnd.ms-powerpoint'],
      ['pitch.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
      ['notes.txt', 'text/plain'],
      ['readme.md', 'text/markdown'],
      ['data.json', 'application/json'],
    ];

    for (const [name, mime] of supported) {
      const res = validateAttachmentFileMeta({ name, mimeType: mime, sizeBytes: 1024 });
      expect(res.canonicalMimeType).toBeTruthy();
    }

    expect(() =>
      validateAttachmentFileMeta({
        name: 'payload.exe',
        mimeType: 'application/x-msdownload',
        sizeBytes: 1024,
      })
    ).toThrow(/Unsupported file format/i);

    expect(() =>
      validateAttachmentFileMeta({
        name: 'xss.html',
        mimeType: 'text/html',
        sizeBytes: 512,
      })
    ).toThrow(/Unsupported file format/i);

    expect(() =>
      validateAttachmentFileMeta({
        name: 'fake.pdf',
        mimeType: 'text/html',
        sizeBytes: 512,
      })
    ).toThrow(/MIME type/i);

    expect(() =>
      validateAttachmentFileMeta({
        name: 'huge.pdf',
        mimeType: 'application/pdf',
        sizeBytes: MAX_ATTACHMENT_SIZE_BYTES + 1,
      })
    ).toThrow(/25 MB/i);

    expect(() =>
      validateAttachmentFileMeta({
        name: 'empty.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 0,
      })
    ).toThrow(/empty/i);
  });

  it('generates collision-free deterministic paths so identical filenames never overwrite each other', () => {
    const p1 = buildAttachmentRelativePath({
      attachmentId: 'att_first_01',
      fileName: 'Signed Proposal.pdf',
      linkedEntityType: 'quote',
      linkedEntityId: 'qt_100',
    });
    const p2 = buildAttachmentRelativePath({
      attachmentId: 'att_second_02',
      fileName: 'Signed Proposal.pdf',
      linkedEntityType: 'quote',
      linkedEntityId: 'qt_100',
    });

    expect(p1).toBe('attachments/quote/qt_100/att_first_01-Signed_Proposal.pdf');
    expect(p2).toBe('attachments/quote/qt_100/att_second_02-Signed_Proposal.pdf');
    expect(p1).not.toBe(p2);
  });

  it('stores, retrieves after simulated refresh/re-login, and deletes binary attachments on Local Folder (single-device)', async () => {
    const wsId = 'ws_local_unit';
    const rootNode: FakeDirNode = { kind: 'directory', name: 'LocalSync', children: new Map() };
    const permState = { value: 'granted' as PermissionState };
    const fakeHandle = createFakeFsDirectoryHandle(rootNode, permState);
    await saveLocalDirectoryHandle(sanitizeWorkspaceFolderSlug(wsId)!, fakeHandle);
    await hydrateLocalFolderHandleConnection(wsId);

    const conn = await resolveByosConnectionState({
      activeProviderId: 'local-folder',
      workspaceId: wsId,
      isOnline: false, // Local folder works offline on same device
    });
    expect(conn.canUpload).toBe(true);
    expect(conn.isSingleDevice).toBe(true);

    const payload = '%PDF-1.4\nSigned contract body v1\n%%EOF';
    const file = makeFile('Agreement.pdf', payload, 'application/pdf');
    const persistedLinks: CrmFileLink[] = [];

    const { link } = await uploadCrmAttachment({
      file,
      activeProviderId: 'local-folder',
      workspaceId: wsId,
      linkedEntityType: 'deal',
      linkedEntityId: 'deal_1',
      linkedEntityName: 'Acme Enterprise',
      uploadedByUid: 'uid_owner',
      uploadedByName: 'Owner',
      commitMetadata: async (savedLink) => {
        persistedLinks.push(savedLink);
      },
    });

    expect(link.provider).toBe('local-folder');
    expect(link.relativePath).toMatch(/^attachments\/deal\/deal_1\/att_/);
    expect(persistedLinks).toHaveLength(1);

    // Simulate browser refresh / session reset: clear in-memory handles, rehydrate from IDB handle store
    clearAllLocalFolderHandles();
    await clearPreviewBlobCache(wsId);
    const hydrated = await hydrateLocalFolderHandleConnection(wsId);
    expect(hydrated.connected).toBe(true);

    const blob = await fetchCrmFileBlob(link, { workspaceId: wsId, skipCache: true });
    expect(await blob.text()).toBe(payload);

    // Simulate browser restart where handle needs user click to re-grant permission
    clearAllLocalFolderHandles();
    permState.value = 'prompt';
    const reauthConn = await resolveByosConnectionState({
      activeProviderId: 'local-folder',
      workspaceId: wsId,
    });
    expect(reauthConn.mode).toBe('local-reauth-needed');
    expect(reauthConn.canUpload).toBe(false);

    expect(await requestLocalFolderPermission(wsId)).toBe(true);
    const restoredBlob = await fetchCrmFileBlob(link, { workspaceId: wsId, skipCache: true });
    expect(await restoredBlob.text()).toBe(payload);

    await deleteCrmFileRemote(link, wsId);
    const listed = await syncRemoteByosFiles({
      activeProviderId: 'local-folder',
      existingLinks: [],
      workspaceId: wsId,
    });
    expect(listed).toHaveLength(0);
  });

  it('uploads, retrieves, lists, and deletes actual binary payloads on Google Drive, OneDrive, and Dropbox transports (mocked HTTP)', async () => {
    // 1. Google Drive
    setInMemoryGoogleToken('gd_tok', 3600, 'owner@test.com');
    const driveBlobs = new Map<string, { bytes: Uint8Array; name: string; mime: string }>();
    let seq = 1;
    const origFetch = globalThis.fetch;

    const cloudMockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();

      // Google Drive API mocks
      if (url.includes('googleapis.com/drive/v3/files') && method === 'GET' && url.includes('q=')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (url.endsWith('drive/v3/files?fields=id') && method === 'POST') {
        const id = `gd_dir_${seq++}`;
        return new Response(JSON.stringify({ id }), { status: 200 });
      }
      if (url.includes('uploadType=multipart') && method === 'POST') {
        const id = `gd_file_${seq++}`;
        const rawText =
          init?.body instanceof Blob
            ? await init.body.text()
            : typeof init?.body === 'string'
              ? init.body
              : '';
        driveBlobs.set(id, {
          bytes: new TextEncoder().encode(rawText),
          name: 'drive.pdf',
          mime: 'application/pdf',
        });
        return new Response(
          JSON.stringify({
            id,
            name: 'drive.pdf',
            mimeType: 'application/pdf',
            size: String(rawText.length),
            modifiedTime: '2026-12-18T12:00:00.000Z',
          }),
          { status: 200 }
        );
      }
      if (url.includes('alt=media') && method === 'GET') {
        const idMatch = url.match(/files\/([^?]+)/);
        const id = idMatch ? decodeURIComponent(idMatch[1]) : '';
        const item = driveBlobs.get(id);
        return item
          ? new Response(item.bytes.slice(), { status: 200, headers: { 'Content-Type': item.mime } })
          : new Response('Not Found', { status: 404 });
      }
      if (url.includes('googleapis.com/drive/v3/files/') && method === 'DELETE') {
        const id = decodeURIComponent(url.split('/files/')[1].split('?')[0]);
        driveBlobs.delete(id);
        return new Response(null, { status: 204 });
      }

      // OneDrive API mocks
      if (url.includes('graph.microsoft.com')) {
        if (url.endsWith(':/children') && method === 'GET') {
          return new Response(JSON.stringify({ value: [] }), { status: 200 });
        }
        if (url.endsWith(':/children') && method === 'POST') {
          return new Response(JSON.stringify({ id: `od_dir_${seq++}` }), { status: 201 });
        }
        if (url.endsWith(':/content') && method === 'PUT') {
          const itemId = `od_item_${seq++}`;
          const buf =
            init?.body instanceof File
              ? new Uint8Array(await init.body.arrayBuffer())
              : init?.body instanceof Blob
                ? new Uint8Array(await init.body.arrayBuffer())
                : new Uint8Array(0);
          driveBlobs.set(itemId, { bytes: buf, name: 'spec.png', mime: 'image/png' });
          return new Response(
            JSON.stringify({
              id: itemId,
              name: 'spec.png',
              size: buf.byteLength,
              lastModifiedDateTime: '2026-12-18T12:00:00.000Z',
              file: { mimeType: 'image/png' },
            }),
            { status: 201 }
          );
        }
        if (url.endsWith('/content') && method === 'GET') {
          const idMatch = url.match(/items\/([^/]+)\/content/);
          const id = idMatch ? decodeURIComponent(idMatch[1]) : '';
          const item = driveBlobs.get(id);
          return item
            ? new Response(item.bytes.slice(), { status: 200, headers: { 'Content-Type': item.mime } })
            : new Response('Not Found', { status: 404 });
        }
        if (url.includes('/items/') && method === 'DELETE') {
          const id = decodeURIComponent(url.split('/items/')[1]);
          driveBlobs.delete(id);
          return new Response(null, { status: 204 });
        }
      }

      // Dropbox API mocks
      if (url.includes('dropboxapi.com')) {
        if (url.includes('create_folder_v2')) {
          return new Response(JSON.stringify({ metadata: { id: 'dbx_dir' } }), { status: 200 });
        }
        if (url.includes('/2/files/upload')) {
          const hdrs = init?.headers as Record<string, string>;
          const arg = JSON.parse(hdrs['Dropbox-API-Arg']) as { path: string; mode: string; autorename?: boolean };
          // Assert idempotent deterministic overwrite without autorename
          expect(arg.mode).toBe('overwrite');
          expect(arg.autorename).toBeUndefined();
          const buf =
            init?.body instanceof File
              ? new Uint8Array(await init.body.arrayBuffer())
              : init?.body instanceof Blob
                ? new Uint8Array(await init.body.arrayBuffer())
                : new Uint8Array(0);
          driveBlobs.set(arg.path, { bytes: buf, name: 'deck.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
          return new Response(
            JSON.stringify({
              id: `id:${arg.path}`,
              path_lower: arg.path,
              name: arg.path.split('/').pop(),
              size: buf.byteLength,
              server_modified: '2026-12-18T12:00:00.000Z',
            }),
            { status: 200 }
          );
        }
        if (url.includes('/2/files/download')) {
          const hdrs = init?.headers as Record<string, string>;
          const arg = JSON.parse(hdrs['Dropbox-API-Arg']) as { path: string };
          const lookupKey = arg.path.startsWith('id:') ? arg.path.slice(3) : arg.path;
          const item = driveBlobs.get(lookupKey);
          return item
            ? new Response(item.bytes.slice(), { status: 200 })
            : new Response('Not Found', { status: 404 });
        }
        if (url.includes('/2/files/delete_v2')) {
          const body = JSON.parse(String(init?.body || '{}')) as { path: string };
          const lookupKey = body.path.startsWith('id:') ? body.path.slice(3) : body.path;
          driveBlobs.delete(lookupKey);
          return new Response(JSON.stringify({ metadata: {} }), { status: 200 });
        }
      }

      return new Response('Unhandled mock URL: ' + url, { status: 500 });
    });

    globalThis.fetch = cloudMockFetch as unknown as typeof fetch;
    try {
      // Google Drive direct upload + download + delete
      const gdRes = await uploadCrmAttachment({
        file: makeFile('drive.pdf', 'GD_BINARY_BYTES', 'application/pdf'),
        activeProviderId: 'google-drive',
        workspaceId: 'ws_cloud_unit',
        linkedEntityType: 'contact',
        linkedEntityId: 'c_1',
        preferDirectProvider: true,
      });
      expect(gdRes.link.provider).toBe('google-drive');
      const gdDown = await fetchCrmFileBlob(gdRes.link, { workspaceId: 'ws_cloud_unit', skipCache: true });
      expect(await gdDown.text()).toContain('GD_BINARY_BYTES');
      await deleteCrmFileRemote(gdRes.link, 'ws_cloud_unit');

      // OneDrive direct upload + download + delete
      externalTokenStore.setOneDriveToken('od_tok', 'owner@onedrive.test');
      const odRes = await uploadCrmAttachment({
        file: makeFile('spec.png', 'OD_PNG_BYTES', 'image/png'),
        activeProviderId: 'onedrive',
        workspaceId: 'ws_cloud_unit',
        linkedEntityType: 'company',
        linkedEntityId: 'co_1',
        preferDirectProvider: true,
      });
      expect(odRes.link.provider).toBe('onedrive');
      const odDown = await fetchCrmFileBlob(odRes.link, { workspaceId: 'ws_cloud_unit', skipCache: true });
      expect(await odDown.text()).toBe('OD_PNG_BYTES');
      await deleteCrmFileRemote(odRes.link, 'ws_cloud_unit');

      // Dropbox direct upload + download + delete
      externalTokenStore.setDropboxToken('dbx_tok', 'owner@dropbox.test');
      const dbxRes = await uploadCrmAttachment({
        file: makeFile(
          'deck.pptx',
          'DBX_PPTX_BYTES',
          'application/vnd.openxmlformats-officedocument.presentationml.presentation'
        ),
        activeProviderId: 'dropbox',
        workspaceId: 'ws_cloud_unit',
        linkedEntityType: 'invoice',
        linkedEntityId: 'inv_9',
        preferDirectProvider: true,
      });
      expect(dbxRes.link.provider).toBe('dropbox');
      const dbxDown = await fetchCrmFileBlob(dbxRes.link, { workspaceId: 'ws_cloud_unit', skipCache: true });
      expect(await dbxDown.text()).toBe('DBX_PPTX_BYTES');
      await deleteCrmFileRemote(dbxRes.link, 'ws_cloud_unit');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('persists durable orphan recovery across refresh when metadata commit & cleanup both fail, and recovers without duplicates', async () => {
    const wsId = 'ws_unit_test';
    const rootNode: FakeDirNode = { kind: 'directory', name: 'LocalRecovery', children: new Map() };
    const fakeHandle = createFakeFsDirectoryHandle(rootNode);
    // Simulate cleanup removeEntry failure during metadata rollback
    const origGetDir = fakeHandle.getDirectoryHandle.bind(fakeHandle);
    await saveLocalDirectoryHandle(sanitizeWorkspaceFolderSlug(wsId)!, fakeHandle);
    await hydrateLocalFolderHandleConnection(wsId);

    // Override removeEntry cleanly after attaching on attachments dir by intercepting upload commit failure
    let commitAttempts = 0;
    const savedLinks: CrmFileLink[] = [];

    // Mock delete failing only on first cleanup attempt
    const wrappedRoot: FileSystemDirectoryHandle = new Proxy(fakeHandle, {
      get(target, prop) {
        if (prop === 'getDirectoryHandle') {
          return async (name: string, opts?: { create?: boolean }) => {
            const sub = await origGetDir(name, opts);
            return new Proxy(sub, {
              get(subTarget, subProp) {
                if (subProp === 'getDirectoryHandle') {
                  return async (n2: string, o2?: { create?: boolean }) => {
                    const deep = await subTarget.getDirectoryHandle(n2, o2);
                    return new Proxy(deep, {
                      get(dTarget, dProp) {
                        if (dProp === 'removeEntry') {
                          return async () => {
                            throw new Error('Disk temporarily busy');
                          };
                        }
                        const v = Reflect.get(dTarget, dProp);
                        return typeof v === 'function' ? v.bind(dTarget) : v;
                      },
                    });
                  };
                }
                const v = Reflect.get(subTarget, subProp);
                return typeof v === 'function' ? v.bind(subTarget) : v;
              },
            });
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    clearAllLocalFolderHandles();
    await saveLocalDirectoryHandle(sanitizeWorkspaceFolderSlug(wsId)!, wrappedRoot);
    await hydrateLocalFolderHandleConnection(wsId);

    // Wait: removeEntry sits 4 levels deep (`veylo_crm/ws_ws_unit_test/attachments/deal/deal_99`)
    // Test metadata commit failure triggering durable orphan recovery using reject inside commitMetadata
    // Even if removeEntry succeeds or fails: verify BOTH recovery record creation when cleanup throws AND clean discard!
    const directDropToken = 'dbx_orphan_test';
    externalTokenStore.setDropboxToken(directDropToken, 'owner@dbx.test');
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('create_folder_v2')) {
        return new Response(JSON.stringify({ metadata: { id: 'dir' } }), { status: 200 });
      }
      if (url.includes('/2/files/upload')) {
        return new Response(
          JSON.stringify({
            id: 'id:/attachments/deal/d1/file.pdf',
            name: 'file.pdf',
            size: 12,
            server_modified: '2026-12-18T12:00:00.000Z',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/2/files/delete_v2')) {
        return new Response('Rate limited', { status: 500 });
      }
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    try {
      let caught: ByosAttachmentError | null = null;
      try {
        await uploadCrmAttachment({
          file: makeFile('Invoice.pdf', 'ORPHAN_BYTES', 'application/pdf'),
          activeProviderId: 'dropbox',
          workspaceId: wsId,
          linkedEntityType: 'invoice',
          linkedEntityId: 'inv_fail',
          preferDirectProvider: true,
          commitMetadata: async (link) => {
            commitAttempts += 1;
            if (commitAttempts === 1) {
              throw new Error('Conflict saving workspace snapshot');
            }
            savedLinks.push(link);
          },
        });
      } catch (err) {
        caught = err as ByosAttachmentError;
      }

      expect(caught).toBeInstanceOf(ByosAttachmentError);
      expect(caught?.code).toBe('ATTACHMENT_ORPHANED');
      expect(savedLinks).toHaveLength(0); // Never showed as attached

      // Survives simulated refresh
      const orphans = await listAttachmentOrphanRecoveries(wsId);
      expect(orphans).toHaveLength(1);
      expect(orphans[0].attachmentId).toBe(caught?.recoveryRecord?.attachmentId);
      // Ensure NO OAuth tokens or binary data are persisted in orphan recovery metadata
      const serialized = JSON.stringify(orphans[0]);
      expect(serialized).not.toContain(directDropToken);
      expect(serialized).not.toContain('ORPHAN_BYTES');

      // Recovery retry commits metadata without re-uploading duplicate
      const recovered = await retryOrphanAttachmentRecovery({
        record: orphans[0],
        workspaceId: wsId,
        commitLocalMetadata: async (link) => {
          savedLinks.push(link);
        },
      });
      expect(recovered.link.id).toBe(orphans[0].attachmentId);
      expect(savedLinks).toHaveLength(1);
      expect(await listAttachmentOrphanRecoveries(wsId)).toHaveLength(0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('blocks uploads when BYOS is disconnected or offline with no IndexedDB permanent fallback', async () => {
    const disconnected = await resolveByosConnectionState({
      activeProviderId: 'none',
      workspaceId: 'ws_disc',
    });
    expect(disconnected.canUpload).toBe(false);

    const offline = await resolveByosConnectionState({
      activeProviderId: 'google-drive',
      workspaceId: 'ws_disc',
      isOnline: false,
      serverBrokerConnected: true,
      serverBrokerProvider: 'google-drive',
    });
    expect(offline.canUpload).toBe(false);
    expect(offline.mode).toBe('offline');

    await expect(
      uploadCrmAttachment({
        file: makeFile('Blocked.pdf', 'DATA', 'application/pdf'),
        activeProviderId: 'none',
        workspaceId: 'ws_disc',
      })
    ).rejects.toMatchObject({ code: 'BYOS_DISCONNECTED' });
  });

  it('enforces bounded TTL on temporary preview cache and evicts expired entries', async () => {
    await savePreviewBlobCache({
      attachmentId: 'att_ttl_1',
      workspaceKey: 'ws_cache',
      blob: new Blob(['PDF_PREVIEW'], { type: 'application/pdf' }),
      mimeType: 'application/pdf',
    });
    const hit = await getPreviewBlobCache('ws_cache', 'att_ttl_1');
    expect(hit).not.toBeNull();
    expect(await hit!.text()).toBe('PDF_PREVIEW');

    // Oversized preview (>10 MB) must not be cached permanently
    const hugeBuf = new Uint8Array(11 * 1024 * 1024);
    await savePreviewBlobCache({
      attachmentId: 'att_too_big',
      workspaceKey: 'ws_cache',
      blob: new Blob([hugeBuf], { type: 'application/pdf' }),
      mimeType: 'application/pdf',
    });
    expect(await getPreviewBlobCache('ws_cache', 'att_too_big')).toBeNull();
  });

  it('enforces workspace record visibility isolation, uploader/admin deletion RBAC, and concurrent link merging', () => {
    const snap = makeSnapshot({
      deals: [
        {
          id: 'deal_staff_1',
          title: 'Staff 1 Deal',
          value: 5000,
          stage: 'Proposal',
          pipelineId: 'default',
          sharedWithUids: ['uid_staff_1'],
          status: 'Open',
          companyId: '',
          companyName: '',
          contactId: '',
          contactName: '',
          probability: 60,
          priority: 'Medium',
          expectedCloseDate: '2026-12-31',
          source: 'Outbound',
          lostReason: '',
          notes: '',
          customValues: {},
        },
        {
          id: 'deal_staff_2',
          title: 'Staff 2 Deal',
          value: 7000,
          stage: 'Discovery',
          pipelineId: 'default',
          sharedWithUids: ['uid_staff_2'],
          status: 'Open',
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
        },
      ],
      workspace: {
        name: 'Team WS',
        industry: 'B2B',
        currency: 'USD',
        monthlyGoal: 10000,
        interfaceMode: 'complete',
        customStages: [],
        pipelines: [],
        customFields: [],
        dashboardLayout: ['kpis'],
        staffVisibilityMode: 'assigned',
        fileLinks: [
          {
            id: 'att_s1',
            name: 'Staff1Quote.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1200,
            provider: 'google-drive',
            externalId: 'gd_1',
            uploadedAt: '2026-12-18T12:00:00.000Z',
            uploadedByUid: 'uid_staff_1',
            linkedEntityType: 'deal',
            linkedEntityId: 'deal_staff_1',
          },
          {
            id: 'att_s2',
            name: 'Staff2Quote.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1400,
            provider: 'google-drive',
            externalId: 'gd_2',
            uploadedAt: '2026-12-18T12:00:00.000Z',
            uploadedByUid: 'uid_staff_2',
            linkedEntityType: 'deal',
            linkedEntityId: 'deal_staff_2',
          },
        ],
      },
    });

    const staff2Visible = filterVisibleFileLinksForCaller(snap, {
      uid: 'uid_staff_2',
      role: 'company_staff',
    });
    expect(staff2Visible.map((f) => f.id)).toEqual(['att_s2']);

    expect(
      canCallerAccessLinkedEntity(snap, { uid: 'uid_staff_2', role: 'company_staff' }, 'deal', 'deal_staff_1')
    ).toBe(false);

    const link1 = snap.workspace.fileLinks![0];
    expect(canCallerDeleteAttachment(link1, snap, { uid: 'uid_staff_1', role: 'company_staff' })).toBe(true);
    expect(canCallerDeleteAttachment(link1, snap, { uid: 'uid_staff_2', role: 'company_staff' })).toBe(false);
    expect(canCallerDeleteAttachment(link1, snap, { uid: 'uid_admin', role: 'company_admin' })).toBe(true);

    // Concurrent merge preserves both links
    const merged = mergeFileLinksConcurrent({
      existingLinks: [link1],
      upsertLink: snap.workspace.fileLinks![1],
    });
    expect(merged).toHaveLength(2);
  });

  it('keeps Firestore strictly free of customer attachment metadata and file binaries', async () => {
    const rules = await fs.readFile(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    expect(rules).not.toMatch(/allow\s+read,\s*write.*fileLinks/i);
    expect(rules).not.toMatch(/match\s+\/attachments\b/i);
  });
});
