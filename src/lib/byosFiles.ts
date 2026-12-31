import type {
  AttachmentOrphanRecoveryRecord,
  CrmFileLink,
  CrmFileLinkedEntityType,
  CrmFileSourceCategory,
  StorageProviderId,
} from '../types/crm';
import { getAuthRequestHeaders } from './authHeaders';
import {
  AttachmentValidationError,
  buildAttachmentRelativePath,
  generateAttachmentId,
  inferMimeFromExtension,
  isAttachmentPreviewable,
  normalizeLinkedEntityType,
  validateAttachmentFileMeta,
} from './byosAttachmentPolicy';
import {
  deleteDemoVaultFileInMemory,
  getDemoVaultBlob,
  saveDemoVaultFileInMemory,
} from './demoVault';
import {
  deleteAttachmentOrphanRecovery,
  deletePreviewBlobCache,
  deleteVaultFile,
  getPreviewBlobCache,
  getVaultFileBlob,
  saveAttachmentOrphanRecovery,
  savePreviewBlobCache,
} from './indexedDbStore';
import {
  ByosFileEntry,
  createStorageProvider,
  extractCanonicalWorkspaceId,
  hydrateLocalFolderHandleConnection,
} from './storageProviders';

export class ByosAttachmentError extends Error {
  code: string;
  status?: number;
  recoveryRecord?: AttachmentOrphanRecoveryRecord;

  constructor(
    code: string,
    message: string,
    options?: { status?: number; recoveryRecord?: AttachmentOrphanRecoveryRecord }
  ) {
    super(message);
    this.name = 'ByosAttachmentError';
    this.code = code;
    this.status = options?.status;
    this.recoveryRecord = options?.recoveryRecord;
  }
}

export interface ByosConnectionState {
  mode:
    | 'demo'
    | 'cloud-brokered'
    | 'cloud-direct'
    | 'local-folder'
    | 'local-reauth-needed'
    | 'disconnected'
    | 'offline';
  provider: StorageProviderId | 'demo-vault';
  label: string;
  isSingleDevice: boolean;
  canUpload: boolean;
  message?: string;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function inferMimeFromName(name: string, currentMime?: string): string {
  return inferMimeFromExtension(name, currentMime);
}

export function getProviderDisplayLabel(provider: CrmFileLink['provider'] | StorageProviderId): string {
  switch (provider) {
    case 'google-drive':
      return 'Google Drive';
    case 'local-folder':
      return 'Local Folder';
    case 'none':
      return 'Disconnected';
    case 'demo-vault':
    default:
      return 'Sample Demo Vault';
  }
}

export function isByosProviderConnected(
  providerId: StorageProviderId,
  workspaceId?: string
): boolean {
  if (providerId === 'none') return false;
  const provider = createStorageProvider(providerId, fetch, workspaceId);
  return provider.isConnected();
}

const workspaceStageCache = new Map<string, 1 | 2>();

export function setWorkspaceByosStage(workspaceId: string, stage: 1 | 2): void {
  const wsId = extractCanonicalWorkspaceId(workspaceId) || workspaceId;
  if (wsId) {
    workspaceStageCache.set(wsId, stage);
  }
}

export function getWorkspaceByosStage(workspaceId?: string): 1 | 2 | null {
  const wsId = extractCanonicalWorkspaceId(workspaceId) || workspaceId;
  return wsId ? workspaceStageCache.get(wsId) ?? null : null;
}

export async function resolveWorkspaceByosStage(workspaceId?: string): Promise<1 | 2> {
  const wsId = extractCanonicalWorkspaceId(workspaceId) || workspaceId;
  if (!wsId) return 1;
  const cached = workspaceStageCache.get(wsId);
  if (cached) return cached;
  try {
    const authHeaders = await getAuthRequestHeaders();
    if (!authHeaders.Authorization) return 1;
    const resp = await fetch(`/api/byos/${encodeURIComponent(wsId)}/status`, { headers: authHeaders });
    if (resp.ok) {
      const data = (await resp.json()) as { byosStage?: 1 | 2; driveProvisioning?: unknown };
      const stage: 1 | 2 = data.byosStage === 2 || Boolean(data.driveProvisioning) ? 2 : 1;
      workspaceStageCache.set(wsId, stage);
      return stage;
    }
  } catch {
    // Default to 1 on network error
  }
  return 1;
}

export async function resolveByosConnectionState(params: {
  activeProviderId: StorageProviderId;
  workspaceId?: string;
  isDemoMode?: boolean;
  isOnline?: boolean;
  serverBrokerConnected?: boolean | null;
  serverBrokerProvider?: StorageProviderId | null;
}): Promise<ByosConnectionState> {
  if (params.isDemoMode) {
    return {
      mode: 'demo',
      provider: 'demo-vault',
      label: 'Sample Demo Vault (In-Memory)',
      isSingleDevice: true,
      canUpload: true,
      message: 'Demo attachments stay in browser memory and clear when you refresh.',
    };
  }

  const effectiveProvider: StorageProviderId =
    params.serverBrokerConnected && params.serverBrokerProvider
      ? params.serverBrokerProvider
      : params.activeProviderId;

  const isOnline =
    typeof params.isOnline === 'boolean'
      ? params.isOnline
      : typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
        ? navigator.onLine
        : true;

  if (effectiveProvider === 'none') {
    return {
      mode: 'disconnected',
      provider: 'none',
      label: 'No BYOS Storage Connected',
      isSingleDevice: false,
      canUpload: false,
      message:
        'Connect Google Drive or a Local Folder in Settings before uploading files.',
    };
  }

  if (effectiveProvider === 'local-folder') {
    const localState = await hydrateLocalFolderHandleConnection(params.workspaceId);
    if (localState.connected || isByosProviderConnected('local-folder', params.workspaceId)) {
      return {
        mode: 'local-folder',
        provider: 'local-folder',
        label: 'Local Folder (This Device Only)',
        isSingleDevice: true,
        canUpload: true,
        message:
          'Files save directly to the local folder you selected on this device and do not automatically sync to invited team members on other devices.',
      };
    }
    if (localState.permissionState === 'prompt' || localState.permissionState === 'denied') {
      return {
        mode: 'local-reauth-needed',
        provider: 'local-folder',
        label: 'Local Folder (Permission Needed)',
        isSingleDevice: true,
        canUpload: false,
        message:
          'Your browser needs read/write folder permission after reload. Click Reconnect Local Folder to resume access on this device.',
      };
    }
    return {
      mode: 'disconnected',
      provider: 'local-folder',
      label: 'Local Folder (Not Selected)',
      isSingleDevice: true,
      canUpload: false,
      message:
        'Select a Local Folder in Settings to store and open attachments on this device.',
    };
  }

  if (!isOnline) {
    return {
      mode: 'offline',
      provider: effectiveProvider,
      label: `${getProviderDisplayLabel(effectiveProvider)} (Offline)`,
      isSingleDevice: false,
      canUpload: false,
      message: 'You are offline. New binary uploads to cloud storage are blocked until you reconnect.',
    };
  }

  if (params.serverBrokerConnected) {
    return {
      mode: 'cloud-brokered',
      provider: effectiveProvider,
      label: `${getProviderDisplayLabel(effectiveProvider)} (BYOS Cloud)`,
      isSingleDevice: false,
      canUpload: true,
    };
  }

  if (isByosProviderConnected(effectiveProvider, params.workspaceId)) {
    return {
      mode: 'cloud-direct',
      provider: effectiveProvider,
      label: getProviderDisplayLabel(effectiveProvider),
      isSingleDevice: false,
      canUpload: true,
    };
  }

  return {
    mode: 'disconnected',
    provider: effectiveProvider,
    label: `${getProviderDisplayLabel(effectiveProvider)} (Disconnected)`,
    isSingleDevice: false,
    canUpload: false,
    message: `Connect ${getProviderDisplayLabel(effectiveProvider)} in Settings (or ask the workspace owner to reconnect Cloud BYOS) before uploading files.`,
  };
}

async function uploadViaXhrOrFetch(params: {
  url: string;
  file: File;
  headers: Record<string, string>;
  onProgress?: (percent: number) => void;
}): Promise<{ status: number; json: Record<string, unknown> }> {
  if (typeof XMLHttpRequest !== 'undefined') {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', params.url, true);
      for (const [k, v] of Object.entries(params.headers)) {
        xhr.setRequestHeader(k, v);
      }
      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          params.onProgress?.(Math.min(99, Math.round((evt.loaded / evt.total) * 100)));
        }
      };
      xhr.onload = () => {
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(xhr.responseText || '{}') as Record<string, unknown>;
        } catch {
          json = {};
        }
        resolve({ status: xhr.status, json });
      };
      xhr.onerror = () => reject(new Error('Network error uploading attachment.'));
      xhr.onabort = () => reject(new Error('Attachment upload was aborted.'));
      xhr.send(params.file);
    });
  }

  const resp = await fetch(params.url, {
    method: 'POST',
    headers: params.headers,
    body: params.file,
  });
  const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  params.onProgress?.(100);
  return { status: resp.status, json };
}

export async function uploadCrmAttachment(params: {
  file: File;
  activeProviderId: StorageProviderId;
  workspaceId?: string;
  linkedEntityType?: CrmFileLinkedEntityType;
  linkedEntityId?: string;
  linkedEntityName?: string;
  uploadedByUid?: string;
  uploadedByName?: string;
  isDemoMode?: boolean;
  serverBrokerConnected?: boolean | null;
  serverBrokerProvider?: StorageProviderId | null;
  attachmentId?: string;
  sourceCategory?: CrmFileSourceCategory;
  uploadOperationId?: string;
  onProgress?: (percent: number) => void;
  commitMetadata?: (link: CrmFileLink) => Promise<void>;
  preferDirectProvider?: boolean;
}): Promise<{ link: CrmFileLink; manifestVersionToken: string | null }> {
  let validated;
  try {
    validated = validateAttachmentFileMeta({
      name: params.file.name,
      mimeType: inferMimeFromName(params.file.name, params.file.type),
      sizeBytes: params.file.size,
    });
  } catch (err) {
    if (err instanceof AttachmentValidationError) {
      throw new ByosAttachmentError(err.code, err.message, { status: 400 });
    }
    throw err;
  }

  const entityType = normalizeLinkedEntityType(params.linkedEntityType);
  const entityId = params.linkedEntityId?.trim() || undefined;
  const entityName = params.linkedEntityName?.trim() || undefined;
  const attachmentId = params.attachmentId || generateAttachmentId();
  const relativePath = buildAttachmentRelativePath({
    attachmentId,
    fileName: validated.originalName,
    linkedEntityType: entityType,
    linkedEntityId: entityId,
  });

  if (params.isDemoMode) {
    params.onProgress?.(50);
    const memLink = saveDemoVaultFileInMemory(params.file, {
      linkedEntityType: entityType,
      linkedEntityId: entityId,
      linkedEntityName: entityName,
    });
    const link: CrmFileLink = {
      ...memLink,
      id: attachmentId,
      relativePath,
      mimeType: validated.canonicalMimeType,
      uploadedByUid: params.uploadedByUid || 'demo',
      uploadedByName: params.uploadedByName || 'Demo User',
      ...(params.sourceCategory ? { sourceCategory: params.sourceCategory } : {}),
      ...(params.uploadOperationId ? { uploadOperationId: params.uploadOperationId } : {}),
    };
    if (params.commitMetadata) {
      await params.commitMetadata(link);
    }
    params.onProgress?.(100);
    return { link, manifestVersionToken: null };
  }

  const connection = await resolveByosConnectionState({
    activeProviderId: params.activeProviderId,
    workspaceId: params.workspaceId,
    isDemoMode: false,
    serverBrokerConnected: params.serverBrokerConnected,
    serverBrokerProvider: params.serverBrokerProvider,
  });

  if (!connection.canUpload) {
    throw new ByosAttachmentError(
      connection.mode === 'offline'
        ? 'BYOS_OFFLINE'
        : connection.mode === 'local-reauth-needed'
          ? 'LOCAL_FOLDER_REAUTH_REQUIRED'
          : 'BYOS_DISCONNECTED',
      connection.message || 'Connect BYOS storage before uploading attachments.'
    );
  }

  const isCloud = connection.provider === 'google-drive';
  const authHeaders = await getAuthRequestHeaders();

  const canonicalWsId = extractCanonicalWorkspaceId(params.workspaceId);
  if (
    isCloud &&
    Boolean(authHeaders.Authorization) &&
    Boolean(canonicalWsId) &&
    !params.preferDirectProvider
  ) {
    const stage: 1 | 2 =
      (params as { byosStage?: 1 | 2 }).byosStage ??
      (await resolveWorkspaceByosStage(canonicalWsId || undefined));

    const uploadHeaders: Record<string, string> = {
      ...authHeaders,
      'Content-Type': 'application/octet-stream',
      'x-attachment-filename': encodeURIComponent(validated.originalName),
      'x-attachment-mime': encodeURIComponent(validated.canonicalMimeType),
      'x-attachment-size': String(validated.sizeBytes),
      'x-attachment-id': attachmentId,
      'x-linked-entity-type': entityType,
      ...(entityId ? { 'x-linked-entity-id': entityId } : {}),
      ...(entityName ? { 'x-linked-entity-name': encodeURIComponent(entityName) } : {}),
      ...(params.uploadOperationId ? { 'x-upload-operation-id': params.uploadOperationId } : {}),
    };

    const targetUrl =
      stage === 2
        ? `/api/byos/${encodeURIComponent(canonicalWsId!)}/drive/upload?subfolder=attachments&category=${encodeURIComponent(params.sourceCategory || 'attachment')}`
        : `/api/workspaces/${encodeURIComponent(canonicalWsId!)}/byos/files/upload`;

    const res = await uploadViaXhrOrFetch({
      url: targetUrl,
      file: params.file,
      headers: uploadHeaders,
      onProgress: params.onProgress,
    });

    if (res.status === 502 && res.json.recoveryRecord) {
      const recovery = res.json.recoveryRecord as AttachmentOrphanRecoveryRecord;
      if (!res.json.cleanedUp) {
        await saveAttachmentOrphanRecovery(recovery);
        throw new ByosAttachmentError(
          'ATTACHMENT_ORPHANED',
          String(res.json.error || 'Binary uploaded but metadata commit failed.'),
          { status: 502, recoveryRecord: recovery }
        );
      }
      throw new ByosAttachmentError(
        'ATTACHMENT_COMMIT_CLEANED_UP',
        String(res.json.error || 'Metadata save failed; uploaded file was cleaned up.'),
        { status: 502 }
      );
    }

    if (res.status < 200 || res.status >= 300 || !res.json.fileLink) {
      throw new ByosAttachmentError(
        String(res.json.code || 'UPLOAD_FAILED'),
        String(res.json.error || `Attachment upload failed (${res.status}).`),
        { status: res.status }
      );
    }

    params.onProgress?.(100);
    const serverLink = res.json.fileLink as CrmFileLink;
    return {
      link: {
        ...serverLink,
        ...(params.sourceCategory ? { sourceCategory: serverLink.sourceCategory || params.sourceCategory } : {}),
        ...(params.uploadOperationId
          ? { uploadOperationId: serverLink.uploadOperationId || params.uploadOperationId }
          : {}),
      },
      manifestVersionToken:
        typeof res.json.manifestVersionToken === 'string'
          ? res.json.manifestVersionToken
          : null,
    };
  }

  // Local Folder or direct client StorageProvider path (Two-phase with cleanup/orphan safety)
  const provider = createStorageProvider(
    connection.provider as StorageProviderId,
    fetch,
    params.workspaceId
  );
  if (!provider.isConnected() || !provider.uploadFile) {
    throw new ByosAttachmentError(
      'BYOS_DISCONNECTED',
      `Connect ${getProviderDisplayLabel(connection.provider)} in Settings before uploading.`
    );
  }

  const entry: ByosFileEntry = await provider.uploadFile(params.file, {
    relativePath,
    onProgress: params.onProgress,
  });

  const newLink: CrmFileLink = {
    id: attachmentId,
    name: validated.originalName,
    mimeType: validated.canonicalMimeType,
    sizeBytes: entry.sizeBytes || validated.sizeBytes,
    provider: entry.provider,
    externalId: entry.id,
    relativePath: entry.relativePath || relativePath,
    uploadedByUid: params.uploadedByUid,
    uploadedByName: params.uploadedByName,
    uploadedAt: entry.modifiedAt || new Date().toISOString(),
    linkedEntityType: entityType,
    linkedEntityId: entityId,
    linkedEntityName: entityName,
    ...(params.sourceCategory ? { sourceCategory: params.sourceCategory } : {}),
    ...(params.uploadOperationId ? { uploadOperationId: params.uploadOperationId } : {}),
  };

  if (params.commitMetadata) {
    try {
      await params.commitMetadata(newLink);
    } catch (commitErr) {
      let cleanedUp = false;
      try {
        if (provider.deleteFile) {
          await provider.deleteFile(newLink.externalId);
          cleanedUp = true;
        }
      } catch {
        cleanedUp = false;
      }
      const reason =
        commitErr instanceof Error ? commitErr.message : 'Unable to save attachment metadata.';
      const recovery: AttachmentOrphanRecoveryRecord = {
        attachmentId: newLink.id,
        workspaceKey: params.workspaceId || 'local',
        provider:
          newLink.provider === 'demo-vault' || newLink.provider === 'none'
            ? 'local-folder'
            : newLink.provider,
        externalId: newLink.externalId,
        relativePath,
        name: newLink.name,
        mimeType: newLink.mimeType,
        sizeBytes: newLink.sizeBytes,
        linkedEntityType: entityType,
        linkedEntityId: newLink.linkedEntityId,
        linkedEntityName: newLink.linkedEntityName,
        uploadedByUid: newLink.uploadedByUid,
        uploadedByName: newLink.uploadedByName,
        uploadedAt: newLink.uploadedAt,
        reason,
        createdAt: new Date().toISOString(),
      };
      if (!cleanedUp) {
        await saveAttachmentOrphanRecovery(recovery);
        throw new ByosAttachmentError(
          'ATTACHMENT_ORPHANED',
          `File uploaded to storage, but metadata failed to save (${reason}). Retry recovery below without re-uploading.`,
          { recoveryRecord: recovery }
        );
      }
      throw new ByosAttachmentError(
        'ATTACHMENT_COMMIT_CLEANED_UP',
        `Metadata failed to save (${reason}). Uploaded file was cleaned up safely — please retry.`
      );
    }
  }

  params.onProgress?.(100);
  return { link: newLink, manifestVersionToken: null };
}

// Backwards-compatible wrapper preserving earlier unit test signatures
export async function uploadCrmFile(params: {
  file: File;
  activeProviderId: StorageProviderId;
  workspaceId?: string;
  linkedEntityType?: CrmFileLinkedEntityType;
  linkedEntityId?: string;
  linkedEntityName?: string;
  uploadedByUid?: string;
  uploadedByName?: string;
  isDemoMode?: boolean;
}): Promise<CrmFileLink> {
  const { link } = await uploadCrmAttachment({
    ...params,
    preferDirectProvider: true,
  });
  return link;
}

export async function retryOrphanAttachmentRecovery(params: {
  record: AttachmentOrphanRecoveryRecord;
  workspaceId?: string;
  commitLocalMetadata?: (link: CrmFileLink) => Promise<void>;
}): Promise<{ link: CrmFileLink; manifestVersionToken: string | null }> {
  const rec = params.record;
  const link: CrmFileLink = {
    id: rec.attachmentId,
    name: rec.name,
    mimeType: rec.mimeType,
    sizeBytes: rec.sizeBytes,
    provider: rec.provider,
    externalId: rec.externalId,
    relativePath: rec.relativePath,
    uploadedByUid: rec.uploadedByUid,
    uploadedByName: rec.uploadedByName,
    uploadedAt: rec.uploadedAt,
    linkedEntityType: rec.linkedEntityType,
    linkedEntityId: rec.linkedEntityId,
    linkedEntityName: rec.linkedEntityName,
  };

  if (rec.provider === 'local-folder') {
    const state = await hydrateLocalFolderHandleConnection(params.workspaceId);
    if (!state.connected && !isByosProviderConnected('local-folder', params.workspaceId)) {
      throw new ByosAttachmentError(
        'LOCAL_FOLDER_REAUTH_REQUIRED',
        'Reconnect your Local Folder in this browser before retrying attachment recovery.'
      );
    }
    if (!params.commitLocalMetadata) {
      throw new Error('Metadata commit handler missing for local recovery.');
    }
    await params.commitLocalMetadata(link);
    await deleteAttachmentOrphanRecovery(rec.attachmentId);
    return { link, manifestVersionToken: null };
  }

  const wsId = extractCanonicalWorkspaceId(params.workspaceId || rec.workspaceKey);
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  if ((!headers.Authorization || !wsId) && params.commitLocalMetadata) {
    await params.commitLocalMetadata(link);
    await deleteAttachmentOrphanRecovery(rec.attachmentId);
    return { link, manifestVersionToken: null };
  }
  if (!headers.Authorization || !wsId) {
    throw new ByosAttachmentError(
      'AUTH_REQUIRED',
      'Sign in to retry cloud attachment recovery.'
    );
  }
  const resp = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}/byos/files/commit-metadata`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ recoveryRecord: rec }),
  });
  const json = (await resp.json().catch(() => ({}))) as {
    code?: string;
    error?: string;
    fileLink?: CrmFileLink;
    manifestVersionToken?: string | null;
  };
  if (!resp.ok || !json.fileLink) {
    throw new ByosAttachmentError(
      json.code || 'RECOVERY_FAILED',
      json.error || `Recovery commit failed (${resp.status}).`,
      { status: resp.status }
    );
  }
  await deleteAttachmentOrphanRecovery(rec.attachmentId);
  return {
    link: json.fileLink,
    manifestVersionToken: json.manifestVersionToken ?? null,
  };
}

export async function discardOrphanAttachmentRecovery(params: {
  record: AttachmentOrphanRecoveryRecord;
  workspaceId?: string;
}): Promise<void> {
  if (params.record.provider === 'local-folder') {
    try {
      await hydrateLocalFolderHandleConnection(params.workspaceId);
      const provider = createStorageProvider('local-folder', fetch, params.workspaceId);
      if (provider.isConnected() && provider.deleteFile) {
        await provider.deleteFile(params.record.externalId);
      }
    } catch {
      // Best effort removal of local orphaned binary
    }
  }
  await deleteAttachmentOrphanRecovery(params.record.attachmentId);
}

export async function fetchCrmFileBlob(
  link: CrmFileLink,
  optionsOrWorkspaceId?: string | { workspaceId?: string; skipCache?: boolean }
): Promise<Blob> {
  const workspaceId =
    typeof optionsOrWorkspaceId === 'string'
      ? optionsOrWorkspaceId
      : optionsOrWorkspaceId?.workspaceId;
  const skipCache =
    typeof optionsOrWorkspaceId === 'object' ? Boolean(optionsOrWorkspaceId.skipCache) : false;

  if (link.provider === 'demo-vault') {
    const memBlob = getDemoVaultBlob(link.externalId);
    if (memBlob) return memBlob;
    const blob = await getVaultFileBlob(link.externalId);
    if (!blob) {
      throw new Error('This sample file is only available in the active session.');
    }
    return blob;
  }

  const canCachePreview = isAttachmentPreviewable(link.mimeType, link.name);
  if (canCachePreview && !skipCache) {
    const cached = await getPreviewBlobCache(workspaceId || 'local', link.id);
    if (cached) {
      return cached;
    }
  }

  let rawBlob: Blob | null = null;
  if (link.provider === 'local-folder') {
    await hydrateLocalFolderHandleConnection(workspaceId);
    const provider = createStorageProvider('local-folder', fetch, workspaceId);
    if (!provider.isConnected() || !provider.downloadFileBlob) {
      throw new ByosAttachmentError(
        'LOCAL_FOLDER_REAUTH_REQUIRED',
        'Local Folder access is required on this device to open this attachment. Click Reconnect Local Folder or open from the original device.'
      );
    }
    rawBlob = await provider.downloadFileBlob(link.externalId);
  } else {
    const authHeaders = await getAuthRequestHeaders();
    const canonicalWsId = extractCanonicalWorkspaceId(workspaceId);
    if (authHeaders.Authorization && canonicalWsId) {
      const stage =
        link.byosStage ??
        ((typeof optionsOrWorkspaceId === 'object' && (optionsOrWorkspaceId as { byosStage?: 1 | 2 }).byosStage) ||
        (await resolveWorkspaceByosStage(canonicalWsId)));

      const downloadUrl =
        stage === 2
          ? `/api/byos/${encodeURIComponent(canonicalWsId)}/drive/files/${encodeURIComponent(link.externalId || link.id)}/download`
          : `/api/workspaces/${encodeURIComponent(canonicalWsId)}/byos/files/${encodeURIComponent(link.id)}/content`;

      const resp = await fetch(downloadUrl, { headers: authHeaders });
      if (!resp.ok) {
        const errJson = (await resp.json().catch(() => ({}))) as { code?: string; error?: string };
        throw new ByosAttachmentError(
          errJson.code || 'DOWNLOAD_FAILED',
          errJson.error || `Unable to download file (${resp.status}).`,
          { status: resp.status }
        );
      }
      rawBlob = await resp.blob();
    } else {
      const provider = createStorageProvider(link.provider, fetch, workspaceId);
      if (!provider.isConnected() || !provider.downloadFileBlob) {
        throw new ByosAttachmentError(
          'BYOS_DISCONNECTED',
          `Connect ${getProviderDisplayLabel(link.provider)} in Settings to download or preview this file.`
        );
      }
      rawBlob = await provider.downloadFileBlob(link.externalId);
    }
  }

  const resolvedMime = inferMimeFromName(link.name, rawBlob.type || link.mimeType);
  const normalizedBlob =
    resolvedMime && rawBlob.type !== resolvedMime
      ? new Blob([rawBlob], { type: resolvedMime })
      : rawBlob;

  if (canCachePreview && workspaceId) {
    await savePreviewBlobCache({
      attachmentId: link.id,
      workspaceKey: workspaceId,
      blob: normalizedBlob,
      mimeType: resolvedMime,
    });
  }

  return normalizedBlob;
}

export async function relinkCrmAttachmentRemote(params: {
  attachmentId: string;
  driveFileId?: string;
  byosStage?: 1 | 2;
  workspaceId?: string;
  linkedEntityType?: CrmFileLinkedEntityType;
  linkedEntityId?: string;
  linkedEntityName?: string;
  ownerId?: string;
  ownerName?: string;
  isDemoMode?: boolean;
  provider?: CrmFileLink['provider'];
}): Promise<{ fileLink?: CrmFileLink; manifestVersionToken: string | null }> {
  if (params.isDemoMode || params.provider === 'local-folder' || params.provider === 'demo-vault') {
    return { manifestVersionToken: null };
  }
  const headers = await getAuthRequestHeaders({ 'Content-Type': 'application/json' });
  const canonicalWsId = extractCanonicalWorkspaceId(params.workspaceId);
  if (!headers.Authorization || !canonicalWsId) {
    return { manifestVersionToken: null };
  }
  const stage =
    params.byosStage ??
    (await resolveWorkspaceByosStage(canonicalWsId));

  const targetStage2Id = params.driveFileId || params.attachmentId;
  const relinkUrl =
    stage === 2
      ? `/api/byos/${encodeURIComponent(canonicalWsId)}/drive/files/${encodeURIComponent(targetStage2Id)}`
      : `/api/workspaces/${encodeURIComponent(canonicalWsId)}/byos/files/${encodeURIComponent(params.attachmentId)}`;

  const resp = await fetch(relinkUrl, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      ...(params.linkedEntityType ? { linkedEntityType: params.linkedEntityType } : {}),
      ...(params.linkedEntityId !== undefined ? { linkedEntityId: params.linkedEntityId } : {}),
      ...(params.linkedEntityName !== undefined ? { linkedEntityName: params.linkedEntityName } : {}),
      ...(params.ownerId !== undefined ? { ownerId: params.ownerId } : {}),
      ...(params.ownerName !== undefined ? { ownerName: params.ownerName } : {}),
    }),
  });
  const json = (await resp.json().catch(() => ({}))) as {
    code?: string;
    error?: string;
    fileLink?: CrmFileLink;
    manifestVersionToken?: string | null;
  };
  if (!resp.ok) {
    throw new ByosAttachmentError(
      json.code || 'RELINK_FAILED',
      json.error || `Unable to update file link (${resp.status}).`,
      { status: resp.status }
    );
  }
  return {
    fileLink: json.fileLink,
    manifestVersionToken: json.manifestVersionToken ?? null,
  };
}

export async function deleteCrmFileRemote(
  link: CrmFileLink,
  optionsOrWorkspaceId?: string | { isDemoMode?: boolean; workspaceId?: string }
): Promise<{ manifestVersionToken: string | null }> {
  const workspaceId =
    typeof optionsOrWorkspaceId === 'string'
      ? optionsOrWorkspaceId
      : optionsOrWorkspaceId?.workspaceId;
  const isDemoMode =
    typeof optionsOrWorkspaceId === 'object' ? Boolean(optionsOrWorkspaceId.isDemoMode) : false;

  await deletePreviewBlobCache(workspaceId || 'local', link.id);

  if (link.provider === 'demo-vault') {
    deleteDemoVaultFileInMemory(link.externalId);
    if (!isDemoMode) {
      await deleteVaultFile(link.externalId);
    }
    return { manifestVersionToken: null };
  }

  if (link.provider === 'local-folder') {
    await hydrateLocalFolderHandleConnection(workspaceId);
    const provider = createStorageProvider('local-folder', fetch, workspaceId);
    if (!provider.isConnected() || !provider.deleteFile) {
      throw new ByosAttachmentError(
        'LOCAL_FOLDER_REAUTH_REQUIRED',
        'Reconnect your Local Folder on this device to remove the local file.'
      );
    }
    await provider.deleteFile(link.externalId);
    return { manifestVersionToken: null };
  }

  const authHeaders = await getAuthRequestHeaders();
  const canonicalWsId = extractCanonicalWorkspaceId(workspaceId);
  if (authHeaders.Authorization && canonicalWsId) {
    const stage =
      link.byosStage ??
      ((typeof optionsOrWorkspaceId === 'object' && (optionsOrWorkspaceId as { byosStage?: 1 | 2 }).byosStage) ||
      (await resolveWorkspaceByosStage(canonicalWsId)));

    const deleteUrl =
      stage === 2
        ? `/api/byos/${encodeURIComponent(canonicalWsId)}/drive/files/${encodeURIComponent(link.externalId || link.id)}`
        : `/api/workspaces/${encodeURIComponent(canonicalWsId)}/byos/files/${encodeURIComponent(link.id)}`;

    const resp = await fetch(deleteUrl, {
      method: 'DELETE',
      headers: authHeaders,
    });
    const json = (await resp.json().catch(() => ({}))) as {
      code?: string;
      error?: string;
      manifestVersionToken?: string | null;
    };
    if (!resp.ok) {
      throw new ByosAttachmentError(
        json.code || 'DELETE_FAILED',
        json.error || `Unable to delete attachment (${resp.status}).`,
        { status: resp.status }
      );
    }
    return { manifestVersionToken: json.manifestVersionToken ?? null };
  }

  const provider = createStorageProvider(link.provider, fetch, workspaceId);
  if (!provider.isConnected() || !provider.deleteFile) {
    throw new ByosAttachmentError(
      'BYOS_DISCONNECTED',
      `Connect ${getProviderDisplayLabel(link.provider)} in Settings to remove the remote file.`
    );
  }
  await provider.deleteFile(link.externalId);
  return { manifestVersionToken: null };
}

export async function syncRemoteByosFiles(params: {
  activeProviderId: StorageProviderId;
  workspaceId?: string;
  existingLinks: CrmFileLink[];
  isDemoMode?: boolean;
}): Promise<CrmFileLink[]> {
  if (params.isDemoMode) {
    return params.existingLinks;
  }

  if (params.activeProviderId === 'none') {
    throw new ByosAttachmentError(
      'BYOS_DISCONNECTED',
      'Connect a BYOS storage provider in Settings to refresh attachments.'
    );
  }

  if (params.activeProviderId !== 'local-folder') {
    const authHeaders = await getAuthRequestHeaders();
    const canonicalWsId = extractCanonicalWorkspaceId(params.workspaceId);
    if (authHeaders.Authorization && canonicalWsId) {
      const stage =
        (params as { byosStage?: 1 | 2 }).byosStage ??
        (await resolveWorkspaceByosStage(canonicalWsId));

      const listUrl =
        stage === 2
          ? `/api/byos/${encodeURIComponent(canonicalWsId)}/drive/files?includeShared=true`
          : `/api/workspaces/${encodeURIComponent(canonicalWsId)}/byos/files`;

      const resp = await fetch(listUrl, { headers: authHeaders });
      if (resp.ok) {
        const json = (await resp.json()) as { files?: CrmFileLink[]; fileLinks?: CrmFileLink[] };
        const links = json.fileLinks || json.files;
        if (Array.isArray(links)) {
          return links;
        }
      }
    }
  } else {
    await hydrateLocalFolderHandleConnection(params.workspaceId);
  }

  const provider = createStorageProvider(params.activeProviderId, fetch, params.workspaceId);
  if (!provider.isConnected() || !provider.listFiles) {
    throw new ByosAttachmentError(
      'BYOS_DISCONNECTED',
      `Reconnect ${getProviderDisplayLabel(params.activeProviderId)} before refreshing files.`
    );
  }

  const existingByExternal = new Map<string, CrmFileLink>();
  for (const item of params.existingLinks) {
    existingByExternal.set(`${item.provider}:${item.externalId}`, item);
  }

  const merged = [...params.existingLinks];
  let changed = false;
  const remoteEntries = await provider.listFiles();
  for (const entry of remoteEntries) {
    const key = `${entry.provider}:${entry.id}`;
    if (!existingByExternal.has(key)) {
      merged.unshift({
        id: generateAttachmentId(),
        name: entry.name,
        mimeType: inferMimeFromName(entry.name, entry.mimeType),
        sizeBytes: entry.sizeBytes,
        provider: entry.provider,
        externalId: entry.id,
        relativePath: entry.relativePath,
        uploadedAt: entry.modifiedAt,
        linkedEntityType: 'workspace',
      });
      changed = true;
    }
  }

  return changed ? merged : params.existingLinks;
}
