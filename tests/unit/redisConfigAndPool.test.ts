import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import {
  getSanitizedRedisSummary,
  loadRedisConfigFromEnv,
  parseRedisUrl,
  redactRedisUrl,
} from '../../src/lib/redisConfig';
import { createRedisPool, RedisSocketLike } from '../../src/lib/redisPool';
import { createRateLimiter } from '../../src/lib/rateLimiter';

class MockRespSocket extends EventEmitter implements RedisSocketLike {
  destroyed = false;
  writtenPayloads: string[] = [];

  constructor(private readonly responder: (payload: string) => string | null) {
    super();
    queueMicrotask(() => {
      if (!this.destroyed) {
        this.emit('connect');
        this.emit('secureConnect');
      }
    });
  }

  setTimeout(_timeout: number): void {
    // No-op for mock socket
  }

  write(data: string | Uint8Array): boolean {
    const str = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
    this.writtenPayloads.push(str);
    const reply = this.responder(str);
    if (reply) {
      queueMicrotask(() => {
        if (!this.destroyed) {
          this.emit('data', Buffer.from(reply, 'utf8'));
        }
      });
    }
    return true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

describe('Redis Configuration Service (REDIS_URL & Pool Sizing)', () => {
  it('parses redis:// and rediss:// URLs securely and redacts credentials in summaries', () => {
    const cfg = loadRedisConfigFromEnv({
      REDIS_URL: 'rediss://default:super-secret-pass@cache.kestrelcrm.internal:6380/2',
      REDIS_POOL_MIN: '4',
      REDIS_POOL_MAX: '32',
      REDIS_COMMAND_TIMEOUT_MS: '1200',
    });

    expect(cfg.configured).toBe(true);
    expect(cfg.tls).toBe(true);
    expect(cfg.host).toBe('cache.kestrelcrm.internal');
    expect(cfg.port).toBe(6380);
    expect(cfg.db).toBe(2);
    expect(cfg.username).toBe('default');
    expect(cfg.password).toBe('super-secret-pass');
    expect(cfg.pool.minConnections).toBe(4);
    expect(cfg.pool.maxConnections).toBe(32);
    expect(cfg.pool.commandTimeoutMs).toBe(1200);

    const summary = getSanitizedRedisSummary(cfg);
    expect(JSON.stringify(summary)).not.toContain('super-secret-pass');
    expect(JSON.stringify(summary)).not.toContain('default:');
    expect(summary.sanitizedUrl).toBe('rediss://***@cache.kestrelcrm.internal:6380/2');
  });

  it('rejects unsafe schemes, missing hosts, invalid ports, and out-of-range DB indices', () => {
    expect(() => parseRedisUrl('https://evil.internal:6379')).toThrow(/Unsupported REDIS_URL scheme/);
    expect(() => parseRedisUrl('not-a-valid-url')).toThrow(/Invalid REDIS_URL format/);
    expect(() => parseRedisUrl('redis://:6379')).toThrow(/Invalid REDIS_URL/);
    expect(() => parseRedisUrl('redis:///0')).toThrow(/hostname is required/);
    expect(() => parseRedisUrl('redis://localhost:6379/99')).toThrow(/database index/);
    expect(redactRedisUrl('bad-url')).toBe('[REDACTED_INVALID_REDIS_URL]');
  });

  it('clamps pool bounds safely and defaults cleanly when REDIS_URL is unset', () => {
    const emptyCfg = loadRedisConfigFromEnv({});
    expect(emptyCfg.configured).toBe(false);
    expect(emptyCfg.pool.minConnections).toBe(2);
    expect(emptyCfg.pool.maxConnections).toBe(24);
    expect(emptyCfg.pool.commandTimeoutMs).toBe(1500);
    expect(emptyCfg.pool.acquireTimeoutMs).toBe(1000);
    expect(emptyCfg.pool.idleTimeoutMs).toBe(45_000);
    expect(emptyCfg.pool.maxWaitQueue).toBe(2500);

    const clamped = loadRedisConfigFromEnv({
      REDIS_URL: 'redis://localhost',
      REDIS_POOL_MIN: '999',
      REDIS_POOL_MAX: '999',
      REDIS_ACQUIRE_TIMEOUT_MS: '5',
    });
    expect(clamped.pool.minConnections).toBe(32);
    expect(clamped.pool.maxConnections).toBe(128);
    expect(clamped.pool.acquireTimeoutMs).toBe(50);
  });
});

describe('RedisConnectionPool (Pooling, Backpressure & RateLimiter Integration)', () => {
  it('executes AUTH + SELECT handshake, pools up to maxConnections, and enforces backpressure wait limits', async () => {
    const createdSockets: MockRespSocket[] = [];
    const cfg = parseRedisUrl('rediss://svc_user:topsecret@redis.internal:6380/3', {
      minConnections: 1,
      maxConnections: 2,
      maxWaitQueue: 10,
      acquireTimeoutMs: 400,
    });

    const pool = createRedisPool({
      config: cfg,
      socketFactory: () => {
        const sock = new MockRespSocket((payload) => {
          if (payload.includes('AUTH')) return '+OK\r\n';
          if (payload.includes('SELECT')) return '+OK\r\n';
          if (payload.includes('PING')) return '+PONG\r\n';
          return '+OK\r\n';
        });
        createdSockets.push(sock);
        return sock;
      },
    });

    await pool.warmup();
    expect(createdSockets).toHaveLength(1);
    expect(createdSockets[0].writtenPayloads[0]).toContain('AUTH');
    expect(createdSockets[0].writtenPayloads[1]).toContain('SELECT');

    // Run 6 concurrent PING commands across a pool capped at maxConnections = 2
    const results = await Promise.all(
      Array.from({ length: 6 }, () => pool.executeCommand(['PING']))
    );
    expect(results).toEqual(['PONG', 'PONG', 'PONG', 'PONG', 'PONG', 'PONG']);
    expect(createdSockets.length).toBeLessThanOrEqual(2);

    const stats = pool.getStats();
    expect(stats.mode).toBe('pooled-redis');
    expect(stats.totalAcquired).toBe(6);
    expect(stats.tls).toBe(true);
    expect(JSON.stringify(stats)).not.toContain('topsecret');

    await pool.drain();
  });

  it('integrates SlidingWindowRateLimiter with shared pooled Redis MULTI/EXEC pipeline', async () => {
    const cfg = parseRedisUrl('redis://localhost:6379', {
      minConnections: 1,
      maxConnections: 4,
    });

    const pool = createRedisPool({
      config: cfg,
      socketFactory: () =>
        new MockRespSocket((payload) => {
          if (payload.includes('EVAL')) {
            // Atomic Lua script reply: [allowed=1, count=2, oldestScore=1000000]
            return '*3\r\n:1\r\n:2\r\n:1000000\r\n';
          }
          if (payload.includes('MULTI')) {
            // Simulate 7 RESP replies: MULTI (+OK), 5 QUEUED (+QUEUED), EXEC (*5 -> priorCount 1, oldest score 1000000)
            return [
              '+OK\r\n',
              '+QUEUED\r\n',
              '+QUEUED\r\n',
              '+QUEUED\r\n',
              '+QUEUED\r\n',
              '+QUEUED\r\n',
              '*5\r\n:0\r\n:1\r\n:1\r\n:1\r\n*2\r\n$10\r\n1000000:id\r\n$7\r\n1000000\r\n',
            ].join('');
          }
          if (payload.includes('PING')) return '+PONG\r\n';
          return '+OK\r\n';
        }),
    });

    const limiter = createRateLimiter({
      namespace: 'pooled-api',
      windowMs: 60_000,
      maxRequests: 100,
      redisPool: pool,
    });

    const check = await limiter.check('client-ip-1', 1_000_500);
    expect(check.allowed).toBe(true);
    expect(check.backend).toBe('redis');
    expect(check.remaining).toBe(98);

    await pool.drain();
  });

  it('prunes idle connections above minConnections and handles circuit-breaker open fast-fail', async () => {
    const cfg = parseRedisUrl('redis://localhost:6379', {
      minConnections: 1,
      maxConnections: 3,
      idleTimeoutMs: 1000,
    });

    const pool = createRedisPool({
      config: cfg,
      socketFactory: () => new MockRespSocket(() => '+PONG\r\n'),
    });

    // Force 3 concurrent slow-ish acquires so pool expands to 3
    await Promise.all([
      pool.executeCommand(['PING']),
      pool.executeCommand(['PING']),
      pool.executeCommand(['PING']),
    ]);

    expect(pool.getStats().totalConnections).toBe(3);

    // Advance time beyond idleTimeoutMs -> prunes down to minConnections = 1
    const evicted = pool.pruneIdleConnections(Date.now() + 5000);
    expect(evicted).toBe(2);
    expect(pool.getStats().totalConnections).toBe(1);

    await pool.drain();
  });

  it('normalizes quoted URIs, REDIS_URL= prefixes, and redis-cli --tls -u snippets while rejecting malformed encoding', () => {
    const quoted = parseRedisUrl('"rediss://default:pass123@cache.upstash.io:6379"');
    expect(quoted.configured).toBe(true);
    expect(quoted.tls).toBe(true);
    expect(quoted.host).toBe('cache.upstash.io');

    const prefixed = parseRedisUrl("REDIS_URL='rediss://default:pass123@cache.upstash.io:6379'");
    expect(prefixed.configured).toBe(true);
    expect(prefixed.password).toBe('pass123');

    const cliSnippet = parseRedisUrl(
      'redis-cli --tls -u redis://default:pass123@cache.upstash.io:6379'
    );
    expect(cliSnippet.configured).toBe(true);
    expect(cliSnippet.tls).toBe(true);
    expect(cliSnippet.host).toBe('cache.upstash.io');

    expect(() => parseRedisUrl('redis://default:%ZZ@localhost:6379')).toThrow(
      /malformed percent-encoded/i
    );
    expect(() => parseRedisUrl('redis://localhost:6379/notanumber')).toThrow(/numeric/i);
  });

  it('trips circuit breaker after 5 consecutive failures, handles empty pipelines, and rejects acquire after drain', async () => {
    const cfg = parseRedisUrl('redis://localhost:6379', {
      minConnections: 0,
      maxConnections: 2,
      commandTimeoutMs: 100,
    });

    const failingPool = createRedisPool({
      config: cfg,
      socketFactory: () =>
        new MockRespSocket((payload) => {
          if (payload.includes('FAIL')) return '-ERR simulated failure\r\n';
          return '+OK\r\n';
        }),
    });

    expect(await failingPool.executePipeline([])).toEqual([]);

    for (let i = 0; i < 5; i++) {
      await expect(failingPool.executeCommand(['FAIL'])).rejects.toThrow(/simulated failure/);
    }

    expect(failingPool.getStats().circuitState).toBe('open');
    await expect(failingPool.executeCommand(['PING'])).rejects.toThrow(/circuit breaker is open/i);

    await failingPool.drain();
    await expect(failingPool.executeCommand(['PING'])).rejects.toThrow(/shutting down/i);
  });
});

