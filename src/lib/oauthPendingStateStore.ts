import crypto from 'node:crypto';
import type { PostgresExecutor } from './postgresPool.ts';
import type { RedisLockBackend } from './redisLock.ts';

export interface PendingOAuthStateRecord {
  provider: 'google-drive';
  uid: string;
  workspaceId: string;
  codeVerifier: string;
  redirectUri: string;
  openerOrigin: string;
  expiresAtMs: number;
}

export class OAuthStateStoreError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'OAuthStateStoreError';
    this.status = status;
    this.code = code;
  }
}

export interface OAuthPendingStateStore {
  readonly mode: 'redis' | 'postgres' | 'test-memory' | 'unconfigured';
  save(state: string, record: PendingOAuthStateRecord): Promise<void>;
  /** Single-use atomic consume: returns record if valid & unexpired, then deletes/marks consumed. */
  consume(state: string): Promise<PendingOAuthStateRecord | null>;
}

function hashStateToken(state: string): string {
  return crypto.createHash('sha256').update(String(state || ''), 'utf8').digest('hex');
}

function isTestRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID)
  );
}

/**
 * Durable single-use OAuth state store supporting:
 * 1. PostgreSQL `oauth_pending_states` (atomic UPDATE ... WHERE consumed_at IS NULL AND expires_at > NOW() RETURNING *)
 * 2. Optional Redis backend (for fast shared single-use consumption across replicas)
 * 3. In-memory ONLY in test runtime (fails closed with 503 in production if neither PG nor Redis is available).
 *
 * Never stores OAuth access tokens or refresh tokens — only PKCE code_verifier & binding metadata.
 */
export function createOAuthPendingStateStore(options: {
  postgresExecutor?: PostgresExecutor | null;
  ensurePgMigrations?: () => Promise<void>;
  redisClient?: {
    set(key: string, value: string, ttlMs: number): Promise<boolean>;
    getDel(key: string): Promise<string | null>;
  } | null;
  allowInMemoryForTest?: boolean;
}): OAuthPendingStateStore {
  const { postgresExecutor, ensurePgMigrations, redisClient } = options;
  const allowMemory = options.allowInMemoryForTest ?? isTestRuntime();
  const memStore = new Map<string, PendingOAuthStateRecord>();

  if (redisClient) {
    return {
      mode: 'redis',
      async save(state, record) {
        const key = `veylo:oauth:state:${hashStateToken(state)}`;
        const ttlMs = Math.max(1000, record.expiresAtMs - Date.now());
        const ok = await redisClient.set(key, JSON.stringify(record), ttlMs);
        if (!ok) {
          throw new OAuthStateStoreError(
            503,
            'OAUTH_STATE_STORE_UNAVAILABLE',
            'Unable to persist OAuth state safely. Please try again.'
          );
        }
      },
      async consume(state) {
        if (!state) return null;
        const key = `veylo:oauth:state:${hashStateToken(state)}`;
        const raw = await redisClient.getDel(key);
        if (!raw) return null;
        try {
          const parsed = JSON.parse(raw) as PendingOAuthStateRecord;
          if (!parsed || typeof parsed.expiresAtMs !== 'number' || parsed.expiresAtMs <= Date.now()) {
            return null;
          }
          return parsed;
        } catch {
          return null;
        }
      },
    };
  }

  if (postgresExecutor) {
    return {
      mode: 'postgres',
      async save(state, record) {
        if (ensurePgMigrations) {
          await ensurePgMigrations().catch(() => undefined);
        }
        const stateHash = hashStateToken(state);
        const expiresAtIso = new Date(record.expiresAtMs).toISOString();
        await postgresExecutor.query(
          `INSERT INTO oauth_pending_states (
            state_hash,
            provider,
            uid,
            workspace_id,
            code_verifier,
            redirect_uri,
            opener_origin,
            expires_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
          [
            stateHash,
            record.provider,
            record.uid,
            record.workspaceId,
            record.codeVerifier,
            record.redirectUri,
            record.openerOrigin,
            expiresAtIso,
          ]
        );
        // Opportunistic cleanup of expired states
        void postgresExecutor
          .query(`DELETE FROM oauth_pending_states WHERE expires_at < NOW() - INTERVAL '1 hour'`)
          .catch(() => undefined);
      },
      async consume(state) {
        if (!state) return null;
        if (ensurePgMigrations) {
          await ensurePgMigrations().catch(() => undefined);
        }
        const stateHash = hashStateToken(state);
        const res = await postgresExecutor.query<Record<string, unknown>>(
          `UPDATE oauth_pending_states
           SET consumed_at = NOW()
           WHERE state_hash = $1
             AND consumed_at IS NULL
             AND expires_at > NOW()
           RETURNING provider, uid, workspace_id, code_verifier, redirect_uri, opener_origin, expires_at`,
          [stateHash]
        );
        const row = res.rows[0];
        if (!row) return null;
        return {
          provider: String(row.provider) as 'google-drive',
          uid: String(row.uid),
          workspaceId: String(row.workspace_id),
          codeVerifier: String(row.code_verifier),
          redirectUri: String(row.redirect_uri),
          openerOrigin: String(row.opener_origin),
          expiresAtMs:
            row.expires_at instanceof Date
              ? row.expires_at.getTime()
              : Date.parse(String(row.expires_at)),
        };
      },
    };
  }

  if (allowMemory) {
    return {
      mode: 'test-memory',
      async save(state, record) {
        memStore.set(hashStateToken(state), { ...record });
      },
      async consume(state) {
        if (!state) return null;
        const hash = hashStateToken(state);
        const rec = memStore.get(hash);
        memStore.delete(hash);
        if (!rec || rec.expiresAtMs <= Date.now()) return null;
        return rec;
      },
    };
  }

  return {
    mode: 'unconfigured',
    async save() {
      throw new OAuthStateStoreError(
        503,
        'OAUTH_STATE_STORE_UNAVAILABLE',
        'Durable OAuth state storage (Redis or PostgreSQL) is required and currently unavailable.'
      );
    },
    async consume() {
      throw new OAuthStateStoreError(
        503,
        'OAUTH_STATE_STORE_UNAVAILABLE',
        'Durable OAuth state storage (Redis or PostgreSQL) is required and currently unavailable.'
      );
    },
  };
}

/**
 * Helper adapting an existing RedisLockBackend (from src/lib/redisLock.ts) into a
 * workspace-scoped atomic lock wrapper with TTL expiration and stale-owner protection.
 */
export function createWorkspaceDistributedLockRunner(params: {
  lockBackend: RedisLockBackend;
  ttlMs?: number;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
}) {
  const ttlMs = Math.max(5_000, params.ttlMs ?? 30_000);
  const waitTimeoutMs = Math.max(1_000, params.waitTimeoutMs ?? 12_000);
  const initialPollIntervalMs = Math.max(25, params.pollIntervalMs ?? 250);
  const maxPollIntervalMs = Math.max(initialPollIntervalMs, 1_500);

  return async function withDistributedLock<T>(
    key: string,
    fn: () => Promise<T>
  ): Promise<T> {
    const safeKey = `veylo:drive:lock:${String(key).replace(/[^a-zA-Z0-9:_-]/g, '_').slice(0, 160)}`;
    const token = crypto.randomBytes(24).toString('hex');
    const deadline = Date.now() + waitTimeoutMs;
    let acquired = false;
    let attempt = 0;

    while (Date.now() < deadline) {
      acquired = await params.lockBackend.setNxPx(safeKey, token, ttlMs);
      if (acquired) break;
      const baseDelay = Math.min(maxPollIntervalMs, initialPollIntervalMs * Math.pow(2, attempt));
      const jitter = Math.floor(Math.random() * Math.min(100, Math.max(10, baseDelay * 0.25)));
      const remainingMs = Math.max(0, deadline - Date.now());
      const sleepMs = Math.min(remainingMs, baseDelay + jitter);
      attempt += 1;
      if (sleepMs > 0) {
        await new Promise((r) => setTimeout(r, sleepMs));
      }
    }

    if (!acquired) {
      throw new OAuthStateStoreError(
        409,
        'DRIVE_PROVISION_LOCK_BUSY',
        'Another provisioning operation is already in progress for this workspace. Please retry shortly.'
      );
    }

    try {
      return await fn();
    } finally {
      await params.lockBackend.compareAndDelete(safeKey, token).catch(() => false);
    }
  };
}
