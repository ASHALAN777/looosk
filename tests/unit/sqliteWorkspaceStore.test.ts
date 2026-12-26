import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPartitionKey,
  enqueueSyncOperation,
  resetIndexedDbTestState,
  saveCachedWorkspace,
} from '../../src/lib/indexedDbStore';
import { SqliteWorkspaceStore } from '../../src/lib/sqliteWorkspaceStore';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm';

function makeSnapshot(workspaceId: string, contactName = 'Initial Lead'): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 2,
    exportedAt: '2026-12-25T10:00:00.000Z',
    workspace: {
      id: workspaceId,
      name: 'SQLite Local Workspace',
      industry: 'Technology',
      currency: 'USD',
      monthlyGoal: 50000,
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
    contacts: [
      {
        id: 'cnt_1',
        ownerId: 'uid_1',
        ownerName: 'Rep One',
        firstName: contactName,
        lastName: 'Tester',
        email: 'lead@example.com',
        phone: '',
        jobTitle: 'VP Ops',
        companyId: '',
        companyName: '',
        lifecycleStage: 'Lead',
        leadStatus: 'New',
        leadScore: 70,
        source: 'Inbound Form',
        tags: [],
        notes: '',
        lastContactedAt: '2026-12-25',
        customValues: {},
        createdAt: new Date('2026-12-25T10:00:00.000Z'),
        updatedAt: new Date('2026-12-25T10:00:00.000Z'),
      },
    ],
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

describe('SqliteWorkspaceStore (@sqlite.org/sqlite-wasm + IndexedDB bridge)', () => {
  const stores: SqliteWorkspaceStore[] = [];

  afterEach(async () => {
    while (stores.length > 0) {
      await stores.pop()!.close().catch(() => undefined);
    }
    resetIndexedDbTestState();
  });

  it('initializes SQLite WASM, atomically commits record + outbox op, and never overwrites pending offline edits', async () => {
    const store = new SqliteWorkspaceStore();
    stores.push(store);
    const engine = await store.init();
    expect(['sqlite-opfs', 'sqlite-memory-idb']).toContain(engine);

    const wsKey = buildPartitionKey('ws_sqlite_1', 'uid_1');
    const snap1 = makeSnapshot('ws_sqlite_1', 'Offline');

    const { enqueuedOps } = await store.commitLocalSnapshotDiff({
      workspaceKey: wsKey,
      snapshot: snap1,
      activeProviderId: 'google-drive',
      queueOutboxOps: true,
    });
    expect(enqueuedOps).toHaveLength(1);
    expect(enqueuedOps[0]?.module).toBe('contacts');
    expect(enqueuedOps[0]?.opType).toBe('create');

    // Re-running with identical snapshot produces zero duplicate outbox ops
    const secondCommit = await store.commitLocalSnapshotDiff({
      workspaceKey: wsKey,
      snapshot: snap1,
      activeProviderId: 'google-drive',
      queueOutboxOps: true,
    });
    expect(secondCommit.enqueuedOps).toHaveLength(0);

    // Remote SSE operation targeting the SAME record must NOT clobber pending un-acked local edit
    const appliedSameRecord = await store.applyRemoteOperation({
      workspaceKey: wsKey,
      module: 'contacts',
      recordId: 'cnt_1',
      opType: 'update',
      resultingRevision: 4,
      seqNo: 10,
      payload: {
        ...snap1.contacts[0],
        firstName: 'OlderRemoteValue',
      } as unknown as Record<string, unknown>,
    });
    expect(appliedSameRecord).toBe(false);

    const loadedLocal = await store.loadWorkspaceSnapshotFromSqlite(wsKey);
    expect(loadedLocal?.contacts[0]?.firstName).toBe('Offline');

    // Acknowledge the outbox op; subsequent remote updates apply cleanly
    await store.markOutboxOperationAcked({
      workspaceKey: wsKey,
      operationId: enqueuedOps[0]!.operationId,
      module: 'contacts',
      recordId: 'cnt_1',
      resultingRevision: 2,
      seqNo: 5,
    });
    expect(await store.getPendingOutboxOperations(wsKey)).toHaveLength(0);

    const appliedAfterAck = await store.applyRemoteOperation({
      workspaceKey: wsKey,
      module: 'contacts',
      recordId: 'cnt_1',
      opType: 'update',
      resultingRevision: 3,
      seqNo: 8,
      payload: {
        ...snap1.contacts[0],
        firstName: 'TeamUpdatedName',
      } as unknown as Record<string, unknown>,
    });
    expect(appliedAfterAck).toBe(true);
    const updatedSnap = await store.loadWorkspaceSnapshotFromSqlite(wsKey);
    expect(updatedSnap?.contacts[0]?.firstName).toBe('TeamUpdatedName');
  });

  it('safely migrates existing IndexedDB snapshot and pending outbox ops once into SQLite', async () => {
    const wsKey = buildPartitionKey('ws_migrate_1', 'uid_m');
    const cachedSnap = makeSnapshot('ws_migrate_1', 'MigratedContact');
    await saveCachedWorkspace({
      workspaceKey: wsKey,
      snapshot: cachedSnap,
      localRevision: 3,
      syncedRevision: 1,
      activeProviderId: 'google-drive',
      dirty: true,
      updatedAt: '2026-12-25T10:00:00.000Z',
    });
    await enqueueSyncOperation({
      id: 'legacy_idb_op_1',
      workspaceKey: wsKey,
      entityType: 'contact',
      operation: 'update',
      recordId: 'cnt_1',
      payload: { firstName: 'MigratedContact' },
    });

    const store = new SqliteWorkspaceStore();
    stores.push(store);
    const res = await store.migrateFromIndexedDbIfNeeded(wsKey);
    expect(res.migrated).toBe(true);
    expect(res.importedRecords).toBe(1);
    expect(res.importedOutboxOps).toBe(1);

    // Second call is idempotent
    const res2 = await store.migrateFromIndexedDbIfNeeded(wsKey);
    expect(res2.migrated).toBe(false);

    const pending = await store.getPendingOutboxOperations(wsKey);
    expect(pending.some((o) => o.operationId === 'legacy_idb_op_1')).toBe(true);
    const loaded = await store.loadWorkspaceSnapshotFromSqlite(wsKey);
    expect(loaded?.contacts[0]?.firstName).toBe('MigratedContact');
  });
});
