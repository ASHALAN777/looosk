import { gunzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import type { ByosFileTransport, ByosWriteResult } from '../../src/lib/byosPartitionEngine';
import {
  createCloudArchiveEngine,
  type CloudArchiveConnectionBroker,
} from '../../src/lib/cloudArchiveEngine';
import type { CloudByosProviderId } from '../../src/lib/serverByosBroker';
import {
  PostgresConfigurationError,
  loadPostgresConfigFromEnv,
  parseDatabaseUrl,
  redactPostgresUrl,
} from '../../src/lib/postgresConfig';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations';
import { createPgliteExecutor } from '../../src/lib/postgresPool';
import {
  DEFAULT_ARCHIVE_INACTIVITY_MS,
  createPostgresSyncHub,
} from '../../src/lib/postgresSyncHub';

function createMemoryCloudBroker(options?: {
  provider?: CloudByosProviderId;
  corruptPathOnRead?: string;
  failWritePath?: string;
}) {
  const provider: CloudByosProviderId = options?.provider ?? 'google-drive';
  const files = new Map<string, Uint8Array>();

  const transport: ByosFileTransport = {
    providerId: provider,
    async listFiles(prefix = '') {
      const out = [];
      for (const [k, v] of files.entries()) {
        if (!prefix || k.startsWith(prefix)) {
          out.push({
            id: k,
            name: k.split('/').pop() || k,
            path: k,
            relativePath: k,
            size: v.byteLength,
          });
        }
      }
      return out;
    },
    async readFile(relativePath: string) {
      if (options?.corruptPathOnRead && relativePath === options.corruptPathOnRead) {
        return {
          content: '{"corrupted":true}',
          versionToken: 'v1',
        };
      }
      const bytes = files.get(relativePath);
      if (!bytes) return null;
      return {
        content: Buffer.from(bytes).toString('utf8'),
        versionToken: `v_${bytes.byteLength}`,
      };
    },
    async writeFileConditional(relativePath: string, content: string): Promise<ByosWriteResult> {
      if (options?.failWritePath && relativePath === options.failWritePath) {
        throw new Error('Simulated cloud write outage');
      }
      files.set(relativePath, new Uint8Array(Buffer.from(content, 'utf8')));
      return { versionToken: `v_${files.size}`, modifiedAt: new Date().toISOString() };
    },
    async deleteFile(relativePath: string) {
      files.delete(relativePath);
    },
  };

  const cloudBroker: CloudArchiveConnectionBroker = {
    async resolveActiveCloudConnection() {
      return { provider, transport };
    },
    async uploadBinaryBuffer(_tr, relativePath, bytes) {
      if (options?.failWritePath && relativePath === options.failWritePath) {
        throw new Error('Simulated cloud upload outage');
      }
      files.set(relativePath, new Uint8Array(bytes));
      return { relativePath, sizeBytes: bytes.byteLength };
    },
    async downloadBinaryBuffer(_tr, relativePath) {
      if (options?.corruptPathOnRead && relativePath === options.corruptPathOnRead) {
        return new Uint8Array(Buffer.from('corrupted-not-gzip', 'utf8'));
      }
      const b = files.get(relativePath);
      return b ? new Uint8Array(b) : null;
    },
  };

  return { provider, transport, files, cloudBroker };
}

describe('PostgreSQL environment configuration validation', () => {
  it('validates DATABASE_URL without hardcoding hosts and redacts secrets', () => {
    const parsed = parseDatabaseUrl(
      'postgresql://veylo_user:super_secret_pw@pg-eu.example.internal:5433/veylo_sync'
    );
    expect(parsed.configured).toBe(true);
    expect(parsed.host).toBe('pg-eu.example.internal');
    expect(parsed.port).toBe(5433);
    expect(parsed.database).toBe('veylo_sync');
    expect(redactPostgresUrl('postgresql://veylo_user:super_secret_pw@pg-eu.example.internal:5433/veylo_sync')).not.toContain('super_secret_pw');
    expect(redactPostgresUrl('postgresql://veylo_user:super_secret_pw@pg-eu.example.internal:5433/veylo_sync')).toContain('pg-eu.example.internal');

    expect(() =>
      loadPostgresConfigFromEnv({ DATABASE_URL: 'mysql://user:pw@localhost:3306/db' })
    ).toThrowError(PostgresConfigurationError);
    expect(() =>
      loadPostgresConfigFromEnv({ DATABASE_URL: 'postgresql://user@:5432/db' })
    ).toThrowError(PostgresConfigurationError);
  });
});

describe('PostgreSQL Sync Hub + 4-Hour Archival Engine (Real PGlite PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  it('runs idempotent forward migrations, deduplicates operations, auto-merges disjoint fields, and isolates workspaces', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    cleanups.push(() => executor.drain());

    const m1 = await runPostgresSyncMigrations(executor);
    expect(m1.appliedVersions).toContain(1);
    const m2 = await runPostgresSyncMigrations(executor);
    expect(m2.appliedVersions).toEqual([]);

    const syncHub = createPostgresSyncHub(executor);

    // 1. Initial create op
    const c1 = await syncHub.commitOperation({
      workspaceId: 'ws_alpha',
      operationId: 'op_create_1',
      actorUid: 'uid_admin',
      actorName: 'Admin',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'deal_1',
        title: 'Acme Expansion',
        value: 25000,
        stage: 'Discovery',
        ownerId: 'uid_admin',
      },
    });
    expect(c1.status).toBe('accepted');
    if (c1.status !== 'accepted') throw new Error('expected accepted');
    expect(c1.operation.seqNo).toBe(1);
    expect(c1.record.currentRevision).toBe(1);

    // Duplicate operationId / idempotencyKey returns deduplicated without new seq_no
    const dup = await syncHub.commitOperation({
      workspaceId: 'ws_alpha',
      operationId: 'op_create_1',
      actorUid: 'uid_admin',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'deal_1', title: 'Acme Expansion', value: 25000 },
    });
    expect(dup.status).toBe('duplicate');
    if (dup.status !== 'duplicate' && dup.status !== 'accepted') {
      throw new Error('expected duplicate');
    }
    expect(dup.operation.seqNo).toBe(1);

    // 2. Concurrent disjoint field edits (User A changes value; User B offline from rev 1 changes stage)
    const uA = await syncHub.commitOperation({
      workspaceId: 'ws_alpha',
      operationId: 'op_upd_val',
      actorUid: 'uid_rep_a',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'update',
      baseRevision: 1,
      changedFields: ['value'],
      payload: {
        id: 'deal_1',
        title: 'Acme Expansion',
        value: 42000,
        stage: 'Discovery',
        ownerId: 'uid_admin',
      },
    });
    expect(uA.status).toBe('accepted');

    const uBDisjoint = await syncHub.commitOperation({
      workspaceId: 'ws_alpha',
      operationId: 'op_upd_stage',
      actorUid: 'uid_rep_b',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'update',
      baseRevision: 1,
      changedFields: ['stage'],
      baseSnapshot: {
        id: 'deal_1',
        title: 'Acme Expansion',
        value: 25000,
        stage: 'Discovery',
        ownerId: 'uid_admin',
      },
      payload: {
        id: 'deal_1',
        title: 'Acme Expansion',
        value: 25000,
        stage: 'Proposal',
        ownerId: 'uid_admin',
      },
    });
    expect(uBDisjoint.status).toBe('accepted');
    if (uBDisjoint.status !== 'accepted') throw new Error('expected accepted');
    expect(uBDisjoint.record.data.value).toBe(42000);
    expect(uBDisjoint.record.data.stage).toBe('Proposal');

    // 3. Same-field conflict from stale revision 1 (editing value simultaneously)
    const conflictRes = await syncHub.commitOperation({
      workspaceId: 'ws_alpha',
      operationId: 'op_upd_conflict',
      actorUid: 'uid_rep_c',
      module: 'deals',
      recordId: 'deal_1',
      opType: 'update',
      baseRevision: 1,
      changedFields: ['value'],
      baseSnapshot: { value: 25000 },
      payload: { value: 99000 },
    });
    expect(conflictRes.status).toBe('conflict');
    if (conflictRes.status !== 'conflict') throw new Error('expected conflict');
    expect(conflictRes.conflict.conflictingFields).toContain('value');

    // 4. Tenant isolation check: ws_beta cannot see ws_alpha records or ops
    const betaOps = await syncHub.listOperationsSince('ws_beta', 0);
    expect(betaOps).toEqual([]);
  });

  it('enforces the 4-hour continuous inactivity timer, resets on writes, verifies complete Google Drive archive, and cleans PG only after manifest read-back', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    cleanups.push(() => executor.drain());
    await runPostgresSyncMigrations(executor);

    let fakeNowMs = Date.parse('2026-12-25T10:00:00.000Z');
    const fourHoursMs = 4 * 60 * 60 * 1000;
    const syncHub = createPostgresSyncHub(executor, {
      nowMs: () => fakeNowMs,
      archiveInactivityMs: fourHoursMs,
      maxDirtyAgeMs: fourHoursMs * 2,
    });
    expect(DEFAULT_ARCHIVE_INACTIVITY_MS).toBe(180_000);

    const { cloudBroker, files } = createMemoryCloudBroker({ provider: 'google-drive' });
    const archiveEngine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker,
      nowMs: () => fakeNowMs,
    });

    // Write 1 at 10:00 -> due at 14:00
    await syncHub.commitOperation({
      workspaceId: 'ws_4h',
      operationId: 'op_1',
      actorUid: 'uid_admin',
      module: 'contacts',
      recordId: 'cnt_1',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'cnt_1',
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@analytical.io',
        companyId: 'cmp_1',
        ownerId: 'uid_admin',
      },
    });
    await syncHub.commitOperation({
      workspaceId: 'ws_4h',
      operationId: 'op_2',
      actorUid: 'uid_admin',
      module: 'companies',
      recordId: 'cmp_1',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'cmp_1',
        name: 'Analytical Engines',
        ownerId: 'uid_admin',
      },
    });
    await syncHub.commitOperation({
      workspaceId: 'ws_4h',
      operationId: 'op_3',
      actorUid: 'uid_admin',
      module: 'workspace',
      recordId: 'settings',
      opType: 'settings_update',
      baseRevision: 0,
      payload: {
        name: 'Analytical Workspace',
        currency: 'GBP',
        fileLinks: [
          {
            id: 'att_1',
            name: 'contract.pdf',
            provider: 'google-drive',
            externalId: 'gd_1',
            linkedEntityType: 'company',
            linkedEntityId: 'cmp_1',
          },
        ],
      },
    });

    // 60 seconds later: MUST NOT archive!
    fakeNowMs += 60_000;
    let due = await archiveEngine.runDueArchivalCycle();
    expect(due).toHaveLength(0);

    // 3h50m later (13:50): still NOT 4 hours!
    fakeNowMs += 3 * 3600_000 + 49 * 60_000;
    due = await archiveEngine.runDueArchivalCycle();
    expect(due).toHaveLength(0);

    // New accepted CRM change at 13:50 RESETS the 4-hour inactivity window -> due at 17:50!
    await syncHub.commitOperation({
      workspaceId: 'ws_4h',
      operationId: 'op_4',
      actorUid: 'uid_admin',
      module: 'deals',
      recordId: 'deal_9',
      opType: 'create',
      baseRevision: 0,
      payload: {
        id: 'deal_9',
        title: 'Engine Contract',
        companyId: 'cmp_1',
        contactId: 'cnt_1',
        value: 80000,
        ownerId: 'uid_admin',
      },
    });

    // At 14:15 (past original 14:00, but only 25m after 13:50 reset): MUST NOT archive!
    fakeNowMs = Date.parse('2026-12-25T14:15:00.000Z');
    due = await archiveEngine.runDueArchivalCycle();
    expect(due).toHaveLength(0);

    // At 17:50:00 (4 continuous hours without accepted writes): archives COMPLETE dataset!
    fakeNowMs = Date.parse('2026-12-25T17:50:00.000Z');
    due = await archiveEngine.runDueArchivalCycle();
    expect(due).toHaveLength(1);
    expect(due[0]?.result.archived).toBe(true);
    expect(due[0]?.result.provider).toBe('google-drive');
    expect(due[0]?.result.watermarkSeq).toBe(4);
    expect(due[0]?.result.deletedOpsCount).toBe(4);

    // Verify complete gzipped snapshot + manifest in flat two-level cloud store
    const manifestRaw = files.get('crm_manifest.json');
    expect(manifestRaw).toBeTruthy();
    const manifest = JSON.parse(Buffer.from(manifestRaw!).toString('utf8'));
    expect(manifest.watermarkSeq).toBe(4);
    expect(manifest.provider).toBe('google-drive');
    expect(manifest.counts.modules.contacts).toBe(1);
    expect(manifest.counts.modules.companies).toBe(1);
    expect(manifest.counts.modules.deals).toBe(1);
    expect(manifest.counts.attachmentRefs).toBe(1);

    const gzSnapshot = files.get(manifest.snapshotPath);
    expect(gzSnapshot).toBeTruthy();
    const fullDoc = JSON.parse(gunzipSync(gzSnapshot!).toString('utf8'));
    expect(fullDoc.snapshot.workspace.name).toBe('Analytical Workspace');
    expect(fullDoc.snapshot.workspace.fileLinks).toHaveLength(1);
    expect(fullDoc.snapshot.deals[0].companyId).toBe('cmp_1');

    // Temporary PG payload cleaned after verified manifest read-back, while checkpoint preserved!
    const statusAfter = await syncHub.getWorkspaceStatusSummary('ws_4h');
    expect(statusAfter.pendingTemporaryOpsCount).toBe(0);
    expect(statusAfter.pendingTemporaryRecordsCount).toBe(0);
    expect(statusAfter.state.lastVerifiedSeqWatermark).toBe(4);
    expect(statusAfter.state.lastAcceptedSeqNo).toBe(4);

    // Newer edit arrives after verified archive (seq 5), plus user returns -> restores snapshot + reconciles seq 5!
    fakeNowMs += 5 * 60_000;
    await syncHub.commitOperation({
      workspaceId: 'ws_4h',
      operationId: 'op_5_newer',
      actorUid: 'uid_admin',
      module: 'deals',
      recordId: 'deal_9',
      opType: 'update',
      baseRevision: 1,
      changedFields: ['stage'],
      payload: {
        id: 'deal_9',
        title: 'Engine Contract',
        companyId: 'cmp_1',
        contactId: 'cnt_1',
        value: 80000,
        stage: 'Won',
        ownerId: 'uid_admin',
      },
    });

    const restored = await archiveEngine.restoreWorkspaceForCaller({
      workspaceId: 'ws_4h',
      caller: { uid: 'uid_admin', role: 'company_admin', isMaster: false },
    });
    expect(restored.mode).toBe('full_reconcile');
    expect(restored.snapshot?.contacts).toHaveLength(1);
    expect(restored.snapshot?.deals[0]?.stage).toBe('Won'); // Reconciled newer PG edit onto verified archive!
  });

  it('preserves temporary PostgreSQL data intact if cloud read-back verification fails', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    cleanups.push(() => executor.drain());
    await runPostgresSyncMigrations(executor);

    const fakeNowMs = Date.parse('2026-12-25T10:00:00.000Z');
    const syncHub = createPostgresSyncHub(executor, { nowMs: () => fakeNowMs });
    await syncHub.commitOperation({
      workspaceId: 'ws_corrupt',
      operationId: 'op_1',
      actorUid: 'uid_admin',
      module: 'contacts',
      recordId: 'cnt_safe',
      opType: 'create',
      baseRevision: 0,
      payload: { id: 'cnt_safe', firstName: 'Safe', lastName: 'User', ownerId: 'uid_admin' },
    });

    const { cloudBroker, files } = createMemoryCloudBroker({
      provider: 'google-drive',
      corruptPathOnRead: 'crm_snapshot_v001.json.gz',
    });
    const archiveEngine = createCloudArchiveEngine({
      executor,
      syncHub,
      cloudBroker,
      nowMs: () => fakeNowMs,
    });

    const res = await archiveEngine.archiveWorkspaceNow('ws_corrupt');
    expect(res.archived).toBe(false);
    expect(res.errorCode).toBe('corrupted');

    // Manifest was NOT published and temporary PG rows remain completely intact!
    expect(files.get('crm_manifest.json')).toBeUndefined();
    const summary = await syncHub.getWorkspaceStatusSummary('ws_corrupt');
    expect(summary.pendingTemporaryOpsCount).toBe(1);
    expect(summary.pendingTemporaryRecordsCount).toBe(1);
    expect(summary.state.archivalStatus).toBe('error');
  });
});
