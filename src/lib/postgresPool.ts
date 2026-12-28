import crypto from 'node:crypto';
import pg from 'pg';
import type { ParsedPostgresConfig, SanitizedPostgresConfigSummary } from './postgresConfig.ts';
import {
  getSanitizedPostgresSummary,
  isSupabasePostgresHost,
  PostgresConfigurationError,
  stripSslModeFromConnectionString,
} from './postgresConfig.ts';
import { redactSecretsForLog } from './sanitization.ts';

const { Pool } = pg;

export interface SqlQueryResult<Row extends Record<string, unknown> = Record<string, unknown>> {
  rows: Row[];
  rowCount: number;
}

export interface PostgresQueryable {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[]
  ): Promise<SqlQueryResult<Row>>;
}

export interface PostgresPoolHealthStats {
  configured: boolean;
  connected: boolean;
  backendKind: 'pg' | 'pglite' | 'unconfigured';
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  lastError: string | null;
  lastHealthCheckAt: string | null;
  configSummary: SanitizedPostgresConfigSummary;
}

export interface PostgresExecutor extends PostgresQueryable {
  readonly backendKind: 'pg' | 'pglite';
  isConfigured(): boolean;
  transaction<T>(fn: (tx: PostgresQueryable) => Promise<T>): Promise<T>;
  withAdvisoryLock<T>(
    lockKey: string,
    fn: () => Promise<T>
  ): Promise<{ acquired: boolean; result?: T }>;
  healthCheck(timeoutMs?: number): Promise<{ ok: boolean; latencyMs: number; error?: string }>;
  getStats(): PostgresPoolHealthStats;
  drain(): Promise<void>;
}

export type PostgresUnavailableCode =
  | 'POSTGRES_UNAVAILABLE'
  | 'POSTGRES_SSL_ERROR'
  | 'POSTGRES_AUTH_OR_DB_ERROR'
  | 'POSTGRES_SCHEMA_MISSING';

export class PostgresUnavailableError extends Error {
  readonly status = 503;
  readonly code: PostgresUnavailableCode;

  constructor(
    message = 'Temporary PostgreSQL sync database is currently unavailable.',
    code: PostgresUnavailableCode = 'POSTGRES_UNAVAILABLE'
  ) {
    super(message);
    this.name = 'PostgresUnavailableError';
    this.code = code;
  }
}

export function hashAdvisoryLockKey(lockKey: string): { keyHigh: number; keyLow: number } {
  const digest = crypto.createHash('sha256').update(lockKey).digest();
  // Two signed 32-bit integers for pg_try_advisory_lock(int4, int4)
  return {
    keyHigh: digest.readInt32BE(0),
    keyLow: digest.readInt32BE(4),
  };
}

export function buildSslOption(
  config: ParsedPostgresConfig
): false | { rejectUnauthorized: boolean; ca?: string } {
  if (config.sslCaCert) {
    return {
      ca: config.sslCaCert,
      rejectUnauthorized: true,
    };
  }
  if (isSupabasePostgresHost(config.host)) {
    throw new PostgresConfigurationError(
      'Missing SUPABASE_CA_CERT_BASE64 environment variable required for verified TLS connections to Supabase PostgreSQL.'
    );
  }
  if (config.pool.sslMode === 'disable') return false;
  if (config.pool.sslMode === 'no-verify') return { rejectUnauthorized: false };
  return { rejectUnauthorized: true };
}

export function classifyPostgresError(err: unknown): {
  code: PostgresUnavailableCode;
  message: string;
} | null {
  if (!err || typeof err !== 'object') return null;
  const errCode = typeof (err as { code?: unknown }).code === 'string'
    ? String((err as { code?: unknown }).code)
    : '';
  const rawMsg = err instanceof Error ? err.message : String(err);
  const safeMsg = redactSecretsForLog(rawMsg);
  const lower = rawMsg.toLowerCase();

  if (
    [
      'SELF_SIGNED_CERT_IN_CHAIN',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'CERT_HAS_EXPIRED',
    ].includes(errCode) ||
    lower.includes('self-signed certificate') ||
    lower.includes('unable to verify the first certificate') ||
    lower.includes('server does not support ssl') ||
    lower.includes('ssl/tls required') ||
    lower.includes('ssl connection is required') ||
    (lower.includes('no pg_hba.conf entry') && lower.includes('ssl'))
  ) {
    return {
      code: 'POSTGRES_SSL_ERROR',
      message: `PostgreSQL TLS/SSL handshake failed (${safeMsg}). Verify SUPABASE_CA_CERT_BASE64 contains the valid Base64-encoded CA PEM certificate for your database host.`,
    };
  }

  if (['42P01', '42703'].includes(errCode)) {
    return {
      code: 'POSTGRES_SCHEMA_MISSING',
      message: `PostgreSQL sync schema is incomplete (${safeMsg}). Ensure sync migrations run successfully against DATABASE_URL.`,
    };
  }

  if (['28P01', '28000', '3D000', '42501'].includes(errCode)) {
    return {
      code: 'POSTGRES_AUTH_OR_DB_ERROR',
      message: `PostgreSQL authentication or database configuration failed (${safeMsg}). Verify credentials, database name, and role permissions in DATABASE_URL.`,
    };
  }

  if (
    [
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'EPIPE',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ENETUNREACH',
      'EHOSTUNREACH',
      'EADDRNOTAVAIL',
      '57P01', // admin_shutdown
      '57P02', // crash_shutdown
      '57P03', // cannot_connect_now
      '08000', // connection_exception
      '08001', // sqlclient_unable_to_establish_sqlconnection
      '08003', // connection_does_not_exist
      '08004', // sqlserver_rejected_establishment_of_sqlconnection
      '08006', // connection_failure
      '40001', // serialization_failure
    ].includes(errCode) ||
    lower.includes('connection terminated') ||
    lower.includes('timeout exceeded when trying to connect') ||
    lower.includes('connect econnrefused') ||
    lower.includes('client has encountered a connection error') ||
    lower.includes('connection error') ||
    lower.includes('socket closed') ||
    lower.includes('failed to connect') ||
    lower.includes('could not connect') ||
    lower.includes('cannot connect') ||
    lower.includes('temporary failure in name resolution') ||
    lower.includes('getaddrinfo') ||
    lower.includes('enetunreach') ||
    lower.includes('ehostunreach') ||
    lower.includes('eaddrnotavail') ||
    lower.includes('terminating connection') ||
    lower.includes('no pg_hba.conf entry')
  ) {
    const isUnreachableIpv6 =
      (errCode === 'ENETUNREACH' || lower.includes('enetunreach')) &&
      (lower.includes('supabase') || lower.includes(':::0') || /[0-9a-f]{1,4}:[0-9a-f]{0,4}:/i.test(safeMsg));
    const hint = isUnreachableIpv6
      ? ' This host appears to require outbound IPv6 routing which is unavailable here; switch DATABASE_URL to an IPv4-compatible URI (for Supabase, use the Session Pooler host on port 5432).'
      : '';
    return {
      code: 'POSTGRES_UNAVAILABLE',
      message: `PostgreSQL connection unavailable (${safeMsg}).${hint} Your changes remain safely queued on this device.`,
    };
  }

  return null;
}

export function isTransientPostgresError(err: unknown): boolean {
  return classifyPostgresError(err) !== null;
}

export function createPgPoolExecutor(config: ParsedPostgresConfig): PostgresExecutor {
  if (!config.configured) {
    throw new Error('Cannot create PostgreSQL pool without a configured DATABASE_URL.');
  }

  let closed = false;
  let lastError: string | null = null;
  let lastHealthCheckAt: string | null = null;
  let lastConnected = false;

  const pool = new Pool({
    connectionString: stripSslModeFromConnectionString(config.connectionString),
    min: config.pool.minConnections,
    max: config.pool.maxConnections,
    idleTimeoutMillis: config.pool.idleTimeoutMs,
    connectionTimeoutMillis: config.pool.connectionTimeoutMs,
    statement_timeout: config.pool.statementTimeoutMs,
    query_timeout: config.pool.queryTimeoutMs,
    ssl: buildSslOption(config),
    allowExitOnIdle: true,
  });

  pool.on('error', (err) => {
    lastConnected = false;
    lastError = redactSecretsForLog(err instanceof Error ? err.message : String(err));
    if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
      console.warn('[postgres-pool] Idle client error:', lastError);
    }
  });

  const wrapQueryError = (err: unknown): never => {
    const classified = classifyPostgresError(err);
    if (classified) {
      lastConnected = false;
      lastError = classified.message;
      throw new PostgresUnavailableError(classified.message, classified.code);
    }
    throw err;
  };

  return {
    backendKind: 'pg',
    isConfigured() {
      return !closed;
    },
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = []
    ): Promise<SqlQueryResult<Row>> {
      if (closed) {
        throw new PostgresUnavailableError('PostgreSQL pool is shutting down.');
      }
      try {
        const res = await pool.query<Row>(sql, [...params]);
        lastConnected = true;
        lastError = null;
        return {
          rows: res.rows,
          rowCount: typeof res.rowCount === 'number' ? res.rowCount : res.rows.length,
        };
      } catch (err) {
        return wrapQueryError(err);
      }
    },
    async transaction<T>(fn: (tx: PostgresQueryable) => Promise<T>): Promise<T> {
      if (closed) {
        throw new PostgresUnavailableError('PostgreSQL pool is shutting down.');
      }
      let client: pg.PoolClient;
      try {
        client = await pool.connect();
      } catch (err) {
        return wrapQueryError(err);
      }
      try {
        await client.query('BEGIN');
        const txQuery: PostgresQueryable = {
          async query<Row extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params: readonly unknown[] = []
          ): Promise<SqlQueryResult<Row>> {
            const res = await client.query<Row>(sql, [...params]);
            return {
              rows: res.rows,
              rowCount: typeof res.rowCount === 'number' ? res.rowCount : res.rows.length,
            };
          },
        };
        const out = await fn(txQuery);
        await client.query('COMMIT');
        lastConnected = true;
        lastError = null;
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (isTransientPostgresError(err)) {
          return wrapQueryError(err);
        }
        throw err;
      } finally {
        client.release();
      }
    },
    async withAdvisoryLock<T>(
      lockKey: string,
      fn: () => Promise<T>
    ): Promise<{ acquired: boolean; result?: T }> {
      if (closed) {
        throw new PostgresUnavailableError('PostgreSQL pool is shutting down.');
      }
      const { keyHigh, keyLow } = hashAdvisoryLockKey(lockKey);
      let client: pg.PoolClient;
      try {
        client = await pool.connect();
      } catch (err) {
        return wrapQueryError(err);
      }
      let acquired = false;
      try {
        const res = await client.query<{ locked: boolean }>(
          'SELECT pg_try_advisory_lock($1::int4, $2::int4) AS locked',
          [keyHigh, keyLow]
        );
        acquired = Boolean(res.rows[0]?.locked);
        if (!acquired) {
          return { acquired: false };
        }
        const result = await fn();
        return { acquired: true, result };
      } finally {
        if (acquired) {
          await client
            .query('SELECT pg_advisory_unlock($1::int4, $2::int4)', [keyHigh, keyLow])
            .catch(() => undefined);
        }
        client.release();
      }
    },
    async healthCheck(timeoutMs = 3_000) {
      const start = Date.now();
      lastHealthCheckAt = new Date().toISOString();
      if (closed) {
        return { ok: false, latencyMs: 0, error: 'Pool is closed.' };
      }
      try {
        await Promise.race([
          pool.query('SELECT 1 AS ok'),
          new Promise<never>((_, reject) => {
            const t = setTimeout(() => reject(new Error('Health check timed out.')), timeoutMs);
            t.unref?.();
          }),
        ]);
        lastConnected = true;
        lastError = null;
        return { ok: true, latencyMs: Date.now() - start };
      } catch (err) {
        const safe = redactSecretsForLog(err instanceof Error ? err.message : String(err));
        lastConnected = false;
        lastError = safe;
        return { ok: false, latencyMs: Date.now() - start, error: safe };
      }
    },
    getStats(): PostgresPoolHealthStats {
      return {
        configured: !closed,
        connected: lastConnected,
        backendKind: 'pg',
        totalCount: pool.totalCount,
        idleCount: pool.idleCount,
        waitingCount: pool.waitingCount,
        lastError,
        lastHealthCheckAt,
        configSummary: getSanitizedPostgresSummary(config),
      };
    },
    async drain() {
      if (closed) return;
      closed = true;
      lastConnected = false;
      await pool.end().catch(() => undefined);
    },
  };
}

/**
 * Adapter wrapping an existing PGlite instance (real WebAssembly PostgreSQL engine)
 * strictly for automated local PostgreSQL verification without mocking SQL.
 */
export interface PGliteLike {
  query<Row = Record<string, unknown>>(
    query: string,
    params?: unknown[]
  ): Promise<{ rows: Row[]; affectedRows?: number }>;
  transaction<T>(
    callback: (tx: {
      query<Row = Record<string, unknown>>(
        query: string,
        params?: unknown[]
      ): Promise<{ rows: Row[]; affectedRows?: number }>;
      rollback(): Promise<void>;
    }) => Promise<T>
  ): Promise<T>;
  close(): Promise<void>;
}

export function createPgliteExecutor(
  db: PGliteLike,
  label = 'pglite://local-test'
): PostgresExecutor {
  let closed = false;
  let lastError: string | null = null;
  let lastHealthCheckAt: string | null = null;
  const activeLocks = new Set<string>();
  // Serialize PGlite transactions because embedded PGlite is single-connection WASM
  let txChain: Promise<unknown> = Promise.resolve();
  const serialize = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = txChain;
    const next = prev.catch(() => undefined).then(fn);
    txChain = next;
    return next;
  };

  return {
    backendKind: 'pglite',
    isConfigured() {
      return !closed;
    },
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = []
    ): Promise<SqlQueryResult<Row>> {
      if (closed) {
        throw new PostgresUnavailableError('PGlite instance has been closed.');
      }
      return serialize(async () => {
        const res = await db.query<Row>(sql, [...params]);
        return {
          rows: res.rows,
          rowCount: typeof res.affectedRows === 'number' ? res.affectedRows : res.rows.length,
        };
      });
    },
    async transaction<T>(fn: (tx: PostgresQueryable) => Promise<T>): Promise<T> {
      if (closed) {
        throw new PostgresUnavailableError('PGlite instance has been closed.');
      }
      return serialize(async () =>
        db.transaction(async (tx) => {
          const wrapped: PostgresQueryable = {
            async query<Row extends Record<string, unknown> = Record<string, unknown>>(
              sql: string,
              params: readonly unknown[] = []
            ): Promise<SqlQueryResult<Row>> {
              const res = await tx.query<Row>(sql, [...params]);
              return {
                rows: res.rows,
                rowCount: typeof res.affectedRows === 'number' ? res.affectedRows : res.rows.length,
              };
            },
          };
          return fn(wrapped);
        })
      );
    },
    async withAdvisoryLock<T>(
      lockKey: string,
      fn: () => Promise<T>
    ): Promise<{ acquired: boolean; result?: T }> {
      if (activeLocks.has(lockKey)) {
        return { acquired: false };
      }
      activeLocks.add(lockKey);
      try {
        const result = await fn();
        return { acquired: true, result };
      } finally {
        activeLocks.delete(lockKey);
      }
    },
    async healthCheck() {
      const start = Date.now();
      lastHealthCheckAt = new Date().toISOString();
      if (closed) return { ok: false, latencyMs: 0, error: 'PGlite closed' };
      try {
        await this.query('SELECT 1 AS ok');
        lastError = null;
        return { ok: true, latencyMs: Date.now() - start };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        return { ok: false, latencyMs: Date.now() - start, error: lastError };
      }
    },
    getStats(): PostgresPoolHealthStats {
      return {
        configured: !closed,
        connected: !closed,
        backendKind: 'pglite',
        totalCount: closed ? 0 : 1,
        idleCount: closed ? 0 : 1,
        waitingCount: 0,
        lastError,
        lastHealthCheckAt,
        configSummary: {
          configured: !closed,
          host: 'pglite',
          port: null,
          database: label,
          sanitizedUrl: label,
          pool: {
            minConnections: 1,
            maxConnections: 1,
            idleTimeoutMs: 30_000,
            connectionTimeoutMs: 5_000,
            statementTimeoutMs: 15_000,
            queryTimeoutMs: 15_000,
            sslMode: 'disable',
          },
        },
      };
    },
    async drain() {
      if (closed) return;
      closed = true;
      await db.close().catch(() => undefined);
    },
  };
}
