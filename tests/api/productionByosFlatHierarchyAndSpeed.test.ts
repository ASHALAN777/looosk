import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { gzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { runWithBoundedConcurrency } from '../../src/lib/boundedConcurrency.ts';
import {
  buildAttachmentRelativePath,
  isAttachmentRelativePathValid,
} from '../../src/lib/byosAttachmentPolicy.ts';
import type { ByosFileTransport } from '../../src/lib/byosPartitionEngine.ts';
import {
  ARCHIVE_CHECKSUMS_PATH,
  ARCHIVE_MANIFEST_PATH,
  ARCHIVE_SCHEMA_PATH,
  createCloudArchiveEngine,
  FULL_SNAPSHOT_CADENCE,
  LEGACY_ARCHIVE_MANIFEST_PATH,
  type CloudArchiveConnectionBroker,
} from '../../src/lib/cloudArchiveEngine.ts';
import {
  buildReadOnlyLegacyInventory,
  buildStage0ReadOnlyInventoryReport,
  executeVerifiedLegacyLocalMigration,
} from '../../src/lib/legacyLocalMigration.ts';
import {
  getPostgresMigrationStatus,
  runPostgresSyncMigrations,
} from '../../src/lib/postgresMigrations.ts';
import type { PostgresExecutor, PostgresQueryable } from '../../src/lib/postgresPool.ts';
import {
  createPostgresSyncHub,
  DEFAULT_MAX_DIRTY_AGE_MS,
} from '../../src/lib/postgresSyncHub.ts';
import { createFullServerCloudByosTransport } from '../../src/lib/serverByosBroker.ts';

function createPgliteExecutor(pglite: PGlite): PostgresExecutor {
  const wrapQueryable = (q: {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }>;
  }): PostgresQueryable => ({
    async query<T = Record<string, unknown>>(text: string, values?: unknown[]) {
      const res = await q.query(text, values);
      return {
        rows: (res.rows || []) as T[],
        rowCount: res.affectedRows ?? res.rows?.length ?? 0,
      };
    },
  });

  const base = wrapQueryable(pglite);
  return {
    backendKind: 'pglite',
    isConfigured: () => true,
    query: base.query,
    async transaction<T>(fn: (tx: PostgresQueryable) => Promise<T>): Promise<T> {
      return pglite.transaction(async (tx) => fn(wrapQueryable(tx)));
    },
    async withAdvisoryLock<T>(_lockKey: string, fn: () => Promise<T>) {
      return { acquired: true, result: await fn() };
    },
    async healthCheck() {
      return { ok: true, latencyMs: 1, error: undefined };
    },
    getStats() {
      return {
        configured: true,
        connected: true,
        backendKind: 'pglite' as const,
        totalCount: 1,
        idleCount: 1,
        waitingCount: 0,
        lastHealthCheckAt: null,
        lastError: null,
        configSummary: {
          configured: true,
          host: 'pglite-memory',
          port: null,
          database: 'memory',
          sanitizedUrl: 'pglite://memory',
          pool: {
            minConnections: 1,
            maxConnections: 1,
            idleTimeoutMs: 30_000,
            connectionTimeoutMs: 5_000,
            statementTimeoutMs: 15_000,
            queryTimeoutMs: 15_000,
            sslMode: 'disable' as const,
          },
        },
      };
    },
    async drain() {
      await pglite.close();
    },
  };
}

function createMemoryBrokerWithLatency(opts?: {
  latencyMs?: number;
  failPath?: string;
}) {
  const files = new Map<string, Uint8Array>();
  const uploadCalls: string[] = [];
  const downloadCalls: string[] = [];
  let currentInFlight = 0;
  let peakInFlight = 0;
  let apiCalls = 0;
  const delay = async () => {
    currentInFlight += 1;
    if (currentInFlight > peakInFlight) peakInFlight = currentInFlight;
    apiCalls += 1;
    if (opts?.latencyMs && opts.latencyMs > 0) {
      await new Promise((r) => setTimeout(r, opts.latencyMs));
    }
    currentInFlight -= 1;
  };

  const transport: ByosFileTransport = {
    providerId: 'google-drive',
    async listFiles(prefix?: string) {
      await delay();
      const out: Array<{ path: string; sizeBytes: number }> = [];
      for (const [k, v] of files.entries()) {
        if (!prefix || k.startsWith(prefix)) {
          out.push({ path: k, sizeBytes: v.byteLength });
        }
      }
      return out;
    },
    async readFile(relPath: string) {
      await delay();
      downloadCalls.push(relPath);
      const buf = files.get(relPath);
      if (!buf) return null;
      return { content: Buffer.from(buf).toString('utf8'), versionToken: 'v1' };
    },
    async writeFileConditional(relPath: string, content: string) {
      await delay();
      uploadCalls.push(relPath);
      if (opts?.failPath && relPath === opts.failPath) {
        throw new Error(`Simulated Drive upload failure on ${relPath}`);
      }
      files.set(relPath, new Uint8Array(Buffer.from(content, 'utf8')));
      return { versionToken: 'v1' };
    },
    async deleteFile(relPath: string) {
      await delay();
      files.delete(relPath);
    },
  };

  const cloudBroker: CloudArchiveConnectionBroker = {
    async resolveActiveCloudConnection() {
      return { provider: 'google-drive', transport };
    },
    async uploadBinaryBuffer(_t, relativePath, bytes) {
      await delay();
      uploadCalls.push(relativePath);
      if (opts?.failPath && relativePath === opts.failPath) {
        throw new Error(`Simulated Drive upload failure on ${relativePath}`);
      }
      files.set(relativePath, new Uint8Array(bytes));
      return { ok: true };
    },
    async downloadBinaryBuffer(_t, relativePath) {
      await delay();
      downloadCalls.push(relativePath);
      const buf = files.get(relativePath);
      return buf ? new Uint8Array(buf) : null;
    },
  };

  return {
    files,
    transport,
    cloudBroker,
    uploadCalls,
    downloadCalls,
    getStats: () => ({
      apiCalls,
      peakInFlight,
      uploadCount: uploadCalls.length,
      downloadCount: downloadCalls.length,
    }),
    resetStats: () => {
      apiCalls = 0;
      peakInFlight = 0;
      uploadCalls.length = 0;
      downloadCalls.length = 0;
    },
  };
}

function sha256(input: string | Uint8Array): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

describe('Strict Flat Two-Level Drive Hierarchy, PostgreSQL v2, Speed & Stage 0 Suite', () => {
  const cleanups: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('produces flat two-level attachment filenames and keeps legacy nested paths read-only valid', () => {
    const flatPath = buildAttachmentRelativePath({
      attachmentId: 'att_abc123',
      fileName: 'Contract Final.pdf',
      linkedEntityType: 'deal',
      linkedEntityId: 'deal_42',
    });
    expect(flatPath).toBe('attachment_deal_deal_42_att_abc123-Contract_Final.pdf');
    expect(flatPath.includes('/')).toBe(false);
    expect(isAttachmentRelativePathValid(flatPath)).toBe(true);

    // Legacy nested path remains valid strictly for read-only inventory / recovery
    expect(isAttachmentRelativePathValid('attachments/deal/deal_42/att_abc123-Contract.pdf')).toBe(true);
    expect(isAttachmentRelativePathValid('../escape.pdf')).toBe(false);
  });

  it('blocks creating nested folders beneath UID folders in strict two_level mode while permitting read-only legacy lookups', async () => {
    const folderCreates: string[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method || 'GET';
      if (method === 'POST' && url.includes('/drive/v3/files')) {
        const body = JSON.parse(String(init?.body || '{}'));
        folderCreates.push(body.name);
        return new Response(JSON.stringify({ id: `fld_${folderCreates.length}` }), { status: 200 });
      }
      if (url.includes('mimeType%3D%27application%2Fvnd.google-apps.folder%27')) {
        if (url.includes('Veylo%20CRM')) {
          return new Response(JSON.stringify({ files: [{ id: 'root_veylo' }] }), { status: 200 });
        }
        if (url.includes('uid_admin_1')) {
          return new Response(JSON.stringify({ files: [{ id: 'fld_admin_1' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    };

    const transport = createFullServerCloudByosTransport({
      provider: 'google-drive',
      accessToken: 'tok_test',
      workspaceId: 'ws_flat_guard',
      ownerUid: 'uid_admin_1',
      hierarchyMode: 'two_level',
      fetchImpl: mockFetch,
    });

    // Attempting to WRITE inside a nested subfolder must fail loudly with DRIVE_FOLDER_REPAIR_REQUIRED
    await expect(
      transport.writeFileConditional('uid_admin_1/archive/manifest.json', '{}')
    ).rejects.toThrow(/DRIVE_FOLDER_REPAIR_REQUIRED/);
    expect(folderCreates).toEqual([]);

    // Attempting a READ-ONLY lookup of legacy nested path must return null safely without creating folders
    const legacyRead = await transport.readFile('uid_admin_1/archive/manifest.json');
    expect(legacyRead).toBeNull();
    expect(folderCreates).toEqual([]);
  });

  it('applies PostgreSQL migration v2 idempotently and enforces 30-min max dirty-data age during continuous editing', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    cleanups.push(() => executor.drain());

    const firstMig = await runPostgresSyncMigrations(executor);
    expect(firstMig.currentVersion).toBe(8);
    expect(firstMig.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const secondMig = await runPostgresSyncMigrations(executor);
    expect(secondMig.appliedVersions).toEqual([]);
    const status = await getPostgresMigrationStatus(executor);
    expect(status.upToDate).toBe(true);

    let fakeNowMs = Date.parse('2026-12-27T10:00:00.000Z');
    const syncHub = createPostgresSyncHub(executor, {
      nowMs: () => fakeNowMs,
      archiveInactivityMs: 3 * 60_000, // 3-min idle
      maxDirtyAgeMs: DEFAULT_MAX_DIRTY_AGE_MS, // 30-min max dirty age
    });

    // Continuous editing every 2 minutes resets idle timer, but MUST cap archive_due_at at 10:30:00Z!
    for (let i = 0; i < 16; i++) {
      await syncHub.commitOperation({
        workspaceId: 'ws_dirty_cap',
        operationId: `op_${i}`,
        actorUid: 'uid_admin',
        module: 'contacts',
        recordId: 'cnt_1',
        opType: i === 0 ? 'create' : 'update',
        baseRevision: i,
        changedFields: ['firstName'],
        payload: { id: 'cnt_1', firstName: `Edit_${i}`, ownerId: 'uid_admin' },
      });
      if (i < 15) fakeNowMs += 2 * 60_000;
    }

    const state = await syncHub.getWorkspaceState('ws_dirty_cap');
    expect(state.dirtySinceAt).toBe('2026-12-27T10:00:00.000Z');
    expect(state.archiveDueAt).toBe('2026-12-27T10:30:00.000Z');

    // At 10:30:00Z workspace MUST be due even though last edit was just now!
    const dueIds = await syncHub.listWorkspacesDueForArchival(10);
    expect(dueIds).toContain('ws_dirty_cap');
  });

  it('uses flat filenames, bounded 4-way concurrency, incremental skips, full snapshot every 10th sync, and Manual Sync join', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    cleanups.push(() => executor.drain());
    await runPostgresSyncMigrations(executor);

    let fakeNowMs = Date.parse('2026-12-27T12:00:00.000Z');
    const syncHub = createPostgresSyncHub(executor, { nowMs: () => fakeNowMs });
    const broker = createMemoryBrokerWithLatency({ latencyMs: 12 });
    const engine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: broker.cloudBroker,
      nowMs: () => fakeNowMs,
      uploadConcurrency: 4,
      fullSnapshotCadence: FULL_SNAPSHOT_CADENCE,
    });

    // Seed 1 contact
    await syncHub.commitOperation({
      workspaceId: 'ws_speed',
      operationId: 'op_init',
      actorUid: 'uid_admin',
      module: 'contacts',
      recordId: 'cnt_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'cnt_1', firstName: 'Maya', ownerId: 'uid_admin' },
    });

    // Manual Sync #1 (immediate bypass of 3-min timer) + overlapping click joins instead of duplicating
    const [sync1a, sync1b] = await Promise.all([
      engine.archiveWorkspaceNow('ws_speed'),
      engine.archiveWorkspaceNow('ws_speed'),
    ]);
    expect(sync1a.archived).toBe(true);
    expect(sync1b.archived).toBe(true);
    expect(sync1a.joinedInFlight || sync1b.joinedInFlight).toBe(true);
    expect(sync1a.syncMode).toBe('full');
    expect(sync1a.concurrencyUsed).toBe(4);
    expect(sync1a.peakInFlightUploads).toBeLessThanOrEqual(4);
    expect(sync1a.peakInFlightVerifies).toBeLessThanOrEqual(4);
    expect(broker.files.has(ARCHIVE_MANIFEST_PATH)).toBe(true);
    expect(broker.files.has(ARCHIVE_SCHEMA_PATH)).toBe(true);
    expect(broker.files.has(ARCHIVE_CHECKSUMS_PATH)).toBe(true);
    // ZERO nested subfolders written!
    for (const key of broker.files.keys()) {
      expect(key.includes('/')).toBe(false);
    }

    // Sync #2..#10 (incremental): change ONLY contacts -> skips all unchanged modules!
    for (let s = 2; s <= 10; s++) {
      fakeNowMs += 10_000;
      await syncHub.commitOperation({
        workspaceId: 'ws_speed',
        operationId: `op_inc_${s}`,
        actorUid: 'uid_admin',
        module: 'contacts',
        recordId: 'cnt_1',
        opType: 'update',
        baseRevision: s - 1,
        changedFields: ['firstName'],
        payload: { id: 'cnt_1', firstName: `Maya_${s}`, ownerId: 'uid_admin' },
      });
      const res = await engine.archiveWorkspaceNow('ws_speed');
      expect(res.archived).toBe(true);
      expect(res.syncMode).toBe('incremental');
      expect((res.skippedUnchangedFiles || []).length).toBeGreaterThanOrEqual(10);
      expect(res.uploadedFiles).toContain('contacts_data.jsonl.gz');
      expect(res.uploadedFiles).not.toContain('deals_data.jsonl.gz');
    }

    // Sync #11 (verifiedSyncCount === 10 -> 10 % 10 === 0): automatic FULL snapshot!
    fakeNowMs += 10_000;
    await syncHub.commitOperation({
      workspaceId: 'ws_speed',
      operationId: 'op_full_11',
      actorUid: 'uid_admin',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_1', title: 'Renewal', ownerId: 'uid_admin' },
    });
    const sync11 = await engine.archiveWorkspaceNow('ws_speed');
    expect(sync11.archived).toBe(true);
    expect(sync11.syncMode).toBe('full');
    expect(sync11.uploadedFiles).toContain('deals_data.jsonl.gz');
    expect(sync11.uploadedFiles).toContain('contacts_data.jsonl.gz');
  });

  it('preserves PG data on partial upload failure and reports honest per-file results', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    cleanups.push(() => executor.drain());
    await runPostgresSyncMigrations(executor);

    const fakeNowMs = Date.parse('2026-12-27T12:00:00.000Z');
    const syncHub = createPostgresSyncHub(executor, { nowMs: () => fakeNowMs });
    await syncHub.commitOperation({
      workspaceId: 'ws_partial',
      operationId: 'op_1',
      actorUid: 'uid_admin',
      module: 'contacts',
      recordId: 'cnt_keep',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'cnt_keep', firstName: 'Keep', ownerId: 'uid_admin' },
    });

    const broker = createMemoryBrokerWithLatency({ failPath: 'deals_data.jsonl.gz' });
    const engine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: broker.cloudBroker,
      nowMs: () => fakeNowMs,
    });

    const res = await engine.archiveWorkspaceNow('ws_partial');
    expect(res.archived).toBe(false);
    expect(res.failedFiles?.some((f) => f.path === 'deals_data.jsonl.gz')).toBe(true);
    expect(res.uploadedFiles?.includes('contacts_data.jsonl.gz')).toBe(true);
    expect(broker.files.has(ARCHIVE_MANIFEST_PATH)).toBe(false);

    const summary = await syncHub.getWorkspaceStatusSummary('ws_partial');
    expect(summary.pendingTemporaryOpsCount).toBe(1);
    expect(summary.pendingTemporaryRecordsCount).toBe(1);
  });

  it('restores legacy nested archive/manifest.json strictly read-only without moving or deleting it', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    cleanups.push(() => executor.drain());
    await runPostgresSyncMigrations(executor);

    const syncHub = createPostgresSyncHub(executor);
    const broker = createMemoryBrokerWithLatency();

    const doc = {
      schemaVersion: 2,
      archiveId: 'arch_legacy',
      workspaceId: 'ws_legacy_ro',
      manifestVersion: 1,
      watermarkSeq: 2,
      createdAt: '2026-12-01T00:00:00.000Z',
      snapshot: {
        schemaVersion: 2,
        exportedAt: '2026-12-01T00:00:00.000Z',
        workspace: { id: 'ws_legacy_ro', name: 'Legacy Co', fileLinks: [] },
        companies: [],
        contacts: [{ id: 'cnt_leg', firstName: 'Old', ownerId: 'uid_admin' }],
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
      },
      customRoles: [],
      tombstones: [],
    };
    const gz = gzipSync(Buffer.from(JSON.stringify(doc), 'utf8'));
    const legacySnapPath = 'archive/snapshots/snapshot-v001.json.gz';
    broker.files.set(legacySnapPath, new Uint8Array(gz));
    const manifestNoSum = {
      schemaVersion: 2,
      app: 'Veylo CRM',
      archiveId: 'arch_legacy',
      workspaceId: 'ws_legacy_ro',
      provider: 'google-drive',
      manifestVersion: 1,
      watermarkSeq: 2,
      snapshotPath: legacySnapPath,
      checksumsPath: 'archive/metadata/checksums.json',
      schemaPath: 'archive/metadata/schema-version.json',
      modulePaths: {},
      counts: { totalActiveRecords: 1, tombstones: 0, modules: { contacts: 1 }, attachmentRefs: 0 },
      snapshotSha256: sha256(gz),
      checksumsSha256: sha256('{}'),
      createdAt: '2026-12-01T00:00:00.000Z',
      verifiedAt: '2026-12-01T00:00:00.000Z',
    };
    broker.files.set(
      LEGACY_ARCHIVE_MANIFEST_PATH,
      new Uint8Array(Buffer.from(JSON.stringify({ ...manifestNoSum, manifestChecksum: sha256(JSON.stringify(manifestNoSum)) }), 'utf8'))
    );

    const engine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker: broker.cloudBroker,
    });
    const restored = await engine.restoreWorkspaceForCaller({
      workspaceId: 'ws_legacy_ro',
      caller: { uid: 'uid_admin', role: 'company_admin' },
    });

    expect(restored.cloudError).toBeNull();
    expect(restored.snapshot?.contacts).toHaveLength(1);
    expect(restored.snapshot?.contacts[0]?.id).toBe('cnt_leg');
    // Legacy file untouched!
    expect(broker.files.has(LEGACY_ARCHIVE_MANIFEST_PATH)).toBe(true);
    expect(broker.files.has(legacySnapPath)).toBe(true);
  });

  it('produces accurate Stage 0 read-only mixed CRM + binary inventory and requires explicit confirmation before upload', async () => {
    const emptyInv = buildReadOnlyLegacyInventory({
      workspaceId: 'ws_s0',
      userUid: 'uid_staff',
      hasLocalSqliteDatabase: false,
      operations: [],
    });
    const emptyReport = buildStage0ReadOnlyInventoryReport({
      inventory: emptyInv,
      callerRole: 'company_staff',
      serverHeadsByKey: {},
      committedOperationIds: new Set(),
    });
    expect(emptyReport.requiresUserConfirmation).toBe(false);
    expect(emptyReport.summaryMessage).toBe('No pending legacy local items found.');

    const mixedInv = buildReadOnlyLegacyInventory({
      workspaceId: 'ws_s0',
      userUid: 'uid_staff',
      hasLocalSqliteDatabase: true,
      operations: [
        { operationId: 'op_c1', workspaceId: 'ws_s0', actorUid: 'uid_staff', entityType: 'contact', entityId: 'c1', operationType: 'create', baseRevision: 0, payload: {}, createdAtIso: '2026-12-27T00:00:00Z' },
        { operationId: 'op_c2', workspaceId: 'ws_s0', actorUid: 'uid_staff', entityType: 'contact', entityId: 'c2', operationType: 'create', baseRevision: 0, payload: {}, createdAtIso: '2026-12-27T00:00:00Z' },
        { operationId: 'op_b1', workspaceId: 'ws_s0', actorUid: 'uid_staff', entityType: 'attachment', entityId: 'att_1', itemKind: 'binary_attachment', operationType: 'create', baseRevision: 0, payload: {}, createdAtIso: '2026-12-27T00:00:00Z' },
        { operationId: 'op_dup', workspaceId: 'ws_s0', actorUid: 'uid_staff', entityType: 'deal', entityId: 'd1', operationType: 'update', baseRevision: 1, payload: {}, createdAtIso: '2026-12-27T00:00:00Z' },
        { operationId: 'op_conf', workspaceId: 'ws_s0', actorUid: 'uid_staff', entityType: 'deal', entityId: 'd2', operationType: 'update', baseRevision: 1, payload: {}, createdAtIso: '2026-12-27T00:00:00Z' },
      ],
    });
    const mixedReport = buildStage0ReadOnlyInventoryReport({
      inventory: mixedInv,
      callerRole: 'company_staff',
      serverHeadsByKey: {
        'deal::d2': { entityType: 'deal', entityId: 'd2', revision: 4, deleted: false, ownerUid: 'uid_staff' },
      },
      committedOperationIds: new Set(['op_dup']),
      authorizedMemberUids: new Set(['uid_staff']),
    });
    expect(mixedReport.eligibleCrmCount).toBe(2);
    expect(mixedReport.eligibleBinaryCount).toBe(1);
    expect(mixedReport.duplicateCount).toBe(1);
    expect(mixedReport.conflictCount).toBe(1);
    expect(mixedReport.requiresUserConfirmation).toBe(true);
    expect(mixedReport.readOnly).toBe(true);
    expect(mixedReport.localDataDeleted).toBe(false);
    expect(mixedReport.summaryMessage).toContain('2 CRM changes eligible');
    expect(mixedReport.summaryMessage).toContain('1 attachment awaiting Drive verification');
    expect(mixedReport.summaryMessage).toContain('1 duplicate already committed');
    expect(mixedReport.summaryMessage).toContain('1 item requires review');

    await expect(
      executeVerifiedLegacyLocalMigration({
        workspaceId: 'ws_s0',
        userUid: 'uid_staff',
        callerRole: 'company_staff',
        serverHeadsByKey: {},
        serverCommittedOperationIds: [],
        userConfirmedUpload: false,
        adapter: {
          readInventory: async () => mixedInv,
          loadCheckpoint: async () => null,
          saveCheckpoint: async () => {},
          retireLocalDatabaseAfterVerification: async () => {},
        },
        commitOperationToPostgres: async () => ({ ok: true, serverSeq: 1 }),
      })
    ).rejects.toThrow(/LEGACY_UPLOAD_CONFIRMATION_REQUIRED/);
  });

  it('benchmarks local/mocked upload & verify latency across payload sizes and batch counts (sequential vs 4-way)', async () => {
    const simulatedRttMs = 4;
    const sizes = [
      { label: '10KB', bytes: 10 * 1024 },
      { label: '100KB', bytes: 100 * 1024 },
      { label: '1MB', bytes: 1024 * 1024 },
      { label: '10MB', bytes: 10 * 1024 * 1024 },
    ];
    const results: Array<Record<string, unknown>> = [];

    for (const sz of sizes) {
      const durations: number[] = [];
      const payload = Buffer.alloc(sz.bytes, 65);
      for (let run = 0; run < 3; run++) {
        const t0 = performance.now();
        const prepStart = performance.now();
        const gz = gzipSync(payload);
        const checksum = sha256(gz);
        const prepMs = performance.now() - prepStart;
        await new Promise((r) => setTimeout(r, simulatedRttMs)); // simulated upload
        await new Promise((r) => setTimeout(r, simulatedRttMs)); // simulated read-back
        if (!checksum) throw new Error('bad');
        durations.push(performance.now() - t0 + (prepMs < 0 ? 0 : 0));
      }
      durations.sort((a, b) => a - b);
      results.push({
        case: sz.label,
        medianMs: percentile(durations, 50),
        p95Ms: percentile(durations, 95),
        apiCalls: 2,
      });
    }

    for (const batchSize of [10, 100]) {
      const items = Array.from({ length: batchSize }, (_, i) => i);
      const tSeq = performance.now();
      await runWithBoundedConcurrency(items, 1, async () => {
        await new Promise((r) => setTimeout(r, 2));
      });
      const seqMs = performance.now() - tSeq;

      const tPar = performance.now();
      const parRes = await runWithBoundedConcurrency(items, 4, async () => {
        await new Promise((r) => setTimeout(r, 2));
      });
      const parMs = performance.now() - tPar;
      expect(parRes.peakInFlight).toBeLessThanOrEqual(4);
      expect(parMs).toBeLessThan(seqMs);
      results.push({
        case: `batch_${batchSize}_small_files`,
        sequentialMs: Number(seqMs.toFixed(2)),
        parallel4WayMs: Number(parMs.toFixed(2)),
        speedupX: Number((seqMs / Math.max(0.01, parMs)).toFixed(2)),
        peakInFlight: parRes.peakInFlight,
      });
    }

    console.log('LOCAL_MOCKED_BENCHMARKS=' + JSON.stringify(results));
    expect(results.length).toBe(6);
  });
});
