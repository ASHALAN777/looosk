import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import {
  createDriveFolderRegistry,
  createInMemoryFolderRegistryBackend,
  DriveFolderRepairError,
} from '../../src/lib/driveFolderRegistry';
import {
  parseDatabaseUrl,
  PostgresConfigurationError,
} from '../../src/lib/postgresConfig';
import {
  getPostgresMigrationStatus,
  REQUIRED_SYNC_TABLES,
  runPostgresSyncMigrations,
} from '../../src/lib/postgresMigrations';
import { createPgliteExecutor } from '../../src/lib/postgresPool';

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

function createFakeDriveFetch(initial: FakeDriveNode[] = []) {
  const nodes = new Map<string, FakeDriveNode>();
  for (const n of initial) nodes.set(n.id, { ...n });
  let nextSeq = 1;
  let createFolderCalls = 0;
  let searchCalls = 0;
  let deleteCalls = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method || 'GET').toUpperCase();

    if (method === 'DELETE') {
      deleteCalls += 1;
      return new Response(null, { status: 204 });
    }

    if (method === 'POST' && url.pathname === '/drive/v3/files') {
      const body = JSON.parse(String(init?.body || '{}')) as {
        name: string;
        mimeType: string;
        parents?: string[];
      };
      createFolderCalls += 1;
      const id = `drv_created_${nextSeq++}`;
      const node: FakeDriveNode = {
        id,
        name: body.name,
        mimeType: body.mimeType,
        parents: body.parents || [],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: new Date().toISOString(),
      };
      nodes.set(id, node);
      return new Response(JSON.stringify(node), { status: 200 });
    }

    if (method === 'GET' && url.pathname === '/drive/v3/files') {
      searchCalls += 1;
      const q = url.searchParams.get('q') || '';
      const nameMatch = q.match(/name='([^']+)'/);
      const parentMatch = q.match(/'([^']+)' in parents/);
      const onlyFolders = q.includes("mimeType='application/vnd.google-apps.folder'");
      const filtered = Array.from(nodes.values()).filter((n) => {
        if (q.includes('trashed=false') && n.trashed) return false;
        if (nameMatch && n.name !== nameMatch[1]) return false;
        if (parentMatch && !n.parents.includes(parentMatch[1]!)) return false;
        if (onlyFolders && n.mimeType !== 'application/vnd.google-apps.folder') return false;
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
            modifiedTime: f.createdTime,
            owners: [{ emailAddress: f.ownerEmail, me: f.ownerEmail === 'admin@veylo.test' }],
          })),
        }),
        { status: 200 }
      );
    }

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
          owners: [{ emailAddress: node.ownerEmail, me: node.ownerEmail === 'admin@veylo.test' }],
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({ error: 'Unexpected fake Drive request' }), { status: 500 });
  };

  return {
    fetchImpl,
    nodes,
    getStats: () => ({ createFolderCalls, searchCalls, deleteCalls }),
  };
}

describe('PostgreSQL URL-encoded special character passwords & migration status', () => {
  it('parses URL-encoded passwords with special characters and rejects malformed encoding', () => {
    const encodedUrl =
      'postgresql://veylo_admin:p%40ss%23w%3Ard%2F100%25!%24@db.example.supabase.co:5432/postgres';
    const parsed = parseDatabaseUrl(encodedUrl);
    expect(parsed.configured).toBe(true);
    expect(parsed.user).toBe('veylo_admin');
    expect(parsed.host).toBe('db.example.supabase.co');
    expect(parsed.port).toBe(5432);
    expect(parsed.database).toBe('postgres');
    expect(parsed.pool.sslMode).toBe('require');
    expect(parsed.sanitizedUrl).not.toContain('p%40ss');
    expect(parsed.sanitizedUrl).not.toContain('p@ss');

    expect(() =>
      parseDatabaseUrl('postgresql://veylo_admin:bad%ZZpass@localhost:5432/postgres')
    ).toThrowError(PostgresConfigurationError);
  });

  it('verifies real PGlite migrations and exposes /api/health/database without leaking credentials', async () => {
    const pglite = new PGlite();
    const executor = createPgliteExecutor(pglite);
    try {
      const before = await getPostgresMigrationStatus(executor);
      expect(before.upToDate).toBe(false);
      expect(before.missingTables.length).toBe(REQUIRED_SYNC_TABLES.length);

      await runPostgresSyncMigrations(executor);
      const after = await getPostgresMigrationStatus(executor);
      expect(after.upToDate).toBe(true);
      expect(after.missingTables).toEqual([]);
      expect(after.currentVersion).toBe(after.latestExpectedVersion);
      expect(after.currentVersion).toBe(8);
      expect(after.appliedVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      const app = await createApp({
        enableVite: false,
        postgresExecutor: executor,
        startArchiveScheduler: false,
      });
      const res = await request(app).get('/api/health/database');
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.connected).toBe(true);
      expect(res.body.migrations.upToDate).toBe(true);
      expect(res.body.migrations.requiredTablesPresent).toBe(true);
      expect(JSON.stringify(res.body)).not.toContain('password');
      expect(JSON.stringify(res.body)).not.toContain('DATABASE_URL');

      const unconfiguredApp = await createApp({
        enableVite: false,
        postgresExecutor: null,
        startArchiveScheduler: false,
      });
      const res503 = await request(unconfiguredApp).get('/api/health/database');
      expect(res503.status).toBe(503);
      expect(res503.body.ok).toBe(false);
      expect(res503.body.errorCode).toBe('POSTGRES_UNCONFIGURED');
    } finally {
      await executor.drain();
    }
  });
});

describe('Google Drive canonical folder ID registry, locking & duplicate inspection', () => {
  it('persists canonical folder ID, prevents concurrent duplicate creation, and reuses ID without name searches', async () => {
    const drive = createFakeDriveFetch();
    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });

    const ids = await Promise.all(
      Array.from({ length: 8 }, () =>
        registry.resolveOrCreateCanonicalFolder({
          workspaceId: 'ws_alpha',
          nodeKey: 'root',
          folderName: 'Veylo CRM',
          driveAccountEmail: 'admin@veylo.test',
          fetchImpl: drive.fetchImpl,
          accessToken: 'tok',
        })
      )
    );

    expect(new Set(ids).size).toBe(1);
    expect(drive.getStats().createFolderCalls).toBe(1);
    const searchesAfterCreate = drive.getStats().searchCalls;

    // Subsequent resolution verifies by stored ID directly (zero new name searches!)
    const reused = await registry.resolveOrCreateCanonicalFolder({
      workspaceId: 'ws_alpha',
      nodeKey: 'root',
      folderName: 'Veylo CRM',
      driveAccountEmail: 'admin@veylo.test',
      fetchImpl: drive.fetchImpl,
      accessToken: 'tok',
    });
    expect(reused).toBe(ids[0]);
    expect(drive.getStats().searchCalls).toBe(searchesAfterCreate);
  });

  it('enters repair_required state when stored folder ID is trashed or belongs to wrong account instead of silently replacing it', async () => {
    const drive = createFakeDriveFetch([
      {
        id: 'drv_root_1',
        name: 'Veylo CRM',
        mimeType: 'application/vnd.google-apps.folder',
        parents: [],
        trashed: true,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-01-01T00:00:00Z',
      },
    ]);
    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });
    await registry.saveRecord({
      ...(await registry.getRecord('ws_repair')),
      rootFolderId: 'drv_root_1',
      driveAccountEmail: 'admin@veylo.test',
    });

    await expect(
      registry.resolveOrCreateCanonicalFolder({
        workspaceId: 'ws_repair',
        nodeKey: 'root',
        folderName: 'Veylo CRM',
        driveAccountEmail: 'admin@veylo.test',
        fetchImpl: drive.fetchImpl,
        accessToken: 'tok',
      })
    ).rejects.toThrowError(DriveFolderRepairError);

    expect(drive.getStats().createFolderCalls).toBe(0);
    const after = await registry.getRecord('ws_repair');
    expect(after.status).toBe('repair_required');
  });

  it('detects duplicate Veylo CRM folders without deleting or creating another, inspects manifests, and recommends latest valid folder ID', async () => {
    const drive = createFakeDriveFetch([
      {
        id: 'drv_dup_old',
        name: 'Veylo CRM',
        mimeType: 'application/vnd.google-apps.folder',
        parents: [],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-01-01T00:00:00Z',
      },
      {
        id: 'drv_dup_new',
        name: 'Veylo CRM',
        mimeType: 'application/vnd.google-apps.folder',
        parents: [],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-06-01T00:00:00Z',
      },
      {
        id: 'ws_dir_old',
        name: 'ws_co',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['drv_dup_old'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-01-01T00:00:00Z',
      },
      {
        id: 'arch_old',
        name: 'archive',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['ws_dir_old'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-01-01T00:00:00Z',
      },
      {
        id: 'manifest_old',
        name: 'manifest.json',
        mimeType: 'application/json',
        parents: ['arch_old'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-01-01T00:00:00Z',
        content: JSON.stringify({
          manifestVersion: 1,
          watermarkSeq: 12,
          verifiedAt: '2026-01-02T00:00:00Z',
          counts: { totalActiveRecords: 5 },
        }),
      },
      {
        id: 'ws_dir_new',
        name: 'ws_co',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['drv_dup_new'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-06-01T00:00:00Z',
      },
      {
        id: 'arch_new',
        name: 'archive',
        mimeType: 'application/vnd.google-apps.folder',
        parents: ['ws_dir_new'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-06-01T00:00:00Z',
      },
      {
        id: 'manifest_new',
        name: 'manifest.json',
        mimeType: 'application/json',
        parents: ['arch_new'],
        trashed: false,
        ownerEmail: 'admin@veylo.test',
        createdTime: '2026-06-01T00:00:00Z',
        content: JSON.stringify({
          manifestVersion: 4,
          watermarkSeq: 88,
          verifiedAt: '2026-06-10T00:00:00Z',
          counts: { totalActiveRecords: 42 },
        }),
      },
    ]);

    const registry = createDriveFolderRegistry({
      backend: createInMemoryFolderRegistryBackend(),
    });

    await expect(
      registry.resolveOrCreateCanonicalFolder({
        workspaceId: 'ws_co',
        nodeKey: 'root',
        folderName: 'Veylo CRM',
        driveAccountEmail: 'admin@veylo.test',
        fetchImpl: drive.fetchImpl,
        accessToken: 'tok',
      })
    ).rejects.toMatchObject({ code: 'DUPLICATE_DRIVE_FOLDERS_DETECTED' });

    const report = await registry.inspectDuplicateRootFolders({
      workspaceId: 'ws_co',
      rootFolderName: 'Veylo CRM',
      fetchImpl: drive.fetchImpl,
      accessToken: 'tok',
    });

    expect(report.hasDuplicates).toBe(true);
    expect(report.duplicateCount).toBe(2);
    expect(report.recommendedCanonicalFolderId).toBe('drv_dup_new');
    expect(report.requiresApprovalForCleanup).toBe(true);
    expect(drive.getStats().deleteCalls).toBe(0);
    expect(drive.getStats().createFolderCalls).toBe(0);

    // Explicit admin bind resolves repair state
    const bound = await registry.bindCanonicalRootFolderId({
      workspaceId: 'ws_co',
      rootFolderId: 'drv_dup_new',
      driveAccountEmail: 'admin@veylo.test',
      fetchImpl: drive.fetchImpl,
      accessToken: 'tok',
    });
    expect(bound.rootFolderId).toBe('drv_dup_new');
    expect(bound.status).toBe('healthy');
  });
});
