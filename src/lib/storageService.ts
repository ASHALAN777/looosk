import type { ByosFileTransport } from './byosPartitionEngine';
import type { DriveFolderRegistry } from './driveFolderRegistry';

export type WorkspaceStorageProviderId = 'google-drive';

/**
 * Provider-agnostic metadata for any customer-owned BYOS object.
 */
export interface WorkspaceStorageObjectMetadata {
  workspaceId: string;
  provider: WorkspaceStorageProviderId;
  canonicalFileId: string;
  parentFolderId?: string | null;
  relativePath: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  sha256Checksum?: string | null;
  versionToken?: string | null;
  modifiedAtIso: string;
  entityType?: string;
}

export interface StorageObjectUploadRequest {
  workspaceId: string;
  ownerUid: string;
  relativePath: string;
  contentType: string;
  bytes: Uint8Array;
  sha256Checksum?: string;
  expectedVersionToken?: string | null;
  entityType?: string;
}

export interface StorageObjectDownloadResult {
  canonicalFileId: string;
  relativePath: string;
  contentType?: string;
  sizeBytes?: number;
  bytes: Uint8Array;
  sha256Checksum: string;
}

export interface StorageObjectListOptions {
  workspaceId: string;
  prefix?: string;
}

/**
 * Strict provider adapter boundary.
 * Implementations encapsulate provider API mechanics (e.g., Google Drive v3)
 * while leaving workspace authorization, checksum verification, and lifecycle
 * policies in WorkspaceStorageService.
 */
export interface StorageProviderAdapter {
  readonly provider: WorkspaceStorageProviderId;
  upload(req: StorageObjectUploadRequest): Promise<WorkspaceStorageObjectMetadata>;
  download(params: {
    workspaceId: string;
    canonicalFileId?: string;
    relativePath?: string;
  }): Promise<StorageObjectDownloadResult>;
  delete(params: {
    workspaceId: string;
    ownerUid: string;
    canonicalFileId?: string;
    relativePath: string;
  }): Promise<void>;
  getMetadata(params: {
    workspaceId: string;
    ownerUid: string;
    relativePath: string;
  }): Promise<WorkspaceStorageObjectMetadata | null>;
  list(options: StorageObjectListOptions): Promise<WorkspaceStorageObjectMetadata[]>;
  exists(params: {
    workspaceId: string;
    ownerUid: string;
    relativePath: string;
  }): Promise<boolean>;
}

/**
 * Stage 3 Parquet archive metadata readiness types ONLY.
 * Do NOT implement Parquet encoding, incremental compaction, or PostgreSQL
 * workspace deletion here — those require separate Stage 3 approval.
 */
export interface ArchiveFormatSpec {
  snapshotFormat: 'parquet';
  snapshotCompressionCodec: 'ZSTD';
  /** Parquet files use ZSTD internally; never double-wrap as .parquet.zst. */
  snapshotFileExtension: '.parquet';
  deltaFormat: 'jsonl';
  deltaCompressionCodec: 'ZSTD';
  deltaFileExtension: '.jsonl.zst';
}

export const STAGE3_CANONICAL_ARCHIVE_FORMAT_SPEC: ArchiveFormatSpec = Object.freeze({
  snapshotFormat: 'parquet',
  snapshotCompressionCodec: 'ZSTD',
  snapshotFileExtension: '.parquet',
  deltaFormat: 'jsonl',
  deltaCompressionCodec: 'ZSTD',
  deltaFileExtension: '.jsonl.zst',
});

export interface DeltaSegmentRef {
  segmentId: string;
  entityType: string;
  relativePath: string;
  canonicalDriveFileId: string;
  recordCount: number;
  sizeBytes: number;
  sha256Checksum: string;
  createdAtIso: string;
  sequenceStart: number;
  sequenceEnd: number;
}

export type ArchiveVerificationStatus =
  | 'pending_verification'
  | 'verified'
  | 'checksum_mismatch'
  | 'missing_on_drive';

export interface ParquetArchiveManifestV3 {
  workspaceId: string;
  snapshotVersion: number;
  schemaVersion: string;
  entityType: string;
  format: ArchiveFormatSpec;
  recordCount: number;
  sizeBytes: number;
  sha256Checksum: string;
  canonicalDriveFileId: string;
  createdAtIso: string;
  previousSnapshotId: string | null;
  deltaSegmentRefs: DeltaSegmentRef[];
  verificationStatus: ArchiveVerificationStatus;
}

export class StorageServiceError extends Error {
  readonly code:
    | 'STORAGE_UNAUTHORIZED'
    | 'STORAGE_INVALID_PATH'
    | 'STORAGE_CROSS_WORKSPACE_ACCESS'
    | 'STORAGE_NOT_FOUND'
    | 'STORAGE_CHECKSUM_MISMATCH'
    | 'STORAGE_RECONNECT_REQUIRED'
    | 'STORAGE_PROVIDER_ERROR';
  readonly status: number;

  constructor(
    status: number,
    code: StorageServiceError['code'],
    message: string
  ) {
    super(message);
    this.name = 'StorageServiceError';
    this.status = status;
    this.code = code;
  }
}

export function sanitizeStorageRelativePath(rawPath: string): string {
  const cleaned = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned) {
    throw new StorageServiceError(400, 'STORAGE_INVALID_PATH', 'Storage path cannot be empty.');
  }
  if (cleaned.includes('\0')) {
    throw new StorageServiceError(400, 'STORAGE_INVALID_PATH', 'Storage path contains invalid characters.');
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new StorageServiceError(
        400,
        'STORAGE_INVALID_PATH',
        'Storage path cannot contain empty segments or directory traversal.'
      );
    }
  }
  return segments.join('/');
}

export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const view = new Uint8Array(bytes.byteLength);
    view.set(bytes);
    const digest = await subtle.digest('SHA-256', view.buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  const nodeCrypto = await import('node:crypto');
  return nodeCrypto.createHash('sha256').update(bytes).digest('hex');
}

export async function verifyBytesSha256(
  bytes: Uint8Array,
  expectedSha256Hex: string
): Promise<{ valid: boolean; actualSha256: string }> {
  const actualSha256 = await computeSha256Hex(bytes);
  return {
    valid: actualSha256.toLowerCase() === expectedSha256Hex.trim().toLowerCase(),
    actualSha256,
  };
}

/**
 * Verifies that a supplied canonical Drive file ID belongs to the target workspace
 * registry before allowing read/download/delete operations.
 */
export async function assertCanonicalFileOwnership(params: {
  registry: DriveFolderRegistry;
  workspaceId: string;
  canonicalFileId: string;
}): Promise<void> {
  const entries = await params.registry.listCanonicalFileIds(params.workspaceId);
  const owned = entries.some(
    (entry) =>
      entry.workspaceId === params.workspaceId && entry.fileId === params.canonicalFileId
  );
  if (!owned) {
    throw new StorageServiceError(
      403,
      'STORAGE_CROSS_WORKSPACE_ACCESS',
      'Refusing access: canonical Drive file ID is not registered to this workspace.'
    );
  }
}

export function validateParquetArchiveManifestV3(
  manifest: ParquetArchiveManifestV3
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!manifest.workspaceId?.trim()) errors.push('workspaceId is required.');
  if (!Number.isInteger(manifest.snapshotVersion) || manifest.snapshotVersion < 1) {
    errors.push('snapshotVersion must be a positive integer.');
  }
  if (!manifest.schemaVersion?.trim()) errors.push('schemaVersion is required.');
  if (!manifest.entityType?.trim()) errors.push('entityType is required.');
  if (!manifest.canonicalDriveFileId?.trim()) errors.push('canonicalDriveFileId is required.');
  if (!/^[a-f0-9]{64}$/i.test(manifest.sha256Checksum || '')) {
    errors.push('sha256Checksum must be a 64-character hex SHA-256 digest.');
  }
  if (manifest.recordCount < 0 || !Number.isFinite(manifest.recordCount)) {
    errors.push('recordCount must be a non-negative finite number.');
  }
  if (manifest.sizeBytes < 0 || !Number.isFinite(manifest.sizeBytes)) {
    errors.push('sizeBytes must be a non-negative finite number.');
  }
  if (manifest.format?.snapshotFormat !== 'parquet') {
    errors.push('snapshotFormat must be "parquet".');
  }
  if (manifest.format?.snapshotCompressionCodec !== 'ZSTD') {
    errors.push('snapshotCompressionCodec must be "ZSTD".');
  }
  if (manifest.format?.snapshotFileExtension !== '.parquet') {
    errors.push('snapshotFileExtension must be ".parquet" (no double .zst extension).');
  }
  if (manifest.format?.deltaFormat !== 'jsonl' || manifest.format?.deltaCompressionCodec !== 'ZSTD') {
    errors.push('delta segments must use JSONL with ZSTD compression.');
  }
  if (manifest.format?.deltaFileExtension !== '.jsonl.zst') {
    errors.push('deltaFileExtension must be ".jsonl.zst".');
  }
  if (!manifest.createdAtIso || Number.isNaN(Date.parse(manifest.createdAtIso))) {
    errors.push('createdAtIso must be a valid ISO timestamp.');
  }
  return { valid: errors.length === 0, errors };
}

interface BinaryCapableTransport extends ByosFileTransport {
  uploadBinaryStream(params: {
    relativePath: string;
    mimeType: string;
    sizeBytes: number;
    bodyStream: ReadableStream<Uint8Array> | Uint8Array;
  }): Promise<{
    externalId: string;
    relativePath: string;
    sizeBytes: number;
    modifiedAt: string;
  }>;
  downloadBinaryStream(params: {
    externalId: string;
    relativePath?: string;
  }): Promise<{
    stream: ReadableStream<Uint8Array> | null;
    arrayBufferFallback?: () => Promise<ArrayBuffer>;
    contentType?: string;
    contentLength?: number;
  }>;
  deleteBinaryFile(params: {
    externalId: string;
    relativePath?: string;
  }): Promise<void>;
}

function isBinaryCapableTransport(transport: ByosFileTransport): transport is BinaryCapableTransport {
  const candidate = transport as Partial<BinaryCapableTransport>;
  return (
    typeof candidate.uploadBinaryStream === 'function' &&
    typeof candidate.downloadBinaryStream === 'function' &&
    typeof candidate.deleteBinaryFile === 'function'
  );
}

/**
 * Google Drive implementation of StorageProviderAdapter that wraps Veylo's
 * existing server BYOS transport & DriveFolderRegistry (preserving the strict
 * two-level Veylo CRM / <UID> hierarchy and canonical ID rules).
 */
export function createGoogleDriveStorageAdapter(params: {
  transport: ByosFileTransport;
  folderRegistry: DriveFolderRegistry;
}): StorageProviderAdapter {
  const { transport, folderRegistry } = params;

  const toBinaryBytes = async (
    dl: Awaited<ReturnType<BinaryCapableTransport['downloadBinaryStream']>>
  ): Promise<Uint8Array> => {
    if (dl.arrayBufferFallback) {
      return new Uint8Array(await dl.arrayBufferFallback());
    }
    if (dl.stream) {
      return new Uint8Array(await new Response(dl.stream).arrayBuffer());
    }
    return new Uint8Array(0);
  };

  return {
    provider: 'google-drive',

    async upload(req) {
      const safePath = sanitizeStorageRelativePath(req.relativePath);
      const sha256Checksum = req.sha256Checksum || (await computeSha256Hex(req.bytes));
      const fileName = safePath.split('/').pop() || safePath;

      let canonicalFileId: string;
      let modifiedAtIso: string;
      let sizeBytes: number;

      if (isBinaryCapableTransport(transport)) {
        const result = await transport.uploadBinaryStream({
          relativePath: safePath,
          mimeType: req.contentType,
          sizeBytes: req.bytes.byteLength,
          bodyStream: req.bytes,
        });
        canonicalFileId = result.externalId;
        modifiedAtIso = result.modifiedAt;
        sizeBytes = result.sizeBytes;
      } else {
        const encoded = Buffer.from(req.bytes).toString('base64');
        const writeRes = await transport.writeFileConditional(
          safePath,
          encoded,
          req.expectedVersionToken ?? undefined
        );
        canonicalFileId = safePath;
        modifiedAtIso = writeRes.modifiedAt || new Date().toISOString();
        sizeBytes = req.bytes.byteLength;
      }

      const existing = await folderRegistry
        .getCanonicalFileId({
          workspaceId: req.workspaceId,
          uid: req.ownerUid,
          relativePath: safePath,
        })
        .catch(() => null);
      const record = await folderRegistry.getRecord(req.workspaceId);
      const parentFolderId =
        existing?.parentFolderId ||
        record.memberFolderIds[req.ownerUid] ||
        record.adminFolderId ||
        record.rootFolderId ||
        '';

      await folderRegistry.recordCanonicalFileId({
        workspaceId: req.workspaceId,
        uid: req.ownerUid,
        relativePath: safePath,
        fileId: canonicalFileId,
        parentFolderId,
        mimeType: req.contentType,
        checksum: sha256Checksum,
      });

      return {
        workspaceId: req.workspaceId,
        provider: 'google-drive',
        canonicalFileId,
        parentFolderId: parentFolderId || null,
        relativePath: safePath,
        fileName,
        contentType: req.contentType,
        sizeBytes,
        sha256Checksum,
        modifiedAtIso,
        entityType: req.entityType,
      };
    },

    async download({ workspaceId, canonicalFileId, relativePath }) {
      const safePath = relativePath ? sanitizeStorageRelativePath(relativePath) : undefined;
      if (canonicalFileId) {
        await assertCanonicalFileOwnership({
          registry: folderRegistry,
          workspaceId,
          canonicalFileId,
        });
      }
      if (isBinaryCapableTransport(transport)) {
        const dl = await transport.downloadBinaryStream({
          externalId: canonicalFileId || '',
          relativePath: safePath,
        });
        const bytes = await toBinaryBytes(dl);
        return {
          canonicalFileId: canonicalFileId || safePath || '',
          relativePath: safePath || '',
          contentType: dl.contentType,
          sizeBytes: dl.contentLength ?? bytes.byteLength,
          bytes,
          sha256Checksum: await computeSha256Hex(bytes),
        };
      }
      if (!safePath) {
        throw new StorageServiceError(
          400,
          'STORAGE_INVALID_PATH',
          'relativePath is required for non-binary transports.'
        );
      }
      const res = await transport.readFile(safePath);
      if (!res) {
        throw new StorageServiceError(404, 'STORAGE_NOT_FOUND', `Object not found: ${safePath}`);
      }
      const bytes = new Uint8Array(Buffer.from(res.content, 'base64'));
      return {
        canonicalFileId: safePath,
        relativePath: safePath,
        sizeBytes: bytes.byteLength,
        bytes,
        sha256Checksum: await computeSha256Hex(bytes),
      };
    },

    async delete({ workspaceId, ownerUid, canonicalFileId, relativePath }) {
      const safePath = sanitizeStorageRelativePath(relativePath);
      if (canonicalFileId) {
        await assertCanonicalFileOwnership({
          registry: folderRegistry,
          workspaceId,
          canonicalFileId,
        });
      }
      if (isBinaryCapableTransport(transport)) {
        await transport.deleteBinaryFile({
          externalId: canonicalFileId || '',
          relativePath: safePath,
        });
      } else {
        await transport.deleteFile(safePath);
      }
      await folderRegistry.deleteCanonicalFileId({
        workspaceId,
        uid: ownerUid,
        relativePath: safePath,
      });
    },

    async getMetadata({ workspaceId, ownerUid, relativePath }) {
      const safePath = sanitizeStorageRelativePath(relativePath);
      const entry = await folderRegistry.getCanonicalFileId({
        workspaceId,
        uid: ownerUid,
        relativePath: safePath,
      });
      if (!entry || entry.workspaceId !== workspaceId) return null;
      return {
        workspaceId: entry.workspaceId,
        provider: 'google-drive',
        canonicalFileId: entry.fileId,
        parentFolderId: entry.parentFolderId,
        relativePath: entry.relativePath,
        fileName: entry.relativePath.split('/').pop() || entry.relativePath,
        contentType: entry.mimeType,
        sizeBytes: 0,
        sha256Checksum: entry.checksum,
        modifiedAtIso: entry.updatedAtIso,
      };
    },

    async list({ workspaceId, prefix }) {
      const entries = await folderRegistry.listCanonicalFileIds(workspaceId);
      const cleanPrefix = prefix ? sanitizeStorageRelativePath(prefix) : '';
      return entries
        .filter((entry) => !cleanPrefix || entry.relativePath.startsWith(cleanPrefix))
        .map((entry) => ({
          workspaceId: entry.workspaceId,
          provider: 'google-drive' as const,
          canonicalFileId: entry.fileId,
          parentFolderId: entry.parentFolderId,
          relativePath: entry.relativePath,
          fileName: entry.relativePath.split('/').pop() || entry.relativePath,
          contentType: entry.mimeType,
          sizeBytes: 0,
          sha256Checksum: entry.checksum,
          modifiedAtIso: entry.updatedAtIso,
        }));
    },

    async exists({ workspaceId, ownerUid, relativePath }) {
      const meta = await this.getMetadata({ workspaceId, ownerUid, relativePath });
      return Boolean(meta?.canonicalFileId);
    },
  };
}

/**
 * Central reusable workspace storage facade that enforces workspace authorization
 * and checksum verification on top of any StorageProviderAdapter.
 */
export function createWorkspaceStorageService(params: {
  adapter: StorageProviderAdapter;
  authorizeWorkspace: (workspaceId: string, callerUid: string) => Promise<boolean>;
}) {
  const { adapter, authorizeWorkspace } = params;

  const ensureAuthorized = async (workspaceId: string, callerUid: string) => {
    const cleanWorkspaceId = workspaceId?.trim();
    const cleanCallerUid = callerUid?.trim();
    if (!cleanWorkspaceId || !cleanCallerUid) {
      throw new StorageServiceError(
        401,
        'STORAGE_UNAUTHORIZED',
        'Workspace ID and caller identity are required.'
      );
    }
    const allowed = await authorizeWorkspace(cleanWorkspaceId, cleanCallerUid);
    if (!allowed) {
      throw new StorageServiceError(
        403,
        'STORAGE_UNAUTHORIZED',
        'Caller is not authorized to access storage for this workspace.'
      );
    }
  };

  return {
    provider: adapter.provider,

    async upload(req: StorageObjectUploadRequest & { callerUid: string }) {
      await ensureAuthorized(req.workspaceId, req.callerUid);
      return adapter.upload(req);
    },

    async download(params: {
      workspaceId: string;
      callerUid: string;
      canonicalFileId?: string;
      relativePath?: string;
      expectedSha256?: string;
    }) {
      await ensureAuthorized(params.workspaceId, params.callerUid);
      const res = await adapter.download({
        workspaceId: params.workspaceId,
        canonicalFileId: params.canonicalFileId,
        relativePath: params.relativePath,
      });
      if (params.expectedSha256) {
        const verified = await verifyBytesSha256(res.bytes, params.expectedSha256);
        if (!verified.valid) {
          throw new StorageServiceError(
            500,
            'STORAGE_CHECKSUM_MISMATCH',
            'Downloaded file checksum does not match expected SHA-256 digest.'
          );
        }
      }
      return res;
    },

    async delete(params: {
      workspaceId: string;
      callerUid: string;
      ownerUid: string;
      canonicalFileId?: string;
      relativePath: string;
    }) {
      await ensureAuthorized(params.workspaceId, params.callerUid);
      await adapter.delete(params);
    },

    async getMetadata(params: {
      workspaceId: string;
      callerUid: string;
      ownerUid: string;
      relativePath: string;
    }) {
      await ensureAuthorized(params.workspaceId, params.callerUid);
      return adapter.getMetadata(params);
    },

    async list(params: { workspaceId: string; callerUid: string; prefix?: string }) {
      await ensureAuthorized(params.workspaceId, params.callerUid);
      return adapter.list({ workspaceId: params.workspaceId, prefix: params.prefix });
    },

    async exists(params: {
      workspaceId: string;
      callerUid: string;
      ownerUid: string;
      relativePath: string;
    }) {
      await ensureAuthorized(params.workspaceId, params.callerUid);
      return adapter.exists(params);
    },

    async verifyChecksum(params: {
      workspaceId: string;
      callerUid: string;
      canonicalFileId?: string;
      relativePath?: string;
      expectedSha256: string;
    }) {
      await ensureAuthorized(params.workspaceId, params.callerUid);
      const res = await adapter.download({
        workspaceId: params.workspaceId,
        canonicalFileId: params.canonicalFileId,
        relativePath: params.relativePath,
      });
      return verifyBytesSha256(res.bytes, params.expectedSha256);
    },
  };
}

export type WorkspaceStorageService = ReturnType<typeof createWorkspaceStorageService>;
