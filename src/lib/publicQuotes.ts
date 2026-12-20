import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Quote, QuoteApprovalEvent, QuotePublicShareLink } from '../types/crm.ts';

export class PublicQuoteHttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'PublicQuoteHttpError';
    this.status = status;
    this.code = code;
  }
}

export interface PublicQuoteRecord {
  token: string;
  workspaceId: string;
  quoteId: string;
  version: number;
  status: 'active' | 'accepted' | 'rejected' | 'revoked' | 'superseded' | 'expired';
  createdAt: string;
  expiresAt: string;
  revokedAt?: string | null;
  supersededByToken?: string | null;
  frozenQuote: Quote;
  workspaceName: string;
  currency: string;
  auditTrail: QuoteApprovalEvent[];
  byosSyncStatus: 'synced' | 'pending_byos_sync';
}

export interface PublicQuoteStoreOptions {
  storageFilePath?: string | null;
  encryptionKey?: string;
}

const DEFAULT_STORE_DIR =
  process.env.VEYLO_SPOOL_DIR?.trim() ||
  process.env.BYOS_CREDENTIAL_STORE_DIR?.trim() ||
  path.join(os.tmpdir(), 'veylo-public-quotes');

const EPHEMERAL_KEY = crypto.randomBytes(32).toString('hex');

function resolveKey(customKey?: string): Buffer {
  const raw =
    customKey?.trim() ||
    process.env.BYOS_TOKEN_ENCRYPTION_KEY?.trim() ||
    process.env.APP_SECRET?.trim() ||
    process.env.MASTER_SESSION_SECRET?.trim() ||
    EPHEMERAL_KEY;
  return crypto.createHash('sha256').update(`veylo-public-quotes-v1:${raw}`, 'utf8').digest();
}

function encryptJson(data: unknown, keyBuf: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const plain = Buffer.from(JSON.stringify(data), 'utf8');
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: enc.toString('base64'),
  });
}

function decryptJson<T>(raw: string, keyBuf: Buffer): T | null {
  try {
    const parsed = JSON.parse(raw) as { v: number; iv: string; tag: string; data: string };
    if (!parsed || parsed.v !== 1 || !parsed.iv || !parsed.tag || !parsed.data) return null;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      keyBuf,
      Buffer.from(parsed.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(parsed.data, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(dec.toString('utf8')) as T;
  } catch {
    return null;
  }
}

function hashClientIp(ip?: string): string {
  if (!ip) return 'unknown';
  return crypto
    .createHash('sha256')
    .update(`veylo-client-ip:${ip.trim().toLowerCase()}`)
    .digest('hex')
    .slice(0, 16);
}

function sanitizeUserAgent(ua?: string): string {
  if (!ua) return 'unknown';
  return ua.slice(0, 160).replace(/[^\x20-\x7E]/g, '');
}

export class PublicQuoteStore {
  private readonly filePath: string | null;
  private readonly keyBuf: Buffer;
  private readonly memoryRecords = new Map<string, PublicQuoteRecord>();
  private readonly quoteLocks = new Map<string, Promise<unknown>>();

  constructor(options: PublicQuoteStoreOptions = {}) {
    this.keyBuf = resolveKey(options.encryptionKey);
    if (options.storageFilePath === null) {
      this.filePath = null;
    } else {
      const targetDir = DEFAULT_STORE_DIR;
      try {
        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
        }
        this.filePath = options.storageFilePath || path.join(targetDir, 'quotes_store.enc.json');
        this.loadFromDisk();
      } catch {
        this.filePath = null;
      }
    }
  }

  private loadFromDisk(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const list = decryptJson<PublicQuoteRecord[]>(raw, this.keyBuf);
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && item.token) {
            this.memoryRecords.set(item.token, item);
          }
        }
      }
    } catch {
      // In-memory fallback
    }
  }

  private saveToDisk(): void {
    if (!this.filePath) return;
    try {
      const records = Array.from(this.memoryRecords.values());
      const enc = encryptJson(records, this.keyBuf);
      const tmpPath = `${this.filePath}.tmp.${Date.now()}`;
      fs.writeFileSync(tmpPath, enc, { mode: 0o600, encoding: 'utf8' });
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      // Non-fatal
    }
  }

  private async withQuoteLock<T>(quoteId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.quoteLocks.get(quoteId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    this.quoteLocks.set(quoteId, run);
    try {
      return await run;
    } finally {
      if (this.quoteLocks.get(quoteId) === run) {
        this.quoteLocks.delete(quoteId);
      }
    }
  }

  async createOrRotateShare(params: {
    workspaceId: string;
    quote: Quote;
    workspaceName: string;
    currency: string;
    expiryDays?: number;
  }): Promise<{ token: string; shareUrl: string; version: number; expiresAt: string }> {
    return this.withQuoteLock(params.quote.id, async () => {
      const now = new Date();
      const expiryDays = Math.max(1, Math.min(365, params.expiryDays ?? 30));
      const expiresAt = new Date(now.getTime() + expiryDays * 86_400_000).toISOString();
      const newToken = crypto.randomBytes(24).toString('base64url');

      let latestVersion = 0;
      for (const rec of this.memoryRecords.values()) {
        if (rec.workspaceId === params.workspaceId && rec.quoteId === params.quote.id) {
          if (rec.version > latestVersion) latestVersion = rec.version;
          if (rec.status === 'active') {
            rec.status = 'superseded';
            rec.supersededByToken = newToken;
            rec.auditTrail.push({
              id: crypto.randomUUID(),
              action: 'superseded',
              timestamp: now.toISOString(),
            });
          }
        }
      }

      const nextVersion = latestVersion + 1;
      const cleanQuote = structuredClone(params.quote);

      const record: PublicQuoteRecord = {
        token: newToken,
        workspaceId: params.workspaceId,
        quoteId: params.quote.id,
        version: nextVersion,
        status: 'active',
        createdAt: now.toISOString(),
        expiresAt,
        revokedAt: null,
        supersededByToken: null,
        frozenQuote: cleanQuote,
        workspaceName: params.workspaceName.trim() || 'Workspace',
        currency: params.currency.trim() || 'USD',
        auditTrail: [],
        byosSyncStatus: 'synced',
      };

      this.memoryRecords.set(newToken, record);
      this.saveToDisk();

      const shareUrl = `/q/${encodeURIComponent(params.workspaceId)}/${encodeURIComponent(newToken)}`;
      return {
        token: newToken,
        shareUrl,
        version: nextVersion,
        expiresAt,
      };
    });
  }

  async revokeShare(params: {
    workspaceId: string;
    quoteId: string;
  }): Promise<{ revoked: boolean }> {
    return this.withQuoteLock(params.quoteId, async () => {
      let revoked = false;
      const nowIso = new Date().toISOString();
      for (const rec of this.memoryRecords.values()) {
        if (
          rec.workspaceId === params.workspaceId &&
          rec.quoteId === params.quoteId &&
          rec.status === 'active'
        ) {
          rec.status = 'revoked';
          rec.revokedAt = nowIso;
          rec.auditTrail.push({
            id: crypto.randomUUID(),
            action: 'revoked',
            timestamp: nowIso,
          });
          revoked = true;
        }
      }
      if (revoked) this.saveToDisk();
      return { revoked };
    });
  }

  async getShareStatus(workspaceId: string, quoteId: string): Promise<PublicQuoteRecord | null> {
    let latest: PublicQuoteRecord | null = null;
    for (const rec of this.memoryRecords.values()) {
      if (rec.workspaceId === workspaceId && rec.quoteId === quoteId) {
        if (!latest || rec.version > latest.version) {
          latest = rec;
        }
      }
    }
    return latest ? structuredClone(latest) : null;
  }

  async getPublicQuote(
    workspaceId: string,
    token: string
  ): Promise<{
    record: PublicQuoteRecord;
    publicSnapshot: {
      workspaceId: string;
      quoteId: string;
      number: string;
      title: string;
      kind: 'Quote' | 'Invoice';
      workspaceName: string;
      currency: string;
      issueDate: string;
      dueDate: string;
      clientName: string;
      companyName: string;
      contactName: string;
      items: Quote['items'];
      taxRate: number;
      discount: number;
      total: number;
      notes: string;
      version: number;
      status: PublicQuoteRecord['status'];
      expiresAt: string;
      lastApprovalEvent: QuoteApprovalEvent | null;
    };
  }> {
    const rec = this.memoryRecords.get(token);
    if (!rec || rec.workspaceId !== workspaceId) {
      throw new PublicQuoteHttpError(404, 'This quote proposal could not be found or the link is invalid.');
    }

    const now = Date.now();
    const expiresMs = Date.parse(rec.expiresAt);
    if (rec.status === 'active' && expiresMs && expiresMs < now) {
      rec.status = 'expired';
      this.saveToDisk();
    }

    const q = rec.frozenQuote;
    const lastEvent = rec.auditTrail.length > 0 ? rec.auditTrail[rec.auditTrail.length - 1] : null;

    return {
      record: rec,
      publicSnapshot: {
        workspaceId: rec.workspaceId,
        quoteId: rec.quoteId,
        number: q.number,
        title: q.title,
        kind: q.kind,
        workspaceName: rec.workspaceName,
        currency: q.currencyCode || rec.currency,
        issueDate: q.issueDate,
        dueDate: q.dueDate,
        clientName: q.companyName || q.contactName || 'Client',
        companyName: q.companyName || '',
        contactName: q.contactName || '',
        items: q.items,
        taxRate: q.taxRate,
        discount: q.discount,
        total: q.total,
        notes: q.notes,
        version: rec.version,
        status: rec.status,
        expiresAt: rec.expiresAt,
        lastApprovalEvent: lastEvent,
      },
    };
  }

  async respondToQuote(params: {
    workspaceId: string;
    token: string;
    action: 'accept' | 'reject';
    signerName?: string;
    consentConfirmed?: boolean;
    rejectionReason?: string;
    clientIp?: string;
    userAgent?: string;
  }): Promise<{
    record: PublicQuoteRecord;
    approvalEvent: QuoteApprovalEvent;
    status: 'accepted' | 'rejected';
  }> {
    const rec = this.memoryRecords.get(params.token);
    if (!rec || rec.workspaceId !== params.workspaceId) {
      throw new PublicQuoteHttpError(404, 'This quote proposal could not be found.');
    }

    return this.withQuoteLock(rec.quoteId, async () => {
      const now = Date.now();
      const expiresMs = Date.parse(rec.expiresAt);
      if (rec.status === 'active' && expiresMs && expiresMs < now) {
        rec.status = 'expired';
        this.saveToDisk();
      }

      if (rec.status === 'accepted') {
        throw new PublicQuoteHttpError(409, 'This proposal has already been accepted and approved.');
      }
      if (rec.status === 'rejected') {
        throw new PublicQuoteHttpError(409, 'This proposal has already been declined.');
      }
      if (rec.status === 'revoked') {
        throw new PublicQuoteHttpError(410, 'This proposal link has been revoked by the sender.');
      }
      if (rec.status === 'superseded') {
        throw new PublicQuoteHttpError(410, 'This proposal has been superseded by a newer version. Please request the latest link.');
      }
      if (rec.status === 'expired') {
        throw new PublicQuoteHttpError(410, 'This proposal has expired.');
      }

      const timestamp = new Date().toISOString();
      const snapshotSha256 = crypto
        .createHash('sha256')
        .update(JSON.stringify(rec.frozenQuote), 'utf8')
        .digest('hex');

      if (params.action === 'accept') {
        const cleanSigner = (params.signerName || '').trim();
        if (cleanSigner.length < 2) {
          throw new PublicQuoteHttpError(400, 'Please enter your full legal name to approve this proposal.');
        }
        if (params.consentConfirmed !== true) {
          throw new PublicQuoteHttpError(400, 'You must confirm documented customer approval before approving.');
        }

        const approvalEvent: QuoteApprovalEvent = {
          id: crypto.randomUUID(),
          action: 'accepted',
          signerName: cleanSigner.slice(0, 120),
          timestamp,
          clientIpHash: hashClientIp(params.clientIp),
          userAgent: sanitizeUserAgent(params.userAgent),
          snapshotSha256,
          consentNotice:
            'Documented customer approval (commercial approval record, not a legally certified digital signature)',
        };

        rec.status = 'accepted';
        rec.byosSyncStatus = 'pending_byos_sync';
        rec.auditTrail.push(approvalEvent);
        this.saveToDisk();

        return { record: rec, approvalEvent, status: 'accepted' };
      }

      const cleanReason = (params.rejectionReason || '').trim().slice(0, 500);
      const approvalEvent: QuoteApprovalEvent = {
        id: crypto.randomUUID(),
        action: 'rejected',
        rejectionReason: cleanReason || undefined,
        timestamp,
        clientIpHash: hashClientIp(params.clientIp),
        userAgent: sanitizeUserAgent(params.userAgent),
        snapshotSha256,
      };

      rec.status = 'rejected';
      rec.byosSyncStatus = 'pending_byos_sync';
      rec.auditTrail.push(approvalEvent);
      this.saveToDisk();

      return { record: rec, approvalEvent, status: 'rejected' };
    });
  }

  async markByosSynced(workspaceId: string, quoteId: string): Promise<void> {
    return this.withQuoteLock(quoteId, async () => {
      for (const rec of this.memoryRecords.values()) {
        if (rec.workspaceId === workspaceId && rec.quoteId === quoteId) {
          rec.byosSyncStatus = 'synced';
        }
      }
      this.saveToDisk();
    });
  }

  async drainPendingQuoteApprovals(workspaceId: string): Promise<PublicQuoteRecord[]> {
    const list: PublicQuoteRecord[] = [];
    for (const rec of this.memoryRecords.values()) {
      if (
        rec.workspaceId === workspaceId &&
        rec.byosSyncStatus === 'pending_byos_sync' &&
        (rec.status === 'accepted' || rec.status === 'rejected')
      ) {
        list.push(structuredClone(rec));
      }
    }
    return list;
  }

  async getLatestShare(workspaceId: string, quoteId: string): Promise<PublicQuoteRecord | null> {
    let latest: PublicQuoteRecord | null = null;
    for (const rec of this.memoryRecords.values()) {
      if (rec.workspaceId === workspaceId && rec.quoteId === quoteId) {
        if (!latest || rec.version > latest.version) {
          latest = rec;
        }
      }
    }
    return latest ? structuredClone(latest) : null;
  }
}

export const defaultPublicQuoteStore = new PublicQuoteStore();
