import crypto from 'node:crypto';
import Redis from 'ioredis';
import {
  loadRedisConfigFromEnv,
  sanitizeRedisErrorMessage,
  type ParsedRedisConfig,
} from './redisConfig.ts';
import type { RedisConnectionPool } from './redisPool.ts';
import { defaultRedisTelemetry, type RedisTelemetryComponent } from './redisTelemetry.ts';

export interface AiLockHandle {
  key: string;
  token: string;
  workspaceId: string;
  uid: string;
  ttlMs: number;
  expiresAtMs: number;
  backendMode?: 'redis' | 'in_memory';
}

export interface AcquireLockResult {
  acquired: boolean;
  handle?: AiLockHandle;
  error?: 'busy' | 'unavailable';
}

export interface RedisLockBackend {
  setNxPx(key: string, token: string, ttlMs: number): Promise<boolean>;
  compareAndDelete(key: string, token: string): Promise<boolean>;
  compareAndExtend(key: string, token: string, ttlMs: number): Promise<boolean>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const LUA_RELEASE_IF_OWNER = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const LUA_EXTEND_IF_OWNER = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("pexpire", KEYS[1], ARGV[2])
else
  return 0
end
`;

export function buildAiUserLockKey(workspaceId: string, uid: string): string {
  const safeWs = String(workspaceId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  const safeUid = String(uid || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return `veylo:ai:lock:${safeWs}:${safeUid}`;
}

export function createLockToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

export const DEFAULT_AI_LOCK_TTL_MS = 120_000; // 2 minutes (renewed during execution)

/**
 * Builds Upstash-compatible ioredis options (automatic TLS for rediss://, no ready check).
 */
export function buildUpstashRedisOptions(
  url: string,
  overrides: { connectTimeoutMs?: number; commandTimeoutMs?: number; tlsRejectUnauthorized?: boolean } = {}
) {
  const isTls = /^rediss:\/\//i.test(url.trim());
  return {
    maxRetriesPerRequest: null as null,
    enableReadyCheck: false,
    lazyConnect: true,
    ...(overrides.connectTimeoutMs ? { connectTimeout: overrides.connectTimeoutMs } : {}),
    ...(overrides.commandTimeoutMs ? { commandTimeout: overrides.commandTimeoutMs } : {}),
    ...(isTls
      ? {
          tls: {
            rejectUnauthorized: overrides.tlsRejectUnauthorized ?? true,
          },
        }
      : {}),
  };
}

export function createIoRedisLockBackend(
  redisUrlOverride?: string,
  parsedConfigOverride?: ParsedRedisConfig
): RedisLockBackend | null {
  let cfg: ParsedRedisConfig;
  if (parsedConfigOverride) {
    cfg = parsedConfigOverride;
  } else {
    const url = (redisUrlOverride ?? process.env.REDIS_URL ?? '').trim();
    if (!url) return null;
    try {
      cfg = loadRedisConfigFromEnv({
        ...process.env,
        REDIS_URL: url,
      });
    } catch (err) {
      console.error(
        `[Veylo AI Lock] Invalid REDIS_URL; skipping Redis lock backend: ${sanitizeRedisErrorMessage(err)}`
      );
      return null;
    }
  }
  if (!cfg.configured) {
    return null;
  }

  const client = new Redis({
    host: cfg.host,
    port: cfg.port,
    ...(cfg.username ? { username: cfg.username } : {}),
    ...(cfg.password ? { password: cfg.password } : {}),
    db: cfg.db,
    maxRetriesPerRequest: null, // Upstash + serverless safe
    enableReadyCheck: false, // Required for Upstash Redis to avoid unnecessary INFO checks
    lazyConnect: true,
    connectTimeout: cfg.pool.connectTimeoutMs,
    commandTimeout: cfg.pool.commandTimeoutMs,
    ...(cfg.tls
      ? {
          tls: {
            servername: cfg.host,
            rejectUnauthorized: cfg.pool.tlsRejectUnauthorized,
          },
        }
      : {}),
  });

  // Prevent unhandled error event crashes while surfacing sanitized diagnostics
  client.on('error', (err) => {
    const safeMsg = sanitizeRedisErrorMessage(err, cfg);
    defaultRedisTelemetry.recordError('aiLock', safeMsg, {
      logPrefix: '[Veylo AI Lock] Redis error',
    });
  });

  let connectPromise: Promise<void> | null = null;
  const ensureConnected = async (): Promise<void> => {
    if (client.status === 'ready' || client.status === 'connect') {
      return;
    }
    if (client.status === 'wait') {
      if (!connectPromise) {
        connectPromise = client.connect().finally(() => {
          connectPromise = null;
        });
      }
      await connectPromise;
      return;
    }
    if (client.status === 'connecting' && connectPromise) {
      await connectPromise;
    }
  };

  return {
    async setNxPx(key: string, token: string, ttlMs: number): Promise<boolean> {
      await ensureConnected();
      defaultRedisTelemetry.record('aiLock', 'SET', { kind: 'write' });
      const res = await client.set(key, token, 'PX', Math.max(1000, Math.floor(ttlMs)), 'NX');
      return res === 'OK';
    },
    async compareAndDelete(key: string, token: string): Promise<boolean> {
      await ensureConnected();
      defaultRedisTelemetry.record('aiLock', 'EVAL', { kind: 'write', opCount: 2 });
      const res = await client.eval(LUA_RELEASE_IF_OWNER, 1, key, token);
      return Number(res) === 1;
    },
    async compareAndExtend(key: string, token: string, ttlMs: number): Promise<boolean> {
      await ensureConnected();
      defaultRedisTelemetry.record('aiLock', 'EVAL', { kind: 'write', opCount: 2 });
      const res = await client.eval(
        LUA_EXTEND_IF_OWNER,
        1,
        key,
        token,
        String(Math.max(1000, Math.floor(ttlMs)))
      );
      return Number(res) === 1;
    },
    async ping(): Promise<boolean> {
      try {
        await ensureConnected();
        defaultRedisTelemetry.record('aiLock', 'PING', { kind: 'read' });
        const pong = await client.ping();
        return pong === 'PONG';
      } catch {
        return false;
      }
    },
    async close(): Promise<void> {
      connectPromise = null;
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    },
  };
}

/**
 * Reuses the shared RedisConnectionPool for distributed locks instead of opening
 * dedicated ioredis connections per subsystem (zero extra sockets).
 * `close()` is a deliberate no-op because `pool.drain()` owns socket shutdown.
 */
export function createPooledRedisLockBackend(
  pool: RedisConnectionPool,
  component: RedisTelemetryComponent = 'aiLock'
): RedisLockBackend {
  return {
    async setNxPx(key: string, token: string, ttlMs: number): Promise<boolean> {
      const res = await pool.executeCommand(
        ['SET', key, token, 'PX', String(Math.max(1000, Math.floor(ttlMs))), 'NX'],
        component
      );
      return res === 'OK';
    },
    async compareAndDelete(key: string, token: string): Promise<boolean> {
      const res = await pool.executeCommand(
        ['EVAL', LUA_RELEASE_IF_OWNER, '1', key, token],
        component
      );
      return Number(res) === 1;
    },
    async compareAndExtend(key: string, token: string, ttlMs: number): Promise<boolean> {
      const res = await pool.executeCommand(
        ['EVAL', LUA_EXTEND_IF_OWNER, '1', key, token, String(Math.max(1000, Math.floor(ttlMs)))],
        component
      );
      return Number(res) === 1;
    },
    async ping(): Promise<boolean> {
      return pool.ping(component);
    },
    async close(): Promise<void> {
      // Shared pool lifecycle is managed by RedisConnectionPool.drain()
    },
  };
}

/**
 * In-memory single-flight lock backend with ownership token verification and TTL expiration.
 * Used automatically when REDIS_URL is unset or Redis is temporarily unreachable on single-node deployments.
 */
export function createInMemoryLockBackend(nowFn: () => number = Date.now): RedisLockBackend {
  const store = new Map<string, { token: string; expiresAtMs: number }>();

  const prune = (key: string) => {
    const entry = store.get(key);
    if (entry && entry.expiresAtMs <= nowFn()) {
      store.delete(key);
    }
  };

  return {
    async setNxPx(key: string, token: string, ttlMs: number): Promise<boolean> {
      prune(key);
      if (store.has(key)) return false;
      store.set(key, { token, expiresAtMs: nowFn() + Math.max(1000, Math.floor(ttlMs)) });
      return true;
    },
    async compareAndDelete(key: string, token: string): Promise<boolean> {
      prune(key);
      const entry = store.get(key);
      if (!entry || entry.token !== token) return false;
      store.delete(key);
      return true;
    },
    async compareAndExtend(key: string, token: string, ttlMs: number): Promise<boolean> {
      prune(key);
      const entry = store.get(key);
      if (!entry || entry.token !== token) return false;
      entry.expiresAtMs = nowFn() + Math.max(1000, Math.floor(ttlMs));
      return true;
    },
    async ping(): Promise<boolean> {
      return true;
    },
    async close(): Promise<void> {
      store.clear();
    },
  };
}

/**
 * Backwards-compatible alias for unit/integration tests.
 */
export const createTestMemoryLockBackend = createInMemoryLockBackend;

/**
 * Workspace-isolated single-flight lock manager.
 * Guarantees same (workspaceId, uid) cannot run parallel AI requests, while
 * the same user operating in different workspaces is never blocked across tenants.
 *
 * When a `fallbackBackend` is supplied, Redis errors or missing REDIS_URL seamlessly
 * degrade to the in-memory ownership-token lock so single-node Railway deployments
 * never return HTTP 503 for lock outages.
 */
export class AiUserLockManager {
  private readonly backend: RedisLockBackend | null;
  private readonly fallbackBackend: RedisLockBackend | null;
  private readonly tokenBackendMode = new Map<string, 'redis' | 'in_memory'>();

  constructor(backend: RedisLockBackend | null, fallbackBackend: RedisLockBackend | null = null) {
    this.backend = backend;
    this.fallbackBackend = fallbackBackend;
  }

  public isConfigured(): boolean {
    return this.backend !== null || this.fallbackBackend !== null;
  }

  public getMode(): 'redis' | 'in_memory_fallback' | 'unconfigured' {
    if (this.backend) return 'redis';
    if (this.fallbackBackend) return 'in_memory_fallback';
    return 'unconfigured';
  }

  public async acquire(params: {
    workspaceId: string;
    uid: string;
    ttlMs?: number;
    token?: string;
  }): Promise<AcquireLockResult> {
    if (!this.backend && !this.fallbackBackend) {
      return { acquired: false, error: 'unavailable' };
    }
    const key = buildAiUserLockKey(params.workspaceId, params.uid);
    const token = params.token || createLockToken();
    const ttlMs = Math.max(1000, Math.floor(params.ttlMs ?? DEFAULT_AI_LOCK_TTL_MS));

    if (this.backend) {
      try {
        const ok = await this.backend.setNxPx(key, token, ttlMs);
        if (!ok) {
          return { acquired: false, error: 'busy' };
        }
        this.tokenBackendMode.set(token, 'redis');
        return {
          acquired: true,
          handle: {
            key,
            token,
            workspaceId: params.workspaceId,
            uid: params.uid,
            ttlMs,
            expiresAtMs: Date.now() + ttlMs,
            backendMode: 'redis',
          },
        };
      } catch {
        if (!this.fallbackBackend) {
          return { acquired: false, error: 'unavailable' };
        }
        console.warn('[Veylo AI Lock] Redis unavailable; falling back to in-memory single-flight lock.');
      }
    }

    if (!this.fallbackBackend) {
      return { acquired: false, error: 'unavailable' };
    }
    try {
      const ok = await this.fallbackBackend.setNxPx(key, token, ttlMs);
      if (!ok) {
        return { acquired: false, error: 'busy' };
      }
      this.tokenBackendMode.set(token, 'in_memory');
      return {
        acquired: true,
        handle: {
          key,
          token,
          workspaceId: params.workspaceId,
          uid: params.uid,
          ttlMs,
          expiresAtMs: Date.now() + ttlMs,
          backendMode: 'in_memory',
        },
      };
    } catch {
      return { acquired: false, error: 'unavailable' };
    }
  }

  public async release(handle: Pick<AiLockHandle, 'key' | 'token' | 'backendMode'>): Promise<boolean> {
    if (!handle?.key || !handle?.token) {
      return false;
    }
    const mode = handle.backendMode ?? this.tokenBackendMode.get(handle.token);
    this.tokenBackendMode.delete(handle.token);

    if (mode === 'in_memory' && this.fallbackBackend) {
      return this.fallbackBackend.compareAndDelete(handle.key, handle.token).catch(() => false);
    }
    if (this.backend) {
      try {
        const released = await this.backend.compareAndDelete(handle.key, handle.token);
        if (released) return true;
      } catch {
        // Attempt fallback release below in case lock was held in memory during failover
      }
    }
    if (this.fallbackBackend) {
      return this.fallbackBackend.compareAndDelete(handle.key, handle.token).catch(() => false);
    }
    return false;
  }

  public async renew(
    handle: Pick<AiLockHandle, 'key' | 'token' | 'backendMode'>,
    ttlMs = DEFAULT_AI_LOCK_TTL_MS
  ): Promise<boolean> {
    if (!handle?.key || !handle?.token) {
      return false;
    }
    const mode = handle.backendMode ?? this.tokenBackendMode.get(handle.token);
    if (mode === 'in_memory' && this.fallbackBackend) {
      return this.fallbackBackend.compareAndExtend(handle.key, handle.token, ttlMs).catch(() => false);
    }
    if (this.backend) {
      try {
        return await this.backend.compareAndExtend(handle.key, handle.token, ttlMs);
      } catch {
        if (this.fallbackBackend) {
          return this.fallbackBackend.compareAndExtend(handle.key, handle.token, ttlMs).catch(() => false);
        }
        return false;
      }
    }
    if (this.fallbackBackend) {
      return this.fallbackBackend.compareAndExtend(handle.key, handle.token, ttlMs).catch(() => false);
    }
    return false;
  }

  public async isHealthy(): Promise<boolean> {
    if (this.backend) {
      const ok = await this.backend.ping().catch(() => false);
      if (ok) return true;
    }
    if (this.fallbackBackend) {
      return this.fallbackBackend.ping().catch(() => false);
    }
    return false;
  }

  public async close(): Promise<void> {
    this.tokenBackendMode.clear();
    if (this.backend) {
      await this.backend.close().catch(() => undefined);
    }
    if (this.fallbackBackend) {
      await this.fallbackBackend.close().catch(() => undefined);
    }
  }
}

/**
 * Production lock manager: uses Upstash Redis (rediss:// TLS) when REDIS_URL is set and reachable,
 * automatically falling back to an ownership-token in-memory lock if unset or unreachable.
 */
export function createResilientAiLockManager(
  redisUrlOverride?: string,
  parsedConfigOverride?: ParsedRedisConfig
): AiUserLockManager {
  const redisBackend = createIoRedisLockBackend(redisUrlOverride, parsedConfigOverride);
  const memoryFallback = createInMemoryLockBackend();
  return new AiUserLockManager(redisBackend, memoryFallback);
}
