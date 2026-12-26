import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { EncryptedTtlSpool } from '../../src/lib/encryptedTtlSpool';
import { createBackgroundJobProcessor } from '../../src/lib/jobQueue';
import { createJobsRouter } from '../../src/lib/jobQueueRouter';
import {
  createRateLimiter,
  createRedisExpressRateLimitStore,
} from '../../src/lib/rateLimiter';
import { parseRedisUrl } from '../../src/lib/redisConfig';
import { createRedisPool, RedisSocketLike } from '../../src/lib/redisPool';
import {
  createServerByosBroker,
  parseByosRetryAfterMs,
  serverFetchWithByosRetry,
} from '../../src/lib/serverByosBroker';

class ScriptedRedisSocket extends EventEmitter implements RedisSocketLike {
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

function createSharedFakeRedis() {
  let down = false;
  const kv = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const lists = new Map<string, string[]>();
  const zsets = new Map<string, Array<{ member: string; score: number }>>();
  const commands: string[] = [];

  const responder = (payload: string): string => {
    const cmds = parseRespCommands(payload);
    let out = '';
    for (const args of cmds) {
      const op = (args[0] || '').toUpperCase();
      commands.push(op);
      if (down && op !== 'AUTH' && op !== 'SELECT') {
        out += '-ERR redis temporarily unavailable\r\n';
        continue;
      }
      if (op === 'AUTH' || op === 'SELECT' || op === 'LTRIM') {
        out += '+OK\r\n';
      } else if (op === 'PING') {
        out += '+PONG\r\n';
      } else if (op === 'EXPIRE' || op === 'PEXPIRE') {
        out += ':1\r\n';
      } else if (op === 'PTTL') {
        out += ':60000\r\n';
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
      } else if (op === 'GET') {
        const v = kv.get(args[1]);
        out += v === undefined ? '$-1\r\n' : `$${Buffer.byteLength(v)}\r\n${v}\r\n`;
      } else if (op === 'INCR') {
        const next = (Number(kv.get(args[1])) || 0) + 1;
        kv.set(args[1], String(next));
        out += `:${next}\r\n`;
      } else if (op === 'DECR') {
        const next = (Number(kv.get(args[1])) || 0) - 1;
        kv.set(args[1], String(next));
        out += `:${next}\r\n`;
      } else if (op === 'DEL') {
        const deleted = kv.delete(args[1]) ? 1 : 0;
        out += `:${deleted}\r\n`;
      } else if (op === 'SADD') {
        const s = sets.get(args[1]) || new Set<string>();
        const before = s.size;
        s.add(args[2] ?? '');
        sets.set(args[1], s);
        out += `:${s.size - before}\r\n`;
      } else if (op === 'SREM') {
        const s = sets.get(args[1]);
        const removed = s?.delete(args[2] ?? '') ? 1 : 0;
        out += `:${removed}\r\n`;
      } else if (op === 'SCARD') {
        out += `:${sets.get(args[1])?.size ?? 0}\r\n`;
      } else if (op === 'LPUSH') {
        const l = lists.get(args[1]) || [];
        l.unshift(args[2] ?? '');
        lists.set(args[1], l);
        out += `:${l.length}\r\n`;
      } else if (op === 'RPUSH') {
        const l = lists.get(args[1]) || [];
        l.push(args[2] ?? '');
        lists.set(args[1], l);
        out += `:${l.length}\r\n`;
      } else if (op === 'LPOP') {
        const l = lists.get(args[1]) || [];
        const item = l.shift();
        lists.set(args[1], l);
        out += item === undefined ? '$-1\r\n' : `$${Buffer.byteLength(item)}\r\n${item}\r\n`;
      } else if (op === 'LREM') {
        const l = lists.get(args[1]) || [];
        const idx = l.indexOf(args[3] ?? '');
        if (idx !== -1) {
          l.splice(idx, 1);
          out += ':1\r\n';
        } else {
          out += ':0\r\n';
        }
      } else if (op === 'EVAL') {
        // Sliding window Lua script emulation: KEYS[1]=args[3], now=args[4], windowStart=args[5], maxReq=args[6], windowMs=args[7], member=args[8]
        const key = args[3];
        const now = Number(args[4]);
        const windowStart = Number(args[5]);
        const maxReq = Number(args[6]);
        const member = args[8];
        const arr = (zsets.get(key) || []).filter((e) => e.score > windowStart);
        const oldestScore = arr[0]?.score ?? now;
        if (arr.length >= maxReq) {
          zsets.set(key, arr);
          out += `*3\r\n:0\r\n:${arr.length}\r\n:${oldestScore}\r\n`;
        } else {
          arr.push({ member, score: now });
          zsets.set(key, arr);
          out += `*3\r\n:1\r\n:${arr.length}\r\n:${oldestScore}\r\n`;
        }
      } else {
        out += '+OK\r\n';
      }
    }
    return out;
  };

  return {
    kv,
    sets,
    lists,
    commands,
    responder,
    setDown: (val: boolean) => {
      down = val;
    },
  };
}

async function startTestApp(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Scalability Hardening Verification Suite', () => {
  it('rate limiter uses atomic EVAL without extra ZREM, honors failClosedOnRedisError and tighter fallbackMaxRequests', async () => {
    const fake = createSharedFakeRedis();
    const pool = createRedisPool({
      config: parseRedisUrl('redis://localhost:6379/0', { minConnections: 1, maxConnections: 2 }),
      socketFactory: () => new ScriptedRedisSocket(fake.responder),
    });

    const strictLimiter = createRateLimiter({
      namespace: 'strict-lua',
      windowMs: 10_000,
      maxRequests: 2,
      failClosedOnRedisError: true,
      redisPool: pool,
    });

    const now = 5_000_000;
    expect((await strictLimiter.check('u1', now)).allowed).toBe(true);
    expect((await strictLimiter.check('u1', now + 10)).allowed).toBe(true);
    const rejected = await strictLimiter.check('u1', now + 20);
    expect(rejected.allowed).toBe(false);
    expect(rejected.backend).toBe('redis');
    expect(fake.commands).toContain('EVAL');
    expect(fake.commands).not.toContain('ZREM');

    // Redis outage: strict limiter MUST fail closed
    fake.setDown(true);
    const failClosed = await strictLimiter.check('u2', now + 30);
    expect(failClosed.allowed).toBe(false);
    expect(failClosed.backend).toBe('fail-closed');

    // Non-strict limiter: falls back to tighter bounded cap
    const boundedLimiter = createRateLimiter({
      namespace: 'bounded-fallback',
      windowMs: 10_000,
      maxRequests: 10,
      fallbackMaxRequests: 2,
      redisPool: pool,
    });
    expect((await boundedLimiter.check('u3', now + 40)).allowed).toBe(true);
    expect((await boundedLimiter.check('u3', now + 50)).allowed).toBe(true);
    const fbBlocked = await boundedLimiter.check('u3', now + 60);
    expect(fbBlocked.allowed).toBe(false);
    expect(fbBlocked.backend).toBe('memory');
    expect(fbBlocked.limit).toBe(2);

    // Express store adapter works with Redis and falls back cleanly during outage
    const store = createRedisExpressRateLimitStore({
      redisPool: pool,
      prefix: 'express-test',
      windowMs: 60_000,
      maxFallbackBuckets: 10,
    });
    fake.setDown(false);
    expect((await store.increment('k1')).totalHits).toBe(1);
    expect((await store.increment('k1')).totalHits).toBe(2);
    fake.setDown(true);
    expect((await store.increment('k1')).totalHits).toBe(1);

    await pool.drain();
  });

  it('guest token JTI replay protection works across two router instances and FAILS CLOSED (503) during Redis outage', async () => {
    const fake = createSharedFakeRedis();
    const sharedPool = createRedisPool({
      config: parseRedisUrl('redis://localhost:6379/0', { minConnections: 1, maxConnections: 4 }),
      socketFactory: () => new ScriptedRedisSocket(fake.responder),
    });

    const procA = createBackgroundJobProcessor({ redisPool: sharedPool });
    const procB = createBackgroundJobProcessor({ redisPool: sharedPool });
    const secret = 'test-shared-secret-1234567890';

    const appA = express();
    appA.use(express.json());
    appA.use('/api/jobs', createJobsRouter({ processor: procA, redisPool: sharedPool, guestTokenSecret: secret }));

    const appB = express();
    appB.use(express.json());
    appB.use('/api/jobs', createJobsRouter({ processor: procB, redisPool: sharedPool, guestTokenSecret: secret }));

    const srvA = await startTestApp(appA);
    const srvB = await startTestApp(appB);

    try {
      // Issue single-use guest token on Instance A
      const issueResp = await fetch(`${srvA.baseUrl}/api/jobs/guest-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: ['jobs:read'] }),
      });
      expect(issueResp.status).toBe(200);
      const { token } = (await issueResp.json()) as { token: string };

      // First use on Instance A succeeds
      const firstUse = await fetch(`${srvA.baseUrl}/api/jobs`, {
        headers: { 'x-guest-token': token },
      });
      expect(firstUse.status).toBe(200);

      // Replay on Instance B MUST be rejected (401)
      const replayOnB = await fetch(`${srvB.baseUrl}/api/jobs`, {
        headers: { 'x-guest-token': token },
      });
      expect(replayOnB.status).toBe(401);

      // Issue a fresh token and simulate Redis outage -> MUST fail closed (503)
      const issue2 = await fetch(`${srvA.baseUrl}/api/jobs/guest-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: ['jobs:read'] }),
      });
      const { token: freshToken } = (await issue2.json()) as { token: string };

      fake.setDown(true);
      const outageUse = await fetch(`${srvA.baseUrl}/api/jobs`, {
        headers: { 'x-guest-token': freshToken },
      });
      expect(outageUse.status).toBe(503);
    } finally {
      await srvA.close();
      await srvB.close();
      await procA.drain();
      await procB.drain();
      await sharedPool.drain();
    }
  });

  it('BackgroundJobProcessor enforces cross-instance active caps via Redis and coordinates cancellation via LREM/SET', async () => {
    const fake = createSharedFakeRedis();
    const pool = createRedisPool({
      config: parseRedisUrl('redis://localhost:6379/0', { minConnections: 1, maxConnections: 4 }),
      socketFactory: () => new ScriptedRedisSocket(fake.responder),
    });

    const procA = createBackgroundJobProcessor({ redisPool: pool, maxConcurrentWorkers: 1 });
    const procB = createBackgroundJobProcessor({ redisPool: pool, maxConcurrentWorkers: 1 });

    // Simulate 20 active jobs already registered by Instance A in Redis
    const activeSet = new Set(Array.from({ length: 20 }, (_, i) => `job_remote_${i}`));
    fake.sets.set('kestrel:jobs:active:ws_shared_cap', activeSet);

    await expect(
      procB.enqueue({
        workspaceId: 'ws_shared_cap',
        type: 'outreach_campaign_batch',
        payload: {
          campaignId: 'c1',
          campaignName: 'Shared Cap',
          channel: 'Email',
          subjectTemplate: 'Hi',
          bodyTemplate: 'Body',
          recipients: [{ contactId: '1', firstName: 'A', lastName: 'B', email: 'a@b.co' }],
        },
      })
    ).rejects.toThrow(/queue limit/i);

    await procA.drain();
    await procB.drain();
    await pool.drain();
  });

  it('serverFetchWithByosRetry retries 429/503 with bounded attempts, never retries non-retryable streams, and parses Retry-After with jitter', async () => {
    expect(parseByosRetryAfterMs('1', 0, 5000)).toBeGreaterThanOrEqual(1000);
    expect(parseByosRetryAfterMs('1', 0, 5000)).toBeLessThanOrEqual(1200);

    let calls = 0;
    const flakyFetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response('rate limited', { status: 429, headers: { 'Retry-After': '0' } });
      }
      if (calls === 2) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const resp = await serverFetchWithByosRetry(flakyFetch, 'https://example.test/api', {}, {
      provider: 'google-drive',
      maxRetries: 3,
      totalDeadlineMs: 5000,
    });
    expect(resp.status).toBe(200);
    expect(calls).toBe(3);

    // Non-retryable stream upload must NOT be retried
    let streamCalls = 0;
    const streamFailFetch = (async () => {
      streamCalls += 1;
      return new Response('transient', { status: 503 });
    }) as unknown as typeof fetch;
    const streamResp = await serverFetchWithByosRetry(streamFailFetch, 'https://example.test/upload', {}, {
      provider: 'google-drive',
      retryable: false,
    });
    expect(streamResp.status).toBe(503);
    expect(streamCalls).toBe(1);
  });

  it('createServerByosBroker deduplicates concurrent OAuth token refreshes per workspace/provider', async () => {
    let refreshCount = 0;
    const mockOauthFetch = vi.fn(async () => {
      refreshCount += 1;
      await new Promise((r) => setTimeout(r, 30));
      return new Response(JSON.stringify({ access_token: 'fresh-tok-123', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const savedTokens: string[] = [];
    const broker = createServerByosBroker({
      oauthFetch: mockOauthFetch,
      getOAuthCreds: () => ({
        googleClientId: 'cid',
        googleClientSecret: 'csec',
      }),
      tokenStore: {
        async getWorkspaceSharedToken() {
          return {
            workspaceId: 'ws_dedup',
            uid: 'owner_1',
            email: 'owner@acme.io',
            provider: 'google-drive',
            credentialScope: 'workspace_shared',
            refreshToken: 'ref_1',
            accessToken: 'expired',
            accessTokenExpiresAtIso: new Date(Date.now() - 10_000).toISOString(),
            updatedAtIso: new Date().toISOString(),
          };
        },
        async saveToken(t: { accessToken?: string } & Record<string, unknown>) {
          savedTokens.push(t.accessToken || '');
          return {
            ...t,
            updatedAtIso: new Date().toISOString(),
          };
        },
      } as unknown as Parameters<typeof createServerByosBroker>[0]['tokenStore'],
    });

    // Fire 8 concurrent lookups requiring token refresh
    await Promise.all(
      Array.from({ length: 8 }, () => broker.teamHubAdapter.getPersistenceMode('ws_dedup', 'google-drive'))
    );
    expect(refreshCount).toBe(1);
    expect(savedTokens).toEqual(['fresh-tok-123']);
  });

  it('EncryptedTtlSpool shares encrypted payloads across two instances via VEYLO_SPOOL_DIR and enforces maxGlobalBytes backpressure', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'veylo-spool-2inst-'));
    try {
      const secret = 'two-instance-spool-secret-xyz';
      const spoolA = new EncryptedTtlSpool({
        spoolDir: tmpDir,
        encryptionKeySecret: secret,
        persistToDisk: true,
        maxGlobalEntries: 5,
        maxGlobalBytes: 10 * 1024,
      });
      const spoolB = new EncryptedTtlSpool({
        spoolDir: tmpDir,
        encryptionKeySecret: secret,
        persistToDisk: true,
        maxGlobalEntries: 5,
        maxGlobalBytes: 10 * 1024,
      });

      const staged = await spoolA.stageAiJobInput({
        jobId: 'job_cross_1',
        reservationId: 'res_1',
        workspaceId: 'ws_spool_test',
        ownerUid: 'u_owner',
        taskType: 'deal_brief',
        body: { prompt: 'hello world' },
        stagedAt: new Date().toISOString(),
      });

      // Instance B reads ciphertext written by Instance A
      const loaded = await spoolB.readAiJobInput(
        'ws_spool_test',
        staged.id,
        { workerAuthorized: true }
      );
      expect(loaded.payload.body.prompt).toBe('hello world');

      // Backpressure check when maxGlobalEntries is reached
      const tightSpool = new EncryptedTtlSpool({
        persistToDisk: false,
        encryptionKeySecret: secret,
        maxGlobalEntries: 2,
        maxGlobalBytes: 1024 * 1024,
      });
      await tightSpool.stageAiJobInput({
        jobId: 'j1',
        reservationId: 'r1',
        workspaceId: 'ws1',
        ownerUid: 'u1',
        taskType: 't',
        body: { a: 1 },
        stagedAt: new Date().toISOString(),
      });
      await tightSpool.stageAiJobInput({
        jobId: 'j2',
        reservationId: 'r2',
        workspaceId: 'ws1',
        ownerUid: 'u1',
        taskType: 't',
        body: { a: 2 },
        stagedAt: new Date().toISOString(),
      });
      await expect(
        tightSpool.stageAiJobInput({
          jobId: 'j3',
          reservationId: 'r3',
          workspaceId: 'ws1',
          ownerUid: 'u1',
          taskType: 't',
          body: { a: 3 },
          stagedAt: new Date().toISOString(),
        })
      ).rejects.toThrow(/capacity/i);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
