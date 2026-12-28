import type {
  CrmFileLink,
  CrmFileLinkedEntityType,
  WorkspaceBackupSnapshot,
} from '../types/crm';

export const MAX_ATTACHMENT_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB

export const SUPPORTED_ATTACHMENT_EXTENSIONS = [
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'csv',
  'ppt',
  'pptx',
  'txt',
  'md',
  'json',
  'webm',
  'mp3',
  'wav',
  'm4a',
  'ogg',
  'aac',
] as const;

export type SupportedAttachmentExtension = (typeof SUPPORTED_ATTACHMENT_EXTENSIONS)[number];

export const ATTACHMENT_FILE_INPUT_ACCEPT =
  '.pdf,.png,.jpg,.jpeg,.webp,.doc,.docx,.xls,.xlsx,.csv,.ppt,.pptx,.txt,.md,.json,.webm,.mp3,.wav,.m4a,.ogg,.aac';

export const SUPPORTED_ATTACHMENT_FORMAT_LABEL =
  'PDF, PNG, JPG, JPEG, WEBP, DOC, DOCX, XLS, XLSX, CSV, PPT, PPTX, TXT, MD, JSON, WEBM, MP3, WAV, M4A, OGG, AAC';

export const ALLOWED_ATTACHMENT_MIMES_BY_EXT: Record<SupportedAttachmentExtension, readonly string[]> = {
  pdf: ['application/pdf'],
  png: ['image/png'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  webp: ['image/webp'],
  doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xls: ['application/vnd.ms-excel', 'application/msexcel'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  csv: ['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel'],
  ppt: ['application/vnd.ms-powerpoint'],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  txt: ['text/plain'],
  md: ['text/markdown', 'text/x-markdown', 'text/plain'],
  json: ['application/json', 'text/json', 'text/plain'],
  webm: ['audio/webm', 'video/webm'],
  mp3: ['audio/mpeg', 'audio/mp3'],
  wav: ['audio/wav', 'audio/x-wav', 'audio/wave'],
  m4a: ['audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac'],
  ogg: ['audio/ogg', 'application/ogg'],
  aac: ['audio/aac', 'audio/mp4'],
};

const CANONICAL_MIME_BY_EXT: Record<SupportedAttachmentExtension, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  webm: 'audio/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
};

const ALL_ALLOWED_MIMES = new Set<string>(
  Object.values(ALLOWED_ATTACHMENT_MIMES_BY_EXT).flat()
);

export class AttachmentValidationError extends Error {
  code:
    | 'INVALID_FILENAME'
    | 'UNSUPPORTED_FORMAT'
    | 'MIME_MISMATCH'
    | 'FILE_TOO_LARGE'
    | 'EMPTY_FILE';
  constructor(
    code:
      | 'INVALID_FILENAME'
      | 'UNSUPPORTED_FORMAT'
      | 'MIME_MISMATCH'
      | 'FILE_TOO_LARGE'
      | 'EMPTY_FILE',
    message: string
  ) {
    super(message);
    this.name = 'AttachmentValidationError';
    this.code = code;
  }
}

export function extractFileExtension(fileName: string): string {
  const base = String(fileName || '').trim().split(/[\\/]/).pop() || '';
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return '';
  return base.slice(dotIdx + 1).toLowerCase();
}

export function sanitizeAttachmentFilename(fileName: string): string {
  const base = String(fileName || '').trim().split(/[\\/]/).pop() || 'attachment';
  const cleaned = base
    .replace(/\.\.+/g, '.')
    .replace(/[^a-zA-Z0-9._\-\s]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'attachment';
  }
  if (cleaned.length <= 120) return cleaned;
  const ext = extractFileExtension(cleaned);
  if (ext && ext.length <= 10) {
    const stemMax = 120 - ext.length - 1;
    return `${cleaned.slice(0, Math.max(8, stemMax))}.${ext}`;
  }
  return cleaned.slice(0, 120);
}

export function validateAttachmentFileMeta(input: {
  name: string;
  mimeType?: string | null;
  sizeBytes: number;
}): {
  originalName: string;
  safeFileName: string;
  extension: SupportedAttachmentExtension;
  canonicalMimeType: string;
  sizeBytes: number;
} {
  const originalName = String(input.name || '').trim().split(/[\\/]/).pop() || '';
  if (!originalName || originalName === '.' || originalName === '..') {
    throw new AttachmentValidationError('INVALID_FILENAME', 'File name is invalid.');
  }
  const sizeBytes = Number(input.sizeBytes);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    throw new AttachmentValidationError('EMPTY_FILE', 'Cannot attach an empty file.');
  }
  if (sizeBytes > MAX_ATTACHMENT_SIZE_BYTES) {
    throw new AttachmentValidationError(
      'FILE_TOO_LARGE',
      `${originalName} exceeds the 25 MB maximum attachment size limit.`
    );
  }
  const extRaw = extractFileExtension(originalName);
  if (
    !extRaw ||
    !(SUPPORTED_ATTACHMENT_EXTENSIONS as readonly string[]).includes(extRaw)
  ) {
    throw new AttachmentValidationError(
      'UNSUPPORTED_FORMAT',
      `Unsupported file format${extRaw ? ` (.${extRaw})` : ''}. Supported formats: ${SUPPORTED_ATTACHMENT_FORMAT_LABEL}.`
    );
  }
  const ext = extRaw as SupportedAttachmentExtension;
  const rawMime = String(input.mimeType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const allowedMimes = ALLOWED_ATTACHMENT_MIMES_BY_EXT[ext];
  if (rawMime && rawMime !== 'application/octet-stream' && rawMime !== 'binary/octet-stream') {
    if (!allowedMimes.includes(rawMime)) {
      throw new AttachmentValidationError(
        'MIME_MISMATCH',
        `File MIME type (${rawMime}) does not match the .${ext} file extension.`
      );
    }
  }

  const canonicalMimeType =
    rawMime && ALL_ALLOWED_MIMES.has(rawMime) ? rawMime : CANONICAL_MIME_BY_EXT[ext];

  return {
    originalName: originalName.slice(0, 180),
    safeFileName: sanitizeAttachmentFilename(originalName),
    extension: ext,
    canonicalMimeType,
    sizeBytes: Math.round(sizeBytes),
  };
}

export function inferMimeFromExtension(name: string, currentMime?: string): string {
  const cleanMime = String(currentMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (
    cleanMime &&
    cleanMime !== 'application/octet-stream' &&
    cleanMime !== 'binary/octet-stream'
  ) {
    return cleanMime;
  }
  const ext = extractFileExtension(name);
  if (ext && (SUPPORTED_ATTACHMENT_EXTENSIONS as readonly string[]).includes(ext)) {
    return CANONICAL_MIME_BY_EXT[ext as SupportedAttachmentExtension];
  }
  return 'application/octet-stream';
}

export function generateAttachmentId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
  return `att_${Date.now().toString(36)}_${rand}`;
}

export function normalizeLinkedEntityType(raw: unknown): CrmFileLinkedEntityType {
  if (
    raw === 'contact' ||
    raw === 'company' ||
    raw === 'deal' ||
    raw === 'quote' ||
    raw === 'invoice'
  ) {
    return raw;
  }
  return 'workspace';
}

export function sanitizeEntitySegment(segment: string | undefined | null, fallback = 'general'): string {
  const clean = String(segment || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_');
  return clean.slice(0, 96) || fallback;
}

export function buildAttachmentRelativePath(params: {
  attachmentId: string;
  fileName: string;
  linkedEntityType?: CrmFileLinkedEntityType;
  linkedEntityId?: string;
}): string {
  const safeId = sanitizeEntitySegment(params.attachmentId, generateAttachmentId());
  const entityType = normalizeLinkedEntityType(params.linkedEntityType);
  const entityFolder =
    entityType === 'workspace'
      ? 'library'
      : sanitizeEntitySegment(params.linkedEntityId, 'unlinked');
  const safeFile = sanitizeAttachmentFilename(params.fileName);
  return `attachment_${entityType}_${entityFolder}_${safeId}-${safeFile}`;
}

export function isAttachmentRelativePathValid(relativePath: string): boolean {
  if (!relativePath || typeof relativePath !== 'string') return false;
  if (relativePath.startsWith('/') || relativePath.includes('..') || relativePath.includes('\\')) {
    return false;
  }
  // Canonical flat two-level filename (stored directly inside <ADMIN_UID> or <STAFF_UID>)
  if (/^attachment_[a-z]+_[a-zA-Z0-9_-]+_att_[a-zA-Z0-9_-]+-.+$/.test(relativePath)) {
    return !relativePath.includes('/');
  }
  // Legacy nested path accepted strictly for read-only inventory / recovery compatibility
  return /^attachments\/[a-z]+\/[a-zA-Z0-9_-]+\/att_[a-zA-Z0-9_-]+-.+$/.test(relativePath);
}

export function isAttachmentPreviewable(mimeType: string, name: string): boolean {
  const mime = String(mimeType || '').toLowerCase();
  const ext = extractFileExtension(name);
  if (mime === 'application/pdf' || ext === 'pdf') return true;
  if (
    mime === 'image/png' ||
    mime === 'image/jpeg' ||
    mime === 'image/webp' ||
    ext === 'png' ||
    ext === 'jpg' ||
    ext === 'jpeg' ||
    ext === 'webp'
  ) {
    return true;
  }
  if (
    mime === 'text/plain' ||
    mime === 'text/csv' ||
    mime === 'text/markdown' ||
    mime === 'text/x-markdown' ||
    mime === 'application/json' ||
    mime === 'text/json' ||
    ext === 'txt' ||
    ext === 'csv' ||
    ext === 'md' ||
    ext === 'json'
  ) {
    return true;
  }
  return false;
}

export interface AttachmentCallerContext {
  uid: string;
  role: string;
  isMaster?: boolean;
}

function isCallerAdmin(caller: AttachmentCallerContext): boolean {
  return Boolean(
    caller.isMaster || caller.role === 'master_admin' || caller.role === 'company_admin'
  );
}

function isSnapshotRecordVisibleToCaller(
  rec: Record<string, unknown>,
  caller: AttachmentCallerContext
): boolean {
  const owner = typeof rec.ownerId === 'string' ? rec.ownerId : '';
  const assigned = typeof rec.assignedToUid === 'string' ? rec.assignedToUid : '';
  const shared = Array.isArray(rec.sharedWithUids) ? rec.sharedWithUids : [];
  const collabs = Array.isArray(rec.collaborators)
    ? rec.collaborators.some((c) => {
        const uid = (c as { uid?: unknown } | null)?.uid;
        return uid === caller.uid;
      })
    : false;
  return owner === caller.uid || assigned === caller.uid || shared.includes(caller.uid) || collabs;
}

function findSnapshotEntityRecord(
  snapshot: WorkspaceBackupSnapshot,
  entityType: CrmFileLinkedEntityType,
  entityId: string
): Record<string, unknown> | null {
  if (!entityId || entityType === 'workspace') return null;
  let arr: unknown[] | undefined;
  if (entityType === 'company') arr = snapshot.companies;
  else if (entityType === 'contact') arr = snapshot.contacts;
  else if (entityType === 'deal') arr = snapshot.deals;
  else if (entityType === 'quote' || entityType === 'invoice') arr = snapshot.quotes;
  if (!Array.isArray(arr)) return null;
  const found = arr.find((item) => {
    const row = item as { id?: string } | null;
    return row?.id === entityId;
  });
  return (found as unknown as Record<string, unknown>) ?? null;
}

/**
 * Reuses Veylo's existing `staffVisibilityMode` & record ownership/sharing rules
 * so both Record Attachment Panels and Workspace Files enforce identical isolation.
 */
export function canCallerAccessLinkedEntity(
  snapshot: WorkspaceBackupSnapshot,
  caller: AttachmentCallerContext,
  linkedEntityType: CrmFileLinkedEntityType | undefined,
  linkedEntityId: string | undefined,
  existingLink?: Pick<CrmFileLink, 'uploadedByUid' | 'ownerId'> | null
): boolean {
  if (isCallerAdmin(caller)) return true;
  const staffMode = snapshot.workspace?.staffVisibilityMode || 'all';
  if (staffMode !== 'assigned') return true;

  const entityType = normalizeLinkedEntityType(linkedEntityType);
  if (entityType === 'workspace' || !linkedEntityId) {
    return true;
  }

  const targetRecord = findSnapshotEntityRecord(snapshot, entityType, linkedEntityId);
  if (targetRecord) {
    if (isSnapshotRecordVisibleToCaller(targetRecord, caller)) {
      return true;
    }
    if (entityType === 'quote' || entityType === 'invoice') {
      const hasExplicitOwnership = Boolean(
        targetRecord.ownerId ||
          targetRecord.assignedToUid ||
          (Array.isArray(targetRecord.sharedWithUids) && targetRecord.sharedWithUids.length > 0)
      );
      if (!hasExplicitOwnership) {
        const dealId = typeof targetRecord.dealId === 'string' ? targetRecord.dealId : '';
        const contactId = typeof targetRecord.contactId === 'string' ? targetRecord.contactId : '';
        const companyId = typeof targetRecord.companyId === 'string' ? targetRecord.companyId : '';
        if (dealId) {
          const dealRec = findSnapshotEntityRecord(snapshot, 'deal', dealId);
          if (dealRec) return isSnapshotRecordVisibleToCaller(dealRec, caller);
        }
        if (contactId) {
          const contactRec = findSnapshotEntityRecord(snapshot, 'contact', contactId);
          if (contactRec) return isSnapshotRecordVisibleToCaller(contactRec, caller);
        }
        if (companyId) {
          const companyRec = findSnapshotEntityRecord(snapshot, 'company', companyId);
          if (companyRec) return isSnapshotRecordVisibleToCaller(companyRec, caller);
        }
      }
    }
    return false;
  }

  // Linked CRM record was purged while attachment was preserved: restrict under assigned mode
  // to the current owner (after reassignment) or original uploader when ownerId is unset.
  const effectiveOwnerUid = existingLink?.ownerId || existingLink?.uploadedByUid;
  if (effectiveOwnerUid && effectiveOwnerUid === caller.uid) {
    return true;
  }
  return false;
}

export function filterVisibleFileLinksForCaller(
  snapshot: WorkspaceBackupSnapshot,
  caller: AttachmentCallerContext
): CrmFileLink[] {
  const links = Array.isArray(snapshot.workspace?.fileLinks)
    ? snapshot.workspace.fileLinks
    : [];
  if (isCallerAdmin(caller)) return links;
  if ((snapshot.workspace?.staffVisibilityMode || 'all') !== 'assigned') {
    return links;
  }
  return links.filter((link) =>
    canCallerAccessLinkedEntity(
      snapshot,
      caller,
      link.linkedEntityType,
      link.linkedEntityId,
      link
    )
  );
}

export function canCallerDeleteAttachment(
  link: CrmFileLink,
  snapshot: WorkspaceBackupSnapshot,
  caller: AttachmentCallerContext
): boolean {
  if (
    !canCallerAccessLinkedEntity(
      snapshot,
      caller,
      link.linkedEntityType,
      link.linkedEntityId,
      link
    )
  ) {
    return false;
  }
  if (isCallerAdmin(caller)) return true;
  const effectiveOwnerUid = link.ownerId || link.uploadedByUid;
  return Boolean(effectiveOwnerUid && effectiveOwnerUid === caller.uid);
}

export function mergeFileLinksConcurrent(params: {
  existingLinks: CrmFileLink[];
  upsertLink?: CrmFileLink;
  removeAttachmentId?: string;
}): CrmFileLink[] {
  let next = [...params.existingLinks];
  if (params.removeAttachmentId) {
    next = next.filter((item) => item.id !== params.removeAttachmentId);
  }
  if (params.upsertLink) {
    const idx = next.findIndex((item) => item.id === params.upsertLink!.id);
    if (idx >= 0) {
      next[idx] = params.upsertLink;
    } else {
      next.unshift(params.upsertLink);
    }
  }
  return next.slice(0, 500);
}
