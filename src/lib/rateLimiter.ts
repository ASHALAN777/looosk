import crypto from 'node:crypto';
import { createRedisPool, RedisConnectionPool } from './redisPool';
import { defaultRedisTelemetry } from './redisTelemetry';

export interface RateCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSec: number;
  retryAfterSec: number;
  windowSec: number;
  backend: 'redis' | 'memory' | 'fail-closed';
}

export interface RateLimiterOptions {
  namespace: string;
  windowMs: number;
  maxRequests: number;
  maxMemoryBuckets?: number;
  /**
   * When true and Redis is configured, reject requests (fail closed) if Redis is unreachable.
   * For non-security endpoints, defaults to false with a bounded per-process memory fallback.
   */
  failClosedOnRedisError?: boolean;
  /**
   * Optional tighter per-instance cap applied strictly when falling back to local memory
   * during a transient Redis outage (defaults to maxRequests).
   */
  fallbackMaxRequests?: number;
  redisUrl?: string;
  redisPool?: RedisConnectionPool;
}

const LUA_SLIDING_WINDOW_CHECK = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowStart = tonumber(ARGV[2])
local maxReq = tonumber(ARGV[3])
local windowMs = tonumber(ARGV[4])
local member = ARGV[5]

redis.call('ZREMRANGEBYSCORE', key, '0', windowStart)
local count = redis.call('ZCARD', key)
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local oldestScore = now
if oldest and #oldest >= 2 then
  oldestScore = tonumber(oldest[2]) or now
end

if count >= maxReq then
  return {0, count, oldestScore}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, windowMs + 1000)
return {1, count + 1, oldestScore}
`;

export class SlidingWindowRateLimiter {
  private readonly namespace: string;
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly fallbackMaxRequests: number;
  private readonly failClosedOnRedisError: boolean;
  private readonly maxMemoryBuckets: number;
  private readonly memoryBuckets = new Map<string, number[]>();
  private checkCounter = 0;
  private readonly redisPool: RedisConnectionPool | null;
  private readonly ownsPool: boolean;

  constructor(options: RateLimiterOptions) {
    this.namespace = options.namespace;
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
    this.fallbackMaxRequests = Math.max(
      1,
      Math.min(options.maxRequests, options.fallbackMaxRequests ?? options.maxRequests)
    );
    this.failClosedOnRedisError = Boolean(options.failClosedOnRedisError);
    this.maxMemoryBuckets = options.maxMemoryBuckets ?? 10_000;

    if (options.redisPool) {
      this.redisPool = options.redisPool.isConfigured() ? options.redisPool : null;
      this.ownsPool = false;
    } else if (options.redisUrl) {
      this.redisPool = createRedisPool({ redisUrl: options.redisUrl });
      this.ownsPool = true;
    } else {
      this.redisPool = null;
      this.ownsPool = false;
    }
  }

  hasRedisConfigured(): boolean {
    return Boolean(this.redisPool?.isConfigured());
  }

  async isRedisHealthy(): Promise<boolean> {
    if (!this.redisPool || !this.redisPool.isConfigured()) return false;
    return this.redisPool.ping();
  }

  getActiveMemoryBucketCount(): number {
    return this.memoryBuckets.size;
  }

  async close(): Promise<void> {
    if (this.ownsPool && this.redisPool) {
      await this.redisPool.drain();
    }
  }

  private checkInMemory(
    key: string,
    now = Date.now(),
    effectiveLimit = this.maxRequests
  ): RateCheckResult {
    const windowStart = now - this.windowMs;
    const windowSec = Math.ceil(this.windowMs / 1000);
    const existing = this.memoryBuckets.get(key);
    const recent = existing ? existing.filter((ts) => ts > windowStart) : [];

    // Touch key for LRU eviction ordering
    if (existing) {
      this.memoryBuckets.delete(key);
    }

    if (recent.length >= effectiveLimit) {
      const oldest = recent[0] || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.memoryBuckets.set(key, recent);
      return {
        allowed: false,
        limit: effectiveLimit,
        remaining: 0,
        resetSec: retryAfterSec,
        retryAfterSec,
        windowSec,
        backend: 'memory',
      };
    }

    recent.push(now);
    this.memoryBuckets.set(key, recent);

    this.checkCounter = (this.checkCounter + 1) % 500;
    if (
      this.memoryBuckets.size > this.maxMemoryBuckets ||
      (this.checkCounter === 0 && this.memoryBuckets.size > 100)
    ) {
      for (const [bucketKey, timestamps] of this.memoryBuckets.entries()) {
        if (timestamps.every((ts) => ts <= windowStart)) {
          this.memoryBuckets.delete(bucketKey);
        }
      }
      while (this.memoryBuckets.size > this.maxMemoryBuckets) {
        const oldestKey = this.memoryBuckets.keys().next().value;
        if (!oldestKey) break;
        this.memoryBuckets.delete(oldestKey);
      }
    }

    const oldest = recent[0] || now;
    const resetSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
    return {
      allowed: true,
      limit: effectiveLimit,
      remaining: Math.max(0, effectiveLimit - recent.length),
      resetSec,
      retryAfterSec: 0,
      windowSec,
      backend: 'memory',
    };
  }

  private isLimitedInMemory(
    key: string,
    now = Date.now(),
    effectiveLimit = this.maxRequests
  ): RateCheckResult {
    const windowStart = now - this.windowMs;
    const windowSec = Math.ceil(this.windowMs / 1000);
    const existing = this.memoryBuckets.get(key);
    const recent = existing ? existing.filter((ts) => ts > windowStart) : [];
    if (recent.length >= effectiveLimit) {
      const oldest = recent[0] || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return {
        allowed: false,
        limit: effectiveLimit,
        remaining: 0,
        resetSec: retryAfterSec,
        retryAfterSec,
        windowSec,
        backend: 'memory',
      };
    }
    const oldest = recent[0] || now;
    const resetSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
    return {
      allowed: true,
      limit: effectiveLimit,
      remaining: Math.max(0, effectiveLimit - recent.length),
      resetSec,
      retryAfterSec: 0,
      windowSec,
      backend: 'memory',
    };
  }

  private failClosedResult(): RateCheckResult {
    const windowSec = Math.ceil(this.windowMs / 1000);
    return {
      allowed: false,
      limit: this.maxRequests,
      remaining: 0,
      resetSec: Math.min(5, windowSec),
      retryAfterSec: Math.min(5, windowSec),
      windowSec,
      backend: 'fail-closed',
    };
  }

  async isLimited(identifier: string, now = Date.now()): Promise<RateCheckResult> {
    const windowSec = Math.ceil(this.windowMs / 1000);
    const scopedKey = `ratelimit:${this.namespace}:${identifier}`;
    if (this.redisPool && this.redisPool.isConfigured()) {
      try {
        const windowStart = now - this.windowMs;
        const responses = await this.redisPool.executePipeline(
          [
            ['MULTI'],
            ['ZREMRANGEBYSCORE', scopedKey, '0', String(windowStart)],
            ['ZCARD', scopedKey],
            ['ZRANGE', scopedKey, '0', '0', 'WITHSCORES'],
            ['EXEC'],
          ],
          'rateLimiter'
        );
        const execResult = responses[responses.length - 1];
        if (!Array.isArray(execResult) || execResult.length < 3) {
          throw new Error('Unexpected Redis EXEC response');
        }
        const count = Number(execResult[1]) || 0;
        const oldestPair = execResult[2];
        const oldestScore =
          Array.isArray(oldestPair) && oldestPair.length >= 2 ? Number(oldestPair[1]) || now : now;
        if (count >= this.maxRequests) {
          const retryAfterSec = Math.max(1, Math.ceil((oldestScore + this.windowMs - now) / 1000));
          return {
            allowed: false,
            limit: this.maxRequests,
            remaining: 0,
            resetSec: retryAfterSec,
            retryAfterSec,
            windowSec,
            backend: 'redis',
          };
        }
        const resetSec = Math.max(1, Math.ceil((oldestScore + this.windowMs - now) / 1000));
        return {
          allowed: true,
          limit: this.maxRequests,
          remaining: Math.max(0, this.maxRequests - count),
          resetSec,
          retryAfterSec: 0,
          windowSec,
          backend: 'redis',
        };
      } catch {
        if (this.failClosedOnRedisError) return this.failClosedResult();
        return this.isLimitedInMemory(scopedKey, now, this.fallbackMaxRequests);
      }
    }
    return this.isLimitedInMemory(scopedKey, now, this.maxRequests);
  }

  async recordAttempt(identifier: string, now = Date.now()): Promise<RateCheckResult> {
    return this.check(identifier, now);
  }

  async check(identifier: string, now = Date.now()): Promise<RateCheckResult> {
    const windowSec = Math.ceil(this.windowMs / 1000);
    const scopedKey = `ratelimit:${this.namespace}:${identifier}`;

    if (this.redisPool && this.redisPool.isConfigured()) {
      try {
        const windowStart = now - this.windowMs;
        const member = `${now}:${crypto.randomUUID()}`;
        const luaRes = await this.redisPool.executeCommand(
          [
            'EVAL',
            LUA_SLIDING_WINDOW_CHECK,
            '1',
            scopedKey,
            String(now),
            String(windowStart),
            String(this.maxRequests),
            String(this.windowMs),
            member,
          ],
          'rateLimiter'
        );
        // Lua executes 2 reads (ZCARD, ZRANGE) + 2-3 writes (ZREMRANGEBYSCORE, ZADD, PEXPIRE) internally
        defaultRedisTelemetry.record('rateLimiter', 'LUA_SLIDING_READS', { kind: 'read', opCount: 2 });
        defaultRedisTelemetry.record('rateLimiter', 'LUA_SLIDING_WRITES', { kind: 'write', opCount: 2 });

        if (!Array.isArray(luaRes) || luaRes.length < 3) {
          throw new Error('Unexpected Redis EVAL response');
        }

        const allowed = Number(luaRes[0]) === 1;
        const count = Number(luaRes[1]) || 0;
        const oldestScore = Number(luaRes[2]) || now;
        const deltaSec = Math.max(1, Math.ceil((oldestScore + this.windowMs - now) / 1000));

        if (!allowed) {
          return {
            allowed: false,
            limit: this.maxRequests,
            remaining: 0,
            resetSec: deltaSec,
            retryAfterSec: deltaSec,
            windowSec,
            backend: 'redis',
          };
        }

        return {
          allowed: true,
          limit: this.maxRequests,
          remaining: Math.max(0, this.maxRequests - count),
          resetSec: deltaSec,
          retryAfterSec: 0,
          windowSec,
          backend: 'redis',
        };
      } catch {
        if (this.failClosedOnRedisError) {
          return this.failClosedResult();
        }
        // Bounded per-process fallback with tighter cap when Redis is transiently unreachable
        return this.checkInMemory(scopedKey, now, this.fallbackMaxRequests);
      }
    }

    return this.checkInMemory(scopedKey, now, this.maxRequests);
  }
}

export function createRateLimiter(options: RateLimiterOptions): SlidingWindowRateLimiter {
  return new SlidingWindowRateLimiter(options);
}

/**
 * Low-command Redis fixed-window counter for high-traffic global API middleware.
 * Uses a single pipelined [INCR, PEXPIRE NX] pair (2 Redis writes, zero ZSET Lua scripts).
 */
export class FixedWindowRateLimiter {
  private readonly namespace: string;
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly fallbackMaxRequests: number;
  private readonly failClosedOnRedisError: boolean;
  private readonly maxMemoryBuckets: number;
  private readonly memoryBuckets = new Map<string, { hits: number; resetAt: number }>();
  private readonly redisPool: RedisConnectionPool | null;
  private readonly ownsPool: boolean;

  constructor(options: RateLimiterOptions) {
    this.namespace = options.namespace;
    this.windowMs = Math.max(1000, options.windowMs);
    this.maxRequests = options.maxRequests;
    this.fallbackMaxRequests = Math.max(
      1,
      Math.min(options.maxRequests, options.fallbackMaxRequests ?? options.maxRequests)
    );
    this.failClosedOnRedisError = Boolean(options.failClosedOnRedisError);
    this.maxMemoryBuckets = options.maxMemoryBuckets ?? 10_000;

    if (options.redisPool) {
      this.redisPool = options.redisPool.isConfigured() ? options.redisPool : null;
      this.ownsPool = false;
    } else if (options.redisUrl) {
      this.redisPool = createRedisPool({ redisUrl: options.redisUrl });
      this.ownsPool = true;
    } else {
      this.redisPool = null;
      this.ownsPool = false;
    }
  }

  hasRedisConfigured(): boolean {
    return Boolean(this.redisPool?.isConfigured());
  }

  async isRedisHealthy(): Promise<boolean> {
    if (!this.redisPool || !this.redisPool.isConfigured()) return false;
    return this.redisPool.ping();
  }

  getActiveMemoryBucketCount(): number {
    return this.memoryBuckets.size;
  }

  async close(): Promise<void> {
    if (this.ownsPool && this.redisPool) {
      await this.redisPool.drain();
    }
  }

  private checkInMemory(
    key: string,
    now = Date.now(),
    effectiveLimit = this.maxRequests
  ): RateCheckResult {
    const windowSec = Math.ceil(this.windowMs / 1000);
    const bucketIdx = Math.floor(now / this.windowMs);
    const resetAt = (bucketIdx + 1) * this.windowMs;
    const scoped = `${key}:${bucketIdx}`;
    const existing = this.memoryBuckets.get(scoped);
    const hits = existing && existing.resetAt > now ? existing.hits + 1 : 1;

    if (this.memoryBuckets.size >= this.maxMemoryBuckets && !this.memoryBuckets.has(scoped)) {
      for (const [k, v] of this.memoryBuckets.entries()) {
        if (v.resetAt <= now) this.memoryBuckets.delete(k);
      }
      while (this.memoryBuckets.size >= this.maxMemoryBuckets) {
        const oldestKey = this.memoryBuckets.keys().next().value;
        if (!oldestKey) break;
        this.memoryBuckets.delete(oldestKey);
      }
    }

    const deltaSec = Math.max(1, Math.ceil((resetAt - now) / 1000));
    if (hits > effectiveLimit) {
      return {
        allowed: false,
        limit: effectiveLimit,
        remaining: 0,
        resetSec: deltaSec,
        retryAfterSec: deltaSec,
        windowSec,
        backend: 'memory',
      };
    }

    if (existing) this.memoryBuckets.delete(scoped);
    this.memoryBuckets.set(scoped, { hits, resetAt });

    return {
      allowed: true,
      limit: effectiveLimit,
      remaining: Math.max(0, effectiveLimit - hits),
      resetSec: deltaSec,
      retryAfterSec: 0,
      windowSec,
      backend: 'memory',
    };
  }

  async check(identifier: string, now = Date.now()): Promise<RateCheckResult> {
    const windowSec = Math.ceil(this.windowMs / 1000);
    const bucketIdx = Math.floor(now / this.windowMs);
    const resetAt = (bucketIdx + 1) * this.windowMs;
    const deltaSec = Math.max(1, Math.ceil((resetAt - now) / 1000));
    const scopedKey = `ratelimit:fw:${this.namespace}:${identifier}:${bucketIdx}`;

    if (this.redisPool && this.redisPool.isConfigured()) {
      try {
        const responses = await this.redisPool.executePipeline(
          [
            ['INCR', scopedKey],
            ['PEXPIRE', scopedKey, String(this.windowMs + 1000), 'NX'],
          ],
          'rateLimiter'
        );
        const hits = Number(responses[0]) || 1;
        if (hits > this.maxRequests) {
          return {
            allowed: false,
            limit: this.maxRequests,
            remaining: 0,
            resetSec: deltaSec,
            retryAfterSec: deltaSec,
            windowSec,
            backend: 'redis',
          };
        }
        return {
          allowed: true,
          limit: this.maxRequests,
          remaining: Math.max(0, this.maxRequests - hits),
          resetSec: deltaSec,
          retryAfterSec: 0,
          windowSec,
          backend: 'redis',
        };
      } catch {
        if (this.failClosedOnRedisError) {
          return {
            allowed: false,
            limit: this.maxRequests,
            remaining: 0,
            resetSec: Math.min(5, windowSec),
            retryAfterSec: Math.min(5, windowSec),
            windowSec,
            backend: 'fail-closed',
          };
        }
        return this.checkInMemory(`ratelimit:${this.namespace}:${identifier}`, now, this.fallbackMaxRequests);
      }
    }

    return this.checkInMemory(`ratelimit:${this.namespace}:${identifier}`, now, this.maxRequests);
  }
}

export function createFixedWindowRateLimiter(options: RateLimiterOptions): FixedWindowRateLimiter {
  return new FixedWindowRateLimiter(options);
}

/**
 * Lightweight express-rate-limit v8 Store adapter backed by the existing RedisConnectionPool
 * with a bounded per-process LRU fallback during transient Redis outages (zero extra dependencies).
 * Pipelines only [INCR, PEXPIRE NX] (2 commands per hit instead of 3 by avoiding unconditional PTTL).
 */
export function createRedisExpressRateLimitStore(options: {
  redisPool: RedisConnectionPool;
  prefix: string;
  windowMs: number;
  maxFallbackBuckets?: number;
}) {
  const { redisPool, prefix, windowMs } = options;
  const maxFallbackBuckets = options.maxFallbackBuckets ?? 10_000;
  const fallback = new Map<string, { hits: number; resetAt: number }>();

  const incrementMemory = (key: string): { totalHits: number; resetTime: Date } => {
    const now = Date.now();
    const existing = fallback.get(key);
    if (!existing || existing.resetAt <= now) {
      if (fallback.size >= maxFallbackBuckets) {
        const oldestKey = fallback.keys().next().value;
        if (oldestKey) fallback.delete(oldestKey);
      }
      const next = { hits: 1, resetAt: now + windowMs };
      fallback.set(key, next);
      return { totalHits: next.hits, resetTime: new Date(next.resetAt) };
    }
    fallback.delete(key);
    existing.hits += 1;
    fallback.set(key, existing);
    return { totalHits: existing.hits, resetTime: new Date(existing.resetAt) };
  };

  return {
    localKeys: false,
    prefix: `rl:${prefix}:`,
    async increment(key: string): Promise<{ totalHits: number; resetTime: Date }> {
      const scoped = `rl:${prefix}:${key}`;
      if (!redisPool.isConfigured()) {
        return incrementMemory(scoped);
      }
      try {
        const responses = await redisPool.executePipeline(
          [
            ['INCR', scoped],
            ['PEXPIRE', scoped, String(windowMs), 'NX'],
          ],
          'rateLimiter'
        );
        const hits = Number(responses[0]) || 1;
        return {
          totalHits: hits,
          resetTime: new Date(Date.now() + windowMs),
        };
      } catch {
        return incrementMemory(scoped);
      }
    },
    async decrement(key: string): Promise<void> {
      const scoped = `rl:${prefix}:${key}`;
      if (!redisPool.isConfigured()) {
        const entry = fallback.get(scoped);
        if (entry && entry.hits > 0) entry.hits -= 1;
        return;
      }
      await redisPool.executeCommand(['DECR', scoped], 'rateLimiter').catch(() => undefined);
    },
    async resetKey(key: string): Promise<void> {
      const scoped = `rl:${prefix}:${key}`;
      fallback.delete(scoped);
      if (redisPool.isConfigured()) {
        await redisPool.executeCommand(['DEL', scoped], 'rateLimiter').catch(() => undefined);
      }
    },
  };
}
