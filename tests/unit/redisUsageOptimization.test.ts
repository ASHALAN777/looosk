import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import {
  AI_WORKER_DRAIN_DELAY_SEC,
  AI_WORKER_STALLED_INTERVAL_MS,
  parseAiWorkerDrainDelaySec,
  parseAiWorkerStalledIntervalMs,
  type AiQueueManager,
} from '../../src/lib/aiQueue';
import {
  createFixedWindowRateLimiter,
  createRedisExpressRateLimitStore,
} from '../../src/lib/rateLimiter';
import { parseRedisUrl } from '../../src/lib/redisConfig';
import {
  AiUserLockManager,
  createPooledRedisLockBackend,
} from '../../src/lib/redisLock';
import { createRedisPool, type RedisSocketLike } from '../../src/lib/redisPool';
import {
  getRedisTelemetrySnapshot,
  resetRedisTelemetry,
} from '../../src/lib/redisTelemetry';
import { createWorkspaceDistributedLockRunner } from '../../src/lib/oauthPendingStateStore';

class InstrumentedRespSocket extends EventEmitter implements RedisSocketLike {
  destroyed = false;

  constructor(private readonly responder: (payload: string) => string | null) {
    super();
    queueMicrotask(() => {
      if (!this.destroyed) {
        this.emit('connect');
        this.emit('secureConnect');
      }
    });
  }

  setTimeout(): void {}

  write(data: string | Uint8Array): boolean {
    const str = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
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

function parseRespCommands(payload: string): string[][] {
  const lines = payload.split('\r\n');
  const cmds: string[][] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]?.startsWith('*')) {
      const argc = Number(lines[i].slice(1));
      const args: string[] = [];
      i++;
      for (let a = 0; a < argc && i + 1 < lines.length; a++) {
        i++;
        args.push(lines[i] ?? '');
        i++;
      }
      if (args.length > 0) cmds.push(args);
    } else {
      i++;
    }
  }
  return cmds;
}

function createFakeRedisRecorder() {
  const kv = new Map<string, string>();
  const recorded: string[][] = [];

  const responder = (payload: string): string => {
    const cmds = parseRespCommands(payload);
    let out = '';
    for (const args of cmds) {
      const op = (args[0] || '').toUpperCase();
      if (op !== 'AUTH' && op !== 'SELECT') {
        recorded.push(args);
      }
      if (op === 'AUTH' || op === 'SELECT') {
        out += '+OK\r\n';
      } else if (op === 'PING') {
        out += '+PONG\r\n';
      } else if (op === 'INCR') {
        const next = (Number(kv.get(args[1])) || 0) + 1;
        kv.set(args[1], String(next));
        out += `:${next}\r\n`;
      } else if (op === 'PEXPIRE') {
        out += ':1\r\n';
      } else if (op === 'SET') {
        const key = args[1];
        const val = args[2] ?? '';
        const hasNx = args.some((a) => a.toUpperCase() === 'NX');
        if (hasNx && kv.has(key)) {
          out += '$-1\r\n';
        } else {
          kv.set(key, val);
          out += '+OK\r\n';
        }
      } else if (op === 'EVAL') {
        const script = args[1] || '';
        const key = args[3];
        const token = args[4];
        if (kv.get(key) === token) {
          if (script.includes('"del"')) kv.delete(key);
          out += ':1\r\n';
        } else {
          out += ':0\r\n';
        }
      } else {
        out += '+OK\r\n';
      }
    }
    return out;
  };

  return { kv, recorded, responder };
}

describe('Upstash Redis Command Consumption Optimizations', () => {
  afterEach(() => {
    resetRedisTelemetry();
  });

  it('removes dead QueueEvents stream poller and sets idle-safe drainDelay (300s) & stalledInterval (300s)', async () => {
    expect(AI_WORKER_DRAIN_DELAY_SEC).toBe(300);
    expect(AI_WORKER_STALLED_INTERVAL_MS).toBe(300_000);
    expect(parseAiWorkerDrainDelaySec({})).toBe(300);
    expect(parseAiWorkerDrainDelaySec({ AI_WORKER_DRAIN_DELAY_SEC: '120' })).toBe(120);
    expect(parseAiWorkerDrainDelaySec({ AI_WORKER_DRAIN_DELAY_SEC: '1' })).toBe(5);
    expect(parseAiWorkerDrainDelaySec({ AI_WORKER_DRAIN_DELAY_SEC: '9999' })).toBe(600);
    expect(parseAiWorkerStalledIntervalMs({})).toBe(300_000);
    expect(parseAiWorkerStalledIntervalMs({ AI_WORKER_STALLED_INTERVAL_MS: '180000' })).toBe(180_000);
    expect(parseAiWorkerStalledIntervalMs({ AI_WORKER_STALLED_INTERVAL_MS: '1000' })).toBe(30_000);

    const aiQueueSrc = await fs.readFile(path.resolve('src/lib/aiQueue.ts'), 'utf8');
    expect(aiQueueSrc).not.toMatch(/import[^;]*QueueEvents/);
    expect(aiQueueSrc).not.toContain('new QueueEvents');
    expect(aiQueueSrc).toContain('drainDelay');
    expect(aiQueueSrc).toContain('keepAlive: 30_000');

    const aiWorkerSrc = await fs.readFile(path.resolve('src/workers/aiWorker.ts'), 'utf8');
    expect(aiWorkerSrc).toContain('LOCK_RENEW_INTERVAL_MS = 60_000');
    expect(aiWorkerSrc).toContain('drainDelay: parseAiWorkerDrainDelaySec()');

    const serverSrc = await fs.readFile(path.resolve('server.ts'), 'utf8');
    expect(serverSrc).toContain("process.env.AI_DISABLE_IN_PROCESS_WORKER !== 'true'");
  });

  it('FixedWindowRateLimiter and express store emit only 2 Redis ops ([INCR, PEXPIRE NX]) with zero Lua/PTTL', async () => {
    resetRedisTelemetry();
    const fake = createFakeRedisRecorder();
    const pool = createRedisPool({
      config: parseRedisUrl('redis://localhost:6379/0', { minConnections: 1, maxConnections: 2 }),
      socketFactory: () => new InstrumentedRespSocket(fake.responder),
    });

    const fw = createFixedWindowRateLimiter({
      namespace: 'global-api',
      windowMs: 60_000,
      maxRequests: 2,
      redisPool: pool,
    });

    const r1 = await fw.check('user_1', 120_000);
    const r2 = await fw.check('user_1', 120_500);
    const r3 = await fw.check('user_1', 121_000);

    expect(r1.allowed).toBe(true);
    expect(r1.remaining).toBe(1);
    expect(r2.allowed).toBe(true);
    expect(r2.remaining).toBe(0);
    expect(r3.allowed).toBe(false);
    expect(r3.backend).toBe('redis');

    // 3 checks * 2 commands = 6 total commands (no EVAL, no ZRANGE, no PTTL)
    expect(fake.recorded.map((c) => c[0])).toEqual([
      'INCR',
      'PEXPIRE',
      'INCR',
      'PEXPIRE',
      'INCR',
      'PEXPIRE',
    ]);

    fake.recorded.length = 0;
    const store = createRedisExpressRateLimitStore({
      redisPool: pool,
      prefix: 'route-opt',
      windowMs: 60_000,
    });
    const h1 = await store.increment('ip_1');
    expect(h1.totalHits).toBe(1);
    expect(fake.recorded.map((c) => c[0])).toEqual(['INCR', 'PEXPIRE']);

    const tel = getRedisTelemetrySnapshot();
    expect(tel.byComponent.rateLimiter.commands).toBe(8);
    expect(tel.byCommand.EVAL).toBeUndefined();
    expect(tel.byCommand.PTTL).toBeUndefined();

    await pool.drain();
  });

  it('createPooledRedisLockBackend shares RedisConnectionPool with atomic ownership checks and safe close()', async () => {
    resetRedisTelemetry();
    const fake = createFakeRedisRecorder();
    const pool = createRedisPool({
      config: parseRedisUrl('redis://localhost:6379/0', { minConnections: 1, maxConnections: 2 }),
      socketFactory: () => new InstrumentedRespSocket(fake.responder),
    });

    const aiLockMgr = new AiUserLockManager(createPooledRedisLockBackend(pool, 'aiLock'));
    const driveLockBackend = createPooledRedisLockBackend(pool, 'driveLock');

    const lockA = await aiLockMgr.acquire({ workspaceId: 'ws_1', uid: 'u_1', ttlMs: 30_000 });
    expect(lockA.acquired).toBe(true);

    // Same user blocked; different tenant allowed
    const dupA = await aiLockMgr.acquire({ workspaceId: 'ws_1', uid: 'u_1', ttlMs: 30_000 });
    expect(dupA.acquired).toBe(false);
    expect(dupA.error).toBe('busy');

    // Separate driveLock key via the exact same pool
    expect(await driveLockBackend.setNxPx('veylo:drive:ws_1', 'tok_drive_1', 30_000)).toBe(true);
    expect(await driveLockBackend.compareAndExtend('veylo:drive:ws_1', 'wrong_tok', 30_000)).toBe(false);
    expect(await driveLockBackend.compareAndDelete('veylo:drive:ws_1', 'tok_drive_1')).toBe(true);

    // Closing lock manager must NOT drain the shared pool
    await aiLockMgr.close();
    await driveLockBackend.close();
    expect(await pool.ping()).toBe(true);

    const tel = getRedisTelemetrySnapshot();
    expect(tel.byComponent.aiLock.commands).toBeGreaterThanOrEqual(2);
    expect(tel.byComponent.driveLock.commands).toBeGreaterThanOrEqual(3);
    expect(tel.byComponent.healthCheck.commands).toBe(1);

    await pool.drain();
  });

  it('bypasses Redis rate-limiter on /api/health and /api/ready probes and caches /api/ready Redis PING & telemetry for 10s', async () => {
    resetRedisTelemetry();
    const fake = createFakeRedisRecorder();
    const pool = createRedisPool({
      config: parseRedisUrl('redis://svc:super-secret-pass@localhost:6379/0', {
        minConnections: 1,
        maxConnections: 2,
      }),
      socketFactory: () => new InstrumentedRespSocket(fake.responder),
    });

    let queueTelemetryCalls = 0;
    const mockAiQueue: AiQueueManager = {
      isConfigured: () => true,
      isHealthy: async () => true,
      enqueue: async (d) => ({ jobId: d.jobId, mode: 'redis' }),
      cancelIfQueued: async () => 'active_or_missing',
      getTelemetry: async () => {
        queueTelemetryCalls += 1;
        return {
          configured: true,
          connected: true,
          mode: 'redis',
          tls: false,
          concurrency: 40,
          waiting: 0,
          active: 0,
          delayed: 0,
          failed: 0,
          completed: 0,
          workerRunning: true,
          workerReady: true,
          workerError: null,
        };
      },
      close: async () => undefined,
    };

    const app = await createApp({
      enableVite: false,
      redisPool: pool,
      aiQueueManager: mockAiQueue,
    });

    // Clear initial telemetry before hitting liveness/readiness probes
    fake.recorded.length = 0;
    resetRedisTelemetry();

    // 5 health checks + 4 readiness checks
    for (let i = 0; i < 5; i++) {
      const healthRes = await request(app).get('/api/health').expect(200);
      expect(healthRes.headers['ratelimit-limit']).toBeDefined();
    }
    let lastReadyBody: Record<string, unknown> = {};
    for (let i = 0; i < 4; i++) {
      const readyRes = await request(app).get('/api/ready').expect(200);
      lastReadyBody = readyRes.body as Record<string, unknown>;
    }

    // Zero Redis rate-limit commands across all 9 probe calls!
    const rateLimiterOps = fake.recorded.filter((c) => c[0] === 'INCR' || c[0] === 'EVAL');
    expect(rateLimiterOps).toHaveLength(0);

    // /api/ready executed only 1 cached PING and 1 cached getTelemetry() across all 4 calls
    const pingOps = fake.recorded.filter((c) => c[0] === 'PING');
    expect(pingOps).toHaveLength(1);
    expect(queueTelemetryCalls).toBe(1);

    // Instrumentation is exposed cleanly without leaking credentials
    const serialized = JSON.stringify(lastReadyBody);
    expect(serialized).not.toContain('super-secret-pass');
    expect(lastReadyBody.redisCommandStats).toMatchObject({
      totalCommands: expect.any(Number),
      byComponent: expect.objectContaining({
        healthCheck: expect.objectContaining({ commands: 1, reads: 1 }),
        rateLimiter: expect.objectContaining({ commands: 0 }),
      }),
    });

    await pool.drain();
  });

  it('captures sanitized Redis command errors in lastConnectionError and recentErrors without leaking secrets', async () => {
    resetRedisTelemetry();
    const pool = createRedisPool({
      config: parseRedisUrl('redis://svc:ultra-secret-pw@localhost:6379/0', {
        minConnections: 1,
        maxConnections: 1,
      }),
      socketFactory: () =>
        new InstrumentedRespSocket((payload) => {
          const cmds = parseRespCommands(payload);
          let out = '';
          for (const args of cmds) {
            const op = (args[0] || '').toUpperCase();
            if (op === 'AUTH' || op === 'SELECT') out += '+OK\r\n';
            else out += '-ERR WRONGPASS invalid password for ultra-secret-pw\r\n';
          }
          return out;
        }),
    });

    await expect(pool.executeCommand(['INCR', 'k:1'], 'rateLimiter')).rejects.toThrow(/WRONGPASS/);
    const lastErr = pool.getLastError() || '';
    expect(lastErr).toContain('WRONGPASS');
    expect(lastErr).not.toContain('ultra-secret-pw');

    const tel = getRedisTelemetrySnapshot();
    expect(tel.recentErrors).toHaveLength(1);
    expect(tel.recentErrors[0]).toMatchObject({
      component: 'rateLimiter',
      count: 1,
    });
    expect(tel.recentErrors[0].message).not.toContain('ultra-secret-pw');

    await pool.drain();
  });

  it('uses bounded exponential backoff on contended Drive provisioning locks to reduce Redis write polling', async () => {
    let setCalls = 0;
    const lockRunner = createWorkspaceDistributedLockRunner({
      lockBackend: {
        async setNxPx() {
          setCalls += 1;
          return false;
        },
        async compareAndDelete() {
          return false;
        },
        async compareAndExtend() {
          return false;
        },
        async ping() {
          return true;
        },
        async close() {},
      },
      ttlMs: 5_000,
      waitTimeoutMs: 1_000,
      pollIntervalMs: 150,
    });

    await expect(lockRunner('ws_contended', async () => 'ok')).rejects.toMatchObject({
      code: 'DRIVE_PROVISION_LOCK_BUSY',
    });
    // With exponential backoff (150ms -> 300ms -> 600ms), 1s window makes ~3-4 calls instead of ~14 fixed-75ms polls
    expect(setCalls).toBeGreaterThanOrEqual(2);
    expect(setCalls).toBeLessThanOrEqual(5);
  });
});
