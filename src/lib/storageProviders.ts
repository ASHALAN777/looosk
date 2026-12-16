import type {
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
import {
  CachedWorkspaceRecord,
  loadCachedWorkspace,
  markWorkspaceSynced,
  queueLocalWorkspaceEdit,
  shouldOverwriteLocalWithRemote,
} from './indexedDbStore';
import { launchOAuthPopup } from './oauthPopup';

export const DRIVE_FOLDER_NAME = 'Veylo_CRM_Data';
export const DRIVE_WORKSPACE_FILE_NAME = 'veylo-crm-data.json';
export const LEGACY_WORKSPACE_FILE_NAME = 'veylo_workspace.json';

function isWorkspaceSnapshotFilename(name: string): boolean {
  return name === DRIVE_WORKSPACE_FILE_NAME || name === LEGACY_WORKSPACE_FILE_NAME;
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

export interface ByosFileEntry {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  modifiedAt: string;
  provider: StorageProviderId;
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
  uploadFile?(file: File): Promise<ByosFileEntry>;
  downloadFileBlob?(externalId: string): Promise<Blob>;
  deleteFile?(externalId: string): Promise<void>;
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

export function createGoogleDriveStorageProvider(
  fetchImpl: typeof fetch = fetch
): StorageProvider {
  let syncStatus: SyncStatus = getValidGoogleToken() ? 'idle' : 'needs-reconnect';
  let cachedFolderId: string | null = null;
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

  const findOrCreateDriveFolder = async (token: string): Promise<string> => {
    if (cachedFolderId) return cachedFolderId;
    const query = encodeURIComponent(
      `name='${DRIVE_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
    );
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
      cachedFolderId = existingId;
      return existingId;
    }

    const createResp = await fetchImpl('https://www.googleapis.com/drive/v3/files?fields=id', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: DRIVE_FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    });
    if (!createResp.ok) {
      throw new Error(`Failed to create ${DRIVE_FOLDER_NAME} folder (${createResp.status}).`);
    }
    const created = (await createResp.json()) as { id: string };
    cachedFolderId = created.id;
    return created.id;
  };

  const findWorkspaceFileByName = async (
    token: string,
    folderId: string,
    fileName: string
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
    if (fileName === DRIVE_WORKSPACE_FILE_NAME) {
      cachedFileId = file.id;
    }
    return { id: file.id, name: file.name || fileName, modifiedTime: file.modifiedTime };
  };

  const findWorkspaceFile = async (
    token: string,
    folderId: string,
    includeLegacyFallback = true
  ): Promise<{ id: string; name: string; modifiedTime?: string } | null> => {
    const primary = await findWorkspaceFileByName(token, folderId, DRIVE_WORKSPACE_FILE_NAME);
    if (primary || !includeLegacyFallback) {
      return primary;
    }
    return findWorkspaceFileByName(token, folderId, LEGACY_WORKSPACE_FILE_NAME);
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
          await launchGoogleDriveOAuthPopup();
        }
      }
      await withDriveTokenRetry(async (token) => {
        const folderId = await findOrCreateDriveFolder(token);
        await findWorkspaceFile(token, folderId);
      });
      syncStatus = 'saved';
    },
    async disconnect() {
      cachedFolderId = null;
      cachedFileId = null;
      await disconnectGoogleDriveServerSession(fetchImpl);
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
    async uploadFile(file: File): Promise<ByosFileEntry> {
      return withDriveTokenRetry(async (token) => {
        const folderId = await findOrCreateDriveFolder(token);
        const safeName = isWorkspaceSnapshotFilename(file.name) ? `upload_${file.name}` : file.name;
        const mimeType = file.type || 'application/octet-stream';
        const boundary = 'veylo_file_upload_7m2';
        const metadataPart =
          `--${boundary}\r\n` +
          'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
          JSON.stringify({ name: safeName, parents: [folderId], mimeType }) +
          '\r\n';
        const fileHeader = `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`;
        const closing = `\r\n--${boundary}--`;
        const payload = new Blob([metadataPart, fileHeader, file, closing]);

        const resp = await fetchImpl(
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
        return {
          id: meta.id,
          name: meta.name || safeName,
          mimeType: meta.mimeType || mimeType,
          sizeBytes: Number(meta.size) || file.size,
          modifiedAt: meta.modifiedTime || new Date().toISOString(),
          provider: 'google-drive',
          webViewUrl: meta.webViewLink,
        };
      });
    },
    async downloadFileBlob(externalId: string): Promise<Blob> {
      return withDriveTokenRetry(async (token) => {
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(externalId)}?alt=media`,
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
    async deleteFile(externalId: string): Promise<void> {
      if (cachedFileId && externalId === cachedFileId) {
        throw new Error('Cannot delete CRM workspace snapshot file.');
      }
      await withDriveTokenRetry(async (token) => {
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(externalId)}`,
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
  fetchImpl: typeof fetch = fetch
): StorageProvider {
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

  const ensureOneDriveFolder = async (token: string): Promise<void> => {
    const checkResp = await fetchImpl(
      `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${DRIVE_FOLDER_NAME}`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (checkResp.status === 401) {
      externalTokenStore.setOneDriveToken(null);
      syncStatus = 'needs-reconnect';
      throw new StorageAuthExpiredError('OneDrive authorization expired.');
    }
    if (checkResp.ok || checkResp.status !== 404) {
      return;
    }
    const createResp = await fetchImpl(
      'https://graph.microsoft.com/v1.0/me/drive/special/approot/children',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: DRIVE_FOLDER_NAME,
          folder: {},
          '@microsoft.graph.conflictBehavior': 'fail',
        }),
      }
    );
    if (createResp.status === 401) {
      externalTokenStore.setOneDriveToken(null);
      syncStatus = 'needs-reconnect';
      throw new StorageAuthExpiredError('OneDrive authorization expired.');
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
      } else if (!externalTokenStore.getOneDriveToken()) {
        const result = await launchOAuthPopup('onedrive');
        externalTokenStore.setOneDriveToken(result.accessToken, result.accountEmail);
      }
      const token = requireToken();
      await ensureOneDriveFolder(token);
      syncStatus = 'saved';
    },
    async disconnect() {
      cachedWorkspaceItemId = null;
      externalTokenStore.setOneDriveToken(null, null);
      syncStatus = 'needs-reconnect';
    },
    async loadWorkspace(): Promise<StorageLoadResult> {
      const token = requireToken();
      const candidatePaths = [
        `${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}`,
        `${DRIVE_FOLDER_NAME}/${LEGACY_WORKSPACE_FILE_NAME}`,
        DRIVE_WORKSPACE_FILE_NAME,
        LEGACY_WORKSPACE_FILE_NAME,
      ];
      let resp: Response | null = null;
      for (const path of candidatePaths) {
        const attempt = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${path}:/content`,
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
        const resp = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}:/content`,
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
        `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${DRIVE_FOLDER_NAME}:/children?$top=100`,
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
    async uploadFile(file: File): Promise<ByosFileEntry> {
      const token = requireToken();
      const safeName = isWorkspaceSnapshotFilename(file.name) ? `upload_${file.name}` : file.name;
      const mimeType = file.type || 'application/octet-stream';
      const resp = await fetchImpl(
        `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${DRIVE_FOLDER_NAME}/${encodeURIComponent(safeName)}:/content`,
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
      return {
        id: meta.id,
        name: meta.name || safeName,
        mimeType: meta.file?.mimeType || mimeType,
        sizeBytes: Number(meta.size) || file.size,
        modifiedAt: meta.lastModifiedDateTime || new Date().toISOString(),
        provider: 'onedrive',
        webViewUrl: meta.webUrl,
      };
    },
    async downloadFileBlob(externalId: string): Promise<Blob> {
      const token = requireToken();
      const resp = await fetchImpl(
        `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(externalId)}/content`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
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
    async deleteFile(externalId: string): Promise<void> {
      if (cachedWorkspaceItemId && externalId === cachedWorkspaceItemId) {
        throw new Error('Cannot delete CRM workspace snapshot file.');
      }
      const token = requireToken();
      const resp = await fetchImpl(
        `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(externalId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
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
  fetchImpl: typeof fetch = fetch
): StorageProvider {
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
      body: JSON.stringify({ path: `/${DRIVE_FOLDER_NAME}`, autorename: false }),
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
        const result = await launchOAuthPopup('dropbox');
        externalTokenStore.setDropboxToken(result.accessToken, result.accountEmail);
      }
      const token = requireToken();
      await ensureDropboxFolder(token);
      syncStatus = 'saved';
    },
    async disconnect() {
      externalTokenStore.setDropboxToken(null, null);
      syncStatus = 'needs-reconnect';
    },
    async loadWorkspace(): Promise<StorageLoadResult> {
      const token = requireToken();
      const candidatePaths = [
        `/${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}`,
        `/${DRIVE_FOLDER_NAME}/${LEGACY_WORKSPACE_FILE_NAME}`,
        `/${DRIVE_WORKSPACE_FILE_NAME}`,
        `/${LEGACY_WORKSPACE_FILE_NAME}`,
      ];
      let resp: Response | null = null;
      for (const path of candidatePaths) {
        const attempt = await fetchImpl('https://content.dropboxapi.com/2/files/download', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Dropbox-API-Arg': JSON.stringify({ path }),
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
        const resp = await fetchImpl('https://content.dropboxapi.com/2/files/upload', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Dropbox-API-Arg': JSON.stringify({
              path: `/${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}`,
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
        body: JSON.stringify({ path: `/${DRIVE_FOLDER_NAME}`, recursive: false }),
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
          id: e.path_display || e.path_lower || `/${DRIVE_FOLDER_NAME}/${e.name}`,
          name: String(e.name),
          mimeType: 'application/octet-stream',
          sizeBytes: Number(e.size) || 0,
          modifiedAt: e.server_modified || new Date().toISOString(),
          provider: 'dropbox' as const,
        }));
    },
    async uploadFile(file: File): Promise<ByosFileEntry> {
      const token = requireToken();
      const safeName = isWorkspaceSnapshotFilename(file.name) ? `upload_${file.name}` : file.name;
      const targetPath = `/${DRIVE_FOLDER_NAME}/${safeName}`;
      const resp = await fetchImpl('https://content.dropboxapi.com/2/files/upload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Dropbox-API-Arg': JSON.stringify({
            path: targetPath,
            mode: 'add',
            autorename: true,
            mute: true,
          }),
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
      return {
        id: meta.path_display || meta.path_lower || targetPath,
        name: meta.name || safeName,
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: Number(meta.size) || file.size,
        modifiedAt: meta.server_modified || new Date().toISOString(),
        provider: 'dropbox',
      };
    },
    async downloadFileBlob(externalId: string): Promise<Blob> {
      const token = requireToken();
      const resp = await fetchImpl('https://content.dropboxapi.com/2/files/download', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Dropbox-API-Arg': JSON.stringify({ path: externalId }),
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
    async deleteFile(externalId: string): Promise<void> {
      const protectedPaths = new Set([
        `/${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME}`,
        `/${DRIVE_FOLDER_NAME}/${LEGACY_WORKSPACE_FILE_NAME}`,
        `/${DRIVE_WORKSPACE_FILE_NAME}`,
        `/${LEGACY_WORKSPACE_FILE_NAME}`,
      ]);
      if (protectedPaths.has(externalId)) {
        throw new Error('Cannot delete CRM workspace snapshot file.');
      }
      const token = requireToken();
      const resp = await fetchImpl('https://api.dropboxapi.com/2/files/delete_v2', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: externalId }),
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

let sharedLocalRootHandle: FileSystemDirectoryHandle | null = null;
let sharedLocalDataFolderHandle: FileSystemDirectoryHandle | null = null;
let localFolderExplicitlyConnected = false;

async function ensureLocalDataFolderHandle(): Promise<FileSystemDirectoryHandle | null> {
  if (sharedLocalDataFolderHandle) return sharedLocalDataFolderHandle;
  if (!sharedLocalRootHandle) return null;
  sharedLocalDataFolderHandle = await sharedLocalRootHandle.getDirectoryHandle(DRIVE_FOLDER_NAME, {
    create: true,
  });
  return sharedLocalDataFolderHandle;
}

export function createLocalFolderStorageProvider(): StorageProvider {
  let syncStatus: SyncStatus =
    localFolderExplicitlyConnected || sharedLocalDataFolderHandle || sharedLocalRootHandle
      ? 'saved'
      : 'idle';

  return {
    id: 'local-folder',
    label: 'Local / Synced Folder',
    isConnected() {
      return Boolean(
        sharedLocalDataFolderHandle || sharedLocalRootHandle || localFolderExplicitlyConnected
      );
    },
    async connect() {
      if (typeof window === 'undefined') return;
      const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
      if (!picker) {
        localFolderExplicitlyConnected = true;
        syncStatus = 'saved';
        return;
      }
      const rootHandle = await picker({ mode: 'readwrite' });
      const dataFolderHandle = await rootHandle.getDirectoryHandle(DRIVE_FOLDER_NAME, {
        create: true,
      });
      sharedLocalRootHandle = rootHandle;
      sharedLocalDataFolderHandle = dataFolderHandle;
      localFolderExplicitlyConnected = true;
      syncStatus = 'saved';
    },
    async disconnect() {
      sharedLocalRootHandle = null;
      sharedLocalDataFolderHandle = null;
      localFolderExplicitlyConnected = false;
      syncStatus = 'idle';
    },
    async loadWorkspace(): Promise<StorageLoadResult> {
      const dataFolder = await ensureLocalDataFolderHandle();
      if (!dataFolder && !sharedLocalRootHandle) {
        return { snapshot: null };
      }
      const candidates: Array<{ dir: FileSystemDirectoryHandle | null; name: string }> = [
        { dir: dataFolder, name: DRIVE_WORKSPACE_FILE_NAME },
        { dir: dataFolder, name: LEGACY_WORKSPACE_FILE_NAME },
        { dir: sharedLocalRootHandle, name: DRIVE_WORKSPACE_FILE_NAME },
        { dir: sharedLocalRootHandle, name: LEGACY_WORKSPACE_FILE_NAME },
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
      const dataFolder = await ensureLocalDataFolderHandle();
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
      const dataFolder = await ensureLocalDataFolderHandle();
      if (!dataFolder) return [];
      const entries: ByosFileEntry[] = [];
      const iterableHandle = dataFolder as FileSystemDirectoryHandle & {
        values?: () => AsyncIterableIterator<FileSystemHandle>;
      };
      if (!iterableHandle.values) return [];
      for await (const handle of iterableHandle.values()) {
        if (handle.kind === 'file' && !isWorkspaceSnapshotFilename(handle.name)) {
          const fileHandle = handle as FileSystemFileHandle;
          const file = await fileHandle.getFile();
          entries.push({
            id: handle.name,
            name: handle.name,
            mimeType: file.type || 'application/octet-stream',
            sizeBytes: file.size,
            modifiedAt: new Date(file.lastModified).toISOString(),
            provider: 'local-folder',
          });
        }
      }
      return entries.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt));
    },
    async uploadFile(file: File): Promise<ByosFileEntry> {
      const dataFolder = await ensureLocalDataFolderHandle();
      if (!dataFolder) {
        throw new Error('Select a local folder first.');
      }
      const safeName = isWorkspaceSnapshotFilename(file.name) ? `upload_${file.name}` : file.name;
      const fileHandle = await dataFolder.getFileHandle(safeName, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(await file.arrayBuffer());
      await writable.close();
      return {
        id: safeName,
        name: safeName,
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
        modifiedAt: new Date().toISOString(),
        provider: 'local-folder',
      };
    },
    async downloadFileBlob(externalId: string): Promise<Blob> {
      const dataFolder = await ensureLocalDataFolderHandle();
      if (!dataFolder) {
        throw new Error('Local folder is not connected.');
      }
      const fileHandle = await dataFolder.getFileHandle(externalId);
      const file = await fileHandle.getFile();
      return file;
    },
    async deleteFile(externalId: string): Promise<void> {
      if (isWorkspaceSnapshotFilename(externalId)) {
        throw new Error('Cannot delete CRM workspace snapshot file.');
      }
      const dataFolder = await ensureLocalDataFolderHandle();
      if (!dataFolder) return;
      const removable = dataFolder as FileSystemDirectoryHandle & {
        removeEntry?: (name: string) => Promise<void>;
      };
      await removable.removeEntry?.(externalId);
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
  fetchImpl: typeof fetch = fetch
): StorageProvider {
  switch (providerId) {
    case 'none':
      return createUnconfiguredStorageProvider();
    case 'onedrive':
      return createOneDriveStorageProvider(fetchImpl);
    case 'dropbox':
      return createDropboxStorageProvider(fetchImpl);
    case 'local-folder':
      return createLocalFolderStorageProvider();
    case 'google-drive':
    default:
      return createGoogleDriveStorageProvider(fetchImpl);
  }
}

export interface AutoSyncController {
  scheduleSave: (snapshot: WorkspaceBackupSnapshot) => Promise<void>;
  flushNow: () => Promise<void>;
  pullRemoteIfNewer: () => Promise<WorkspaceBackupSnapshot | null>;
  getStatus: () => SyncStatus;
  hasUnsyncedChanges: () => boolean;
  setPaused: (paused: boolean) => void;
  isPaused: () => boolean;
  destroy: () => void;
}

export function attachUnsavedChangesGuard(params: {
  hasUnsyncedChanges: boolean;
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

  const checkOnline = (): boolean => {
    if (params.isOnline) return params.isOnline();
    return typeof navigator === 'undefined' ? true : navigator.onLine;
  };

  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    if (checkOnline()) {
      params.onBeforeUnloadFlush?.();
    }
    event.preventDefault();
    event.returnValue = '';
  };

  win.addEventListener('beforeunload', handleBeforeUnload);
  return () => {
    win.removeEventListener('beforeunload', handleBeforeUnload);
  };
}

export function createAutoSyncController(params: {
  workspaceKey: string;
  provider: StorageProvider;
  debounceMs?: number;
  initialPaused?: boolean;
  onStatusChange?: (status: SyncStatus) => void;
  onUnsyncedChange?: (hasUnsyncedChanges: boolean) => void;
  isOnline?: () => boolean;
}): AutoSyncController {
  const debounceMs = params.debounceMs ?? 5000;
  let status: SyncStatus = params.provider.getSyncStatus();
  let unsyncedChanges = false;
  let paused = Boolean(params.initialPaused);
  let timer: ReturnType<typeof setTimeout> | null = null;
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

  const scheduleFollowUpTimer = () => {
    if (destroyed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      void flushNow();
    }, debounceMs);
  };

  const runFlush = async () => {
    if (destroyed) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    const cached: CachedWorkspaceRecord | null = await loadCachedWorkspace(params.workspaceKey);
    if (destroyed) return;

    const hasDirtyCached = Boolean(
      cached && (cached.dirty || cached.localRevision > cached.syncedRevision)
    );
    if (cached && !hasDirtyCached && cached.syncedRevision >= latestQueuedRevision) {
      pendingSnapshot = null;
      setUnsynced(false);
      return;
    }
    const snapshot = pendingSnapshot ?? (hasDirtyCached ? cached?.snapshot ?? null : null);
    if (!snapshot) {
      setUnsynced(false);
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
      const targetRev = latestQueuedRevision || cached?.localRevision || 1;
      await markWorkspaceSynced({
        workspaceKey: params.workspaceKey,
        syncedRevision: targetRev,
        activeProviderId: 'none',
      });
      if (destroyed) return;
      pendingSnapshot = null;
      setStatus('idle');
      setUnsynced(false);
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
      if (err instanceof StorageAuthExpiredError) {
        setStatus('needs-reconnect');
      } else {
        setStatus(checkOnline() ? 'error' : 'offline-queued');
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

  const handleOnline = () => {
    if (destroyed || paused) return;
    if (unsyncedChanges || pendingSnapshot !== null) {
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
          void flushNow();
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
      // Ignore IndexedDB warm-up errors
    });

  return {
    async scheduleSave(snapshot: WorkspaceBackupSnapshot) {
      if (destroyed) return;
      pendingSnapshot = snapshot;
      const cached = await queueLocalWorkspaceEdit({
        workspaceKey: params.workspaceKey,
        snapshot,
        activeProviderId: params.provider.id,
      });
      if (destroyed) return;
      latestQueuedRevision = cached.localRevision;

      if (params.provider.id === 'none') {
        await markWorkspaceSynced({
          workspaceKey: params.workspaceKey,
          syncedRevision: cached.localRevision,
          activeProviderId: 'none',
        });
        pendingSnapshot = null;
        setUnsynced(false);
        setStatus(checkOnline() ? 'idle' : 'offline-queued');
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
    async pullRemoteIfNewer() {
      const local = await loadCachedWorkspace(params.workspaceKey);
      if (params.provider.id === 'none' || !params.provider.isConnected()) {
        return local?.snapshot ?? null;
      }
      const remote = await params.provider.loadWorkspace();
      paused = false;
      if (remote.snapshot && shouldOverwriteLocalWithRemote(local, remote.remoteUpdatedAt)) {
        pendingSnapshot = null;
        setUnsynced(false);
        return remote.snapshot;
      }
      return local?.snapshot ?? remote.snapshot;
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
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    },
  };
}
