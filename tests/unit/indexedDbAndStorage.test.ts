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
import {
  DRIVE_WORKSPACE_FILE_NAME,
  StorageAuthExpiredError,
  attachUnsavedChangesGuard,
  createAutoSyncController,
  createDropboxStorageProvider,
  createGoogleDriveStorageProvider,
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
      `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${DRIVE_WORKSPACE_FILE_NAME}:/content`,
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
    expect(onFlush).toHaveBeenCalledTimes(1);

    // Cleanup removes beforeunload listener immediately
    cleanupDirty();
    expect(removeSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));

    // Subsequent beforeunload dispatch does nothing
    const afterCleanupEvent = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
    winTarget.dispatchEvent(afterCleanupEvent);
    expect(afterCleanupEvent.defaultPrevented).toBe(false);
    expect(onFlush).toHaveBeenCalledTimes(1);
  });
});
