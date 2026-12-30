import crypto from 'node:crypto';
import {
  Company,
  Contact,
  CustomFieldDefinition,
  LeadSource,
  LifecycleStage,
} from '../types/crm';
import {
  CsvColumnMapping,
  validateCompanyCsvImport,
  validateContactCsvImport,
} from '../utils/csvImportSchema';
import { todayISO } from '../utils/formatters';
import { RedisConnectionPool } from './redisPool';

export type BackgroundJobType =
  | 'bulk_csv_contacts_import'
  | 'bulk_csv_companies_import'
  | 'outreach_campaign_batch';

export type BackgroundJobStatus =
  | 'queued'
  | 'processing'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface BackgroundJobProgress {
  processed: number;
  total: number;
  percent: number;
  succeeded: number;
  skipped: number;
  failed: number;
  unknown?: number;
  message: string;
}

export interface BulkContactsJobPayload {
  headers: string[];
  rows: string[][];
  mappings: CsvColumnMapping[];
  customFields?: CustomFieldDefinition[];
  existingEmails?: string[];
  existingPhoneKeys?: string[];
  existingCompanyNames?: string[];
  skipExistingDuplicates?: boolean;
  autoCreateCompanies?: boolean;
}

export interface BulkCompaniesJobPayload {
  headers: string[];
  rows: string[][];
  mappings: CsvColumnMapping[];
  customFields?: CustomFieldDefinition[];
  existingCompanyNames?: string[];
  existingDomains?: string[];
  skipExistingDuplicates?: boolean;
}

export interface OutreachBatchRecipient {
  contactId: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string;
  companyName?: string;
  customValues?: Record<string, string>;
  emailOptOut?: boolean;
}

export interface OutreachBatchJobPayload {
  campaignId: string;
  campaignName: string;
  channel: 'Email' | 'WhatsApp' | 'SMS';
  subjectTemplate: string;
  bodyTemplate: string;
  senderAccountId?: string;
  senderName?: string;
  bookingLink?: string;
  painPoint?: string;
  throttleMs?: number;
  recipients: OutreachBatchRecipient[];
}

export interface NormalizedContactImportOutput {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  jobTitle: string;
  companyName: string;
  lifecycleStage: LifecycleStage;
  leadStatus: Contact['leadStatus'];
  leadScore: number;
  source: LeadSource;
  tags: string[];
  notes: string;
  lastContactedAt: string;
  customValues: Record<string, string>;
}

export interface NormalizedCompanyImportOutput {
  name: string;
  domain: string;
  industry: string;
  size: Company['size'];
  annualRevenue: number;
  phone: string;
  city: string;
  country: string;
  accountType: Company['accountType'];
  notes: string;
  customValues: Record<string, string>;
}

export interface RenderedOutreachItem {
  contactId: string;
  contactName: string;
  email: string;
  channel: 'Email' | 'WhatsApp' | 'SMS';
  subject: string;
  body: string;
  status:
    | 'queued'
    | 'sending'
    | 'sent'
    | 'failed'
    | 'delivery_unknown'
    | 'cancelled'
    | 'skipped'
    | 'rendered_only';
  attemptId?: string;
  messageId?: string;
  error?: string;
  deliveredAt?: string;
}

export type BackgroundJobResult =
  | {
      kind: 'bulk_csv_contacts_import';
      importedContacts: NormalizedContactImportOutput[];
      autoCompanies: string[];
      skippedDuplicates: number;
      rowErrors: string[];
    }
  | {
      kind: 'bulk_csv_companies_import';
      importedCompanies: NormalizedCompanyImportOutput[];
      skippedDuplicates: number;
      rowErrors: string[];
    }
  | {
      kind: 'outreach_campaign_batch';
      campaignId: string;
      campaignName: string;
      channel: 'Email' | 'WhatsApp' | 'SMS';
      deliveries: RenderedOutreachItem[];
    };

export interface BackgroundJobRecord {
  id: string;
  workspaceId: string;
  actorUid?: string;
  actorIsAdmin?: boolean;
  type: BackgroundJobType;
  label: string;
  status: BackgroundJobStatus;
  progress: BackgroundJobProgress;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  committedAt?: string | null;
  commitKey?: string | null;
  leaseExpiresAt?: string | null;
  attempts?: number;
  error: string | null;
  result: BackgroundJobResult | null;
}

export interface JobQueueStats {
  backend: 'redis' | 'memory';
  activeWorkers: number;
  maxConcurrentWorkers: number;
  queuedCount: number;
  totalProcessedJobs: number;
}

export interface EnqueueJobInput {
  workspaceId: string;
  actorUid?: string;
  actorIsAdmin?: boolean;
  type: BackgroundJobType;
  label?: string;
  payload:
    | BulkContactsJobPayload
    | BulkCompaniesJobPayload
    | OutreachBatchJobPayload;
}

interface InternalQueuedEntry {
  job: BackgroundJobRecord;
  payload: EnqueueJobInput['payload'];
}

const JOB_TTL_SECONDS = 86_400; // 24 hours
const MAX_JOBS_PER_WORKSPACE = 50;
const MAX_ROWS_PER_JOB = 2000;
const MAX_RECIPIENTS_PER_OUTREACH = 500;
const CSV_CHUNK_SIZE = 50;
const OUTREACH_CHUNK_SIZE = 25;

function phoneKey(val: string): string {
  const digits = val.replace(/\D/g, '');
  return digits.length >= 8 ? digits.slice(-8) : '';
}

function isPlaceholderEmail(email: string): boolean {
  const norm = email.trim().toLowerCase();
  return (
    !norm ||
    norm === 'pending@example.com' ||
    norm === 'unknown@example.com' ||
    norm === 'lead@example.com' ||
    norm === 'contact@example.com'
  );
}

function renderTemplateTokens(
  template: string,
  r: OutreachBatchRecipient,
  ctx?: { senderName?: string; bookingLink?: string; painPoint?: string }
): string {
  let rendered = template
    .replace(/\{\{\s*(first_name|firstName)\s*\}\}/gi, r.firstName || 'there')
    .replace(/\{\{\s*(last_name|lastName)\s*\}\}/gi, r.lastName || '')
    .replace(/\{\{\s*(company_name|companyName|company)\s*\}\}/gi, r.companyName || 'your team')
    .replace(/\{\{\s*(email|prospectEmail|prospect_email)\s*\}\}/gi, r.email || '')
    .replace(/\{\{\s*phone\s*\}\}/gi, r.phone || '')
    .replace(/\{\{\s*(sender_name|senderName)\s*\}\}/gi, ctx?.senderName || '')
    .replace(/\{\{\s*(booking_link|bookingLink)\s*\}\}/gi, ctx?.bookingLink || '')
    .replace(/\{\{\s*(pain_point|painPoint)\s*\}\}/gi, ctx?.painPoint || '');

  if (r.customValues && typeof r.customValues === 'object') {
    for (const [key, val] of Object.entries(r.customValues)) {
      if (val !== undefined && val !== null) {
        const strVal = String(val);
        const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        rendered = rendered
          .replace(new RegExp(`\\{\\{\\s*custom\\.${escapedKey}\\s*\\}\\}`, 'gi'), strVal)
          .replace(new RegExp(`\\{\\{\\s*${escapedKey}\\s*\\}\\}`, 'gi'), strVal);
      }
    }
  }

  // Clear unresolved custom tokens
  rendered = rendered.replace(/\{\{\s*custom\.[a-zA-Z0-9_-]+\s*\}\}/gi, '');
  return rendered;
}

function isSafePreDispatchTransientError(message?: string): boolean {
  const m = String(message || '').toLowerCase();
  // Never blindly auto-retry ambiguous post-dispatch timeouts or socket drops.
  if (
    m.includes('timeout') ||
    m.includes('etimedout') ||
    m.includes('esockettimedout') ||
    m.includes('econnreset') ||
    m.includes('socket hang up') ||
    m.includes('uncertain') ||
    m.includes('delivery_unknown')
  ) {
    return false;
  }
  return (
    m.includes('eai_again') ||
    m.includes('rate limit') ||
    m.includes('429') ||
    m.includes('503') ||
    m.includes('temporarily unavailable')
  );
}

function isAmbiguousDeliveryTimeout(message?: string, flag?: boolean): boolean {
  if (flag) return true;
  const m = String(message || '').toLowerCase();
  return (
    m.includes('delivery_timeout_unknown') ||
    m.includes('delivery status uncertain') ||
    m.includes('etimedout') ||
    m.includes('esockettimedout') ||
    m.includes('econnreset') ||
    m.includes('socket hang up') ||
    m.includes('socket timeout') ||
    (m.includes('timeout') && !m.includes('connection timeout') && !m.includes('greeting timeout'))
  );
}

function buildStableAttemptId(jobId: string, index: number, contactId: string): string {
  const suffix = crypto
    .createHash('sha256')
    .update(`${jobId}:${index}:${contactId}`)
    .digest('hex')
    .slice(0, 12);
  return `att_${jobId}_${index}_${suffix}`;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

export interface OutreachEmailSendResult {
  ok: boolean;
  messageId?: string;
  error?: string;
  errorCode?: string;
  deliveryUnknown?: boolean;
}

export type OutreachEmailSenderFn = (params: {
  workspaceId: string;
  actorUid?: string;
  actorIsAdmin?: boolean;
  senderAccountId?: string;
  attemptId?: string;
  to: string;
  subject: string;
  body: string;
}) => Promise<OutreachEmailSendResult>;

export interface BackgroundJobProcessorOptions {
  redisPool?: RedisConnectionPool;
  maxConcurrentWorkers?: number;
  chunkYieldMs?: number;
  executeOutreachEmail?: OutreachEmailSenderFn;
}

/**
 * Redis-backed asynchronous background task queue & worker pool for heavy CRM jobs
 * (bulk CSV imports and batch outreach), with bounded in-memory fallback when Redis
 * is unconfigured or transiently unavailable.
 */
export class BackgroundJobProcessor {
  private readonly redisPool: RedisConnectionPool | null;
  private readonly maxConcurrentWorkers: number;
  private executeOutreachEmail?: OutreachEmailSenderFn;
  private readonly memoryJobs = new Map<string, BackgroundJobRecord>();
  private readonly memoryWorkspaceIndex = new Map<string, string[]>();
  private readonly pendingQueue: InternalQueuedEntry[] = [];
  private readonly cancelledIds = new Set<string>();
  private readonly pausedIds = new Set<string>();
  private readonly lastPersistByJob = new Map<string, { atMs: number; percent: number }>();
  private activeWorkers = 0;
  private totalProcessedJobs = 0;
  private drained = false;
  private readonly PROGRESS_PERSIST_INTERVAL_MS = 250;

  constructor(options: BackgroundJobProcessorOptions = {}) {
    this.redisPool = options.redisPool?.isConfigured() ? options.redisPool : null;
    this.maxConcurrentWorkers = Math.max(1, Math.min(16, options.maxConcurrentWorkers ?? 4));
    this.executeOutreachEmail = options.executeOutreachEmail;
  }

  setOutreachEmailSender(sender: OutreachEmailSenderFn): void {
    this.executeOutreachEmail = sender;
  }

  getQueueBackend(): 'redis' | 'memory' {
    return this.redisPool?.isConfigured() ? 'redis' : 'memory';
  }

  getStats(): JobQueueStats {
    return {
      backend: this.getQueueBackend(),
      activeWorkers: this.activeWorkers,
      maxConcurrentWorkers: this.maxConcurrentWorkers,
      queuedCount: this.pendingQueue.length,
      totalProcessedJobs: this.totalProcessedJobs,
    };
  }

  private jobRedisKey(jobId: string): string {
    return `kestrel:job:${jobId}`;
  }

  private jobCancelRedisKey(jobId: string): string {
    return `kestrel:job:cancel:${jobId}`;
  }

  private jobPauseRedisKey(jobId: string): string {
    return `kestrel:job:pause:${jobId}`;
  }

  private workspaceListKey(workspaceId: string): string {
    return `kestrel:jobs:ws:${workspaceId}`;
  }

  private workspaceActiveKey(workspaceId: string): string {
    return `kestrel:jobs:active:${workspaceId}`;
  }

  private jobPayloadRedisKey(jobId: string): string {
    return `kestrel:job:payload:${jobId}`;
  }

  private jobAttemptsRedisKey(jobId: string): string {
    return `kestrel:job:attempts:${jobId}`;
  }

  private readonly memoryPayloads = new Map<string, EnqueueJobInput['payload']>();
  private readonly memoryAttempts = new Map<string, Map<string, RenderedOutreachItem>>();

  private pendingRedisQueueKey(): string {
    return 'kestrel:jobs:pending';
  }

  private async persistJobPayload(
    jobId: string,
    payload: EnqueueJobInput['payload']
  ): Promise<void> {
    this.memoryPayloads.set(jobId, structuredClone(payload));
    if (!this.redisPool?.isConfigured()) return;
    try {
      await this.redisPool.executeCommand(
        [
          'SET',
          this.jobPayloadRedisKey(jobId),
          JSON.stringify(payload),
          'EX',
          String(JOB_TTL_SECONDS),
        ],
        'jobQueue'
      );
    } catch {
      // Non-fatal fallback to in-memory payload during transient Redis outage
    }
  }

  private async loadJobPayload(jobId: string): Promise<EnqueueJobInput['payload'] | null> {
    const cached = this.memoryPayloads.get(jobId);
    if (cached) return structuredClone(cached);
    if (!this.redisPool?.isConfigured()) return null;
    try {
      const raw = await this.redisPool.executeCommand(
        ['GET', this.jobPayloadRedisKey(jobId)],
        'jobQueue'
      );
      if (typeof raw === 'string' && raw) {
        const parsed = JSON.parse(raw) as EnqueueJobInput['payload'];
        this.memoryPayloads.set(jobId, parsed);
        return structuredClone(parsed);
      }
    } catch {
      return null;
    }
    return null;
  }

  private async clearJobPayload(jobId: string): Promise<void> {
    this.memoryPayloads.delete(jobId);
    if (!this.redisPool?.isConfigured()) return;
    try {
      await this.redisPool.executeCommand(['DEL', this.jobPayloadRedisKey(jobId)], 'jobQueue');
    } catch {
      // Non-fatal
    }
  }

  private async saveAttemptState(jobId: string, item: RenderedOutreachItem): Promise<void> {
    const key = item.attemptId || item.contactId;
    let map = this.memoryAttempts.get(jobId);
    if (!map) {
      map = new Map<string, RenderedOutreachItem>();
      this.memoryAttempts.set(jobId, map);
    }
    map.set(key, structuredClone(item));
    if (!this.redisPool?.isConfigured()) return;
    try {
      await this.redisPool.executePipeline(
        [
          ['HSET', this.jobAttemptsRedisKey(jobId), key, JSON.stringify(item)],
          ['EXPIRE', this.jobAttemptsRedisKey(jobId), String(JOB_TTL_SECONDS)],
        ],
        'jobQueue'
      );
    } catch {
      // Non-fatal
    }
  }

  private async loadAttemptMap(jobId: string): Promise<Map<string, RenderedOutreachItem>> {
    const map = new Map<string, RenderedOutreachItem>(this.memoryAttempts.get(jobId) || []);
    if (!this.redisPool?.isConfigured()) return map;
    try {
      const raw = await this.redisPool.executeCommand(
        ['HGETALL', this.jobAttemptsRedisKey(jobId)],
        'jobQueue'
      );
      if (Array.isArray(raw)) {
        for (let i = 0; i + 1 < raw.length; i += 2) {
          const field = String(raw[i]);
          const val = String(raw[i + 1]);
          try {
            const parsed = JSON.parse(val) as RenderedOutreachItem;
            if (!map.has(field)) map.set(field, parsed);
          } catch {
            // Skip malformed entry
          }
        }
      } else if (raw && typeof raw === 'object') {
        for (const [field, val] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof val !== 'string') continue;
          try {
            const parsed = JSON.parse(val) as RenderedOutreachItem;
            if (!map.has(field)) map.set(field, parsed);
          } catch {
            // Skip malformed entry
          }
        }
      }
    } catch {
      // Return in-memory snapshot
    }
    return map;
  }

  async markJobCommitted(
    workspaceId: string,
    jobId: string,
    commitKey?: string
  ): Promise<{ alreadyCommitted: boolean; job: BackgroundJobRecord | null }> {
    const job = await this.getJob(workspaceId, jobId);
    if (!job) return { alreadyCommitted: false, job: null };
    if (job.committedAt) {
      return { alreadyCommitted: true, job };
    }
    const nowIso = new Date().toISOString();
    job.committedAt = nowIso;
    job.commitKey = (commitKey || `commit_${jobId}`).slice(0, 160);
    await this.persistJobState(job, { force: true });
    return { alreadyCommitted: false, job: structuredClone(job) };
  }

  /**
   * Reconciles durable queued and interrupted processing jobs after restart.
   * Any recipient attempt stuck in 'sending' is conservatively classified as
   * 'delivery_unknown' instead of blindly resending.
   */
  async recoverPendingJobs(): Promise<{ requeued: number; reconciledUnknown: number }> {
    if (!this.redisPool?.isConfigured() || this.drained) {
      return { requeued: 0, reconciledUnknown: 0 };
    }
    let requeued = 0;
    let reconciledUnknown = 0;
    try {
      const pendingIds = await this.redisPool.executeCommand(
        ['LRANGE', this.pendingRedisQueueKey(), '0', '200'],
        'jobQueue'
      );
      if (!Array.isArray(pendingIds)) {
        return { requeued: 0, reconciledUnknown: 0 };
      }
      const seen = new Set<string>();
      for (const rawId of pendingIds) {
        const jobId = String(rawId || '').trim();
        if (!jobId || seen.has(jobId)) continue;
        seen.add(jobId);
        if (this.pendingQueue.some((e) => e.job.id === jobId)) continue;

        const rawJob = await this.redisPool.executeCommand(
          ['GET', this.jobRedisKey(jobId)],
          'jobQueue'
        );
        if (typeof rawJob !== 'string' || !rawJob) continue;
        const job = JSON.parse(rawJob) as BackgroundJobRecord;
        if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
          await this.removePendingJobFromRedis(jobId);
          continue;
        }
        if (await this.isCancelledAnywhere(jobId)) {
          await this.removePendingJobFromRedis(jobId);
          continue;
        }

        const payload = await this.loadJobPayload(jobId);
        if (!payload) {
          job.status = 'failed';
          job.completedAt = new Date().toISOString();
          job.error = 'Job payload unavailable after server restart; please retry manually.';
          job.progress.message = job.error;
          await this.persistJobState(job, { force: true });
          await this.removePendingJobFromRedis(jobId);
          continue;
        }

        // Convert any in-flight 'sending' recipient attempt to 'delivery_unknown' before resuming.
        if (job.type === 'outreach_campaign_batch') {
          const attempts = await this.loadAttemptMap(jobId);
          for (const item of attempts.values()) {
            if (item.status === 'sending') {
              item.status = 'delivery_unknown';
              item.error =
                'Interrupted while sending during server restart. Check Sent folder before retrying.';
              await this.saveAttemptState(jobId, item);
              reconciledUnknown++;
            }
          }
        }

        job.status = 'queued';
        job.leaseExpiresAt = null;
        job.attempts = (job.attempts || 0) + 1;
        job.progress.message = 'Recovered after restart; resuming undispatched items...';
        await this.persistJobState(job, { force: true });
        this.pendingQueue.push({ job, payload });
        requeued++;
      }
      if (requeued > 0) {
        this.scheduleNextWorkers();
      }
    } catch {
      // Non-fatal during startup if Redis is briefly unreachable
    }
    return { requeued, reconciledUnknown };
  }

  private async isCancelledAnywhere(jobId: string): Promise<boolean> {
    if (this.cancelledIds.has(jobId)) return true;
    if (!this.redisPool?.isConfigured()) return false;
    try {
      const flag = await this.redisPool.executeCommand(
        ['GET', this.jobCancelRedisKey(jobId)],
        'jobQueue'
      );
      if (flag === '1') {
        this.cancelledIds.add(jobId);
        return true;
      }
    } catch {
      // Rely on local cancellation set during transient Redis blip
    }
    return false;
  }

  private async isPausedAnywhere(jobId: string): Promise<boolean> {
    if (this.pausedIds.has(jobId)) return true;
    if (!this.redisPool?.isConfigured()) return false;
    try {
      const flag = await this.redisPool.executeCommand(
        ['GET', this.jobPauseRedisKey(jobId)],
        'jobQueue'
      );
      if (flag === '1') {
        this.pausedIds.add(jobId);
        return true;
      }
    } catch {
      // Rely on local paused set
    }
    return false;
  }

  private async persistJobState(
    job: BackgroundJobRecord,
    options?: { force?: boolean }
  ): Promise<void> {
    const isTerminal =
      job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled';
    const nowMs = Date.now();
    const prev = this.lastPersistByJob.get(job.id);
    const shouldWrite =
      Boolean(options?.force) ||
      isTerminal ||
      !prev ||
      nowMs - prev.atMs >= this.PROGRESS_PERSIST_INTERVAL_MS ||
      job.progress.percent - prev.percent >= 10;

    this.memoryJobs.set(job.id, structuredClone(job));

    if (!shouldWrite) {
      return;
    }
    this.lastPersistByJob.set(job.id, { atMs: nowMs, percent: job.progress.percent });
    if (isTerminal) {
      this.lastPersistByJob.delete(job.id);
    }

    const existingList = this.memoryWorkspaceIndex.get(job.workspaceId) || [];
    if (!existingList.includes(job.id)) {
      const updated = [job.id, ...existingList].slice(0, MAX_JOBS_PER_WORKSPACE);
      this.memoryWorkspaceIndex.set(job.workspaceId, updated);
    }

    // Evict stale completed entries and cap workspace index RAM to prevent unbounded growth
    if (this.memoryJobs.size > 500) {
      for (const [id, cached] of this.memoryJobs.entries()) {
        if (
          cached.status === 'completed' ||
          cached.status === 'failed' ||
          cached.status === 'cancelled'
        ) {
          this.memoryJobs.delete(id);
          if (this.memoryJobs.size <= 350) break;
        }
      }
    }
    if (this.memoryWorkspaceIndex.size > 1000) {
      const keys = Array.from(this.memoryWorkspaceIndex.keys());
      for (const key of keys.slice(0, this.memoryWorkspaceIndex.size - 800)) {
        this.memoryWorkspaceIndex.delete(key);
      }
    }

    if (this.redisPool?.isConfigured()) {
      try {
        await this.redisPool.executePipeline(
          [['SET', this.jobRedisKey(job.id), JSON.stringify(job), 'EX', String(JOB_TTL_SECONDS)]],
          'jobQueue'
        );
      } catch {
        // Keep in-memory state intact on transient Redis errors
      }
    }
  }

  private async registerWorkspaceJobInRedis(workspaceId: string, jobId: string): Promise<void> {
    if (!this.redisPool?.isConfigured()) return;
    try {
      const wsKey = this.workspaceListKey(workspaceId);
      await this.redisPool.executePipeline(
        [
          ['LPUSH', wsKey, jobId],
          ['LTRIM', wsKey, '0', String(MAX_JOBS_PER_WORKSPACE - 1)],
          ['EXPIRE', wsKey, String(JOB_TTL_SECONDS)],
          ['RPUSH', this.pendingRedisQueueKey(), jobId],
        ],
        'jobQueue'
      );
    } catch {
      // Fallback safely to in-memory tracking
    }
  }

  private async removePendingJobFromRedis(jobId?: string): Promise<void> {
    if (!this.redisPool?.isConfigured()) return;
    try {
      if (jobId) {
        await this.redisPool.executeCommand(
          ['LREM', this.pendingRedisQueueKey(), '1', jobId],
          'jobQueue'
        );
      } else {
        await this.redisPool.executeCommand(['LPOP', this.pendingRedisQueueKey()], 'jobQueue');
      }
    } catch {
      // Non-fatal
    }
  }

  private async countActiveJobsForWorkspace(workspaceId: string): Promise<number> {
    const localCount = Array.from(this.memoryJobs.values()).filter(
      (j) =>
        j.workspaceId === workspaceId &&
        (j.status === 'queued' || j.status === 'processing')
    ).length;

    if (!this.redisPool?.isConfigured()) return localCount;
    try {
      const remoteCount = await this.redisPool.executeCommand(
        ['SCARD', this.workspaceActiveKey(workspaceId)],
        'jobQueue'
      );
      const parsed = Number(remoteCount);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.max(localCount, parsed);
      }
    } catch {
      // Fallback to local count on transient Redis read failure
    }
    return localCount;
  }

  private async markJobActiveInRedis(workspaceId: string, jobId: string): Promise<void> {
    if (!this.redisPool?.isConfigured()) return;
    try {
      const key = this.workspaceActiveKey(workspaceId);
      await this.redisPool.executePipeline(
        [
          ['SADD', key, jobId],
          ['EXPIRE', key, String(JOB_TTL_SECONDS)],
        ],
        'jobQueue'
      );
    } catch {
      // Non-fatal
    }
  }

  private async unmarkJobActiveInRedis(workspaceId: string, jobId: string): Promise<void> {
    if (!this.redisPool?.isConfigured()) return;
    try {
      await this.redisPool.executeCommand(
        ['SREM', this.workspaceActiveKey(workspaceId), jobId],
        'jobQueue'
      );
    } catch {
      // Non-fatal
    }
  }

  async enqueue(input: EnqueueJobInput): Promise<BackgroundJobRecord> {
    if (this.drained) {
      throw new Error('Background job processor is shutting down.');
    }

    const activeOrQueuedForWorkspace = await this.countActiveJobsForWorkspace(input.workspaceId);

    if (activeOrQueuedForWorkspace >= 20) {
      throw new Error('Workspace background job queue limit reached (max 20 active jobs).');
    }

    let totalItems = 0;
    let defaultLabel = 'Background Task';

    if (input.type === 'bulk_csv_contacts_import') {
      const p = input.payload as BulkContactsJobPayload;
      if (
        !Array.isArray(p.headers) ||
        p.headers.length === 0 ||
        !p.headers.every((h) => typeof h === 'string') ||
        !Array.isArray(p.rows) ||
        !Array.isArray(p.mappings)
      ) {
        throw new Error('Invalid bulk contact CSV job payload.');
      }
      if (p.rows.length === 0 || p.rows.length > MAX_ROWS_PER_JOB) {
        throw new Error(`Bulk contact import accepts 1 to ${MAX_ROWS_PER_JOB} rows per job.`);
      }
      if (!p.rows.every((r) => Array.isArray(r))) {
        throw new Error('Each CSV row in bulk contact import must be an array of strings.');
      }
      totalItems = p.rows.length;
      defaultLabel = `Import ${totalItems} contacts`;
    } else if (input.type === 'bulk_csv_companies_import') {
      const p = input.payload as BulkCompaniesJobPayload;
      if (
        !Array.isArray(p.headers) ||
        p.headers.length === 0 ||
        !p.headers.every((h) => typeof h === 'string') ||
        !Array.isArray(p.rows) ||
        !Array.isArray(p.mappings)
      ) {
        throw new Error('Invalid bulk company CSV job payload.');
      }
      if (p.rows.length === 0 || p.rows.length > MAX_ROWS_PER_JOB) {
        throw new Error(`Bulk company import accepts 1 to ${MAX_ROWS_PER_JOB} rows per job.`);
      }
      if (!p.rows.every((r) => Array.isArray(r))) {
        throw new Error('Each CSV row in bulk company import must be an array of strings.');
      }
      totalItems = p.rows.length;
      defaultLabel = `Import ${totalItems} companies`;
    } else if (input.type === 'outreach_campaign_batch') {
      const p = input.payload as OutreachBatchJobPayload;
      if (
        !p.campaignId ||
        typeof p.campaignId !== 'string' ||
        (p.channel !== 'Email' && p.channel !== 'WhatsApp' && p.channel !== 'SMS') ||
        typeof p.bodyTemplate !== 'string' ||
        !p.bodyTemplate.trim() ||
        !Array.isArray(p.recipients)
      ) {
        throw new Error('Invalid outreach batch payload.');
      }
      if (p.recipients.length === 0 || p.recipients.length > MAX_RECIPIENTS_PER_OUTREACH) {
        throw new Error(
          `Batch outreach accepts 1 to ${MAX_RECIPIENTS_PER_OUTREACH} recipients per job.`
        );
      }
      if (!p.recipients.every((r) => r && typeof r === 'object' && typeof r.contactId === 'string')) {
        throw new Error('Each outreach recipient must be an object with a contactId.');
      }
      totalItems = p.recipients.length;
      defaultLabel = `Outreach (${p.channel}) to ${totalItems} contacts`;
    } else {
      throw new Error(`Unsupported background job type: ${String(input.type)}`);
    }

    const job: BackgroundJobRecord = {
      id: `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      workspaceId: input.workspaceId,
      ...(input.actorUid ? { actorUid: input.actorUid } : {}),
      ...(typeof input.actorIsAdmin === 'boolean' ? { actorIsAdmin: input.actorIsAdmin } : {}),
      type: input.type,
      label: input.label?.trim().slice(0, 120) || defaultLabel,
      status: 'queued',
      progress: {
        processed: 0,
        total: totalItems,
        percent: 0,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        unknown: 0,
        message: 'Queued for background worker',
      },
      createdAt: new Date().toISOString(),
      startedAt: null,
      completedAt: null,
      committedAt: null,
      commitKey: null,
      leaseExpiresAt: null,
      attempts: 0,
      error: null,
      result: null,
    };

    await this.persistJobState(job, { force: true });
    await this.persistJobPayload(job.id, input.payload);
    await this.registerWorkspaceJobInRedis(input.workspaceId, job.id);
    await this.markJobActiveInRedis(input.workspaceId, job.id);

    this.pendingQueue.push({ job, payload: input.payload });
    this.scheduleNextWorkers();

    return structuredClone(job);
  }

  async getJob(workspaceId: string, jobId: string): Promise<BackgroundJobRecord | null> {
    const cached = this.memoryJobs.get(jobId);
    if (cached) {
      if (cached.workspaceId !== workspaceId) return null;
      return structuredClone(cached);
    }

    if (this.redisPool?.isConfigured()) {
      try {
        const raw = await this.redisPool.executeCommand(
          ['GET', this.jobRedisKey(jobId)],
          'jobQueue'
        );
        if (typeof raw === 'string' && raw) {
          const parsed = JSON.parse(raw) as BackgroundJobRecord;
          if (parsed.workspaceId !== workspaceId) return null;
          this.memoryJobs.set(jobId, parsed);
          return structuredClone(parsed);
        }
      } catch {
        return null;
      }
    }
    return null;
  }

  async listJobs(workspaceId: string, limit = 20): Promise<BackgroundJobRecord[]> {
    const cap = Math.max(1, Math.min(50, Math.round(Number.isFinite(limit) ? limit : 20)));
    let ids = this.memoryWorkspaceIndex.get(workspaceId) || [];

    if (ids.length === 0 && this.redisPool?.isConfigured()) {
      try {
        const redisIds = await this.redisPool.executeCommand(
          ['LRANGE', this.workspaceListKey(workspaceId), '0', String(cap - 1)],
          'jobQueue'
        );
        if (Array.isArray(redisIds)) {
          ids = redisIds.map(String);
        }
      } catch {
        ids = [];
      }
    }

    const targetIds = ids.slice(0, cap);
    if (targetIds.length === 0) return [];

    // Resolve cached hits first, then batch-fetch any misses via single MGET call
    const byId = new Map<string, BackgroundJobRecord>();
    const missingIds: string[] = [];
    for (const id of targetIds) {
      const cached = this.memoryJobs.get(id);
      if (cached) {
        if (cached.workspaceId === workspaceId) {
          byId.set(id, structuredClone(cached));
        }
      } else {
        missingIds.push(id);
      }
    }

    if (missingIds.length > 0 && this.redisPool?.isConfigured()) {
      try {
        const rawList = await this.redisPool.executeCommand(
          ['MGET', ...missingIds.map((id) => this.jobRedisKey(id))],
          'jobQueue'
        );
        if (Array.isArray(rawList)) {
          for (let i = 0; i < missingIds.length; i++) {
            const raw = rawList[i];
            if (typeof raw !== 'string' || !raw) continue;
            try {
              const parsed = JSON.parse(raw) as BackgroundJobRecord;
              if (parsed && parsed.workspaceId === workspaceId) {
                this.memoryJobs.set(missingIds[i], parsed);
                byId.set(missingIds[i], structuredClone(parsed));
              }
            } catch {
              // Skip corrupted JSON entry safely
            }
          }
        }
      } catch {
        // Fallback to whatever was resolved in memory
      }
    }

    const jobs: BackgroundJobRecord[] = [];
    for (const id of targetIds) {
      const resolved = byId.get(id);
      if (resolved) jobs.push(resolved);
    }
    return jobs;
  }

  async cancelJob(workspaceId: string, jobId: string): Promise<BackgroundJobRecord | null> {
    const job = await this.getJob(workspaceId, jobId);
    if (!job) return null;

    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      return job;
    }

    this.cancelledIds.add(jobId);
    if (this.cancelledIds.size > 2000) {
      const oldest = this.cancelledIds.values().next().value;
      if (oldest) this.cancelledIds.delete(oldest);
    }
    if (this.redisPool?.isConfigured()) {
      await this.redisPool
        .executeCommand(
          ['SET', this.jobCancelRedisKey(jobId), '1', 'EX', String(JOB_TTL_SECONDS)],
          'jobQueue'
        )
        .catch(() => undefined);
    }
    const queueIdx = this.pendingQueue.findIndex((entry) => entry.job.id === jobId);
    if (queueIdx !== -1) {
      this.pendingQueue.splice(queueIdx, 1);
      await this.removePendingJobFromRedis(jobId);
    } else {
      await this.removePendingJobFromRedis(jobId);
    }
    await this.unmarkJobActiveInRedis(workspaceId, jobId);

    job.status = 'cancelled';
    job.completedAt = new Date().toISOString();
    job.progress.message = 'Cancelled by user';
    await this.persistJobState(job, { force: true });
    return structuredClone(job);
  }

  async pauseJob(workspaceId: string, jobId: string): Promise<BackgroundJobRecord | null> {
    const job = await this.getJob(workspaceId, jobId);
    if (!job) return null;

    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      return job;
    }

    this.pausedIds.add(jobId);
    if (this.redisPool?.isConfigured()) {
      await this.redisPool
        .executeCommand(
          ['SET', this.jobPauseRedisKey(jobId), '1', 'EX', String(JOB_TTL_SECONDS)],
          'jobQueue'
        )
        .catch(() => undefined);
    }

    job.status = 'paused';
    job.progress.message = 'Paused by user';
    await this.persistJobState(job, { force: true });
    return structuredClone(job);
  }

  async resumeJob(workspaceId: string, jobId: string): Promise<BackgroundJobRecord | null> {
    const job = await this.getJob(workspaceId, jobId);
    if (!job) return null;

    if (job.status !== 'paused') {
      return job;
    }

    this.pausedIds.delete(jobId);
    if (this.redisPool?.isConfigured()) {
      await this.redisPool
        .executeCommand(['DEL', this.jobPauseRedisKey(jobId)], 'jobQueue')
        .catch(() => undefined);
    }

    job.status = 'processing';
    job.progress.message = 'Resuming background job...';
    await this.persistJobState(job, { force: true });
    return structuredClone(job);
  }

  private scheduleNextWorkers() {
    while (
      !this.drained &&
      this.activeWorkers < this.maxConcurrentWorkers &&
      this.pendingQueue.length > 0
    ) {
      const next = this.pendingQueue.shift();
      if (!next) break;
      this.activeWorkers++;
      void this.runEntry(next).finally(() => {
        this.activeWorkers = Math.max(0, this.activeWorkers - 1);
        this.totalProcessedJobs++;
        this.scheduleNextWorkers();
      });
    }
  }

  private async runEntry(entry: InternalQueuedEntry): Promise<void> {
    const { job, payload } = entry;
    await this.removePendingJobFromRedis(job.id);

    if ((await this.isCancelledAnywhere(job.id)) || this.drained) {
      await this.unmarkJobActiveInRedis(job.workspaceId, job.id);
      return;
    }

    job.status = 'processing';
    job.startedAt = job.startedAt || new Date().toISOString();
    job.leaseExpiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    job.attempts = (job.attempts || 0) + 1;
    job.progress.message = 'Worker started';
    await this.persistJobState(job, { force: true });

    try {
      if (job.type === 'bulk_csv_contacts_import') {
        await this.processBulkContactsJob(job, payload as BulkContactsJobPayload);
      } else if (job.type === 'bulk_csv_companies_import') {
        await this.processBulkCompaniesJob(job, payload as BulkCompaniesJobPayload);
      } else if (job.type === 'outreach_campaign_batch') {
        await this.processOutreachBatchJob(job, payload as OutreachBatchJobPayload);
      }
    } catch (err) {
      if (!(await this.isCancelledAnywhere(job.id))) {
        job.status = 'failed';
        job.completedAt = new Date().toISOString();
        job.error = err instanceof Error ? err.message : 'Background job execution failed.';
        job.progress.message = job.error;
        await this.persistJobState(job, { force: true });
      }
    } finally {
      await this.unmarkJobActiveInRedis(job.workspaceId, job.id);
    }
  }

  private async processBulkContactsJob(
    job: BackgroundJobRecord,
    payload: BulkContactsJobPayload
  ): Promise<void> {
    const validation = validateContactCsvImport(
      payload.headers,
      payload.rows,
      payload.mappings,
      payload.customFields
    );

    if (!validation.isValid) {
      throw new Error(
        validation.issues[0]?.message || 'CSV schema validation failed for bulk contact import.'
      );
    }

    const existingEmails = new Set(
      (payload.existingEmails || []).map((e) => e.trim().toLowerCase()).filter(Boolean)
    );
    const existingPhoneKeys = new Set(
      (payload.existingPhoneKeys || []).map((p) => p.trim()).filter(Boolean)
    );
    const existingCompanies = new Set(
      (payload.existingCompanyNames || []).map((n) => n.trim().toLowerCase()).filter(Boolean)
    );

    const importedContacts: NormalizedContactImportOutput[] = [];
    const autoCompanySet = new Set<string>();
    const rowErrors: string[] = [];
    const skipDupes = payload.skipExistingDuplicates !== false;
    const autoCreate = payload.autoCreateCompanies !== false;
    const rows = validation.parsedRows;
    const today = todayISO();

    for (let i = 0; i < rows.length; i += CSV_CHUNK_SIZE) {
      if ((await this.isCancelledAnywhere(job.id)) || this.drained) {
        return;
      }

      const chunk = rows.slice(i, i + CSV_CHUNK_SIZE);
      for (const r of chunk) {
        if (r.rowErrors.length > 0) {
          rowErrors.push(`Row ${r.rowNumber}: ${r.rowErrors[0]}`);
          job.progress.failed++;
          continue;
        }

        const pk = phoneKey(r.phone);
        const isDuplicate =
          (!isPlaceholderEmail(r.email) && existingEmails.has(r.email)) ||
          (Boolean(pk) && existingPhoneKeys.has(pk));

        if (skipDupes && isDuplicate) {
          job.progress.skipped++;
          continue;
        }

        if (!isPlaceholderEmail(r.email)) existingEmails.add(r.email);
        if (pk) existingPhoneKeys.add(pk);

        const companyName = r.companyName.trim();
        if (autoCreate && companyName && !existingCompanies.has(companyName.toLowerCase())) {
          existingCompanies.add(companyName.toLowerCase());
          autoCompanySet.add(companyName);
        }

        importedContacts.push({
          firstName: r.firstName,
          lastName: r.lastName,
          email: r.email,
          phone: r.phone,
          jobTitle: r.jobTitle,
          companyName,
          lifecycleStage: r.lifecycleStage,
          leadStatus: 'New',
          leadScore: 45,
          source: r.source,
          tags: ['CSV Import'],
          notes: r.notes,
          lastContactedAt: today,
          customValues: r.customValues,
        });
        job.progress.succeeded++;
      }

      job.progress.processed = Math.min(rows.length, i + chunk.length);
      job.progress.percent = Math.round((job.progress.processed / rows.length) * 100);
      job.progress.message = `Processed ${job.progress.processed} of ${rows.length} contacts`;
      await this.persistJobState(job);

      if (i + CSV_CHUNK_SIZE < rows.length) {
        await yieldToEventLoop();
      }
    }

    job.status = 'completed';
    job.completedAt = new Date().toISOString();
    job.progress.percent = 100;
    job.progress.message = `Prepared ${importedContacts.length} contacts (${job.progress.skipped} duplicates skipped)`;
    job.result = {
      kind: 'bulk_csv_contacts_import',
      importedContacts,
      autoCompanies: Array.from(autoCompanySet),
      skippedDuplicates: job.progress.skipped,
      rowErrors,
    };
    await this.persistJobState(job);
  }

  private async processBulkCompaniesJob(
    job: BackgroundJobRecord,
    payload: BulkCompaniesJobPayload
  ): Promise<void> {
    const validation = validateCompanyCsvImport(
      payload.headers,
      payload.rows,
      payload.mappings,
      payload.customFields
    );

    if (!validation.isValid) {
      throw new Error(
        validation.issues[0]?.message || 'CSV schema validation failed for bulk company import.'
      );
    }

    const existingNames = new Set(
      (payload.existingCompanyNames || []).map((n) => n.trim().toLowerCase()).filter(Boolean)
    );
    const existingDomains = new Set(
      (payload.existingDomains || [])
        .map((d) => d.trim().toLowerCase().replace(/^https?:\/\//i, ''))
        .filter(Boolean)
    );

    const importedCompanies: NormalizedCompanyImportOutput[] = [];
    const rowErrors: string[] = [];
    const skipDupes = payload.skipExistingDuplicates !== false;
    const rows = validation.parsedRows;

    for (let i = 0; i < rows.length; i += CSV_CHUNK_SIZE) {
      if ((await this.isCancelledAnywhere(job.id)) || this.drained) {
        return;
      }

      const chunk = rows.slice(i, i + CSV_CHUNK_SIZE);
      for (const r of chunk) {
        if (r.rowErrors.length > 0) {
          rowErrors.push(`Row ${r.rowNumber}: ${r.rowErrors[0]}`);
          job.progress.failed++;
          continue;
        }

        const normName = r.name.trim().toLowerCase();
        const normDomain = r.domain.trim().toLowerCase();
        const isDuplicate =
          existingNames.has(normName) || (Boolean(normDomain) && existingDomains.has(normDomain));

        if (skipDupes && isDuplicate) {
          job.progress.skipped++;
          continue;
        }

        existingNames.add(normName);
        if (normDomain) existingDomains.add(normDomain);

        importedCompanies.push({
          name: r.name,
          domain: r.domain,
          industry: r.industry,
          size: r.size,
          annualRevenue: r.annualRevenue,
          phone: r.phone,
          city: r.city,
          country: r.country,
          accountType: r.accountType,
          notes: r.notes,
          customValues: r.customValues,
        });
        job.progress.succeeded++;
      }

      job.progress.processed = Math.min(rows.length, i + chunk.length);
      job.progress.percent = Math.round((job.progress.processed / rows.length) * 100);
      job.progress.message = `Processed ${job.progress.processed} of ${rows.length} companies`;
      await this.persistJobState(job);

      if (i + CSV_CHUNK_SIZE < rows.length) {
        await yieldToEventLoop();
      }
    }

    job.status = 'completed';
    job.completedAt = new Date().toISOString();
    job.progress.percent = 100;
    job.progress.message = `Prepared ${importedCompanies.length} companies (${job.progress.skipped} duplicates skipped)`;
    job.result = {
      kind: 'bulk_csv_companies_import',
      importedCompanies,
      skippedDuplicates: job.progress.skipped,
      rowErrors,
    };
    await this.persistJobState(job);
  }

  private async processOutreachBatchJob(
    job: BackgroundJobRecord,
    payload: OutreachBatchJobPayload
  ): Promise<void> {
    const deliveries: RenderedOutreachItem[] = [];
    const recipients = payload.recipients;
    const seenEmails = new Set<string>();

    for (let i = 0; i < recipients.length; i += OUTREACH_CHUNK_SIZE) {
      if ((await this.isCancelledAnywhere(job.id)) || this.drained) {
        return;
      }

      // Check if job was paused
      while (await this.isPausedAnywhere(job.id)) {
        if ((await this.isCancelledAnywhere(job.id)) || this.drained) {
          return;
        }
        await new Promise((res) => setTimeout(res, 250));
      }

      const chunk = recipients.slice(i, i + OUTREACH_CHUNK_SIZE);
      for (const r of chunk) {
        if (payload.channel === 'Email') {
          const normEmail = (r.email || '').trim().toLowerCase();
          if (!normEmail || !normEmail.includes('@') || isPlaceholderEmail(normEmail)) {
            job.progress.skipped++;
            deliveries.push({
              contactId: r.contactId,
              contactName: `${r.firstName} ${r.lastName}`.trim() || r.email || 'Unknown Contact',
              email: r.email || '',
              channel: 'Email',
              subject: renderTemplateTokens(payload.subjectTemplate, r).slice(0, 180),
              body: renderTemplateTokens(payload.bodyTemplate, r).slice(0, 3000),
              status: 'skipped',
              error: 'Missing or invalid email address',
            });
            continue;
          }

          if (r.emailOptOut) {
            job.progress.skipped++;
            deliveries.push({
              contactId: r.contactId,
              contactName: `${r.firstName} ${r.lastName}`.trim() || r.email,
              email: r.email,
              channel: 'Email',
              subject: renderTemplateTokens(payload.subjectTemplate, r).slice(0, 180),
              body: renderTemplateTokens(payload.bodyTemplate, r).slice(0, 3000),
              status: 'skipped',
              error: 'Contact opted out of marketing emails',
            });
            continue;
          }

          if (seenEmails.has(normEmail)) {
            job.progress.skipped++;
            deliveries.push({
              contactId: r.contactId,
              contactName: `${r.firstName} ${r.lastName}`.trim() || r.email,
              email: r.email,
              channel: 'Email',
              subject: renderTemplateTokens(payload.subjectTemplate, r).slice(0, 180),
              body: renderTemplateTokens(payload.bodyTemplate, r).slice(0, 3000),
              status: 'skipped',
              error: 'Duplicate email suppressed in batch',
            });
            continue;
          }
          seenEmails.add(normEmail);

          const tokenCtx = {
            senderName: payload.senderName,
            bookingLink: payload.bookingLink,
            painPoint: payload.painPoint,
          };
          const subject = renderTemplateTokens(payload.subjectTemplate, r, tokenCtx).slice(0, 180);
          const body = renderTemplateTokens(payload.bodyTemplate, r, tokenCtx).slice(0, 3000);

          if (this.executeOutreachEmail) {
            const globalIndex = i + chunk.indexOf(r);
            const attemptId = buildStableAttemptId(job.id, globalIndex, r.contactId);
            const priorAttempts = await this.loadAttemptMap(job.id);
            const prior =
              priorAttempts.get(attemptId) ||
              Array.from(priorAttempts.values()).find(
                (item) => item.contactId === r.contactId && item.status !== 'queued'
              );
            if (prior && prior.status !== 'queued') {
              // Never re-dispatch an item that was already sent, failed terminally, or left uncertain.
              deliveries.push(prior);
              if (prior.status === 'sent') job.progress.succeeded++;
              else if (prior.status === 'failed') job.progress.failed++;
              else if (prior.status === 'delivery_unknown') {
                job.progress.unknown = (job.progress.unknown || 0) + 1;
              } else if (prior.status === 'skipped') job.progress.skipped++;
              continue;
            }

            // Persist 'sending' attempt BEFORE calling provider so crashes never trigger blind resend.
            const contactName = `${r.firstName} ${r.lastName}`.trim() || r.email;
            const sendingItem: RenderedOutreachItem = {
              contactId: r.contactId,
              contactName,
              email: r.email,
              channel: 'Email',
              subject,
              body,
              status: 'sending',
              attemptId,
            };
            await this.saveAttemptState(job.id, sendingItem);

            let lastError = '';
            let lastErrorCode = '';
            let sendOk = false;
            let deliveredMessageId: string | undefined;
            let deliveryUnknown = false;
            const maxAttempts = 2;
            for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
              try {
                const sendResult = await this.executeOutreachEmail({
                  workspaceId: job.workspaceId,
                  actorUid: job.actorUid,
                  actorIsAdmin: job.actorIsAdmin,
                  senderAccountId: payload.senderAccountId,
                  attemptId,
                  to: r.email,
                  subject,
                  body,
                });
                if (sendResult.ok) {
                  sendOk = true;
                  deliveredMessageId = sendResult.messageId;
                  break;
                }
                lastError = sendResult.error || 'Failed to send outreach email';
                lastErrorCode = sendResult.errorCode || '';
                if (isAmbiguousDeliveryTimeout(lastError, sendResult.deliveryUnknown || lastErrorCode === 'DELIVERY_TIMEOUT_UNKNOWN')) {
                  deliveryUnknown = true;
                  break;
                }
                // Stop immediately if sender authorization was revoked mid-job.
                if (lastErrorCode === 'SENDER_FORBIDDEN' || lastErrorCode === 'SENDER_DISCONNECTED' || lastErrorCode === 'SENDER_NOT_FOUND') {
                  break;
                }
                if (attempt < maxAttempts && isSafePreDispatchTransientError(lastError)) {
                  await new Promise((res) => setTimeout(res, 250 * attempt));
                  continue;
                }
                break;
              } catch (err) {
                lastError = err instanceof Error ? err.message : 'Unknown email send error';
                if (isAmbiguousDeliveryTimeout(lastError)) {
                  deliveryUnknown = true;
                  break;
                }
                if (attempt < maxAttempts && isSafePreDispatchTransientError(lastError)) {
                  await new Promise((res) => setTimeout(res, 250 * attempt));
                  continue;
                }
                break;
              }
            }

            if (sendOk) {
              const sentItem: RenderedOutreachItem = {
                contactId: r.contactId,
                contactName,
                email: r.email,
                channel: 'Email',
                subject,
                body,
                status: 'sent',
                attemptId,
                ...(deliveredMessageId ? { messageId: deliveredMessageId } : {}),
                deliveredAt: new Date().toISOString(),
              };
              deliveries.push(sentItem);
              await this.saveAttemptState(job.id, sentItem);
              job.progress.succeeded++;
            } else if (deliveryUnknown) {
              const unknownItem: RenderedOutreachItem = {
                contactId: r.contactId,
                contactName,
                email: r.email,
                channel: 'Email',
                subject,
                body,
                status: 'delivery_unknown',
                attemptId,
                error:
                  lastError ||
                  'Delivery status uncertain due to timeout after dispatch. Check Sent folder before retrying.',
              };
              deliveries.push(unknownItem);
              await this.saveAttemptState(job.id, unknownItem);
              job.progress.unknown = (job.progress.unknown || 0) + 1;
            } else {
              const failedItem: RenderedOutreachItem = {
                contactId: r.contactId,
                contactName,
                email: r.email,
                channel: 'Email',
                subject,
                body,
                status: 'failed',
                attemptId,
                error: lastError || 'Failed to send outreach email',
              };
              deliveries.push(failedItem);
              await this.saveAttemptState(job.id, failedItem);
              job.progress.failed++;
              if (
                lastErrorCode === 'SENDER_FORBIDDEN' ||
                lastErrorCode === 'SENDER_DISCONNECTED' ||
                lastErrorCode === 'SENDER_NOT_FOUND'
              ) {
                job.result = {
                  kind: 'outreach_campaign_batch',
                  campaignId: payload.campaignId,
                  campaignName: payload.campaignName,
                  channel: payload.channel,
                  deliveries,
                };
                job.progress.processed = deliveries.length;
                job.progress.percent = Math.min(
                  100,
                  Math.round((deliveries.length / Math.max(1, job.progress.total)) * 100)
                );
                await this.clearJobPayload(job.id);
                throw new Error(
                  lastError || 'Outreach stopped because sender authorization was revoked.'
                );
              }
            }

            const throttleMs = payload.throttleMs ?? 80;
            if (throttleMs > 0) {
              await new Promise((res) => setTimeout(res, throttleMs));
            }
          } else {
            deliveries.push({
              contactId: r.contactId,
              contactName: `${r.firstName} ${r.lastName}`.trim() || r.email,
              email: r.email,
              channel: 'Email',
              subject,
              body,
              status: 'rendered_only',
            });
            job.progress.succeeded++;
          }
        } else {
          const hasPhone = Boolean((r.phone || '').replace(/\D/g, '').length >= 7);
          if (!hasPhone) {
            job.progress.skipped++;
            deliveries.push({
              contactId: r.contactId,
              contactName: `${r.firstName} ${r.lastName}`.trim() || r.phone || 'Unknown Contact',
              email: r.email || '',
              channel: payload.channel,
              subject: renderTemplateTokens(payload.subjectTemplate, r).slice(0, 180),
              body: renderTemplateTokens(payload.bodyTemplate, r).slice(0, 3000),
              status: 'skipped',
              error: 'Missing or invalid phone number',
            });
            continue;
          }

          deliveries.push({
            contactId: r.contactId,
            contactName: `${r.firstName} ${r.lastName}`.trim() || r.phone || 'Contact',
            email: r.email,
            channel: payload.channel,
            subject: renderTemplateTokens(payload.subjectTemplate, r).slice(0, 180),
            body: renderTemplateTokens(payload.bodyTemplate, r).slice(0, 3000),
            status: 'rendered_only',
          });
          job.progress.succeeded++;
        }
      }

      job.progress.processed = Math.min(recipients.length, i + chunk.length);
      job.progress.percent = Math.round((job.progress.processed / recipients.length) * 100);
      job.progress.message = `Processed ${job.progress.processed} of ${recipients.length} messages (${job.progress.succeeded} succeeded, ${job.progress.failed} failed, ${job.progress.skipped} skipped)`;
      await this.persistJobState(job);

      if (i + OUTREACH_CHUNK_SIZE < recipients.length) {
        await yieldToEventLoop();
      }
    }

    const unknownCount = job.progress.unknown || 0;
    job.status = 'completed';
    job.completedAt = new Date().toISOString();
    job.leaseExpiresAt = null;
    job.progress.percent = 100;
    job.progress.message =
      unknownCount > 0
        ? `Completed outreach batch (${job.progress.succeeded} sent, ${unknownCount} uncertain, ${job.progress.failed} failed, ${job.progress.skipped} skipped)`
        : `Completed outreach batch (${job.progress.succeeded} succeeded, ${job.progress.failed} failed, ${job.progress.skipped} skipped)`;
    job.result = {
      kind: 'outreach_campaign_batch',
      campaignId: payload.campaignId,
      campaignName: payload.campaignName,
      channel: payload.channel,
      deliveries,
    };
    await this.persistJobState(job, { force: true });
    await this.clearJobPayload(job.id);
  }

  async drain(timeoutMs = 10_000): Promise<void> {
    this.drained = true;
    this.pendingQueue.length = 0;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.activeWorkers > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

export function createBackgroundJobProcessor(
  options: BackgroundJobProcessorOptions = {}
): BackgroundJobProcessor {
  return new BackgroundJobProcessor(options);
}
