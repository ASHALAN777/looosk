import { describe, expect, it, vi } from 'vitest';
import {
  clearCachedWorkspace,
  loadCachedWorkspace,
  markWorkspaceSynced,
  queueLocalWorkspaceEdit,
  shouldOverwriteLocalWithRemote,
} from '../../src/lib/indexedDbStore';
import {
  clearInMemoryGoogleToken,
  setInMemoryGoogleToken,
} from '../../src/lib/googleWorkspaceAuth';
import { setClientAuthContext } from '../../src/lib/authHeaders';
import {
  DRIVE_FOLDER_NAME,
  DRIVE_WORKSPACE_FILE_NAME,
  LEGACY_WORKSPACE_FILE_NAME,
  StorageAuthExpiredError,
  attachUnsavedChangesGuard,
  createAutoSyncController,
  createDropboxStorageProvider,
  createGoogleDriveStorageProvider,
  createLocalFolderStorageProvider,
  createOneDriveStorageProvider,
  externalTokenStore,
} from '../../src/lib/storageProviders';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm';

function makeSnapshot(name = 'BYOS Workspace'): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 1,
    exportedAt: '2026-12-04T12:00:00.000Z',
    workspace: {
      name,
      industry: 'Consulting',
      currency: 'USD',
      monthlyGoal: 25000,
      interfaceMode: 'complete',
      customStages: [],
      pipelines: [],
      customFields: [],
      dashboardLayout: ['kpis'],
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
  };
}

describe('IndexedDB Cache & Multi-Cloud BYOS Storage Adapters', () => {
  it('tracks dirty local revisions and prevents older remote snapshots from overwriting uncommitted edits', async () => {
    const key = 'ws_conflict_test';
    await clearCachedWorkspace(key);

    const queued = await queueLocalWorkspaceEdit({
      workspaceKey: key,
      snapshot: makeSnapshot('Local Unsynced Edit'),
      activeProviderId: 'google-drive',
    });
    expect(queued.dirty).toBe(true);
    expect(shouldOverwriteLocalWithRemote(queued, '2026-12-05T00:00:00.000Z')).toBe(false);

    const synced = await markWorkspaceSynced({
      workspaceKey: key,
      syncedRevision: queued.localRevision,
      activeProviderId: 'google-drive',
      remoteUpdatedAt: '2026-12-04T12:00:00.000Z',
    });
    expect(synced?.dirty).toBe(false);
    expect(shouldOverwriteLocalWithRemote(synced, '2026-12-04T11:00:00.000Z')).toBe(false);
    expect(shouldOverwriteLocalWithRemote(synced, '2026-12-04T13:00:00.000Z')).toBe(true);

    await clearCachedWorkspace(key);
  });

  it('handles Google Drive drive.file folder/file creation and expired 401 token gracefully', async () => {
    setInMemoryGoogleToken('valid-gdrive-token', 3500, 'user@example.com');
    const calls: string[] = [];

    const mockFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = String(url);
      calls.push(`${init?.method || 'GET'} ${urlStr}`);
      if (urlStr.includes('drive/v3/files?q=') && !urlStr.includes('in%20parents')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (urlStr.endsWith('drive/v3/files?fields=id')) {
        return new Response(JSON.stringify({ id: 'folder_123' }), { status: 200 });
      }
      if (urlStr.includes('in%20parents')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (urlStr.includes('uploadType=multipart')) {
        return new Response(
          JSON.stringify({ id: 'file_456', modifiedTime: '2026-12-04T12:05:00.000Z' }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({}), { status: 401 });
    });

    const gdrive = createGoogleDriveStorageProvider(mockFetch as unknown as typeof fetch);
    const saved = await gdrive.saveWorkspace(makeSnapshot());
    expect(saved.remoteFileId).toBe('file_456');
    expect(calls.some((c) => c.includes('uploadType=multipart'))).toBe(true);

    // 401 clears in-memory token and throws StorageAuthExpiredError
    const expiredFetch = vi.fn(async () => new Response('Unauthorized', { status: 401 }));
    const gdriveExpired = createGoogleDriveStorageProvider(expiredFetch as unknown as typeof fetch);
    await expect(gdriveExpired.loadWorkspace()).rejects.toBeInstanceOf(StorageAuthExpiredError);
    expect(gdriveExpired.getSyncStatus()).toBe('needs-reconnect');

    clearInMemoryGoogleToken();
  });

  it('syncs OneDrive AppFolder and Dropbox AppFolder adapters without full-drive permissions', async () => {
    externalTokenStore.setOneDriveToken('od-tok');
    externalTokenStore.setDropboxToken('dbx-tok');

    const odFetch = vi.fn(async () =>
      new Response(JSON.stringify({ id: 'od_1', lastModifiedDateTime: '2026-12-04T12:00:00Z' }), {
        status: 200,
      })
    );
    const onedrive = createOneDriveStorageProvider(odFetch as unknown as typeof fetch);
    const odSave = await onedrive.saveWorkspace(makeSnapshot());
    expect(odSave.remoteFileId).toBe('od_1');
    expect(odFetch).toHaveBeenCalledWith(
      `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}:/content`,
      expect.objectContaining({ method: 'PUT' })
    );

    const dbxFetch = vi.fn(async () =>
      new Response(JSON.stringify({ id: 'id:dbx_1', server_modified: '2026-12-04T12:00:00Z' }), {
        status: 200,
      })
    );
    const dropbox = createDropboxStorageProvider(dbxFetch as unknown as typeof fetch);
    const dbxSave = await dropbox.saveWorkspace(makeSnapshot());
    expect(dbxSave.remoteFileId).toBe('id:dbx_1');
    expect(dbxFetch).toHaveBeenCalledWith(
      'https://content.dropboxapi.com/2/files/upload',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Dropbox-API-Arg': expect.stringContaining(`/${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}`),
        }),
      })
    );

    externalTokenStore.setOneDriveToken(null);
    externalTokenStore.setDropboxToken(null);
  });

  it('tracks hasUnsyncedChanges across offline-queued, needs-reconnect, syncing, and resets to false once saved', async () => {
    vi.useFakeTimers();
    const key = 'ws_autosync_test';
    await clearCachedWorkspace(key);

    let online = false;
    let connected = false;
    const statuses: string[] = [];
    const unsyncedFlags: boolean[] = [];
    const saveMock = vi.fn(async () => ({ remoteUpdatedAt: '2026-12-04T12:10:00.000Z' }));

    const controller = createAutoSyncController({
      workspaceKey: key,
      debounceMs: 5000,
      isOnline: () => online,
      onStatusChange: (s) => statuses.push(s),
      onUnsyncedChange: (flag) => unsyncedFlags.push(flag),
      provider: {
        id: 'google-drive',
        label: 'Google Drive',
        isConnected: () => connected,
        connect: async () => undefined,
        disconnect: async () => undefined,
        loadWorkspace: async () => ({ snapshot: null }),
        saveWorkspace: saveMock,
        getSyncStatus: () => 'needs-reconnect',
      },
    });

    expect(controller.hasUnsyncedChanges()).toBe(false);

    // Offline edit -> IndexedDB queued -> hasUnsyncedChanges immediately true
    await controller.scheduleSave(makeSnapshot('Offline Edit'));
    expect(statuses.at(-1)).toBe('offline-queued');
    expect(controller.hasUnsyncedChanges()).toBe(true);
    expect(unsyncedFlags).toEqual([true]);
    const cached = await loadCachedWorkspace(key);
    expect(cached?.snapshot.workspace.name).toBe('Offline Edit');

    // Online but provider disconnected -> needs-reconnect -> hasUnsyncedChanges stays true
    online = true;
    await controller.scheduleSave(makeSnapshot('Disconnected Edit'));
    expect(statuses.at(-1)).toBe('needs-reconnect');
    expect(controller.hasUnsyncedChanges()).toBe(true);
    expect(saveMock).not.toHaveBeenCalled();

    // Connected & online -> syncing during debounce -> saved clears hasUnsyncedChanges to false
    connected = true;
    await controller.scheduleSave(makeSnapshot('Online Edit'));
    expect(statuses.at(-1)).toBe('syncing');
    expect(controller.hasUnsyncedChanges()).toBe(true);
    expect(saveMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5000);
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(statuses.at(-1)).toBe('saved');
    expect(controller.hasUnsyncedChanges()).toBe(false);
    expect(unsyncedFlags.at(-1)).toBe(false);

    controller.destroy();
    await clearCachedWorkspace(key);
    vi.useRealTimers();
  });

  it('keeps hasUnsyncedChanges true if a new revision is queued mid-upload until follow-up sync completes', async () => {
    vi.useFakeTimers();
    const key = 'ws_mid_upload_race';
    await clearCachedWorkspace(key);

    let resolveFirstSave!: (val: { remoteUpdatedAt: string }) => void;
    const saveMock = vi
      .fn<() => Promise<{ remoteUpdatedAt: string }>>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstSave = resolve;
          })
      )
      .mockResolvedValueOnce({ remoteUpdatedAt: '2026-12-04T12:20:00.000Z' });

    const controller = createAutoSyncController({
      workspaceKey: key,
      debounceMs: 5000,
      isOnline: () => true,
      provider: {
        id: 'onedrive',
        label: 'Microsoft OneDrive',
        isConnected: () => true,
        connect: async () => undefined,
        disconnect: async () => undefined,
        loadWorkspace: async () => ({ snapshot: null }),
        saveWorkspace: saveMock,
        getSyncStatus: () => 'idle',
      },
    });

    await controller.scheduleSave(makeSnapshot('Edit 1'));
    const flushPromise = controller.flushNow();
    await Promise.resolve();
    expect(saveMock).toHaveBeenCalledTimes(1);

    // Edit 2 arrives before Edit 1 upload completes
    await controller.scheduleSave(makeSnapshot('Edit 2'));
    resolveFirstSave({ remoteUpdatedAt: '2026-12-04T12:15:00.000Z' });
    await flushPromise;

    // Must still remain unsynced because Edit 2 has not uploaded yet
    expect(controller.hasUnsyncedChanges()).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);
    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(controller.hasUnsyncedChanges()).toBe(false);

    controller.destroy();
    await clearCachedWorkspace(key);
    vi.useRealTimers();
  });

  it('flushes queued IndexedDB changes immediately on online and visibilitychange tab focus', async () => {
    const key = 'ws_reconnect_visibility';
    await clearCachedWorkspace(key);

    const winTarget = new EventTarget();
    const docTarget = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState };
    docTarget.visibilityState = 'hidden';

    vi.stubGlobal('window', winTarget);
    vi.stubGlobal('document', docTarget);

    let online = false;
    const unsyncedHistory: boolean[] = [];
    const saveMock = vi.fn(async () => ({ remoteUpdatedAt: '2026-12-04T12:30:00.000Z' }));

    try {
      const controller = createAutoSyncController({
        workspaceKey: key,
        debounceMs: 60000,
        isOnline: () => online,
        onUnsyncedChange: (v) => unsyncedHistory.push(v),
        provider: {
          id: 'dropbox',
          label: 'Dropbox',
          isConnected: () => true,
          connect: async () => undefined,
          disconnect: async () => undefined,
          loadWorkspace: async () => ({ snapshot: null }),
          saveWorkspace: saveMock,
          getSyncStatus: () => 'idle',
        },
      });

      // Queue edit offline
      await controller.scheduleSave(makeSnapshot('Queued Offline'));
      expect(controller.hasUnsyncedChanges()).toBe(true);
      expect(saveMock).not.toHaveBeenCalled();

      // Browser comes back online -> immediate flush without waiting for 60s timer
      online = true;
      winTarget.dispatchEvent(new Event('online'));
      await vi.waitFor(() => {
        expect(saveMock).toHaveBeenCalledTimes(1);
        expect(controller.hasUnsyncedChanges()).toBe(false);
      });

      // When clean, visibilitychange to visible must NOT trigger unnecessary upload
      docTarget.visibilityState = 'visible';
      docTarget.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      expect(saveMock).toHaveBeenCalledTimes(1);

      // Simulate transient network failure while visible -> remains unsynced -> hidden -> visible flushes immediately
      saveMock.mockRejectedValueOnce(new Error('Transient disconnect'));
      await controller.scheduleSave(makeSnapshot('Tab Refocus Retry'));
      await controller.flushNow();
      expect(controller.hasUnsyncedChanges()).toBe(true);

      docTarget.visibilityState = 'hidden';
      docTarget.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      expect(saveMock).toHaveBeenCalledTimes(2);

      docTarget.visibilityState = 'visible';
      docTarget.dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(() => {
        expect(saveMock).toHaveBeenCalledTimes(3);
        expect(controller.hasUnsyncedChanges()).toBe(false);
      });
      expect(unsyncedHistory).toEqual([true, false, true, false]);

      controller.destroy();
    } finally {
      vi.unstubAllGlobals();
      await clearCachedWorkspace(key);
    }
  });

  it('attaches beforeunload listener ONLY when hasUnsyncedChanges is true and removes it when false', () => {
    const winTarget = new EventTarget();
    const addSpy = vi.spyOn(winTarget, 'addEventListener');
    const removeSpy = vi.spyOn(winTarget, 'removeEventListener');
    const onFlush = vi.fn();

    // When clean: zero listeners attached
    const cleanupClean = attachUnsavedChangesGuard({
      hasUnsyncedChanges: false,
      targetWindow: winTarget as unknown as Window,
      onBeforeUnloadFlush: onFlush,
    });
    expect(addSpy).not.toHaveBeenCalled();
    cleanupClean();
    expect(removeSpy).not.toHaveBeenCalled();

    // When unsynced: attaches beforeunload, prevents default & sets returnValue, triggers flush if online
    const cleanupDirty = attachUnsavedChangesGuard({
      hasUnsyncedChanges: true,
      targetWindow: winTarget as unknown as Window,
      onBeforeUnloadFlush: onFlush,
      isOnline: () => true,
    });
    expect(addSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));

    const unloadEvent = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
    Object.defineProperty(unloadEvent, 'returnValue', {
      writable: true,
      value: undefined,
    });
    winTarget.dispatchEvent(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(true);
    expect(unloadEvent.returnValue).toBe('');
    // beforeunload must act strictly as a warning without relying on unload network flushes
    expect(onFlush).not.toHaveBeenCalled();

    // Cleanup removes beforeunload listener immediately
    cleanupDirty();
    expect(removeSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));

    // Subsequent beforeunload dispatch does nothing
    const afterCleanupEvent = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
    winTarget.dispatchEvent(afterCleanupEvent);
    expect(afterCleanupEvent.defaultPrevented).toBe(false);
    expect(onFlush).not.toHaveBeenCalled();
  });

  it('stores Local Folder workspace JSON and CRM files inside Veylo_CRM_Data subfolder with legacy fallback', async () => {
    interface MemFile {
      data: Uint8Array;
      lastModified: number;
      type: string;
    }

    interface MemWritable {
      write(chunk: string | ArrayBuffer | Uint8Array): Promise<void>;
      close(): Promise<void>;
    }

    interface MemFileHandle {
      kind: 'file';
      name: string;
      getFile(): Promise<Blob & { name: string; lastModified: number }>;
      createWritable(): Promise<MemWritable>;
    }

    interface MemDirHandle {
      kind: 'directory';
      name: string;
      files: Map<string, MemFile>;
      dirs: Map<string, MemDirHandle>;
      getDirectoryHandle(childName: string, opts?: { create?: boolean }): Promise<MemDirHandle>;
      getFileHandle(fileName: string, opts?: { create?: boolean }): Promise<MemFileHandle>;
      values(): AsyncIterableIterator<MemFileHandle | MemDirHandle>;
      removeEntry(entryName: string): Promise<void>;
    }

    function createMemDir(name: string): MemDirHandle {
      const files = new Map<string, MemFile>();
      const dirs = new Map<string, MemDirHandle>();

      const handle: MemDirHandle = {
        kind: 'directory',
        name,
        files,
        dirs,
        async getDirectoryHandle(childName: string, opts?: { create?: boolean }) {
          const existing = dirs.get(childName);
          if (existing) return existing;
          if (!opts?.create) {
            throw new DOMException('Directory not found', 'NotFoundError');
          }
          const created = createMemDir(childName);
          dirs.set(childName, created);
          return created;
        },
        async getFileHandle(fileName: string, opts?: { create?: boolean }) {
          if (!files.has(fileName)) {
            if (!opts?.create) {
              throw new DOMException('File not found', 'NotFoundError');
            }
            files.set(fileName, {
              data: new Uint8Array(),
              lastModified: Date.now(),
              type: 'application/octet-stream',
            });
          }
          return {
            kind: 'file',
            name: fileName,
            async getFile() {
              const entry = files.get(fileName)!;
              const copy = new Uint8Array(entry.data.byteLength);
              copy.set(entry.data);
              const blob = new Blob([copy.buffer], { type: entry.type });
              return Object.assign(blob, {
                name: fileName,
                lastModified: entry.lastModified,
                async text() {
                  return new TextDecoder().decode(entry.data);
                },
                async arrayBuffer() {
                  return copy.buffer;
                },
              });
            },
            async createWritable() {
              const chunks: Uint8Array[] = [];
              return {
                async write(chunk: string | ArrayBuffer | Uint8Array) {
                  if (typeof chunk === 'string') {
                    chunks.push(new TextEncoder().encode(chunk));
                  } else if (chunk instanceof Uint8Array) {
                    chunks.push(chunk);
                  } else {
                    chunks.push(new Uint8Array(chunk));
                  }
                },
                async close() {
                  const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
                  const merged = new Uint8Array(total);
                  let offset = 0;
                  for (const c of chunks) {
                    merged.set(c, offset);
                    offset += c.byteLength;
                  }
                  files.set(fileName, {
                    data: merged,
                    lastModified: Date.now(),
                    type: 'application/json',
                  });
                },
              };
            },
          };
        },
        async *values() {
          for (const fileName of files.keys()) {
            yield await handle.getFileHandle(fileName);
          }
          for (const dirHandle of dirs.values()) {
            yield dirHandle;
          }
        },
        async removeEntry(entryName: string) {
          files.delete(entryName);
          dirs.delete(entryName);
        },
      };

      return handle;
    }

    const rootDir = createMemDir('MyCloudRoot');
    // Seed a legacy root snapshot before connecting
    rootDir.files.set(LEGACY_WORKSPACE_FILE_NAME, {
      data: new TextEncoder().encode(JSON.stringify(makeSnapshot('Legacy Root Workspace'))),
      lastModified: Date.parse('2026-12-01T10:00:00.000Z'),
      type: 'application/json',
    });

    const showDirectoryPicker = vi.fn(async () => rootDir);
    vi.stubGlobal('window', { showDirectoryPicker });

    const localProvider = createLocalFolderStorageProvider();
    try {
      await localProvider.connect();
      expect(showDirectoryPicker).toHaveBeenCalledWith({ mode: 'readwrite' });
      expect(localProvider.isConnected()).toBe(true);
      expect(rootDir.dirs.has(DRIVE_FOLDER_NAME)).toBe(true);

      // Falls back to reading legacy root veylo_workspace.json when subfolder file doesn't exist yet
      const legacyLoad = await localProvider.loadWorkspace();
      expect(legacyLoad.snapshot?.workspace.name).toBe('Legacy Root Workspace');

      // Saving writes veylo-crm-data.json strictly inside Veylo_CRM_Data/, leaving root clean
      await localProvider.saveWorkspace(makeSnapshot('Subfolder Workspace'));
      const dataSubfolder = rootDir.dirs.get(DRIVE_FOLDER_NAME)!;
      expect(dataSubfolder.files.has(DRIVE_WORKSPACE_FILE_NAME)).toBe(true);
      expect(rootDir.files.has(DRIVE_WORKSPACE_FILE_NAME)).toBe(false);

      const loadedPrimary = await localProvider.loadWorkspace();
      expect(loadedPrimary.snapshot?.workspace.name).toBe('Subfolder Workspace');

      // Uploading & listing CRM files operates strictly inside Veylo_CRM_Data/ and excludes snapshot files
      const uploadedFile = new File(['hello contract'], 'contract.txt', { type: 'text/plain' });
      const uploadedEntry = await localProvider.uploadFile!(uploadedFile);
      expect(uploadedEntry.name).toBe('contract.txt');
      expect(dataSubfolder.files.has('contract.txt')).toBe(true);
      expect(rootDir.files.has('contract.txt')).toBe(false);

      const listed = await localProvider.listFiles!();
      expect(listed.map((e) => e.name)).toEqual(['contract.txt']);

      const downloaded = await localProvider.downloadFileBlob!('contract.txt');
      expect(await downloaded.text()).toBe('hello contract');

      await expect(localProvider.deleteFile!(DRIVE_WORKSPACE_FILE_NAME)).rejects.toThrow(
        'Cannot delete CRM workspace snapshot file.'
      );
      await expect(localProvider.deleteFile!(LEGACY_WORKSPACE_FILE_NAME)).rejects.toThrow(
        'Cannot delete CRM workspace snapshot file.'
      );

      await localProvider.deleteFile!('contract.txt');
      expect(dataSubfolder.files.has('contract.txt')).toBe(false);

      await localProvider.disconnect();
      expect(localProvider.isConnected()).toBe(false);
    } finally {
      await localProvider.disconnect();
      vi.unstubAllGlobals();
    }
  });

  it('stores OneDrive and Dropbox files inside Veylo_CRM_Data subfolder and falls back to legacy veylo_workspace.json', async () => {
    externalTokenStore.setOneDriveToken('od-legacy-tok');
    externalTokenStore.setDropboxToken('dbx-legacy-tok');

    // OneDrive: creates Veylo_CRM_Data on connect, scopes upload/list to Veylo_CRM_Data, falls back to root legacy snapshot
    const odUrls: string[] = [];
    let odFolderCreated = false;
    const odFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = String(url);
      odUrls.push(`${init?.method || 'GET'} ${urlStr}`);
      if (urlStr.endsWith(`/approot:/${DRIVE_FOLDER_NAME}`) && !odFolderCreated) {
        return new Response('Not Found', { status: 404 });
      }
      if (urlStr.endsWith('/approot/children') && init?.method === 'POST') {
        odFolderCreated = true;
        return new Response(JSON.stringify({ id: 'od_folder_1', name: DRIVE_FOLDER_NAME }), { status: 201 });
      }
      if (urlStr.includes(`/approot:/${DRIVE_FOLDER_NAME}/proposal.pdf:/content`)) {
        return new Response(
          JSON.stringify({ id: 'od_file_1', name: 'proposal.pdf', size: 12 }),
          { status: 200 }
        );
      }
      if (urlStr.includes(`/approot:/${DRIVE_FOLDER_NAME}:/children`)) {
        return new Response(
          JSON.stringify({
            value: [
              { id: 'od_ws', name: DRIVE_WORKSPACE_FILE_NAME, size: 100 },
              { id: 'od_legacy', name: LEGACY_WORKSPACE_FILE_NAME, size: 90 },
              { id: 'od_file_1', name: 'proposal.pdf', size: 12 },
            ],
          }),
          { status: 200 }
        );
      }
      if (urlStr.endsWith(`/approot:/${LEGACY_WORKSPACE_FILE_NAME}:/content`)) {
        return new Response(JSON.stringify(makeSnapshot('OneDrive Legacy Root')), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const onedrive = createOneDriveStorageProvider(odFetch as unknown as typeof fetch);
    await onedrive.connect({ accessToken: 'od-legacy-tok' });
    expect(odFolderCreated).toBe(true);

    const odLoaded = await onedrive.loadWorkspace();
    expect(odLoaded.snapshot?.workspace.name).toBe('OneDrive Legacy Root');

    const odUploaded = await onedrive.uploadFile!(
      new File(['pdf'], 'proposal.pdf', { type: 'application/pdf' })
    );
    expect(odUploaded.id).toBe('od_file_1');
    expect(
      odUrls.some((u) =>
        u.includes(`/approot:/${DRIVE_FOLDER_NAME}/proposal.pdf:/content`)
      )
    ).toBe(true);

    const odListed = await onedrive.listFiles!();
    expect(odListed.map((e) => e.name)).toEqual(['proposal.pdf']);

    // Dropbox: creates /Veylo_CRM_Data on connect, scopes upload/list to /Veylo_CRM_Data, blocks snapshot deletion, falls back to legacy
    const dbxArgs: string[] = [];
    const dbxFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = String(url);
      const headers = (init?.headers || {}) as Record<string, string>;
      const argHeader = String(headers['Dropbox-API-Arg'] || init?.body || '');
      dbxArgs.push(`${urlStr} :: ${argHeader}`);

      if (urlStr.endsWith('/2/files/create_folder_v2')) {
        return new Response(JSON.stringify({ metadata: { name: DRIVE_FOLDER_NAME } }), { status: 200 });
      }
      if (urlStr.endsWith('/2/files/download') && argHeader.includes(`"/${LEGACY_WORKSPACE_FILE_NAME}"`)) {
        return new Response(JSON.stringify(makeSnapshot('Dropbox Legacy Root')), { status: 200 });
      }
      if (urlStr.endsWith('/2/files/download')) {
        return new Response('path/not_found', { status: 409 });
      }
      if (urlStr.endsWith('/2/files/upload')) {
        return new Response(
          JSON.stringify({
            name: 'msa.pdf',
            path_display: `/${DRIVE_FOLDER_NAME}/msa.pdf`,
            size: 15,
          }),
          { status: 200 }
        );
      }
      if (urlStr.endsWith('/2/files/list_folder')) {
        return new Response(
          JSON.stringify({
            entries: [
              { '.tag': 'file', name: DRIVE_WORKSPACE_FILE_NAME, path_display: `/${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}` },
              { '.tag': 'file', name: LEGACY_WORKSPACE_FILE_NAME, path_display: `/${DRIVE_FOLDER_NAME}/${LEGACY_WORKSPACE_FILE_NAME}` },
              { '.tag': 'file', name: 'msa.pdf', path_display: `/${DRIVE_FOLDER_NAME}/msa.pdf`, size: 15 },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('path/not_found', { status: 409 });
    });

    const dropbox = createDropboxStorageProvider(dbxFetch as unknown as typeof fetch);
    await dropbox.connect({ accessToken: 'dbx-legacy-tok' });
    expect(
      dbxArgs.some((a) => a.includes('/2/files/create_folder_v2') && a.includes(`/${DRIVE_FOLDER_NAME}`))
    ).toBe(true);

    const dbxLoaded = await dropbox.loadWorkspace();
    expect(dbxLoaded.snapshot?.workspace.name).toBe('Dropbox Legacy Root');

    const dbxUploaded = await dropbox.uploadFile!(
      new File(['msa'], 'msa.pdf', { type: 'application/pdf' })
    );
    expect(dbxUploaded.id).toBe(`/${DRIVE_FOLDER_NAME}/msa.pdf`);

    const dbxListed = await dropbox.listFiles!();
    expect(dbxListed.map((e) => e.name)).toEqual(['msa.pdf']);

    await expect(
      dropbox.deleteFile!(`/${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}`)
    ).rejects.toThrow('Cannot delete CRM workspace snapshot file.');
    await expect(
      dropbox.deleteFile!(`/${DRIVE_FOLDER_NAME}/${LEGACY_WORKSPACE_FILE_NAME}`)
    ).rejects.toThrow('Cannot delete CRM workspace snapshot file.');

    // Google Drive: falls back to legacy veylo_workspace.json inside Veylo_CRM_Data when veylo-crm-data.json is missing
    setInMemoryGoogleToken('valid-gdrive-legacy-token', 3500, 'user@example.com');
    const gdFetch = vi.fn(async (url: string | URL) => {
      const urlStr = decodeURIComponent(String(url));
      if (urlStr.includes(`name='${DRIVE_FOLDER_NAME}'`)) {
        return new Response(JSON.stringify({ files: [{ id: 'gd_folder_1', name: DRIVE_FOLDER_NAME }] }), { status: 200 });
      }
      if (urlStr.includes(`name='${DRIVE_WORKSPACE_FILE_NAME}'`)) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (urlStr.includes(`name='${LEGACY_WORKSPACE_FILE_NAME}'`)) {
        return new Response(
          JSON.stringify({ files: [{ id: 'gd_legacy_1', name: LEGACY_WORKSPACE_FILE_NAME }] }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/files/gd_legacy_1?alt=media')) {
        return new Response(JSON.stringify(makeSnapshot('Google Drive Legacy')), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    });
    const gdrive = createGoogleDriveStorageProvider(gdFetch as unknown as typeof fetch);
    const gdLoaded = await gdrive.loadWorkspace();
    expect(gdLoaded.snapshot?.workspace.name).toBe('Google Drive Legacy');

    clearInMemoryGoogleToken();
    externalTokenStore.setOneDriveToken(null);
    externalTokenStore.setDropboxToken(null);
  });

  it('keeps auto-flush paused on initial load errors and only returns null when remote file is genuinely absent', async () => {
    // 1. AutoSyncController with initialPaused: true queues edits to IndexedDB without calling saveWorkspace()
    const key = 'ws_paused_gate_test';
    await clearCachedWorkspace(key);
    const saveMock = vi.fn(async (_snapshot: WorkspaceBackupSnapshot) => ({
      remoteFileId: 'id_1',
      remoteUpdatedAt: '2026-12-16T05:00:00.000Z',
    }));
    const loadMock = vi.fn(async () => ({
      snapshot: makeSnapshot('Cloud Snapshot'),
      remoteFileId: 'id_1',
      remoteUpdatedAt: '2026-12-16T05:00:00.000Z',
    }));

    const mockProvider = {
      id: 'google-drive' as const,
      label: 'Google Drive',
      isConnected: () => true,
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
      loadWorkspace: loadMock,
      saveWorkspace: saveMock,
      getSyncStatus: () => 'error' as const,
    };

    const controller = createAutoSyncController({
      workspaceKey: key,
      provider: mockProvider,
      debounceMs: 10,
      initialPaused: true,
      isOnline: () => true,
    });

    await controller.scheduleSave(makeSnapshot('Blank Local Edit'));
    await new Promise((r) => setTimeout(r, 30));
    await controller.flushNow();

    // Must remain strictly queued in IndexedDB without calling saveWorkspace()
    expect(saveMock).not.toHaveBeenCalled();
    expect(controller.isPaused()).toBe(true);
    expect(controller.hasUnsyncedChanges()).toBe(true);
    expect(controller.getStatus()).toBe('error');
    const queuedRecord = await loadCachedWorkspace(key);
    expect(queuedRecord?.dirty).toBe(true);
    expect(queuedRecord?.snapshot.workspace.name).toBe('Blank Local Edit');

    // Simulating Retry Sync restore + unpause marks IndexedDB synced cleanly
    controller.setPaused(false);
    await markWorkspaceSynced({
      workspaceKey: key,
      syncedRevision: queuedRecord?.localRevision || 1,
      activeProviderId: 'google-drive',
      remoteFileId: 'id_1',
      remoteUpdatedAt: '2026-12-16T05:00:00.000Z',
    });
    await controller.flushNow();
    expect(saveMock).not.toHaveBeenCalled();
    expect(controller.hasUnsyncedChanges()).toBe(false);

    // Subsequent edit after unpausing flushes normally
    await controller.scheduleSave(makeSnapshot('Verified Post-Retry Edit'));
    await controller.flushNow();
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(saveMock.mock.calls[0]?.[0]?.workspace.name).toBe('Verified Post-Retry Edit');

    controller.destroy();
    await clearCachedWorkspace(key);

    // 2. Google Drive: throws on 500 or malformed JSON; returns null only when file is absent
    setInMemoryGoogleToken('valid-gdrive-err-tok', 3500, 'user@example.com');
    const gdFailFetch = vi.fn(async (url: string | URL) => {
      const urlStr = decodeURIComponent(String(url));
      if (urlStr.includes(`name='${DRIVE_FOLDER_NAME}'`)) {
        return new Response(JSON.stringify({ files: [{ id: 'gd_folder_1', name: DRIVE_FOLDER_NAME }] }), { status: 200 });
      }
      if (urlStr.includes(`name='${DRIVE_WORKSPACE_FILE_NAME}'`)) {
        return new Response(JSON.stringify({ files: [{ id: 'gd_ws_1', name: DRIVE_WORKSPACE_FILE_NAME }] }), { status: 200 });
      }
      if (urlStr.includes('/files/gd_ws_1?alt=media')) {
        return new Response('Upstream 503', { status: 503 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    });
    await expect(createGoogleDriveStorageProvider(gdFailFetch as unknown as typeof fetch).loadWorkspace()).rejects.toThrow();

    const gdMalformedFetch = vi.fn(async (url: string | URL) => {
      const urlStr = decodeURIComponent(String(url));
      if (urlStr.includes(`name='${DRIVE_FOLDER_NAME}'`)) {
        return new Response(JSON.stringify({ files: [{ id: 'gd_folder_1', name: DRIVE_FOLDER_NAME }] }), { status: 200 });
      }
      if (urlStr.includes(`name='${DRIVE_WORKSPACE_FILE_NAME}'`)) {
        return new Response(JSON.stringify({ files: [{ id: 'gd_ws_1', name: DRIVE_WORKSPACE_FILE_NAME }] }), { status: 200 });
      }
      if (urlStr.includes('/files/gd_ws_1?alt=media')) {
        return new Response('{corrupt-json', { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    });
    await expect(createGoogleDriveStorageProvider(gdMalformedFetch as unknown as typeof fetch).loadWorkspace()).rejects.toThrow();

    // 3. OneDrive: throws on 500 and malformed JSON; returns null only when all paths return 404
    const odFailFetch = vi.fn(async () => new Response('Server Error', { status: 500 }));
    const odFailProvider = createOneDriveStorageProvider(odFailFetch as unknown as typeof fetch);
    await odFailProvider.connect({ accessToken: 'od-err-tok' });
    await expect(odFailProvider.loadWorkspace()).rejects.toThrow();

    const odMissingFetch = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith('/approot/children')) {
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });
    const odMissingProvider = createOneDriveStorageProvider(odMissingFetch as unknown as typeof fetch);
    await odMissingProvider.connect({ accessToken: 'od-miss-tok' });
    expect((await odMissingProvider.loadWorkspace()).snapshot).toBeNull();

    // 4. Dropbox: throws on non-not_found 409/500 and malformed JSON; returns null only on path/not_found
    const dbxErrFetch = vi.fn(async (url: string | URL) => {
      if (String(url).endsWith('/2/files/create_folder_v2')) {
        return new Response(JSON.stringify({ metadata: { name: DRIVE_FOLDER_NAME } }), { status: 200 });
      }
      return new Response('too_many_requests', { status: 409 });
    });
    const dbxErrProvider = createDropboxStorageProvider(dbxErrFetch as unknown as typeof fetch);
    await dbxErrProvider.connect({ accessToken: 'dbx-err-tok' });
    await expect(dbxErrProvider.loadWorkspace()).rejects.toThrow();

    // 5. Local Folder: returns null on NotFoundError, throws on NotAllowedError or corrupt JSON
    const subDirNotAllowed = {
      name: DRIVE_FOLDER_NAME,
      getFileHandle: vi.fn(async () => {
        throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
      }),
    };
    const rootPermDir = {
      name: 'RootPerm',
      requestPermission: vi.fn(async () => 'granted'),
      getDirectoryHandle: vi.fn(async () => subDirNotAllowed),
      getFileHandle: vi.fn(async () => {
        throw Object.assign(new Error('Not found'), { name: 'NotFoundError' });
      }),
    };
    vi.stubGlobal('window', { showDirectoryPicker: vi.fn(async () => rootPermDir) });
    const localPermProvider = createLocalFolderStorageProvider();
    try {
      await localPermProvider.connect();
      await expect(localPermProvider.loadWorkspace()).rejects.toThrow('Permission denied');
    } finally {
      await localPermProvider.disconnect();
      vi.unstubAllGlobals();
    }

    const subDirCorrupt = {
      name: DRIVE_FOLDER_NAME,
      getFileHandle: vi.fn(async (name: string) => {
        if (name === DRIVE_WORKSPACE_FILE_NAME) {
          return {
            getFile: async () => ({ text: async () => '{bad json' }),
          };
        }
        throw Object.assign(new Error('Not found'), { name: 'NotFoundError' });
      }),
    };
    const rootCorruptDir = {
      name: 'RootCorrupt',
      requestPermission: vi.fn(async () => 'granted'),
      getDirectoryHandle: vi.fn(async () => subDirCorrupt),
      getFileHandle: vi.fn(async () => {
        throw Object.assign(new Error('Not found'), { name: 'NotFoundError' });
      }),
    };
    vi.stubGlobal('window', { showDirectoryPicker: vi.fn(async () => rootCorruptDir) });
    const localCorruptProvider = createLocalFolderStorageProvider();
    try {
      await localCorruptProvider.connect();
      await expect(localCorruptProvider.loadWorkspace()).rejects.toThrow();
    } finally {
      await localCorruptProvider.disconnect();
      vi.unstubAllGlobals();
    }

    clearInMemoryGoogleToken();
    externalTokenStore.setOneDriveToken(null);
    externalTokenStore.setDropboxToken(null);
  });

  it('silently retries Google Drive sync on 401 by refreshing from /api/byos/google/token without popups', async () => {
    setInMemoryGoogleToken('stale-gd-tok', 3500, 'owner@acme.test');
    let refreshedCalled = false;
    const retryFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const urlStr = decodeURIComponent(String(url));
      const headers = (init?.headers || {}) as Record<string, string>;
      if (urlStr.includes('/api/byos/google/token')) {
        refreshedCalled = true;
        return new Response(
          JSON.stringify({
            ok: true,
            accessToken: 'fresh-gd-tok',
            expiresIn: 3600,
            email: 'owner@acme.test',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (headers.Authorization === 'Bearer stale-gd-tok') {
        return new Response('Unauthorized', { status: 401 });
      }
      if (headers.Authorization === 'Bearer fresh-gd-tok') {
        if (urlStr.includes(`name='${DRIVE_FOLDER_NAME}'`)) {
          return new Response(
            JSON.stringify({ files: [{ id: 'folder_refresh_1', name: DRIVE_FOLDER_NAME }] }),
            { status: 200 }
          );
        }
        if (urlStr.includes(`name='${DRIVE_WORKSPACE_FILE_NAME}'`)) {
          return new Response(JSON.stringify({ files: [] }), { status: 200 });
        }
        if (urlStr.includes('uploadType=multipart')) {
          return new Response(
            JSON.stringify({ id: 'file_refresh_1', modifiedTime: '2026-12-16T10:00:00.000Z' }),
            { status: 200 }
          );
        }
      }
      return new Response('Unauthorized', { status: 401 });
    });

    setClientAuthContext({
      workspaceId: 'ws_refresh_1',
      getToken: async () => 'firebase-id-tok',
    });
    try {
      const gdrive = createGoogleDriveStorageProvider(retryFetch as unknown as typeof fetch);
      const saved = await gdrive.saveWorkspace(makeSnapshot('Silent Refresh'));
      expect(refreshedCalled).toBe(true);
      expect(saved.remoteFileId).toBe('file_refresh_1');
      expect(gdrive.getSyncStatus()).toBe('saved');
    } finally {
      setClientAuthContext({ workspaceId: null, getToken: null });
      clearInMemoryGoogleToken();
    }
  });
});
