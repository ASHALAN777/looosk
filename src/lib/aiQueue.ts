import { Queue, QueueEvents, type JobsOptions } from 'bullmq';
import Redis from 'ioredis';
import type { VeyloAiTaskType } from './aiModels.ts';
import { loadRedisConfigFromEnv } from './redisConfig.ts';

export const AI_QUEUE_NAME = 'veylo-ai-requests';

/**
 * Minimal Redis job pointer — NEVER store prompts, CRM data, files, or AI outputs in Redis.
 */
export interface AiQueueJobData {
  jobId: string;
  reservationId: string;
  workspaceId: string;
  uid: string;
  taskType: VeyloAiTaskType;
  inputSpoolId: string;
  lockKey: string | null;
  lockToken: string | null;
  enqueuedAtMs: number;
}

export interface AiQueueTelemetry {
  configured: boolean;
  connected: boolean;
  concurrency: number;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
  error?: string;
}

export function parseAiQueueConcurrency(
  env: Record<string, string | undefined> = process.env
): number {
  const raw = (env.AI_QUEUE_CONCURRENCY || '').trim();
  if (!raw) return 40;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return 40;
  return Math.max(1, Math.min(60, Math.floor(parsed)));
}

export function createBullMqRedisConnection(
  role: 'producer' | 'worker' | 'events',
  redisUrlOverride?: string
): Redis | null {
  const url = (redisUrlOverride ?? process.env.REDIS_URL ?? '').trim();
  if (!url) return null;
  const cfg = loadRedisConfigFromEnv({
    ...process.env,
    REDIS_URL: url,
  });
  if (!cfg.configured) return null;

  const client = new Redis(url, {
    maxRetriesPerRequest: null, // Required by BullMQ worker / blocking commands
    enableReadyCheck: role !== 'events',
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

  client.on('error', () => {
    // Handled gracefully by callers / telemetry without leaking REDIS_URL credentials
  });

  return client;
}

export const DEFAULT_AI_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 1500,
  },
  removeOnComplete: { age: 3600, count: 500 },
  removeOnFail: { age: 86_400, count: 1000 },
};

export interface AiQueueManager {
  isConfigured(): boolean;
  isHealthy(): Promise<boolean>;
  enqueue(data: AiQueueJobData): Promise<{ jobId: string }>;
  cancelIfQueued(jobId: string): Promise<'removed' | 'active_or_missing'>;
  getTelemetry(): Promise<AiQueueTelemetry>;
  close(): Promise<void>;
}

export function createBullMqAiQueueManager(redisUrlOverride?: string): AiQueueManager {
  const producerConnection = createBullMqRedisConnection('producer', redisUrlOverride);
  const eventsConnection = producerConnection
    ? createBullMqRedisConnection('events', redisUrlOverride)
    : null;

  const queue = producerConnection
    ? new Queue<AiQueueJobData>(AI_QUEUE_NAME, {
        connection: producerConnection,
        defaultJobOptions: DEFAULT_AI_JOB_OPTIONS,
      })
    : null;

  const events = eventsConnection
    ? new QueueEvents(AI_QUEUE_NAME, { connection: eventsConnection })
    : null;

  return {
    isConfigured() {
      return queue !== null;
    },

    async isHealthy() {
      if (!producerConnection) return false;
      try {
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
      await queue.add(data.taskType, data, {
        jobId: data.jobId,
        ...DEFAULT_AI_JOB_OPTIONS,
      });
      return { jobId: data.jobId };
    },

    async cancelIfQueued(jobId) {
      if (!queue) return 'active_or_missing';
      try {
        const job = await queue.getJob(jobId);
        if (!job) return 'active_or_missing';
        const state = await job.getState();
        if (state === 'waiting' || state === 'delayed' || state === 'prioritized' || state === 'waiting-children') {
          await job.remove();
          return 'removed';
        }
        return 'active_or_missing';
      } catch {
        return 'active_or_missing';
      }
    },

    async getTelemetry() {
      const concurrency = parseAiQueueConcurrency();
      if (!queue || !producerConnection) {
        return {
          configured: false,
          connected: false,
          concurrency,
          waiting: 0,
          active: 0,
          delayed: 0,
          failed: 0,
          completed: 0,
          error: 'Redis queue not configured',
        };
      }
      try {
        const counts = await queue.getJobCounts(
          'waiting',
          'active',
          'delayed',
          'failed',
          'completed'
        );
        return {
          configured: true,
          connected: producerConnection.status === 'ready',
          concurrency,
          waiting: counts.waiting || 0,
          active: counts.active || 0,
          delayed: counts.delayed || 0,
          failed: counts.failed || 0,
          completed: counts.completed || 0,
        };
      } catch {
        return {
          configured: true,
          connected: false,
          concurrency,
          waiting: 0,
          active: 0,
          delayed: 0,
          failed: 0,
          completed: 0,
          error: 'Queue telemetry temporarily unavailable',
        };
      }
    },

    async close() {
      await events?.close().catch(() => undefined);
      await queue?.close().catch(() => undefined);
      await eventsConnection?.quit().catch(() => eventsConnection?.disconnect());
      await producerConnection?.quit().catch(() => producerConnection?.disconnect());
    },
  };
}
