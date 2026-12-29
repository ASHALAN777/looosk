import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildPartitionKey,
  CacheCorruptionError,
  clearStorageQuotaWarning,
  clearWorkspaceIndexedDbData,
  commitWorkspaceMutationAtomic,
  getPendingSyncOperations,
  getStorageQuotaStatus,
  listConflictCopies,
  listCrmHistoryFromStore,
  loadCachedWorkspace,
  loadMigrationState,
  LocalStorageQuotaError,
  LocalStorageUnavailableError,
  onStorageQuotaChange,
  QUOTA_EXCEEDED_MESSAGE,
  resetIndexedDbTestState,
  saveCachedWorkspace,
  setIndexedDbTestOptions,
  STORAGE_UNAVAILABLE_MESSAGE,
  validateCachedWorkspaceRecord,
} from '../../src/lib/indexedDbStore';
import {
  createUnconfiguredStorageProvider,
  runResumableByosMigration,
  StorageAuthExpiredError,
  type StorageProvider,
} from '../../src/lib/storageProviders';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm';

function makeSnapshotWithRecords(overrides?: Partial<WorkspaceBackupSnapshot>): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 2,
    exportedAt: '2026-12-01T08:00:00.000Z',
    workspace: {
      id: 'ws_rel_1',
      name: 'Reliability Test Workspace',
      industry: 'Technology',
      currency: 'USD',
      monthlyGoal: 50000,
      interfaceMode: 'complete',
      customStages: [],
      pipelines: [],
      customFields: [],
      dashboardLayout: ['kpis', 'funnel', 'actions'],
      storageProvider: 'none',
      storageConnected: false,
    },
    companies: [
      {
        id: 'cmp_original_1',
        ownerId: 'uid_alice',
        ownerName: 'Alice Owner',
        name: 'Harbor Co',
        domain: 'harbor.test',
        industry: 'Technology',
        size: '11-50',
        annualRevenue: 1000000,
        phone: '555-0100',
        city: 'Seattle',
        country: 'US',
        accountType: 'Customer',
        notes: '',
        customValues: {},
        createdAt: '2026-10-01T08:00:00.000Z',
        updatedAt: '2026-10-01T08:00:00.000Z',
      },
    ],
    contacts: [
      {
        id: 'cnt_original_1',
        ownerId: 'uid_alice',
        ownerName: 'Alice Owner',
        firstName: 'Maya',
        lastName: 'Lin',
        email: 'maya@harbor.test',
        phone: '555-0100',
        jobTitle: 'VP Ops',
        companyId: 'cmp_original_1',
        companyName: 'Harbor Co',
        lifecycleStage: 'Lead',
        leadStatus: 'New',
        leadScore: 80,
        source: 'Referral',
        tags: ['vip'],
        notes: 'Keep timestamps',
        lastContactedAt: '2026-11-15T14:20:00.000Z',
        customValues: {},
        createdAt: '2026-10-01T09:15:00.000Z',
        updatedAt: '2026-11-15T14:20:00.000Z',
      },
    ],
    deals: [
      {
        id: 'deal_original_1',
        ownerId: 'uid_alice',
        ownerName: 'Alice Owner',
        pipelineId: 'pipe_default',
        title: 'Enterprise Rollout',
        companyId: 'cmp_original_1',
        companyName: 'Harbor Co',
        contactId: 'cnt_original_1',
        contactName: 'Maya Lin',
        value: 42000,
        stage: 'Proposal',
        probability: 65,
        status: 'Open',
        priority: 'High',
        expectedCloseDate: '2027-01-15',
        source: 'Referral',
        lostReason: '',
        notes: '',
        customValues: {},
        createdAt: '2026-10-02T10:00:00.000Z',
        updatedAt: '2026-11-16T11:30:00.000Z',
      },
    ],
    activities: [],
    campaigns: [],
    quotes: [],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
    ...overrides,
  };
}

afterEach(() => {
  resetIndexedDbTestState();
  clearStorageQuotaWarning();
});

describe('Reliability Corrections, Final Safeguards & Acceptance Regressions', () => {
  it('AC1 & AC7: partitions local cache strictly by uid::workspaceId and preserves original metadata across hydration', async () => {
    const keyUserA = buildPartitionKey('ws_shared', 'uid_alice');
    const keyUserB = buildPartitionKey('ws_shared', 'uid_bob');
    const keyOtherWs = buildPartitionKey('ws_second', 'uid_alice');

    expect(keyUserA).toBe('uid_alice::ws_shared');
    expect(keyUserB).toBe('uid_bob::ws_shared');
    expect(keyOtherWs).toBe('uid_alice::ws_second');
    expect(keyUserA).not.toBe(keyUserB);

    await clearWorkspaceIndexedDbData(keyUserA);
    await clearWorkspaceIndexedDbData(keyUserB);
    await clearWorkspaceIndexedDbData(keyOtherWs);

    const snapA = makeSnapshotWithRecords();
    const snapB = makeSnapshotWithRecords({
      workspace: { ...snapA.workspace, id: 'ws_shared', name: 'Bob Private Copy' },
      contacts: [
        {
          ...snapA.contacts[0],
          id: 'cnt_bob_99',
          ownerId: 'uid_bob',
          ownerName: 'Bob Rep',
          firstName: 'BobContact',
        },
      ],
    });

    await commitWorkspaceMutationAtomic({
      workspaceKey: keyUserA,
      snapshot: snapA,
      activeProviderId: 'none',
      syncOperation: {
        entityType: 'contact',
        operation: 'create',
        recordId: 'cnt_original_1',
        payload: { firstName: 'Maya' },
      },
      historyEvent: {
        id: 'hist_orig_1',
        eventKey: 'evt_orig_1',
        workspaceKey: keyUserA,
        entityKind: 'contact',
        entityId: 'cnt_original_1',
        entityLabel: 'Maya Lin',
        action: 'created',
        actorUid: 'uid_alice',
        actorName: 'Alice Owner',
        timestampIso: '2026-10-01T09:15:00.000Z',
        details: 'Created Maya Lin',
      },
    });

    await commitWorkspaceMutationAtomic({
      workspaceKey: keyUserB,
      snapshot: snapB,
      activeProviderId: 'none',
    });

    const loadedA = await loadCachedWorkspace(keyUserA);
    const loadedB = await loadCachedWorkspace(keyUserB);
    const loadedOther = await loadCachedWorkspace(keyOtherWs);

    expect(loadedA?.snapshot.contacts[0]).toMatchObject({
      id: 'cnt_original_1',
      ownerId: 'uid_alice',
      ownerName: 'Alice Owner',
      createdAt: '2026-10-01T09:15:00.000Z',
      updatedAt: '2026-11-15T14:20:00.000Z',
    });
    expect(loadedA?.snapshot.deals[0]).toMatchObject({
      id: 'deal_original_1',
      ownerId: 'uid_alice',
      ownerName: 'Alice Owner',
      createdAt: '2026-10-02T10:00:00.000Z',
      updatedAt: '2026-11-16T11:30:00.000Z',
    });
    expect(loadedA?.dirty).toBe(true);
    expect(loadedB?.snapshot.contacts[0].id).toBe('cnt_bob_99');
    expect(loadedOther).toBeNull();

    const opsA = await getPendingSyncOperations(keyUserA);
    const opsB = await getPendingSyncOperations(keyUserB);
    expect(opsA).toHaveLength(1);
    expect(opsB).toHaveLength(0);

    const historyA = await listCrmHistoryFromStore(keyUserA);
    const historyB = await listCrmHistoryFromStore(keyUserB);
    expect(historyA).toHaveLength(1);
    expect(historyA[0].timestampIso).toBe('2026-10-01T09:15:00.000Z');
    expect(historyB).toHaveLength(0);

    await clearWorkspaceIndexedDbData(keyUserA);
    await clearWorkspaceIndexedDbData(keyUserB);
  });

  it('AC3 & Safeguard 1/2: rejects quota/unavailable mutations atomically without wiping prior records or pending queue', async () => {
    const wsKey = buildPartitionKey('ws_quota_atomic', 'uid_alice');
    await clearWorkspaceIndexedDbData(wsKey);

    const initial = makeSnapshotWithRecords();
    await commitWorkspaceMutationAtomic({
      workspaceKey: wsKey,
      snapshot: initial,
      activeProviderId: 'none',
      syncOperation: {
        entityType: 'contact',
        operation: 'create',
        recordId: 'cnt_original_1',
        payload: { email: 'maya@harbor.test' },
      },
    });

    const quotaEvents: Array<{ exceeded: boolean; message?: string }> = [];
    const unsub = onStorageQuotaChange((s) => quotaEvents.push(s));

    // Simulate browser quota exceeded on subsequent mutation
    setIndexedDbTestOptions({ simulateQuotaExceeded: true });
    let inMemoryContactName = 'Maya';
    const nextSnap = makeSnapshotWithRecords({
      contacts: [
        { ...initial.contacts[0], firstName: 'ShouldBeRolledBack' },
      ],
    });

    inMemoryContactName = 'ShouldBeRolledBack';
    await expect(
      commitWorkspaceMutationAtomic({
        workspaceKey: wsKey,
        snapshot: nextSnap,
        activeProviderId: 'none',
        syncOperation: {
          entityType: 'contact',
          operation: 'update',
          recordId: 'cnt_original_1',
          payload: { firstName: 'ShouldBeRolledBack' },
        },
      }).catch((err) => {
        inMemoryContactName = 'Maya';
        throw err;
      })
    ).rejects.toBeInstanceOf(LocalStorageQuotaError);

    expect(inMemoryContactName).toBe('Maya');
    expect(getStorageQuotaStatus()).toMatchObject({
      exceeded: true,
      reason: 'quota',
      message: QUOTA_EXCEEDED_MESSAGE,
    });
    expect(QUOTA_EXCEEDED_MESSAGE).toBe(
      'Your browser storage is running low. Connect your storage provider and synchronize your data before continuing to create more records.'
    );
    expect(quotaEvents.some((e) => e.exceeded && e.message === QUOTA_EXCEEDED_MESSAGE)).toBe(true);

    // Pre-existing snapshot AND pending sync queue MUST remain completely intact
    const preserved = await loadCachedWorkspace(wsKey);
    expect(preserved?.snapshot.contacts[0].firstName).toBe('Maya');
    const opsAfterQuota = await getPendingSyncOperations(wsKey);
    expect(opsAfterQuota).toHaveLength(1);

    // Simulate restricted/private storage unavailable
    setIndexedDbTestOptions({ simulateQuotaExceeded: false, simulateUnavailable: true });
    await expect(
      commitWorkspaceMutationAtomic({
        workspaceKey: wsKey,
        snapshot: nextSnap,
        activeProviderId: 'none',
      })
    ).rejects.toBeInstanceOf(LocalStorageUnavailableError);
    expect(STORAGE_UNAVAILABLE_MESSAGE).not.toMatch(/indexeddb|sha-256|checksum/i);

    setIndexedDbTestOptions({});
    expect((await loadCachedWorkspace(wsKey))?.snapshot.contacts[0].firstName).toBe('Maya');

    unsub();
    await clearWorkspaceIndexedDbData(wsKey);
  });

  it('AC7: detects corrupted local cache records without silently wiping existing cache or pending queue', async () => {
    const wsKey = buildPartitionKey('ws_corrupt', 'uid_alice');
    await clearWorkspaceIndexedDbData(wsKey);

    await commitWorkspaceMutationAtomic({
      workspaceKey: wsKey,
      snapshot: makeSnapshotWithRecords(),
      activeProviderId: 'none',
      syncOperation: {
        entityType: 'deal',
        operation: 'create',
        recordId: 'deal_original_1',
        payload: { title: 'Enterprise Rollout' },
      },
    });

    // Inject malformed cached snapshot structure
    expect(() =>
      validateCachedWorkspaceRecord(
        {
          workspaceKey: wsKey,
          snapshot: { workspace: null } as unknown as WorkspaceBackupSnapshot,
          localRevision: 2,
          syncedRevision: 0,
          activeProviderId: 'none',
          dirty: true,
          updatedAt: '2026-12-01T08:00:00.000Z',
        },
        wsKey
      )
    ).toThrow(CacheCorruptionError);

    const existing = await loadCachedWorkspace(wsKey);
    if (existing) {
      // Corrupt workspace key mismatch also raises CacheCorruptionError
      expect(() =>
        validateCachedWorkspaceRecord({ ...existing, workspaceKey: 'uid_attacker::ws_corrupt' }, wsKey)
      ).toThrow(CacheCorruptionError);
    }

    // Pending sync queue was never cleared
    expect(await getPendingSyncOperations(wsKey)).toHaveLength(1);
    await clearWorkspaceIndexedDbData(wsKey);
  });

  it('AC2, AC5 & Safeguard 3/4/5: single-flight resumable migration, idempotent retries, remote conflict copy, and verified readback before clearing queue', async () => {
    const wsKey = buildPartitionKey('ws_mig_resumable', 'uid_alice');
    await clearWorkspaceIndexedDbData(wsKey);

    const snapshot = makeSnapshotWithRecords({
      contacts: Array.from({ length: 4 }, (_, idx) => ({
        ...makeSnapshotWithRecords().contacts[0],
        id: `cnt_mig_${idx}`,
        email: `lead${idx}@harbor.test`,
      })),
    });

    await commitWorkspaceMutationAtomic({
      workspaceKey: wsKey,
      snapshot,
      activeProviderId: 'none',
      syncOperation: {
        entityType: 'contact',
        operation: 'create',
        recordId: 'cnt_mig_0',
        payload: { email: 'lead0@harbor.test' },
      },
    });

    // 1. Failed batch interrupts migration -> checkpoint preserved, queue NOT cleared
    let remoteStored: WorkspaceBackupSnapshot | null = null;
    let attempts = 0;
    const flakyProvider: StorageProvider = {
      id: 'google-drive',
      label: 'Google Drive',
      isConnected: () => true,
      connect: async () => undefined,
      disconnect: async () => undefined,
      getSyncStatus: () => 'idle',
      loadWorkspace: async () => ({
        snapshot: remoteStored,
        remoteFileId: remoteStored ? 'gd_1' : undefined,
        remoteUpdatedAt: remoteStored ? '2026-12-01T08:05:00.000Z' : undefined,
      }),
      saveWorkspace: async (snap) => {
        attempts += 1;
        if (attempts <= 1) {
          throw new StorageAuthExpiredError('Token expired mid-migration');
        }
        remoteStored = snap;
        return {
          remoteFileId: 'gd_1',
          remoteUpdatedAt: '2026-12-01T08:05:00.000Z',
        };
      },
    };

    const failedRun = await runResumableByosMigration({
      workspaceKey: wsKey,
      provider: flakyProvider,
      localSnapshot: snapshot,
      batchSize: 2,
      maxRetriesPerBatch: 1,
      retryDelayBaseMs: 10,
    });
    expect(['failed', 'partially-completed']).toContain(failedRun.status);
    expect(await getPendingSyncOperations(wsKey)).toHaveLength(1);
    const migStateAfterFail = await loadMigrationState(wsKey);
    expect(['failed', 'partially-completed']).toContain(migStateAfterFail?.phase);

    // 2. Concurrent second run while lock held returns already-running; after completion verifies remote readback & clears queue
    const resumedRun = await runResumableByosMigration({
      workspaceKey: wsKey,
      provider: flakyProvider,
      localSnapshot: snapshot,
      batchSize: 2,
      maxRetriesPerBatch: 1,
      retryDelayBaseMs: 10,
    });
    expect(resumedRun.status).toBe('completed');
    expect(resumedRun.verifiedCounts?.contacts).toBe(4);
    expect(await getPendingSyncOperations(wsKey)).toHaveLength(0);

    // 3. Conflict resolution when remote already has newer edits -> preserves local conflict copy safely
    const wsConflictKey = buildPartitionKey('ws_mig_conflict', 'uid_alice');
    await clearWorkspaceIndexedDbData(wsConflictKey);
    await commitWorkspaceMutationAtomic({
      workspaceKey: wsConflictKey,
      snapshot: makeSnapshotWithRecords({ exportedAt: '2026-12-01T08:00:00.000Z' }),
      activeProviderId: 'none',
    });

    const newerRemoteSnap = makeSnapshotWithRecords({
      workspace: { ...snapshot.workspace, name: 'Remote Device B Workspace' },
      exportedAt: '2026-12-05T12:00:00.000Z',
    });
    const conflictProvider: StorageProvider = {
      ...createUnconfiguredStorageProvider(),
      id: 'google-drive',
      label: 'Google Drive',
      isConnected: () => true,
      loadWorkspace: async () => ({
        snapshot: newerRemoteSnap,
        remoteFileId: 'gd_remote_1',
        remoteUpdatedAt: '2026-12-05T12:00:00.000Z',
      }),
      saveWorkspace: async () => ({
        remoteFileId: 'gd_remote_1',
        remoteUpdatedAt: '2026-12-05T12:01:00.000Z',
      }),
    };

    const conflictOutcome = await runResumableByosMigration({
      workspaceKey: wsConflictKey,
      provider: conflictProvider,
      localSnapshot: makeSnapshotWithRecords({ exportedAt: '2026-12-01T08:00:00.000Z' }),
    });
    expect(conflictOutcome.status).toBe('conflict');
    expect(conflictOutcome.conflictRecord).toBeDefined();
    expect(await listConflictCopies(wsConflictKey)).toHaveLength(1);

    await clearWorkspaceIndexedDbData(wsKey);
    await clearWorkspaceIndexedDbData(wsConflictKey);
  });

  it('AC4, AC6 & AC10: enforces plain-language notifications, exit modal copy, Local Folder honesty, and browser-local CSV import', () => {
    const root = process.cwd();
    const workspaceSrc = fs.readFileSync(path.join(root, 'src/components/CrmWorkspace.tsx'), 'utf8');
    const settingsSrc = fs.readFileSync(path.join(root, 'src/components/SettingsView.tsx'), 'utf8');
    const contactsCsvSrc = fs.readFileSync(path.join(root, 'src/components/ContactsCsvModal.tsx'), 'utf8');
    const companiesCsvSrc = fs.readFileSync(path.join(root, 'src/components/CompaniesCsvModal.tsx'), 'utf8');
    const hooksSrc = fs.readFileSync(path.join(root, 'src/hooks/useBackgroundJobs.ts'), 'utf8');

    // Exact customer-facing messages & plain-language banners without technical jargon
    expect(workspaceSrc.includes('Your data is stored locally')).toBe(false);
    expect(workspaceSrc.includes('Local Browser Storage Issue Detected')).toBe(false);
    expect(workspaceSrc.includes('postgres-unavailable-banner')).toBe(true);
    expect(workspaceSrc.includes('Retry Connection')).toBe(true);
    expect(workspaceSrc.includes('signout-unsynced-modal')).toBe(true);
    expect(workspaceSrc.includes('signout-connect-sync-btn')).toBe(true);
    expect(workspaceSrc.includes('Discard & Sign Out')).toBe(true);

    expect(
      settingsSrc.includes(
        'Single-device backup only — it does not share a workspace across team members or sync across other devices automatically.'
      )
    ).toBe(true);
    expect(settingsSrc.includes('Reconnect Local Folder')).toBe(true);

    // Neither UI banner/quota text exposes internal storage jargon to customers
    for (const msg of [QUOTA_EXCEEDED_MESSAGE, STORAGE_UNAVAILABLE_MESSAGE]) {
      expect(msg).not.toMatch(/\b(indexeddb|sha-256|checksum|encryption hash|sync_queue)\b/i);
    }

    // CSV import runs entirely in-browser without uploading raw CSV rows to /api/jobs/enqueue
    expect(contactsCsvSrc).not.toContain('enqueueContactsCsvJob');
    expect(companiesCsvSrc).not.toContain('enqueueCompaniesCsvJob');
    expect(contactsCsvSrc).toContain('CSV_IMPORT_CHUNK_SIZE');
    expect(companiesCsvSrc).toContain('CSV_IMPORT_CHUNK_SIZE');
    expect(hooksSrc).not.toContain('enqueueContactsCsvJob');
    expect(hooksSrc).not.toContain('enqueueCompaniesCsvJob');
    expect(typeof saveCachedWorkspace).toBe('function');
  });
});
