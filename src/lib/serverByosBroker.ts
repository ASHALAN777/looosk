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
import { redactSecretsForLog } from './sanitization.ts';
export type { CloudByosProviderId };
import type { ByosWorkspaceCoordinator } from './byosExclusivity.ts';
import {
  createDriveFolderRegistry,
  DRIVE_FOLDER_MIME,
  type DriveFolderRegistry,
  type DriveProvisioningCheckpoint,
} from './driveFolderRegistry.ts';
import {
  DriveIdentityError,
  type DriveIdentityRegistry,
} from './driveIdentityRegistry.ts';
import {
  DRIVE_FOLDER_NAME,
  extractCanonicalWorkspaceId,
  parseSafeRelativePath,
  sanitizeWorkspaceFolderSlug,
} from './storageProviders.ts';
import type { WorkspaceDriveRepository } from './workspaceDriveRepository.ts';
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
  folderRegistry?: DriveFolderRegistry;
  oauthFetch?: typeof fetch;
  getOAuthCreds?: () => {
    googleClientId?: string;
    googleClientSecret?: string;
  };
  transportFactory?: (
    workspaceId: string,
    provider: CloudByosProviderId
  ) => Promise<ByosFileTransport | ServerCloudByosTransport | null>;
  getStage2DriveRepository?: () => WorkspaceDriveRepository | null;
  getDriveIdentityRegistry?: () => DriveIdentityRegistry | null;
  onNeedsReconnect?: (workspaceId: string, reason: string) => Promise<void>;
}

export type Stage1ResolutionErrorCode =
  | 'DRIVE_IDENTITY_MISMATCH'
  | 'DRIVE_IDENTITY_ROOT_MISSING'
  | 'DRIVE_IDENTITY_UNAVAILABLE'
  | 'STAGE1_FOLDER_NOT_FOUND'
  | 'STAGE1_FOLDER_DUPLICATE'
  | 'BYOS_DISCONNECTED'
  | 'BYOS_AUTH_EXPIRED';

export class Stage1TransportResolutionError extends Error {
  readonly code: Stage1ResolutionErrorCode;
  readonly category: 'folder_identity' | 'missing_files' | 'auth';
  readonly details?: Record<string, unknown>;

  constructor(
    code: Stage1ResolutionErrorCode,
    message: string,
    category: 'folder_identity' | 'missing_files' | 'auth' = 'folder_identity',
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'Stage1TransportResolutionError';
    this.code = code;
    this.category = category;
    this.details = details;
  }
}

export interface LegacyStage1TransportResult {
  provider: CloudByosProviderId;
  transport: ByosFileTransport;
  rootFolderId: string;
  archiveFolderId: string;
  layoutMode: 'two_level' | 'legacy_three_level';
  identitySource: 'firestore' | 'folder_registry' | 'postgres_connection';
  manifestFound: boolean;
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
  folderRegistry?: DriveFolderRegistry;
  driveAccountEmail?: string | null;
  hierarchyMode?: 'two_level' | 'legacy_three_level';
  ownerUid?: string;
  stage2RootFolderId?: string | null;
  stage2MemberRootFolderId?: string | null;
  stage2OwnerUid?: string | null;
  stage2DriveRepository?: WorkspaceDriveRepository | null;
}): ServerCloudByosTransport {
  const rawFetchImpl = params.fetchImpl ?? fetch;
  const canonicalWorkspaceId = extractCanonicalWorkspaceId(params.workspaceId) || params.workspaceId;
  const hierarchyMode = params.hierarchyMode ?? 'two_level';
  const slug = sanitizeWorkspaceFolderSlug(canonicalWorkspaceId);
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
    const inFlightFolders = new Map<string, Promise<string | null>>();
    const registry = params.folderRegistry;
    const findOrCreateFolder = async (
      name: string,
      parentId?: string,
      nodeKey?: 'root' | 'workspace' | 'shared_workspace' | `member:${string}` | `sub:${string}`,
      createIfMissing = true
    ): Promise<string | null> => {
      const key = `${parentId || 'root'}/${name}`;
      const cached = folderIdCache.get(key);
      if (cached) return cached;

      const lockKey = `${key}::${createIfMissing ? 'rw' : 'ro'}`;
      const existingPromise = inFlightFolders.get(lockKey);
      if (existingPromise) return existingPromise;

      const run = (async (): Promise<string | null> => {
        if (registry && nodeKey) {
          const canonicalId = await registry.resolveOrCreateCanonicalFolder({
            workspaceId: canonicalWorkspaceId,
            nodeKey,
            folderName: name,
            parentId,
            driveAccountEmail: params.driveAccountEmail ?? null,
            createIfMissing,
            fetchImpl: (url, init) => fetchImpl(String(url), init),
            accessToken: params.accessToken,
          });
          if (!canonicalId) return null;
          folderIdCache.set(key, canonicalId);
          return canonicalId;
        }

        const parts = [
          `name='${name.replace(/'/g, "\\'")}'`,
          `mimeType='application/vnd.google-apps.folder'`,
          `trashed=false`,
        ];
        if (parentId) parts.push(`'${parentId}' in parents`);
        const listResp = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(parts.join(' and '))}&spaces=drive&orderBy=createdTime%20asc&fields=files(id)&pageSize=20`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (listResp.status === 401) {
          throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
        }
        if (!listResp.ok) {
          throw new Error(`Google Drive folder lookup failed (${listResp.status}).`);
        }
        const listJson = (await listResp.json()) as { files?: Array<{ id?: string }> };
        const matches = (listJson.files || []).filter((f) => Boolean(f.id));
        if (matches.length > 1) {
          throw new ByosTransportError(
            'conflict',
            `Multiple (${matches.length}) Google Drive folders named "${name}" were detected. None were deleted or modified.`
          );
        }
        if (matches[0]?.id) {
          folderIdCache.set(key, matches[0].id);
          return matches[0].id;
        }
        if (!createIfMissing) {
          return null;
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
      })();

      inFlightFolders.set(lockKey, run);
      try {
        return await run;
      } finally {
        inFlightFolders.delete(lockKey);
      }
    };

    const resolveDirId = async (
      dirParts: string[],
      createIfMissing = true
    ): Promise<string | null> => {
      const normalizedParts = dirParts.filter(Boolean);
      // Stage 2 workspace-rooted CRM storage: write flatly inside verified
      // Veylo/Workspace_{id}/Members/Admin_{uid}/CRM (never fall back to legacy `Veylo CRM`).
      if (params.stage2RootFolderId) {
        if (normalizedParts.length === 0) {
          return params.stage2RootFolderId;
        }
        if (createIfMissing) {
          throw new ByosTransportError(
            'conflict',
            `DRIVE_FOLDER_REPAIR_REQUIRED: Creating nested folder "${normalizedParts.join('/')}" inside Stage 2 CRM folder is not permitted.`
          );
        }
        return null;
      }
      // Pre-flight strict two-level guard: reject nested folder creation BEFORE making any Drive calls.
      if (
        hierarchyMode === 'two_level' &&
        createIfMissing &&
        normalizedParts.length > 1
      ) {
        throw new ByosTransportError(
          'conflict',
          `DRIVE_FOLDER_REPAIR_REQUIRED: Creating nested folder "${normalizedParts.join('/')}" violates the strict two-level Veylo CRM Google Drive hierarchy.`
        );
      }
      let cur = await findOrCreateFolder(DRIVE_FOLDER_NAME, undefined, 'root', createIfMissing);
      if (!cur) return null;
      // Only legacy three-level mode uses an intermediate ws_<workspaceId> folder.
      // Canonical two-level hierarchy places employee <UID> folders directly under `Veylo CRM`.
      if (hierarchyMode === 'legacy_three_level' && slug) {
        cur = await findOrCreateFolder(slug, cur, 'workspace', createIfMissing);
        if (!cur) return null;
      }
      const pathAcc: string[] = [];
      for (const part of normalizedParts) {
        pathAcc.push(part);
        const relKey = pathAcc.join('/');
        const isMemberRoot =
          hierarchyMode === 'two_level' &&
          pathAcc.length === 1 &&
          (part.startsWith('user_') || Boolean(params.ownerUid && part === params.ownerUid));
        const memberUid = part.startsWith('user_') ? part.slice('user_'.length) : part;
        const folderLabel = isMemberRoot && part.startsWith('user_') ? memberUid : part;
        const nodeKey: 'shared_workspace' | `member:${string}` | `sub:${string}` =
          relKey === 'Shared_Workspace'
            ? 'shared_workspace'
            : pathAcc.length === 1 && (part.startsWith('user_') || isMemberRoot)
              ? `member:${memberUid}`
              : `sub:${relKey}`;
        // Strict two-level hierarchy guard: NEVER create nested subfolders beneath <ADMIN_UID> / <STAFF_UID>.
        // Read-only lookups (createIfMissing === false) remain allowed solely for legacy recovery inventory.
        if (hierarchyMode === 'two_level' && nodeKey.startsWith('sub:') && createIfMissing) {
          throw new ByosTransportError(
            'conflict',
            `DRIVE_FOLDER_REPAIR_REQUIRED: Creating nested folder "${relKey}" violates the strict two-level Veylo CRM Google Drive hierarchy.`
          );
        }
        cur = await findOrCreateFolder(folderLabel, cur, nodeKey, createIfMissing);
        if (!cur) return null;
      }
      return cur;
    };

    const fileMetaCache = new Map<
      string,
      { parentId: string; id: string; modifiedTime?: string; versionToken?: string }
    >();

    const parseRel = (relPath: string) => {
      const clean = relPath.replace(/^\/+/, '');
      const parts = clean.split('/');
      const fileName = parts.pop() || clean;
      const memberUid =
        parts[0]?.startsWith('user_')
          ? parts[0].slice('user_'.length)
          : params.ownerUid || 'workspace';
      return { dirParts: parts, fileName, cleanPath: clean, memberUid };
    };

    const lookup = async (relPath: string, createIfMissing = false) => {
      const { dirParts, fileName, cleanPath, memberUid } = parseRel(relPath);
      const cachedMeta = fileMetaCache.get(cleanPath);
      if (cachedMeta) {
        return {
          parentId: cachedMeta.parentId,
          fileName,
          cleanPath,
          memberUid,
          file: {
            id: cachedMeta.id,
            modifiedTime: cachedMeta.modifiedTime,
            versionToken: cachedMeta.versionToken,
          },
        };
      }
      const parentId = await resolveDirId(dirParts, createIfMissing);
      if (!parentId) {
        return { parentId: null, fileName, cleanPath, memberUid, file: null };
      }
      // Prefer canonical registered Drive file ID before searching by name
      if (registry) {
        const regEntry = await registry
          .getCanonicalFileId({
            workspaceId: canonicalWorkspaceId,
            uid: memberUid,
            relativePath: cleanPath,
          })
          .catch(() => null);
        if (regEntry?.fileId) {
          const idResp = await fetchImpl(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(regEntry.fileId)}?fields=id,name,trashed,parents,modifiedTime,version,headRevisionId`,
            { headers: { Authorization: `Bearer ${params.accessToken}` } }
          );
          if (idResp.status === 401) {
            throw new ByosTransportError('auth_expired', 'Owner Google Drive session expired.');
          }
          if (idResp.ok) {
            const meta = (await idResp.json()) as {
              id?: string;
              trashed?: boolean;
              parents?: string[];
              modifiedTime?: string;
              version?: string;
              headRevisionId?: string;
            };
            if (meta.id && !meta.trashed) {
              if (Array.isArray(meta.parents) && meta.parents.length > 0 && !meta.parents.includes(parentId)) {
                throw new ByosTransportError(
                  'conflict',
                  `DRIVE_FOLDER_REPAIR_REQUIRED: Registered Drive file ${meta.id} is no longer inside its expected parent folder.`
                );
              }
              const versionToken = meta.headRevisionId || meta.version || meta.modifiedTime;
              fileMetaCache.set(cleanPath, {
                parentId,
                id: meta.id,
                modifiedTime: meta.modifiedTime,
                versionToken,
              });
              return {
                parentId,
                fileName,
                cleanPath,
                memberUid,
                file: {
                  id: meta.id,
                  modifiedTime: meta.modifiedTime,
                  versionToken,
                },
              };
            }
            // Registered canonical file was trashed/deleted: NEVER silently fall back to another file with the same name!
            return { parentId, fileName, cleanPath, memberUid, file: null };
          }
          if (idResp.status === 404) {
            // Registered canonical file is gone: NEVER silently substitute a similarly named file!
            return { parentId, fileName, cleanPath, memberUid, file: null };
          }
          throw new Error(`Google Drive canonical file ID lookup failed (${idResp.status}).`);
        }
      }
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
      if (f?.id) {
        const versionToken = f.headRevisionId || f.version || f.modifiedTime;
        fileMetaCache.set(cleanPath, {
          parentId,
          id: f.id,
          modifiedTime: f.modifiedTime,
          versionToken,
        });
        if (registry) {
          await registry
            .recordCanonicalFileId({
              workspaceId: canonicalWorkspaceId,
              uid: memberUid,
              relativePath: cleanPath,
              fileId: f.id,
              parentFolderId: parentId,
            })
            .catch(() => undefined);
        }
      }
      return {
        parentId,
        fileName,
        cleanPath,
        memberUid,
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
        const folderId = await resolveDirId(parts, false);
        if (!folderId) return [];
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
        const { file } = await lookup(relPath, false);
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
        const { parentId, fileName, cleanPath, memberUid, file } = await lookup(relPath, true);
        if (!parentId) {
          throw new Error('Unable to resolve canonical Google Drive parent folder.');
        }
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
          const meta = (await resp.json()) as { id?: string; modifiedTime?: string; version?: string; headRevisionId?: string };
          const resolvedId = meta.id || file.id;
          const versionToken = meta.headRevisionId || meta.version || meta.modifiedTime;
          fileMetaCache.set(cleanPath, {
            parentId,
            id: resolvedId,
            modifiedTime: meta.modifiedTime,
            versionToken,
          });
          if (params.stage2DriveRepository && params.stage2OwnerUid) {
            await params.stage2DriveRepository
              .registerDriveFile({
                workspaceId: canonicalWorkspaceId,
                ownerUid: params.stage2OwnerUid,
                memberFolderId: params.stage2MemberRootFolderId ?? null,
                parentFolderId: parentId,
                subfolderKind: 'crm',
                driveFileId: resolvedId,
                originalFilename: fileName,
                contentType: 'application/json',
                sizeBytes: utf8ByteLength(content),
                sourceCategory: 'archive',
                isShared: false,
              })
              .catch((regErr) => {
                console.warn(
                  `[byos] Failed to register updated Stage 2 Drive file "${fileName}" for workspace ${canonicalWorkspaceId}:`,
                  redactSecretsForLog(regErr instanceof Error ? regErr.message : String(regErr))
                );
              });
          } else if (registry) {
            await registry
              .recordCanonicalFileId({
                workspaceId: canonicalWorkspaceId,
                uid: memberUid,
                relativePath: cleanPath,
                fileId: resolvedId,
                parentFolderId: parentId,
              })
              .catch(() => undefined);
          }
          return { versionToken, modifiedAt: meta.modifiedTime };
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
        const meta = (await resp.json()) as { id?: string; modifiedTime?: string; version?: string; headRevisionId?: string };
        const versionToken = meta.headRevisionId || meta.version || meta.modifiedTime;
        if (meta.id) {
          fileMetaCache.set(cleanPath, {
            parentId,
            id: meta.id,
            modifiedTime: meta.modifiedTime,
            versionToken,
          });
          if (params.stage2DriveRepository && params.stage2OwnerUid) {
            await params.stage2DriveRepository
              .registerDriveFile({
                workspaceId: canonicalWorkspaceId,
                ownerUid: params.stage2OwnerUid,
                memberFolderId: params.stage2MemberRootFolderId ?? null,
                parentFolderId: parentId,
                subfolderKind: 'crm',
                driveFileId: meta.id,
                originalFilename: fileName,
                contentType: 'application/json',
                sizeBytes: utf8ByteLength(content),
                sourceCategory: 'archive',
                isShared: false,
              })
              .catch((regErr) => {
                console.warn(
                  `[byos] Failed to register new Stage 2 Drive file "${fileName}" for workspace ${canonicalWorkspaceId}:`,
                  redactSecretsForLog(regErr instanceof Error ? regErr.message : String(regErr))
                );
              });
          } else if (registry) {
            await registry
              .recordCanonicalFileId({
                workspaceId: canonicalWorkspaceId,
                uid: memberUid,
                relativePath: cleanPath,
                fileId: meta.id,
                parentFolderId: parentId,
              })
              .catch(() => undefined);
          }
        }
        return { versionToken, modifiedAt: meta.modifiedTime };
      },
      async deleteFile(relPath): Promise<void> {
        const { cleanPath, file } = await lookup(relPath, false);
        fileMetaCache.delete(cleanPath);
        if (!file) return;
        await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}`,
          { method: 'DELETE', headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
      },
      async uploadBinaryStream(upload): Promise<ServerBinaryUploadResult> {
        const { targetFileName, cleanRelativePath } = parseSafeRelativePath(
          upload.relativePath,
          upload.relativePath
        );
        const existing = await lookup(cleanRelativePath, true);
        const parentId = existing.parentId;
        if (!parentId) {
          throw new Error('Unable to resolve canonical Google Drive upload folder.');
        }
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
        const externalIdResolved = meta.id || existing.file!.id;
        fileMetaCache.set(cleanRelativePath, {
          parentId,
          id: externalIdResolved,
          modifiedTime: meta.modifiedTime,
        });
        if (params.stage2DriveRepository && params.stage2OwnerUid) {
          await params.stage2DriveRepository
            .registerDriveFile({
              workspaceId: canonicalWorkspaceId,
              ownerUid: params.stage2OwnerUid,
              memberFolderId: params.stage2MemberRootFolderId ?? null,
              parentFolderId: parentId,
              subfolderKind: 'crm',
              driveFileId: externalIdResolved,
              originalFilename: targetFileName,
              contentType: upload.mimeType,
              sizeBytes: Number(meta.size) || upload.sizeBytes,
              sourceCategory: 'archive',
              isShared: false,
            })
            .catch((regErr) => {
              console.warn(
                `[byos] Failed to register uploaded Stage 2 Drive binary "${targetFileName}" for workspace ${canonicalWorkspaceId}:`,
                redactSecretsForLog(regErr instanceof Error ? regErr.message : String(regErr))
              );
            });
        } else if (registry) {
          await registry
            .recordCanonicalFileId({
              workspaceId: canonicalWorkspaceId,
              uid: existing.memberUid,
              relativePath: cleanRelativePath,
              fileId: externalIdResolved,
              parentFolderId: parentId,
              mimeType: upload.mimeType,
            })
            .catch(() => undefined);
        }
        return {
          externalId: externalIdResolved,
          relativePath: cleanRelativePath,
          sizeBytes: Number(meta.size) || upload.sizeBytes,
          modifiedAt: meta.modifiedTime || new Date().toISOString(),
        };
      },
      async downloadBinaryStream({ externalId, relativePath }): Promise<ServerBinaryDownloadResult> {
        let targetId = externalId;
        if ((!targetId || targetId.startsWith('attachments/') || targetId.startsWith('attachment_')) && relativePath) {
          const found = await lookup(relativePath);
          if (!found.file?.id) {
            throw new ByosTransportError('not_found', 'Binary file not found on Google Drive.');
          }
          targetId = found.file.id;
        } else if (params.stage2DriveRepository && targetId) {
          const registeredFile = await params.stage2DriveRepository
            .getDriveFileById(canonicalWorkspaceId, targetId)
            .catch(() => null);
          if (!registeredFile) {
            const wsFiles = await params.stage2DriveRepository
              .listDriveFilesForWorkspace(canonicalWorkspaceId)
              .catch(() => []);
            if (wsFiles.length > 0) {
              throw new ByosTransportError(
                'workspace_mismatch',
                'Refusing download: Drive file ID is not registered to this workspace.',
                { status: 403 }
              );
            }
          }
        } else if (registry && targetId) {
          const entries = await registry.listCanonicalFileIds(canonicalWorkspaceId).catch(() => []);
          const belongsToWorkspace = entries.some((entry) => entry.fileId === targetId);
          if (entries.length > 0 && !belongsToWorkspace) {
            throw new ByosTransportError(
              'workspace_mismatch',
              'Refusing download: Drive file ID is not registered to this workspace.',
              { status: 403 }
            );
          }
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
        let resolvedMemberUid: string | null = null;
        let resolvedCleanPath: string | null = null;
        if (relativePath) {
          const parsed = parseRel(relativePath);
          resolvedMemberUid = parsed.memberUid;
          resolvedCleanPath = parsed.cleanPath;
        }
        if ((!targetId || targetId.startsWith('attachments/') || targetId.startsWith('attachment_')) && relativePath) {
          const found = await lookup(relativePath);
          fileMetaCache.delete(found.cleanPath);
          resolvedMemberUid = found.memberUid;
          resolvedCleanPath = found.cleanPath;
          if (!found.file?.id) return;
          targetId = found.file.id;
        } else if (registry && targetId) {
          const entries = await registry.listCanonicalFileIds(canonicalWorkspaceId).catch(() => []);
          const belongsToWorkspace = entries.some((entry) => entry.fileId === targetId);
          if (entries.length > 0 && !belongsToWorkspace) {
            throw new ByosTransportError(
              'workspace_mismatch',
              'Refusing delete: Drive file ID is not registered to this workspace.',
              { status: 403 }
            );
          }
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
        if (resolvedCleanPath) {
          fileMetaCache.delete(resolvedCleanPath);
        }
        if (registry && resolvedMemberUid && resolvedCleanPath) {
          await registry
            .deleteCanonicalFileId({
              workspaceId: canonicalWorkspaceId,
              uid: resolvedMemberUid,
              relativePath: resolvedCleanPath,
            })
            .catch(() => undefined);
        }
      },
    };
  }

  throw new ByosBrokerError(
    400,
    'BYOS_UNSUPPORTED_PROVIDER',
    `Unsupported cloud BYOS provider: ${String(params.provider)}. Only Google Drive is supported.`
  );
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

  const visibleCompanies = filterArr(snapshot.companies);
  const visibleContacts = filterArr(snapshot.contacts);
  const visibleDeals = filterArr(snapshot.deals);
  const visibleActivities = filterArr(snapshot.activities);
  const visibleCampaigns = filterArr(snapshot.campaigns);
  const visibleQuotes = filterArr(snapshot.quotes);

  const visibleIdsByKind: Record<string, Set<string>> = {
    company: new Set(visibleCompanies.map((r) => String(r.id))),
    contact: new Set(visibleContacts.map((r) => String(r.id))),
    deal: new Set(visibleDeals.map((r) => String(r.id))),
    activity: new Set(visibleActivities.map((r) => String(r.id))),
    quote: new Set(visibleQuotes.map((r) => String(r.id))),
  };

  const filteredHistory = Array.isArray(snapshot.crmHistory)
    ? snapshot.crmHistory
        .filter((ev) => {
          if (!ev || typeof ev !== 'object') return false;
          const kind = typeof ev.entityKind === 'string' ? ev.entityKind : '';
          const entityId = typeof ev.entityId === 'string' ? ev.entityId : '';
          const allowedSet = visibleIdsByKind[kind];
          if (!allowedSet || !entityId) {
            // Fail-closed for team governance or unassociated history events on Staff callers
            return false;
          }
          return allowedSet.has(entityId);
        })
        .map((ev) => sanitizeNoteFields(ev as unknown as Record<string, unknown>) as unknown as typeof ev)
    : [];

  const filteredNotifications = Array.isArray(snapshot.teamNotifications)
    ? snapshot.teamNotifications
        .filter((n) => {
          if (!n || typeof n !== 'object') return false;
          const recipient =
            typeof n.recipientUid === 'string' && n.recipientUid.trim()
              ? n.recipientUid.trim()
              : typeof n.ownerUid === 'string' && n.ownerUid.trim()
                ? n.ownerUid.trim()
                : '';
          return !recipient || recipient === caller.uid;
        })
        .map((n) => sanitizeNoteFields(n as unknown as Record<string, unknown>) as unknown as typeof n)
    : [];

  const {
    teamSettings: _restrictedTeamSettings,
    outboundWebhooks: _restrictedOutboundWebhooks,
    ...snapshotWithoutPrivileged
  } = snapshot;

  return {
    ...snapshotWithoutPrivileged,
    ...(snapshot.workspace
      ? {
          workspace: {
            ...sanitizeNoteFields(snapshot.workspace as unknown as Record<string, unknown>),
            fileLinks: filterVisibleFileLinksForCaller(snapshot, caller),
          } as unknown as typeof snapshot.workspace,
        }
      : {}),
    companies: visibleCompanies,
    contacts: visibleContacts,
    deals: visibleDeals,
    activities: visibleActivities,
    campaigns: visibleCampaigns,
    quotes: visibleQuotes,
    automations: Array.isArray(snapshot.automations)
      ? snapshot.automations.map(
          (a) => sanitizeNoteFields(a as unknown as Record<string, unknown>) as unknown as typeof a
        )
      : snapshot.automations,
    teamActivity: Array.isArray(snapshot.teamActivity)
      ? snapshot.teamActivity.map(
          (t) => sanitizeNoteFields(t as unknown as Record<string, unknown>) as unknown as typeof t
        )
      : snapshot.teamActivity,
    // Audit logs, teamSettings, and outboundWebhooks (containing signing secrets/URLs) are Admin-only
    auditLogs: [],
    outboundWebhooks: [],
    crmHistory: filteredHistory,
    teamNotifications: filteredNotifications,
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
  const folderRegistry = options.folderRegistry ?? createDriveFolderRegistry();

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
        } else {
          const errPayload = (await resp.json().catch(() => ({}))) as {
            error?: string;
            error_description?: string;
          };
          const oauthError = String(errPayload.error || '').toLowerCase();
          if (resp.status === 401 || (resp.status === 400 && oauthError === 'invalid_grant')) {
            const reason =
              errPayload.error_description ||
              'Google Drive authorization was revoked or expired. Reconnect Google Drive in Settings.';
            await options.tokenStore
              .saveToken({
                workspaceId: stored.workspaceId,
                uid: stored.uid,
                email: stored.email,
                refreshToken: stored.refreshToken,
                provider: stored.provider,
                credentialScope: stored.credentialScope,
                accessToken: undefined,
                accessTokenExpiresAtIso: undefined,
              })
              .catch(() => undefined);
            if (folderRegistry) {
              await folderRegistry
                .markConnectionNeedsReconnect(stored.workspaceId, reason)
                .catch(() => undefined);
            }
            if (options.onNeedsReconnect) {
              await options.onNeedsReconnect(stored.workspaceId, reason).catch(() => undefined);
            }
            throw new ByosBrokerError(401, 'DRIVE_RECONNECT_REQUIRED', reason);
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
    const orderedProviders: CloudByosProviderId[] = ['google-drive'];
    if (options.byosCoordinator) {
      const status = await options.byosCoordinator.getStatus(workspaceId).catch(() => null);
      if (status) {
        if (status.activeProvider === 'local-folder') {
          return null;
        }
        if (status.activeProvider !== 'google-drive' && !options.transportFactory) {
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

      // Prefer Stage 2 workspace-rooted canonical CRM folder when PostgreSQL Drive registry is configured.
      // Never silently fall back to legacy `Veylo CRM` when a Stage 2 connection row exists but is not ready.
      const stage2Repo = options.getStage2DriveRepository?.() ?? null;
      if (stage2Repo && provider === 'google-drive') {
        const stage2Conn = await stage2Repo.getConnection(workspaceId).catch(() => null);
        if (stage2Conn) {
          if (stage2Conn.connectionStatus !== 'ready' && stage2Conn.connectionStatus !== 'connected') {
            return null;
          }
          const ownerUid = stage2Conn.connectedByUserId || stored.uid;
          let adminFolder = ownerUid
            ? await stage2Repo.getMemberFolder(workspaceId, ownerUid).catch(() => null)
            : null;
          if (!adminFolder) {
            const members = await stage2Repo
              .listMemberFolders(workspaceId, { includeRevoked: false })
              .catch(() => []);
            adminFolder =
              members.find((m) => m.memberRole === 'company_admin' && m.provisionStatus === 'completed') ??
              null;
          }
          if (!adminFolder?.crmFolderId || adminFolder.provisionStatus !== 'completed') {
            return null;
          }
          return {
            provider,
            transport: createFullServerCloudByosTransport({
              workspaceId,
              provider,
              accessToken,
              fetchImpl,
              folderRegistry,
              driveAccountEmail: stored.email,
              stage2RootFolderId: adminFolder.crmFolderId,
              stage2MemberRootFolderId: adminFolder.memberRootFolderId,
              stage2OwnerUid: adminFolder.userId,
              stage2DriveRepository: stage2Repo,
            }),
          };
        }
      }

      const legacyRecord = folderRegistry
        ? await folderRegistry.getRecord(workspaceId).catch(() => null)
        : null;

      return {
        provider,
        transport: createFullServerCloudByosTransport({
          workspaceId,
          provider,
          accessToken,
          fetchImpl,
          folderRegistry,
          driveAccountEmail: stored.email,
          hierarchyMode: legacyRecord?.hierarchyMode,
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
      const stage2Repo = options.getStage2DriveRepository?.();
      if (stage2Repo) {
        try {
          const stage2Conn = await stage2Repo.getConnection(workspaceId);
          if (
            stage2Conn?.connectionStatus === 'ready' ||
            stage2Conn?.connectionStatus === 'connected'
          ) {
            return {
              saved: true,
              mode: 'cloud_byos_server_brokered',
              provider: 'google-drive',
            };
          }
        } catch {
          // Fall through to standard save if Stage 2 check throws
        }
      }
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
          'Workspace owner Google Drive BYOS storage is not connected. Ask the workspace owner to connect Google Drive.'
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

    getFolderRegistry() {
      return folderRegistry;
    },

    async inspectDuplicateDriveFolders(workspaceId: string) {
      const stored = await options.tokenStore
        .getWorkspaceSharedToken({ workspaceId, provider: 'google-drive' })
        .catch(() => null);
      if (!stored) {
        throw new ByosBrokerError(
          409,
          'BYOS_DISCONNECTED',
          'Google Drive is not connected for this workspace.'
        );
      }
      const accessToken = await refreshCloudAccessToken(stored);
      if (!accessToken) {
        throw new ByosBrokerError(
          401,
          'BYOS_AUTH_EXPIRED',
          'Google Drive authorization expired. Reconnect Google Drive in Settings.'
        );
      }
      return folderRegistry.inspectDuplicateRootFolders({
        workspaceId,
        rootFolderName: DRIVE_FOLDER_NAME,
        fetchImpl,
        accessToken,
      });
    },

    async bindCanonicalRootFolderId(workspaceId: string, rootFolderId: string) {
      const stored = await options.tokenStore
        .getWorkspaceSharedToken({ workspaceId, provider: 'google-drive' })
        .catch(() => null);
      if (!stored) {
        throw new ByosBrokerError(
          409,
          'BYOS_DISCONNECTED',
          'Google Drive is not connected for this workspace.'
        );
      }
      const accessToken = await refreshCloudAccessToken(stored);
      if (!accessToken) {
        throw new ByosBrokerError(
          401,
          'BYOS_AUTH_EXPIRED',
          'Google Drive authorization expired. Reconnect Google Drive in Settings.'
        );
      }
      return folderRegistry.bindCanonicalRootFolderId({
        workspaceId,
        rootFolderId,
        driveAccountEmail: stored.email,
        fetchImpl,
        accessToken,
      });
    },

    async bindCanonicalWorkspaceFolderId(
      workspaceId: string,
      workspaceFolderId: string,
      expectedRootFolderId?: string
    ) {
      const stored = await options.tokenStore
        .getWorkspaceSharedToken({ workspaceId, provider: 'google-drive' })
        .catch(() => null);
      if (!stored) {
        throw new ByosBrokerError(
          409,
          'BYOS_DISCONNECTED',
          'Google Drive is not connected for this workspace.'
        );
      }
      const accessToken = await refreshCloudAccessToken(stored);
      if (!accessToken) {
        throw new ByosBrokerError(
          401,
          'BYOS_AUTH_EXPIRED',
          'Google Drive authorization expired. Reconnect Google Drive in Settings.'
        );
      }
      return folderRegistry.bindCanonicalWorkspaceFolderId({
        workspaceId,
        workspaceFolderId,
        expectedRootFolderId,
        driveAccountEmail: stored.email,
        fetchImpl,
        accessToken,
      });
    },

    async ensureRootAndAdminFolder(params: {
      workspaceId: string;
      adminUid: string;
    }) {
      const stored = await options.tokenStore
        .getWorkspaceSharedToken({ workspaceId: params.workspaceId, provider: 'google-drive' })
        .catch(() => null);
      if (!stored) {
        throw new ByosBrokerError(
          409,
          'BYOS_DISCONNECTED',
          'Admin Google Drive is not connected for this workspace.'
        );
      }
      const accessToken = await refreshCloudAccessToken(stored);
      if (!accessToken) {
        throw new ByosBrokerError(
          401,
          'BYOS_AUTH_EXPIRED',
          'Admin Google Drive authorization expired. Reconnect Google Drive in Settings.'
        );
      }
      return folderRegistry.ensureTwoLevelRootAndAdminFolder({
        workspaceId: params.workspaceId,
        adminUid: params.adminUid,
        driveAccountEmail: stored.email,
        fetchImpl,
        accessToken,
      });
    },

    async ensureMemberFolder(params: {
      workspaceId: string;
      memberUid: string;
      expectedRootFolderId?: string;
      onCheckpoint?: (checkpoint: DriveProvisioningCheckpoint) => void | Promise<void>;
    }) {
      const stored = await options.tokenStore
        .getWorkspaceSharedToken({ workspaceId: params.workspaceId, provider: 'google-drive' })
        .catch(() => null);
      if (!stored) {
        throw new ByosBrokerError(
          409,
          'BYOS_DISCONNECTED',
          'Admin Google Drive is not connected for this workspace.'
        );
      }
      const accessToken = await refreshCloudAccessToken(stored);
      if (!accessToken) {
        throw new ByosBrokerError(
          401,
          'BYOS_AUTH_EXPIRED',
          'Admin Google Drive authorization expired. Ask the Company Admin to reconnect Google Drive.'
        );
      }
      return folderRegistry.ensureTwoLevelMemberFolder({
        workspaceId: params.workspaceId,
        memberUid: params.memberUid,
        expectedRootFolderId: params.expectedRootFolderId,
        driveAccountEmail: stored.email,
        fetchImpl,
        accessToken,
        onCheckpoint: params.onCheckpoint,
      });
    },

    async resolveCanonicalEmployeeFolderId(params: { workspaceId: string; uid: string }) {
      const stored = await options.tokenStore
        .getWorkspaceSharedToken({ workspaceId: params.workspaceId, provider: 'google-drive' })
        .catch(() => null);
      if (!stored) {
        throw new ByosBrokerError(
          409,
          'BYOS_DISCONNECTED',
          'Admin Google Drive is not connected for this workspace.'
        );
      }
      const accessToken = await refreshCloudAccessToken(stored);
      if (!accessToken) {
        throw new ByosBrokerError(
          401,
          'BYOS_AUTH_EXPIRED',
          'Admin Google Drive authorization expired. Ask the Company Admin to reconnect Google Drive.'
        );
      }
      return folderRegistry.resolveCanonicalEmployeeFolderId({
        workspaceId: params.workspaceId,
        uid: params.uid,
        expectedAccountEmail: stored.email,
        fetchImpl,
        accessToken,
      });
    },

    async getValidGoogleAccessToken(workspaceId: string): Promise<{
      accessToken: string;
      email: string | null;
      uid: string;
      tokenRef: string;
    }> {
      const stored = await options.tokenStore
        .getWorkspaceSharedToken({ workspaceId, provider: 'google-drive' })
        .catch(() => null);
      if (!stored) {
        throw new ByosBrokerError(
          409,
          'BYOS_DISCONNECTED',
          'Admin Google Drive is not connected for this workspace.'
        );
      }
      const accessToken = await refreshCloudAccessToken(stored);
      if (!accessToken) {
        throw new ByosBrokerError(
          401,
          'BYOS_AUTH_EXPIRED',
          'Admin Google Drive authorization expired. Ask the Company Admin to reconnect Google Drive.'
        );
      }
      const resolvedRef = options.tokenStore.resolveStorageReference
        ? options.tokenStore.resolveStorageReference({
            workspaceId,
            uid: stored.uid,
            provider: 'google-drive',
            credentialScope: stored.credentialScope,
          }).reference
        : `unknown:${workspaceId}:google-drive`;
      return {
        accessToken,
        email: stored.email ?? null,
        uid: stored.uid,
        tokenRef: resolvedRef,
      };
    },

    async resolveLegacyStage1Transport(
      workspaceId: string
    ): Promise<LegacyStage1TransportResult | null> {
      const canonicalWorkspaceId = extractCanonicalWorkspaceId(workspaceId) || workspaceId;
      const stored = await options.tokenStore
        .getWorkspaceSharedToken({ workspaceId: canonicalWorkspaceId, provider: 'google-drive' })
        .catch(() => null);
      if (!stored) {
        throw new Stage1TransportResolutionError(
          'BYOS_DISCONNECTED',
          'Admin Google Drive is not connected for this workspace.',
          'auth'
        );
      }
      const accessToken = await refreshCloudAccessToken(stored);
      if (!accessToken) {
        throw new Stage1TransportResolutionError(
          'BYOS_AUTH_EXPIRED',
          'Admin Google Drive authorization expired. Reconnect Google Drive before recovering Stage 1 archives.',
          'auth'
        );
      }

      const stage2Repo = options.getStage2DriveRepository?.() ?? null;
      const identityRegistry = options.getDriveIdentityRegistry?.() ?? null;

      let fsIdentity: Awaited<ReturnType<DriveIdentityRegistry['getWorkspaceIdentity']>> = null;
      if (identityRegistry) {
        try {
          fsIdentity = await identityRegistry.getWorkspaceIdentity(canonicalWorkspaceId);
        } catch (idErr) {
          if (idErr instanceof DriveIdentityError && idErr.code !== 'DRIVE_IDENTITY_UNAVAILABLE') {
            throw new Stage1TransportResolutionError(
              'DRIVE_IDENTITY_MISMATCH',
              idErr.message,
              'folder_identity',
              idErr.details
            );
          }
          // If Firestore is explicitly unavailable while a Stage 1 lookup is attempted,
          // do NOT silently trust a potentially stale PG root over an unreachable authoritative source.
          if (idErr instanceof DriveIdentityError && idErr.code === 'DRIVE_IDENTITY_UNAVAILABLE') {
            throw new Stage1TransportResolutionError(
              'DRIVE_IDENTITY_UNAVAILABLE',
              idErr.message,
              'folder_identity'
            );
          }
          throw idErr;
        }
      }

      const [stage2Conn, legacyRecord, stage2Members] = await Promise.all([
        stage2Repo ? stage2Repo.getConnection(canonicalWorkspaceId).catch(() => null) : Promise.resolve(null),
        folderRegistry ? folderRegistry.getRecord(canonicalWorkspaceId).catch(() => null) : Promise.resolve(null),
        stage2Repo
          ? stage2Repo.listMemberFolders(canonicalWorkspaceId, { includeRevoked: true }).catch(() => [])
          : Promise.resolve([]),
      ]);

      // Strict cross-checks: NEVER silently prefer stale PostgreSQL/folderRegistry IDs over Firestore.
      if (
        fsIdentity?.rootFolderId &&
        stage2Conn?.rootFolderId &&
        fsIdentity.rootFolderId !== stage2Conn.rootFolderId
      ) {
        throw new Stage1TransportResolutionError(
          'DRIVE_IDENTITY_MISMATCH',
          `PostgreSQL root_folder_id (${stage2Conn.rootFolderId}) disagrees with authoritative Firestore workspaces.rootFolderId (${fsIdentity.rootFolderId}).`,
          'folder_identity',
          {
            scope: 'postgres_vs_firestore_root',
            firestoreRootFolderId: fsIdentity.rootFolderId,
            postgresRootFolderId: stage2Conn.rootFolderId,
          }
        );
      }
      if (
        fsIdentity?.rootFolderId &&
        legacyRecord?.rootFolderId &&
        fsIdentity.rootFolderId !== legacyRecord.rootFolderId
      ) {
        throw new Stage1TransportResolutionError(
          'DRIVE_IDENTITY_MISMATCH',
          `Folder registry rootFolderId (${legacyRecord.rootFolderId}) disagrees with authoritative Firestore workspaces.rootFolderId (${fsIdentity.rootFolderId}).`,
          'folder_identity',
          {
            scope: 'folder_registry_vs_firestore_root',
            firestoreRootFolderId: fsIdentity.rootFolderId,
            folderRegistryRootFolderId: legacyRecord.rootFolderId,
          }
        );
      }
      if (
        !fsIdentity?.rootFolderId &&
        stage2Conn?.rootFolderId &&
        legacyRecord?.rootFolderId &&
        stage2Conn.rootFolderId !== legacyRecord.rootFolderId
      ) {
        throw new Stage1TransportResolutionError(
          'DRIVE_IDENTITY_MISMATCH',
          `PostgreSQL root_folder_id (${stage2Conn.rootFolderId}) disagrees with folder registry rootFolderId (${legacyRecord.rootFolderId}).`,
          'folder_identity',
          {
            scope: 'postgres_vs_folder_registry_root',
            postgresRootFolderId: stage2Conn.rootFolderId,
            folderRegistryRootFolderId: legacyRecord.rootFolderId,
          }
        );
      }

      // Authoritative precedence: Firestore -> folderRegistry -> PG connection mirror (never Stage 2 CRM folder).
      let rootFolderId: string | null = null;
      let identitySource: LegacyStage1TransportResult['identitySource'] = 'firestore';
      if (fsIdentity?.rootFolderId) {
        rootFolderId = fsIdentity.rootFolderId;
        identitySource = 'firestore';
      } else if (legacyRecord?.rootFolderId) {
        rootFolderId = legacyRecord.rootFolderId;
        identitySource = 'folder_registry';
      } else if (stage2Conn?.rootFolderId) {
        rootFolderId = stage2Conn.rootFolderId;
        identitySource = 'postgres_connection';
      }

      if (!rootFolderId) {
        return null;
      }

      // Never allow Stage 1 recovery to target any Stage 2 Members / Admin_UID / Staff_UID / CRM folder.
      const forbiddenStage2Ids = new Set<string>();
      if (stage2Conn?.membersFolderId) forbiddenStage2Ids.add(stage2Conn.membersFolderId);
      if (fsIdentity?.membersFolderId) forbiddenStage2Ids.add(fsIdentity.membersFolderId);
      for (const mf of stage2Members) {
        if (mf.memberRootFolderId) forbiddenStage2Ids.add(mf.memberRootFolderId);
        if (mf.crmFolderId) forbiddenStage2Ids.add(mf.crmFolderId);
      }
      if (legacyRecord?.adminFolderId) forbiddenStage2Ids.add(legacyRecord.adminFolderId);
      for (const mId of Object.values(legacyRecord?.memberFolderIds || {})) {
        if (mId) forbiddenStage2Ids.add(mId);
      }

      if (forbiddenStage2Ids.has(rootFolderId)) {
        throw new Stage1TransportResolutionError(
          'DRIVE_IDENTITY_MISMATCH',
          `Resolved Stage 1 root folder (${rootFolderId}) points to a Stage 2 member/CRM folder. Refusing to treat Stage 2 folder as Stage 1 archive.`,
          'folder_identity',
          { rootFolderId }
        );
      }

      const authHeaders = { Authorization: `Bearer ${accessToken}` };
      const getDriveMeta = async (id: string) => {
        const resp = await serverFetchWithByosRetry(
          fetchImpl,
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=id,name,mimeType,trashed,parents,modifiedTime,version,headRevisionId`,
          { headers: authHeaders },
          { provider: 'google-drive', retryable: true }
        );
        if (resp.status === 401) {
          throw new Stage1TransportResolutionError(
            'BYOS_AUTH_EXPIRED',
            'Owner Google Drive session expired while verifying Stage 1 root folder.',
            'auth'
          );
        }
        if (resp.status === 404) return null;
        if (!resp.ok) {
          throw new Error(`Google Drive folder metadata lookup failed (${resp.status}).`);
        }
        return (await resp.json()) as {
          id?: string;
          name?: string;
          mimeType?: string;
          trashed?: boolean;
          parents?: string[];
          modifiedTime?: string;
          version?: string;
          headRevisionId?: string;
        };
      };

      const rootMeta = await getDriveMeta(rootFolderId);
      if (!rootMeta?.id || rootMeta.trashed || rootMeta.mimeType !== DRIVE_FOLDER_MIME) {
        throw new Stage1TransportResolutionError(
          'STAGE1_FOLDER_NOT_FOUND',
          `Authoritative Stage 1 root folder (${rootFolderId}) is missing, trashed, or not a Google Drive folder.`,
          'folder_identity',
          { rootFolderId, identitySource }
        );
      }

      const listChildFoldersByName = async (parentId: string, name: string) => {
        const q = encodeURIComponent(
          `name='${name.replace(/'/g, "\\'")}' and '${parentId}' in parents and mimeType='${DRIVE_FOLDER_MIME}' and trashed=false`
        );
        const resp = await serverFetchWithByosRetry(
          fetchImpl,
          `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,mimeType,trashed,parents)&pageSize=10`,
          { headers: authHeaders },
          { provider: 'google-drive', retryable: true }
        );
        if (resp.status === 401) {
          throw new Stage1TransportResolutionError(
            'BYOS_AUTH_EXPIRED',
            'Owner Google Drive session expired while inspecting Stage 1 layout.',
            'auth'
          );
        }
        if (!resp.ok) {
          throw new Error(`Google Drive subfolder discovery failed (${resp.status}).`);
        }
        const json = (await resp.json()) as {
          files?: Array<{ id?: string; name?: string; mimeType?: string; trashed?: boolean; parents?: string[] }>;
        };
        return (json.files || []).filter((f) => Boolean(f.id) && !f.trashed);
      };

      const lookupFileInFolder = async (folderId: string, relPath: string) => {
        const clean = relPath.replace(/^\/+/, '');
        const parts = clean.split('/').filter(Boolean);
        const fileName = parts.pop() || clean;
        let parentId = folderId;
        for (const dirName of parts) {
          // Only allow read-only lookup inside legacy `archive/` nested folder, NEVER `Members/`
          if (dirName !== 'archive') return null;
          const dirs = await listChildFoldersByName(parentId, dirName);
          if (dirs.length !== 1 || !dirs[0]?.id) return null;
          parentId = dirs[0].id;
        }
        if (forbiddenStage2Ids.has(parentId)) {
          throw new Stage1TransportResolutionError(
            'DRIVE_IDENTITY_MISMATCH',
            `Refusing Stage 1 file lookup inside Stage 2 folder (${parentId}).`,
            'folder_identity',
            { parentId }
          );
        }
        // Prefer canonical registered Drive file ID when available in folderRegistry
        if (folderRegistry) {
          const memberUid = stored.uid || 'workspace';
          const regEntry =
            (await folderRegistry
              .getCanonicalFileId({
                workspaceId: canonicalWorkspaceId,
                uid: memberUid,
                relativePath: clean,
              })
              .catch(() => null)) ??
            (await folderRegistry
              .getCanonicalFileId({
                workspaceId: canonicalWorkspaceId,
                uid: 'workspace',
                relativePath: clean,
              })
              .catch(() => null));
          if (regEntry?.fileId) {
            const meta = await getDriveMeta(regEntry.fileId);
            if (!meta?.id || meta.trashed) {
              // Registered canonical ID is missing/trashed: NEVER substitute another file by name.
              return null;
            }
            if (Array.isArray(meta.parents) && meta.parents.length > 0 && !meta.parents.includes(parentId)) {
              throw new Stage1TransportResolutionError(
                'DRIVE_IDENTITY_MISMATCH',
                `Registered Stage 1 file ${meta.id} (${clean}) is no longer inside its expected parent folder.`,
                'folder_identity',
                { fileId: meta.id, expectedParentId: parentId }
              );
            }
            return {
              id: meta.id,
              parentId,
              fileName,
              versionToken: meta.headRevisionId || meta.version || meta.modifiedTime,
              modifiedTime: meta.modifiedTime,
            };
          }
        }

        const q = encodeURIComponent(
          `name='${fileName.replace(/'/g, "\\'")}' and '${parentId}' in parents and mimeType!='${DRIVE_FOLDER_MIME}' and trashed=false`
        );
        const resp = await serverFetchWithByosRetry(
          fetchImpl,
          `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,modifiedTime,version,headRevisionId,parents)&pageSize=5`,
          { headers: authHeaders },
          { provider: 'google-drive', retryable: true }
        );
        if (resp.status === 401) {
          throw new Stage1TransportResolutionError(
            'BYOS_AUTH_EXPIRED',
            'Owner Google Drive session expired while locating Stage 1 archive file.',
            'auth'
          );
        }
        if (!resp.ok) {
          throw new Error(`Google Drive Stage 1 file lookup failed (${resp.status}).`);
        }
        const json = (await resp.json()) as {
          files?: Array<{ id?: string; modifiedTime?: string; version?: string; headRevisionId?: string }>;
        };
        const matches = (json.files || []).filter((f) => Boolean(f.id));
        if (matches.length > 1) {
          throw new Stage1TransportResolutionError(
            'STAGE1_FOLDER_DUPLICATE',
            `Multiple (${matches.length}) Stage 1 files named "${fileName}" found inside folder ${parentId}. Refusing ambiguous recovery.`,
            'folder_identity',
            { folderId: parentId, fileName, count: matches.length }
          );
        }
        const hit = matches[0];
        if (!hit?.id) return null;
        return {
          id: hit.id,
          parentId,
          fileName,
          versionToken: hit.headRevisionId || hit.version || hit.modifiedTime,
          modifiedTime: hit.modifiedTime,
        };
      };

      const folderHasManifest = async (folderId: string): Promise<boolean> => {
        const flat = await lookupFileInFolder(folderId, 'crm_manifest.json');
        if (flat) return true;
        const legacy = await lookupFileInFolder(folderId, 'archive/manifest.json');
        return Boolean(legacy);
      };

      const resolveLegacyWsSubfolder = async (): Promise<string | null> => {
        const wsSlug = sanitizeWorkspaceFolderSlug(canonicalWorkspaceId);
        // Prefer canonical legacyRecord.workspaceFolderId when it belongs under rootFolderId
        if (legacyRecord?.workspaceFolderId) {
          if (forbiddenStage2Ids.has(legacyRecord.workspaceFolderId)) {
            throw new Stage1TransportResolutionError(
              'DRIVE_IDENTITY_MISMATCH',
              `Legacy workspaceFolderId (${legacyRecord.workspaceFolderId}) points to a Stage 2 member/CRM folder.`,
              'folder_identity'
            );
          }
          const wsMeta = await getDriveMeta(legacyRecord.workspaceFolderId);
          if (wsMeta?.id && !wsMeta.trashed && wsMeta.mimeType === DRIVE_FOLDER_MIME) {
            if (Array.isArray(wsMeta.parents) && wsMeta.parents.length > 0 && !wsMeta.parents.includes(rootFolderId!)) {
              throw new Stage1TransportResolutionError(
                'DRIVE_IDENTITY_MISMATCH',
                `Legacy workspaceFolderId (${wsMeta.id}) is not located beneath verified Stage 1 root folder (${rootFolderId}).`,
                'folder_identity'
              );
            }
            return wsMeta.id;
          }
        }
        if (!wsSlug) return null;
        const matches = await listChildFoldersByName(rootFolderId!, wsSlug);
        if (matches.length > 1) {
          throw new Stage1TransportResolutionError(
            'STAGE1_FOLDER_DUPLICATE',
            `Multiple (${matches.length}) legacy workspace folders named "${wsSlug}" were detected under Stage 1 root ${rootFolderId}. None were deleted or modified.`,
            'folder_identity',
            { rootFolderId, folderName: wsSlug, duplicateIds: matches.map((m) => m.id) }
          );
        }
        const candidateId = matches[0]?.id ?? null;
        if (candidateId && forbiddenStage2Ids.has(candidateId)) {
          return null;
        }
        return candidateId;
      };

      // Strictly read-only discovery across both historical layouts:
      //  a) `Veylo CRM/<archive files>` (two_level)
      //  b) `Veylo CRM/ws_<workspaceId>/<archive files>` (legacy_three_level)
      const preferThreeLevel =
        legacyRecord?.hierarchyMode === 'legacy_three_level' || Boolean(legacyRecord?.workspaceFolderId);
      let archiveFolderId = rootFolderId;
      let layoutMode: 'two_level' | 'legacy_three_level' = preferThreeLevel
        ? 'legacy_three_level'
        : 'two_level';
      let manifestFound = false;

      if (preferThreeLevel) {
        const wsFolderId = await resolveLegacyWsSubfolder();
        if (wsFolderId && (await folderHasManifest(wsFolderId))) {
          archiveFolderId = wsFolderId;
          layoutMode = 'legacy_three_level';
          manifestFound = true;
        } else if (await folderHasManifest(rootFolderId)) {
          archiveFolderId = rootFolderId;
          layoutMode = 'two_level';
          manifestFound = true;
        } else if (wsFolderId) {
          archiveFolderId = wsFolderId;
          layoutMode = 'legacy_three_level';
        }
      } else {
        if (await folderHasManifest(rootFolderId)) {
          archiveFolderId = rootFolderId;
          layoutMode = 'two_level';
          manifestFound = true;
        } else {
          const wsFolderId = await resolveLegacyWsSubfolder();
          if (wsFolderId && (await folderHasManifest(wsFolderId))) {
            archiveFolderId = wsFolderId;
            layoutMode = 'legacy_three_level';
            manifestFound = true;
          }
        }
      }

      const fileCache = new Map<string, { id: string; parentId: string; versionToken?: string; modifiedTime?: string }>();
      const cachedLookup = async (relPath: string) => {
        const clean = relPath.replace(/^\/+/, '');
        const existing = fileCache.get(clean);
        if (existing) return existing;
        const found = await lookupFileInFolder(archiveFolderId, clean);
        if (found) fileCache.set(clean, found);
        return found;
      };

      const rejectReadOnly = () => {
        throw new ByosTransportError(
          'read_only',
          'Stage 1 historical recovery transport is strictly read-only.'
        );
      };

      const readOnlyTransport: ServerCloudByosTransport = {
        providerId: 'google-drive',
        async listFiles(prefix?: string): Promise<ByosTransportFileEntry[]> {
          let folderId = archiveFolderId;
          const cleanPrefix = prefix ? prefix.replace(/^\/+|\/+$/g, '') : '';
          if (cleanPrefix) {
            if (cleanPrefix !== 'archive') return [];
            const dirs = await listChildFoldersByName(archiveFolderId, cleanPrefix);
            if (dirs.length !== 1 || !dirs[0]?.id) return [];
            folderId = dirs[0].id;
          }
          const q = encodeURIComponent(
            `'${folderId}' in parents and mimeType!='${DRIVE_FOLDER_MIME}' and trashed=false`
          );
          const resp = await serverFetchWithByosRetry(
            fetchImpl,
            `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,size,modifiedTime,version)&pageSize=1000`,
            { headers: authHeaders },
            { provider: 'google-drive', retryable: true }
          );
          if (resp.status === 401) {
            throw new Stage1TransportResolutionError(
              'BYOS_AUTH_EXPIRED',
              'Owner Google Drive session expired.',
              'auth'
            );
          }
          if (!resp.ok) return [];
          const json = (await resp.json()) as {
            files?: Array<{ name?: string; size?: string; modifiedTime?: string; version?: string }>;
          };
          const pJoin = cleanPrefix ? `${cleanPrefix}/` : '';
          return (json.files || [])
            .filter((f) => Boolean(f.name))
            .map((f) => ({
              path: `${pJoin}${f.name}`,
              sizeBytes: Number(f.size) || 0,
              modifiedAt: f.modifiedTime,
              versionToken: f.version || f.modifiedTime,
            }));
        },
        async readFile(relPath: string): Promise<ByosReadResult | null> {
          const hit = await cachedLookup(relPath);
          if (!hit) return null;
          const resp = await serverFetchWithByosRetry(
            fetchImpl,
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(hit.id)}?alt=media`,
            { headers: authHeaders },
            { provider: 'google-drive', retryable: true }
          );
          if (resp.status === 404) return null;
          if (resp.status === 401) {
            throw new Stage1TransportResolutionError(
              'BYOS_AUTH_EXPIRED',
              'Owner Google Drive session expired.',
              'auth'
            );
          }
          if (!resp.ok) throw new Error(`Google Drive Stage 1 media read failed (${resp.status}).`);
          return {
            content: await resp.text(),
            versionToken: resp.headers.get('ETag') || hit.versionToken,
            modifiedAt: hit.modifiedTime,
          };
        },
        async writeFileConditional() {
          return rejectReadOnly();
        },
        async deleteFile() {
          return rejectReadOnly();
        },
        async uploadBinaryStream() {
          return rejectReadOnly();
        },
        async downloadBinaryStream({ relativePath }): Promise<ServerBinaryDownloadResult> {
          if (!relativePath) {
            throw new ByosTransportError('not_found', 'Relative path required for Stage 1 binary download.');
          }
          const hit = await cachedLookup(relativePath);
          if (!hit) {
            throw new ByosTransportError('not_found', `Stage 1 archive file not found: ${relativePath}`);
          }
          const resp = await serverFetchWithByosRetry(
            fetchImpl,
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(hit.id)}?alt=media`,
            { headers: authHeaders },
            { provider: 'google-drive', retryable: true }
          );
          if (resp.status === 401) {
            throw new Stage1TransportResolutionError(
              'BYOS_AUTH_EXPIRED',
              'Owner Google Drive session expired.',
              'auth'
            );
          }
          if (resp.status === 404) {
            throw new ByosTransportError('not_found', `Stage 1 archive file missing: ${relativePath}`);
          }
          if (!resp.ok) {
            throw new Error(`Google Drive Stage 1 binary download failed (${resp.status}).`);
          }
          return {
            stream: resp.body,
            arrayBufferFallback: () => resp.arrayBuffer(),
            contentType: resp.headers.get('content-type') || undefined,
            contentLength: Number(resp.headers.get('content-length')) || undefined,
          };
        },
        async deleteBinaryFile() {
          return rejectReadOnly();
        },
      };

      return {
        provider: 'google-drive',
        transport: readOnlyTransport,
        rootFolderId,
        archiveFolderId,
        layoutMode,
        identitySource,
        manifestFound,
      };
    },
  };
}
