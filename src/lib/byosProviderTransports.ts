import {
  ByosFileTransport,
  ByosReadResult,
  ByosTransportError,
  ByosTransportFileEntry,
  ByosWriteResult,
  discoverStorageFolder,
  FolderDiscoveryResult,
  loadPartitionedWorkspace,
  migrateLegacySnapshotToPartitioned,
  recoverAndRepairWorkspace,
  savePartitionedWorkspace,
  sha256Hex,
  utf8ByteLength,
} from './byosPartitionEngine';
import type { StorageProviderId, WorkspaceBackupSnapshot } from '../types/crm';
import {
  getValidGoogleToken,
  refreshGoogleDriveAccessToken,
  clearInMemoryGoogleToken,
} from './googleWorkspaceAuth';
import {
  loadLocalDirectoryHandle,
  saveLocalDirectoryHandle,
} from './indexedDbStore';
import {
  createStorageProvider,
  DRIVE_FOLDER_NAME,
  externalTokenStore,
  sanitizeWorkspaceFolderSlug,
  StorageAuthExpiredError,
  StorageLoadResult,
  StorageProvider,
  StorageSaveResult,
} from './storageProviders';

const RESUMABLE_THRESHOLD_BYTES = 256 * 1024;

let googleRefreshInFlight: Promise<string> | null = null;

export function isLocalFolderApiSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  );
}

function parseRetryAfterMs(headerVal: string | null, attempt: number): number {
  if (headerVal) {
    const secs = Number(headerVal);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(30_000, Math.max(100, secs * 1000)) + Math.floor(Math.random() * 200);
    }
    const parsedDate = Date.parse(headerVal);
    if (!Number.isNaN(parsedDate)) {
      return Math.min(30_000, Math.max(100, parsedDate - Date.now())) + Math.floor(Math.random() * 200);
    }
  }
  return Math.min(16_000, 400 * Math.pow(2, attempt)) + Math.floor(Math.random() * 250);
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchWithByosRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  maxRetries = 3
): Promise<Response> {
  let attempt = 0;
  while (true) {
    const resp = await fetchImpl(url, init);
    if ((resp.status === 429 || resp.status === 503) && attempt < maxRetries) {
      const waitMs = parseRetryAfterMs(resp.headers.get('Retry-After'), attempt);
      attempt += 1;
      await sleepMs(waitMs);
      continue;
    }
    if (resp.status === 429) {
      const waitMs = parseRetryAfterMs(resp.headers.get('Retry-After'), attempt);
      throw new ByosTransportError(
        'rate_limited',
        'Storage provider rate limit reached. Sync will retry automatically.',
        { status: 429, retryAfterMs: waitMs }
      );
    }
    return resp;
  }
}

async function classifyHttpFailure(resp: Response, providerLabel: string): Promise<never> {
  const body = await resp.text().catch(() => '');
  if (resp.status === 401) {
    throw new ByosTransportError('auth_expired', `${providerLabel} authorization expired.`, {
      status: 401,
    });
  }
  if (resp.status === 412) {
    throw new ByosTransportError(
      'conflict',
      `${providerLabel} detected a concurrent modification (ETag 412 mismatch).`,
      { status: 412 }
    );
  }
  if (
    resp.status === 507 ||
    /storageQuotaExceeded|insufficientQuota|insufficient_space|quotaExceeded/i.test(body)
  ) {
    throw new ByosTransportError(
      'quota_exceeded',
      `${providerLabel} storage quota exceeded. Free up space in your cloud drive.`,
      { status: 507 }
    );
  }
  if (resp.status === 403 && /insufficientPermissions|readOnly|read_only|cannotWrite/i.test(body)) {
    throw new ByosTransportError(
      'read_only',
      `${providerLabel} folder is read-only. Grant write permissions to sync CRM updates.`,
      { status: 403 }
    );
  }
  if (resp.status === 404) {
    throw new ByosTransportError('not_found', `${providerLabel} resource not found.`, {
      status: 404,
    });
  }
  throw new Error(`${providerLabel} request failed (${resp.status}): ${body.slice(0, 140)}`);
}

// ============================================================================
// Google Drive Transport (drive.file + If-Match ETag + Resumable > 256 KB)
// ============================================================================

export function createGoogleDriveByosTransport(
  fetchImpl: typeof fetch = fetch,
  workspaceId?: string
): ByosFileTransport {
  const slug = sanitizeWorkspaceFolderSlug(workspaceId);
  const folderIdCache = new Map<string, string>();
  const fileMetaCache = new Map<string, { id: string; etag?: string }>();

  const getTokenDeduplicated = async (forceRefresh = false): Promise<string> => {
    if (!forceRefresh) {
      const tok = getValidGoogleToken();
      if (tok) return tok;
    }
    if (!googleRefreshInFlight) {
      googleRefreshInFlight = refreshGoogleDriveAccessToken(fetchImpl)
        .then((res) => res.accessToken)
        .catch((err) => {
          clearInMemoryGoogleToken();
          throw new ByosTransportError(
            'auth_expired',
            err instanceof Error ? err.message : 'Google Drive session expired.',
            { status: 401 }
          );
        })
        .finally(() => {
          googleRefreshInFlight = null;
        });
    }
    return googleRefreshInFlight;
  };

  const withToken = async <T>(fn: (token: string) => Promise<T>): Promise<T> => {
    const hadMem = Boolean(getValidGoogleToken());
    const tok = await getTokenDeduplicated(false);
    try {
      return await fn(tok);
    } catch (err) {
      if (
        (err instanceof StorageAuthExpiredError ||
          (err instanceof ByosTransportError && err.code === 'auth_expired')) &&
        hadMem
      ) {
        const fresh = await getTokenDeduplicated(true);
        return fn(fresh);
      }
      throw err;
    }
  };

  const findOrCreateFolder = async (
    token: string,
    name: string,
    parentId?: string
  ): Promise<string> => {
    const cacheKey = `${parentId || 'root'}/${name}`;
    const cached = folderIdCache.get(cacheKey);
    if (cached) return cached;

    const qParts = [
      `name='${name.replace(/'/g, "\\'")}'`,
      `mimeType='application/vnd.google-apps.folder'`,
      `trashed=false`,
    ];
    if (parentId) qParts.push(`'${parentId}' in parents`);
    const resp = await fetchWithByosRetry(
      fetchImpl,
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(qParts.join(' and '))}&spaces=drive&fields=files(id,name)&pageSize=1`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) await classifyHttpFailure(resp, 'Google Drive');
    const json = (await resp.json()) as { files?: Array<{ id?: string }> };
    if (json.files?.[0]?.id) {
      folderIdCache.set(cacheKey, json.files[0].id);
      return json.files[0].id;
    }

    const createResp = await fetchWithByosRetry(
      fetchImpl,
      'https://www.googleapis.com/drive/v3/files?fields=id',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name,
          mimeType: 'application/vnd.google-apps.folder',
          ...(parentId ? { parents: [parentId] } : {}),
        }),
      }
    );
    if (!createResp.ok) await classifyHttpFailure(createResp, 'Google Drive');
    const created = (await createResp.json()) as { id: string };
    folderIdCache.set(cacheKey, created.id);
    return created.id;
  };

  const resolveFolderPath = async (token: string, relativeDirParts: string[]): Promise<string> => {
    let current = await findOrCreateFolder(token, DRIVE_FOLDER_NAME);
    if (slug) {
      current = await findOrCreateFolder(token, slug, current);
    }
    for (const part of relativeDirParts) {
      if (!part) continue;
      current = await findOrCreateFolder(token, part, current);
    }
    return current;
  };

  const parseRelPath = (relativePath: string) => {
    const cleaned = relativePath.replace(/^\/+/, '');
    const parts = cleaned.split('/');
    const fileName = parts.pop() || cleaned;
    return { dirParts: parts, fileName };
  };

  const lookupFile = async (
    token: string,
    relativePath: string
  ): Promise<{ id: string; modifiedTime?: string; versionToken?: string } | null> => {
    const { dirParts, fileName } = parseRelPath(relativePath);
    const parentId = await resolveFolderPath(token, dirParts);
    const q = encodeURIComponent(
      `name='${fileName.replace(/'/g, "\\'")}' and '${parentId}' in parents and trashed=false`
    );
    const resp = await fetchWithByosRetry(
      fetchImpl,
      `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,modifiedTime,version,headRevisionId)&pageSize=1`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) await classifyHttpFailure(resp, 'Google Drive');
    const json = (await resp.json()) as {
      files?: Array<{ id?: string; modifiedTime?: string; version?: string; headRevisionId?: string }>;
    };
    const f = json.files?.[0];
    if (!f?.id) return null;
    const versionToken = f.headRevisionId || f.version || f.modifiedTime;
    fileMetaCache.set(relativePath, { id: f.id, etag: versionToken });
    return { id: f.id, modifiedTime: f.modifiedTime, versionToken };
  };

  return {
    providerId: 'google-drive',
    async listFiles(prefix?: string): Promise<ByosTransportFileEntry[]> {
      return withToken(async (token) => {
        const prefixParts = prefix ? prefix.replace(/\/+$/, '').split('/').filter(Boolean) : [];
        const folderId = await resolveFolderPath(token, prefixParts);
        const q = encodeURIComponent(
          `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed=false`
        );
        const resp = await fetchWithByosRetry(
          fetchImpl,
          `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,size,modifiedTime,version)&pageSize=1000`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!resp.ok) await classifyHttpFailure(resp, 'Google Drive');
        const json = (await resp.json()) as {
          files?: Array<{ id?: string; name?: string; size?: string; modifiedTime?: string; version?: string }>;
        };
        const prefixJoin = prefixParts.length ? `${prefixParts.join('/')}/` : '';
        return (json.files || [])
          .filter((f) => Boolean(f.name))
          .map((f) => ({
            path: `${prefixJoin}${f.name}`,
            sizeBytes: Number(f.size) || 0,
            modifiedAt: f.modifiedTime,
            versionToken: f.version || f.modifiedTime,
          }));
      });
    },
    async readFile(relativePath: string): Promise<ByosReadResult | null> {
      return withToken(async (token) => {
        const found = await lookupFile(token, relativePath);
        if (!found) return null;
        const resp = await fetchWithByosRetry(
          fetchImpl,
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(found.id)}?alt=media`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (resp.status === 404) return null;
        if (!resp.ok) await classifyHttpFailure(resp, 'Google Drive');
        const etag = resp.headers.get('ETag') || found.versionToken;
        const content = await resp.text();
        return {
          content,
          versionToken: etag || undefined,
          modifiedAt: found.modifiedTime,
        };
      });
    },
    async writeFileConditional(
      relativePath: string,
      content: string,
      expectedVersionToken?: string | null
    ): Promise<ByosWriteResult> {
      return withToken(async (token) => {
        const { dirParts, fileName } = parseRelPath(relativePath);
        const parentId = await resolveFolderPath(token, dirParts);
        const existing = await lookupFile(token, relativePath);

        if (expectedVersionToken === null && existing) {
          throw new ByosTransportError('conflict', `File ${relativePath} already exists on Google Drive.`);
        }
        if (
          typeof expectedVersionToken === 'string' &&
          existing?.versionToken &&
          existing.versionToken !== expectedVersionToken
        ) {
          throw new ByosTransportError(
            'conflict',
            `Google Drive file ${relativePath} changed concurrently.`
          );
        }

        const byteLen = utf8ByteLength(content);
        if (existing) {
          const headers: Record<string, string> = {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          };
          if (typeof expectedVersionToken === 'string') {
            headers['If-Match'] = expectedVersionToken;
          }
          if (byteLen > RESUMABLE_THRESHOLD_BYTES) {
            const initResp = await fetchWithByosRetry(
              fetchImpl,
              `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=resumable&fields=id,modifiedTime,version,headRevisionId`,
              {
                method: 'PATCH',
                headers: {
                  ...headers,
                  'X-Upload-Content-Type': 'application/json',
                  'X-Upload-Content-Length': String(byteLen),
                },
                body: JSON.stringify({ name: fileName }),
              }
            );
            if (!initResp.ok) await classifyHttpFailure(initResp, 'Google Drive');
            const uploadUri = initResp.headers.get('Location');
            if (uploadUri) {
              const putResp = await fetchWithByosRetry(fetchImpl, uploadUri, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: content,
              });
              if (!putResp.ok) await classifyHttpFailure(putResp, 'Google Drive');
              const meta = (await putResp.json()) as {
                modifiedTime?: string;
                version?: string;
                headRevisionId?: string;
              };
              return {
                versionToken: meta.headRevisionId || meta.version || meta.modifiedTime,
                modifiedAt: meta.modifiedTime,
              };
            }
          }

          const resp = await fetchWithByosRetry(
            fetchImpl,
            `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=media&fields=id,modifiedTime,version,headRevisionId`,
            {
              method: 'PATCH',
              headers,
              body: content,
            }
          );
          if (!resp.ok) await classifyHttpFailure(resp, 'Google Drive');
          const meta = (await resp.json()) as {
            modifiedTime?: string;
            version?: string;
            headRevisionId?: string;
          };
          return {
            versionToken: meta.headRevisionId || meta.version || meta.modifiedTime,
            modifiedAt: meta.modifiedTime,
          };
        }

        const boundary = 'veylo_part_boundary_4c8';
        const metadata = JSON.stringify({
          name: fileName,
          parents: [parentId],
          mimeType: 'application/json',
        });
        const multipart =
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
        const resp = await fetchWithByosRetry(
          fetchImpl,
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime,version,headRevisionId',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body: multipart,
          }
        );
        if (!resp.ok) await classifyHttpFailure(resp, 'Google Drive');
        const meta = (await resp.json()) as {
          id?: string;
          modifiedTime?: string;
          version?: string;
          headRevisionId?: string;
        };
        return {
          versionToken: meta.headRevisionId || meta.version || meta.modifiedTime,
          modifiedAt: meta.modifiedTime,
        };
      });
    },
    async deleteFile(relativePath: string): Promise<void> {
      await withToken(async (token) => {
        const existing = await lookupFile(token, relativePath);
        if (!existing) return;
        const resp = await fetchWithByosRetry(
          fetchImpl,
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existing.id)}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }
        );
        if (resp.status === 404) return;
        if (!resp.ok) await classifyHttpFailure(resp, 'Google Drive');
        fileMetaCache.delete(relativePath);
      });
    },
  };
}

// ============================================================================
// Microsoft OneDrive Transport (Graph AppFolder + If-Match ETag)
// ============================================================================

export function createOneDriveByosTransport(
  fetchImpl: typeof fetch = fetch,
  workspaceId?: string
): ByosFileTransport {
  const slug = sanitizeWorkspaceFolderSlug(workspaceId);
  const basePath = slug ? `${DRIVE_FOLDER_NAME}/${slug}` : DRIVE_FOLDER_NAME;

  const requireToken = () => {
    const tok = externalTokenStore.getOneDriveToken();
    if (!tok) {
      throw new ByosTransportError('auth_expired', 'Microsoft OneDrive session expired.', {
        status: 401,
      });
    }
    return tok;
  };

  return {
    providerId: 'onedrive',
    async listFiles(prefix?: string): Promise<ByosTransportFileEntry[]> {
      const token = requireToken();
      const target = prefix ? `${basePath}/${prefix.replace(/^\/+|\/+$/g, '')}` : basePath;
      const resp = await fetchWithByosRetry(
        fetchImpl,
        `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${target}:/children?$top=1000`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (resp.status === 404) return [];
      if (!resp.ok) await classifyHttpFailure(resp, 'OneDrive');
      const json = (await resp.json()) as {
        value?: Array<{
          name?: string;
          size?: number;
          eTag?: string;
          lastModifiedDateTime?: string;
          folder?: unknown;
        }>;
      };
      const prefixClean = prefix ? `${prefix.replace(/^\/+|\/+$/g, '')}/` : '';
      return (json.value || [])
        .filter((f) => Boolean(f.name && !f.folder))
        .map((f) => ({
          path: `${prefixClean}${f.name}`,
          sizeBytes: Number(f.size) || 0,
          versionToken: f.eTag,
          modifiedAt: f.lastModifiedDateTime,
        }));
    },
    async readFile(relativePath: string): Promise<ByosReadResult | null> {
      const token = requireToken();
      const cleanPath = relativePath.replace(/^\/+/, '');
      const metaResp = await fetchWithByosRetry(
        fetchImpl,
        `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (metaResp.status === 404) return null;
      if (!metaResp.ok) await classifyHttpFailure(metaResp, 'OneDrive');
      const meta = (await metaResp.json()) as {
        eTag?: string;
        lastModifiedDateTime?: string;
        '@microsoft.graph.downloadUrl'?: string;
      };
      const contentResp = await fetchWithByosRetry(
        fetchImpl,
        meta['@microsoft.graph.downloadUrl'] ||
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}:/content`,
        meta['@microsoft.graph.downloadUrl']
          ? {}
          : { headers: { Authorization: `Bearer ${token}` } }
      );
      if (contentResp.status === 404) return null;
      if (!contentResp.ok) await classifyHttpFailure(contentResp, 'OneDrive');
      return {
        content: await contentResp.text(),
        versionToken: meta.eTag || contentResp.headers.get('ETag') || undefined,
        modifiedAt: meta.lastModifiedDateTime,
      };
    },
    async writeFileConditional(
      relativePath: string,
      content: string,
      expectedVersionToken?: string | null
    ): Promise<ByosWriteResult> {
      const token = requireToken();
      const cleanPath = relativePath.replace(/^\/+/, '');
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      };
      if (typeof expectedVersionToken === 'string') {
        headers['If-Match'] = expectedVersionToken;
      } else if (expectedVersionToken === null) {
        headers['If-None-Match'] = '*';
      }
      const resp = await fetchWithByosRetry(
        fetchImpl,
        `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}:/content`,
        {
          method: 'PUT',
          headers,
          body: content,
        }
      );
      if (!resp.ok) await classifyHttpFailure(resp, 'OneDrive');
      const meta = (await resp.json()) as { eTag?: string; lastModifiedDateTime?: string };
      return {
        versionToken: meta.eTag,
        modifiedAt: meta.lastModifiedDateTime,
      };
    },
    async deleteFile(relativePath: string): Promise<void> {
      const token = requireToken();
      const cleanPath = relativePath.replace(/^\/+/, '');
      const resp = await fetchWithByosRetry(
        fetchImpl,
        `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }
      );
      if (resp.status === 404) return;
      if (!resp.ok) await classifyHttpFailure(resp, 'OneDrive');
    },
  };
}

// ============================================================================
// Dropbox Transport (AppFolder + rev update conflict check)
// ============================================================================

export function createDropboxByosTransport(
  fetchImpl: typeof fetch = fetch,
  workspaceId?: string
): ByosFileTransport {
  const slug = sanitizeWorkspaceFolderSlug(workspaceId);
  const basePath = slug ? `/${DRIVE_FOLDER_NAME}/${slug}` : `/${DRIVE_FOLDER_NAME}`;

  const requireToken = () => {
    const tok = externalTokenStore.getDropboxToken();
    if (!tok) {
      throw new ByosTransportError('auth_expired', 'Dropbox session expired.', { status: 401 });
    }
    return tok;
  };

  return {
    providerId: 'dropbox',
    async listFiles(prefix?: string): Promise<ByosTransportFileEntry[]> {
      const token = requireToken();
      const target = prefix ? `${basePath}/${prefix.replace(/^\/+|\/+$/g, '')}` : basePath;
      const resp = await fetchWithByosRetry(
        fetchImpl,
        'https://api.dropboxapi.com/2/files/list_folder',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ path: target, recursive: true }),
        }
      );
      if (resp.status === 409) return [];
      if (!resp.ok) await classifyHttpFailure(resp, 'Dropbox');
      const json = (await resp.json()) as {
        entries?: Array<{
          '.tag'?: string;
          path_display?: string;
          size?: number;
          rev?: string;
          server_modified?: string;
        }>;
      };
      return (json.entries || [])
        .filter((e) => e['.tag'] === 'file' && e.path_display)
        .map((e) => ({
          path: String(e.path_display).replace(new RegExp(`^${basePath}/?`, 'i'), ''),
          sizeBytes: e.size,
          versionToken: e.rev,
          modifiedAt: e.server_modified,
        }));
    },
    async readFile(relativePath: string): Promise<ByosReadResult | null> {
      const token = requireToken();
      const targetPath = `${basePath}/${relativePath.replace(/^\/+/, '')}`;
      const resp = await fetchWithByosRetry(
        fetchImpl,
        'https://content.dropboxapi.com/2/files/download',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Dropbox-API-Arg': JSON.stringify({ path: targetPath }),
          },
        }
      );
      if (resp.status === 409) {
        const body = await resp.text().catch(() => '');
        if (!body || body.includes('not_found')) return null;
        throw new Error(`Dropbox download failed (409): ${body.slice(0, 120)}`);
      }
      if (!resp.ok) await classifyHttpFailure(resp, 'Dropbox');
      const apiResultHeader = resp.headers.get('Dropbox-API-Result');
      let meta: { rev?: string; server_modified?: string } = {};
      if (apiResultHeader) {
        try {
          meta = JSON.parse(apiResultHeader) as { rev?: string; server_modified?: string };
        } catch {
          meta = {};
        }
      }
      return {
        content: await resp.text(),
        versionToken: meta.rev,
        modifiedAt: meta.server_modified,
      };
    },
    async writeFileConditional(
      relativePath: string,
      content: string,
      expectedVersionToken?: string | null
    ): Promise<ByosWriteResult> {
      const token = requireToken();
      const targetPath = `${basePath}/${relativePath.replace(/^\/+/, '')}`;
      const mode: unknown =
        typeof expectedVersionToken === 'string' && expectedVersionToken
          ? { '.tag': 'update', update: expectedVersionToken }
          : expectedVersionToken === null
            ? 'add'
            : 'overwrite';
      const resp = await fetchWithByosRetry(
        fetchImpl,
        'https://content.dropboxapi.com/2/files/upload',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Dropbox-API-Arg': JSON.stringify({
              path: targetPath,
              mode,
              mute: true,
            }),
            'Content-Type': 'application/octet-stream',
          },
          body: content,
        }
      );
      if (resp.status === 409) {
        const errBody = await resp.text().catch(() => '');
        if (/insufficient_space/i.test(errBody)) {
          throw new ByosTransportError('quota_exceeded', 'Dropbox space limit reached.');
        }
        if (/conflict/i.test(errBody)) {
          throw new ByosTransportError(
            'conflict',
            `Dropbox rev conflict while updating ${relativePath}.`
          );
        }
        throw new Error(`Dropbox write failed (409): ${errBody.slice(0, 140)}`);
      }
      if (!resp.ok) await classifyHttpFailure(resp, 'Dropbox');
      const meta = (await resp.json()) as { rev?: string; server_modified?: string };
      return {
        versionToken: meta.rev,
        modifiedAt: meta.server_modified,
      };
    },
    async deleteFile(relativePath: string): Promise<void> {
      const token = requireToken();
      const targetPath = `${basePath}/${relativePath.replace(/^\/+/, '')}`;
      const resp = await fetchWithByosRetry(
        fetchImpl,
        'https://api.dropboxapi.com/2/files/delete_v2',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ path: targetPath }),
        }
      );
      if (resp.status === 409) return;
      if (!resp.ok) await classifyHttpFailure(resp, 'Dropbox');
    },
  };
}

// ============================================================================
// Local / Synced Folder Transport (File System Access API + SHA-256 Conflict Check)
// ============================================================================

export function createLocalFolderByosTransport(options: {
  workspaceId?: string;
  rootHandle?: FileSystemDirectoryHandle | null;
} = {}): ByosFileTransport {
  const slug = sanitizeWorkspaceFolderSlug(options.workspaceId);
  const handleKey = slug || '__default__';
  let cachedWorkspaceDir: FileSystemDirectoryHandle | null = null;

  const resolveWorkspaceDir = async (
    requestWrite: boolean
  ): Promise<FileSystemDirectoryHandle> => {
    if (cachedWorkspaceDir) return cachedWorkspaceDir;
    const handle = options.rootHandle || (await loadLocalDirectoryHandle(handleKey));
    if (!handle) {
      throw new ByosTransportError(
        'auth_expired',
        'Local folder handle not connected. Re-select your local folder in Settings.'
      );
    }
    const permCapable = handle as FileSystemDirectoryHandle & {
      queryPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
      requestPermission?: (desc: { mode: 'read' | 'readwrite' }) => Promise<PermissionState>;
    };
    const desiredMode = requestWrite ? 'readwrite' : 'read';
    if (permCapable.queryPermission) {
      let state = await permCapable.queryPermission({ mode: desiredMode });
      if (state === 'prompt' && permCapable.requestPermission) {
        state = await permCapable.requestPermission({ mode: desiredMode });
      }
      if (state === 'denied') {
        throw new ByosTransportError(
          requestWrite ? 'read_only' : 'auth_expired',
          requestWrite
            ? 'Local folder write permission was denied (read-only mode).'
            : 'Local folder permission was revoked.'
        );
      }
    }

    await saveLocalDirectoryHandle(handleKey, handle);
    const dataDir = await handle.getDirectoryHandle(DRIVE_FOLDER_NAME, { create: requestWrite });
    cachedWorkspaceDir = slug
      ? await dataDir.getDirectoryHandle(slug, { create: requestWrite })
      : dataDir;
    return cachedWorkspaceDir;
  };

  const getSubDirAndFile = async (
    relativePath: string,
    createDirs: boolean
  ): Promise<{ dir: FileSystemDirectoryHandle; fileName: string }> => {
    const baseDir = await resolveWorkspaceDir(createDirs);
    const parts = relativePath.replace(/^\/+/, '').split('/');
    const fileName = parts.pop() || relativePath;
    let current = baseDir;
    for (const part of parts) {
      if (!part) continue;
      current = await current.getDirectoryHandle(part, { create: createDirs });
    }
    return { dir: current, fileName };
  };

  return {
    providerId: 'local-folder',
    async listFiles(prefix?: string): Promise<ByosTransportFileEntry[]> {
      const baseDir = await resolveWorkspaceDir(false);
      const out: ByosTransportFileEntry[] = [];
      const walk = async (dir: FileSystemDirectoryHandle, relPrefix: string) => {
        const iterable = dir as FileSystemDirectoryHandle & {
          values?: () => AsyncIterableIterator<FileSystemHandle>;
        };
        if (!iterable.values) return;
        for await (const entry of iterable.values()) {
          const entryPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (entry.kind === 'directory') {
            await walk(entry as FileSystemDirectoryHandle, entryPath);
          } else {
            if (!prefix || entryPath.startsWith(prefix)) {
              const file = await (entry as FileSystemFileHandle).getFile();
              out.push({
                path: entryPath,
                sizeBytes: file.size,
                modifiedAt: new Date(file.lastModified).toISOString(),
              });
            }
          }
        }
      };
      await walk(baseDir, '');
      return out.sort((a, b) => a.path.localeCompare(b.path));
    },
    async readFile(relativePath: string): Promise<ByosReadResult | null> {
      try {
        const { dir, fileName } = await getSubDirAndFile(relativePath, false);
        const fh = await dir.getFileHandle(fileName);
        const file = await fh.getFile();
        const content = await file.text();
        const sha = await sha256Hex(content);
        return {
          content,
          versionToken: `${file.lastModified}:${sha}`,
          modifiedAt: new Date(file.lastModified).toISOString(),
        };
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        if (name === 'NotFoundError') return null;
        throw err;
      }
    },
    async writeFileConditional(
      relativePath: string,
      content: string,
      expectedVersionToken?: string | null
    ): Promise<ByosWriteResult> {
      const { dir, fileName } = await getSubDirAndFile(relativePath, true);

      // Pre-write conflict detection using lastModified + SHA-256 token
      let currentToken: string | null = null;
      try {
        const existingHandle = await dir.getFileHandle(fileName);
        const existingFile = await existingHandle.getFile();
        const existingText = await existingFile.text();
        const existingSha = await sha256Hex(existingText);
        currentToken = `${existingFile.lastModified}:${existingSha}`;
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        if (name !== 'NotFoundError') throw err;
      }

      if (expectedVersionToken === null && currentToken !== null) {
        throw new ByosTransportError(
          'conflict',
          `Local file ${relativePath} already exists.`
        );
      }
      if (
        typeof expectedVersionToken === 'string' &&
        currentToken !== null &&
        currentToken !== expectedVersionToken
      ) {
        throw new ByosTransportError(
          'conflict',
          `Local file ${relativePath} was modified outside this session.`
        );
      }

      try {
        const fh = await dir.getFileHandle(fileName, { create: true });
        const writable = await fh.createWritable();
        await writable.write(content);
        await writable.close();
        const updatedFile = await fh.getFile();
        const newSha = await sha256Hex(content);
        return {
          versionToken: `${updatedFile.lastModified}:${newSha}`,
          modifiedAt: new Date(updatedFile.lastModified).toISOString(),
        };
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        if (name === 'NotAllowedError') {
          throw new ByosTransportError(
            'read_only',
            'Local folder permission is read-only. Re-grant write access.'
          );
        }
        if (name === 'QuotaExceededError') {
          throw new ByosTransportError('quota_exceeded', 'Local disk quota exceeded.');
        }
        throw err;
      }
    },
    async deleteFile(relativePath: string): Promise<void> {
      try {
        const { dir, fileName } = await getSubDirAndFile(relativePath, false);
        const removable = dir as FileSystemDirectoryHandle & {
          removeEntry?: (name: string) => Promise<void>;
        };
        await removable.removeEntry?.(fileName);
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        if (name === 'NotFoundError') return;
        throw err;
      }
    },
  };
}

export function createByosTransportForProvider(
  providerId: StorageProviderId,
  fetchImpl: typeof fetch = fetch,
  workspaceId?: string
): ByosFileTransport | null {
  switch (providerId) {
    case 'google-drive':
      return createGoogleDriveByosTransport(fetchImpl, workspaceId);
    case 'onedrive':
      return createOneDriveByosTransport(fetchImpl, workspaceId);
    case 'dropbox':
      return createDropboxByosTransport(fetchImpl, workspaceId);
    case 'local-folder':
      return createLocalFolderByosTransport({ workspaceId });
    case 'none':
    default:
      return null;
  }
}

export interface PartitionedStorageProvider extends StorageProvider {
  discoverFolder(): Promise<FolderDiscoveryResult>;
  migrateLegacySnapshot(
    legacySnapshot: WorkspaceBackupSnapshot,
    legacyFileName?: string
  ): Promise<StorageSaveResult>;
  getLastManifestVersionToken(): string | null;
  setLastManifestVersionToken(token: string | null): void;
}

export function createPartitionedStorageProvider(params: {
  providerId: StorageProviderId;
  workspaceId: string;
  accountId?: string;
  fetchImpl?: typeof fetch;
  onLegacyDetected?: (discovery: FolderDiscoveryResult) => void;
}): PartitionedStorageProvider {
  const fetchImpl = params.fetchImpl ?? fetch;
  const baseProvider = createStorageProvider(params.providerId, fetchImpl, params.workspaceId);
  const transport = createByosTransportForProvider(
    params.providerId,
    fetchImpl,
    params.workspaceId
  );
  let lastManifestVersionToken: string | null = null;
  let recoveredOnBoot = false;

  const ensureTransport = (): ByosFileTransport => {
    if (!transport) {
      throw new ByosTransportError(
        'auth_expired',
        'No external BYOS storage provider configured.'
      );
    }
    return transport;
  };

  return {
    id: baseProvider.id,
    label: baseProvider.label,
    isConnected: () => baseProvider.isConnected(),
    connect: (opts) => baseProvider.connect(opts),
    disconnect: () => {
      lastManifestVersionToken = null;
      recoveredOnBoot = false;
      return baseProvider.disconnect();
    },
    getSyncStatus: () => baseProvider.getSyncStatus(),
    listFiles: baseProvider.listFiles ? () => baseProvider.listFiles!() : undefined,
    uploadFile: baseProvider.uploadFile
      ? (f, opts) => baseProvider.uploadFile!(f, opts)
      : undefined,
    downloadFileBlob: baseProvider.downloadFileBlob
      ? (id, opts) => baseProvider.downloadFileBlob!(id, opts)
      : undefined,
    deleteFile: baseProvider.deleteFile
      ? (id, opts) => baseProvider.deleteFile!(id, opts)
      : undefined,
    getLastManifestVersionToken: () => lastManifestVersionToken,
    setLastManifestVersionToken: (token: string | null) => {
      lastManifestVersionToken = token ?? null;
    },
    async discoverFolder(): Promise<FolderDiscoveryResult> {
      const t = ensureTransport();
      return discoverStorageFolder(t, params.workspaceId, params.accountId);
    },
    async migrateLegacySnapshot(
      legacySnapshot: WorkspaceBackupSnapshot,
      legacyFileName?: string
    ): Promise<StorageSaveResult> {
      const t = ensureTransport();
      const res = await migrateLegacySnapshotToPartitioned(t, legacySnapshot, {
        workspaceId: params.workspaceId,
        accountId: params.accountId,
        legacyFileName,
      });
      lastManifestVersionToken = res.manifestVersionToken ?? null;
      return {
        remoteFileId: 'manifest.json',
        remoteUpdatedAt: res.manifest.updatedAt,
      };
    },
    async loadWorkspace(): Promise<StorageLoadResult> {
      if (!transport) return { snapshot: null };
      const discovery = await discoverStorageFolder(
        transport,
        params.workspaceId,
        params.accountId
      );
      if (discovery.mode === 'partitioned') {
        if (!discovery.workspaceIdMatch) {
          throw new ByosTransportError(
            'workspace_mismatch',
            `Connected folder belongs to workspace "${discovery.existingWorkspaceId}", not "${params.workspaceId}".`
          );
        }
        if (!discovery.accountIdMatch) {
          throw new ByosTransportError(
            'account_mismatch',
            'Connected folder belongs to a different account.'
          );
        }
        if (!recoveredOnBoot) {
          recoveredOnBoot = true;
          await recoverAndRepairWorkspace(transport, params.workspaceId).catch(() => undefined);
        }
        const loaded = await loadPartitionedWorkspace(transport, params.workspaceId);
        if (!loaded) return { snapshot: null };
        lastManifestVersionToken = loaded.manifestVersionToken ?? null;
        return {
          snapshot: loaded.snapshot,
          remoteFileId: 'manifest.json',
          remoteUpdatedAt: loaded.manifest.updatedAt,
        };
      }
      if (discovery.mode === 'legacy-detected' && discovery.legacySnapshot) {
        // Prompt user before migrating instead of silently converting/deleting legacy file
        params.onLegacyDetected?.(discovery);
        return {
          snapshot: discovery.legacySnapshot,
          remoteFileId: discovery.legacyFileName,
          remoteUpdatedAt: discovery.legacySnapshot.exportedAt,
        };
      }
      return { snapshot: null };
    },
    async saveWorkspace(snapshot: WorkspaceBackupSnapshot): Promise<StorageSaveResult> {
      if (!transport) {
        return { remoteUpdatedAt: new Date().toISOString() };
      }
      const saved = await savePartitionedWorkspace(transport, snapshot, {
        workspaceId: params.workspaceId,
        accountId: params.accountId,
        expectedManifestVersionToken: lastManifestVersionToken,
      });
      lastManifestVersionToken = saved.manifestVersionToken ?? null;
      return {
        remoteFileId: 'manifest.json',
        remoteUpdatedAt: saved.manifest.updatedAt,
      };
    },
  };
}
