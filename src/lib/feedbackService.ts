import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BillingHttpError, getAdminFirestore } from './dodoBilling.ts';
import type { MasterPlanActionPayload, MasterPlanActionResult } from './masterAdminUsers.ts';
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
  useFirestore?: boolean;
  storeFilePath?: string | null;
  screenshotsDir?: string;
}

function toPublicDto(rec: FeedbackReportRecord): PublicFeedbackReport {
  const { screenshotFilename: _hidden, ...rest } = rec;
  return {
    ...rest,
    screenshotUrl: rec.hasScreenshot ? `/api/feedback/screenshots/${encodeURIComponent(rec.id)}` : null,
  };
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
  // Rough upper check before decoding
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
  const useFirestore = options.useFirestore ?? false;
  const storeFilePath =
    options.storeFilePath === undefined
      ? path.join(os.tmpdir(), 'veylo-feedback-reports.json')
      : options.storeFilePath;
  const screenshotsDir = path.resolve(
    options.screenshotsDir || path.join(os.tmpdir(), 'veylo-feedback-screenshots')
  );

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
    if (useFirestore) {
      try {
        const db = getAdminFirestore();
        const snap = await db.collection('feedback_reports').doc(reportId).get();
        if (snap.exists) {
          return { ...(snap.data() as FeedbackReportRecord), id: snap.id };
        }
      } catch {
        // Fall through to disk store if Admin credentials are unavailable
      }
    }
    const list = await ensureLoaded();
    return list.find((r) => r.id === reportId) || null;
  };

  const upsertRecord = async (record: FeedbackReportRecord): Promise<void> => {
    if (useFirestore) {
      try {
        const db = getAdminFirestore();
        await db.collection('feedback_reports').doc(record.id).set(record, { merge: true });
      } catch {
        // Fall through to local persistence in preview/unconfigured environments
      }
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

  const listAllRaw = async (): Promise<FeedbackReportRecord[]> => {
    if (useFirestore) {
      try {
        const db = getAdminFirestore();
        const snap = await db
          .collection('feedback_reports')
          .orderBy('createdAt', 'desc')
          .limit(300)
          .get();
        return snap.docs.map((d) => ({ ...(d.data() as FeedbackReportRecord), id: d.id }));
      } catch {
        // Fallback when Admin credentials absent
      }
    }
    const list = await ensureLoaded();
    return [...list].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  };

  return {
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

      const id = `fb_${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
      let hasScreenshot = false;
      let screenshotMimeType: 'image/png' | 'image/jpeg' | 'image/webp' | null = null;
      let screenshotSizeBytes: number | null = null;
      let screenshotFilename: string | null = null;

      if (screenshotDataUrl && screenshotDataUrl.trim()) {
        const decoded = validateAndDecodeFeedbackScreenshot(screenshotDataUrl);
        await fs.mkdir(screenshotsDir, { recursive: true });
        screenshotFilename = `${id}.${decoded.ext}`;
        const destPath = resolveSafeScreenshotPath(screenshotsDir, screenshotFilename);
        await fs.writeFile(destPath, decoded.buffer);
        hasScreenshot = true;
        screenshotMimeType = decoded.mimeType;
        screenshotSizeBytes = decoded.buffer.length;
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
      if (useFirestore) {
        try {
          const db = getAdminFirestore();
          const snap = await db
            .collection('feedback_reports')
            .where('userId', '==', cleanUid)
            .limit(100)
            .get();
          const items = snap.docs
            .map((d) => ({ ...(d.data() as FeedbackReportRecord), id: d.id }))
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
          return items.map(toPublicDto);
        } catch {
          // Fallback to disk store
        }
      }
      const list = await ensureLoaded();
      return list
        .filter((r) => r.userId === cleanUid)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        .map(toPublicDto);
    },

    async listAllReports() {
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
      const safePath = resolveSafeScreenshotPath(screenshotsDir, record.screenshotFilename);
      try {
        const buffer = await fs.readFile(safePath);
        return { buffer, mimeType: record.screenshotMimeType };
      } catch {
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
            "Thank you for helping improve Veylo CRM! We verified your bug report and gifted a free 30-Day Pass to your workspace.",
          updatedAt: nowIso,
        };
        await upsertRecord(updated);
        return { report: toPublicDto(updated), planResult };
      }

      if (action === 'close') {
        const updated: FeedbackReportRecord = {
          ...existing,
          status: existing.status === 'verified_gifted' ? 'verified_gifted' : 'closed',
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
