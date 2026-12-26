import type {
  ByosMigrationBatchCheckpoint,
  ByosMigrationState,
  ConflictCopyRecord,
  StorageProviderId,
  SyncStatus,
  WorkspaceBackupSnapshot,
} from '../types/crm';
import {
  clearInMemoryGoogleToken,
  disconnectGoogleDriveServerSession,
  getValidGoogleToken,
  launchGoogleDriveOAuthPopup,
  refreshGoogleDriveAccessToken,
  setInMemoryGoogleToken,
} from './googleWorkspaceAuth';
import { getAuthRequestHeaders } from './authHeaders';
import { ByosTransportError, sha256Hex } from './byosPartitionEngine';
import {
  CachedWorkspaceRecord,
  acquireMigrationLock,
  clearLocalDirectoryHandle,
  clearWorkspaceSyncOperations,
  getPendingSyncOperations,
  loadCachedWorkspace,
  loadLocalDirectoryHandle,
  loadMigrationState,
  markWorkspaceSynced,
  queueLocalWorkspaceEdit,
  releaseMigrationLock,
  saveConflictCopy,
  saveLocalDirectoryHandle,
  saveMigrationState,
  shouldOverwriteLocalWithRemote,
} from './indexedDbStore';
import { launchOAuthPopup } from './oauthPopup';

export const DRIVE_FOLDER_NAME = 'Veylo_CRM_Data';
export const DRIVE_WORKSPACE_FILE_NAME = 'veylo-crm-data.json';
export const LEGACY_WORKSPACE_FILE_NAME = 'veylo_workspace.json';

function isWorkspaceSnapshotFilename(name: string): boolean {
  return (
    name === DRIVE_WORKSPACE_FILE_NAME ||
    name === LEGACY_WORKSPACE_FILE_NAME ||
    name === 'manifest.json'
  );
}

function isProtectedByosPath(pathOrName: string): boolean {
  const clean = String(pathOrName || '').replace(/^\/+/, '');
  return (
    isWorkspaceSnapshotFilename(clean) ||
    clean === 'manifest.json' ||
    clean.startsWith('collections/') ||
    clean.startsWith('_journal/') ||
    clean.startsWith('meta/') ||
    clean === 'team-hub-001.json' ||
    clean === 'team-settings.json'
  );
}

export function parseSafeRelativePath(
  fileName: string,
  relativePath?: string
): { dirParts: string[]; targetFileName: string; cleanRelativePath: string } {
  const fallbackName = isWorkspaceSnapshotFilename(fileName) ? `upload_${fileName}` : fileName;
  if (!relativePath) {
    return {
      dirParts: [],
      targetFileName: fallbackName,
      cleanRelativePath: fallbackName,
    };
  }
  const normalized = String(relativePath).trim().replace(/^\/+/, '');
  if (!normalized || normalized.includes('..') || normalized.includes('\\')) {
    throw new Error('Invalid attachment storage path.');
  }
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length === 0) {
    throw new Error('Invalid attachment storage path.');
  }
  const rawLeaf = parts.pop()!;
  const targetFileName = isWorkspaceSnapshotFilename(rawLeaf) ? `upload_${rawLeaf}` : rawLeaf;
  const cleanRelativePath = [...parts, targetFileName].join('/');
  return {
    dirParts: parts,
    targetFileName,
    cleanRelativePath,
  };
}

export function sanitizeWorkspaceFolderSlug(workspaceId?: string | null): string | null {
  if (!workspaceId) return null;
  const cleaned = workspaceId.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  if (!cleaned) return null;
  return `ws_${cleaned}`;
}

function isLegacySnapshotCompatibleWithWorkspace(
  snapshot: WorkspaceBackupSnapshot,
  workspaceId?: string | null
): boolean {
  if (!workspaceId) return true;
  const snapshotWsId = snapshot.workspace?.id;
  if (!snapshotWsId) return true;
  return snapshotWsId === workspaceId;
}

export interface StorageLoadResult {
  snapshot: WorkspaceBackupSnapshot | null;
  remoteFileId?: string;
  remoteUpdatedAt?: string;
}

export interface StorageSaveResult {
  remoteFileId?: string;
  remoteUpdatedAt: string;
}

export interface StorageConnectOptions {
  confirmDriveSetup?: () => Promise<boolean>;
  accessToken?: string;
}

export interface StorageUploadOptions {
  relativePath?: string;
  onProgress?: (pct: number) => void;
}

export interface ByosFileEntry {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  modifiedAt: string;
  provider: StorageProviderId;
  relativePath?: string;
  webViewUrl?: string;
}

export interface StorageProvider {
  readonly id: StorageProviderId;
  readonly label: string;
  isConnected(): boolean;
  connect(options?: StorageConnectOptions): Promise<void>;
  disconnect(): Promise<void>;
  loadWorkspace(): Promise<StorageLoadResult>;
  saveWorkspace(snapshot: WorkspaceBackupSnapshot): Promise<StorageSaveResult>;
  getSyncStatus(): SyncStatus;
  listFiles?(): Promise<ByosFileEntry[]>;
  uploadFile?(file: File, options?: StorageUploadOptions): Promise<ByosFileEntry>;
  downloadFileBlob?(
    externalId: string,
    options?: { relativePath?: string }
  ): Promise<Blob>;
  deleteFile?(
    externalId: string,
    options?: { relativePath?: string }
  ): Promise<void>;
}

export class StorageAuthExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageAuthExpiredError';
  }
}

export interface ExternalProviderTokenStore {
  getOneDriveToken: () => string | null;
  setOneDriveToken: (token: string | null, accountEmail?: string | null) => void;
  getOneDriveAccountEmail: () => string | null;
  getDropboxToken: () => string | null;
  setDropboxToken: (token: string | null, accountEmail?: string | null) => void;
  getDropboxAccountEmail: () => string | null;
}

let inMemoryOneDriveToken: string | null = null;
let inMemoryOneDriveEmail: string | null = null;
let inMemoryDropboxToken: string | null = null;
let inMemoryDropboxEmail: string | null = null;

export const externalTokenStore: ExternalProviderTokenStore = {
  getOneDriveToken: () => inMemoryOneDriveToken,
  setOneDriveToken: (token, accountEmail) => {
    const clean = token?.trim() || null;
    inMemoryOneDriveToken = clean;
    if (!clean) {
      inMemoryOneDriveEmail = null;
    } else if (accountEmail !== undefined) {
      inMemoryOneDriveEmail = accountEmail?.trim() || null;
    }
  },
  getOneDriveAccountEmail: () => inMemoryOneDriveEmail,
  getDropboxToken: () => inMemoryDropboxToken,
  setDropboxToken: (token, accountEmail) => {
    const clean = token?.trim() || null;
    inMemoryDropboxToken = clean;
    if (!clean) {
      inMemoryDropboxEmail = null;
    } else if (accountEmail !== undefined) {
      inMemoryDropboxEmail = accountEmail?.trim() || null;
    }
  },
  getDropboxAccountEmail: () => inMemoryDropboxEmail,
};

export function clearAllExternalByosTokens(): void {
  inMemoryOneDriveToken = null;
  inMemoryOneDriveEmail = null;
  inMemoryDropboxToken = null;
  inMemoryDropboxEmail = null;
}

export function createGoogleDriveStorageProvider(
  fetchImpl: typeof fetch = fetch,
  workspaceId?: string
): StorageProvider {
  const workspaceFolderSlug = sanitizeWorkspaceFolderSlug(workspaceId);
  let syncStatus: SyncStatus = getValidGoogleToken() ? 'idle' : 'needs-reconnect';
  let cachedRootFolderId: string | null = null;
  let cachedWorkspaceFolderId: string | null = null;
  let cachedFileId: string | null = null;

  const ensureToken = async (forceRefresh = false): Promise<string> => {
    if (!forceRefresh) {
      const existing = getValidGoogleToken();
      if (existing) return existing;
    }
    try {
      const refreshed = await refreshGoogleDriveAccessToken(fetchImpl);
      if (syncStatus === 'needs-reconnect') {
        syncStatus = 'idle';
      }
      return refreshed.accessToken;
    } catch (err) {
      clearInMemoryGoogleToken();
      syncStatus = 'needs-reconnect';
      throw new StorageAuthExpiredError(
        err instanceof Error ? err.message : 'Google Drive session expired. Please reconnect.'
      );
    }
  };

  const withDriveTokenRetry = async <T>(
    operation: (token: string) => Promise<T>
  ): Promise<T> => {
    const hadInMemoryToken = Boolean(getValidGoogleToken());
    const token = await ensureToken(false);
    try {
      return await operation(token);
    } catch (err) {
      if (err instanceof StorageAuthExpiredError && hadInMemoryToken) {
        const freshToken = await ensureToken(true);
        return await operation(freshToken);
      }
      throw err;
    }
  };

  const findOrCreateFolderByName = async (
    token: string,
    folderName: string,
    parentId?: string
  ): Promise<string> => {
    const queryParts = [
      `name='${folderName}'`,
      `mimeType='application/vnd.google-apps.folder'`,
      `trashed=false`,
    ];
    if (parentId) {
      queryParts.push(`'${parentId}' in parents`);
    }
    const query = encodeURIComponent(queryParts.join(' and '));
    const listResp = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files?q=${query}&spaces=drive&fields=files(id,name)&pageSize=1`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (listResp.status === 401) {
      clearInMemoryGoogleToken();
      syncStatus = 'needs-reconnect';
      throw new StorageAuthExpiredError('Google Drive authorization expired.');
    }
    if (!listResp.ok) {
      throw new Error(`Google Drive folder lookup failed (${listResp.status}).`);
    }
    const listJson = (await listResp.json()) as { files?: Array<{ id?: string }> };
    const existingId = listJson.files?.[0]?.id;
    if (existingId) {
      return existingId;
    }

    const createPayload: Record<string, unknown> = {
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
    };
    if (parentId) {
      createPayload.parents = [parentId];
    }
    const createResp = await fetchImpl('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(createPayload),
    });
    if (!createResp.ok) {
      throw new Error(`Failed to create ${folderName} folder (${createResp.status}).`);
    }
    const created = (await createResp.json()) as { id: string };
    return created.id;
  };

  const subFolderIdCache = new Map<string, string>();

  const findOrCreateDriveFolder = async (token: string): Promise<string> => {
    if (!cachedRootFolderId) {
      cachedRootFolderId = await findOrCreateFolderByName(token, DRIVE_FOLDER_NAME);
    }
    if (!workspaceFolderSlug) {
      return cachedRootFolderId;
    }
    if (!cachedWorkspaceFolderId) {
      cachedWorkspaceFolderId = await findOrCreateFolderByName(
        token,
        workspaceFolderSlug,
        cachedRootFolderId
      );
    }
    return cachedWorkspaceFolderId;
  };

  const resolveNestedDriveFolder = async (
    token: string,
    dirParts: string[]
  ): Promise<string> => {
    let parentId = await findOrCreateDriveFolder(token);
    for (const part of dirParts) {
      if (!part) continue;
      const cacheKey = `${parentId}/${part}`;
      const cached = subFolderIdCache.get(cacheKey);
      if (cached) {
        parentId = cached;
      } else {
        const createdOrFound = await findOrCreateFolderByName(token, part, parentId);
        subFolderIdCache.set(cacheKey, createdOrFound);
        parentId = createdOrFound;
      }
    }
    return parentId;
  };

  const findWorkspaceFileByName = async (
    token: string,
    folderId: string,
    fileName: string,
    recordCache = true
  ): Promise<{ id: string; name: string; modifiedTime?: string } | null> => {
    const query = encodeURIComponent(
      `name='${fileName}' and '${folderId}' in parents and trashed=false`
    );
    const resp = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files?q=${query}&spaces=drive&fields=files(id,name,modifiedTime)&pageSize=1`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (resp.status === 401) {
      clearInMemoryGoogleToken();
      syncStatus = 'needs-reconnect';
      throw new StorageAuthExpiredError('Google Drive authorization expired.');
    }
    if (!resp.ok) {
      throw new Error(`Google Drive file search failed (${resp.status}).`);
    }
    const json = (await resp.json()) as {
      files?: Array<{ id?: string; name?: string; modifiedTime?: string }>;
    };
    const file = json.files?.[0];
    if (!file?.id) return null;
    if (recordCache && fileName === DRIVE_WORKSPACE_FILE_NAME) {
      cachedFileId = file.id;
    }
    return { id: file.id, name: file.name || fileName, modifiedTime: file.modifiedTime };
  };

  const findWorkspaceFile = async (
    token: string,
    folderId: string,
    includeLegacyFallback = true
  ): Promise<{ id: string; name: string; modifiedTime?: string; isLegacyRoot?: boolean } | null> => {
    const primary = await findWorkspaceFileByName(token, folderId, DRIVE_WORKSPACE_FILE_NAME, true);
    if (primary || !includeLegacyFallback) {
      return primary;
    }
    const legacySameFolder = await findWorkspaceFileByName(
      token,
      folderId,
      LEGACY_WORKSPACE_FILE_NAME,
      false
    );
    if (legacySameFolder) return legacySameFolder;

    if (workspaceFolderSlug && cachedRootFolderId && folderId !== cachedRootFolderId) {
      const legacyRootPrimary = await findWorkspaceFileByName(
        token,
        cachedRootFolderId,
        DRIVE_WORKSPACE_FILE_NAME,
        false
      );
      if (legacyRootPrimary) {
        return { ...legacyRootPrimary, isLegacyRoot: true };
      }
    }
    return null;
  };

  return {
    id: 'google-drive',
    label: 'Google Drive',
    isConnected() {
      return Boolean(getValidGoogleToken());
    },
    async connect(options?: StorageConnectOptions) {
      if (options?.accessToken) {
        setInMemoryGoogleToken(options.accessToken, 3500);
      } else if (!getValidGoogleToken()) {
        let silentlyRefreshed = false;
        try {
          await refreshGoogleDriveAccessToken(fetchImpl);
          silentlyRefreshed = true;
        } catch {
          silentlyRefreshed = false;
        }
        if (!silentlyRefreshed) {
          if (options?.confirmDriveSetup) {
            const confirmed = await options.confirmDriveSetup();
            if (!confirmed) {
              throw new Error('Google Drive connection cancelled.');
            }
          }
          await launchGoogleDriveOAuthPopup(workspaceId);
        }
      }
      await withDriveTokenRetry(async (token) => {
        const folderId = await findOrCreateDriveFolder(token);
        await findWorkspaceFile(token, folderId);
      });
      syncStatus = 'saved';
    },
    async disconnect() {
      cachedRootFolderId = null;
      cachedWorkspaceFolderId = null;
      cachedFileId = null;
      subFolderIdCache.clear();
      await disconnectGoogleDriveServerSession(fetchImpl, workspaceId);
      syncStatus = 'needs-reconnect';
    },
    async loadWorkspace(): Promise<StorageLoadResult> {
      return withDriveTokenRetry(async (token) => {
        const folderId = await findOrCreateDriveFolder(token);
        const file = await findWorkspaceFile(token, folderId);
        if (!file) {
          return { snapshot: null };
        }
        const mediaResp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
          {
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        if (mediaResp.status === 401) {
          clearInMemoryGoogleToken();
          syncStatus = 'needs-reconnect';
          throw new StorageAuthExpiredError('Google Drive authorization expired.');
        }
        if (mediaResp.status === 404) {
          return { snapshot: null };
        }
        if (!mediaResp.ok) {
          throw new Error(`Failed to download ${DRIVE_WORKSPACE_FILE_NAME} (${mediaResp.status}).`);
        }
        const snapshot = (await mediaResp.json()) as WorkspaceBackupSnapshot;
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !snapshot.workspace) {
          throw new Error(`Remote ${DRIVE_WORKSPACE_FILE_NAME} is malformed.`);
        }
        if (file.isLegacyRoot && !isLegacySnapshotCompatibleWithWorkspace(snapshot, workspaceId)) {
          return { snapshot: null };
        }
        syncStatus = 'saved';
        return {
          snapshot,
          remoteFileId: file.id,
          remoteUpdatedAt: file.modifiedTime ?? snapshot.exportedAt,
        };
      });
    },
    async saveWorkspace(snapshot: WorkspaceBackupSnapshot): Promise<StorageSaveResult> {
      syncStatus = 'syncing';
      try {
        return await withDriveTokenRetry(async (token) => {
          const folderId = await findOrCreateDriveFolder(token);
          const existingFile = cachedFileId
            ? { id: cachedFileId }
            : await findWorkspaceFile(token, folderId, false);

          const bodyJson = JSON.stringify(snapshot);
          let resp: Response;
          if (existingFile?.id) {
            resp = await fetchImpl(
              `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingFile.id)}?uploadType=media&fields=id,modifiedTime`,
              {
                method: 'PATCH',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': 'application/json',
                },
                body: bodyJson,
              }
            );
          } else {
            const boundary = 'veylo_drive_boundary_9x4';
            const metadata = JSON.stringify({
              name: DRIVE_WORKSPACE_FILE_NAME,
              parents: [folderId],
              mimeType: 'application/json',
            });
            const multipartBody =
              `--${boundary}\r\n` +
              'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
              `${metadata}\r\n` +
              `--${boundary}\r\n` +
              'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
              `${bodyJson}\r\n` +
              `--${boundary}--`;
            resp = await fetchImpl(
              'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime',
              {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${token}`,
                  'Content-Type': `multipart/related; boundary=${boundary}`,
                },
                body: multipartBody,
              }
            );
          }

          if (resp.status === 401) {
            clearInMemoryGoogleToken();
            syncStatus = 'needs-reconnect';
            throw new StorageAuthExpiredError('Google Drive authorization expired.');
          }
          if (!resp.ok) {
            syncStatus = 'error';
            throw new Error(`Google Drive sync failed (${resp.status}).`);
          }

          const savedMeta = (await resp.json()) as { id?: string; modifiedTime?: string };
          if (savedMeta.id) {
            cachedFileId = savedMeta.id;
          }
          syncStatus = 'saved';
          return {
            remoteFileId: savedMeta.id ?? existingFile?.id,
            remoteUpdatedAt: savedMeta.modifiedTime ?? new Date().toISOString(),
          };
        });
      } catch (err) {
        if (!(err instanceof StorageAuthExpiredError)) {
          syncStatus = 'error';
        }
        throw err;
      }
    },
    getSyncStatus() {
      return syncStatus;
    },
    async listFiles(): Promise<ByosFileEntry[]> {
      return withDriveTokenRetry(async (token) => {
        const folderId = await findOrCreateDriveFolder(token);
        const query = encodeURIComponent(
          `'${folderId}' in parents and name != '${DRIVE_WORKSPACE_FILE_NAME}' and name != '${LEGACY_WORKSPACE_FILE_NAME}' and mimeType != 'application/vnd.google-apps.folder' and trashed=false`
        );
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files?q=${query}&spaces=drive&fields=files(id,name,mimeType,size,modifiedTime,webViewLink)&orderBy=modifiedTime%20desc&pageSize=100`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (resp.status === 401) {
          clearInMemoryGoogleToken();
          syncStatus = 'needs-reconnect';
          throw new StorageAuthExpiredError('Google Drive authorization expired.');
        }
        if (!resp.ok) {
          throw new Error(`Google Drive file listing failed (${resp.status}).`);
        }
        const json = (await resp.json()) as {
          files?: Array<{
            id?: string;
            name?: string;
            mimeType?: string;
            size?: string | number;
            modifiedTime?: string;
            webViewLink?: string;
          }>;
        };
        return (json.files || [])
          .filter((f) => Boolean(f.id && f.name && !isWorkspaceSnapshotFilename(f.name)))
          .map((f) => ({
            id: String(f.id),
            name: String(f.name),
            mimeType: String(f.mimeType || 'application/octet-stream'),
            sizeBytes: Number(f.size) || 0,
            modifiedAt: f.modifiedTime || new Date().toISOString(),
            provider: 'google-drive' as const,
            webViewUrl: f.webViewLink,
          }));
      });
    },
    async uploadFile(file: File, options?: StorageUploadOptions): Promise<ByosFileEntry> {
      return withDriveTokenRetry(async (token) => {
        const { dirParts, targetFileName, cleanRelativePath } = parseSafeRelativePath(
          file.name,
          options?.relativePath
        );
        options?.onProgress?.(15);
        const folderId =
          dirParts.length > 0
            ? await resolveNestedDriveFolder(token, dirParts)
            : await findOrCreateDriveFolder(token);
        const mimeType = file.type || 'application/octet-stream';

        // If a deterministic attachment path already exists (retry after interrupted attempt), overwrite cleanly
        let existingTargetId: string | null = null;
        if (options?.relativePath) {
          const existing = await findWorkspaceFileByName(token, folderId, targetFileName, false);
          existingTargetId = existing?.id || null;
        }

        options?.onProgress?.(40);
        let resp: Response;
        if (existingTargetId) {
          resp = await fetchImpl(
            `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingTargetId)}?uploadType=media&fields=id,name,mimeType,size,modifiedTime,webViewLink`,
            {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': mimeType,
              },
              body: file,
            }
          );
        } else {
          const boundary = 'veylo_file_upload_7m2';
          const metadataPart =
            `--${boundary}\r\n` +
            'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
            JSON.stringify({ name: targetFileName, parents: [folderId], mimeType }) +
            '\r\n';
          const fileHeader = `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`;
          const closing = `\r\n--${boundary}--`;
          const payload = new Blob([metadataPart, fileHeader, file, closing]);

          resp = await fetchImpl(
            'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,modifiedTime,webViewLink',
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': `multipart/related; boundary=${boundary}`,
              },
              body: payload,
            }
          );
        }
        if (resp.status === 401) {
          clearInMemoryGoogleToken();
          syncStatus = 'needs-reconnect';
          throw new StorageAuthExpiredError('Google Drive authorization expired.');
        }
        if (!resp.ok) {
          throw new Error(`Google Drive file upload failed (${resp.status}).`);
        }
        const meta = (await resp.json()) as {
          id: string;
          name?: string;
          mimeType?: string;
          size?: string | number;
          modifiedTime?: string;
          webViewLink?: string;
        };
        options?.onProgress?.(100);
        return {
          id: meta.id,
          name: file.name || meta.name || targetFileName,
          mimeType: meta.mimeType || mimeType,
          sizeBytes: Number(meta.size) || file.size,
          modifiedAt: meta.modifiedTime || new Date().toISOString(),
          provider: 'google-drive',
          relativePath: options?.relativePath ? cleanRelativePath : undefined,
          webViewUrl: meta.webViewLink,
        };
      });
    },
    async downloadFileBlob(
      externalId: string,
      options?: { relativePath?: string }
    ): Promise<Blob> {
      return withDriveTokenRetry(async (token) => {
        let targetId = externalId;
        if ((!targetId || targetId.startsWith('attachments/')) && options?.relativePath) {
          const { dirParts, targetFileName } = parseSafeRelativePath('file', options.relativePath);
          const folderId = await resolveNestedDriveFolder(token, dirParts);
          const found = await findWorkspaceFileByName(token, folderId, targetFileName, false);
          if (found?.id) targetId = found.id;
        }
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(targetId)}?alt=media`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (resp.status === 401) {
          clearInMemoryGoogleToken();
          syncStatus = 'needs-reconnect';
          throw new StorageAuthExpiredError('Google Drive authorization expired.');
        }
        if (!resp.ok) {
          throw new Error(`Google Drive file download failed (${resp.status}).`);
        }
        return resp.blob();
      });
    },
    async deleteFile(
      externalId: string,
      options?: { relativePath?: string }
    ): Promise<void> {
      if ((cachedFileId && externalId === cachedFileId) || isProtectedByosPath(externalId)) {
        throw new Error('Cannot delete CRM workspace snapshot file.');
      }
      await withDriveTokenRetry(async (token) => {
        let targetId = externalId;
        if ((!targetId || targetId.startsWith('attachments/')) && options?.relativePath) {
          const { dirParts, targetFileName } = parseSafeRelativePath('file', options.relativePath);
          const folderId = await resolveNestedDriveFolder(token, dirParts);
          const found = await findWorkspaceFileByName(token, folderId, targetFileName, false);
          if (!found?.id) return;
          targetId = found.id;
        }
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(targetId)}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        if (resp.status === 401) {
          clearInMemoryGoogleToken();
          syncStatus = 'needs-reconnect';
          throw new StorageAuthExpiredError('Google Drive authorization expired.');
        }
        if (!resp.ok && resp.status !== 404) {
          throw new Error(`Google Drive file deletion failed (${resp.status}).`);
        }
      });
    },
  };
}

export function createOneDriveStorageProvider(
  fetchImpl: typeof fetch = fetch,
  workspaceId?: string
): StorageProvider {
  const workspaceFolderSlug = sanitizeWorkspaceFolderSlug(workspaceId);
  const folderPath = workspaceFolderSlug
    ? `${DRIVE_FOLDER_NAME}/${workspaceFolderSlug}`
    : DRIVE_FOLDER_NAME;
  let syncStatus: SyncStatus = externalTokenStore.getOneDriveToken()
    ? 'idle'
    : 'needs-reconnect';
  let cachedWorkspaceItemId: string | null = null;

  const requireToken = (): string => {
    const token = externalTokenStore.getOneDriveToken();
    if (!token) {
      syncStatus = 'needs-reconnect';
      throw new StorageAuthExpiredError(
        'Microsoft OneDrive access token is missing or expired. Reconnect with Files.ReadWrite.AppFolder.'
      );
    }
    return token;
  };

  const ensureOneDriveSingleFolder = async (
    token: string,
    checkUrl: string,
    parentChildrenUrl: string,
    folderName: string
  ): Promise<void> => {
    const checkResp = await fetchImpl(checkUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (checkResp.status === 401) {
      externalTokenStore.setOneDriveToken(null);
      syncStatus = 'needs-reconnect';
      throw new StorageAuthExpiredError('OneDrive authorization expired.');
    }
    if (checkResp.ok || checkResp.status !== 404) {
      return;
    }
    const createResp = await fetchImpl(parentChildrenUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: folderName,
        folder: {},
        '@microsoft.graph.conflictBehavior': 'fail',
      }),
    });
    if (createResp.status === 401) {
      externalTokenStore.setOneDriveToken(null);
      syncStatus = 'needs-reconnect';
      throw new StorageAuthExpiredError('OneDrive authorization expired.');
    }
  };

  const ensuredSubDirs = new Set<string>();

  const ensureOneDriveFolder = async (token: string): Promise<void> => {
    await ensureOneDriveSingleFolder(
      token,
      `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${DRIVE_FOLDER_NAME}`,
      'https://graph.microsoft.com/v1.0/me/drive/special/approot/children',
      DRIVE_FOLDER_NAME
    );
    if (workspaceFolderSlug) {
      await ensureOneDriveSingleFolder(
        token,
        `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${folderPath}`,
        `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${DRIVE_FOLDER_NAME}:/children`,
        workspaceFolderSlug
      );
    }
  };

  const ensureOneDriveRelativeDirs = async (
    token: string,
    dirParts: string[]
  ): Promise<void> => {
    await ensureOneDriveFolder(token);
    let currentPath = folderPath;
    for (const part of dirParts) {
      if (!part) continue;
      const nextPath = `${currentPath}/${part}`;
      if (!ensuredSubDirs.has(nextPath)) {
        await ensureOneDriveSingleFolder(
          token,
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${nextPath}`,
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${currentPath}:/children`,
          part
        );
        ensuredSubDirs.add(nextPath);
      }
      currentPath = nextPath;
    }
  };

  return {
    id: 'onedrive',
    label: 'Microsoft OneDrive',
    isConnected() {
      return Boolean(externalTokenStore.getOneDriveToken());
    },
    async connect(options?: StorageConnectOptions) {
      if (options?.accessToken) {
        externalTokenStore.setOneDriveToken(options.accessToken);
        const token = requireToken();
        await ensureOneDriveFolder(token);
        syncStatus = 'saved';
        return;
      }
      throw new Error(
        'Microsoft OneDrive is no longer supported as a BYOS storage provider. Please connect Google Drive, Dropbox, or a Local Folder in Settings. Microsoft Sign-in, Outlook Email, and Microsoft Calendar remain supported.'
      );
    },
    async disconnect() {
      cachedWorkspaceItemId = null;
      externalTokenStore.setOneDriveToken(null, null);
      if (typeof window !== 'undefined') {
        const authHeaders = await getAuthRequestHeaders(
          workspaceId ? { 'X-Workspace-Id': workspaceId } : {}
        ).catch((): Record<string, string> => ({}));
        if (authHeaders.Authorization || authHeaders.authorization) {
          await fetchImpl('/api/byos/onedrive/disconnect', {
            method: 'POST',
            headers: {
              ...authHeaders,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(workspaceId ? { workspaceId } : {}),
          }).catch(() => undefined);
        }
      }
      syncStatus = 'needs-reconnect';
    },
    async loadWorkspace(): Promise<StorageLoadResult> {
      const token = requireToken();
      const candidatePaths: Array<{ path: string; isLegacy: boolean }> = [
        { path: `${folderPath}/${DRIVE_WORKSPACE_FILE_NAME}`, isLegacy: false },
        { path: `${folderPath}/${LEGACY_WORKSPACE_FILE_NAME}`, isLegacy: false },
        ...(workspaceFolderSlug
          ? [{ path: `${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}`, isLegacy: true }]
          : []),
        ...(workspaceFolderSlug
          ? [{ path: `${DRIVE_FOLDER_NAME}/${LEGACY_WORKSPACE_FILE_NAME}`, isLegacy: true }]
          : []),
        { path: DRIVE_WORKSPACE_FILE_NAME, isLegacy: true },
        { path: LEGACY_WORKSPACE_FILE_NAME, isLegacy: true },
      ];
      let resp: Response | null = null;
      let matchedLegacy = false;
      for (const candidate of candidatePaths) {
        const attempt = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${candidate.path}:/content`,
          {
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        if (attempt.status === 401) {
          externalTokenStore.setOneDriveToken(null);
          syncStatus = 'needs-reconnect';
          throw new StorageAuthExpiredError('OneDrive authorization expired.');
        }
        if (attempt.status === 404) {
          resp = attempt;
          continue;
        }
        resp = attempt;
        matchedLegacy = candidate.isLegacy;
        break;
      }
      if (!resp || resp.status === 404) {
        return { snapshot: null };
      }
      if (!resp.ok) {
        throw new Error(`OneDrive load failed (${resp.status}).`);
      }
      const snapshot = (await resp.json()) as WorkspaceBackupSnapshot;
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !snapshot.workspace) {
        throw new Error(`Remote ${DRIVE_WORKSPACE_FILE_NAME} on OneDrive is malformed.`);
      }
      if (matchedLegacy && !isLegacySnapshotCompatibleWithWorkspace(snapshot, workspaceId)) {
        return { snapshot: null };
      }
      syncStatus = 'saved';
      return {
        snapshot,
        remoteUpdatedAt: snapshot.exportedAt,
      };
    },
    async saveWorkspace(snapshot: WorkspaceBackupSnapshot): Promise<StorageSaveResult> {
      syncStatus = 'syncing';
      try {
        const token = requireToken();
        if (workspaceFolderSlug) {
          await ensureOneDriveFolder(token);
        }
        const resp = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${folderPath}/${DRIVE_WORKSPACE_FILE_NAME}:/content`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(snapshot),
          }
        );
        if (resp.status === 401) {
          externalTokenStore.setOneDriveToken(null);
          syncStatus = 'needs-reconnect';
          throw new StorageAuthExpiredError('OneDrive authorization expired.');
        }
        if (!resp.ok) {
          syncStatus = 'error';
          throw new Error(`OneDrive sync failed (${resp.status}).`);
        }
        const meta = (await resp.json()) as { id?: string; lastModifiedDateTime?: string };
        if (meta.id) {
          cachedWorkspaceItemId = meta.id;
        }
        syncStatus = 'saved';
        return {
          remoteFileId: meta.id,
          remoteUpdatedAt: meta.lastModifiedDateTime ?? new Date().toISOString(),
        };
      } catch (err) {
        if (!(err instanceof StorageAuthExpiredError)) syncStatus = 'error';
        throw err;
      }
    },
    getSyncStatus() {
      return syncStatus;
    },
    async listFiles(): Promise<ByosFileEntry[]> {
      const token = requireToken();
      const resp = await fetchImpl(
        `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${folderPath}:/children?$top=100`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (resp.status === 404) return [];
      if (resp.status === 401) {
        externalTokenStore.setOneDriveToken(null);
        syncStatus = 'needs-reconnect';
        throw new StorageAuthExpiredError('OneDrive authorization expired.');
      }
      if (!resp.ok) {
        throw new Error(`OneDrive file listing failed (${resp.status}).`);
      }
      const json = (await resp.json()) as {
        value?: Array<{
          id?: string;
          name?: string;
          size?: number;
          lastModifiedDateTime?: string;
          webUrl?: string;
          file?: { mimeType?: string };
          folder?: unknown;
        }>;
      };
      return (json.value || [])
        .filter((f) => Boolean(f.id && f.name && !f.folder && !isWorkspaceSnapshotFilename(f.name)))
        .map((f) => ({
          id: String(f.id),
          name: String(f.name),
          mimeType: f.file?.mimeType || 'application/octet-stream',
          sizeBytes: Number(f.size) || 0,
          modifiedAt: f.lastModifiedDateTime || new Date().toISOString(),
          provider: 'onedrive' as const,
          webViewUrl: f.webUrl,
        }));
    },
    async uploadFile(file: File, options?: StorageUploadOptions): Promise<ByosFileEntry> {
      const token = requireToken();
      const { dirParts, targetFileName, cleanRelativePath } = parseSafeRelativePath(
        file.name,
        options?.relativePath
      );
      options?.onProgress?.(15);
      if (dirParts.length > 0) {
        await ensureOneDriveRelativeDirs(token, dirParts);
      } else if (workspaceFolderSlug) {
        await ensureOneDriveFolder(token);
      }
      const mimeType = file.type || 'application/octet-stream';
      const encodedRel = cleanRelativePath
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      options?.onProgress?.(40);
      const resp = await fetchImpl(
        `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${folderPath}/${encodedRel}:/content`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': mimeType,
          },
          body: file,
        }
      );
      if (resp.status === 401) {
        externalTokenStore.setOneDriveToken(null);
        syncStatus = 'needs-reconnect';
        throw new StorageAuthExpiredError('OneDrive authorization expired.');
      }
      if (!resp.ok) {
        throw new Error(`OneDrive file upload failed (${resp.status}).`);
      }
      const meta = (await resp.json()) as {
        id: string;
        name?: string;
        size?: number;
        lastModifiedDateTime?: string;
        webUrl?: string;
        file?: { mimeType?: string };
      };
      options?.onProgress?.(100);
      return {
        id: meta.id,
        name: file.name || meta.name || targetFileName,
        mimeType: meta.file?.mimeType || mimeType,
        sizeBytes: Number(meta.size) || file.size,
        modifiedAt: meta.lastModifiedDateTime || new Date().toISOString(),
        provider: 'onedrive',
        relativePath: options?.relativePath ? cleanRelativePath : undefined,
        webViewUrl: meta.webUrl,
      };
    },
    async downloadFileBlob(
      externalId: string,
      options?: { relativePath?: string }
    ): Promise<Blob> {
      const token = requireToken();
      let url = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(externalId)}/content`;
      if ((!externalId || externalId.startsWith('attachments/')) && options?.relativePath) {
        const cleanRel = options.relativePath.replace(/^\/+/, '');
        url = `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${folderPath}/${cleanRel
          .split('/')
          .map(encodeURIComponent)
          .join('/')}:/content`;
      }
      const resp = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.status === 401) {
        externalTokenStore.setOneDriveToken(null);
        syncStatus = 'needs-reconnect';
        throw new StorageAuthExpiredError('OneDrive authorization expired.');
      }
      if (!resp.ok) {
        throw new Error(`OneDrive file download failed (${resp.status}).`);
      }
      return resp.blob();
    },
    async deleteFile(
      externalId: string,
      options?: { relativePath?: string }
    ): Promise<void> {
      if ((cachedWorkspaceItemId && externalId === cachedWorkspaceItemId) || isProtectedByosPath(externalId)) {
        throw new Error('Cannot delete CRM workspace snapshot file.');
      }
      const token = requireToken();
      let url = `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(externalId)}`;
      if ((!externalId || externalId.startsWith('attachments/')) && options?.relativePath) {
        const cleanRel = options.relativePath.replace(/^\/+/, '');
        url = `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${folderPath}/${cleanRel
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`;
      }
      const resp = await fetchImpl(url, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.status === 401) {
        externalTokenStore.setOneDriveToken(null);
        syncStatus = 'needs-reconnect';
        throw new StorageAuthExpiredError('OneDrive authorization expired.');
      }
      if (!resp.ok && resp.status !== 404) {
        throw new Error(`OneDrive file deletion failed (${resp.status}).`);
      }
    },
  };
}

export function createDropboxStorageProvider(
  fetchImpl: typeof fetch = fetch,
  workspaceId?: string
): StorageProvider {
  const workspaceFolderSlug = sanitizeWorkspaceFolderSlug(workspaceId);
  const folderPath = workspaceFolderSlug
    ? `/${DRIVE_FOLDER_NAME}/${workspaceFolderSlug}`
    : `/${DRIVE_FOLDER_NAME}`;
  let syncStatus: SyncStatus = externalTokenStore.getDropboxToken()
    ? 'idle'
    : 'needs-reconnect';

  const requireToken = (): string => {
    const token = externalTokenStore.getDropboxToken();
    if (!token) {
      syncStatus = 'needs-reconnect';
      throw new StorageAuthExpiredError(
        'Dropbox App Folder token is missing or expired. Please reconnect.'
      );
    }
    return token;
  };

  const ensureDropboxFolder = async (token: string): Promise<void> => {
    const resp = await fetchImpl('https://api.dropboxapi.com/2/files/create_folder_v2', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ path: folderPath, autorename: false }),
    });
    if (resp.status === 401) {
      externalTokenStore.setDropboxToken(null);
      syncStatus = 'needs-reconnect';
      throw new StorageAuthExpiredError('Dropbox authorization expired.');
    }
    // 409 means folder already exists (path/conflict/folder); treat as ready
  };

  return {
    id: 'dropbox',
    label: 'Dropbox',
    isConnected() {
      return Boolean(externalTokenStore.getDropboxToken());
    },
    async connect(options?: StorageConnectOptions) {
      if (options?.accessToken) {
        externalTokenStore.setDropboxToken(options.accessToken);
      } else if (!externalTokenStore.getDropboxToken()) {
        const result = await launchOAuthPopup('dropbox', workspaceId ? { workspaceId } : {});
        externalTokenStore.setDropboxToken(result.accessToken, result.accountEmail);
      }
      const token = requireToken();
      await ensureDropboxFolder(token);
      syncStatus = 'saved';
    },
    async disconnect() {
      externalTokenStore.setDropboxToken(null, null);
      if (typeof window !== 'undefined') {
        const authHeaders = await getAuthRequestHeaders(
          workspaceId ? { 'X-Workspace-Id': workspaceId } : {}
        ).catch((): Record<string, string> => ({}));
        if (authHeaders.Authorization || authHeaders.authorization) {
          await fetchImpl('/api/byos/dropbox/disconnect', {
            method: 'POST',
            headers: {
              ...authHeaders,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(workspaceId ? { workspaceId } : {}),
          }).catch(() => undefined);
        }
      }
      syncStatus = 'needs-reconnect';
    },
    async loadWorkspace(): Promise<StorageLoadResult> {
      const token = requireToken();
      const candidatePaths: Array<{ path: string; isLegacy: boolean }> = [
        { path: `${folderPath}/${DRIVE_WORKSPACE_FILE_NAME}`, isLegacy: false },
        { path: `${folderPath}/${LEGACY_WORKSPACE_FILE_NAME}`, isLegacy: false },
        ...(workspaceFolderSlug
          ? [{ path: `/${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}`, isLegacy: true }]
          : []),
        ...(workspaceFolderSlug
          ? [{ path: `/${DRIVE_FOLDER_NAME}/${LEGACY_WORKSPACE_FILE_NAME}`, isLegacy: true }]
          : []),
        { path: `/${DRIVE_WORKSPACE_FILE_NAME}`, isLegacy: true },
        { path: `/${LEGACY_WORKSPACE_FILE_NAME}`, isLegacy: true },
      ];
      let resp: Response | null = null;
      let matchedLegacy = false;
      for (const candidate of candidatePaths) {
        const attempt = await fetchImpl('https://content.dropboxapi.com/2/files/download', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Dropbox-API-Arg': JSON.stringify({ path: candidate.path }),
          },
        });
        if (attempt.status === 401) {
          externalTokenStore.setDropboxToken(null);
          syncStatus = 'needs-reconnect';
          throw new StorageAuthExpiredError('Dropbox authorization expired.');
        }
        if (attempt.status === 409) {
          const errBody = await attempt.text().catch(() => '');
          if (!errBody || errBody.includes('not_found')) {
            resp = attempt;
            continue;
          }
          throw new Error(`Dropbox load failed (409: ${errBody.slice(0, 120)}).`);
        }
        resp = attempt;
        matchedLegacy = candidate.isLegacy;
        break;
      }
      if (!resp || resp.status === 409) {
        return { snapshot: null };
      }
      if (!resp.ok) {
        throw new Error(`Dropbox load failed (${resp.status}).`);
      }
      const snapshot = (await resp.json()) as WorkspaceBackupSnapshot;
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !snapshot.workspace) {
        throw new Error(`Remote ${DRIVE_WORKSPACE_FILE_NAME} on Dropbox is malformed.`);
      }
      if (matchedLegacy && !isLegacySnapshotCompatibleWithWorkspace(snapshot, workspaceId)) {
        return { snapshot: null };
      }
      syncStatus = 'saved';
      return {
        snapshot,
        remoteUpdatedAt: snapshot.exportedAt,
      };
    },
    async saveWorkspace(snapshot: WorkspaceBackupSnapshot): Promise<StorageSaveResult> {
      syncStatus = 'syncing';
      try {
        const token = requireToken();
        if (workspaceFolderSlug) {
          await ensureDropboxFolder(token);
        }
        const resp = await fetchImpl('https://content.dropboxapi.com/2/files/upload', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Dropbox-API-Arg': JSON.stringify({
              path: `${folderPath}/${DRIVE_WORKSPACE_FILE_NAME}`,
              mode: 'overwrite',
              mute: true,
            }),
            'Content-Type': 'application/octet-stream',
          },
          body: JSON.stringify(snapshot),
        });
        if (resp.status === 401) {
          externalTokenStore.setDropboxToken(null);
          syncStatus = 'needs-reconnect';
          throw new StorageAuthExpiredError('Dropbox authorization expired.');
        }
        if (!resp.ok) {
          syncStatus = 'error';
          throw new Error(`Dropbox sync failed (${resp.status}).`);
        }
        const meta = (await resp.json()) as { id?: string; server_modified?: string };
        syncStatus = 'saved';
        return {
          remoteFileId: meta.id,
          remoteUpdatedAt: meta.server_modified ?? new Date().toISOString(),
        };
      } catch (err) {
        if (!(err instanceof StorageAuthExpiredError)) syncStatus = 'error';
        throw err;
      }
    },
    getSyncStatus() {
      return syncStatus;
    },
    async listFiles(): Promise<ByosFileEntry[]> {
      const token = requireToken();
      const resp = await fetchImpl('https://api.dropboxapi.com/2/files/list_folder', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: folderPath, recursive: false }),
      });
      if (resp.status === 409) {
        return [];
      }
      if (resp.status === 401) {
        externalTokenStore.setDropboxToken(null);
        syncStatus = 'needs-reconnect';
        throw new StorageAuthExpiredError('Dropbox authorization expired.');
      }
      if (!resp.ok) {
        throw new Error(`Dropbox file listing failed (${resp.status}).`);
      }
      const json = (await resp.json()) as {
        entries?: Array<{
          '.tag'?: string;
          id?: string;
          name?: string;
          path_lower?: string;
          path_display?: string;
          size?: number;
          server_modified?: string;
        }>;
      };
      return (json.entries || [])
        .filter((e) => e['.tag'] === 'file' && e.name && !isWorkspaceSnapshotFilename(e.name))
        .map((e) => ({
          id: e.path_display || e.path_lower || `${folderPath}/${e.name}`,
          name: String(e.name),
          mimeType: 'application/octet-stream',
          sizeBytes: Number(e.size) || 0,
          modifiedAt: e.server_modified || new Date().toISOString(),
          provider: 'dropbox' as const,
        }));
    },
    async uploadFile(file: File, options?: StorageUploadOptions): Promise<ByosFileEntry> {
      const token = requireToken();
      const { targetFileName, cleanRelativePath } = parseSafeRelativePath(
        file.name,
        options?.relativePath
      );
      options?.onProgress?.(15);
      if (workspaceFolderSlug) {
        await ensureDropboxFolder(token);
      }
      const isDeterministicAttachment = Boolean(options?.relativePath);
      const targetPath = `${folderPath}/${cleanRelativePath}`;
      options?.onProgress?.(40);
      const resp = await fetchImpl('https://content.dropboxapi.com/2/files/upload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Dropbox-API-Arg': JSON.stringify(
            isDeterministicAttachment
              ? {
                  path: targetPath,
                  mode: 'overwrite',
                  mute: true,
                }
              : {
                  path: targetPath,
                  mode: 'add',
                  autorename: true,
                  mute: true,
                }
          ),
          'Content-Type': 'application/octet-stream',
        },
        body: file,
      });
      if (resp.status === 401) {
        externalTokenStore.setDropboxToken(null);
        syncStatus = 'needs-reconnect';
        throw new StorageAuthExpiredError('Dropbox authorization expired.');
      }
      if (!resp.ok) {
        throw new Error(`Dropbox file upload failed (${resp.status}).`);
      }
      const meta = (await resp.json()) as {
        name?: string;
        path_display?: string;
        path_lower?: string;
        size?: number;
        server_modified?: string;
      };
      options?.onProgress?.(100);
      return {
        id: meta.path_display || meta.path_lower || targetPath,
        name: file.name || meta.name || targetFileName,
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: Number(meta.size) || file.size,
        modifiedAt: meta.server_modified || new Date().toISOString(),
        provider: 'dropbox',
        relativePath: options?.relativePath ? cleanRelativePath : undefined,
      };
    },
    async downloadFileBlob(
      externalId: string,
      options?: { relativePath?: string }
    ): Promise<Blob> {
      const token = requireToken();
      const targetPath =
        externalId && externalId.startsWith('/')
          ? externalId
          : `${folderPath}/${(options?.relativePath || externalId).replace(/^\/+/, '')}`;
      const resp = await fetchImpl('https://content.dropboxapi.com/2/files/download', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Dropbox-API-Arg': JSON.stringify({ path: targetPath }),
        },
      });
      if (resp.status === 401) {
        externalTokenStore.setDropboxToken(null);
        syncStatus = 'needs-reconnect';
        throw new StorageAuthExpiredError('Dropbox authorization expired.');
      }
      if (!resp.ok) {
        throw new Error(`Dropbox file download failed (${resp.status}).`);
      }
      return resp.blob();
    },
    async deleteFile(
      externalId: string,
      options?: { relativePath?: string }
    ): Promise<void> {
      const candidatePath =
        externalId && externalId.startsWith('/')
          ? externalId
          : `${folderPath}/${(options?.relativePath || externalId).replace(/^\/+/, '')}`;
      const normalizedRel = candidatePath.replace(new RegExp(`^${folderPath}/?`), '');
      const protectedPaths = new Set([
        `${folderPath}/${DRIVE_WORKSPACE_FILE_NAME}`,
        `${folderPath}/${LEGACY_WORKSPACE_FILE_NAME}`,
        `/${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}`,
        `/${DRIVE_FOLDER_NAME}/${LEGACY_WORKSPACE_FILE_NAME}`,
        `/${DRIVE_WORKSPACE_FILE_NAME}`,
        `/${LEGACY_WORKSPACE_FILE_NAME}`,
      ]);
      if (protectedPaths.has(externalId) || protectedPaths.has(candidatePath) || isProtectedByosPath(normalizedRel)) {
        throw new Error('Cannot delete CRM workspace snapshot file.');
      }
      const token = requireToken();
      const resp = await fetchImpl('https://api.dropboxapi.com/2/files/delete_v2', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: candidatePath }),
      });
      if (resp.status === 401) {
        externalTokenStore.setDropboxToken(null);
        syncStatus = 'needs-reconnect';
        throw new StorageAuthExpiredError('Dropbox authorization expired.');
      }
      if (!resp.ok && resp.status !== 409) {
        throw new Error(`Dropbox file deletion failed (${resp.status}).`);
      }
    },
  };
}

interface DirectoryPickerWindow extends Window {
  showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandle>;
}

interface LocalFolderSessionState {
  rootHandle: FileSystemDirectoryHandle | null;
  dataFolderHandle: FileSystemDirectoryHandle | null;
  workspaceFolderHandle: FileSystemDirectoryHandle | null;
  explicitlyConnected: boolean;
}

const localFolderSessions = new Map<string, LocalFolderSessionState>();

function getLocalFolderSessionKey(workspaceId?: string): string {
  return sanitizeWorkspaceFolderSlug(workspaceId) || '__default__';
}

function getOrCreateLocalFolderSession(sessionKey: string): LocalFolderSessionState {
  let session = localFolderSessions.get(sessionKey);
  if (!session) {
    session = {
      rootHandle: null,
      dataFolderHandle: null,
      workspaceFolderHandle: null,
      explicitlyConnected: false,
    };
    localFolderSessions.set(sessionKey, session);
  }
  return session;
}

export function clearAllLocalFolderHandles(): void {
  localFolderSessions.clear();
}

export async function hydrateLocalFolderHandleConnection(
  workspaceId?: string
): Promise<{
  connected: boolean;
  permissionState: PermissionState | 'missing';
  folderName?: string;
}> {
  const sessionKey = getLocalFolderSessionKey(workspaceId);
  const existing = localFolderSessions.get(sessionKey);
  if (existing?.workspaceFolderHandle || existing?.dataFolderHandle || existing?.rootHandle) {
    return {
      connected: true,
      permissionState: 'granted',
      folderName: existing.rootHandle?.name,
    };
  }
  const persisted = await loadLocalDirectoryHandle(sessionKey);
  if (!persisted) {
    return { connected: false, permissionState: 'missing' };
  }
  const permCapable = persisted as FileSystemDirectoryHandle & {
    queryPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  };
  let permState: PermissionState = 'granted';
  if (permCapable.queryPermission) {
    try {
      permState = await permCapable.queryPermission({ mode: 'readwrite' });
    } catch {
      permState = 'prompt';
    }
  }
  if (permState !== 'granted') {
    return {
      connected: false,
      permissionState: permState,
      folderName: persisted.name,
    };
  }
  const session = getOrCreateLocalFolderSession(sessionKey);
  session.rootHandle = persisted;
  session.explicitlyConnected = true;
  return {
    connected: true,
    permissionState: 'granted',
    folderName: persisted.name,
  };
}

export async function requestLocalFolderPermission(workspaceId?: string): Promise<boolean> {
  const sessionKey = getLocalFolderSessionKey(workspaceId);
  const session = localFolderSessions.get(sessionKey);
  const handle = session?.rootHandle || (await loadLocalDirectoryHandle(sessionKey));
  if (!handle) return false;
  const permCapable = handle as FileSystemDirectoryHandle & {
    requestPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
  };
  let granted = true;
  if (permCapable.requestPermission) {
    try {
      const state = await permCapable.requestPermission({ mode: 'readwrite' });
      granted = state === 'granted';
    } catch {
      granted = false;
    }
  }
  if (granted) {
    const nextSession = getOrCreateLocalFolderSession(sessionKey);
    nextSession.rootHandle = handle;
    nextSession.explicitlyConnected = true;
  }
  return granted;
}

async function resolveLocalSubDirectory(
  baseDir: FileSystemDirectoryHandle,
  dirParts: string[],
  createDirs: boolean
): Promise<FileSystemDirectoryHandle> {
  let current = baseDir;
  for (const part of dirParts) {
    if (!part) continue;
    current = await current.getDirectoryHandle(part, { create: createDirs });
  }
  return current;
}

async function ensureLocalDataFolderHandle(
  sessionKey: string,
  workspaceFolderSlug: string | null
): Promise<FileSystemDirectoryHandle | null> {
  const session = getOrCreateLocalFolderSession(sessionKey);
  if (!session.rootHandle) {
    const hydrated = await hydrateLocalFolderHandleConnection(
      workspaceFolderSlug ? workspaceFolderSlug.replace(/^ws_/, '') : undefined
    );
    if (!hydrated.connected) return null;
  }
  if (!session.dataFolderHandle) {
    if (!session.rootHandle) return null;
    session.dataFolderHandle = await session.rootHandle.getDirectoryHandle(DRIVE_FOLDER_NAME, {
      create: true,
    });
  }
  if (!workspaceFolderSlug) {
    return session.dataFolderHandle;
  }
  if (!session.workspaceFolderHandle && session.dataFolderHandle) {
    session.workspaceFolderHandle = await session.dataFolderHandle.getDirectoryHandle(
      workspaceFolderSlug,
      { create: true }
    );
  }
  return session.workspaceFolderHandle || session.dataFolderHandle;
}

export function createLocalFolderStorageProvider(workspaceId?: string): StorageProvider {
  const workspaceFolderSlug = sanitizeWorkspaceFolderSlug(workspaceId);
  const sessionKey = getLocalFolderSessionKey(workspaceId);
  const initialSession = localFolderSessions.get(sessionKey);
  let syncStatus: SyncStatus =
    initialSession &&
    (initialSession.explicitlyConnected ||
      initialSession.workspaceFolderHandle ||
      initialSession.dataFolderHandle ||
      initialSession.rootHandle)
      ? 'saved'
      : 'idle';

  return {
    id: 'local-folder',
    label: 'Local / Synced Folder',
    isConnected() {
      const session = localFolderSessions.get(sessionKey);
      return Boolean(
        session &&
          (session.workspaceFolderHandle ||
            session.dataFolderHandle ||
            session.rootHandle ||
            session.explicitlyConnected)
      );
    },
    async connect() {
      if (typeof window === 'undefined') return;
      const session = getOrCreateLocalFolderSession(sessionKey);
      const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
      if (!picker) {
        session.explicitlyConnected = true;
        syncStatus = 'saved';
        return;
      }
      const rootHandle = await picker({ mode: 'readwrite' });
      const dataFolderHandle = await rootHandle.getDirectoryHandle(DRIVE_FOLDER_NAME, {
        create: true,
      });
      const workspaceFolderHandle = workspaceFolderSlug
        ? await dataFolderHandle.getDirectoryHandle(workspaceFolderSlug, { create: true })
        : null;
      session.rootHandle = rootHandle;
      session.dataFolderHandle = dataFolderHandle;
      session.workspaceFolderHandle = workspaceFolderHandle;
      session.explicitlyConnected = true;
      await saveLocalDirectoryHandle(sessionKey, rootHandle);
      syncStatus = 'saved';
    },
    async disconnect() {
      localFolderSessions.delete(sessionKey);
      await clearLocalDirectoryHandle(sessionKey);
      syncStatus = 'idle';
    },
    async loadWorkspace(): Promise<StorageLoadResult> {
      const session = getOrCreateLocalFolderSession(sessionKey);
      if (!session.rootHandle) {
        const persistedHandle = await loadLocalDirectoryHandle(sessionKey);
        if (persistedHandle) {
          session.rootHandle = persistedHandle;
          session.explicitlyConnected = true;
        }
      }
      const dataFolder = await ensureLocalDataFolderHandle(sessionKey, workspaceFolderSlug);
      if (!dataFolder && !session?.rootHandle) {
        return { snapshot: null };
      }
      const rootDataFolder = session?.dataFolderHandle ?? null;
      const rootHandle = session?.rootHandle ?? null;
      const candidates: Array<{
        dir: FileSystemDirectoryHandle | null;
        name: string;
        isLegacy: boolean;
      }> = [
        { dir: dataFolder, name: DRIVE_WORKSPACE_FILE_NAME, isLegacy: false },
        { dir: dataFolder, name: LEGACY_WORKSPACE_FILE_NAME, isLegacy: false },
        ...(workspaceFolderSlug && rootDataFolder && rootDataFolder !== dataFolder
          ? [
              { dir: rootDataFolder, name: DRIVE_WORKSPACE_FILE_NAME, isLegacy: true },
              { dir: rootDataFolder, name: LEGACY_WORKSPACE_FILE_NAME, isLegacy: true },
            ]
          : []),
        { dir: rootHandle, name: DRIVE_WORKSPACE_FILE_NAME, isLegacy: true },
        { dir: rootHandle, name: LEGACY_WORKSPACE_FILE_NAME, isLegacy: true },
      ];
      for (const candidate of candidates) {
        if (!candidate.dir) continue;
        let fileHandle: FileSystemFileHandle;
        try {
          fileHandle = await candidate.dir.getFileHandle(candidate.name);
        } catch (err) {
          const errName = (err as { name?: string } | null)?.name;
          if (errName === 'NotFoundError') {
            continue;
          }
          throw err;
        }
        const file = await fileHandle.getFile();
        const text = await file.text();
        const snapshot = JSON.parse(text) as WorkspaceBackupSnapshot;
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !snapshot.workspace) {
          throw new Error(`Local ${candidate.name} is malformed.`);
        }
        if (candidate.isLegacy && !isLegacySnapshotCompatibleWithWorkspace(snapshot, workspaceId)) {
          continue;
        }
        syncStatus = 'saved';
        return {
          snapshot,
          remoteUpdatedAt: new Date(file.lastModified).toISOString(),
        };
      }
      return { snapshot: null };
    },
    async saveWorkspace(snapshot: WorkspaceBackupSnapshot): Promise<StorageSaveResult> {
      syncStatus = 'syncing';
      const dataFolder = await ensureLocalDataFolderHandle(sessionKey, workspaceFolderSlug);
      if (dataFolder) {
        try {
          const fileHandle = await dataFolder.getFileHandle(DRIVE_WORKSPACE_FILE_NAME, {
            create: true,
          });
          const writable = await fileHandle.createWritable();
          await writable.write(JSON.stringify(snapshot, null, 2));
          await writable.close();
          syncStatus = 'saved';
          return { remoteUpdatedAt: new Date().toISOString() };
        } catch (err) {
          syncStatus = 'error';
          throw err;
        }
      }
      syncStatus = 'saved';
      return { remoteUpdatedAt: new Date().toISOString() };
    },
    getSyncStatus() {
      return syncStatus;
    },
    async listFiles(): Promise<ByosFileEntry[]> {
      const dataFolder = await ensureLocalDataFolderHandle(sessionKey, workspaceFolderSlug);
      if (!dataFolder) return [];
      const entries: ByosFileEntry[] = [];
      const walk = async (dir: FileSystemDirectoryHandle, relPrefix: string) => {
        const iterableHandle = dir as FileSystemDirectoryHandle & {
          values?: () => AsyncIterableIterator<FileSystemHandle>;
        };
        if (!iterableHandle.values) return;
        for await (const handle of iterableHandle.values()) {
          const relPath = relPrefix ? `${relPrefix}/${handle.name}` : handle.name;
          if (handle.kind === 'directory') {
            if (handle.name === 'collections' || handle.name === '_journal' || handle.name === 'meta') {
              continue;
            }
            await walk(handle as FileSystemDirectoryHandle, relPath);
          } else if (handle.kind === 'file' && !isProtectedByosPath(relPath)) {
            const fileHandle = handle as FileSystemFileHandle;
            const file = await fileHandle.getFile();
            entries.push({
              id: relPath,
              name: handle.name,
              mimeType: file.type || 'application/octet-stream',
              sizeBytes: file.size,
              modifiedAt: new Date(file.lastModified).toISOString(),
              provider: 'local-folder',
              relativePath: relPath,
            });
          }
        }
      };
      await walk(dataFolder, '');
      return entries.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
    },
    async uploadFile(file: File, options?: StorageUploadOptions): Promise<ByosFileEntry> {
      const dataFolder = await ensureLocalDataFolderHandle(sessionKey, workspaceFolderSlug);
      if (!dataFolder) {
        throw new Error('Select a local folder first.');
      }
      const { dirParts, targetFileName, cleanRelativePath } = parseSafeRelativePath(
        file.name,
        options?.relativePath
      );
      options?.onProgress?.(20);
      const targetDir = await resolveLocalSubDirectory(dataFolder, dirParts, true);
      const fileHandle = await targetDir.getFileHandle(targetFileName, { create: true });
      const writable = await fileHandle.createWritable();
      options?.onProgress?.(45);
      const fileStream =
        typeof file.stream === 'function' ? file.stream() : null;
      if (
        fileStream &&
        typeof fileStream.pipeTo === 'function' &&
        typeof WritableStream !== 'undefined' &&
        writable instanceof WritableStream
      ) {
        await fileStream.pipeTo(writable);
      } else {
        await writable.write(await file.arrayBuffer());
        await writable.close();
      }
      options?.onProgress?.(100);
      return {
        id: cleanRelativePath,
        name: file.name || targetFileName,
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
        modifiedAt: new Date().toISOString(),
        provider: 'local-folder',
        relativePath: options?.relativePath ? cleanRelativePath : undefined,
      };
    },
    async downloadFileBlob(
      externalId: string,
      options?: { relativePath?: string }
    ): Promise<Blob> {
      const dataFolder = await ensureLocalDataFolderHandle(sessionKey, workspaceFolderSlug);
      if (!dataFolder) {
        throw new Error('Local folder is not connected.');
      }
      const targetPath = options?.relativePath || externalId;
      const { dirParts, targetFileName } = parseSafeRelativePath(targetPath, targetPath);
      const targetDir = await resolveLocalSubDirectory(dataFolder, dirParts, false);
      const fileHandle = await targetDir.getFileHandle(targetFileName);
      const file = await fileHandle.getFile();
      return file;
    },
    async deleteFile(
      externalId: string,
      options?: { relativePath?: string }
    ): Promise<void> {
      const targetPath = options?.relativePath || externalId;
      if (isProtectedByosPath(targetPath) || isProtectedByosPath(externalId)) {
        throw new Error('Cannot delete CRM workspace snapshot file.');
      }
      const dataFolder = await ensureLocalDataFolderHandle(sessionKey, workspaceFolderSlug);
      if (!dataFolder) return;
      try {
        const { dirParts, targetFileName } = parseSafeRelativePath(targetPath, targetPath);
        const targetDir = await resolveLocalSubDirectory(dataFolder, dirParts, false);
        const removable = targetDir as FileSystemDirectoryHandle & {
          removeEntry?: (name: string) => Promise<void>;
        };
        await removable.removeEntry?.(targetFileName);
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        if (name === 'NotFoundError') return;
        throw err;
      }
    },
  };
}

export function createUnconfiguredStorageProvider(): StorageProvider {
  return {
    id: 'none',
    label: 'Local Cache Only',
    isConnected() {
      return false;
    },
    async connect() {
      throw new Error('Choose a BYOS storage provider in Settings → BYOS Storage first.');
    },
    async disconnect() {
      // No-op when unconfigured
    },
    async loadWorkspace(): Promise<StorageLoadResult> {
      return { snapshot: null };
    },
    async saveWorkspace(): Promise<StorageSaveResult> {
      return { remoteUpdatedAt: new Date().toISOString() };
    },
    getSyncStatus() {
      return 'idle';
    },
  };
}

export function createStorageProvider(
  providerId: StorageProviderId,
  fetchImpl: typeof fetch = fetch,
  workspaceId?: string
): StorageProvider {
  switch (providerId) {
    case 'none':
      return createUnconfiguredStorageProvider();
    case 'onedrive':
      return createOneDriveStorageProvider(fetchImpl, workspaceId);
    case 'dropbox':
      return createDropboxStorageProvider(fetchImpl, workspaceId);
    case 'local-folder':
      return createLocalFolderStorageProvider(workspaceId);
    case 'google-drive':
    default:
      return createGoogleDriveStorageProvider(fetchImpl, workspaceId);
  }
}

export interface PullConflictResolutionResult {
  action: 'none' | 'loaded-remote' | 'conflict-local-kept' | 'conflict-remote-kept';
  snapshot: WorkspaceBackupSnapshot | null;
  conflictRecord?: ConflictCopyRecord;
}

export async function resolveRemotePullWithConflictCopy(params: {
  workspaceKey: string;
  localRecord: CachedWorkspaceRecord | null;
  remoteResult: StorageLoadResult;
}): Promise<PullConflictResolutionResult> {
  const { workspaceKey, localRecord, remoteResult } = params;
  const remoteSnapshot = remoteResult.snapshot;
  if (!remoteSnapshot) {
    return {
      action: 'none',
      snapshot: localRecord?.snapshot ?? null,
    };
  }

  const localDirty = Boolean(
    localRecord && (localRecord.dirty || localRecord.localRevision > localRecord.syncedRevision)
  );
  if (!localDirty) {
    if (shouldOverwriteLocalWithRemote(localRecord, remoteResult.remoteUpdatedAt)) {
      return { action: 'loaded-remote', snapshot: remoteSnapshot };
    }
    return { action: 'none', snapshot: localRecord?.snapshot ?? remoteSnapshot };
  }

  const localMs = Date.parse(localRecord?.updatedAt || localRecord?.snapshot.exportedAt || '') || 0;
  const remoteMs = Date.parse(remoteResult.remoteUpdatedAt || remoteSnapshot.exportedAt || '') || 0;

  // Latest change wins; preserve displaced snapshot safely as a conflict copy
  if (remoteMs > localMs) {
    const conflictRecord = await saveConflictCopy({
      workspaceKey,
      source: 'local',
      reason: 'Remote BYOS file had newer timestamp than uncommitted local changes',
      localUpdatedAt: localRecord?.updatedAt,
      remoteUpdatedAt: remoteResult.remoteUpdatedAt || remoteSnapshot.exportedAt,
      snapshot: localRecord!.snapshot,
    });
    return {
      action: 'conflict-remote-kept',
      snapshot: remoteSnapshot,
      conflictRecord,
    };
  }

  const conflictRecord = await saveConflictCopy({
    workspaceKey,
    source: 'remote',
    reason: 'Local uncommitted edits were newer than remote BYOS file',
    localUpdatedAt: localRecord?.updatedAt,
    remoteUpdatedAt: remoteResult.remoteUpdatedAt || remoteSnapshot.exportedAt,
    snapshot: remoteSnapshot,
  });
  return {
    action: 'conflict-local-kept',
    snapshot: localRecord!.snapshot,
    conflictRecord,
  };
}

export interface AutoSyncController {
  scheduleSave: (snapshot: WorkspaceBackupSnapshot) => Promise<void>;
  flushNow: () => Promise<void>;
  pullRemoteIfNewer: () => Promise<WorkspaceBackupSnapshot | null>;
  pullRemoteWithConflictCheck: () => Promise<PullConflictResolutionResult>;
  getStatus: () => SyncStatus;
  hasUnsyncedChanges: () => boolean;
  setPaused: (paused: boolean) => void;
  isPaused: () => boolean;
  destroy: () => void;
}

export function attachUnsavedChangesGuard(params: {
  hasUnsyncedChanges: boolean;
  /** @deprecated Do not perform async saves inside beforeunload; retained only for signature compatibility. */
  onBeforeUnloadFlush?: () => void;
  targetWindow?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  isOnline?: () => boolean;
}): () => void {
  if (!params.hasUnsyncedChanges) {
    return () => undefined;
  }

  const win =
    params.targetWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) {
    return () => undefined;
  }

  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    // Strictly warn on tab close/refresh — never rely on beforeunload to persist or flush data.
    event.preventDefault();
    event.returnValue = '';
  };

  win.addEventListener('beforeunload', handleBeforeUnload);
  return () => {
    win.removeEventListener('beforeunload', handleBeforeUnload);
  };
}

const MAX_SYNC_RETRIES = 5;

export function createAutoSyncController(params: {
  workspaceKey: string;
  provider: StorageProvider;
  debounceMs?: number;
  initialPaused?: boolean;
  onStatusChange?: (status: SyncStatus) => void;
  onUnsyncedChange?: (hasUnsyncedChanges: boolean) => void;
  onConflictSaved?: (conflict: ConflictCopyRecord) => void;
  onSyncError?: (error: unknown) => void;
  isOnline?: () => boolean;
}): AutoSyncController {
  const debounceMs = params.debounceMs ?? 5000;
  let status: SyncStatus =
    params.provider.id === 'none' ? 'local-only' : params.provider.getSyncStatus();
  let unsyncedChanges = false;
  let paused = Boolean(params.initialPaused);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryCount = 0;
  let pendingSnapshot: WorkspaceBackupSnapshot | null = null;
  let latestQueuedRevision = 0;
  let inFlightFlush: Promise<void> | null = null;
  let destroyed = false;

  const setStatus = (next: SyncStatus) => {
    status = next;
    params.onStatusChange?.(next);
  };

  const setUnsynced = (next: boolean) => {
    if (unsyncedChanges === next) return;
    unsyncedChanges = next;
    params.onUnsyncedChange?.(next);
  };

  const checkOnline = (): boolean => {
    if (params.isOnline) return params.isOnline();
    return typeof navigator === 'undefined' ? true : navigator.onLine;
  };

  const clearRetryTimer = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleFollowUpTimer = () => {
    if (destroyed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      void flushNow();
    }, debounceMs);
  };

  const scheduleBackoffRetry = () => {
    if (destroyed || paused || !checkOnline() || retryCount >= MAX_SYNC_RETRIES) return;
    clearRetryTimer();
    const baseDelayMs = Math.min(30_000, 1500 * Math.pow(2, retryCount));
    // Add decorrelated jitter (70%–100% of capped exponential delay) to prevent lockstep retry storms
    const jitterFactor = 0.7 + Math.random() * 0.3;
    const delayMs = Math.max(500, Math.round(baseDelayMs * jitterFactor));
    retryCount += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!destroyed && !paused && checkOnline() && params.provider.isConnected()) {
        void flushNow();
      }
    }, delayMs);
  };

  const runFlush = async () => {
    if (destroyed) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    clearRetryTimer();

    const cached: CachedWorkspaceRecord | null = await loadCachedWorkspace(params.workspaceKey);
    if (destroyed) return;

    const hasDirtyCached = Boolean(
      cached && (cached.dirty || cached.localRevision > cached.syncedRevision)
    );
    if (cached && !hasDirtyCached && cached.syncedRevision >= latestQueuedRevision && params.provider.id !== 'none') {
      pendingSnapshot = null;
      retryCount = 0;
      setUnsynced(false);
      return;
    }
    const snapshot = pendingSnapshot ?? (hasDirtyCached ? cached?.snapshot ?? null : null);
    if (!snapshot) {
      retryCount = 0;
      if (params.provider.id === 'none' && hasDirtyCached) {
        setUnsynced(true);
        setStatus(checkOnline() ? 'local-only' : 'offline-queued');
      } else {
        setUnsynced(false);
      }
      return;
    }

    setUnsynced(true);

    if (paused) {
      setStatus('error');
      return;
    }

    if (!checkOnline()) {
      setStatus('offline-queued');
      return;
    }

    if (params.provider.id === 'none') {
      // Never mark local-only edits as saved or synced until a real BYOS provider confirms remote persistence.
      pendingSnapshot = null;
      retryCount = 0;
      setUnsynced(true);
      setStatus('local-only');
      return;
    }

    if (!params.provider.isConnected()) {
      setStatus('needs-reconnect');
      return;
    }

    setStatus('syncing');
    try {
      const targetRev = latestQueuedRevision || cached?.localRevision || 1;
      const result = await params.provider.saveWorkspace(snapshot);
      if (destroyed) return;

      retryCount = 0;
      const updatedRecord = await markWorkspaceSynced({
        workspaceKey: params.workspaceKey,
        syncedRevision: targetRev,
        activeProviderId: params.provider.id,
        remoteFileId: result.remoteFileId,
        remoteUpdatedAt: result.remoteUpdatedAt,
      });
      if (destroyed) return;

      const stillDirty =
        Boolean(updatedRecord?.dirty) || latestQueuedRevision > targetRev;
      if (stillDirty) {
        setUnsynced(true);
        if (paused) {
          setStatus('error');
        } else if (!checkOnline()) {
          setStatus('offline-queued');
        } else if (!params.provider.isConnected()) {
          setStatus('needs-reconnect');
        } else {
          setStatus('syncing');
          scheduleFollowUpTimer();
        }
        return;
      }

      pendingSnapshot = null;
      setStatus('saved');
      setUnsynced(false);
    } catch (err) {
      if (destroyed) return;
      setUnsynced(true);
      params.onSyncError?.(err);
      if (
        err instanceof StorageAuthExpiredError ||
        (err instanceof ByosTransportError && err.code === 'auth_expired')
      ) {
        retryCount = 0;
        setStatus('needs-reconnect');
      } else if (err instanceof ByosTransportError && err.code === 'conflict') {
        retryCount = 0;
        setStatus('conflict');
      } else if (err instanceof ByosTransportError && err.code === 'read_only') {
        retryCount = 0;
        setStatus('read-only');
      } else if (err instanceof ByosTransportError && err.code === 'quota_exceeded') {
        retryCount = 0;
        setStatus('quota-exceeded');
      } else if (!checkOnline()) {
        retryCount = 0;
        setStatus('offline-queued');
      } else {
        setStatus('error');
        scheduleBackoffRetry();
      }
    }
  };

  const flushNow = async () => {
    if (destroyed || paused) return;
    if (inFlightFlush) {
      return inFlightFlush;
    }
    inFlightFlush = runFlush().finally(() => {
      inFlightFlush = null;
    });
    return inFlightFlush;
  };

  const pullRemoteWithConflictCheck = async (): Promise<PullConflictResolutionResult> => {
    const local = await loadCachedWorkspace(params.workspaceKey);
    if (params.provider.id === 'none' || !params.provider.isConnected()) {
      return {
        action: 'none',
        snapshot: local?.snapshot ?? null,
      };
    }
    const remote = await params.provider.loadWorkspace();
    paused = false;
    const resolution = await resolveRemotePullWithConflictCopy({
      workspaceKey: params.workspaceKey,
      localRecord: local,
      remoteResult: remote,
    });
    if (resolution.conflictRecord) {
      params.onConflictSaved?.(resolution.conflictRecord);
    }
    if (resolution.action === 'loaded-remote' || resolution.action === 'conflict-remote-kept') {
      pendingSnapshot = null;
      setUnsynced(false);
    }
    return resolution;
  };

  const handleOnline = () => {
    if (destroyed || paused) return;
    retryCount = 0;
    if (params.provider.id !== 'none' && params.provider.isConnected()) {
      void (async () => {
        try {
          const resolution = await pullRemoteWithConflictCheck();
          if (resolution.action === 'conflict-remote-kept' || resolution.action === 'loaded-remote') {
            return;
          }
        } catch {
          // If remote pull check fails, fall through to flush
        }
        if (unsyncedChanges || pendingSnapshot !== null) {
          void flushNow();
        }
      })();
    } else if (unsyncedChanges || pendingSnapshot !== null) {
      void flushNow();
    }
  };

  const handleVisibilityChange = () => {
    if (destroyed || paused) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      if (unsyncedChanges || pendingSnapshot !== null) {
        void flushNow();
      }
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibilityChange);
  }

  // Recover any uncommitted dirty edits left in IndexedDB from an earlier session
  void loadCachedWorkspace(params.workspaceKey)
    .then((cached) => {
      if (destroyed || latestQueuedRevision > 0 || pendingSnapshot !== null) return;
      if (cached && (cached.dirty || cached.localRevision > cached.syncedRevision)) {
        pendingSnapshot = cached.snapshot;
        latestQueuedRevision = cached.localRevision;
        if (params.provider.id === 'none') {
          setUnsynced(true);
          setStatus(checkOnline() ? 'local-only' : 'offline-queued');
          return;
        }
        setUnsynced(true);
        if (paused) {
          setStatus('error');
        } else if (!checkOnline()) {
          setStatus('offline-queued');
        } else if (!params.provider.isConnected()) {
          setStatus('needs-reconnect');
        } else {
          void flushNow();
        }
      }
    })
    .catch(() => {
      // Errors loading cache are handled during workspace hydration
    });

  return {
    async scheduleSave(snapshot: WorkspaceBackupSnapshot) {
      if (destroyed) return;
      retryCount = 0;
      clearRetryTimer();
      pendingSnapshot = snapshot;
      const cached = await queueLocalWorkspaceEdit({
        workspaceKey: params.workspaceKey,
        snapshot,
        activeProviderId: params.provider.id,
      });
      if (destroyed) return;
      latestQueuedRevision = cached.localRevision;

      if (params.provider.id === 'none') {
        pendingSnapshot = null;
        setUnsynced(true);
        setStatus(checkOnline() ? 'local-only' : 'offline-queued');
        return;
      }

      setUnsynced(true);

      if (paused) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        setStatus('error');
        return;
      }

      if (!checkOnline()) {
        setStatus('offline-queued');
        return;
      }

      if (!params.provider.isConnected()) {
        setStatus('needs-reconnect');
        return;
      }

      setStatus('syncing');
      scheduleFollowUpTimer();
    },
    flushNow,
    pullRemoteWithConflictCheck,
    async pullRemoteIfNewer() {
      const res = await pullRemoteWithConflictCheck();
      return res.snapshot;
    },
    getStatus() {
      return status;
    },
    hasUnsyncedChanges() {
      return unsyncedChanges;
    },
    setPaused(nextPaused: boolean) {
      paused = Boolean(nextPaused);
      if (paused) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        clearRetryTimer();
        setStatus('error');
      }
    },
    isPaused() {
      return paused;
    },
    destroy() {
      destroyed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      clearRetryTimer();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    },
  };
}

export interface ResumableMigrationResult {
  status: 'completed' | 'conflict' | 'failed' | 'already-running' | 'partially-completed';
  migrationState: ByosMigrationState | null;
  remoteResult?: StorageSaveResult;
  conflictRecord?: ConflictCopyRecord;
  resolvedAction?: PullConflictResolutionResult['action'];
  remoteSnapshot?: WorkspaceBackupSnapshot | null;
  verifiedCounts?: Record<string, number>;
  error?: string;
}

const MIGRATION_BATCH_SIZE = 200;

type SnapshotCollectionName =
  | 'companies'
  | 'contacts'
  | 'deals'
  | 'activities'
  | 'campaigns'
  | 'quotes'
  | 'bookingLinks'
  | 'teamMembers';

const MIGRATION_COLLECTION_ORDER: SnapshotCollectionName[] = [
  'companies',
  'contacts',
  'deals',
  'activities',
  'campaigns',
  'quotes',
  'bookingLinks',
  'teamMembers',
];

function countSnapshotEntities(snapshot: WorkspaceBackupSnapshot): Record<string, number> {
  return {
    companies: Array.isArray(snapshot.companies) ? snapshot.companies.length : 0,
    contacts: Array.isArray(snapshot.contacts) ? snapshot.contacts.length : 0,
    deals: Array.isArray(snapshot.deals) ? snapshot.deals.length : 0,
    activities: Array.isArray(snapshot.activities) ? snapshot.activities.length : 0,
    campaigns: Array.isArray(snapshot.campaigns) ? snapshot.campaigns.length : 0,
    quotes: Array.isArray(snapshot.quotes) ? snapshot.quotes.length : 0,
    bookingLinks: Array.isArray(snapshot.bookingLinks) ? snapshot.bookingLinks.length : 0,
    teamMembers: Array.isArray(snapshot.teamMembers) ? snapshot.teamMembers.length : 0,
  };
}

function buildMigrationBatchSpecs(
  snapshot: WorkspaceBackupSnapshot,
  batchSize = MIGRATION_BATCH_SIZE
): Array<{
  batchKey: string;
  collection: ByosMigrationBatchCheckpoint['collection'];
  sliceEndByCollection: Record<SnapshotCollectionName, number>;
  recordCount: number;
}> {
  const safeBatchSize = Math.max(1, batchSize);
  const progressCounts: Record<SnapshotCollectionName, number> = {
    companies: 0,
    contacts: 0,
    deals: 0,
    activities: 0,
    campaigns: 0,
    quotes: 0,
    bookingLinks: 0,
    teamMembers: 0,
  };
  const specs: Array<{
    batchKey: string;
    collection: ByosMigrationBatchCheckpoint['collection'];
    sliceEndByCollection: Record<SnapshotCollectionName, number>;
    recordCount: number;
  }> = [
    {
      batchKey: 'workspace:0',
      collection: 'workspace',
      sliceEndByCollection: { ...progressCounts },
      recordCount: 1,
    },
  ];

  for (const col of MIGRATION_COLLECTION_ORDER) {
    const list = Array.isArray(snapshot[col]) ? snapshot[col] : [];
    for (let offset = 0; offset < list.length; offset += safeBatchSize) {
      const end = Math.min(list.length, offset + safeBatchSize);
      progressCounts[col] = end;
      specs.push({
        batchKey: `${col}:${offset}-${end}`,
        collection: col,
        sliceEndByCollection: { ...progressCounts },
        recordCount: end - offset,
      });
    }
  }
  return specs;
}

function buildIncrementalSnapshotUpToBatch(
  fullSnapshot: WorkspaceBackupSnapshot,
  sliceEnds: Record<SnapshotCollectionName, number>
): WorkspaceBackupSnapshot {
  return {
    ...fullSnapshot,
    companies: (fullSnapshot.companies || []).slice(0, sliceEnds.companies),
    contacts: (fullSnapshot.contacts || []).slice(0, sliceEnds.contacts),
    deals: (fullSnapshot.deals || []).slice(0, sliceEnds.deals),
    activities: (fullSnapshot.activities || []).slice(0, sliceEnds.activities),
    campaigns: (fullSnapshot.campaigns || []).slice(0, sliceEnds.campaigns),
    quotes: (fullSnapshot.quotes || []).slice(0, sliceEnds.quotes),
    bookingLinks: (fullSnapshot.bookingLinks || []).slice(0, sliceEnds.bookingLinks),
    teamMembers: (fullSnapshot.teamMembers || []).slice(0, sliceEnds.teamMembers),
  };
}

function isTransientMigrationError(err: unknown): boolean {
  if (err instanceof StorageAuthExpiredError) return false;
  if (err instanceof ByosTransportError) {
    return err.code === 'rate_limited';
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  return /timeout|timed out|network|econnreset|temporar|429|503|502|504|rate limit/i.test(msg);
}

/**
 * Single-flight, checkpointed, idempotent migration from temporary local cache
 * into the connected BYOS storage provider. Advances checkpoints only after
 * remote confirmation, preserves conflict copies, and verifies remote readback
 * before clearing pre-migration sync queue items.
 */
export async function runResumableByosMigration(params: {
  workspaceKey: string;
  provider: StorageProvider;
  localSnapshot: WorkspaceBackupSnapshot;
  batchSize?: number;
  maxRetriesPerBatch?: number;
  retryDelayBaseMs?: number;
  onPhaseChange?: (state: ByosMigrationState) => void;
  writeBatchSnapshot?: (
    snapshot: WorkspaceBackupSnapshot,
    meta: { batchKey: string; idempotencyKey: string }
  ) => Promise<StorageSaveResult>;
}): Promise<ResumableMigrationResult> {
  if (params.provider.id === 'none') {
    throw new Error('Connect a BYOS storage provider before running migration.');
  }

  const lockOwnerId = `mig_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const acquired = await acquireMigrationLock(params.workspaceKey, lockOwnerId);
  if (!acquired) {
    const existingState = await loadMigrationState(params.workspaceKey);
    return {
      status: 'already-running',
      migrationState: existingState,
      error: 'A storage synchronization migration is already running for this workspace.',
    };
  }

  const updateState = async (state: ByosMigrationState): Promise<ByosMigrationState> => {
    const persisted = await saveMigrationState(state);
    params.onPhaseChange?.(persisted);
    return persisted;
  };

  try {
    const preMigrationOps = await getPendingSyncOperations(params.workspaceKey).catch(() => []);
    let preMigrationMaxSeq = 0;
    for (const op of preMigrationOps) {
      if (typeof op.sequence === 'number' && op.sequence > preMigrationMaxSeq) {
        preMigrationMaxSeq = op.sequence;
      }
    }

    const expectedCounts = countSnapshotEntities(params.localSnapshot);
    const snapshotHash = await sha256Hex(
      JSON.stringify({
        workspace: params.localSnapshot.workspace,
        counts: expectedCounts,
      })
    );

    const existing = await loadMigrationState(params.workspaceKey);
    const batchSpecs = buildMigrationBatchSpecs(params.localSnapshot, params.batchSize);

    const isResumingSameSnapshot = Boolean(
      existing &&
        existing.providerId === params.provider.id &&
        existing.snapshotHash === snapshotHash &&
        (existing.phase === 'partially-completed' || existing.phase === 'failed')
    );

    const checkpoints: ByosMigrationBatchCheckpoint[] = isResumingSameSnapshot
      ? batchSpecs.map((spec) => {
          const prev = existing?.batches?.find((b) => b.batchKey === spec.batchKey);
          return (
            prev || {
              batchKey: spec.batchKey,
              collection: spec.collection,
              recordCount: spec.recordCount,
              status: 'pending',
              attempts: 0,
            }
          );
        })
      : batchSpecs.map((spec) => ({
          batchKey: spec.batchKey,
          collection: spec.collection,
          recordCount: spec.recordCount,
          status: 'pending',
          attempts: 0,
        }));

    let state: ByosMigrationState = await updateState({
      workspaceKey: params.workspaceKey,
      providerId: params.provider.id,
      phase: 'validating',
      startedAt: isResumingSameSnapshot && existing ? existing.startedAt : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lockOwnerId,
      lockExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      snapshotHash,
      batches: checkpoints,
      totalBatches: checkpoints.length,
      completedBatches: checkpoints.filter((b) => b.status === 'confirmed').length,
      conflictCount: 0,
      verifiedRemoteReadback: false,
    });

    // Phase 1: Inspect remote workspace state & protect against silently overwriting newer remote data
    const cachedLocal = await loadCachedWorkspace(params.workspaceKey).catch(() => null);
    let remoteLoad: StorageLoadResult = { snapshot: null };
    try {
      remoteLoad = await params.provider.loadWorkspace();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to validate remote storage state.';
      state = await updateState({
        ...state,
        phase: 'failed',
        lastError: msg,
        updatedAt: new Date().toISOString(),
      });
      return {
        status: 'failed',
        migrationState: state,
        error: msg,
      };
    }

    let conflictRecord: ConflictCopyRecord | undefined;
    let resolvedAction: PullConflictResolutionResult['action'] = 'none';
    if (remoteLoad.snapshot) {
      const resolution = await resolveRemotePullWithConflictCopy({
        workspaceKey: params.workspaceKey,
        localRecord: cachedLocal,
        remoteResult: remoteLoad,
      });
      resolvedAction = resolution.action;
      conflictRecord = resolution.conflictRecord;
      if (
        resolution.action === 'loaded-remote' ||
        resolution.action === 'conflict-remote-kept'
      ) {
        state = await updateState({
          ...state,
          phase: resolution.conflictRecord ? 'conflict' : 'completed',
          conflictCount: resolution.conflictRecord ? 1 : 0,
          verifiedRemoteReadback: true,
          completedAt: resolution.conflictRecord ? undefined : new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        await markWorkspaceSynced({
          workspaceKey: params.workspaceKey,
          syncedRevision: cachedLocal?.localRevision || 1,
          activeProviderId: params.provider.id,
          remoteFileId: remoteLoad.remoteFileId,
          remoteUpdatedAt: remoteLoad.remoteUpdatedAt,
        });
        return {
          status: resolution.conflictRecord ? 'conflict' : 'completed',
          migrationState: state,
          conflictRecord,
          resolvedAction,
          remoteSnapshot: resolution.snapshot || remoteLoad.snapshot,
          verifiedCounts: countSnapshotEntities(resolution.snapshot || remoteLoad.snapshot),
        };
      }
    }

    // Phase 2: Idempotent, checkpointed batch upload (skipping confirmed checkpoints on resume)
    state = await updateState({
      ...state,
      phase: 'uploading',
      conflictCount: conflictRecord ? 1 : 0,
      updatedAt: new Date().toISOString(),
    });

    const maxRetries = Math.max(0, params.maxRetriesPerBatch ?? 2);
    const retryDelayBaseMs = Math.max(10, params.retryDelayBaseMs ?? 200);
    let lastSaveResult: StorageSaveResult | undefined;

    for (let i = 0; i < batchSpecs.length; i += 1) {
      const spec = batchSpecs[i];
      const checkpoint = state.batches?.[i];
      if (!checkpoint || checkpoint.status === 'confirmed') {
        continue;
      }

      const incrementalSnapshot = buildIncrementalSnapshotUpToBatch(
        params.localSnapshot,
        spec.sliceEndByCollection
      );
      const idempotencyKey = `${params.workspaceKey}:${snapshotHash}:${spec.batchKey}`;
      let confirmedBatch = false;
      let batchError: unknown = null;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        checkpoint.attempts = (checkpoint.attempts || 0) + 1;
        try {
          if (attempt > 0) {
            // Inspect remote state before retrying after an ambiguous error/timeout
            const inspected = await params.provider.loadWorkspace().catch(() => null);
            if (inspected?.snapshot) {
              const remoteCounts = countSnapshotEntities(inspected.snapshot);
              const batchCounts = countSnapshotEntities(incrementalSnapshot);
              const alreadyOnRemote = MIGRATION_COLLECTION_ORDER.every(
                (col) => remoteCounts[col] >= batchCounts[col]
              );
              if (alreadyOnRemote && i === batchSpecs.length - 1) {
                lastSaveResult = {
                  remoteFileId: inspected.remoteFileId,
                  remoteUpdatedAt:
                    inspected.remoteUpdatedAt || new Date().toISOString(),
                };
                confirmedBatch = true;
                break;
              }
            }
          }

          lastSaveResult = params.writeBatchSnapshot
            ? await params.writeBatchSnapshot(incrementalSnapshot, {
                batchKey: spec.batchKey,
                idempotencyKey,
              })
            : await params.provider.saveWorkspace(incrementalSnapshot);
          confirmedBatch = true;
          break;
        } catch (err) {
          batchError = err;
          if (!isTransientMigrationError(err) || attempt >= maxRetries) {
            break;
          }
          const backoffMs = Math.min(8000, retryDelayBaseMs * Math.pow(2, attempt));
          await new Promise((r) => setTimeout(r, backoffMs));
        }
      }

      if (!confirmedBatch) {
        checkpoint.status = 'failed';
        checkpoint.lastError =
          batchError instanceof Error ? batchError.message : 'Batch upload interrupted.';
        const completedCount = (state.batches || []).filter((b) => b.status === 'confirmed').length;
        state = await updateState({
          ...state,
          phase: completedCount > 0 ? 'partially-completed' : 'failed',
          completedBatches: completedCount,
          lastError: checkpoint.lastError,
          updatedAt: new Date().toISOString(),
        });
        return {
          status: completedCount > 0 ? 'partially-completed' : 'failed',
          migrationState: state,
          conflictRecord,
          resolvedAction,
          error: checkpoint.lastError,
        };
      }

      // Advance checkpoint ONLY after remote confirmation succeeded
      checkpoint.status = 'confirmed';
      checkpoint.confirmedAt = new Date().toISOString();
      checkpoint.lastError = undefined;
      state = await updateState({
        ...state,
        phase: 'uploading',
        completedBatches: (state.batches || []).filter((b) => b.status === 'confirmed').length,
        updatedAt: new Date().toISOString(),
      });
    }

    // Phase 3: Mandatory remote readback verification before clearing pre-migration pending queue
    const verifyLoad = await params.provider.loadWorkspace();
    if (!verifyLoad.snapshot) {
      const msg =
        'Migration upload completed but remote readback returned no workspace snapshot. Local pending queue preserved.';
      state = await updateState({
        ...state,
        phase: 'partially-completed',
        verifiedRemoteReadback: false,
        lastError: msg,
        updatedAt: new Date().toISOString(),
      });
      return {
        status: 'partially-completed',
        migrationState: state,
        conflictRecord,
        error: msg,
      };
    }

    const verifiedCounts = countSnapshotEntities(verifyLoad.snapshot);
    for (const col of MIGRATION_COLLECTION_ORDER) {
      if ((verifiedCounts[col] || 0) < (expectedCounts[col] || 0)) {
        const msg = `Remote verification mismatch for "${col}" (${verifiedCounts[col]} remote vs ${expectedCounts[col]} local). Local queue preserved.`;
        state = await updateState({
          ...state,
          phase: 'partially-completed',
          verifiedRemoteReadback: false,
          lastError: msg,
          updatedAt: new Date().toISOString(),
        });
        return {
          status: 'partially-completed',
          migrationState: state,
          conflictRecord,
          verifiedCounts,
          error: msg,
        };
      }
    }

    state = await updateState({
      ...state,
      phase: 'completed',
      completedBatches: state.totalBatches,
      verifiedRemoteReadback: true,
      completedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastError: undefined,
    });

    await markWorkspaceSynced({
      workspaceKey: params.workspaceKey,
      syncedRevision: cachedLocal?.localRevision || 1,
      activeProviderId: params.provider.id,
      remoteFileId: lastSaveResult?.remoteFileId,
      remoteUpdatedAt: lastSaveResult?.remoteUpdatedAt,
    });

    if (preMigrationMaxSeq > 0) {
      await clearWorkspaceSyncOperations(params.workspaceKey, {
        upToSequence: preMigrationMaxSeq,
      }).catch(() => undefined);
    }

    return {
      status: 'completed',
      migrationState: state,
      remoteResult: lastSaveResult,
      conflictRecord,
      resolvedAction,
      verifiedCounts,
    };
  } finally {
    await releaseMigrationLock(params.workspaceKey, lockOwnerId).catch(() => undefined);
  }
}

