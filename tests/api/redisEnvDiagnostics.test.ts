import { EventEmitter } from 'node:events';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server';
import {
  inspectRedisEnvDiagnostics,
  parseRedisUrl,
  sanitizeRedisErrorMessage,
} from '../../src/lib/redisConfig';
import { createBullMqRedisConnection } from '../../src/lib/aiQueue';
import { createIoRedisLockBackend } from '../../src/lib/redisLock';
import { createRedisPool, type RedisSocketLike } from '../../src/lib/redisPool';

const savedEnv: Record<string, string | undefined> = {};
const TRACKED_KEYS = [
  'REDIS_URL',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'UPSTASH_REDIS_URL',
  'REDIS_PRIVATE_URL',
  'redis_url',
];

function snapshotEnv() {
  for (const key of TRACKED_KEYS) {
    savedEnv[key] = process.env[key];
  }
}

function restoreEnv() {
  for (const key of TRACKED_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

describe('Redis environment diagnostics & safe Upstash rediss:// handling', () => {
  afterEach(() => {
    restoreEnv();
    vi.restoreAllMocks();
  });

  it('distinguishes missing, empty, invalid, and configured REDIS_URL and reports alternate key names without values', () => {
    const missing = inspectRedisEnvDiagnostics({
      UPSTASH_REDIS_REST_URL: 'https://secret-instance.upstash.io',
      UPSTASH_REDIS_REST_TOKEN: 'super-secret-rest-token',
      REDIS_PRIVATE_URL: 'redis://default:priv-pass@priv.internal:6379',
      redis_url: 'rediss://default:lower-pass@lower.upstash.io:6379',
    });
    expect(missing.status).toBe('missing');
    expect(missing.present).toBe(false);
    expect(missing.nonEmpty).toBe(false);
    expect(missing.error).toBeNull();
    expect(missing.detectedAlternateKeys).toEqual([
      'REDIS_PRIVATE_URL',
      'UPSTASH_REDIS_REST_TOKEN',
      'UPSTASH_REDIS_REST_URL',
      'redis_url',
    ]);
    const serialized = JSON.stringify(missing);
    expect(serialized).not.toContain('super-secret-rest-token');
    expect(serialized).not.toContain('priv-pass');
    expect(serialized).not.toContain('lower-pass');

    const empty = inspectRedisEnvDiagnostics({ REDIS_URL: '   ' });
    expect(empty.status).toBe('empty');
    expect(empty.present).toBe(true);
    expect(empty.nonEmpty).toBe(false);
    expect(empty.error).toMatch(/empty or whitespace/i);

    const invalid = inspectRedisEnvDiagnostics({
      REDIS_URL: 'https://my-db.upstash.io',
    });
    expect(invalid.status).toBe('invalid');
    expect(invalid.present).toBe(true);
    expect(invalid.nonEmpty).toBe(true);
    expect(invalid.error).toMatch(/Unsupported REDIS_URL scheme/i);

    const upstashTls = inspectRedisEnvDiagnostics({
      REDIS_URL: 'rediss://default:tok123@example.upstash.io:6379',
    });
    expect(upstashTls.status).toBe('configured');
    expect(upstashTls.config.configured).toBe(true);
    expect(upstashTls.config.tls).toBe(true);
    expect(upstashTls.config.host).toBe('example.upstash.io');
    expect(upstashTls.config.port).toBe(6379);
  });

  it('scrubs passwords, usernames, tokens, and URLs from Redis error messages', () => {
    const scrubbed = sanitizeRedisErrorMessage(
      new Error(
        'Failed connecting to rediss://svc:mySecretPass@cache.upstash.io:6379 with AUTH default mySecretPass'
      ),
      { username: 'svc', password: 'mySecretPass' }
    );
    expect(scrubbed).not.toContain('mySecretPass');
    expect(scrubbed).not.toContain('cache.upstash.io');
    expect(scrubbed).not.toContain('svc:');
    expect(scrubbed).toContain('[REDACTED');
  });

  it('surfaces missing + alternate keys on /api/ready without exposing secrets', async () => {
    snapshotEnv();
    delete process.env.REDIS_URL;
    process.env.UPSTASH_REDIS_REST_URL = 'https://secret.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'top-secret-token-xyz';

    const app = await createApp({ enableVite: false });
    const res = await request(app).get('/api/ready').expect(200);

    expect(res.body.redisEnvPresent).toBe(false);
    expect(res.body.redisConfigStatus).toBe('missing');
    expect(res.body.redisConfigError).toBeNull();
    expect(res.body.redisConnectionError).toBeNull();
    expect(res.body.redisAlternateEnvKeysPresent).toEqual([
      'UPSTASH_REDIS_REST_TOKEN',
      'UPSTASH_REDIS_REST_URL',
    ]);
    expect(JSON.stringify(res.body)).not.toContain('top-secret-token-xyz');
    expect(JSON.stringify(res.body)).not.toContain('secret.upstash.io');
  });

  it('does not crash startup when REDIS_URL is invalid (e.g. https:// Upstash REST URL) and exposes clear diagnostics', async () => {
    snapshotEnv();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    process.env.REDIS_URL = 'https://wrong-rest-url.upstash.io';

    expect(createBullMqRedisConnection('producer')).toBeNull();
    expect(createIoRedisLockBackend()).toBeNull();

    const app = await createApp({ enableVite: false });
    const res = await request(app).get('/api/ready').expect(200);

    expect(res.body.redisEnvPresent).toBe(true);
    expect(res.body.redisConfigStatus).toBe('invalid');
    expect(res.body.redisConfigError).toMatch(/Unsupported REDIS_URL scheme/i);
    expect(res.body.redisPool.configured).toBe(false);
    expect(res.body.redisPool.mode).toBe('memory-fallback');
    expect(JSON.stringify(res.body)).not.toContain('wrong-rest-url.upstash.io');
    expect(errSpy).toHaveBeenCalled();
  });

  it('captures redacted warmup connection error instead of silently swallowing it', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cfg = parseRedisUrl('rediss://default:secretPw99@broken.upstash.io:6379', {
      minConnections: 1,
      maxConnections: 2,
      connectTimeoutMs: 500,
    });
    const pool = createRedisPool({
      config: cfg,
      socketFactory: () => {
        const sock = new EventEmitter() as RedisSocketLike;
        sock.setTimeout = () => undefined;
        sock.write = () => false;
        sock.destroy = () => {
          sock.destroyed = true;
        };
        queueMicrotask(() => {
          sock.emit('error', new Error('ECONNREFUSED secretPw99 rediss://default:secretPw99@broken.upstash.io:6379'));
        });
        return sock;
      },
    });

    await pool.warmup();
    const lastErr = pool.getLastError();
    expect(lastErr).toBeTruthy();
    expect(lastErr).not.toContain('secretPw99');
    expect(lastErr).not.toContain('broken.upstash.io');
    expect(warnSpy).toHaveBeenCalledTimes(1);

    await pool.drain();
  });
});
