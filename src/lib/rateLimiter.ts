import crypto from 'node:crypto';
import { createRedisPool, RedisConnectionPool } from './redisPool';

export interface RateCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetSec: number;
  retryAfterSec: number;
  windowSec: number;
  backend: 'redis' | 'memory';
}

export interface RateLimiterOptions {
  namespace: string;
  windowMs: number;
  maxRequests: number;
  maxMemoryBuckets?: number;
  redisUrl?: string;
  redisPool?: RedisConnectionPool;
}

export class SlidingWindowRateLimiter {
  private readonly namespace: string;
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxMemoryBuckets: number;
  private readonly memoryBuckets = new Map<string, number[]>();
  private checkCounter = 0;
  private readonly redisPool: RedisConnectionPool | null;
  private readonly ownsPool: boolean;

  constructor(options: RateLimiterOptions) {
    this.namespace = options.namespace;
    this.windowMs = options.windowMs;
    this.maxRequests = options.maxRequests;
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

  private checkInMemory(key: string, now = Date.now()): RateCheckResult {
    const windowStart = now - this.windowMs;
    const windowSec = Math.ceil(this.windowMs / 1000);
    const existing = this.memoryBuckets.get(key);
    const recent = existing ? existing.filter((ts) => ts > windowStart) : [];

    // Touch key for LRU eviction ordering
    if (existing) {
      this.memoryBuckets.delete(key);
    }

    if (recent.length >= this.maxRequests) {
      const oldest = recent[0] || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.memoryBuckets.set(key, recent);
      return {
        allowed: false,
        limit: this.maxRequests,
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
      // Prune expired buckets to release idle IP entries from RAM
      for (const [bucketKey, timestamps] of this.memoryBuckets.entries()) {
        if (timestamps.every((ts) => ts <= windowStart)) {
          this.memoryBuckets.delete(bucketKey);
        }
      }
      // If still above cap, evict oldest LRU entries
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
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - recent.length),
      resetSec,
      retryAfterSec: 0,
      windowSec,
      backend: 'memory',
    };
  }

  private isLimitedInMemory(key: string, now = Date.now()): RateCheckResult {
    const windowStart = now - this.windowMs;
    const windowSec = Math.ceil(this.windowMs / 1000);
    const existing = this.memoryBuckets.get(key);
    const recent = existing ? existing.filter((ts) => ts > windowStart) : [];
    if (recent.length >= this.maxRequests) {
      const oldest = recent[0] || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return {
        allowed: false,
        limit: this.maxRequests,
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
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - recent.length),
      resetSec,
      retryAfterSec: 0,
      windowSec,
      backend: 'memory',
    };
  }

  async isLimited(identifier: string, now = Date.now()): Promise<RateCheckResult> {
    const windowSec = Math.ceil(this.windowMs / 1000);
    const scopedKey = `ratelimit:${this.namespace}:${identifier}`;
    if (this.redisPool && this.redisPool.isConfigured()) {
      try {
        const windowStart = now - this.windowMs;
        const responses = await this.redisPool.executePipeline([
          ['MULTI'],
          ['ZREMRANGEBYSCORE', scopedKey, '0', String(windowStart)],
          ['ZCARD', scopedKey],
          ['ZRANGE', scopedKey, '0', '0', 'WITHSCORES'],
          ['EXEC'],
        ]);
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
        return this.isLimitedInMemory(scopedKey, now);
      }
    }
    return this.isLimitedInMemory(scopedKey, now);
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
        const responses = await this.redisPool.executePipeline([
          ['MULTI'],
          ['ZREMRANGEBYSCORE', scopedKey, '0', String(windowStart)],
          ['ZCARD', scopedKey],
          ['ZADD', scopedKey, String(now), member],
          ['PEXPIRE', scopedKey, String(this.windowMs + 1000)],
          ['ZRANGE', scopedKey, '0', '0', 'WITHSCORES'],
          ['EXEC'],
        ]);

        const execResult = responses[responses.length - 1];
        if (!Array.isArray(execResult) || execResult.length < 5) {
          throw new Error('Unexpected Redis EXEC response');
        }

        const priorCount = Number(execResult[1]) || 0;
        const oldestPair = execResult[4];
        const oldestScore =
          Array.isArray(oldestPair) && oldestPair.length >= 2 ? Number(oldestPair[1]) || now : now;

        if (priorCount >= this.maxRequests) {
          await this.redisPool.executeCommand(['ZREM', scopedKey, member]).catch(() => undefined);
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
          remaining: Math.max(0, this.maxRequests - (priorCount + 1)),
          resetSec,
          retryAfterSec: 0,
          windowSec,
          backend: 'redis',
        };
      } catch {
        // Fail open to bounded in-memory LRU limiter if Redis is transiently unreachable
        return this.checkInMemory(scopedKey, now);
      }
    }

    return this.checkInMemory(scopedKey, now);
  }
}

export function createRateLimiter(options: RateLimiterOptions): SlidingWindowRateLimiter {
  return new SlidingWindowRateLimiter(options);
}
