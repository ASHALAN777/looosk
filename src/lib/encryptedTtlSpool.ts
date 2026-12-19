import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sanitizeExternalText } from './sanitization.ts';

export interface StrippedPublicFormDefinition {
  workspaceId: string;
  formId: string;
  title: string;
  subtitle: string;
  brandColor: string;
  logoUrl: string;
  buttonText: string;
  thankYouMessage: string;
  fields: Array<{
    id: string;
    type: string;
    label: string;
    placeholder: string;
    required: boolean;
    options?: string[];
  }>;
  active: boolean;
  updatedAt: string;
}

export interface StagedInboundLeadPayload {
  workspaceId: string;
  formId: string;
  formName: string;
  fullName: string;
  email: string;
  phone: string;
  companyName: string;
  message: string;
  fields: Record<string, string | boolean>;
  submittedAt: string;
}

export interface StagedTransferPayload {
  transferId: string;
  workspaceId: string;
  senderUid: string;
  recipientUid: string;
  entityType: 'contact' | 'deal' | 'company' | 'workspace_bundle';
  entityId: string;
  payloadSha256: string;
  record: Record<string, unknown>;
  stagedAt: string;
}

export interface StagedAiJobInputPayload {
  jobId: string;
  reservationId: string;
  workspaceId: string;
  ownerUid: string;
  taskType: string;
  body: Record<string, unknown>;
  stagedAt: string;
}

export interface StagedAiJobResultPayload {
  jobId: string;
  reservationId: string;
  workspaceId: string;
  ownerUid: string;
  taskType: string;
  result: Record<string, unknown>;
  persistedAt: string;
}

export type SpoolEntryStatus = 'pending' | 'leased' | 'dlq';

export interface SpoolEntryMeta {
  id: string;
  kind: 'inbound_lead' | 'transfer_stage' | 'ai_job_input' | 'ai_job_result' | 'form_definition';
  workspaceId: string;
  ownerUid?: string;
  status: SpoolEntryStatus;
  retryCount: number;
  maxRetries: number;
  idempotencyKey?: string;
  payloadSha256: string;
  byteSize: number;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
  lastError?: string;
}

interface EncryptedEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  ct: string;
  meta: SpoolEntryMeta;
}

export interface EncryptedTtlSpoolOptions {
  spoolDir?: string;
  encryptionKeySecret?: string;
  persistToDisk?: boolean;
  leadTtlMs?: number;
  transferTtlMs?: number;
  aiInputTtlMs?: number;
  aiResultTtlMs?: number;
  formTtlMs?: number;
  maxLeadPayloadBytes?: number;
  maxTransferPayloadBytes?: number;
  maxAiPayloadBytes?: number;
  maxWorkspaceQueueDepth?: number;
  maxGlobalEntries?: number;
  maxGlobalBytes?: number;
  minPurgeIntervalMs?: number;
  maxRetries?: number;
}

export class SpoolError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'SpoolError';
    this.status = status;
    this.code = code;
  }
}

export const DEFAULT_LEAD_TTL_MS = 72 * 60 * 60 * 1000; // 72 hours
export const DEFAULT_TRANSFER_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_AI_INPUT_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_AI_RESULT_TTL_MS = 60 * 60 * 1000; // 60 minutes (safety TTL if unacknowledged)
export const DEFAULT_FORM_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const DEFAULT_MAX_LEAD_BYTES = 64 * 1024; // 64 KB
export const DEFAULT_MAX_TRANSFER_BYTES = 512 * 1024; // 512 KB
export const DEFAULT_MAX_AI_BYTES = 10 * 1024 * 1024; // 10 MB (validated media/audio/prompts)
export const DEFAULT_MAX_WORKSPACE_DEPTH = 500;
export const DEFAULT_MAX_GLOBAL_ENTRIES = Math.max(
  100,
  Number(process.env.VEYLO_SPOOL_MAX_ENTRIES) || 10_000
);
export const DEFAULT_MAX_GLOBAL_BYTES = Math.max(
  1024 * 1024,
  Number(process.env.VEYLO_SPOOL_MAX_BYTES) || 256 * 1024 * 1024
);
export const DEFAULT_MIN_PURGE_INTERVAL_MS = 5_000;
export const DEFAULT_MAX_RETRIES = 5;

function isSpoolTestRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID)
  );
}

function deriveAesKey(secretInput?: string): Buffer {
  const raw =
    secretInput?.trim() ||
    process.env.VEYLO_SPOOL_SECRET?.trim() ||
    process.env.APP_SECRET?.trim() ||
    process.env.MASTER_SESSION_SECRET?.trim() ||
    '';

  if (raw) {
    return crypto.createHash('sha256').update(`veylo-ttl-spool-v1:${raw}`).digest();
  }

  if (isSpoolTestRuntime()) {
    return crypto
      .createHash('sha256')
      .update('veylo-ttl-spool-v1:test-only-deterministic-key')
      .digest();
  }

  throw new SpoolError(
    503,
    'SPOOL_SECRET_REQUIRED',
    'Server VEYLO_SPOOL_SECRET is required for encrypted temporary staging.'
  );
}

function sanitizePathSegment(raw: string): string {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128) || 'unknown';
}

export function computeSha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export class EncryptedTtlSpool {
  private readonly explicitSecret?: string;
  private cachedAesKey: Buffer | null = null;
  private readonly persistToDisk: boolean;
  private readonly spoolDir: string;
  private readonly leadTtlMs: number;
  private readonly transferTtlMs: number;
  private readonly aiInputTtlMs: number;
  private readonly aiResultTtlMs: number;
  private readonly formTtlMs: number;
  private readonly maxLeadPayloadBytes: number;
  private readonly maxTransferPayloadBytes: number;
  private readonly maxAiPayloadBytes: number;
  private readonly maxWorkspaceQueueDepth: number;
  private readonly maxGlobalEntries: number;
  private readonly maxGlobalBytes: number;
  private readonly minPurgeIntervalMs: number;
  private readonly maxRetries: number;

  private readonly envelopes = new Map<string, EncryptedEnvelope>();
  private totalBufferedBytes = 0;
  private lastPurgeAtMs = 0;
  private readonly idempotencyIndex = new Map<string, { id: string; expiresAtMs: number }>();
  private readonly formsIndex = new Map<string, EncryptedEnvelope>();
  private dirReady = false;
  private loadedFromDisk = false;

  constructor(options: EncryptedTtlSpoolOptions = {}) {
    this.explicitSecret = options.encryptionKeySecret;
    this.persistToDisk = options.persistToDisk ?? process.env.NODE_ENV !== 'test';
    this.spoolDir =
      options.spoolDir ||
      process.env.VEYLO_SPOOL_DIR?.trim() ||
      path.join(os.tmpdir(), 'veylo-ttl-spool');
    this.leadTtlMs = options.leadTtlMs ?? DEFAULT_LEAD_TTL_MS;
    this.transferTtlMs = options.transferTtlMs ?? DEFAULT_TRANSFER_TTL_MS;
    this.aiInputTtlMs = options.aiInputTtlMs ?? DEFAULT_AI_INPUT_TTL_MS;
    this.aiResultTtlMs = options.aiResultTtlMs ?? DEFAULT_AI_RESULT_TTL_MS;
    this.formTtlMs = options.formTtlMs ?? DEFAULT_FORM_TTL_MS;
    this.maxLeadPayloadBytes = options.maxLeadPayloadBytes ?? DEFAULT_MAX_LEAD_BYTES;
    this.maxTransferPayloadBytes = options.maxTransferPayloadBytes ?? DEFAULT_MAX_TRANSFER_BYTES;
    this.maxAiPayloadBytes = options.maxAiPayloadBytes ?? DEFAULT_MAX_AI_BYTES;
    this.maxWorkspaceQueueDepth = options.maxWorkspaceQueueDepth ?? DEFAULT_MAX_WORKSPACE_DEPTH;
    this.maxGlobalEntries = options.maxGlobalEntries ?? DEFAULT_MAX_GLOBAL_ENTRIES;
    this.maxGlobalBytes = options.maxGlobalBytes ?? DEFAULT_MAX_GLOBAL_BYTES;
    this.minPurgeIntervalMs = options.minPurgeIntervalMs ?? DEFAULT_MIN_PURGE_INTERVAL_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  }

  private setEnvelope(key: string, env: EncryptedEnvelope): void {
    const prev = this.envelopes.get(key);
    if (prev) {
      this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - (prev.meta.byteSize || 0));
    }
    this.envelopes.set(key, env);
    this.totalBufferedBytes += env.meta.byteSize || 0;
  }

  private deleteEnvelope(key: string): boolean {
    const prev = this.envelopes.get(key);
    if (!prev) return false;
    this.totalBufferedBytes = Math.max(0, this.totalBufferedBytes - (prev.meta.byteSize || 0));
    return this.envelopes.delete(key);
  }

  private async maybePurgeExpired(nowMs: number): Promise<void> {
    if (nowMs - this.lastPurgeAtMs < this.minPurgeIntervalMs) {
      return;
    }
    await this.purgeExpired(nowMs);
  }

  private async enforceGlobalCapacity(additionalBytes: number, nowMs: number): Promise<void> {
    const overEntries = this.envelopes.size >= this.maxGlobalEntries;
    const overBytes = this.totalBufferedBytes + additionalBytes > this.maxGlobalBytes;
    if (!overEntries && !overBytes) return;
    await this.purgeExpired(nowMs);
    if (this.envelopes.size >= this.maxGlobalEntries) {
      throw new SpoolError(
        503,
        'SPOOL_GLOBAL_CAPACITY',
        'Temporary encrypted staging queue is currently at capacity. Please try again shortly.'
      );
    }
    if (this.totalBufferedBytes + additionalBytes > this.maxGlobalBytes) {
      throw new SpoolError(
        503,
        'SPOOL_MEMORY_LIMIT',
        'Temporary encrypted staging memory budget is currently full. Please retry shortly.'
      );
    }
  }

  private async ensureDirs(): Promise<void> {
    if (!this.persistToDisk) return;
    if (!this.dirReady) {
      await fs.mkdir(path.join(this.spoolDir, 'entries'), { recursive: true });
      await fs.mkdir(path.join(this.spoolDir, 'forms'), { recursive: true });
      this.dirReady = true;
    }
    if (!this.loadedFromDisk) {
      this.loadedFromDisk = true;
      await this.hydrateFromDisk().catch(() => undefined);
    }
  }

  private async hydrateFromDisk(): Promise<void> {
    if (!this.persistToDisk) return;
    const nowMs = Date.now();
    try {
      const entryFiles = await fs.readdir(path.join(this.spoolDir, 'entries'));
      for (const file of entryFiles) {
        if (!file.endsWith('.enc.json')) continue;
        const fullPath = path.join(this.spoolDir, 'entries', file);
        const raw = await fs.readFile(fullPath, 'utf8').catch(() => null);
        if (!raw) continue;
        try {
          const env = JSON.parse(raw) as EncryptedEnvelope;
          if (!env?.meta?.id || env.meta.expiresAtMs <= nowMs) {
            await fs.unlink(fullPath).catch(() => undefined);
            continue;
          }
          const key = this.composeKey(env.meta.workspaceId, env.meta.id);
          this.setEnvelope(key, env);
          if (env.meta.idempotencyKey) {
            this.idempotencyIndex.set(`${env.meta.workspaceId}:${env.meta.idempotencyKey}`, {
              id: env.meta.id,
              expiresAtMs: env.meta.expiresAtMs,
            });
          }
        } catch {
          // Ignore corrupt entry file
        }
      }
    } catch {
      // Directory may not exist yet
    }

    try {
      const formFiles = await fs.readdir(path.join(this.spoolDir, 'forms'));
      for (const file of formFiles) {
        const fullPath = path.join(this.spoolDir, 'forms', file);
        if (!file.endsWith('.enc.json')) {
          if (file.endsWith('.json')) {
            await fs.unlink(fullPath).catch(() => undefined);
          }
          continue;
        }
        const raw = await fs.readFile(fullPath, 'utf8').catch(() => null);
        if (!raw) continue;
        try {
          const env = JSON.parse(raw) as EncryptedEnvelope;
          if (
            !env?.meta?.id ||
            env.meta.kind !== 'form_definition' ||
            env.meta.expiresAtMs <= nowMs
          ) {
            await fs.unlink(fullPath).catch(() => undefined);
            continue;
          }
          const formId = env.meta.id.replace(/^form_/, '');
          this.formsIndex.set(`${env.meta.workspaceId}_${formId}`, env);
        } catch {
          // Ignore corrupt form envelope
        }
      }
    } catch {
      // Directory may not exist yet
    }
  }

  private composeKey(workspaceId: string, id: string): string {
    return `${sanitizePathSegment(workspaceId)}__${sanitizePathSegment(id)}`;
  }

  private entryFilePath(workspaceId: string, id: string): string {
    return path.join(this.spoolDir, 'entries', `${this.composeKey(workspaceId, id)}.enc.json`);
  }

  private formFilePath(workspaceId: string, formId: string): string {
    return path.join(
      this.spoolDir,
      'forms',
      `${sanitizePathSegment(workspaceId)}_${sanitizePathSegment(formId)}.enc.json`
    );
  }

  private legacyFormFilePath(workspaceId: string, formId: string): string {
    return path.join(
      this.spoolDir,
      'forms',
      `${sanitizePathSegment(workspaceId)}_${sanitizePathSegment(formId)}.json`
    );
  }

  private getAesKey(): Buffer {
    if (!this.cachedAesKey) {
      this.cachedAesKey = deriveAesKey(this.explicitSecret);
    }
    return this.cachedAesKey;
  }

  private encryptPayload(plaintext: unknown, meta: SpoolEntryMeta): EncryptedEnvelope {
    const json = JSON.stringify(plaintext);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.getAesKey(), iv);
    const aad = Buffer.from(`${meta.workspaceId}:${meta.id}:${meta.kind}`);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64'),
      meta,
    };
  }

  private decryptPayload<T>(envelope: EncryptedEnvelope): T {
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const ct = Buffer.from(envelope.ct, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.getAesKey(), iv);
    decipher.setAAD(
      Buffer.from(`${envelope.meta.workspaceId}:${envelope.meta.id}:${envelope.meta.kind}`)
    );
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    return JSON.parse(pt) as T;
  }

  private async persistEnvelope(envelope: EncryptedEnvelope): Promise<void> {
    if (!this.persistToDisk) return;
    await this.ensureDirs();
    const filePath = this.entryFilePath(envelope.meta.workspaceId, envelope.meta.id);
    const tmpPath = `${filePath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(envelope), 'utf8');
    await fs.rename(tmpPath, filePath);
  }

  private async removeEnvelopeFile(workspaceId: string, id: string): Promise<void> {
    if (!this.persistToDisk) return;
    await fs.unlink(this.entryFilePath(workspaceId, id)).catch(() => undefined);
  }

  /**
   * Read-through lookup for cross-process sharing (e.g., web server + dedicated AI worker
   * sharing VEYLO_SPOOL_DIR persistent volume).
   */
  private async loadEnvelopeByKey(
    workspaceId: string,
    id: string,
    nowMs = Date.now()
  ): Promise<EncryptedEnvelope | null> {
    const key = this.composeKey(workspaceId, id);
    const cached = this.envelopes.get(key);
    if (cached) {
      if (cached.meta.expiresAtMs <= nowMs) {
        this.deleteEnvelope(key);
        await this.removeEnvelopeFile(workspaceId, id);
        return null;
      }
      return cached;
    }
    if (!this.persistToDisk) return null;
    try {
      const fullPath = this.entryFilePath(workspaceId, id);
      const raw = await fs.readFile(fullPath, 'utf8');
      const env = JSON.parse(raw) as EncryptedEnvelope;
      if (!env?.meta?.id || env.meta.expiresAtMs <= nowMs) {
        await fs.unlink(fullPath).catch(() => undefined);
        return null;
      }
      this.setEnvelope(key, env);
      return env;
    } catch {
      return null;
    }
  }

  /**
   * Inspect raw encrypted envelope on disk/memory (used by tests to prove ciphertext isolation).
   */
  public getRawEnvelopeForInspection(workspaceId: string, id: string): EncryptedEnvelope | null {
    return this.envelopes.get(this.composeKey(workspaceId, id)) ?? null;
  }

  public async purgeExpired(nowMs = Date.now()): Promise<{ purgedCount: number }> {
    this.lastPurgeAtMs = nowMs;
    let purgedCount = 0;
    for (const [key, env] of this.envelopes.entries()) {
      if (env.meta.expiresAtMs <= nowMs) {
        this.deleteEnvelope(key);
        if (env.meta.idempotencyKey) {
          this.idempotencyIndex.delete(`${env.meta.workspaceId}:${env.meta.idempotencyKey}`);
        }
        await this.removeEnvelopeFile(env.meta.workspaceId, env.meta.id);
        purgedCount += 1;
      }
    }
    for (const [docKey, env] of this.formsIndex.entries()) {
      if (env.meta.expiresAtMs <= nowMs) {
        this.formsIndex.delete(docKey);
        const formId = env.meta.id.replace(/^form_/, '');
        if (this.persistToDisk) {
          await fs.unlink(this.formFilePath(env.meta.workspaceId, formId)).catch(() => undefined);
          await fs.unlink(this.legacyFormFilePath(env.meta.workspaceId, formId)).catch(() => undefined);
        }
        purgedCount += 1;
      }
    }
    for (const [idemKey, entry] of this.idempotencyIndex.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.idempotencyIndex.delete(idemKey);
      }
    }
    return { purgedCount };
  }

  private countWorkspaceActiveEntries(workspaceId: string, kind: SpoolEntryMeta['kind'], nowMs: number): number {
    let count = 0;
    for (const env of this.envelopes.values()) {
      if (
        env.meta.workspaceId === workspaceId &&
        env.meta.kind === kind &&
        env.meta.expiresAtMs > nowMs
      ) {
        count += 1;
      }
    }
    return count;
  }

  // ---------------------------------------------------------------------------
  // 1. Encrypted Bounded-TTL Stripped Non-PII Public Form Definitions
  // ---------------------------------------------------------------------------

  public async upsertFormDefinition(
    workspaceId: string,
    formId: string,
    def: Omit<StrippedPublicFormDefinition, 'workspaceId' | 'formId' | 'updatedAt'>,
    options: { nowMs?: number; ttlMs?: number } = {}
  ): Promise<StrippedPublicFormDefinition> {
    await this.ensureDirs();
    const nowMs = options.nowMs ?? Date.now();
    await this.maybePurgeExpired(nowMs);
    const cleanWorkspaceId = sanitizePathSegment(workspaceId);
    const cleanFormId = sanitizePathSegment(formId);
    const cleanDef: StrippedPublicFormDefinition = {
      workspaceId: cleanWorkspaceId,
      formId: cleanFormId,
      title: sanitizeExternalText(def.title, 160) || 'Contact Form',
      subtitle: sanitizeExternalText(def.subtitle, 500),
      brandColor: /^#[0-9a-fA-F]{6}$/.test(String(def.brandColor || ''))
        ? String(def.brandColor)
        : '#2563EB',
      logoUrl: sanitizeExternalText(def.logoUrl, 400),
      buttonText: sanitizeExternalText(def.buttonText, 60) || 'Submit',
      thankYouMessage:
        sanitizeExternalText(def.thankYouMessage, 400) ||
        'Thanks for reaching out! We have received your inquiry.',
      fields: Array.isArray(def.fields) ? def.fields.slice(0, 30) : [],
      active: Boolean(def.active),
      updatedAt: new Date(nowMs).toISOString(),
    };

    const serialized = JSON.stringify(cleanDef);
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    const expiresAtMs = nowMs + (options.ttlMs ?? this.formTtlMs);
    const meta: SpoolEntryMeta = {
      id: `form_${cleanFormId}`,
      kind: 'form_definition',
      workspaceId: cleanWorkspaceId,
      status: 'pending',
      retryCount: 0,
      maxRetries: 0,
      payloadSha256: computeSha256Hex(serialized),
      byteSize,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs,
    };

    const envelope = this.encryptPayload(cleanDef, meta);
    const docKey = `${cleanWorkspaceId}_${cleanFormId}`;
    this.formsIndex.set(docKey, envelope);
    if (this.persistToDisk) {
      const targetPath = this.formFilePath(cleanWorkspaceId, cleanFormId);
      const tmpPath = `${targetPath}.tmp`;
      await fs.writeFile(tmpPath, JSON.stringify(envelope), 'utf8');
      await fs.rename(tmpPath, targetPath);
      await fs.unlink(this.legacyFormFilePath(cleanWorkspaceId, cleanFormId)).catch(() => undefined);
    }
    return cleanDef;
  }

  public async getFormDefinition(
    workspaceId: string,
    formId: string,
    nowMs = Date.now()
  ): Promise<StrippedPublicFormDefinition | null> {
    await this.ensureDirs();
    const cleanWorkspaceId = sanitizePathSegment(workspaceId);
    const cleanFormId = sanitizePathSegment(formId);
    const docKey = `${cleanWorkspaceId}_${cleanFormId}`;
    let envelope = this.formsIndex.get(docKey) ?? null;
    if (!envelope && this.persistToDisk) {
      try {
        const raw = await fs.readFile(this.formFilePath(cleanWorkspaceId, cleanFormId), 'utf8');
        const parsed = JSON.parse(raw) as EncryptedEnvelope;
        if (parsed?.meta?.kind === 'form_definition') {
          envelope = parsed;
          this.formsIndex.set(docKey, parsed);
        }
      } catch {
        envelope = null;
      }
    }
    if (!envelope) return null;
    if (envelope.meta.expiresAtMs <= nowMs) {
      this.formsIndex.delete(docKey);
      if (this.persistToDisk) {
        await fs.unlink(this.formFilePath(cleanWorkspaceId, cleanFormId)).catch(() => undefined);
      }
      return null;
    }
    try {
      return this.decryptPayload<StrippedPublicFormDefinition>(envelope);
    } catch {
      return null;
    }
  }

  public async deleteFormDefinition(workspaceId: string, formId: string): Promise<boolean> {
    await this.ensureDirs();
    const cleanWorkspaceId = sanitizePathSegment(workspaceId);
    const cleanFormId = sanitizePathSegment(formId);
    const docKey = `${cleanWorkspaceId}_${cleanFormId}`;
    const existed = this.formsIndex.delete(docKey);
    if (this.persistToDisk) {
      await fs.unlink(this.formFilePath(cleanWorkspaceId, cleanFormId)).catch(() => undefined);
      await fs.unlink(this.legacyFormFilePath(cleanWorkspaceId, cleanFormId)).catch(() => undefined);
    }
    return existed;
  }

  // ---------------------------------------------------------------------------
  // 2. Encrypted Bounded-TTL Inbound Lead Staging
  // ---------------------------------------------------------------------------

  public async enqueueInboundLead(
    payload: StagedInboundLeadPayload,
    options: { idempotencyKey?: string; nowMs?: number } = {}
  ): Promise<{ id: string; deduplicated: boolean; meta: SpoolEntryMeta }> {
    await this.ensureDirs();
    const nowMs = options.nowMs ?? Date.now();
    await this.maybePurgeExpired(nowMs);

    const workspaceId = sanitizePathSegment(payload.workspaceId);
    const cleanIdem = options.idempotencyKey
      ? sanitizeExternalText(options.idempotencyKey, 128)
      : undefined;

    if (cleanIdem) {
      const existing = this.idempotencyIndex.get(`${workspaceId}:${cleanIdem}`);
      if (existing && existing.expiresAtMs > nowMs) {
        const existingEnv = this.envelopes.get(this.composeKey(workspaceId, existing.id));
        if (existingEnv) {
          return {
            id: existing.id,
            deduplicated: true,
            meta: existingEnv.meta,
          };
        }
      }
    }

    const serialized = JSON.stringify(payload);
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    if (byteSize > this.maxLeadPayloadBytes) {
      throw new SpoolError(
        413,
        'SPOOL_PAYLOAD_TOO_LARGE',
        `Inbound lead payload exceeds maximum allowed size (${this.maxLeadPayloadBytes} bytes).`
      );
    }

    await this.enforceGlobalCapacity(byteSize, nowMs);

    const wsDepth = this.countWorkspaceActiveEntries(workspaceId, 'inbound_lead', nowMs);
    if (wsDepth >= this.maxWorkspaceQueueDepth) {
      throw new SpoolError(
        429,
        'SPOOL_WORKSPACE_CAP_EXCEEDED',
        'Workspace temporary inbound lead queue capacity reached. Sync existing leads to BYOS to free space.'
      );
    }

    const id = `inb_${nowMs}_${crypto.randomBytes(5).toString('hex')}`;
    const expiresAtMs = nowMs + this.leadTtlMs;
    const meta: SpoolEntryMeta = {
      id,
      kind: 'inbound_lead',
      workspaceId,
      status: 'pending',
      retryCount: 0,
      maxRetries: this.maxRetries,
      idempotencyKey: cleanIdem,
      payloadSha256: computeSha256Hex(serialized),
      byteSize,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs,
    };

    const envelope = this.encryptPayload(payload, meta);
    this.setEnvelope(this.composeKey(workspaceId, id), envelope);
    if (cleanIdem) {
      this.idempotencyIndex.set(`${workspaceId}:${cleanIdem}`, {
        id,
        expiresAtMs,
      });
    }
    await this.persistEnvelope(envelope);

    return { id, deduplicated: false, meta };
  }

  public async drainInboundLeads(
    workspaceId: string,
    options: { limit?: number; includeLeased?: boolean; nowMs?: number } = {}
  ): Promise<Array<{ id: string; meta: SpoolEntryMeta; payload: StagedInboundLeadPayload }>> {
    await this.ensureDirs();
    const nowMs = options.nowMs ?? Date.now();
    await this.purgeExpired(nowMs);

    const cleanWsId = sanitizePathSegment(workspaceId);
    const limit = Math.max(1, Math.min(100, options.limit ?? 50));
    const includeLeased = options.includeLeased ?? true;
    const out: Array<{ id: string; meta: SpoolEntryMeta; payload: StagedInboundLeadPayload }> = [];

    for (const env of this.envelopes.values()) {
      if (out.length >= limit) break;
      if (env.meta.workspaceId !== cleanWsId || env.meta.kind !== 'inbound_lead') continue;
      if (env.meta.status === 'dlq') continue;
      if (!includeLeased && env.meta.status === 'leased') continue;
      try {
        const payload = this.decryptPayload<StagedInboundLeadPayload>(env);
        env.meta.status = 'leased';
        env.meta.updatedAtMs = nowMs;
        await this.persistEnvelope(env);
        out.push({ id: env.meta.id, meta: { ...env.meta }, payload });
      } catch {
        // Corrupt entry moved to DLQ
        env.meta.status = 'dlq';
        env.meta.lastError = 'Decryption or integrity check failed.';
        env.meta.updatedAtMs = nowMs;
        await this.persistEnvelope(env);
      }
    }

    return out;
  }

  public async ackInboundLead(
    workspaceId: string,
    leadId: string,
    verifiedSha256?: string
  ): Promise<{ deleted: boolean }> {
    await this.ensureDirs();
    const key = this.composeKey(workspaceId, leadId);
    const env = this.envelopes.get(key);
    if (!env || env.meta.kind !== 'inbound_lead') {
      return { deleted: false };
    }
    if (verifiedSha256 && env.meta.payloadSha256 !== verifiedSha256) {
      throw new SpoolError(
        409,
        'ACK_CHECKSUM_MISMATCH',
        'BYOS verification checksum mismatch; keeping staged payload.'
      );
    }
    this.deleteEnvelope(key);
    if (env.meta.idempotencyKey) {
      this.idempotencyIndex.delete(`${env.meta.workspaceId}:${env.meta.idempotencyKey}`);
    }
    await this.removeEnvelopeFile(env.meta.workspaceId, env.meta.id);
    return { deleted: true };
  }

  public async nackInboundLead(
    workspaceId: string,
    leadId: string,
    errorReason: string,
    nowMs = Date.now()
  ): Promise<{ status: SpoolEntryStatus; retryCount: number }> {
    await this.ensureDirs();
    const key = this.composeKey(workspaceId, leadId);
    const env = this.envelopes.get(key);
    if (!env || env.meta.kind !== 'inbound_lead') {
      throw new SpoolError(404, 'SPOOL_ENTRY_NOT_FOUND', 'Staged lead not found.');
    }
    env.meta.retryCount += 1;
    env.meta.lastError = sanitizeExternalText(errorReason, 300) || 'BYOS delivery failed';
    env.meta.updatedAtMs = nowMs;
    env.meta.status = env.meta.retryCount >= env.meta.maxRetries ? 'dlq' : 'pending';
    await this.persistEnvelope(env);
    return {
      status: env.meta.status,
      retryCount: env.meta.retryCount,
    };
  }

  public async listDeadLetterLeads(workspaceId: string): Promise<SpoolEntryMeta[]> {
    await this.ensureDirs();
    const cleanWsId = sanitizePathSegment(workspaceId);
    const out: SpoolEntryMeta[] = [];
    for (const env of this.envelopes.values()) {
      if (
        env.meta.workspaceId === cleanWsId &&
        env.meta.kind === 'inbound_lead' &&
        env.meta.status === 'dlq'
      ) {
        out.push({ ...env.meta });
      }
    }
    return out;
  }

  public async listDlqEntries(workspaceId: string): Promise<SpoolEntryMeta[]> {
    return this.listDeadLetterLeads(workspaceId);
  }

  public async purgeWorkspace(workspaceId: string): Promise<{ deletedCount: number }> {
    await this.ensureDirs();
    const cleanWsId = sanitizePathSegment(workspaceId);
    let deletedCount = 0;

    for (const [key, env] of this.envelopes.entries()) {
      if (env.meta.workspaceId === cleanWsId) {
        this.deleteEnvelope(key);
        if (env.meta.idempotencyKey) {
          this.idempotencyIndex.delete(`${env.meta.workspaceId}:${env.meta.idempotencyKey}`);
        }
        await this.removeEnvelopeFile(env.meta.workspaceId, env.meta.id);
        deletedCount += 1;
      }
    }

    for (const [docKey, formEnv] of this.formsIndex.entries()) {
      if (formEnv.meta.workspaceId === cleanWsId) {
        this.formsIndex.delete(docKey);
        const formId = formEnv.meta.id.replace(/^form_/, '');
        if (this.persistToDisk) {
          await fs.unlink(this.formFilePath(cleanWsId, formId)).catch(() => undefined);
          await fs.unlink(this.legacyFormFilePath(cleanWsId, formId)).catch(() => undefined);
        }
        deletedCount += 1;
      }
    }

    return { deletedCount };
  }

  // ---------------------------------------------------------------------------
  // 3. Encrypted Bounded-TTL Ephemeral Transfer / Share Staging
  // ---------------------------------------------------------------------------

  public async stageTransferPayload(
    payload: StagedTransferPayload,
    options: { nowMs?: number; ttlMs?: number } = {}
  ): Promise<{ id: string; payloadSha256: string; meta: SpoolEntryMeta }> {
    await this.ensureDirs();
    const nowMs = options.nowMs ?? Date.now();
    await this.purgeExpired(nowMs);

    const workspaceId = sanitizePathSegment(payload.workspaceId);
    const serialized = JSON.stringify(payload);
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    if (byteSize > this.maxTransferPayloadBytes) {
      throw new SpoolError(
        413,
        'TRANSFER_PAYLOAD_TOO_LARGE',
        `Transfer staging payload exceeds limit (${this.maxTransferPayloadBytes} bytes).`
      );
    }

    const id = sanitizePathSegment(payload.transferId);
    const payloadSha256 = payload.payloadSha256 || computeSha256Hex(JSON.stringify(payload.record));
    const normalizedPayload: StagedTransferPayload = {
      ...payload,
      workspaceId,
      transferId: id,
      payloadSha256,
    };

    const meta: SpoolEntryMeta = {
      id,
      kind: 'transfer_stage',
      workspaceId,
      status: 'pending',
      retryCount: 0,
      maxRetries: this.maxRetries,
      payloadSha256,
      byteSize,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + (options.ttlMs ?? this.transferTtlMs),
    };

    const envelope = this.encryptPayload(normalizedPayload, meta);
    this.setEnvelope(this.composeKey(workspaceId, id), envelope);
    await this.persistEnvelope(envelope);
    return { id, payloadSha256, meta };
  }

  public async readStagedTransfer(
    workspaceId: string,
    transferId: string,
    callerUid: string,
    nowMs = Date.now()
  ): Promise<{ meta: SpoolEntryMeta; payload: StagedTransferPayload }> {
    await this.ensureDirs();
    await this.purgeExpired(nowMs);

    const key = this.composeKey(workspaceId, transferId);
    const env = this.envelopes.get(key);
    if (!env || env.meta.kind !== 'transfer_stage') {
      throw new SpoolError(404, 'TRANSFER_STAGE_NOT_FOUND', 'Staged transfer payload not found or expired.');
    }
    const payload = this.decryptPayload<StagedTransferPayload>(env);
    if (payload.senderUid !== callerUid && payload.recipientUid !== callerUid) {
      throw new SpoolError(
        403,
        'TRANSFER_PARTICIPANT_REQUIRED',
        'Forbidden: only the sender or designated recipient may access this staged payload.'
      );
    }
    return { meta: { ...env.meta }, payload };
  }

  public async ackAndDeleteTransfer(
    workspaceId: string,
    transferId: string,
    verifiedSha256?: string
  ): Promise<{ deleted: boolean }> {
    await this.ensureDirs();
    const key = this.composeKey(workspaceId, transferId);
    const env = this.envelopes.get(key);
    if (!env || env.meta.kind !== 'transfer_stage') {
      return { deleted: false };
    }
    if (verifiedSha256) {
      const payload = this.decryptPayload<StagedTransferPayload>(env);
      if (payload.payloadSha256 !== verifiedSha256 && env.meta.payloadSha256 !== verifiedSha256) {
        throw new SpoolError(
          409,
          'TRANSFER_CHECKSUM_MISMATCH',
          'Destination BYOS SHA-256 verification failed; staged transfer preserved.'
        );
      }
    }
    this.deleteEnvelope(key);
    await this.removeEnvelopeFile(env.meta.workspaceId, env.meta.id);
    return { deleted: true };
  }

  // ---------------------------------------------------------------------------
  // 4. Encrypted Bounded-TTL Veylo AI Job Inputs & Results
  //    (shared between web server and dedicated worker via VEYLO_SPOOL_DIR)
  // ---------------------------------------------------------------------------

  public async stageAiJobInput(
    payload: StagedAiJobInputPayload,
    options: { nowMs?: number; ttlMs?: number } = {}
  ): Promise<{ id: string; payloadSha256: string; meta: SpoolEntryMeta }> {
    await this.ensureDirs();
    const nowMs = options.nowMs ?? Date.now();
    await this.maybePurgeExpired(nowMs);

    const workspaceId = sanitizePathSegment(payload.workspaceId);
    const ownerUid = sanitizePathSegment(payload.ownerUid);
    const id = `aiin_${sanitizePathSegment(payload.jobId)}`;

    const serialized = JSON.stringify(payload);
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    if (byteSize > this.maxAiPayloadBytes) {
      throw new SpoolError(
        413,
        'AI_PAYLOAD_TOO_LARGE',
        'Your request payload exceeds the maximum allowed size.'
      );
    }

    const existing = await this.loadEnvelopeByKey(workspaceId, id, nowMs);
    if (existing && existing.meta.kind === 'ai_job_input') {
      return { id, payloadSha256: existing.meta.payloadSha256, meta: { ...existing.meta } };
    }

    const payloadSha256 = computeSha256Hex(serialized);
    const meta: SpoolEntryMeta = {
      id,
      kind: 'ai_job_input',
      workspaceId,
      ownerUid,
      status: 'pending',
      retryCount: 0,
      maxRetries: this.maxRetries,
      idempotencyKey: payload.reservationId,
      payloadSha256,
      byteSize,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + (options.ttlMs ?? this.aiInputTtlMs),
    };

    await this.enforceGlobalCapacity(byteSize, nowMs);
    const envelope = this.encryptPayload(
      { ...payload, workspaceId, ownerUid },
      meta
    );
    this.setEnvelope(this.composeKey(workspaceId, id), envelope);
    await this.persistEnvelope(envelope);
    return { id, payloadSha256, meta: { ...meta } };
  }

  public async readAiJobInput(
    workspaceId: string,
    spoolId: string,
    auth: { workerAuthorized: boolean },
    nowMs = Date.now()
  ): Promise<{ meta: SpoolEntryMeta; payload: StagedAiJobInputPayload }> {
    if (!auth?.workerAuthorized) {
      throw new SpoolError(
        403,
        'AI_INPUT_WORKER_ONLY',
        'Forbidden: temporary AI job inputs are accessible only to authorized backend workers.'
      );
    }
    await this.ensureDirs();
    const env = await this.loadEnvelopeByKey(workspaceId, spoolId, nowMs);
    if (!env || env.meta.kind !== 'ai_job_input') {
      throw new SpoolError(
        404,
        'AI_INPUT_NOT_FOUND',
        'Temporary AI request payload has expired or is no longer available.'
      );
    }
    const payload = this.decryptPayload<StagedAiJobInputPayload>(env);
    return { meta: { ...env.meta }, payload };
  }

  public async deleteAiJobInput(workspaceId: string, spoolId: string): Promise<{ deleted: boolean }> {
    await this.ensureDirs();
    const key = this.composeKey(workspaceId, spoolId);
    const existed = this.deleteEnvelope(key);
    await this.removeEnvelopeFile(workspaceId, spoolId);
    return { deleted: existed };
  }

  public async stageAiJobResult(
    payload: StagedAiJobResultPayload,
    options: { nowMs?: number; ttlMs?: number } = {}
  ): Promise<{ id: string; payloadSha256: string; meta: SpoolEntryMeta }> {
    await this.ensureDirs();
    const nowMs = options.nowMs ?? Date.now();
    await this.maybePurgeExpired(nowMs);

    const workspaceId = sanitizePathSegment(payload.workspaceId);
    const ownerUid = sanitizePathSegment(payload.ownerUid);
    const id = `aires_${sanitizePathSegment(payload.jobId)}`;

    const serialized = JSON.stringify(payload);
    const byteSize = Buffer.byteLength(serialized, 'utf8');
    if (byteSize > this.maxAiPayloadBytes) {
      throw new SpoolError(
        413,
        'AI_RESULT_TOO_LARGE',
        'Generated response exceeds maximum temporary storage size.'
      );
    }

    const payloadSha256 = computeSha256Hex(serialized);
    const meta: SpoolEntryMeta = {
      id,
      kind: 'ai_job_result',
      workspaceId,
      ownerUid,
      status: 'pending',
      retryCount: 0,
      maxRetries: 0,
      idempotencyKey: payload.reservationId,
      payloadSha256,
      byteSize,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + (options.ttlMs ?? this.aiResultTtlMs),
    };

    await this.enforceGlobalCapacity(byteSize, nowMs);
    const envelope = this.encryptPayload(
      { ...payload, workspaceId, ownerUid },
      meta
    );
    this.setEnvelope(this.composeKey(workspaceId, id), envelope);
    await this.persistEnvelope(envelope);
    return { id, payloadSha256, meta: { ...meta } };
  }

  public async readAiJobResult(
    workspaceId: string,
    spoolId: string,
    callerUid: string,
    nowMs = Date.now()
  ): Promise<{ meta: SpoolEntryMeta; payload: StagedAiJobResultPayload }> {
    await this.ensureDirs();
    const cleanWs = sanitizePathSegment(workspaceId);
    const cleanCaller = sanitizePathSegment(callerUid);
    const env = await this.loadEnvelopeByKey(cleanWs, spoolId, nowMs);
    if (!env || env.meta.kind !== 'ai_job_result') {
      throw new SpoolError(
        404,
        'AI_RESULT_NOT_FOUND',
        'AI result has already been acknowledged or expired.'
      );
    }
    if (env.meta.workspaceId !== cleanWs || env.meta.ownerUid !== cleanCaller) {
      throw new SpoolError(
        403,
        'AI_RESULT_FORBIDDEN',
        'Forbidden: you can only retrieve your own Veylo AI results.'
      );
    }
    const payload = this.decryptPayload<StagedAiJobResultPayload>(env);
    return { meta: { ...env.meta }, payload };
  }

  public async ackAndDeleteAiJobResult(
    workspaceId: string,
    spoolId: string,
    callerUid: string
  ): Promise<{ deleted: boolean }> {
    await this.ensureDirs();
    const cleanWs = sanitizePathSegment(workspaceId);
    const cleanCaller = sanitizePathSegment(callerUid);
    const env = await this.loadEnvelopeByKey(cleanWs, spoolId);
    if (!env || env.meta.kind !== 'ai_job_result') {
      return { deleted: false };
    }
    if (env.meta.workspaceId !== cleanWs || env.meta.ownerUid !== cleanCaller) {
      throw new SpoolError(
        403,
        'AI_RESULT_FORBIDDEN',
        'Forbidden: you can only acknowledge your own Veylo AI results.'
      );
    }
    this.deleteEnvelope(this.composeKey(cleanWs, spoolId));
    await this.removeEnvelopeFile(cleanWs, spoolId);
    return { deleted: true };
  }

  public getMetrics(nowMs = Date.now()): {
    totalEntries: number;
    inboundLeadsPending: number;
    inboundLeadsDlq: number;
    transferStagesActive: number;
    aiInputsActive: number;
    aiResultsPendingAck: number;
    formDefinitionsCount: number;
  } {
    let inboundLeadsPending = 0;
    let inboundLeadsDlq = 0;
    let transferStagesActive = 0;
    let aiInputsActive = 0;
    let aiResultsPendingAck = 0;
    for (const env of this.envelopes.values()) {
      if (env.meta.expiresAtMs <= nowMs) continue;
      if (env.meta.kind === 'inbound_lead') {
        if (env.meta.status === 'dlq') inboundLeadsDlq += 1;
        else inboundLeadsPending += 1;
      } else if (env.meta.kind === 'transfer_stage') {
        transferStagesActive += 1;
      } else if (env.meta.kind === 'ai_job_input') {
        aiInputsActive += 1;
      } else if (env.meta.kind === 'ai_job_result') {
        aiResultsPendingAck += 1;
      }
    }
    return {
      totalEntries: this.envelopes.size,
      inboundLeadsPending,
      inboundLeadsDlq,
      transferStagesActive,
      aiInputsActive,
      aiResultsPendingAck,
      formDefinitionsCount: this.formsIndex.size,
    };
  }

  public reset(): void {
    this.envelopes.clear();
    this.totalBufferedBytes = 0;
    this.idempotencyIndex.clear();
    this.formsIndex.clear();
  }
}

export const defaultEncryptedSpool = new EncryptedTtlSpool();
