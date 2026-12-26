import { afterAll, describe, expect, it } from 'vitest';
import { loadPostgresConfigFromEnv } from '../../src/lib/postgresConfig';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations';
import { createPgPoolExecutor, type PostgresExecutor } from '../../src/lib/postgresPool';
import { createPostgresSyncHub } from '../../src/lib/postgresSyncHub';

/**
 * Real pg.Pool integration test against an external PostgreSQL server
 * configured strictly via process.env.DATABASE_URL (e.g. docker-compose.postgres.yml).
 *
 * When running inside an isolated sandbox without a live PostgreSQL instance,
 * tests clearly log and skip rather than falsely reporting external DB coverage.
 */
describe('PostgreSQL DATABASE_URL Integration Suite (pg.Pool)', () => {
  let executor: PostgresExecutor | null = null;

  afterAll(async () => {
    if (executor) {
      await executor.drain();
    }
  });

  it('connects with bounded pooling, runs parameterized migrations, and handles concurrent commits when DATABASE_URL is reachable', async (ctx) => {
    const cfg = loadPostgresConfigFromEnv(process.env);
    if (!cfg.configured) {
      console.info('[postgresDatabaseUrl.integration.test] Skipping live pg.Pool check: DATABASE_URL is not set.');
      ctx.skip();
      return;
    }

    const poolExec = createPgPoolExecutor(cfg);
    executor = poolExec;

    const health = await poolExec.healthCheck(2500);
    if (!health.ok) {
      console.info(
        `[postgresDatabaseUrl.integration.test] Skipping live pg.Pool check (${health.error || 'PostgreSQL unreachable'}). Start docker-compose.postgres.yml to run.`
      );
      await poolExec.drain();
      executor = null;
      ctx.skip();
      return;
    }

    await runPostgresSyncMigrations(poolExec);
    const hub = createPostgresSyncHub(poolExec);
    const wsId = `ws_pg_live_${Date.now()}`;

    const [r1, r2] = await Promise.all([
      hub.commitOperation({
        workspaceId: wsId,
        operationId: `op_pg_1_${Date.now()}`,
        actorUid: 'uid_test',
        module: 'contacts',
        recordId: 'cnt_pg_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cnt_pg_1', firstName: 'Grace', lastName: 'Hopper', ownerId: 'uid_test' },
      }),
      hub.commitOperation({
        workspaceId: wsId,
        operationId: `op_pg_2_${Date.now()}`,
        actorUid: 'uid_test',
        module: 'companies',
        recordId: 'cmp_pg_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'cmp_pg_1', name: 'COBOL Systems', ownerId: 'uid_test' },
      }),
    ]);

    expect(r1.status).toBe('accepted');
    expect(r2.status).toBe('accepted');
    expect(poolExec.getStats().connected).toBe(true);
    expect(poolExec.getStats().configSummary.pool.maxConnections).toBe(cfg.pool.maxConnections);
  });
});
