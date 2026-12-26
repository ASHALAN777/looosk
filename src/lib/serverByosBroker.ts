import {
  AttachmentValidationError,
  buildAttachmentRelativePath,
  canCallerAccessLinkedEntity,
  canCallerDeleteAttachment,
  filterVisibleFileLinksForCaller,
  generateAttachmentId,
  mergeFileLinksConcurrent,
  normalizeLinkedEntityType,
  validateAttachmentFileMeta,
} from './byosAttachmentPolicy.ts';
import {
  ByosFileTransport,
  ByosReadResult,
  ByosTransportError,
  ByosTransportFileEntry,
  ByosWriteResult,
  loadPartitionedWorkspace,
  savePartitionedWorkspace,
  utf8ByteLength,
} from './byosPartitionEngine.ts';
import {
  type CloudByosProviderId,
  GoogleByosTokenStore,
} from './googleByosTokens.ts';
export type { CloudByosProviderId };
import type { ByosWorkspaceCoordinator } from './byosExclusivity.ts';
import {
  DRIVE_FOLDER_NAME,
  parseSafeRelativePath,
  sanitizeWorkspaceFolderSlug,
} from './storageProviders.ts';
import type {
  CompanyCustomRole,
  LeadAssignmentRecord,
  MemberRevenueAttestation,
  OwnershipTransferCoordination,
  ScopedShareCoordination,
} from './teamHubService.ts';
import type {
  AttachmentOrphanRecoveryRecord,
  CrmFileLink,
  CrmFileLinkedEntityType,
  TeamNotificationItem,
  TeamSettingsDoc,
  WorkspaceBackupSnapshot,
} from '../types/crm.ts';

export type ByosPersistenceMode =
  | 'cloud_byos_server_brokered'
  | 'single_device_local_only'
  | 'byos_disconnected';

export interface TeamHubByosBundle {
  schemaVersion: 2;
  workspaceId: string;
  customRoles: CompanyCustomRole[];
  memberCustomRoleAssignments: Record<string, string | null>;
  leadAssignments: LeadAssignmentRecord[];
  roundRobinCursor: number;
  teamNotifications: TeamNotificationItem[];
  attestations: MemberRevenueAttestation[];
  completedShareHistory: ScopedShareCoordination[];
  completedTransferHistory: OwnershipTransferCoordination[];
  pendingShares?: ScopedShareCoordination[];
  pendingTransfers?: OwnershipTransferCoordination[];
  updatedAt: string;
}

export interface TeamHubByosPersistenceAdapter {
  getPersistenceMode: (workspaceId: string, storageProvider?: string) => Promise<{
    mode: ByosPersistenceMode;
    provider: CloudByosProviderId | 'local-folder' | 'none';
  }>;
  loadTeamHubBundle: (workspaceId: string) => Promise<{
    mode: ByosPersistenceMode;
    provider: CloudByosProviderId | null;
    bundle: TeamHubByosBundle | null;
    teamSettings: TeamSettingsDoc | null;
  }>;
  saveTeamHubBundle: (
    workspaceId: string,
    bundle: TeamHubByosBundle,
    teamSettings?: TeamSettingsDoc
  ) => Promise<{ saved: boolean; mode: ByosPersistenceMode; provider: CloudByosProviderId | null }>;
}

export interface ServerBinaryUploadParams {
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  bodyStream: ReadableStream<Uint8Array> | Uint8Array | Buffer;
}

export interface ServerBinaryUploadResult {
  externalId: string;
  relativePath: string;
  sizeBytes: number;
  modifiedAt: string;
}

export interface ServerBinaryDownloadResult {
  stream: ReadableStream<Uint8Array> | null;
  arrayBufferFallback?: () => Promise<ArrayBuffer>;
  contentType?: string;
  contentLength?: number;
}

export interface ServerCloudByosTransport extends ByosFileTransport {
  uploadBinaryStream(params: ServerBinaryUploadParams): Promise<ServerBinaryUploadResult>;
  downloadBinaryStream(params: {
    externalId: string;
    relativePath?: string;
  }): Promise<ServerBinaryDownloadResult>;
  deleteBinaryFile(params: { externalId: string; relativePath?: string }): Promise<void>;
}

export interface ServerByosBrokerOptions {
  tokenStore: GoogleByosTokenStore;
  byosCoordinator?: ByosWorkspaceCoordinator;
  oauthFetch?: typeof fetch;
  getOAuthCreds?: () => {
    googleClientId?: string;
    googleClientSecret?: string;
    microsoftClientId?: string;
    microsoftClientSecret?: string;
    microsoftTenantId?: string;
    dropboxClientId?: string;
    dropboxClientSecret?: string;
  };
  transportFactory?: (
    workspaceId: string,
    provider: CloudByosProviderId
  ) => Promise<ByosFileTransport | ServerCloudByosTransport | null>;
}

export class ByosBrokerError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ByosBrokerError';
    this.status = status;
    this.code = code;
  }
}

export class ByosAttachmentCommitError extends ByosBrokerError {
  cleanedUp: boolean;
  recoveryRecord: AttachmentOrphanRecoveryRecord;
  constructor(
    message: string,
    details: { cleanedUp: boolean; recoveryRecord: AttachmentOrphanRecoveryRecord }
  ) {
    super(502, 'ATTACHMENT_METADATA_COMMIT_FAILED', message);
    this.name = 'ByosAttachmentCommitError';
    this.cleanedUp = details.cleanedUp;
    this.recoveryRecord = details.recoveryRecord;
  }
}

const BYOS_DEFAULT_MAX_RETRIES = 3;
const BYOS_DEFAULT_ATTEMPT_TIMEOUT_MS = 15_000;
const BYOS_DEFAULT_TOTAL_DEADLINE_MS = 30_000;
const BYOS_DEFAULT_MAX_RETRY_WAIT_MS = 8_000;
const BYOS_PROVIDER_CONCURRENCY = Math.max(
  4,
  Math.min(128, Number(process.env.BYOS_PROVIDER_MAX_CONCURRENCY) || 32)
);
const BYOS_PROVIDER_MAX_WAIT_QUEUE = Math.max(
  16,
  Math.min(1024, Number(process.env.BYOS_PROVIDER_MAX_WAIT_QUEUE) || 256)
);
const BYOS_PROVIDER_QUEUE_TIMEOUT_MS = 5_000;
const BYOS_FOLDER_CACHE_MAX_ENTRIES = 512;
const BYOS_FOLDER_CACHE_TTL_MS = 5 * 60_000;

export function parseByosRetryAfterMs(
  headerVal: string | null,
  attempt: number,
  maxWaitMs = BYOS_DEFAULT_MAX_RETRY_WAIT_MS
): number {
  const jitter = Math.floor(Math.random() * 200);
  if (headerVal) {
    const secs = Number(headerVal);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(maxWaitMs, Math.max(50, secs * 1000)) + jitter;
    }
    const parsedDate = Date.parse(headerVal);
    if (!Number.isNaN(parsedDate)) {
      return Math.min(maxWaitMs, Math.max(50, parsedDate - Date.now())) + jitter;
    }
  }
  const exp = Math.min(maxWaitMs, 250 * Math.pow(2, attempt));
  return Math.max(50, Math.round(exp * (0.6 + Math.random() * 0.4)));
}

class BoundedLruTtlCache<V> {
  private readonly store = new Map<string, { value: V; expiresAtMs: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number
  ) {}

  get(key: string, nowMs = Date.now()): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAtMs <= nowMs) {
      this.store.delete(key);
      return undefined;
    }
    // Touch for LRU ordering
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, nowMs = Date.now()): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    }
    while (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
    this.store.set(key, { value, expiresAtMs: nowMs + this.ttlMs });
  }
}

class ProviderConcurrencySemaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(
    private readonly provider: CloudByosProviderId,
    private readonly maxConcurrent: number,
    private readonly maxWaitQueue: number,
    private readonly acquireTimeoutMs: number
  ) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      if (this.waiters.length >= this.maxWaitQueue) {
        throw new ByosBrokerError(
          429,
          'BYOS_PROVIDER_BUSY',
          `${this.provider} storage broker is temporarily busy. Please retry shortly.`
        );
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = this.waiters.findIndex((w) => w.timer === timer);
          if (idx !== -1) this.waiters.splice(idx, 1);
          reject(
            new ByosBrokerError(
              429,
              'BYOS_PROVIDER_BUSY',
              `Timed out waiting for ${this.provider} storage slot.`
            )
          );
        }, this.acquireTimeoutMs);
        timer.unref?.();
        this.waiters.push({ resolve, reject, timer });
      });
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active = Math.max(0, this.active - 1);
      const next = this.waiters.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve();
      }
    }
  }
}

const providerSemaphores: Record<CloudByosProviderId, ProviderConcurrencySemaphore> = {
  'google-drive': new ProviderConcurrencySemaphore(
    'google-drive',
    BYOS_PROVIDER_CONCURRENCY,
    BYOS_PROVIDER_MAX_WAIT_QUEUE,
    BYOS_PROVIDER_QUEUE_TIMEOUT_MS
  ),
  onedrive: new ProviderConcurrencySemaphore(
    'onedrive',
    BYOS_PROVIDER_CONCURRENCY,
    BYOS_PROVIDER_MAX_WAIT_QUEUE,
    BYOS_PROVIDER_QUEUE_TIMEOUT_MS
  ),
  dropbox: new ProviderConcurrencySemaphore(
    'dropbox',
    BYOS_PROVIDER_CONCURRENCY,
    BYOS_PROVIDER_MAX_WAIT_QUEUE,
    BYOS_PROVIDER_QUEUE_TIMEOUT_MS
  ),
};

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

export async function serverFetchWithByosRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  options?: {
    provider?: CloudByosProviderId;
    maxRetries?: number;
    perAttemptTimeoutMs?: number;
    totalDeadlineMs?: number;
    /** Set false for non-idempotent or single-use streaming uploads. */
    retryable?: boolean;
  }
): Promise<Response> {
  const maxRetries = options?.retryable === false ? 0 : (options?.maxRetries ?? BYOS_DEFAULT_MAX_RETRIES);
  const perAttemptTimeoutMs = options?.perAttemptTimeoutMs ?? BYOS_DEFAULT_ATTEMPT_TIMEOUT_MS;
  const totalDeadlineMs = options?.totalDeadlineMs ?? BYOS_DEFAULT_TOTAL_DEADLINE_MS;
  const deadlineAt = Date.now() + totalDeadlineMs;
  const semaphore = options?.provider ? providerSemaphores[options.provider] : null;

  const execAttempt = async (): Promise<Response> => {
    let attempt = 0;
    while (true) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new ByosBrokerError(
          504,
          'BYOS_TIMEOUT',
          'Cloud storage request exceeded total retry deadline.'
        );
      }
      const attemptTimeout = Math.min(perAttemptTimeoutMs, Math.max(50, remainingMs));
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), attemptTimeout);
      timeoutId.unref?.();
      try {
        const resp = await fetchImpl(url, {
          ...init,
          signal: init.signal ?? controller.signal,
        });
        if (isRetryableStatus(resp.status) && attempt < maxRetries) {
          const waitMs = parseByosRetryAfterMs(resp.headers.get('Retry-After'), attempt);
          const timeLeft = deadlineAt - Date.now();
          if (waitMs < timeLeft) {
            attempt += 1;
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
        }
        if (resp.status === 429) {
          const retryAfterMs = parseByosRetryAfterMs(resp.headers.get('Retry-After'), attempt);
          throw new ByosTransportError(
            'rate_limited',
            'Cloud storage provider rate limit reached. Please retry shortly.',
            { status: 429, retryAfterMs }
          );
        }
        return resp;
      } catch (err) {
        if (err instanceof ByosTransportError || err instanceof ByosBrokerError) throw err;
        const isAbort =
          err instanceof Error && (err.name === 'AbortError' || /abort|timeout/i.test(err.message));
        if (attempt < maxRetries && Date.now() < deadlineAt - 100) {
          const waitMs = parseByosRetryAfterMs(null, attempt);
          if (waitMs < deadlineAt - Date.now()) {
            attempt += 1;
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
        }
        if (isAbort) {
          throw new ByosBrokerError(
            504,
            'BYOS_TIMEOUT',
            'Cloud storage request timed out before completion.'
          );
        }
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }
    }
  };

  return semaphore ? semaphore.run(execAttempt) : execAttempt();
}

export function createFullServerCloudByosTransport(params: {
  workspaceId: string;
  provider: CloudByosProviderId;
  accessToken: string;
  fetchImpl?: typeof fetch;
}): ServerCloudByosTransport {
  const rawFetchImpl = params.fetchImpl ?? fetch;
  const slug = sanitizeWorkspaceFolderSlug(params.workspaceId);
  const fetchImpl = (url: string, init: RequestInit = {}, retryable = true) =>
    serverFetchWithByosRetry(rawFetchImpl, url, init, {
      provider: params.provider,
      retryable,
      perAttemptTimeoutMs: retryable ? BYOS_DEFAULT_ATTEMPT_TIMEOUT_MS : 60_000,
      totalDeadlineMs: retryable ? BYOS_DEFAULT_TOTAL_DEADLINE_MS : 65_000,
    });

  if (params.provider === 'google-drive') {
    const folderIdCache = new BoundedLruTtlCache<string>(
      BYOS_FOLDER_CACHE_MAX_ENTRIES,
      BYOS_FOLDER_CACHE_TTL_MS
    );
    const findOrCreateFolder = async (name: string, parentId?: string): Promise<string> => {
      const key = `${parentId || 'root'}/${name}`;
      const cached = folderIdCache.get(key);
      if (cached) return cached;
      const parts = [
        `name='${name.replace(/'/g, "\\'")}'`,
        `mimeType='application/vnd.google-apps.folder'`,
        `trashed=false`,
      ];
      if (parentId) parts.push(`'${parentId}' in parents`);
      const listResp = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(parts.join(' and '))}&spaces=drive&fields=files(id)&pageSize=1`,
        { headers: { Authorization: `Bearer ${params.accessToken}` } }
      );
      if (listResp.status === 401) {
        throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
      }
      if (!listResp.ok) {
        throw new Error(`Google Drive folder lookup failed (${listResp.status}).`);
      }
      const listJson = (await listResp.json()) as { files?: Array<{ id?: string }> };
      if (listJson.files?.[0]?.id) {
        folderIdCache.set(key, listJson.files[0].id);
        return listJson.files[0].id;
      }
      const createResp = await fetchImpl('https://www.googleapis.com/drive/v3/files?fields=id', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name,
          mimeType: 'application/vnd.google-apps.folder',
          ...(parentId ? { parents: [parentId] } : {}),
        }),
      });
      if (!createResp.ok) {
        throw new Error(`Google Drive folder creation failed (${createResp.status}).`);
      }
      const created = (await createResp.json()) as { id: string };
      folderIdCache.set(key, created.id);
      return created.id;
    };

    const resolveDirId = async (dirParts: string[]): Promise<string> => {
      let cur = await findOrCreateFolder(DRIVE_FOLDER_NAME);
      if (slug) cur = await findOrCreateFolder(slug, cur);
      for (const part of dirParts) {
        if (!part) continue;
        cur = await findOrCreateFolder(part, cur);
      }
      return cur;
    };

    const parseRel = (relPath: string) => {
      const clean = relPath.replace(/^\/+/, '');
      const parts = clean.split('/');
      const fileName = parts.pop() || clean;
      return { dirParts: parts, fileName };
    };

    const lookup = async (relPath: string) => {
      const { dirParts, fileName } = parseRel(relPath);
      const parentId = await resolveDirId(dirParts);
      const q = encodeURIComponent(
        `name='${fileName.replace(/'/g, "\\'")}' and '${parentId}' in parents and trashed=false`
      );
      const resp = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,modifiedTime,version,headRevisionId)&pageSize=1`,
        { headers: { Authorization: `Bearer ${params.accessToken}` } }
      );
      if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
      if (!resp.ok) throw new Error(`Google Drive file lookup failed (${resp.status}).`);
      const json = (await resp.json()) as {
        files?: Array<{ id?: string; modifiedTime?: string; version?: string; headRevisionId?: string }>;
      };
      const f = json.files?.[0];
      return {
        parentId,
        fileName,
        file: f?.id
          ? {
              id: f.id,
              modifiedTime: f.modifiedTime,
              versionToken: f.headRevisionId || f.version || f.modifiedTime,
            }
          : null,
      };
    };

    return {
      providerId: 'google-drive',
      async listFiles(prefix?: string): Promise<ByosTransportFileEntry[]> {
        const parts = prefix ? prefix.replace(/\/+$/, '').split('/').filter(Boolean) : [];
        const folderId = await resolveDirId(parts);
        const q = encodeURIComponent(
          `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed=false`
        );
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,size,modifiedTime,version)&pageSize=1000`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
        if (!resp.ok) return [];
        const json = (await resp.json()) as {
          files?: Array<{ name?: string; size?: string; modifiedTime?: string; version?: string }>;
        };
        const pJoin = parts.length ? `${parts.join('/')}/` : '';
        return (json.files || [])
          .filter((f) => Boolean(f.name))
          .map((f) => ({
            path: `${pJoin}${f.name}`,
            sizeBytes: Number(f.size) || 0,
            modifiedAt: f.modifiedTime,
            versionToken: f.version || f.modifiedTime,
          }));
      },
      async readFile(relPath): Promise<ByosReadResult | null> {
        const { file } = await lookup(relPath);
        if (!file) return null;
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 404) return null;
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
        if (!resp.ok) throw new Error(`Google Drive media read failed (${resp.status}).`);
        return {
          content: await resp.text(),
          versionToken: resp.headers.get('ETag') || file.versionToken,
          modifiedAt: file.modifiedTime,
        };
      },
      async writeFileConditional(relPath, content, expectedVersionToken): Promise<ByosWriteResult> {
        const { parentId, fileName, file } = await lookup(relPath);
        if (expectedVersionToken === null && file) {
          throw new ByosTransportError('conflict', `File ${relPath} already exists.`);
        }
        if (
          typeof expectedVersionToken === 'string' &&
          file?.versionToken &&
          file.versionToken !== expectedVersionToken
        ) {
          throw new ByosTransportError('conflict', `File ${relPath} changed concurrently.`);
        }
        if (file) {
          const headers: Record<string, string> = {
            Authorization: `Bearer ${params.accessToken}`,
            'Content-Type': 'application/json',
          };
          if (typeof expectedVersionToken === 'string') headers['If-Match'] = expectedVersionToken;
          const resp = await fetchImpl(
            `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(file.id)}?uploadType=media&fields=id,modifiedTime,version,headRevisionId`,
            { method: 'PATCH', headers, body: content }
          );
          if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
          if (!resp.ok) throw new Error(`Google Drive update failed (${resp.status}).`);
          const meta = (await resp.json()) as { modifiedTime?: string; version?: string; headRevisionId?: string };
          return { versionToken: meta.headRevisionId || meta.version || meta.modifiedTime, modifiedAt: meta.modifiedTime };
        }
        const boundary = 'veylo_srv_boundary_8x2';
        const metadata = JSON.stringify({ name: fileName, parents: [parentId], mimeType: 'application/json' });
        const multipart =
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
        const resp = await fetchImpl(
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime,version,headRevisionId',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${params.accessToken}`,
              'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body: multipart,
          }
        );
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
        if (!resp.ok) throw new Error(`Google Drive create failed (${resp.status}).`);
        const meta = (await resp.json()) as { modifiedTime?: string; version?: string; headRevisionId?: string };
        return { versionToken: meta.headRevisionId || meta.version || meta.modifiedTime, modifiedAt: meta.modifiedTime };
      },
      async deleteFile(relPath): Promise<void> {
        const { file } = await lookup(relPath);
        if (!file) return;
        await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
      },
      async uploadBinaryStream(upload): Promise<ServerBinaryUploadResult> {
        const { dirParts, targetFileName, cleanRelativePath } = parseSafeRelativePath(
          upload.relativePath,
          upload.relativePath
        );
        const parentId = await resolveDirId(dirParts);
        const existing = await lookup(cleanRelativePath);
        const initUrl = existing.file
          ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing.file.id)}?uploadType=resumable&fields=id,name,mimeType,size,modifiedTime`
          : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,modifiedTime';
        const initResp = await fetchImpl(initUrl, {
          method: existing.file ? 'PATCH' : 'POST',
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': upload.mimeType,
            'X-Upload-Content-Length': String(upload.sizeBytes),
          },
          body: JSON.stringify(
            existing.file
              ? { name: targetFileName, mimeType: upload.mimeType }
              : { name: targetFileName, parents: [parentId], mimeType: upload.mimeType }
          ),
        });
        if (initResp.status === 401) {
          throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
        }
        if (!initResp.ok) {
          throw new Error(`Google Drive upload session initiation failed (${initResp.status}).`);
        }
        const uploadUri = initResp.headers.get('Location');
        let meta: { id?: string; size?: string | number; modifiedTime?: string } = {};
        if (uploadUri) {
          const putResp = await fetchImpl(
            uploadUri,
            {
              method: 'PUT',
              headers: {
                'Content-Type': upload.mimeType,
                'Content-Length': String(upload.sizeBytes),
              },
              body: upload.bodyStream as unknown as BodyInit,
              duplex: 'half',
            } as RequestInit,
            false
          );
          if (putResp.status === 401) {
            throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
          }
          if (!putResp.ok) {
            throw new Error(`Google Drive resumable binary upload failed (${putResp.status}).`);
          }
          meta = (await putResp.json().catch(() => ({}))) as typeof meta;
        } else {
          meta = (await initResp.json().catch(() => ({}))) as typeof meta;
        }
        if (!meta.id && !existing.file?.id) {
          throw new Error('Google Drive did not return a file identifier for the uploaded attachment.');
        }
        return {
          externalId: meta.id || existing.file!.id,
          relativePath: cleanRelativePath,
          sizeBytes: Number(meta.size) || upload.sizeBytes,
          modifiedAt: meta.modifiedTime || new Date().toISOString(),
        };
      },
      async downloadBinaryStream({ externalId, relativePath }): Promise<ServerBinaryDownloadResult> {
        let targetId = externalId;
        if ((!targetId || targetId.startsWith('attachments/')) && relativePath) {
          const found = await lookup(relativePath);
          if (!found.file?.id) {
            throw new ByosTransportError('not_found', 'Binary file not found on Google Drive.');
          }
          targetId = found.file.id;
        }
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(targetId)}?alt=media`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 401) {
          throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
        }
        if (resp.status === 404) {
          throw new ByosTransportError('not_found', 'Attachment binary not found on Google Drive.');
        }
        if (resp.status === 429) {
          const ra = Number(resp.headers.get('Retry-After')) || 30;
          throw new ByosTransportError('rate_limited', 'Google Drive rate limit exceeded.', { retryAfterMs: ra * 1000 });
        }
        if (resp.status === 507) {
          throw new ByosTransportError('quota_exceeded', 'Google Drive storage quota exceeded.');
        }
        if (!resp.ok) {
          throw new Error(`Google Drive attachment download failed (${resp.status}).`);
        }
        return {
          stream: resp.body,
          arrayBufferFallback: () => resp.arrayBuffer(),
          contentType: resp.headers.get('content-type') || undefined,
          contentLength: Number(resp.headers.get('content-length')) || undefined,
        };
      },
      async deleteBinaryFile({ externalId, relativePath }): Promise<void> {
        let targetId = externalId;
        if ((!targetId || targetId.startsWith('attachments/')) && relativePath) {
          const found = await lookup(relativePath);
          if (!found.file?.id) return;
          targetId = found.file.id;
        }
        const resp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(targetId)}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 401) {
          throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
        }
        if (!resp.ok && resp.status !== 404) {
          throw new Error(`Google Drive attachment deletion failed (${resp.status}).`);
        }
      },
    };
  }

  if (params.provider === 'onedrive') {
    const basePath = slug ? `${DRIVE_FOLDER_NAME}/${slug}` : DRIVE_FOLDER_NAME;
    const verifiedFolderPaths = new BoundedLruTtlCache<true>(
      BYOS_FOLDER_CACHE_MAX_ENTRIES,
      BYOS_FOLDER_CACHE_TTL_MS
    );
    return {
      providerId: 'onedrive',
      async listFiles(prefix?: string) {
        const target = prefix ? `${basePath}/${prefix.replace(/^\/+|\/+$/g, '')}` : basePath;
        const resp = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${target}:/children?$top=1000`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 404) return [];
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner OneDrive session expired.');
        if (!resp.ok) return [];
        const json = (await resp.json()) as {
          value?: Array<{ name?: string; size?: number; eTag?: string; lastModifiedDateTime?: string; folder?: unknown }>;
        };
        const pClean = prefix ? `${prefix.replace(/^\/+|\/+$/g, '')}/` : '';
        return (json.value || [])
          .filter((f) => Boolean(f.name && !f.folder))
          .map((f) => ({
            path: `${pClean}${f.name}`,
            sizeBytes: Number(f.size) || 0,
            versionToken: f.eTag,
            modifiedAt: f.lastModifiedDateTime,
          }));
      },
      async readFile(relPath) {
        const cleanPath = relPath.replace(/^\/+/, '');
        const resp = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}:/content`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (resp.status === 404) return null;
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner OneDrive session expired.');
        if (!resp.ok) throw new Error(`OneDrive read failed (${resp.status}).`);
        return {
          content: await resp.text(),
          versionToken: resp.headers.get('ETag') || undefined,
        };
      },
      async writeFileConditional(relPath, content, expectedVersionToken) {
        const cleanPath = relPath.replace(/^\/+/, '');
        const headers: Record<string, string> = {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        };
        if (typeof expectedVersionToken === 'string') headers['If-Match'] = expectedVersionToken;
        else if (expectedVersionToken === null) headers['If-None-Match'] = '*';
        const resp = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}:/content`,
          { method: 'PUT', headers, body: content }
        );
        if (resp.status === 412) throw new ByosTransportError('conflict', 'OneDrive ETag conflict.');
        if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner OneDrive session expired.');
        if (!resp.ok) throw new Error(`OneDrive write failed (${resp.status}).`);
        const meta = (await resp.json()) as { eTag?: string; lastModifiedDateTime?: string };
        return { versionToken: meta.eTag, modifiedAt: meta.lastModifiedDateTime };
      },
      async deleteFile(relPath) {
        const cleanPath = relPath.replace(/^\/+/, '');
        await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanPath}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
      },
      async uploadBinaryStream(upload): Promise<ServerBinaryUploadResult> {
        const { dirParts, cleanRelativePath } = parseSafeRelativePath(
          upload.relativePath,
          upload.relativePath
        );
        // Ensure nested folder path under AppFolder (cached per transport instance)
        let curPath = '';
        const ensureSegs = [DRIVE_FOLDER_NAME, ...(slug ? [slug] : []), ...dirParts];
        for (const seg of ensureSegs) {
          const nextPath = curPath ? `${curPath}/${seg}` : seg;
          if (!verifiedFolderPaths.get(nextPath)) {
            const checkResp = await fetchImpl(
              `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${nextPath
                .split('/')
                .map(encodeURIComponent)
                .join('/')}`,
              { headers: { Authorization: `Bearer ${params.accessToken}` } }
            );
            if (checkResp.status === 401) {
              throw new ByosTransportError('auth_expired', 'Owner OneDrive session expired.');
            }
            if (checkResp.status === 404) {
              const parentEndpoint = curPath
                ? `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${curPath
                    .split('/')
                    .map(encodeURIComponent)
                    .join('/')}:/children`
                : 'https://graph.microsoft.com/v1.0/me/drive/special/approot/children';
              await fetchImpl(parentEndpoint, {
                method: 'POST',
                headers: {
                  Authorization: `Bearer ${params.accessToken}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  name: seg,
                  folder: {},
                  '@microsoft.graph.conflictBehavior': 'fail',
                }),
              });
            }
            if (checkResp.ok || checkResp.status === 404) {
              verifiedFolderPaths.set(nextPath, true);
            }
          }
          curPath = nextPath;
        }
        const encodedRel = cleanRelativePath.split('/').map(encodeURIComponent).join('/');
        const resp = await fetchImpl(
          `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${encodedRel}:/content`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${params.accessToken}`,
              'Content-Type': upload.mimeType,
              'Content-Length': String(upload.sizeBytes),
            },
            body: upload.bodyStream as unknown as BodyInit,
            duplex: 'half',
          } as RequestInit,
          false
        );
        if (resp.status === 401) {
          throw new ByosTransportError('auth_expired', 'Owner OneDrive session expired.');
        }
        if (!resp.ok) {
          throw new Error(`OneDrive binary upload failed (${resp.status}).`);
        }
        const meta = (await resp.json()) as {
          id?: string;
          size?: number;
          lastModifiedDateTime?: string;
        };
        if (!meta.id) {
          throw new Error('OneDrive did not return an item identifier for the uploaded attachment.');
        }
        return {
          externalId: meta.id,
          relativePath: cleanRelativePath,
          sizeBytes: Number(meta.size) || upload.sizeBytes,
          modifiedAt: meta.lastModifiedDateTime || new Date().toISOString(),
        };
      },
      async downloadBinaryStream({ externalId, relativePath }): Promise<ServerBinaryDownloadResult> {
        const cleanRel = relativePath ? relativePath.replace(/^\/+/, '') : '';
        const url =
          (!externalId || externalId.startsWith('attachments/')) && cleanRel
            ? `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanRel
                .split('/')
                .map(encodeURIComponent)
                .join('/')}:/content`
            : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(externalId)}/content`;
        const resp = await fetchImpl(url, {
          headers: { Authorization: `Bearer ${params.accessToken}` },
        });
        if (resp.status === 401) {
          throw new ByosTransportError('auth_expired', 'Owner OneDrive session expired.');
        }
        if (resp.status === 404) {
          throw new ByosTransportError('not_found', 'Attachment binary not found on OneDrive.');
        }
        if (!resp.ok) {
          throw new Error(`OneDrive attachment download failed (${resp.status}).`);
        }
        return {
          stream: resp.body,
          arrayBufferFallback: () => resp.arrayBuffer(),
          contentType: resp.headers.get('content-type') || undefined,
          contentLength: Number(resp.headers.get('content-length')) || undefined,
        };
      },
      async deleteBinaryFile({ externalId, relativePath }): Promise<void> {
        const cleanRel = relativePath ? relativePath.replace(/^\/+/, '') : '';
        const url =
          (!externalId || externalId.startsWith('attachments/')) && cleanRel
            ? `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${basePath}/${cleanRel
                .split('/')
                .map(encodeURIComponent)
                .join('/')}`
            : `https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(externalId)}`;
        const resp = await fetchImpl(url, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${params.accessToken}` },
        });
        if (resp.status === 401) {
          throw new ByosTransportError('auth_expired', 'Owner OneDrive session expired.');
        }
        if (!resp.ok && resp.status !== 404) {
          throw new Error(`OneDrive attachment deletion failed (${resp.status}).`);
        }
      },
    };
  }

  const dbxBase = slug ? `/${DRIVE_FOLDER_NAME}/${slug}` : `/${DRIVE_FOLDER_NAME}`;
  return {
    providerId: 'dropbox',
    async listFiles(prefix?: string) {
      const target = prefix ? `${dbxBase}/${prefix.replace(/^\/+|\/+$/g, '')}` : dbxBase;
      const resp = await fetchImpl('https://api.dropboxapi.com/2/files/list_folder', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: target, recursive: true }),
      });
      if (resp.status === 409) return [];
      if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Dropbox session expired.');
      if (!resp.ok) return [];
      const json = (await resp.json()) as {
        entries?: Array<{ '.tag'?: string; path_display?: string; size?: number; rev?: string; server_modified?: string }>;
      };
      return (json.entries || [])
        .filter((e) => e['.tag'] === 'file' && e.path_display)
        .map((e) => ({
          path: String(e.path_display).replace(new RegExp(`^${dbxBase}/?`, 'i'), ''),
          sizeBytes: e.size,
          versionToken: e.rev,
          modifiedAt: e.server_modified,
        }));
    },
    async readFile(relPath) {
      const targetPath = `${dbxBase}/${relPath.replace(/^\/+/, '')}`;
      const resp = await fetchImpl('https://content.dropboxapi.com/2/files/download', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Dropbox-API-Arg': JSON.stringify({ path: targetPath }),
        },
      });
      if (resp.status === 409) {
        const body = await resp.text().catch(() => '');
        if (!body || body.includes('not_found')) return null;
      }
      if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Dropbox session expired.');
      if (!resp.ok) throw new Error(`Dropbox read failed (${resp.status}).`);
      const apiResult = resp.headers.get('Dropbox-API-Result');
      let meta: { rev?: string; server_modified?: string } = {};
      if (apiResult) {
        try {
          meta = JSON.parse(apiResult) as { rev?: string; server_modified?: string };
        } catch {
          meta = {};
        }
      }
      return { content: await resp.text(), versionToken: meta.rev, modifiedAt: meta.server_modified };
    },
    async writeFileConditional(relPath, content, expectedVersionToken) {
      const targetPath = `${dbxBase}/${relPath.replace(/^\/+/, '')}`;
      const mode: unknown =
        typeof expectedVersionToken === 'string' && expectedVersionToken
          ? { '.tag': 'update', update: expectedVersionToken }
          : expectedVersionToken === null
            ? 'add'
            : 'overwrite';
      const resp = await fetchImpl('https://content.dropboxapi.com/2/files/upload', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Dropbox-API-Arg': JSON.stringify({ path: targetPath, mode, mute: true }),
          'Content-Type': 'application/octet-stream',
        },
        body: content,
      });
      if (resp.status === 409) throw new ByosTransportError('conflict', 'Dropbox revision conflict.');
      if (resp.status === 401) throw new ByosTransportError('auth_expired', 'Owner Dropbox session expired.');
      if (!resp.ok) throw new Error(`Dropbox write failed (${resp.status}).`);
      const meta = (await resp.json()) as { rev?: string; server_modified?: string };
      return { versionToken: meta.rev, modifiedAt: meta.server_modified };
    },
    async deleteFile(relPath) {
      const targetPath = `${dbxBase}/${relPath.replace(/^\/+/, '')}`;
      await fetchImpl('https://api.dropboxapi.com/2/files/delete_v2', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: targetPath }),
      });
    },
    async uploadBinaryStream(upload): Promise<ServerBinaryUploadResult> {
      const { cleanRelativePath } = parseSafeRelativePath(
        upload.relativePath,
        upload.relativePath
      );
      const targetPath = `${dbxBase}/${cleanRelativePath}`;
      const resp = await fetchImpl(
        'https://content.dropboxapi.com/2/files/upload',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            'Dropbox-API-Arg': JSON.stringify({
              path: targetPath,
              mode: 'overwrite',
              mute: true,
            }),
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(upload.sizeBytes),
          },
          body: upload.bodyStream as unknown as BodyInit,
          duplex: 'half',
        } as RequestInit,
        false
      );
      if (resp.status === 401) {
        throw new ByosTransportError('auth_expired', 'Owner Dropbox session expired.');
      }
      if (resp.status === 429) {
        const ra = Number(resp.headers.get('Retry-After')) || 30;
        throw new ByosTransportError('rate_limited', 'Dropbox rate limit exceeded.', { retryAfterMs: ra * 1000 });
      }
      if (resp.status === 507) {
        throw new ByosTransportError('quota_exceeded', 'Dropbox storage quota exceeded.');
      }
      if (!resp.ok) {
        throw new Error(`Dropbox binary upload failed (${resp.status}).`);
      }
      const meta = (await resp.json()) as {
        path_display?: string;
        path_lower?: string;
        size?: number;
        server_modified?: string;
      };
      return {
        externalId: meta.path_display || meta.path_lower || targetPath,
        relativePath: cleanRelativePath,
        sizeBytes: Number(meta.size) || upload.sizeBytes,
        modifiedAt: meta.server_modified || new Date().toISOString(),
      };
    },
    async downloadBinaryStream({ externalId, relativePath }): Promise<ServerBinaryDownloadResult> {
      const targetPath =
        externalId && externalId.startsWith('/')
          ? externalId
          : `${dbxBase}/${(relativePath || externalId).replace(/^\/+/, '')}`;
      const resp = await fetchImpl('https://content.dropboxapi.com/2/files/download', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Dropbox-API-Arg': JSON.stringify({ path: targetPath }),
        },
      });
      if (resp.status === 401) {
        throw new ByosTransportError('auth_expired', 'Owner Dropbox session expired.');
      }
      if (resp.status === 409) {
        const errText = await resp.text().catch(() => '');
        if (!errText || errText.includes('not_found')) {
          throw new ByosTransportError('not_found', 'Attachment binary not found on Dropbox.');
        }
        throw new Error(`Dropbox download failed (409): ${errText.slice(0, 120)}`);
      }
      if (!resp.ok) {
        throw new Error(`Dropbox attachment download failed (${resp.status}).`);
      }
      return {
        stream: resp.body,
        arrayBufferFallback: () => resp.arrayBuffer(),
        contentType: resp.headers.get('content-type') || undefined,
        contentLength: Number(resp.headers.get('content-length')) || undefined,
      };
    },
    async deleteBinaryFile({ externalId, relativePath }): Promise<void> {
      const targetPath =
        externalId && externalId.startsWith('/')
          ? externalId
          : `${dbxBase}/${(relativePath || externalId).replace(/^\/+/, '')}`;
      const resp = await fetchImpl('https://api.dropboxapi.com/2/files/delete_v2', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ path: targetPath }),
      });
      if (resp.status === 401) {
        throw new ByosTransportError('auth_expired', 'Owner Dropbox session expired.');
      }
      if (!resp.ok && resp.status !== 409) {
        throw new Error(`Dropbox attachment deletion failed (${resp.status}).`);
      }
    },
  };
}

export function filterSnapshotForCallerVisibility(
  snapshot: WorkspaceBackupSnapshot,
  caller: { uid: string; role: string; isMaster?: boolean }
): WorkspaceBackupSnapshot {
  if (caller.isMaster || caller.role === 'master_admin' || caller.role === 'company_admin') {
    return snapshot;
  }
  const staffMode = snapshot.workspace?.staffVisibilityMode || 'all';
  const sanitizeNoteFields = <T extends Record<string, unknown>>(rec: T): T => {
    const clone = { ...rec };
    if ('privateWorkspaceNotes' in clone) {
      delete clone.privateWorkspaceNotes;
    }
    if ('internalOwnerOnlyNotes' in clone) {
      delete clone.internalOwnerOnlyNotes;
    }
    return clone;
  };
  const isVisible = (rec: Record<string, unknown>): boolean => {
    if (staffMode !== 'assigned') return true;
    const owner = typeof rec.ownerId === 'string' ? rec.ownerId : '';
    const assigned = typeof rec.assignedToUid === 'string' ? rec.assignedToUid : '';
    const shared = Array.isArray(rec.sharedWithUids) ? rec.sharedWithUids : [];
    return owner === caller.uid || assigned === caller.uid || shared.includes(caller.uid);
  };
  const filterArr = <T>(arr: T[]): T[] =>
    (arr || [])
      .filter((item) => isVisible(item as unknown as Record<string, unknown>))
      .map((item) => sanitizeNoteFields(item as unknown as Record<string, unknown>) as T);

  return {
    ...snapshot,
    ...(snapshot.workspace
      ? {
          workspace: {
            ...snapshot.workspace,
            fileLinks: filterVisibleFileLinksForCaller(snapshot, caller),
          },
        }
      : {}),
    companies: filterArr(snapshot.companies),
    contacts: filterArr(snapshot.contacts),
    deals: filterArr(snapshot.deals),
    activities: filterArr(snapshot.activities),
    campaigns: filterArr(snapshot.campaigns),
    quotes: filterArr(snapshot.quotes),
  };
}

function isServerBinaryTransport(
  transport: ByosFileTransport
): transport is ServerCloudByosTransport {
  const cand = transport as Partial<ServerCloudByosTransport>;
  return (
    typeof cand.uploadBinaryStream === 'function' &&
    typeof cand.downloadBinaryStream === 'function' &&
    typeof cand.deleteBinaryFile === 'function'
  );
}

async function readStreamToBuffer(
  stream: ReadableStream<Uint8Array> | Uint8Array | Buffer
): Promise<Uint8Array> {
  if (stream instanceof Uint8Array) return stream;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const TEAM_HUB_BUNDLE_PATH = 'meta/teamHub.json';
const TEAM_SETTINGS_PATH = 'meta/teamSettings.json';

export function createServerByosBroker(options: ServerByosBrokerOptions) {
  const fetchImpl = options.oauthFetch ?? fetch;

  const refreshInFlight = new Map<string, Promise<string | null>>();

  const refreshCloudAccessToken = async (
    stored: import('./googleByosTokens.ts').StoredGoogleByosToken
  ): Promise<string | null> => {
    const expiresMs = stored.accessTokenExpiresAtIso
      ? Date.parse(stored.accessTokenExpiresAtIso)
      : 0;
    if (stored.accessToken && (!expiresMs || expiresMs > Date.now() + 30_000)) {
      return stored.accessToken;
    }

    const dedupKey = `${stored.workspaceId}:${stored.provider}`;
    const existingRefresh = refreshInFlight.get(dedupKey);
    if (existingRefresh) {
      return existingRefresh;
    }

    const runRefresh = (async (): Promise<string | null> => {
      const creds = options.getOAuthCreds?.() || {};
      let refreshedToken: string | null = null;
      let refreshedExpiresIn = 3500;

      if (stored.provider === 'google-drive' && creds.googleClientId && creds.googleClientSecret && stored.refreshToken) {
        const resp = await serverFetchWithByosRetry(
          fetchImpl,
          'https://oauth2.googleapis.com/token',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: creds.googleClientId,
              client_secret: creds.googleClientSecret,
              refresh_token: stored.refreshToken,
              grant_type: 'refresh_token',
            }).toString(),
          },
          { provider: 'google-drive', maxRetries: 2, perAttemptTimeoutMs: 10_000, totalDeadlineMs: 18_000 }
        );
        if (resp.ok) {
          const data = (await resp.json().catch(() => ({}))) as {
            access_token?: string;
            expires_in?: number;
          };
          if (data.access_token) {
            refreshedToken = data.access_token;
            refreshedExpiresIn = Number(data.expires_in) || 3500;
          }
        }
      } else if (stored.provider === 'onedrive' && creds.microsoftClientId && stored.refreshToken) {
        const tenant = creds.microsoftTenantId || 'common';
        const resp = await serverFetchWithByosRetry(
          fetchImpl,
          `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: creds.microsoftClientId,
              ...(creds.microsoftClientSecret ? { client_secret: creds.microsoftClientSecret } : {}),
              refresh_token: stored.refreshToken,
              grant_type: 'refresh_token',
            }).toString(),
          },
          { provider: 'onedrive', maxRetries: 2, perAttemptTimeoutMs: 10_000, totalDeadlineMs: 18_000 }
        );
        if (resp.ok) {
          const data = (await resp.json().catch(() => ({}))) as {
            access_token?: string;
            expires_in?: number;
          };
          if (data.access_token) {
            refreshedToken = data.access_token;
            refreshedExpiresIn = Number(data.expires_in) || 3500;
          }
        }
      } else if (stored.provider === 'dropbox' && creds.dropboxClientId && creds.dropboxClientSecret && stored.refreshToken) {
        const resp = await serverFetchWithByosRetry(
          fetchImpl,
          'https://api.dropboxapi.com/oauth2/token',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: creds.dropboxClientId,
              client_secret: creds.dropboxClientSecret,
              refresh_token: stored.refreshToken,
              grant_type: 'refresh_token',
            }).toString(),
          },
          { provider: 'dropbox', maxRetries: 2, perAttemptTimeoutMs: 10_000, totalDeadlineMs: 18_000 }
        );
        if (resp.ok) {
          const data = (await resp.json().catch(() => ({}))) as {
            access_token?: string;
            expires_in?: number;
          };
          if (data.access_token) {
            refreshedToken = data.access_token;
            refreshedExpiresIn = Number(data.expires_in) || 3500;
          }
        }
      }

      if (refreshedToken) {
        await options.tokenStore
          .saveToken({
            workspaceId: stored.workspaceId,
            uid: stored.uid,
            email: stored.email,
            refreshToken: stored.refreshToken,
            provider: stored.provider,
            credentialScope: stored.credentialScope,
            accessToken: refreshedToken,
            accessTokenExpiresAtIso: new Date(Date.now() + refreshedExpiresIn * 1000).toISOString(),
          })
          .catch(() => undefined);
        return refreshedToken;
      }

      return stored.accessToken || null;
    })();

    refreshInFlight.set(dedupKey, runRefresh);
    try {
      return await runRefresh;
    } finally {
      refreshInFlight.delete(dedupKey);
    }
  };

  const resolveActiveCloudConnection = async (
    workspaceId: string
  ): Promise<{ provider: CloudByosProviderId; transport: ByosFileTransport } | null> => {
    let orderedProviders: CloudByosProviderId[] = ['google-drive', 'onedrive', 'dropbox'];
    if (options.byosCoordinator) {
      const status = await options.byosCoordinator.getStatus(workspaceId).catch(() => null);
      if (status) {
        if (status.activeProvider === 'local-folder') {
          return null;
        }
        if (
          status.activeProvider === 'google-drive' ||
          status.activeProvider === 'onedrive' ||
          status.activeProvider === 'dropbox'
        ) {
          orderedProviders = [status.activeProvider];
        } else if (status.activeProvider === 'none' && !options.transportFactory) {
          return null;
        }
      }
    }
    for (const provider of orderedProviders) {
      const stored = await options.tokenStore
        .getWorkspaceSharedToken({ workspaceId, provider })
        .catch(() => null);
      if (!stored) continue;
      if (options.transportFactory) {
        const customTransport = await options.transportFactory(workspaceId, provider);
        if (customTransport) return { provider, transport: customTransport };
      }
      const accessToken = await refreshCloudAccessToken(stored);
      if (!accessToken) continue;
      return {
        provider,
        transport: createFullServerCloudByosTransport({
          workspaceId,
          provider,
          accessToken,
          fetchImpl,
        }),
      };
    }
    if (options.transportFactory) {
      for (const provider of orderedProviders) {
        const customTransport = await options.transportFactory(workspaceId, provider);
        if (customTransport) return { provider, transport: customTransport };
      }
    }
    return null;
  };

  const workspaceLinkLocks = new Map<string, Promise<unknown>>();

  const withWorkspaceLock = async <T>(workspaceId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = workspaceLinkLocks.get(workspaceId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    workspaceLinkLocks.set(workspaceId, run);
    try {
      return await run;
    } finally {
      if (workspaceLinkLocks.get(workspaceId) === run) {
        workspaceLinkLocks.delete(workspaceId);
      }
    }
  };

  const teamHubAdapter: TeamHubByosPersistenceAdapter = {
    async getPersistenceMode(workspaceId, storageProvider) {
      const conn = await resolveActiveCloudConnection(workspaceId);
      if (conn) {
        return { mode: 'cloud_byos_server_brokered', provider: conn.provider };
      }
      if (storageProvider === 'local-folder') {
        return { mode: 'single_device_local_only', provider: 'local-folder' };
      }
      return { mode: 'byos_disconnected', provider: 'none' };
    },
    async loadTeamHubBundle(workspaceId) {
      const conn = await resolveActiveCloudConnection(workspaceId);
      if (!conn) {
        return {
          mode: 'byos_disconnected',
          provider: null,
          bundle: null,
          teamSettings: null,
        };
      }
      const [bundleRes, settingsRes] = await Promise.all([
        conn.transport.readFile(TEAM_HUB_BUNDLE_PATH).catch(() => null),
        conn.transport.readFile(TEAM_SETTINGS_PATH).catch(() => null),
      ]);
      let bundle: TeamHubByosBundle | null = null;
      let teamSettings: TeamSettingsDoc | null = null;
      if (bundleRes?.content) {
        try {
          bundle = JSON.parse(bundleRes.content) as TeamHubByosBundle;
        } catch {
          bundle = null;
        }
      }
      if (settingsRes?.content) {
        try {
          teamSettings = JSON.parse(settingsRes.content) as TeamSettingsDoc;
        } catch {
          teamSettings = null;
        }
      }
      return {
        mode: 'cloud_byos_server_brokered',
        provider: conn.provider,
        bundle,
        teamSettings,
      };
    },
    async saveTeamHubBundle(workspaceId, bundle, teamSettings) {
      return withWorkspaceLock(workspaceId, async () => {
        const conn = await resolveActiveCloudConnection(workspaceId);
        if (!conn) {
          return { saved: false, mode: 'byos_disconnected', provider: null };
        }
        await conn.transport.writeFileConditional(
          TEAM_HUB_BUNDLE_PATH,
          JSON.stringify(bundle)
        );
        if (teamSettings) {
          await conn.transport.writeFileConditional(
            TEAM_SETTINGS_PATH,
            JSON.stringify(teamSettings)
          );
        }
        return {
          saved: true,
          mode: 'cloud_byos_server_brokered',
          provider: conn.provider,
        };
      });
    },
  };

  const mutateBrokeredFileLinksWithRetry = async <T>(params: {
    workspaceId: string;
    mutate: (params: {
      snapshot: WorkspaceBackupSnapshot;
      conn: { provider: CloudByosProviderId; transport: ByosFileTransport };
    }) => {
      nextLinks: CrmFileLink[];
      result: T;
    };
  }): Promise<{
    provider: CloudByosProviderId;
    manifestVersionToken: string | null;
    fileLinks: CrmFileLink[];
    result: T;
  }> =>
    withWorkspaceLock(params.workspaceId, async () => {
      const conn = await resolveActiveCloudConnection(params.workspaceId);
      if (!conn) {
        throw new ByosBrokerError(
          404,
          'BYOS_CLOUD_DISCONNECTED',
          'Workspace owner Cloud BYOS storage is not connected.'
        );
      }
      const maxAttempts = 6;
      let lastError: unknown;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const loaded = await loadPartitionedWorkspace(conn.transport, params.workspaceId);
        if (!loaded) {
          throw new ByosBrokerError(
            409,
            'BYOS_WORKSPACE_NOT_INITIALIZED',
            'Sync workspace metadata to your Cloud BYOS folder before modifying attachments.'
          );
        }
        const mutation = params.mutate({ snapshot: loaded.snapshot, conn });
        const updatedSnapshot: WorkspaceBackupSnapshot = {
          ...loaded.snapshot,
          exportedAt: new Date().toISOString(),
          workspace: {
            ...loaded.snapshot.workspace,
            id: params.workspaceId,
            fileLinks: mutation.nextLinks,
          },
        };
        try {
          const saved = await savePartitionedWorkspace(conn.transport, updatedSnapshot, {
            workspaceId: params.workspaceId,
            expectedManifestVersionToken: loaded.manifestVersionToken ?? null,
          });
          return {
            provider: conn.provider,
            manifestVersionToken: saved.manifestVersionToken ?? null,
            fileLinks: mutation.nextLinks,
            result: mutation.result,
          };
        } catch (err) {
          lastError = err;
          if (err instanceof ByosTransportError && err.code === 'conflict' && attempt < maxAttempts - 1) {
            await new Promise((r) => setTimeout(r, 35 + Math.floor(Math.random() * 65)));
            continue;
          }
          throw err;
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new ByosBrokerError(409, 'BYOS_CONFLICT', 'Concurrent attachment metadata update conflict.');
    });

  const binaryUploadForTransport = async (
    transport: ByosFileTransport,
    upload: ServerBinaryUploadParams
  ): Promise<ServerBinaryUploadResult> => {
    if (isServerBinaryTransport(transport)) {
      return transport.uploadBinaryStream(upload);
    }
    const bytes = await readStreamToBuffer(upload.bodyStream);
    const encoded = Buffer.from(bytes).toString('base64');
    const writeRes = await transport.writeFileConditional(upload.relativePath, encoded);
    return {
      externalId: upload.relativePath,
      relativePath: upload.relativePath,
      sizeBytes: bytes.byteLength,
      modifiedAt: writeRes.modifiedAt || new Date().toISOString(),
    };
  };

  const binaryDownloadForTransport = async (
    transport: ByosFileTransport,
    target: { externalId: string; relativePath?: string }
  ): Promise<ServerBinaryDownloadResult> => {
    if (isServerBinaryTransport(transport)) {
      return transport.downloadBinaryStream(target);
    }
    const pathKey = target.relativePath || target.externalId;
    const readRes = await transport.readFile(pathKey);
    if (!readRes) {
      throw new ByosTransportError('not_found', 'Attachment binary not found.');
    }
    const buf = Buffer.from(readRes.content, 'base64');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(buf));
        controller.close();
      },
    });
    return {
      stream,
      arrayBufferFallback: async () =>
        buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      contentLength: buf.byteLength,
    };
  };

  const binaryDeleteForTransport = async (
    transport: ByosFileTransport,
    target: { externalId: string; relativePath?: string }
  ): Promise<void> => {
    if (isServerBinaryTransport(transport)) {
      await transport.deleteBinaryFile(target);
      return;
    }
    await transport.deleteFile(target.relativePath || target.externalId);
  };

  return {
    teamHubAdapter,
    resolveActiveCloudConnection,
    async uploadBinaryBuffer(
      transport: ByosFileTransport,
      relativePath: string,
      bytes: Uint8Array,
      mimeType = 'application/gzip'
    ): Promise<ServerBinaryUploadResult> {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      return binaryUploadForTransport(transport, {
        relativePath,
        mimeType,
        sizeBytes: bytes.byteLength,
        bodyStream: stream,
      });
    },
    async downloadBinaryBuffer(
      transport: ByosFileTransport,
      relativePath: string
    ): Promise<Uint8Array | null> {
      try {
        const dl = await binaryDownloadForTransport(transport, {
          externalId: '',
          relativePath,
        });
        if (dl.arrayBufferFallback) {
          const buf = await dl.arrayBufferFallback();
          return new Uint8Array(buf);
        }
        const buf = await new Response(dl.stream).arrayBuffer();
        return new Uint8Array(buf);
      } catch (err) {
        if (err instanceof ByosTransportError && err.code === 'not_found') {
          return null;
        }
        throw err;
      }
    },
    async readBrokeredSnapshot(params: {
      workspaceId: string;
      caller: { uid: string; role: string; isMaster?: boolean };
    }) {
      const conn = await resolveActiveCloudConnection(params.workspaceId);
      if (!conn) {
        throw new ByosBrokerError(
          404,
          'BYOS_CLOUD_DISCONNECTED',
          'Workspace owner Cloud BYOS storage is not connected. Ask the workspace owner to connect Google Drive or Dropbox.'
        );
      }
      const loaded = await loadPartitionedWorkspace(conn.transport, params.workspaceId);
      if (!loaded) {
        return {
          provider: conn.provider,
          snapshot: null,
          manifestVersionToken: null,
        };
      }
      return {
        provider: conn.provider,
        snapshot: filterSnapshotForCallerVisibility(loaded.snapshot, params.caller),
        manifestVersionToken: loaded.manifestVersionToken ?? null,
      };
    },
    async writeBrokeredSnapshot(params: {
      workspaceId: string;
      snapshot: WorkspaceBackupSnapshot;
      expectedManifestVersionToken?: string | null;
      transformBeforeSave?: (
        existingSnapshot: WorkspaceBackupSnapshot | null
      ) => WorkspaceBackupSnapshot | Promise<WorkspaceBackupSnapshot>;
    }) {
      return withWorkspaceLock(params.workspaceId, async () => {
        const conn = await resolveActiveCloudConnection(params.workspaceId);
        if (!conn) {
          throw new ByosBrokerError(
            404,
            'BYOS_CLOUD_DISCONNECTED',
            'Workspace owner Cloud BYOS storage is not connected.'
          );
        }
        let snapshotToSave = params.snapshot;
        if (params.transformBeforeSave) {
          let loaded: Awaited<ReturnType<typeof loadPartitionedWorkspace>>;
          try {
            loaded = await loadPartitionedWorkspace(conn.transport, params.workspaceId);
          } catch (err) {
            if (err instanceof ByosTransportError && (err.code === 'auth_expired' || err.code === 'conflict')) {
              throw err;
            }
            throw new ByosBrokerError(
              503,
              'BYOS_STATE_UNVERIFIABLE',
              'Unable to verify existing workspace records before saving. Changes were not written.'
            );
          }
          snapshotToSave = await params.transformBeforeSave(loaded?.snapshot ?? null);
        }
        const serializedSize = utf8ByteLength(JSON.stringify(snapshotToSave));
        if (serializedSize > 32 * 1024 * 1024) {
          throw new ByosBrokerError(413, 'SNAPSHOT_TOO_LARGE', 'Brokered snapshot exceeds 32 MB request limit.');
        }
        const saved = await savePartitionedWorkspace(conn.transport, snapshotToSave, {
          workspaceId: params.workspaceId,
          expectedManifestVersionToken: params.expectedManifestVersionToken,
        });
        return {
          provider: conn.provider,
          manifest: saved.manifest,
          manifestVersionToken: saved.manifestVersionToken ?? null,
        };
      });
    },
    async mutateBrokeredWorkspaceWithRetry<T>(params: {
      workspaceId: string;
      mutate: (snapshot: WorkspaceBackupSnapshot) =>
        | Promise<{ nextSnapshot: WorkspaceBackupSnapshot; result: T }>
        | { nextSnapshot: WorkspaceBackupSnapshot; result: T };
    }): Promise<{ provider: CloudByosProviderId; result: T } | null> {
      return withWorkspaceLock(params.workspaceId, async () => {
        const conn = await resolveActiveCloudConnection(params.workspaceId);
        if (!conn) return null;
        const maxAttempts = 5;
        let lastError: unknown;
        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          const loaded = await loadPartitionedWorkspace(conn.transport, params.workspaceId);
          if (!loaded) return null;
          const mutation = await params.mutate(loaded.snapshot);
          const serializedSize = utf8ByteLength(JSON.stringify(mutation.nextSnapshot));
          if (serializedSize > 32 * 1024 * 1024) {
            throw new ByosBrokerError(413, 'SNAPSHOT_TOO_LARGE', 'Brokered snapshot exceeds 32 MB request limit.');
          }
          try {
            await savePartitionedWorkspace(conn.transport, mutation.nextSnapshot, {
              workspaceId: params.workspaceId,
              expectedManifestVersionToken: loaded.manifestVersionToken ?? null,
            });
            return { provider: conn.provider, result: mutation.result };
          } catch (err) {
            lastError = err;
            if (err instanceof ByosTransportError && err.code === 'conflict' && attempt < maxAttempts - 1) {
              await new Promise((r) => setTimeout(r, 40 + Math.floor(Math.random() * 60)));
              continue;
            }
            throw err;
          }
        }
        throw lastError instanceof Error
          ? lastError
          : new ByosBrokerError(409, 'BYOS_CONFLICT', 'Concurrent workspace update conflict.');
      });
    },
    async listBrokeredAttachments(params: {
      workspaceId: string;
      caller: { uid: string; role: string; isMaster?: boolean };
      linkedEntityType?: CrmFileLinkedEntityType;
      linkedEntityId?: string;
    }) {
      const conn = await resolveActiveCloudConnection(params.workspaceId);
      if (!conn) {
        throw new ByosBrokerError(
          404,
          'BYOS_CLOUD_DISCONNECTED',
          'Workspace owner Cloud BYOS storage is not connected.'
        );
      }
      const loaded = await loadPartitionedWorkspace(conn.transport, params.workspaceId);
      if (!loaded) {
        return {
          provider: conn.provider,
          files: [] as CrmFileLink[],
          manifestVersionToken: null,
        };
      }
      let visible = filterVisibleFileLinksForCaller(loaded.snapshot, params.caller);
      if (params.linkedEntityType) {
        visible = visible.filter((f) => (f.linkedEntityType || 'workspace') === params.linkedEntityType);
      }
      if (params.linkedEntityId) {
        visible = visible.filter((f) => f.linkedEntityId === params.linkedEntityId);
      }
      return {
        provider: conn.provider,
        files: visible,
        manifestVersionToken: loaded.manifestVersionToken ?? null,
      };
    },
    async uploadBrokeredAttachment(params: {
      workspaceId: string;
      caller: { uid: string; role: string; isMaster?: boolean; name?: string; email?: string };
      fileName: string;
      mimeType?: string;
      sizeBytes: number;
      attachmentId?: string;
      linkedEntityType?: string;
      linkedEntityId?: string;
      linkedEntityName?: string;
      bodyStream: ReadableStream<Uint8Array> | Uint8Array | Buffer;
    }) {
      const validated = (() => {
        try {
          return validateAttachmentFileMeta({
            name: params.fileName,
            mimeType: params.mimeType,
            sizeBytes: params.sizeBytes,
          });
        } catch (err) {
          if (err instanceof AttachmentValidationError) {
            throw new ByosBrokerError(400, err.code, err.message);
          }
          throw err;
        }
      })();

      const conn = await resolveActiveCloudConnection(params.workspaceId);
      if (!conn) {
        throw new ByosBrokerError(
          404,
          'BYOS_CLOUD_DISCONNECTED',
          'Workspace owner Cloud BYOS storage is not connected.'
        );
      }

      const preLoaded = await loadPartitionedWorkspace(conn.transport, params.workspaceId);
      if (!preLoaded) {
        throw new ByosBrokerError(
          409,
          'BYOS_WORKSPACE_NOT_INITIALIZED',
          'Sync workspace metadata to your Cloud BYOS folder before uploading attachments.'
        );
      }

      const entityType = normalizeLinkedEntityType(params.linkedEntityType);
      const entityId = params.linkedEntityId?.trim() || undefined;
      const entityName = params.linkedEntityName?.trim() || undefined;
      if (
        !canCallerAccessLinkedEntity(
          preLoaded.snapshot,
          params.caller,
          entityType,
          entityId
        )
      ) {
        throw new ByosBrokerError(
          403,
          'ATTACHMENT_ACCESS_DENIED',
          'Forbidden: you do not have access to attach files to this CRM record.'
        );
      }

      const attachmentId =
        params.attachmentId && /^att_[a-zA-Z0-9_-]{4,64}$/.test(params.attachmentId)
          ? params.attachmentId
          : generateAttachmentId();
      const relativePath = buildAttachmentRelativePath({
        attachmentId,
        fileName: validated.originalName,
        linkedEntityType: entityType,
        linkedEntityId: entityId,
      });

      // Phase 1: Stream binary file to customer BYOS storage provider
      const uploadRes = await binaryUploadForTransport(conn.transport, {
        relativePath,
        mimeType: validated.canonicalMimeType,
        sizeBytes: validated.sizeBytes,
        bodyStream: params.bodyStream,
      });

      const uploadedAt = new Date().toISOString();
      const newLink: CrmFileLink = {
        id: attachmentId,
        name: validated.originalName,
        mimeType: validated.canonicalMimeType,
        sizeBytes: uploadRes.sizeBytes || validated.sizeBytes,
        provider: conn.provider,
        externalId: uploadRes.externalId,
        relativePath,
        uploadedByUid: params.caller.uid,
        uploadedByName: params.caller.name || params.caller.email || '',
        uploadedAt,
        linkedEntityType: entityType,
        linkedEntityId: entityId,
        linkedEntityName: entityName,
      };

      // Phase 2: Concurrency-safe metadata commit; cleanup orphaned binary on failure
      try {
        const committed = await mutateBrokeredFileLinksWithRetry({
          workspaceId: params.workspaceId,
          mutate: ({ snapshot }) => {
            if (
              !canCallerAccessLinkedEntity(snapshot, params.caller, entityType, entityId)
            ) {
              throw new ByosBrokerError(
                403,
                'ATTACHMENT_ACCESS_DENIED',
                'Forbidden: record access revoked during upload.'
              );
            }
            const nextLinks = mergeFileLinksConcurrent({
              existingLinks: snapshot.workspace?.fileLinks || [],
              upsertLink: newLink,
            });
            return { nextLinks, result: newLink };
          },
        });
        return {
          provider: committed.provider,
          fileLink: committed.result,
          manifestVersionToken: committed.manifestVersionToken,
        };
      } catch (commitErr) {
        let cleanedUp = false;
        try {
          await binaryDeleteForTransport(conn.transport, {
            externalId: uploadRes.externalId,
            relativePath,
          });
          cleanedUp = true;
        } catch {
          cleanedUp = false;
        }
        const reason =
          commitErr instanceof Error ? commitErr.message : 'Unable to commit attachment metadata.';
        const recoveryRecord: AttachmentOrphanRecoveryRecord = {
          attachmentId: newLink.id,
          workspaceKey: params.workspaceId,
          provider: conn.provider,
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
        throw new ByosAttachmentCommitError(
          cleanedUp
            ? `Attachment metadata failed to save (${reason}). The uploaded file was safely cleaned up—please retry.`
            : `Attachment uploaded to storage but metadata failed to save (${reason}). Recovery entry saved so you can retry without re-uploading.`,
          { cleanedUp, recoveryRecord }
        );
      }
    },
    async commitBrokeredAttachmentMetadata(params: {
      workspaceId: string;
      caller: { uid: string; role: string; isMaster?: boolean; name?: string; email?: string };
      recoveryRecord: AttachmentOrphanRecoveryRecord;
    }) {
      const rec = params.recoveryRecord;
      const entityType = normalizeLinkedEntityType(rec.linkedEntityType);
      const link: CrmFileLink = {
        id: rec.attachmentId,
        name: rec.name,
        mimeType: rec.mimeType,
        sizeBytes: rec.sizeBytes,
        provider: rec.provider,
        externalId: rec.externalId,
        relativePath: rec.relativePath,
        uploadedByUid: rec.uploadedByUid || params.caller.uid,
        uploadedByName: rec.uploadedByName || params.caller.name || params.caller.email || '',
        uploadedAt: rec.uploadedAt || new Date().toISOString(),
        linkedEntityType: entityType,
        linkedEntityId: rec.linkedEntityId,
        linkedEntityName: rec.linkedEntityName,
      };
      const committed = await mutateBrokeredFileLinksWithRetry({
        workspaceId: params.workspaceId,
        mutate: ({ snapshot }) => {
          if (
            !canCallerAccessLinkedEntity(
              snapshot,
              params.caller,
              entityType,
              rec.linkedEntityId,
              link
            )
          ) {
            throw new ByosBrokerError(
              403,
              'ATTACHMENT_ACCESS_DENIED',
              'Forbidden: you do not have access to this CRM record.'
            );
          }
          const nextLinks = mergeFileLinksConcurrent({
            existingLinks: snapshot.workspace?.fileLinks || [],
            upsertLink: link,
          });
          return { nextLinks, result: link };
        },
      });
      return {
        provider: committed.provider,
        fileLink: committed.result,
        manifestVersionToken: committed.manifestVersionToken,
      };
    },
    async downloadBrokeredAttachmentStream(params: {
      workspaceId: string;
      caller: { uid: string; role: string; isMaster?: boolean };
      attachmentId: string;
    }) {
      const conn = await resolveActiveCloudConnection(params.workspaceId);
      if (!conn) {
        throw new ByosBrokerError(
          404,
          'BYOS_CLOUD_DISCONNECTED',
          'Workspace owner Cloud BYOS storage is not connected.'
        );
      }
      const loaded = await loadPartitionedWorkspace(conn.transport, params.workspaceId);
      if (!loaded) {
        throw new ByosBrokerError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found.');
      }
      const link = (loaded.snapshot.workspace?.fileLinks || []).find(
        (item) => item.id === params.attachmentId
      );
      if (!link) {
        throw new ByosBrokerError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found.');
      }
      if (
        !canCallerAccessLinkedEntity(
          loaded.snapshot,
          params.caller,
          link.linkedEntityType,
          link.linkedEntityId,
          link
        )
      ) {
        throw new ByosBrokerError(
          403,
          'ATTACHMENT_ACCESS_DENIED',
          'Forbidden: you do not have permission to access this attachment.'
        );
      }
      const download = await binaryDownloadForTransport(conn.transport, {
        externalId: link.externalId,
        relativePath: link.relativePath,
      });
      return { provider: conn.provider, link, download };
    },
    async relinkBrokeredAttachment(params: {
      workspaceId: string;
      caller: { uid: string; role: string; isMaster?: boolean };
      attachmentId: string;
      linkedEntityType?: string;
      linkedEntityId?: string;
      linkedEntityName?: string;
      ownerId?: string;
      ownerName?: string;
    }) {
      const hasOwnerChange =
        params.ownerId !== undefined || params.ownerName !== undefined;
      if (hasOwnerChange) {
        const isAdmin =
          Boolean(params.caller.isMaster) ||
          params.caller.role === 'master_admin' ||
          params.caller.role === 'company_admin';
        if (!isAdmin) {
          throw new ByosBrokerError(
            403,
            'ATTACHMENT_REASSIGN_DENIED',
            'Forbidden: only Company Admins can reassign attachment ownership.'
          );
        }
      }
      const hasLinkChange = params.linkedEntityType !== undefined;
      const targetType = hasLinkChange
        ? normalizeLinkedEntityType(params.linkedEntityType)
        : undefined;
      const targetId =
        params.linkedEntityId !== undefined
          ? params.linkedEntityId.trim() || undefined
          : undefined;
      const targetName =
        params.linkedEntityName !== undefined
          ? params.linkedEntityName.trim() || undefined
          : undefined;
      const committed = await mutateBrokeredFileLinksWithRetry({
        workspaceId: params.workspaceId,
        mutate: ({ snapshot }) => {
          const existing = (snapshot.workspace?.fileLinks || []).find(
            (item) => item.id === params.attachmentId
          );
          if (!existing) {
            throw new ByosBrokerError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found.');
          }
          if (
            !canCallerAccessLinkedEntity(
              snapshot,
              params.caller,
              existing.linkedEntityType,
              existing.linkedEntityId,
              existing
            ) ||
            (targetType &&
              !canCallerAccessLinkedEntity(snapshot, params.caller, targetType, targetId, existing))
          ) {
            throw new ByosBrokerError(
              403,
              'ATTACHMENT_ACCESS_DENIED',
              'Forbidden: you cannot link this attachment to that record.'
            );
          }
          const updated: CrmFileLink = {
            ...existing,
            linkedEntityType: targetType ?? existing.linkedEntityType,
            linkedEntityId:
              params.linkedEntityId !== undefined ? targetId : existing.linkedEntityId,
            linkedEntityName:
              params.linkedEntityName !== undefined ? targetName : existing.linkedEntityName,
            ...(params.ownerId !== undefined && params.ownerId.trim()
              ? { ownerId: params.ownerId.trim() }
              : {}),
            ...(params.ownerName !== undefined && params.ownerName.trim()
              ? { ownerName: params.ownerName.trim() }
              : {}),
            // Always preserve original uploader provenance
            ...(existing.uploadedByUid ? { uploadedByUid: existing.uploadedByUid } : {}),
            ...(existing.uploadedByName ? { uploadedByName: existing.uploadedByName } : {}),
          };
          const nextLinks = mergeFileLinksConcurrent({
            existingLinks: snapshot.workspace?.fileLinks || [],
            upsertLink: updated,
          });
          return { nextLinks, result: updated };
        },
      });
      return {
        provider: committed.provider,
        fileLink: committed.result,
        manifestVersionToken: committed.manifestVersionToken,
      };
    },
    async deleteBrokeredAttachment(params: {
      workspaceId: string;
      caller: { uid: string; role: string; isMaster?: boolean };
      attachmentId: string;
    }) {
      const conn = await resolveActiveCloudConnection(params.workspaceId);
      if (!conn) {
        throw new ByosBrokerError(
          404,
          'BYOS_CLOUD_DISCONNECTED',
          'Workspace owner Cloud BYOS storage is not connected.'
        );
      }
      const initialLoaded = await loadPartitionedWorkspace(conn.transport, params.workspaceId);
      if (!initialLoaded) {
        throw new ByosBrokerError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found.');
      }
      const existingLink = (initialLoaded.snapshot.workspace?.fileLinks || []).find(
        (item) => item.id === params.attachmentId
      );
      if (!existingLink) {
        throw new ByosBrokerError(404, 'ATTACHMENT_NOT_FOUND', 'Attachment not found.');
      }
      if (!canCallerDeleteAttachment(existingLink, initialLoaded.snapshot, params.caller)) {
        throw new ByosBrokerError(
          403,
          'ATTACHMENT_DELETE_DENIED',
          'Forbidden: only workspace admins or the original uploader can delete this attachment.'
        );
      }

      // Remove remote binary first; 404 is treated idempotently
      await binaryDeleteForTransport(conn.transport, {
        externalId: existingLink.externalId,
        relativePath: existingLink.relativePath,
      });

      const committed = await mutateBrokeredFileLinksWithRetry({
        workspaceId: params.workspaceId,
        mutate: ({ snapshot }) => {
          const target = (snapshot.workspace?.fileLinks || []).find(
            (item) => item.id === params.attachmentId
          );
          if (target && !canCallerDeleteAttachment(target, snapshot, params.caller)) {
            throw new ByosBrokerError(
              403,
              'ATTACHMENT_DELETE_DENIED',
              'Forbidden: only workspace admins or the original uploader can delete this attachment.'
            );
          }
          const nextLinks = mergeFileLinksConcurrent({
            existingLinks: snapshot.workspace?.fileLinks || [],
            removeAttachmentId: params.attachmentId,
          });
          return { nextLinks, result: target || existingLink };
        },
      });
      return {
        provider: committed.provider,
        deletedAttachmentId: params.attachmentId,
        manifestVersionToken: committed.manifestVersionToken,
      };
    },
  };
}
