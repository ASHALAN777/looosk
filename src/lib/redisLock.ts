import crypto from 'node:crypto';
import Redis from 'ioredis';
import { loadRedisConfigFromEnv } from './redisConfig.ts';

export interface AiLockHandle {
  key: string;
  token: string;
  workspaceId: string;
  uid: string;
  ttlMs: number;
  expiresAtMs: number;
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

export function createIoRedisLockBackend(redisUrlOverride?: string): RedisLockBackend | null {
  const url = (redisUrlOverride ?? process.env.REDIS_URL ?? '').trim();
  if (!url) return null;

  const cfg = loadRedisConfigFromEnv({
    ...process.env,
    REDIS_URL: url,
  });
  if (!cfg.configured) {
    return null;
  }

  const client = new Redis(url, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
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

  // Prevent unhandled error event crashes when Redis temporarily disconnects
  client.on('error', () => {
    // Callers handle command failures cleanly (HTTP 503 before credit reservation)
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
      const res = await client.set(key, token, 'PX', Math.max(1000, Math.floor(ttlMs)), 'NX');
      return res === 'OK';
    },
    async compareAndDelete(key: string, token: string): Promise<boolean> {
      await ensureConnected();
      const res = await client.eval(LUA_RELEASE_IF_OWNER, 1, key, token);
      return Number(res) === 1;
    },
    async compareAndExtend(key: string, token: string, ttlMs: number): Promise<boolean> {
      await ensureConnected();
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
 * Workspace-isolated single-flight lock manager.
 * Guarantees same (workspaceId, uid) cannot run parallel AI requests, while
 * the same user operating in different workspaces is never blocked across tenants.
 */
export class AiUserLockManager {
  private readonly backend: RedisLockBackend | null;

  constructor(backend: RedisLockBackend | null) {
    this.backend = backend;
  }

  public isConfigured(): boolean {
    return this.backend !== null;
  }

  public async acquire(params: {
    workspaceId: string;
    uid: string;
    ttlMs?: number;
    token?: string;
  }): Promise<AcquireLockResult> {
    if (!this.backend) {
      return { acquired: false, error: 'unavailable' };
    }
    const key = buildAiUserLockKey(params.workspaceId, params.uid);
    const token = params.token || createLockToken();
    const ttlMs = Math.max(1000, Math.floor(params.ttlMs ?? DEFAULT_AI_LOCK_TTL_MS));
    try {
      const ok = await this.backend.setNxPx(key, token, ttlMs);
      if (!ok) {
        return { acquired: false, error: 'busy' };
      }
      return {
        acquired: true,
        handle: {
          key,
          token,
          workspaceId: params.workspaceId,
          uid: params.uid,
          ttlMs,
          expiresAtMs: Date.now() + ttlMs,
        },
      };
    } catch {
      return { acquired: false, error: 'unavailable' };
    }
  }

  public async release(handle: Pick<AiLockHandle, 'key' | 'token'>): Promise<boolean> {
    if (!this.backend || !handle?.key || !handle?.token) {
      return false;
    }
    try {
      return await this.backend.compareAndDelete(handle.key, handle.token);
    } catch {
      return false;
    }
  }

  public async renew(
    handle: Pick<AiLockHandle, 'key' | 'token'>,
    ttlMs = DEFAULT_AI_LOCK_TTL_MS
  ): Promise<boolean> {
    if (!this.backend || !handle?.key || !handle?.token) {
      return false;
    }
    try {
      return await this.backend.compareAndExtend(handle.key, handle.token, ttlMs);
    } catch {
      return false;
    }
  }

  public async isHealthy(): Promise<boolean> {
    if (!this.backend) return false;
    return this.backend.ping();
  }

  public async close(): Promise<void> {
    if (this.backend) {
      await this.backend.close();
    }
  }
}

/**
 * STRICTLY FOR UNIT/INTEGRATION TESTS — never instantiated as a production fallback.
 */
export function createTestMemoryLockBackend(nowFn: () => number = Date.now): RedisLockBackend {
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
      store.set(key, { token, expiresAtMs: nowFn() + ttlMs });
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
      entry.expiresAtMs = nowFn() + ttlMs;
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
