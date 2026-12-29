import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BillingHttpError } from './dodoBilling.ts';
import type { MasterPlanActionPayload, MasterPlanActionResult } from './masterAdminUsers.ts';
import type { PostgresExecutor } from './postgresPool.ts';
import { sanitizeExternalText } from './sanitization.ts';

export type FeedbackReportStatus = 'under_review' | 'verified_gifted' | 'closed';

export const FEEDBACK_MODULES = [
  'Dashboard',
  'Contacts & Companies',
  'Deals Pipeline',
  'Activities & Tasks',
  'Quotes & Invoices',
  'Campaigns & Forms',
  'Reports & Analytics',
  'Pricing & Billing',
  'Settings & BYOS Storage',
  'Authentication & Team Invites',
  'Other',
] as const;

export const MAX_FEEDBACK_SCREENSHOT_BYTES = 3 * 1024 * 1024; // 3 MB strict limit
export const FEEDBACK_SCREENSHOT_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14-day retention

const ENCRYPTED_SCREENSHOT_MAGIC = Buffer.from('VEYLOENC01', 'ascii'); // 10 bytes

export interface FeedbackReportRecord {
  id: string;
  userId: string;
  userEmail: string;
  userDisplayName: string;
  workspaceId: string;
  module: string;
  description: string;
  status: FeedbackReportStatus;
  hasScreenshot: boolean;
  screenshotMimeType: 'image/png' | 'image/jpeg' | 'image/webp' | null;
  screenshotSizeBytes: number | null;
  screenshotFilename: string | null;
  screenshotExpiresAt?: string | null;
  adminReply: string | null;
  adminRead: boolean;
  bountyPassDays: number;
  bountyGrantedAt: string | null;
  reviewedByEmail: string | null;
  createdAt: string;
  updatedAt: string;
}

export type PublicFeedbackReport = Omit<FeedbackReportRecord, 'screenshotFilename'> & {
  screenshotUrl: string | null;
};

export interface FeedbackService {
  submitReport: (params: {
    userId: string;
    userEmail: string;
    userDisplayName: string;
    workspaceId: string;
    module: string;
    description: string;
    screenshotDataUrl?: string | null;
  }) => Promise<PublicFeedbackReport>;
  listUserReports: (userId: string) => Promise<PublicFeedbackReport[]>;
  listAllReports: () => Promise<{ reports: PublicFeedbackReport[]; unreadCount: number }>;
  readScreenshot: (params: {
    reportId: string;
    requesterUid: string;
    isMasterAdmin: boolean;
  }) => Promise<{ buffer: Buffer; mimeType: string }>;
  purgeExpiredScreenshots: (nowMs?: number) => Promise<{ purgedCount: number }>;
  deleteReportsForDeletion: (params: {
    userId?: string;
    workspaceId?: string;
  }) => Promise<{ deletedCount: number }>;
  actOnReport: (params: {
    reportId: string;
    action: 'reply' | 'close' | 'verify_and_gift_30d';
    adminReply?: string;
    actorUid: string;
    actorEmail: string;
    actorName: string;
    executePlanAction: (args: {
      workspaceId: string;
      actorUid: string;
      actorEmail: string;
      actorName: string;
      payload: MasterPlanActionPayload;
    }) => Promise<MasterPlanActionResult>;
  }) => Promise<{ report: PublicFeedbackReport; planResult?: MasterPlanActionResult }>;
}

export interface CreateFeedbackServiceOptions {
  /** Deprecated: feedback_reports is strictly stored in PostgreSQL (or local disk/memory in tests). */
  useFirestore?: boolean;
  postgresExecutor?: PostgresExecutor | null;
  getPostgresExecutor?: () => PostgresExecutor | null;
  ensureMigrations?: () => Promise<void>;
  storeFilePath?: string | null;
  screenshotsDir?: string;
  screenshotEncryptionSecret?: string;
  screenshotTtlMs?: number;
}

function toPublicDto(rec: FeedbackReportRecord): PublicFeedbackReport {
  const { screenshotFilename: _hidden, ...rest } = rec;
  return {
    ...rest,
    screenshotUrl: rec.hasScreenshot ? `/api/feedback/screenshots/${encodeURIComponent(rec.id)}` : null,
  };
}

function resolveFeedbackAesKey(explicitSecret?: string): Buffer {
  const raw =
    explicitSecret?.trim() ||
    process.env.VEYLO_SPOOL_SECRET?.trim() ||
    process.env.BYOS_TOKEN_ENCRYPTION_KEY?.trim() ||
    process.env.MASTER_SESSION_SECRET?.trim() ||
    (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'
      ? 'veylo-test-only-feedback-screenshot-key'
      : '');
  if (!raw) {
    throw new BillingHttpError(
      503,
      'Feedback encryption key is not configured on the server.'
    );
  }
  return crypto.createHash('sha256').update(`veylo-feedback-v1:${raw}`, 'utf8').digest();
}

function encryptScreenshotBuffer(plain: Buffer, reportId: string, secret?: string): Buffer {
  const key = resolveFeedbackAesKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(reportId, 'utf8'));
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([ENCRYPTED_SCREENSHOT_MAGIC, iv, tag, ct]);
}

function decryptScreenshotBuffer(raw: Buffer, reportId: string, secret?: string): Buffer {
  if (
    raw.length <= ENCRYPTED_SCREENSHOT_MAGIC.length + 28 ||
    !raw.subarray(0, ENCRYPTED_SCREENSHOT_MAGIC.length).equals(ENCRYPTED_SCREENSHOT_MAGIC)
  ) {
    throw new BillingHttpError(
      500,
      'Screenshot encryption header is missing or corrupted.'
    );
  }
  const offset = ENCRYPTED_SCREENSHOT_MAGIC.length;
  const iv = raw.subarray(offset, offset + 12);
  const tag = raw.subarray(offset + 12, offset + 28);
  const ct = raw.subarray(offset + 28);
  const key = resolveFeedbackAesKey(secret);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(reportId, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

function hasValidImageMagicBytes(
  buf: Buffer,
  mime: 'image/png' | 'image/jpeg' | 'image/webp'
): boolean {
  if (mime === 'image/png') {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mime === 'image/jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

function extFromMime(mime: 'image/png' | 'image/jpeg' | 'image/webp'): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
  }
}

export function validateAndDecodeFeedbackScreenshot(rawDataUrl: string): {
  buffer: Buffer;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  ext: string;
} {
  const trimmed = rawDataUrl.trim();
  const match = trimmed.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new BillingHttpError(
      400,
      'Screenshot must be a valid PNG, JPEG, or WebP image (up to 3 MB).'
    );
  }
  const mimeType = match[1].toLowerCase() as 'image/png' | 'image/jpeg' | 'image/webp';
  const cleanB64 = match[2].replace(/\s+/g, '');
  if (cleanB64.length > Math.ceil((MAX_FEEDBACK_SCREENSHOT_BYTES * 4) / 3) + 16) {
    throw new BillingHttpError(400, 'Screenshot exceeds the 3 MB maximum file size.');
  }
  const buffer = Buffer.from(cleanB64, 'base64');
  if (buffer.length === 0 || buffer.length > MAX_FEEDBACK_SCREENSHOT_BYTES) {
    throw new BillingHttpError(400, 'Screenshot must be between 1 byte and 3 MB.');
  }
  if (!hasValidImageMagicBytes(buffer, mimeType)) {
    throw new BillingHttpError(
      400,
      'Uploaded file signature does not match a valid PNG, JPEG, or WebP image.'
    );
  }
  return {
    buffer,
    mimeType,
    ext: extFromMime(mimeType),
  };
}

function resolveSafeScreenshotPath(baseDir: string, filename: string): string {
  const normalizedBase = path.resolve(baseDir);
  const safeName = path.basename(filename);
  const target = path.resolve(normalizedBase, safeName);
  if (!target.startsWith(normalizedBase + path.sep)) {
    throw new BillingHttpError(400, 'Invalid screenshot path.');
  }
  return target;
}

export function createFeedbackService(options: CreateFeedbackServiceOptions = {}): FeedbackService {
  const ttlMs = options.screenshotTtlMs ?? FEEDBACK_SCREENSHOT_TTL_MS;
  const storeFilePath =
    options.storeFilePath === undefined
      ? path.join(os.tmpdir(), 'veylo-feedback-reports.json')
      : options.storeFilePath;
  const screenshotsDir = path.resolve(
    options.screenshotsDir || path.join(os.tmpdir(), 'veylo-feedback-screenshots')
  );

  const resolvePg = async (): Promise<PostgresExecutor | null> => {
    const pg =
      typeof options.getPostgresExecutor === 'function'
        ? options.getPostgresExecutor()
        : (options.postgresExecutor ?? null);
    if (!pg) return null;
    if (options.ensureMigrations) {
      await options.ensureMigrations();
    }
    return pg;
  };

  const parsePayload = (raw: unknown, id: string): FeedbackReportRecord | null => {
    if (!raw) return null;
    const obj =
      typeof raw === 'string'
        ? (JSON.parse(raw) as FeedbackReportRecord)
        : (raw as FeedbackReportRecord);
    if (!obj || typeof obj !== 'object') return null;
    return { ...obj, id: obj.id || id };
  };

  let inMemoryReports: FeedbackReportRecord[] = [];
  let loadedFromDisk = false;

  const ensureLoaded = async (): Promise<FeedbackReportRecord[]> => {
    if (loadedFromDisk || !storeFilePath) {
      return inMemoryReports;
    }
    loadedFromDisk = true;
    try {
      const raw = await fs.readFile(storeFilePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        inMemoryReports = parsed.filter((item) => item && typeof item.id === 'string');
      }
    } catch {
      // File may not exist yet
    }
    return inMemoryReports;
  };

  const persistToDisk = async (items: FeedbackReportRecord[]): Promise<void> => {
    inMemoryReports = items;
    if (!storeFilePath) return;
    await fs.mkdir(path.dirname(storeFilePath), { recursive: true });
    await fs.writeFile(storeFilePath, JSON.stringify(items.slice(0, 500), null, 2), 'utf8');
  };

  const readRecordById = async (reportId: string): Promise<FeedbackReportRecord | null> => {
    const pg = await resolvePg().catch(() => null);
    if (pg) {
      const res = await pg.query<{ id: string; payload_json: unknown }>(
        'SELECT id, payload_json FROM feedback_reports WHERE id = $1 LIMIT 1',
        [reportId]
      );
      if (res.rows.length > 0) {
        return parsePayload(res.rows[0].payload_json, String(res.rows[0].id));
      }
      return null;
    }
    const list = await ensureLoaded();
    return list.find((r) => r.id === reportId) || null;
  };

  const upsertRecord = async (record: FeedbackReportRecord): Promise<void> => {
    const pg = await resolvePg().catch(() => null);
    if (pg) {
      await pg.query(
        `INSERT INTO feedback_reports (id, user_id, workspace_id, status, admin_read, created_at, updated_at, payload_json)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8::jsonb)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           admin_read = EXCLUDED.admin_read,
           updated_at = EXCLUDED.updated_at,
           payload_json = EXCLUDED.payload_json`,
        [
          record.id,
          record.userId,
          record.workspaceId,
          record.status,
          record.adminRead,
          record.createdAt,
          record.updatedAt,
          JSON.stringify(record),
        ]
      );
      return;
    }
    const list = await ensureLoaded();
    const idx = list.findIndex((r) => r.id === record.id);
    if (idx >= 0) {
      list[idx] = record;
    } else {
      list.unshift(record);
    }
    await persistToDisk(list);
  };

  const deleteScreenshotFile = async (filename: string | null | undefined): Promise<void> => {
    if (!filename) return;
    try {
      const target = resolveSafeScreenshotPath(screenshotsDir, filename);
      await fs.unlink(target).catch(() => undefined);
    } catch {
      // Ignore invalid filename on delete
    }
  };

  const listAllRaw = async (): Promise<FeedbackReportRecord[]> => {
    const pg = await resolvePg().catch(() => null);
    if (pg) {
      const res = await pg.query<{ id: string; payload_json: unknown }>(
        'SELECT id, payload_json FROM feedback_reports ORDER BY created_at DESC LIMIT 300'
      );
      return res.rows
        .map((r) => parsePayload(r.payload_json, String(r.id)))
        .filter((r): r is FeedbackReportRecord => Boolean(r));
    }
    const list = await ensureLoaded();
    return [...list].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  };

  const purgeExpiredScreenshots = async (nowMs = Date.now()): Promise<{ purgedCount: number }> => {
    const all = await listAllRaw();
    let purgedCount = 0;
    for (const rec of all) {
      if (!rec.hasScreenshot || !rec.screenshotFilename) continue;
      const expMs = rec.screenshotExpiresAt
        ? Date.parse(rec.screenshotExpiresAt)
        : Date.parse(rec.createdAt) + ttlMs;
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        await deleteScreenshotFile(rec.screenshotFilename);
        await upsertRecord({
          ...rec,
          hasScreenshot: false,
          screenshotFilename: null,
          screenshotMimeType: null,
          screenshotSizeBytes: null,
          screenshotExpiresAt: null,
          updatedAt: new Date(nowMs).toISOString(),
        });
        purgedCount += 1;
      }
    }
    return { purgedCount };
  };

  return {
    purgeExpiredScreenshots,

    async deleteReportsForDeletion({ userId, workspaceId }) {
      let deletedCount = 0;
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        const res = await pg.query<{ id: string; payload_json: unknown }>(
          `SELECT id, payload_json FROM feedback_reports
           WHERE ($1::text <> '' AND user_id = $1::text)
              OR ($2::text <> '' AND workspace_id = $2::text)`,
          [userId || '', workspaceId || '']
        );
        for (const row of res.rows) {
          const rec = parsePayload(row.payload_json, String(row.id));
          await deleteScreenshotFile(rec?.screenshotFilename);
          deletedCount += 1;
        }
        if (deletedCount > 0) {
          await pg.query(
            `DELETE FROM feedback_reports
             WHERE ($1::text <> '' AND user_id = $1::text)
                OR ($2::text <> '' AND workspace_id = $2::text)`,
            [userId || '', workspaceId || '']
          );
        }
        return { deletedCount };
      }

      const all = await listAllRaw();
      const matching = all.filter(
        (r) => (userId && r.userId === userId) || (workspaceId && r.workspaceId === workspaceId)
      );
      for (const rec of matching) {
        await deleteScreenshotFile(rec.screenshotFilename);
        deletedCount += 1;
      }
      const list = await ensureLoaded();
      const remaining = list.filter(
        (r) => !((userId && r.userId === userId) || (workspaceId && r.workspaceId === workspaceId))
      );
      await persistToDisk(remaining);
      return { deletedCount };
    },

    async submitReport({
      userId,
      userEmail,
      userDisplayName,
      workspaceId,
      module,
      description,
      screenshotDataUrl,
    }) {
      const cleanModule = sanitizeExternalText(module, 120);
      const cleanDescription = sanitizeExternalText(description, 4000);
      if (!cleanModule || cleanDescription.length < 10) {
        throw new BillingHttpError(
          400,
          'Please select where the issue happened and describe it in at least 10 characters.'
        );
      }

      await purgeExpiredScreenshots().catch(() => undefined);

      const id = `fb_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
      let hasScreenshot = false;
      let screenshotMimeType: 'image/png' | 'image/jpeg' | 'image/webp' | null = null;
      let screenshotSizeBytes: number | null = null;
      let screenshotFilename: string | null = null;
      let screenshotExpiresAt: string | null = null;

      if (screenshotDataUrl && screenshotDataUrl.trim()) {
        const decoded = validateAndDecodeFeedbackScreenshot(screenshotDataUrl);
        await fs.mkdir(screenshotsDir, { recursive: true, mode: 0o700 });
        screenshotFilename = `${id}.${decoded.ext}`;
        const destPath = resolveSafeScreenshotPath(screenshotsDir, screenshotFilename);
        const encryptedBuf = encryptScreenshotBuffer(
          decoded.buffer,
          id,
          options.screenshotEncryptionSecret
        );
        await fs.writeFile(destPath, encryptedBuf, { mode: 0o600 });
        hasScreenshot = true;
        screenshotMimeType = decoded.mimeType;
        screenshotSizeBytes = decoded.buffer.length;
        screenshotExpiresAt = new Date(Date.now() + ttlMs).toISOString();
      }

      const nowIso = new Date().toISOString();
      const record: FeedbackReportRecord = {
        id,
        userId: userId.trim().slice(0, 128),
        userEmail: sanitizeExternalText(userEmail, 200).toLowerCase() || 'unknown@veylocrm.com',
        userDisplayName: sanitizeExternalText(userDisplayName, 120) || 'Veylo User',
        workspaceId: workspaceId.trim().slice(0, 128),
        module: cleanModule,
        description: cleanDescription,
        status: 'under_review',
        hasScreenshot,
        screenshotMimeType,
        screenshotSizeBytes,
        screenshotFilename,
        screenshotExpiresAt,
        adminReply: null,
        adminRead: false,
        bountyPassDays: 0,
        bountyGrantedAt: null,
        reviewedByEmail: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      await upsertRecord(record);
      return toPublicDto(record);
    },

    async listUserReports(userId: string) {
      const cleanUid = userId.trim();
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        const res = await pg.query<{ id: string; payload_json: unknown }>(
          'SELECT id, payload_json FROM feedback_reports WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100',
          [cleanUid]
        );
        return res.rows
          .map((r) => parsePayload(r.payload_json, String(r.id)))
          .filter((r): r is FeedbackReportRecord => Boolean(r))
          .map(toPublicDto);
      }
      const list = await ensureLoaded();
      return list
        .filter((r) => r.userId === cleanUid)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .map(toPublicDto);
    },

    async listAllReports() {
      await purgeExpiredScreenshots().catch(() => undefined);
      const all = await listAllRaw();
      const unreadCount = all.filter((r) => !r.adminRead && r.status === 'under_review').length;
      return {
        reports: all.map(toPublicDto),
        unreadCount,
      };
    },

    async readScreenshot({ reportId, requesterUid, isMasterAdmin }) {
      const record = await readRecordById(reportId);
      if (!record) {
        throw new BillingHttpError(404, 'Bug report not found.');
      }
      if (!isMasterAdmin && record.userId !== requesterUid) {
        throw new BillingHttpError(403, 'Forbidden: you do not have access to this screenshot.');
      }
      if (!record.hasScreenshot || !record.screenshotFilename || !record.screenshotMimeType) {
        throw new BillingHttpError(404, 'No screenshot attached to this bug report.');
      }
      if (record.screenshotExpiresAt && Date.parse(record.screenshotExpiresAt) <= Date.now()) {
        await deleteScreenshotFile(record.screenshotFilename);
        await upsertRecord({
          ...record,
          hasScreenshot: false,
          screenshotFilename: null,
          screenshotMimeType: null,
          screenshotSizeBytes: null,
          screenshotExpiresAt: null,
          updatedAt: new Date().toISOString(),
        });
        throw new BillingHttpError(404, 'Screenshot has expired and been purged.');
      }
      const safePath = resolveSafeScreenshotPath(screenshotsDir, record.screenshotFilename);
      try {
        const rawBuf = await fs.readFile(safePath);
        const buffer = decryptScreenshotBuffer(rawBuf, record.id, options.screenshotEncryptionSecret);
        return { buffer, mimeType: record.screenshotMimeType };
      } catch (err) {
        if (err instanceof BillingHttpError) {
          throw err;
        }
        throw new BillingHttpError(404, 'Screenshot file could not be located.');
      }
    },

    async actOnReport({
      reportId,
      action,
      adminReply,
      actorUid,
      actorEmail,
      actorName,
      executePlanAction,
    }) {
      const existing = await readRecordById(reportId);
      if (!existing) {
        throw new BillingHttpError(404, 'Feedback report not found.');
      }

      const cleanReply = sanitizeExternalText(adminReply || '', 2000);
      const nowIso = new Date().toISOString();

      if (action === 'verify_and_gift_30d') {
        if (existing.status === 'verified_gifted' || existing.bountyGrantedAt) {
          throw new BillingHttpError(
            409,
            'Bug bounty 30-Day Pass was already gifted for this report.'
          );
        }
        const planResult = await executePlanAction({
          workspaceId: existing.workspaceId,
          actorUid,
          actorEmail,
          actorName,
          payload: {
            action: 'add_days',
            durationDays: 30,
            reason: `Bug Bounty Reward (${existing.id}): Verified bug report thank-you`,
          },
        });
        const updated: FeedbackReportRecord = {
          ...existing,
          status: 'verified_gifted',
          adminRead: true,
          bountyPassDays: 30,
          bountyGrantedAt: nowIso,
          reviewedByEmail: actorEmail.slice(0, 200),
          adminReply:
            cleanReply ||
            existing.adminReply ||
            'Thank you for helping improve Veylo CRM! We verified your bug report and gifted a free 30-Day Pass to your workspace.',
          updatedAt: nowIso,
        };
        await upsertRecord(updated);
        return { report: toPublicDto(updated), planResult };
      }

      if (action === 'close') {
        await deleteScreenshotFile(existing.screenshotFilename);
        const updated: FeedbackReportRecord = {
          ...existing,
          status: existing.status === 'verified_gifted' ? 'verified_gifted' : 'closed',
          hasScreenshot: false,
          screenshotFilename: null,
          screenshotMimeType: null,
          screenshotSizeBytes: null,
          screenshotExpiresAt: null,
          adminRead: true,
          reviewedByEmail: actorEmail.slice(0, 200),
          ...(cleanReply ? { adminReply: cleanReply } : {}),
          updatedAt: nowIso,
        };
        await upsertRecord(updated);
        return { report: toPublicDto(updated) };
      }

      // action === 'reply'
      if (!cleanReply) {
        throw new BillingHttpError(400, 'Please enter a reply message before saving.');
      }
      const updated: FeedbackReportRecord = {
        ...existing,
        adminRead: true,
        reviewedByEmail: actorEmail.slice(0, 200),
        adminReply: cleanReply,
        updatedAt: nowIso,
      };
      await upsertRecord(updated);
      return { report: toPublicDto(updated) };
    },
  };
}
