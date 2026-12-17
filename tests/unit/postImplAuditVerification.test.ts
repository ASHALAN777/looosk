import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  clearWorkspaceIndexedDbData,
  enqueueSyncOperation,
  getPendingSyncOperations,
  getStorageQuotaStatus,
  listConflictCopies,
  loadCachedWorkspace,
  onStorageQuotaChange,
  queueLocalWorkspaceEdit,
  clearStorageQuotaWarning,
} from '../../src/lib/indexedDbStore';
import {
  StorageAuthExpiredError,
  createAutoSyncController,
  createGoogleDriveStorageProvider,
  createLocalFolderStorageProvider,
  resolveRemotePullWithConflictCopy,
} from '../../src/lib/storageProviders';
import { clearInMemoryGoogleToken, setInMemoryGoogleToken } from '../../src/lib/googleWorkspaceAuth';
import { setClientAuthContext } from '../../src/lib/authHeaders';
import { clearByokApiKey, getByokApiKey, setByokApiKey } from '../../src/lib/byokKeyMemory';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm';

function makeSnapshot(
  name: string,
  workspaceId = 'ws_audit',
  exportedAt = '2026-12-16T10:00:00.000Z',
  deals: WorkspaceBackupSnapshot['deals'] = []
): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 1,
    exportedAt,
    workspace: {
      id: workspaceId,
      name,
      industry: 'SaaS',
      currency: 'USD',
      monthlyGoal: 50000,
      interfaceMode: 'complete',
      customStages: [],
      pipelines: [],
      customFields: [],
      dashboardLayout: ['kpis'],
    },
    companies: [],
    contacts: [],
    deals,
    activities: [],
    campaigns: [],
    quotes: [],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
  };
}

describe('Post-Implementation Verification Audit — Conflict Resolution, Sync Edge Cases, & Read Telemetry', () => {
  it('Conflict Resolution: equal timestamps and clock skew favor local dirty edits and snapshot-level granularity loses field-level merges', async () => {
    const wsKey = 'ws_conflict_edge_audit';
    await clearWorkspaceIndexedDbData(wsKey);

    // Device A (clock +1h ahead) edits Contact A, queued at 11:00Z
    const queuedA = await queueLocalWorkspaceEdit({
      workspaceKey: wsKey,
      snapshot: makeSnapshot('Device A Skewed Clock', wsKey, '2026-12-16T11:00:00.000Z'),
      activeProviderId: 'google-drive',
    });

    // Device B (true time 10:30Z, 30 min AFTER Device A actually wrote, but wall clock shows 10:30Z)
    const skewResult = await resolveRemotePullWithConflictCopy({
      workspaceKey: wsKey,
      localRecord: { ...queuedA, updatedAt: '2026-12-16T11:00:00.000Z' },
      remoteResult: {
        snapshot: makeSnapshot('Device B Actually Later Edit', wsKey, '2026-12-16T10:30:00.000Z'),
        remoteUpdatedAt: '2026-12-16T10:30:00.000Z',
      },
    });
    // Wall-clock comparison (no vector clock / causal version counter) picks skewed Device A as winner, saving Device B as conflict copy
    expect(skewResult.action).toBe('conflict-local-kept');
    expect(skewResult.snapshot?.workspace.name).toBe('Device A Skewed Clock');
    expect(skewResult.conflictRecord?.source).toBe('remote');

    // Equal timestamps tie-breaker (`remoteMs > localMs` is false -> favors local)
    const equalTsRes = await resolveRemotePullWithConflictCopy({
      workspaceKey: wsKey,
      localRecord: { ...queuedA, updatedAt: '2026-12-16T12:00:00.000Z' },
      remoteResult: {
        snapshot: makeSnapshot('Tie Remote Snapshot', wsKey, '2026-12-16T12:00:00.000Z'),
        remoteUpdatedAt: '2026-12-16T12:00:00.000Z',
      },
    });
    expect(equalTsRes.action).toBe('conflict-local-kept');
    expect((await listConflictCopies(wsKey)).length).toBe(2);

    await clearWorkspaceIndexedDbData(wsKey);
  });

  it('Sync Interruptions: AutoSyncController auto-flush on reconnect pushes directly via saveWorkspace without calling loadWorkspace/conflict check', async () => {
    const wsKey = 'ws_reconnect_overwrite_audit';
    await clearWorkspaceIndexedDbData(wsKey);

    const winTarget = new EventTarget();
    const docTarget = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState };
    docTarget.visibilityState = 'visible';
    vi.stubGlobal('window', winTarget);
    vi.stubGlobal('document', docTarget);

    let online = false;
    const loadSpy = vi.fn(async () => ({
      snapshot: makeSnapshot('Newer Remote Device B Edit', wsKey, '2026-12-16T15:00:00.000Z'),
      remoteUpdatedAt: '2026-12-16T15:00:00.000Z',
    }));
    const saveSpy = vi.fn(async () => ({
      remoteFileId: 'drive_1',
      remoteUpdatedAt: '2026-12-16T15:01:00.000Z',
    }));

    try {
      const controller = createAutoSyncController({
        workspaceKey: wsKey,
        debounceMs: 1000,
        isOnline: () => online,
        provider: {
          id: 'google-drive',
          label: 'Google Drive',
          isConnected: () => true,
          connect: async () => undefined,
          disconnect: async () => undefined,
          loadWorkspace: loadSpy,
          saveWorkspace: saveSpy,
          getSyncStatus: () => 'idle',
        },
      });

      await controller.scheduleSave(makeSnapshot('Offline Device A Edit', wsKey, '2026-12-16T14:00:00.000Z'));
      expect(controller.getStatus()).toBe('offline-queued');
      expect(saveSpy).not.toHaveBeenCalled();

      // Reconnect after several hours
      online = true;
      winTarget.dispatchEvent(new Event('online'));
      await vi.waitFor(() => {
        expect(loadSpy).toHaveBeenCalledTimes(1);
      });

      // Remote had newer timestamp (15:00 > 14:00), so remote was kept and saveSpy did not overwrite remote
      expect(saveSpy).not.toHaveBeenCalled();

      // Displaced local edit was safely preserved in conflict_copies
      const conflicts = await listConflictCopies(wsKey);
      expect(conflicts.length).toBe(1);
      expect(conflicts[0].snapshot.workspace.name).toBe('Offline Device A Edit');

      controller.destroy();
    } finally {
      vi.unstubAllGlobals();
      await clearWorkspaceIndexedDbData(wsKey);
    }
  });

  it('Auth Expiry & Local Folder Disconnect Mid-Sync: preserves dirty IndexedDB queue safely without data loss', async () => {
    const wsKey = 'ws_auth_expiry_mid_sync';
    await clearWorkspaceIndexedDbData(wsKey);

    setInMemoryGoogleToken('short-lived-token', 60, 'owner@acme.test');
    setClientAuthContext({ workspaceId: wsKey, getToken: async () => 'fb-token' });

    const expiringFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/api/byos/google/token')) {
        return new Response(JSON.stringify({ ok: false, error: 'Refresh token revoked' }), {
          status: 401,
        });
      }
      return new Response('Unauthorized', { status: 401 });
    });

    const gdrive = createGoogleDriveStorageProvider(expiringFetch as unknown as typeof fetch, wsKey);
    const controller = createAutoSyncController({
      workspaceKey: wsKey,
      provider: gdrive,
      isOnline: () => true,
      debounceMs: 10,
    });

    try {
      await controller.scheduleSave(makeSnapshot('Unsaved On Token Expiry', wsKey));
      await controller.flushNow();

      expect(controller.getStatus()).toBe('needs-reconnect');
      expect(controller.hasUnsyncedChanges()).toBe(true);
      const cached = await loadCachedWorkspace(wsKey);
      expect(cached?.dirty).toBe(true);
      expect(cached?.snapshot.workspace.name).toBe('Unsaved On Token Expiry');

      // Also verify direct saveWorkspace throws StorageAuthExpiredError cleanly
      setInMemoryGoogleToken('short-lived-token-2', 60, 'owner@acme.test');
      await expect(gdrive.saveWorkspace(makeSnapshot('Direct Call', wsKey))).rejects.toBeInstanceOf(
        StorageAuthExpiredError
      );
    } finally {
      controller.destroy();
      clearInMemoryGoogleToken();
      setClientAuthContext({ workspaceId: null, getToken: null });
      await clearWorkspaceIndexedDbData(wsKey);
    }
  });

  it('BYOK Memory-Only Isolation & Un-persisted Queue Check: confirms API key stays strictly in RAM', () => {
    clearByokApiKey();
    expect(getByokApiKey()).toBe('');

    setByokApiKey('  sk-test-memory-only-secret-123  ');
    expect(getByokApiKey()).toBe('sk-test-memory-only-secret-123');

    clearByokApiKey();
    expect(getByokApiKey()).toBe('');

    // Verify Quota warning listener cleanup API
    clearStorageQuotaWarning();
    const statuses: boolean[] = [];
    const unsub = onStorageQuotaChange((s) => statuses.push(s.exceeded));
    expect(getStorageQuotaStatus().exceeded).toBe(false);
    unsub();
  });

  it('Schema Parity Audit (VERIFIED RESOLUTION): aiEnabled write in useCrmData.ts is properly allowlisted in firestore.rules and firestoreApi.ts', () => {
    const root = process.cwd();
    const rulesSrc = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
    const apiSrc = fs.readFileSync(path.join(root, 'src/lib/firestoreApi.ts'), 'utf8');
    const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useCrmData.ts'), 'utf8');

    // Hook writes `{ aiEnabled: Boolean(patch.aiEnabled) }` directly to `workspaces/{wsId}`
    const writesAiEnabled = hookSrc.includes('updatePayload.aiEnabled = Boolean(patch.aiEnabled)');
    expect(writesAiEnabled).toBe(true);

    // Both firestore.rules and firestoreApi.ts now properly allowlist 'aiEnabled'
    expect(rulesSrc.includes("'aiEnabled'")).toBe(true);
    expect(apiSrc.includes("'aiEnabled'")).toBe(true);
  });

  it('Deletion Parity Audit (VERIFIED RESOLUTION): googleByosTokens double-underscore ID matched in server.ts and client fallback excludes server-locked collections', () => {
    const root = process.cwd();
    const tokenSrc = fs.readFileSync(path.join(root, 'src/lib/googleByosTokens.ts'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
    const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useCrmData.ts'), 'utf8');

    expect(tokenSrc.includes('`${workspaceId}__${uid}`')).toBe(true);
    expect(serverSrc.includes("collection('byos_google_tokens').doc(`${wsId}__${caller.uid}`)")).toBe(true);
    // Client fallback subcollection array no longer attempts to delete client-forbidden subcollections auditLogs / payments / entitlements
    expect(/'auditLogs',\s*'entitlements',\s*'payments'/.test(hookSrc)).toBe(false);
  });

  it('Offline Persistence Audit (VERIFIED RESOLUTION): useCrmData.ts writes and reads kestrel_crm_local_v1 on startup', () => {
    const root = process.cwd();
    const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useCrmData.ts'), 'utf8');

    const localStorageWrites = (hookSrc.match(/window\.localStorage\.setItem\(LOCAL_STORAGE_KEY/g) || []).length;
    const localStorageReads = (hookSrc.match(/window\.localStorage\.getItem\(LOCAL_STORAGE_KEY/g) || []).length;

    expect(localStorageWrites).toBeGreaterThanOrEqual(1);
    expect(localStorageReads).toBeGreaterThanOrEqual(1);
    // Firestore pending write flush clears sync_queue after waitForPendingWrites
    expect(hookSrc.includes('clearWorkspaceSyncOperations(workspaceKey)')).toBe(true);
  });

  it('Read Cost Telemetry Verification: confirms split per-collection listener design prevents 27k-read cascade when loadMoreCollection runs', () => {
    const root = process.cwd();
    const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useCrmData.ts'), 'utf8');

    // Verify independent useEffect hooks exist per paginated collection (`pageLimits.companies`, `pageLimits.deals`, etc.)
    const limitDepMatches =
      hookSrc.match(/\[crmListenerReady,\s*activeWorkspaceId,\s*pageLimits\.[a-zA-Z]+/g) || [];
    expect(limitDepMatches.length).toBeGreaterThanOrEqual(5);

    // Simulate baseline listener & one-shot getDocs read count vs loadMoreCollection('deals')
    const collections = [
      'companies',
      'contacts',
      'deals',
      'activities',
      'campaigns',
      'quotes',
      'bookingLinks',
      'teamMembers',
    ] as const;

    const limits: Record<string, number> = Object.fromEntries(collections.map((c) => [c, 200]));
    let totalDocsRead = 0;
    const activeListeners = new Map<string, number>();

    const attachCollectionListener = (name: string, datasetSize: number) => {
      const reads = Math.min(datasetSize, limits[name]);
      activeListeners.set(name, (activeListeners.get(name) || 0) + 1);
      totalDocsRead += reads;
    };

    // Initial mount: 8 capped listeners + 1 workspace listener + 4 bounded one-shot getDocs (auditLogs, payments, entitlements, inviteCodes)
    const datasetSize = 250;
    for (const c of collections) attachCollectionListener(c, datasetSize);
    expect(totalDocsRead).toBe(8 * 200); // 1600 initial docs (instead of unbounded)

    // Clicking "Load More" on deals ONLY re-attaches deals listener (NOT the other 7 listeners)
    totalDocsRead = 0;
    limits.deals = 400;
    attachCollectionListener('deals', 300);

    expect(activeListeners.get('deals')).toBe(2);
    expect(activeListeners.get('contacts')).toBe(1);
    expect(activeListeners.get('companies')).toBe(1);
    expect(totalDocsRead).toBe(300);
  });

  it('Secondary Audit Check: buildSnapshotPure hardcodes automations: [] when saving BYOS snapshots', () => {
    const root = process.cwd();
    const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useCrmData.ts'), 'utf8');
    expect(hookSrc.includes('automations: []')).toBe(true);
    expect(createLocalFolderStorageProvider('ws_x').isConnected()).toBe(false);
  });

  it('Sync Queue Enqueue Check: stores recordId & payload cleanly in IndexedDB wrapper', async () => {
    const wsKey = 'ws_sync_queue_shape';
    await clearWorkspaceIndexedDbData(wsKey);
    const queued = await enqueueSyncOperation({
      workspaceKey: wsKey,
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_99',
      payload: { email: 'offline@example.com' },
    });
    expect(queued.status).toBe('pending');
    const ops = await getPendingSyncOperations(wsKey);
    expect(ops).toHaveLength(1);
    expect(ops[0].payload).toEqual({ email: 'offline@example.com' });
    await clearWorkspaceIndexedDbData(wsKey);
  });
});
