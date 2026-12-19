import type {
  AttachmentOrphanRecoveryRecord,
  CrmFileLink,
  CrmFileLinkedEntityType,
  CrmFileReference,
  CrmFileSourceCategory,
} from '../types/crm';
import { sanitizeCsvCell } from './sanitization';

export function generateStableUploadOperationId(prefix = 'op_byos'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function getSourceCategoryLabel(category?: CrmFileSourceCategory): string {
  switch (category) {
    case 'csv_import':
      return 'CSV Import';
    case 'excel_import':
      return 'Spreadsheet Import';
    case 'audio_recording':
      return 'Voice Recording';
    case 'audio_upload':
      return 'Audio Upload';
    case 'ai_input':
      return 'AI Input File';
    case 'generated_export':
      return 'Export';
    case 'generated_report':
      return 'Report';
    case 'attachment':
    default:
      return 'Attachment';
  }
}

export function inferAudioExtensionFromMime(mimeType: string): string {
  const clean = String(mimeType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (clean.includes('mpeg') || clean.includes('mp3')) return 'mp3';
  if (clean.includes('wav')) return 'wav';
  if (clean.includes('mp4') || clean.includes('m4a')) return 'm4a';
  if (clean.includes('ogg')) return 'ogg';
  if (clean.includes('aac')) return 'aac';
  return 'webm';
}

export function blobToTypedFile(
  blob: Blob,
  baseName: string,
  fallbackMime = 'application/octet-stream'
): File {
  const mimeType = String(blob.type || fallbackMime)
    .split(';')[0]
    .trim()
    .toLowerCase();
  return new File([blob], baseName, { type: mimeType || fallbackMime });
}

export function csvMatrixToFile(
  filename: string,
  headers: string[],
  rows: (string | number)[][]
): File {
  const csvContent = [
    headers.map((h) => sanitizeCsvCell(h)).join(','),
    ...rows.map((row) => row.map((cell) => sanitizeCsvCell(cell)).join(',')),
  ].join('\n');
  const safeName = filename.toLowerCase().endsWith('.csv') ? filename : `${filename}.csv`;
  return new File([csvContent], safeName, { type: 'text/csv' });
}

export function getAllFileReferences(link: CrmFileLink): CrmFileReference[] {
  const refs: CrmFileReference[] = [];
  const seen = new Set<string>();
  const pushUnique = (ref: CrmFileReference) => {
    if (!ref.entityId || ref.entityType === 'workspace') return;
    const key = `${ref.entityType}::${ref.entityId}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  if (link.linkedEntityType && link.linkedEntityType !== 'workspace' && link.linkedEntityId) {
    pushUnique({
      entityType: link.linkedEntityType,
      entityId: link.linkedEntityId,
      entityName: link.linkedEntityName,
    });
  }
  if (Array.isArray(link.linkedReferences)) {
    for (const ref of link.linkedReferences) {
      pushUnique(ref);
    }
  }
  return refs;
}

export function addEntityReferenceToLink(
  link: CrmFileLink,
  ref: CrmFileReference
): CrmFileLink {
  const existing = getAllFileReferences(link);
  const exists = existing.some(
    (item) => item.entityType === ref.entityType && item.entityId === ref.entityId
  );
  const nextRefs = exists ? existing : [...existing, ref];
  return {
    ...link,
    linkedEntityType: link.linkedEntityType && link.linkedEntityType !== 'workspace'
      ? link.linkedEntityType
      : ref.entityType,
    linkedEntityId: link.linkedEntityId || ref.entityId,
    linkedEntityName: link.linkedEntityName || ref.entityName,
    linkedReferences: nextRefs,
  };
}

export function removeEntityReferenceFromLink(
  link: CrmFileLink,
  entityType: CrmFileLinkedEntityType,
  entityId: string
): { updated: CrmFileLink; remainingReferenceCount: number } {
  const remaining = getAllFileReferences(link).filter(
    (ref) => !(ref.entityType === entityType && ref.entityId === entityId)
  );
  const primary = remaining[0];
  return {
    updated: {
      ...link,
      linkedEntityType: primary ? primary.entityType : 'workspace',
      linkedEntityId: primary ? primary.entityId : undefined,
      linkedEntityName: primary ? primary.entityName : undefined,
      linkedReferences: remaining,
    },
    remainingReferenceCount: remaining.length,
  };
}

export interface ReconcileByosUploadResult {
  action: 'already_saved' | 'recover_metadata' | 'upload_required';
  existingLink?: CrmFileLink;
  orphanRecord?: AttachmentOrphanRecoveryRecord;
}

/**
 * Checks existing linked files and pending orphan metadata records using a
 * stable operation ID or attachment ID before re-uploading binary bytes.
 * Prevents duplicate physical files after partial failures (e.g. network drop
 * right after the provider accepted the binary).
 */
export function reconcilePendingByosUpload(params: {
  operationId: string;
  attachmentId?: string;
  fileName: string;
  sizeBytes: number;
  existingLinks: CrmFileLink[];
  orphanRecords?: AttachmentOrphanRecoveryRecord[];
}): ReconcileByosUploadResult {
  const byOp = params.existingLinks.find(
    (item) =>
      item.uploadOperationId === params.operationId ||
      (Boolean(params.attachmentId) && item.id === params.attachmentId)
  );
  if (byOp) {
    return { action: 'already_saved', existingLink: byOp };
  }

  const orphans = params.orphanRecords || [];
  const orphan = orphans.find(
    (rec) =>
      (Boolean(params.attachmentId) && rec.attachmentId === params.attachmentId) ||
      (rec.name === params.fileName && rec.sizeBytes === params.sizeBytes)
  );
  if (orphan) {
    return { action: 'recover_metadata', orphanRecord: orphan };
  }

  return { action: 'upload_required' };
}

export interface PersistUniversalByosResult {
  persisted: boolean;
  link?: CrmFileLink;
  operationId: string;
  warning?: string;
}

/**
 * Uploads a file (CSV/Excel import, audio recording, AI input, or generated
 * export/report) to the workspace's connected BYOS provider before reporting
 * success. Never silently reports cloud persistence when disconnected or on
 * single-device Local Folder storage.
 */
export async function persistFileToByosBeforeSuccess(params: {
  file: File;
  sourceCategory: CrmFileSourceCategory;
  uploadAttachment: (input: {
    file: File;
    linkedEntityType?: CrmFileLinkedEntityType;
    linkedEntityId?: string;
    linkedEntityName?: string;
    sourceCategory?: CrmFileSourceCategory;
    uploadOperationId?: string;
  }) => Promise<CrmFileLink>;
  existingLinks?: CrmFileLink[];
  orphanRecords?: AttachmentOrphanRecoveryRecord[];
  operationId?: string;
  linkedEntityType?: CrmFileLinkedEntityType;
  linkedEntityId?: string;
  linkedEntityName?: string;
  retryRecovery?: (rec: AttachmentOrphanRecoveryRecord) => Promise<CrmFileLink>;
}): Promise<PersistUniversalByosResult> {
  const operationId = params.operationId || generateStableUploadOperationId('byos');

  const check = reconcilePendingByosUpload({
    operationId,
    fileName: params.file.name,
    sizeBytes: params.file.size,
    existingLinks: params.existingLinks || [],
    orphanRecords: params.orphanRecords || [],
  });

  if (check.action === 'already_saved' && check.existingLink) {
    return {
      persisted: true,
      link: check.existingLink,
      operationId,
    };
  }

  if (check.action === 'recover_metadata' && check.orphanRecord && params.retryRecovery) {
    try {
      const recovered = await params.retryRecovery(check.orphanRecord);
      return {
        persisted: true,
        link: recovered,
        operationId,
      };
    } catch (err) {
      return {
        persisted: false,
        operationId,
        warning:
          err instanceof Error
            ? err.message
            : 'Saved file metadata could not be recovered right now.',
      };
    }
  }

  try {
    const link = await params.uploadAttachment({
      file: params.file,
      linkedEntityType: params.linkedEntityType || 'workspace',
      linkedEntityId: params.linkedEntityId,
      linkedEntityName: params.linkedEntityName,
      sourceCategory: params.sourceCategory,
      uploadOperationId: operationId,
    });
    return {
      persisted: true,
      link,
      operationId,
    };
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'Unable to save file to connected storage.';
    return {
      persisted: false,
      operationId,
      warning: msg,
    };
  }
}
