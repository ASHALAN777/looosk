import { Queue, Worker, type Job, type JobsOptions } from 'bullmq';
import Redis from 'ioredis';
import type { VeyloAiTaskType } from './aiModels.ts';
import {
  loadRedisConfigFromEnv,
  sanitizeRedisErrorMessage,
  type ParsedRedisConfig,
} from './redisConfig.ts';
import { defaultRedisTelemetry } from './redisTelemetry.ts';

export const AI_QUEUE_NAME = 'veylo-ai-requests';
export const AI_WORKER_STALLED_INTERVAL_MS = 300_000; // 5 minutes (cuts idle moveStalledJobsToWait Lua calls by 80%)
export const AI_WORKER_DRAIN_DELAY_SEC = 300; // 5 minutes (Queue.add ZADD marker wakes BZPOPMIN immediately in ~1-5ms)
export const AI_WORKER_LOCK_DURATION_MS = 120_000;
export const AI_MAX_JOB_ATTEMPTS = 3;
export const AI_STALE_RESERVATION_MS = 3 * 60_000; // 3 minutes
export const AI_TELEMETRY_CACHE_TTL_MS = 5_000;

export function parseAiWorkerDrainDelaySec(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = (env.AI_WORKER_DRAIN_DELAY_SEC || '').trim();
  if (!raw) return AI_WORKER_DRAIN_DELAY_SEC;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return AI_WORKER_DRAIN_DELAY_SEC;
  return Math.min(600, Math.max(5, Math.floor(parsed)));
}

export function parseAiWorkerStalledIntervalMs(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = (env.AI_WORKER_STALLED_INTERVAL_MS || '').trim();
  if (!raw) return AI_WORKER_STALLED_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return AI_WORKER_STALLED_INTERVAL_MS;
  return Math.min(600_000, Math.max(30_000, Math.floor(parsed)));
}

/**
 * Minimal Redis job pointer — NEVER store prompts, CRM data, files, or AI outputs in Redis.
 */
export interface AiQueueJobData {
  jobId: string;
  reservationId: string;
  workspaceId: string;
  uid: string;
  role?: 'company_admin' | 'company_staff';
  taskType: VeyloAiTaskType;
  inputSpoolId: string;
  lockKey: string | null;
  lockToken: string | null;
  enqueuedAtMs: number;
}

export interface AiQueueTelemetry {
  configured: boolean;
  connected: boolean;
  mode: 'redis' | 'in_memory_fallback';
  tls: boolean;
  concurrency: number;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
  workerRunning?: boolean;
  workerReady?: boolean;
  workerError?: string | null;
  error?: string;
}

/**
 * Bounds AI queue worker concurrency to 30..50 (default 40) per production Upstash/Railway spec.
 */
export function parseAiQueueConcurrency(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = (env.AI_QUEUE_CONCURRENCY || '').trim();
  if (!raw) return 40;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 40;
  return Math.min(50, Math.max(30, Math.floor(parsed)));
}

/**
 * Creates an Upstash-ready ioredis connection:
 * - maxRetriesPerRequest: null (required by BullMQ blocking workers & serverless Redis)
 * - enableReadyCheck: false (avoids unnecessary INFO checks on Upstash Redis)
 * - automatic tls: {} whenever REDIS_URL starts with rediss://
 */
export function createBullMqRedisConnection(
  _role: 'producer' | 'worker' | 'events',
  redisUrlOverride?: string,
  parsedConfigOverride?: ParsedRedisConfig
): Redis | null {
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
        `[Veylo AI Queue] Invalid REDIS_URL; skipping BullMQ Redis connection: ${sanitizeRedisErrorMessage(err)}`
      );
      return null;
    }
  }
  if (!cfg.configured) return null;

  const client = new Redis({
    host: cfg.host,
    port: cfg.port,
    ...(cfg.username ? { username: cfg.username } : {}),
    ...(cfg.password ? { password: cfg.password } : {}),
    db: cfg.db,
    maxRetriesPerRequest: null, // Required by BullMQ worker / blocking commands
    enableReadyCheck: false, // Required for Upstash Redis compatibility & lower command usage
    keepAlive: 30_000, // Keep long-lived Upstash TLS NAT sockets healthy during idle BZPOPMIN
    lazyConnect: false,
    connectTimeout: cfg.pool.connectTimeoutMs,
    ...(cfg.tls
      ? {
          tls: {
            servername: cfg.host,
            rejectUnauthorized: cfg.pool.tlsRejectUnauthorized,
          },
        }
      : {}),
  });

  client.on('error', (err) => {
    const safeMsg = sanitizeRedisErrorMessage(err, cfg);
    defaultRedisTelemetry.recordError('aiQueue', safeMsg, {
      logPrefix: '[Veylo AI Queue] Redis error',
    });
  });

  return client;
}

/**
 * Low-command BullMQ retention tuned for Upstash Redis so old jobs never bloat daily commands/storage.
 */
export const DEFAULT_AI_JOB_OPTIONS: JobsOptions = {
  attempts: AI_MAX_JOB_ATTEMPTS,
  backoff: {
    type: 'exponential',
    delay: 1500,
  },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 200 },
};

export type AiQueueJobProcessor = (
  data: AiQueueJobData,
  attemptNumber: number,
  maxAttempts: number
) => Promise<{ status: string }>;

export interface AiQueueManager {
  isConfigured(): boolean;
  isHealthy(): Promise<boolean>;
  enqueue(data: AiQueueJobData): Promise<{ jobId: string; mode?: 'redis' | 'in_memory_fallback' }>;
  cancelIfQueued(jobId: string): Promise<'removed' | 'active_or_missing'>;
  getTelemetry(): Promise<AiQueueTelemetry>;
  close(): Promise<void>;
}

/**
 * In-memory FIFO concurrency queue fallback.
 * Runs the exact same checkpointed job processor when REDIS_URL is unset or Redis is unreachable,
 * ensuring POST /api/ai/* never returns 503 due to missing Redis on Railway.
 */
export function createInMemoryAiQueueManager(options: {
  concurrency?: number;
  processor?: AiQueueJobProcessor;
  retryDelayBaseMs?: number;
}): AiQueueManager {
  const concurrency = options.concurrency ?? parseAiQueueConcurrency();
  const processor = options.processor;
  const retryDelayBaseMs = options.retryDelayBaseMs ?? 500;

  interface MemoryQueueItem {
    data: AiQueueJobData;
    attemptsMade: number;
    maxAttempts: number;
  }

  const pending: MemoryQueueItem[] = [];
  const activeIds = new Set<string>();
  let delayedCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let closed = false;

  const scheduleRetry = (item: MemoryQueueItem) => {
    const delayMs = retryDelayBaseMs * Math.pow(2, Math.max(0, item.attemptsMade - 1));
    delayedCount += 1;
    const timer = setTimeout(() => {
      delayedCount = Math.max(0, delayedCount - 1);
      if (closed) return;
      pending.push(item);
      pump();
    }, delayMs);
    timer.unref?.();
  };

  const pump = () => {
    if (closed || !processor) return;
    while (activeIds.size < concurrency && pending.length > 0) {
      const item = pending.shift()!;
      const jobId = item.data.jobId;
      activeIds.add(jobId);

      void (async () => {
        const attemptNumber = item.attemptsMade + 1;
        item.attemptsMade = attemptNumber;
        try {
          await processor(item.data, attemptNumber, item.maxAttempts);
          completedCount += 1;
        } catch (err) {
          const isUnrecoverable =
            err instanceof Error && err.name === 'UnrecoverableError';
          if (!isUnrecoverable && attemptNumber < item.maxAttempts && !closed) {
            scheduleRetry(item);
          } else {
            failedCount += 1;
          }
        } finally {
          activeIds.delete(jobId);
          pump();
        }
      })();
    }
  };

  return {
    isConfigured() {
      return Boolean(processor);
    },

    async isHealthy() {
      return !closed && Boolean(processor);
    },

    async enqueue(data) {
      if (closed || !processor) {
        throw new Error('In-memory AI queue processor is unavailable.');
      }
      pending.push({
        data,
        attemptsMade: 0,
        maxAttempts: AI_MAX_JOB_ATTEMPTS,
      });
      pump();
      return { jobId: data.jobId, mode: 'in_memory_fallback' };
    },

    async cancelIfQueued(jobId) {
      const idx = pending.findIndex((item) => item.data.jobId === jobId);
      if (idx >= 0) {
        pending.splice(idx, 1);
        return 'removed';
      }
      return 'active_or_missing';
    },

    async getTelemetry() {
      return {
        configured: Boolean(processor),
        connected: !closed && Boolean(processor),
        mode: 'in_memory_fallback',
        tls: false,
        concurrency,
        waiting: pending.length,
        active: activeIds.size,
        delayed: delayedCount,
        failed: failedCount,
        completed: completedCount,
        workerRunning: !closed && Boolean(processor),
        workerReady: !closed && Boolean(processor),
        workerError: null,
      };
    },

    async close() {
      closed = true;
      pending.length = 0;
    },
  };
}

export function createBullMqAiQueueManager(
  redisUrlOverride?: string,
  options?: {
    startInProcessWorker?: boolean;
    processor?: AiQueueJobProcessor;
    concurrency?: number;
    parsedConfigOverride?: ParsedRedisConfig;
  }
): AiQueueManager {
  const rawUrl = (redisUrlOverride ?? process.env.REDIS_URL ?? '').trim();
  const isTls = options?.parsedConfigOverride
    ? options.parsedConfigOverride.tls
    : /^rediss:\/\//i.test(rawUrl);
  const concurrency = options?.concurrency ?? parseAiQueueConcurrency();

  const drainDelay = options?.startInProcessWorker ? parseAiWorkerDrainDelaySec() : AI_WORKER_DRAIN_DELAY_SEC;
  const stalledInterval = parseAiWorkerStalledIntervalMs();

  const producerConnection = createBullMqRedisConnection(
    'producer',
    redisUrlOverride,
    options?.parsedConfigOverride
  );
  // QueueEvents is intentionally omitted: zero subscribers exist in the codebase,
  // and BullMQ QueueEvents runs a 10s XREAD BLOCK 10000 loop (~8,640 READs/day) when idle.
  const workerConnection =
    producerConnection && options?.startInProcessWorker && options?.processor
      ? createBullMqRedisConnection('worker', redisUrlOverride, options?.parsedConfigOverride)
      : null;

  const queue = producerConnection
    ? new Queue<AiQueueJobData>(AI_QUEUE_NAME, {
        connection: producerConnection,
        defaultJobOptions: DEFAULT_AI_JOB_OPTIONS,
      })
    : null;

  const worker =
    workerConnection && options?.processor
      ? new Worker<AiQueueJobData>(
          AI_QUEUE_NAME,
          async (job: Job<AiQueueJobData>) => {
            const attemptNumber = (job.attemptsMade || 0) + 1;
            const maxAttempts = job.opts.attempts || AI_MAX_JOB_ATTEMPTS;
            return options.processor!(job.data, attemptNumber, maxAttempts);
          },
          {
            connection: workerConnection,
            concurrency,
            lockDuration: AI_WORKER_LOCK_DURATION_MS,
            stalledInterval,
            drainDelay,
          }
        )
      : null;

  let workerReady = false;
  let lastWorkerError: string | null = null;
  let cachedTelemetry: { value: AiQueueTelemetry; expiresAt: number } | null = null;
  let telemetryInFlight: Promise<AiQueueTelemetry> | null = null;

  if (worker) {
    worker.on('ready', () => {
      workerReady = true;
      lastWorkerError = null;
    });
    worker.on('closed', () => {
      workerReady = false;
    });
    worker.on('failed', (_job, err) => {
      console.error('[Veylo AI In-Process Worker] Job failed:', err?.message || 'unknown error');
    });
    worker.on('error', (err) => {
      const safeErr = sanitizeRedisErrorMessage(err);
      lastWorkerError = safeErr;
      console.error('[Veylo AI In-Process Worker] Worker error:', safeErr);
    });
  }

  return {
    isConfigured() {
      return queue !== null;
    },

    async isHealthy() {
      if (!producerConnection) return false;
      try {
        defaultRedisTelemetry.record('aiQueue', 'PING', { kind: 'read' });
        const pong = await producerConnection.ping();
        return pong === 'PONG';
      } catch {
        return false;
      }
    },

    async enqueue(data) {
      if (!queue) {
        throw new Error('AI queue Redis connection is not configured.');
      }
      defaultRedisTelemetry.record('aiQueue', 'QUEUE_ADD', { kind: 'write', opCount: 4 });
      cachedTelemetry = null;
      await queue.add(data.taskType, data, {
        jobId: data.jobId,
        ...DEFAULT_AI_JOB_OPTIONS,
      });
      return { jobId: data.jobId, mode: 'redis' };
    },

    async cancelIfQueued(jobId) {
      if (!queue) return 'active_or_missing';
      try {
        defaultRedisTelemetry.record('aiQueue', 'GET_JOB', { kind: 'read', opCount: 2 });
        const job = await queue.getJob(jobId);
        if (!job) return 'active_or_missing';
        const state = await job.getState();
        if (
          state === 'waiting' ||
          state === 'delayed' ||
          state === 'prioritized' ||
          state === 'waiting-children'
        ) {
          defaultRedisTelemetry.record('aiQueue', 'JOB_REMOVE', { kind: 'write', opCount: 3 });
          cachedTelemetry = null;
          await job.remove();
          return 'removed';
        }
        return 'active_or_missing';
      } catch {
        return 'active_or_missing';
      }
    },

    async getTelemetry() {
      if (!queue || !producerConnection) {
        return {
          configured: false,
          connected: false,
          mode: 'redis',
          tls: isTls,
          concurrency,
          waiting: 0,
          active: 0,
          delayed: 0,
          failed: 0,
          completed: 0,
          workerRunning: false,
          workerReady: false,
          workerError: null,
          error: 'Redis queue not configured',
        };
      }
      const now = Date.now();
      if (cachedTelemetry && cachedTelemetry.expiresAt > now) {
        return cachedTelemetry.value;
      }
      if (telemetryInFlight) {
        return telemetryInFlight;
      }
      telemetryInFlight = (async (): Promise<AiQueueTelemetry> => {
        try {
          defaultRedisTelemetry.record('aiQueue', 'GET_COUNTS', { kind: 'read', opCount: 5 });
          const counts = await queue.getJobCounts(
            'waiting',
            'active',
            'delayed',
            'failed',
            'completed'
          );
          const value: AiQueueTelemetry = {
            configured: true,
            connected: producerConnection.status === 'ready' || producerConnection.status === 'connect',
            mode: 'redis',
            tls: isTls,
            concurrency,
            waiting: counts.waiting || 0,
            active: counts.active || 0,
            delayed: counts.delayed || 0,
            failed: counts.failed || 0,
            completed: counts.completed || 0,
            workerRunning: worker ? worker.isRunning() : false,
            workerReady,
            workerError: lastWorkerError,
          };
          cachedTelemetry = { value, expiresAt: Date.now() + AI_TELEMETRY_CACHE_TTL_MS };
          return value;
        } catch {
          return {
            configured: true,
            connected: false,
            mode: 'redis',
            tls: isTls,
            concurrency,
            waiting: 0,
            active: 0,
            delayed: 0,
            failed: 0,
            completed: 0,
            workerRunning: worker ? worker.isRunning() : false,
            workerReady,
            workerError: lastWorkerError,
            error: 'Queue telemetry temporarily unavailable',
          };
        } finally {
          telemetryInFlight = null;
        }
      })();
      return telemetryInFlight;
    },

    async close() {
      cachedTelemetry = null;
      await worker?.close().catch(() => undefined);
      await queue?.close().catch(() => undefined);
      await workerConnection?.quit().catch(() => workerConnection?.disconnect());
      await producerConnection?.quit().catch(() => producerConnection?.disconnect());
    },
  };
}

/**
 * Production queue manager for Railway + Upstash Redis:
 * - When REDIS_URL is configured: uses Upstash BullMQ (rediss:// TLS, enableReadyCheck: false,
 *   low-command retention, stalledInterval: 60s) with an in-process worker inside server.ts.
 * - When REDIS_URL is unset or temporarily unreachable during enqueue: automatically falls back
 *   to the in-memory FIFO concurrency queue running the exact same checkpointed processor.
 */
export function createResilientAiQueueManager(options: {
  redisUrlOverride?: string;
  parsedConfigOverride?: ParsedRedisConfig;
  processor: AiQueueJobProcessor;
  concurrency?: number;
  startInProcessWorker?: boolean;
}): AiQueueManager {
  const concurrency = options.concurrency ?? parseAiQueueConcurrency();
  const memoryQueue = createInMemoryAiQueueManager({
    concurrency,
    processor: options.processor,
  });
  const redisQueue = createBullMqAiQueueManager(options.redisUrlOverride, {
    startInProcessWorker: options.startInProcessWorker ?? true,
    processor: options.processor,
    concurrency,
    parsedConfigOverride: options.parsedConfigOverride,
  });

  return {
    isConfigured() {
      return redisQueue.isConfigured() || memoryQueue.isConfigured();
    },

    async isHealthy() {
      if (redisQueue.isConfigured()) {
        const redisOk = await redisQueue.isHealthy().catch(() => false);
        if (redisOk) return true;
      }
      return memoryQueue.isHealthy();
    },

    async enqueue(data) {
      if (redisQueue.isConfigured()) {
        try {
          return await redisQueue.enqueue(data);
        } catch (err) {
          console.warn(
            '[Veylo AI Queue] Upstash Redis unreachable during enqueue; falling back to in-memory FIFO queue:',
            err instanceof Error ? err.message : 'unknown error'
          );
        }
      }
      return memoryQueue.enqueue(data);
    },

    async cancelIfQueued(jobId) {
      const memResult = await memoryQueue.cancelIfQueued(jobId);
      if (memResult === 'removed') return 'removed';
      if (redisQueue.isConfigured()) {
        return redisQueue.cancelIfQueued(jobId);
      }
      return 'active_or_missing';
    },

    async getTelemetry() {
      if (redisQueue.isConfigured()) {
        const redisTelemetry = await redisQueue.getTelemetry();
        if (redisTelemetry.connected) {
          const memTelemetry = await memoryQueue.getTelemetry();
          return {
            ...redisTelemetry,
            waiting: redisTelemetry.waiting + memTelemetry.waiting,
            active: redisTelemetry.active + memTelemetry.active,
            delayed: redisTelemetry.delayed + memTelemetry.delayed,
            completed: redisTelemetry.completed + memTelemetry.completed,
            failed: redisTelemetry.failed + memTelemetry.failed,
          };
        }
      }
      return memoryQueue.getTelemetry();
    },

    async close() {
      await Promise.all([
        redisQueue.close().catch(() => undefined),
        memoryQueue.close().catch(() => undefined),
      ]);
    },
  };
}
