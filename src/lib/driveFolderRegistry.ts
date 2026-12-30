import fs from 'node:fs/promises';
import path from 'node:path';
import {
  getFirebaseAdminFirestore,
  resolveFirebaseAdminCredentialConfig,
} from './firebaseAdmin.ts';

export const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
export const CANONICAL_ROOT_FOLDER_NAME = 'Veylo CRM';
export const LEGACY_ROOT_FOLDER_NAME = 'Veylo_CRM_Data';
export const DRIVE_REGISTRY_VERSION = 2;

export type DriveFolderHealthStatus = 'healthy' | 'repair_required';
export type DriveVerificationStatus = 'verified' | 'unverified' | 'repair_required';
export type DriveProvisioningStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
export type DriveHierarchyMode = 'two_level' | 'legacy_three_level';
export type DriveProvisioningCheckpoint =
  | 'verify_root'
  | 'resolve_member_folder'
  | 'persist_mapping'
  | 'verify_mapping'
  | 'completed';

export interface DriveEmployeeFolderMetadata {
  workspaceId: string;
  uid: string;
  folderId: string;
  parentId: string;
  mimeType: string;
  provisioningStatus: DriveProvisioningStatus;
  verificationStatus: DriveVerificationStatus;
  lastCheckpoint: DriveProvisioningCheckpoint | null;
  lastError: string | null;
  verifiedAtIso: string | null;
  updatedAtIso: string;
}

export interface CanonicalDriveFileEntry {
  fileId: string;
  workspaceId: string;
  uid: string;
  parentFolderId: string;
  relativePath: string;
  mimeType: string;
  revision: number;
  checksum: string | null;
  updatedAtIso: string;
}

export interface DriveFolderRegistryRecord {
  workspaceId: string;
  adminUid: string | null;
  provider: 'google-drive';
  driveAccountEmail: string | null;
  rootFolderId: string | null;
  rootFolderName: string;
  rootMimeType: string | null;
  rootParentId: string | null;
  registryVersion: number;
  hierarchyMode: DriveHierarchyMode;
  connectionStatus: 'connected' | 'disconnected' | 'needs_reconnect';
  verificationStatus: DriveVerificationStatus;
  /** @deprecated Legacy 3-level field preserved strictly for read-only migration inventory */
  workspaceFolderId: string | null;
  sharedWorkspaceFolderId: string | null;
  adminFolderId: string | null;
  adminFolderMeta: DriveEmployeeFolderMetadata | null;
  memberFolderIds: Record<string, string>;
  memberFolderMeta: Record<string, DriveEmployeeFolderMetadata>;
  canonicalFileIds: Record<string, CanonicalDriveFileEntry>;
  subfolders: Record<string, string>;
  status: DriveFolderHealthStatus;
  repairReason: string | null;
  duplicateRootFolderIds: string[];
  lastVerifiedAtIso: string | null;
  updatedAtIso: string;
}

export interface DriveFolderRegistryBackend {
  name: 'firestore' | 'durable-directory' | 'test-memory';
  get: (workspaceId: string) => Promise<DriveFolderRegistryRecord | null>;
  set: (record: DriveFolderRegistryRecord) => Promise<void>;
  delete: (workspaceId: string) => Promise<void>;
}

export class DriveFolderRepairError extends Error {
  readonly status = 409;
  readonly code: 'DRIVE_FOLDER_REPAIR_REQUIRED' | 'DUPLICATE_DRIVE_FOLDERS_DETECTED';
  readonly folderId?: string;
  readonly duplicateFolderIds?: string[];

  constructor(
    code: 'DRIVE_FOLDER_REPAIR_REQUIRED' | 'DUPLICATE_DRIVE_FOLDERS_DETECTED',
    message: string,
    extra?: { folderId?: string; duplicateFolderIds?: string[] }
  ) {
    super(message);
    this.name = 'DriveFolderRepairError';
    this.code = code;
    this.folderId = extra?.folderId;
    this.duplicateFolderIds = extra?.duplicateFolderIds;
  }
}

export interface DriveFileMetadata {
  id: string;
  name: string;
  mimeType: string;
  trashed: boolean;
  parents?: string[];
  owners?: Array<{ emailAddress?: string; me?: boolean }>;
  createdTime?: string;
  modifiedTime?: string;
  size?: string;
}

export interface DuplicateWorkspaceFolderCandidate {
  folderId: string;
  parentId: string;
  name: string;
  createdTime: string | null;
  modifiedTime: string | null;
  ownerEmails: string[];
  hasManifest: boolean;
  manifestVersion: number | null;
  watermarkSeq: number | null;
  manifestVerifiedAt: string | null;
  totalActiveRecords: number | null;
  hasLegacyWorkspaceFile: boolean;
  fileCount: number;
  matchesStoredCanonicalId: boolean;
}

export interface DuplicateRootFolderSummary {
  folderId: string;
  name: string;
  createdTime: string | null;
  modifiedTime: string | null;
  ownerEmails: string[];
  workspaceFolders: Array<{
    folderId: string;
    name: string;
    parentId?: string;
    createdTime?: string | null;
    modifiedTime?: string | null;
    ownerEmails?: string[];
    hasManifest: boolean;
    manifestVersion: number | null;
    watermarkSeq: number | null;
    manifestVerifiedAt: string | null;
    totalActiveRecords: number | null;
    hasLegacyWorkspaceFile: boolean;
    fileCount: number;
    matchesStoredCanonicalId?: boolean;
  }>;
  latestManifestWatermark: number;
  latestManifestVerifiedAt: string | null;
  totalFilesCount: number;
  matchesStoredCanonicalId: boolean;
}

export interface DuplicateFolderInspectionReport {
  workspaceId: string;
  canonicalRootFolderId: string | null;
  canonicalWorkspaceFolderId?: string | null;
  duplicateCount: number;
  hasDuplicates: boolean;
  hasWorkspaceDuplicates?: boolean;
  duplicateWorkspaceFolders?: DuplicateWorkspaceFolderCandidate[];
  recommendedWorkspaceFolderId?: string | null;
  folders: DuplicateRootFolderSummary[];
  recommendedCanonicalFolderId: string | null;
  recommendedReason: string;
  requiresApprovalForCleanup: true;
  inspectedAtIso: string;
}

function isTestRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID)
  );
}

function emptyRecord(workspaceId: string, nowIso = new Date().toISOString()): DriveFolderRegistryRecord {
  return {
    workspaceId,
    adminUid: null,
    provider: 'google-drive',
    driveAccountEmail: null,
    rootFolderId: null,
    rootFolderName: CANONICAL_ROOT_FOLDER_NAME,
    rootMimeType: null,
    rootParentId: null,
    registryVersion: DRIVE_REGISTRY_VERSION,
    hierarchyMode: 'two_level',
    connectionStatus: 'disconnected',
    verificationStatus: 'unverified',
    workspaceFolderId: null,
    sharedWorkspaceFolderId: null,
    adminFolderId: null,
    adminFolderMeta: null,
    memberFolderIds: {},
    memberFolderMeta: {},
    canonicalFileIds: {},
    subfolders: {},
    status: 'healthy',
    repairReason: null,
    duplicateRootFolderIds: [],
    lastVerifiedAtIso: null,
    updatedAtIso: nowIso,
  };
}

function normalizeRegistryRecord(
  workspaceId: string,
  raw: Partial<DriveFolderRegistryRecord> | null | undefined
): DriveFolderRegistryRecord {
  const base = emptyRecord(workspaceId);
  if (!raw || typeof raw !== 'object') return base;
  const legacyWsFolderId =
    typeof raw.workspaceFolderId === 'string' && raw.workspaceFolderId.trim()
      ? raw.workspaceFolderId.trim()
      : null;
  const rootFolderId =
    typeof raw.rootFolderId === 'string' && raw.rootFolderId.trim()
      ? raw.rootFolderId.trim()
      : null;
  const adminFolderId =
    typeof raw.adminFolderId === 'string' && raw.adminFolderId.trim()
      ? raw.adminFolderId.trim()
      : null;
  const status: DriveFolderHealthStatus = raw.status === 'repair_required' ? 'repair_required' : 'healthy';
  return {
    workspaceId,
    adminUid:
      typeof raw.adminUid === 'string' && raw.adminUid.trim() ? raw.adminUid.trim() : null,
    provider: 'google-drive',
    driveAccountEmail:
      typeof raw.driveAccountEmail === 'string' && raw.driveAccountEmail.trim()
        ? raw.driveAccountEmail.trim().toLowerCase()
        : null,
    rootFolderId,
    rootFolderName:
      typeof raw.rootFolderName === 'string' && raw.rootFolderName.trim()
        ? raw.rootFolderName.trim()
        : CANONICAL_ROOT_FOLDER_NAME,
    rootMimeType:
      typeof raw.rootMimeType === 'string' && raw.rootMimeType.trim()
        ? raw.rootMimeType.trim()
        : null,
    rootParentId:
      typeof raw.rootParentId === 'string' && raw.rootParentId.trim()
        ? raw.rootParentId.trim()
        : null,
    registryVersion:
      typeof raw.registryVersion === 'number' && Number.isFinite(raw.registryVersion)
        ? raw.registryVersion
        : DRIVE_REGISTRY_VERSION,
    hierarchyMode:
      raw.hierarchyMode === 'legacy_three_level'
        ? 'legacy_three_level'
        : legacyWsFolderId && !adminFolderId
          ? 'legacy_three_level'
          : 'two_level',
    connectionStatus:
      raw.connectionStatus === 'connected' || raw.connectionStatus === 'needs_reconnect'
        ? raw.connectionStatus
        : rootFolderId
          ? 'connected'
          : 'disconnected',
    verificationStatus:
      raw.verificationStatus === 'verified' || raw.verificationStatus === 'repair_required'
        ? raw.verificationStatus
        : status === 'repair_required'
          ? 'repair_required'
          : 'unverified',
    workspaceFolderId: legacyWsFolderId,
    sharedWorkspaceFolderId:
      typeof raw.sharedWorkspaceFolderId === 'string' && raw.sharedWorkspaceFolderId.trim()
        ? raw.sharedWorkspaceFolderId.trim()
        : null,
    adminFolderId,
    adminFolderMeta:
      raw.adminFolderMeta && typeof raw.adminFolderMeta === 'object'
        ? { ...raw.adminFolderMeta }
        : null,
    memberFolderIds:
      raw.memberFolderIds && typeof raw.memberFolderIds === 'object' && !Array.isArray(raw.memberFolderIds)
        ? { ...raw.memberFolderIds }
        : {},
    memberFolderMeta:
      raw.memberFolderMeta && typeof raw.memberFolderMeta === 'object' && !Array.isArray(raw.memberFolderMeta)
        ? { ...raw.memberFolderMeta }
        : {},
    canonicalFileIds:
      raw.canonicalFileIds && typeof raw.canonicalFileIds === 'object' && !Array.isArray(raw.canonicalFileIds)
        ? { ...raw.canonicalFileIds }
        : {},
    subfolders:
      raw.subfolders && typeof raw.subfolders === 'object' && !Array.isArray(raw.subfolders)
        ? { ...raw.subfolders }
        : {},
    status,
    repairReason:
      typeof raw.repairReason === 'string' && raw.repairReason.trim()
        ? raw.repairReason.trim()
        : null,
    duplicateRootFolderIds: Array.isArray(raw.duplicateRootFolderIds)
      ? Array.from(new Set(raw.duplicateRootFolderIds.map(String).filter(Boolean)))
      : [],
    lastVerifiedAtIso:
      typeof raw.lastVerifiedAtIso === 'string' ? raw.lastVerifiedAtIso : null,
    updatedAtIso:
      typeof raw.updatedAtIso === 'string' ? raw.updatedAtIso : base.updatedAtIso,
  };
}

export function createInMemoryFolderRegistryBackend(): DriveFolderRegistryBackend {
  const map = new Map<string, DriveFolderRegistryRecord>();
  return {
    name: 'test-memory',
    async get(workspaceId) {
      const found = map.get(workspaceId);
      return found ? structuredClone(found) : null;
    },
    async set(record) {
      map.set(record.workspaceId, structuredClone(record));
    },
    async delete(workspaceId) {
      map.delete(workspaceId);
    },
  };
}

function createDurableDirectoryFolderRegistryBackend(dirPath: string): DriveFolderRegistryBackend {
  const resolvedDir = path.resolve(dirPath);
  const fileFor = (workspaceId: string): string => {
    const safe = workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
    return path.join(resolvedDir, `${safe}.folders.json`);
  };
  return {
    name: 'durable-directory',
    async get(workspaceId) {
      try {
        const raw = await fs.readFile(fileFor(workspaceId), 'utf8');
        const parsed = JSON.parse(raw) as Partial<DriveFolderRegistryRecord>;
        return normalizeRegistryRecord(workspaceId, parsed);
      } catch {
        return null;
      }
    },
    async set(record) {
      await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
      const target = fileFor(record.workspaceId);
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, target);
    },
    async delete(workspaceId) {
      await fs.unlink(fileFor(workspaceId)).catch(() => undefined);
    },
  };
}

function createFirestoreFolderRegistryBackend(
  getDb: () => ReturnType<typeof getFirebaseAdminFirestore> = getFirebaseAdminFirestore
): DriveFolderRegistryBackend {
  const wsDocRef = (workspaceId: string) => {
    const safe = workspaceId.trim();
    if (!safe || safe.includes('/')) {
      throw new Error('Invalid workspace ID for Drive folder registry.');
    }
    return getDb().collection('workspaces').doc(safe);
  };
  const docRef = (workspaceId: string) =>
    wsDocRef(workspaceId).collection('byos_folders').doc('canonical');
  const memberDocRef = (workspaceId: string, uid: string) => {
    const safeUid = uid.trim();
    if (!safeUid || safeUid.includes('/')) {
      throw new Error('Invalid member UID for Drive folder registry.');
    }
    return wsDocRef(workspaceId).collection('byos_folders').doc(`member_${safeUid}`);
  };
  return {
    name: 'firestore',
    async get(workspaceId) {
      const snap = await docRef(workspaceId).get();
      if (!snap.exists) return null;
      return normalizeRegistryRecord(
        workspaceId,
        snap.data() as Partial<DriveFolderRegistryRecord>
      );
    },
    async set(record) {
      const db = getDb();
      const batch = db.batch();
      batch.set(docRef(record.workspaceId), { ...record });
      // Mirror canonical root & admin binding directly onto the Admin workspace metadata document
      batch.set(
        wsDocRef(record.workspaceId),
        {
          canonicalRootFolderId: record.rootFolderId,
          canonicalRootFolderName: record.rootFolderName,
          adminDriveFolderId: record.adminFolderId,
          byosHierarchyVersion: record.registryVersion,
          byosHierarchyMode: record.hierarchyMode,
          byosDriveAccountEmail: record.driveAccountEmail,
          byosConnectionStatus: record.connectionStatus,
          byosVerificationStatus: record.verificationStatus,
          byosRepairReason: record.repairReason,
          byosLastVerifiedAtIso: record.lastVerifiedAtIso,
        },
        { merge: true }
      );
      // Persist deterministic per-employee folder mapping documents to prevent duplicate registrations
      for (const [uid, meta] of Object.entries(record.memberFolderMeta || {})) {
        if (!uid || uid.includes('/')) continue;
        batch.set(memberDocRef(record.workspaceId, uid), { ...meta }, { merge: true });
      }
      await batch.commit();
    },
    async delete(workspaceId) {
      await docRef(workspaceId).delete().catch(() => undefined);
    },
  };
}

export interface CreateDriveFolderRegistryOptions {
  backend?: DriveFolderRegistryBackend;
  durableDir?: string;
  useFirestore?: boolean;
  firestoreDbGetter?: () => ReturnType<typeof getFirebaseAdminFirestore>;
}

/**
 * Durable registry & per-path locking coordinator for canonical Google Drive Folder IDs.
 * Ensures folders are ALWAYS identified by their unique Drive file IDs rather than names,
 * verifies parent/account ownership, prevents concurrent duplicate creation, and enters a
 * recoverable repair state instead of silently creating replacements.
 */
export function createDriveFolderRegistry(options: CreateDriveFolderRegistryOptions = {}) {
  let resolvedBackend: DriveFolderRegistryBackend | null = options.backend ?? null;
  const locks = new Map<string, Promise<unknown>>();

  const getBackend = (): DriveFolderRegistryBackend => {
    if (resolvedBackend) return resolvedBackend;
    if (options.useFirestore === true) {
      resolvedBackend = createFirestoreFolderRegistryBackend(
        options.firestoreDbGetter || getFirebaseAdminFirestore
      );
      return resolvedBackend;
    }
    const explicitDir = (options.durableDir || process.env.BYOS_FOLDER_REGISTRY_DIR || '').trim();
    if (explicitDir) {
      resolvedBackend = createDurableDirectoryFolderRegistryBackend(explicitDir);
      return resolvedBackend;
    }
    if (isTestRuntime()) {
      resolvedBackend = createInMemoryFolderRegistryBackend();
      return resolvedBackend;
    }
    const credCfg = resolveFirebaseAdminCredentialConfig();
    if (
      options.useFirestore !== false &&
      (credCfg.serviceAccount || credCfg.projectId || process.env.NODE_ENV === 'production')
    ) {
      resolvedBackend = createFirestoreFolderRegistryBackend(
        options.firestoreDbGetter || getFirebaseAdminFirestore
      );
      return resolvedBackend;
    }
    resolvedBackend = createDurableDirectoryFolderRegistryBackend(
      path.join(process.cwd(), '.veylo-data', 'folder-registry')
    );
    return resolvedBackend;
  };

  const withLock = async <T>(lockKey: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => gate);
    locks.set(lockKey, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(lockKey) === chained) {
        locks.delete(lockKey);
      }
    }
  };

  return {
    getBackendName(): DriveFolderRegistryBackend['name'] {
      return getBackend().name;
    },

    async getRecord(workspaceId: string): Promise<DriveFolderRegistryRecord> {
      const existing = await getBackend().get(workspaceId);
      return existing ? normalizeRegistryRecord(workspaceId, existing) : emptyRecord(workspaceId);
    },

    async saveRecord(record: DriveFolderRegistryRecord): Promise<DriveFolderRegistryRecord> {
      const next: DriveFolderRegistryRecord = {
        ...normalizeRegistryRecord(record.workspaceId, record),
        updatedAtIso: new Date().toISOString(),
      };
      await getBackend().set(next);
      return next;
    },

    async deleteWorkspace(workspaceId: string): Promise<void> {
      await getBackend().delete(workspaceId);
    },

    async withFolderLock<T>(workspaceId: string, nodeKey: string, fn: () => Promise<T>): Promise<T> {
      return withLock(`${workspaceId}::${nodeKey}`, fn);
    },

    async verifyFolderId(params: {
      fetchImpl: typeof fetch;
      accessToken: string;
      folderId: string;
      expectedParentId?: string;
      expectedAccountEmail?: string | null;
    }): Promise<{ ok: true; meta: DriveFileMetadata } | { ok: false; reason: string; status: number }> {
      const resp = await params.fetchImpl(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(params.folderId)}?fields=id,name,mimeType,trashed,parents,owners(emailAddress,me)`,
        { headers: { Authorization: `Bearer ${params.accessToken}` } }
      );
      if (resp.status === 401) {
        return { ok: false, reason: 'Google Drive authorization expired.', status: 401 };
      }
      if (resp.status === 404) {
        return { ok: false, reason: `Stored Drive folder ID "${params.folderId}" was not found or deleted.`, status: 404 };
      }
      if (resp.status === 403) {
        return { ok: false, reason: `Stored Drive folder ID "${params.folderId}" is inaccessible to the connected account.`, status: 403 };
      }
      if (!resp.ok) {
        return { ok: false, reason: `Google Drive folder verification returned HTTP ${resp.status}.`, status: resp.status };
      }
      const meta = (await resp.json()) as DriveFileMetadata;
      if (!meta || meta.mimeType !== DRIVE_FOLDER_MIME) {
        return { ok: false, reason: `Stored ID "${params.folderId}" is not a Google Drive folder.`, status: 409 };
      }
      if (meta.trashed) {
        return { ok: false, reason: `Stored Drive folder "${meta.name}" (${params.folderId}) is in Trash.`, status: 409 };
      }
      if (
        params.expectedParentId &&
        (!Array.isArray(meta.parents) || !meta.parents.includes(params.expectedParentId))
      ) {
        return {
          ok: false,
          reason: `Stored Drive folder "${meta.name}" (${params.folderId}) is no longer under expected parent "${params.expectedParentId}".`,
          status: 409,
        };
      }
      if (params.expectedAccountEmail && Array.isArray(meta.owners) && meta.owners.length > 0) {
        const expectedLower = params.expectedAccountEmail.trim().toLowerCase();
        const matchesOwner = meta.owners.some(
          (o) => o.me === true || (o.emailAddress || '').trim().toLowerCase() === expectedLower
        );
        if (!matchesOwner) {
          return {
            ok: false,
            reason: `Stored Drive folder "${meta.name}" (${params.folderId}) does not belong to the connected Drive account (${expectedLower}).`,
            status: 403,
          };
        }
      }
      return { ok: true, meta };
    },

    async bindCanonicalRootFolderId(params: {
      workspaceId: string;
      rootFolderId: string;
      driveAccountEmail?: string | null;
      fetchImpl: typeof fetch;
      accessToken: string;
    }): Promise<DriveFolderRegistryRecord> {
      const check = await this.verifyFolderId({
        fetchImpl: params.fetchImpl,
        accessToken: params.accessToken,
        folderId: params.rootFolderId,
        expectedAccountEmail: params.driveAccountEmail ?? null,
      });
      if (!check.ok) {
        throw new DriveFolderRepairError('DRIVE_FOLDER_REPAIR_REQUIRED', check.reason, {
          folderId: params.rootFolderId,
        });
      }
      return withLock(`${params.workspaceId}::root`, async () => {
        const current = await this.getRecord(params.workspaceId);
        const nowIso = new Date().toISOString();
        const rootChanged = current.rootFolderId && current.rootFolderId !== params.rootFolderId;
        const next: DriveFolderRegistryRecord = {
          ...current,
          driveAccountEmail:
            params.driveAccountEmail?.trim().toLowerCase() ||
            current.driveAccountEmail ||
            check.meta.owners?.find((o) => o.me)?.emailAddress?.trim().toLowerCase() ||
            null,
          rootFolderId: params.rootFolderId,
          // Reset child mappings only when an admin explicitly re-binds to a different root ID
          workspaceFolderId: rootChanged ? null : current.workspaceFolderId,
          sharedWorkspaceFolderId: rootChanged ? null : current.sharedWorkspaceFolderId,
          memberFolderIds: rootChanged ? {} : current.memberFolderIds,
          subfolders: rootChanged ? {} : current.subfolders,
          status: 'healthy',
          repairReason: null,
          lastVerifiedAtIso: nowIso,
          updatedAtIso: nowIso,
        };
        return this.saveRecord(next);
      });
    },

    async bindCanonicalWorkspaceFolderId(params: {
      workspaceId: string;
      workspaceFolderId: string;
      expectedRootFolderId?: string;
      driveAccountEmail?: string | null;
      fetchImpl: typeof fetch;
      accessToken: string;
    }): Promise<DriveFolderRegistryRecord> {
      const currentBefore = await this.getRecord(params.workspaceId);
      const expectedParentId = params.expectedRootFolderId ?? currentBefore.rootFolderId ?? undefined;
      const check = await this.verifyFolderId({
        fetchImpl: params.fetchImpl,
        accessToken: params.accessToken,
        folderId: params.workspaceFolderId,
        expectedParentId,
        expectedAccountEmail: params.driveAccountEmail ?? currentBefore.driveAccountEmail ?? null,
      });
      if (!check.ok) {
        throw new DriveFolderRepairError('DRIVE_FOLDER_REPAIR_REQUIRED', check.reason, {
          folderId: params.workspaceFolderId,
        });
      }
      return withLock(`${params.workspaceId}::workspace`, async () => {
        const current = await this.getRecord(params.workspaceId);
        const nowIso = new Date().toISOString();
        const wsChanged =
          Boolean(current.workspaceFolderId) &&
          current.workspaceFolderId !== params.workspaceFolderId;
        const parentFromMeta = Array.isArray(check.meta.parents) ? check.meta.parents[0] : undefined;
        const next: DriveFolderRegistryRecord = {
          ...current,
          driveAccountEmail:
            params.driveAccountEmail?.trim().toLowerCase() ||
            current.driveAccountEmail ||
            check.meta.owners?.find((o) => o.me)?.emailAddress?.trim().toLowerCase() ||
            null,
          rootFolderId: current.rootFolderId || parentFromMeta || null,
          workspaceFolderId: params.workspaceFolderId,
          sharedWorkspaceFolderId: wsChanged ? null : current.sharedWorkspaceFolderId,
          memberFolderIds: wsChanged ? {} : current.memberFolderIds,
          subfolders: wsChanged ? {} : current.subfolders,
          status: 'healthy',
          repairReason: null,
          lastVerifiedAtIso: nowIso,
          updatedAtIso: nowIso,
        };
        return this.saveRecord(next);
      });
    },

    async resolveOrCreateCanonicalFolder(params: {
      workspaceId: string;
      nodeKey: 'root' | 'workspace' | 'shared_workspace' | `member:${string}` | `sub:${string}`;
      folderName: string;
      parentId?: string;
      driveAccountEmail?: string | null;
      createIfMissing?: boolean;
      fetchImpl: typeof fetch;
      accessToken: string;
    }): Promise<string> {
      const createIfMissing = params.createIfMissing !== false;
      return withLock(`${params.workspaceId}::${params.nodeKey}`, async () => {
        const record = await this.getRecord(params.workspaceId);
        const expectedEmail = params.driveAccountEmail ?? record.driveAccountEmail;

        const storedId =
          params.nodeKey === 'root'
            ? record.rootFolderId
            : params.nodeKey === 'workspace'
              ? record.workspaceFolderId
              : params.nodeKey === 'shared_workspace'
                ? record.sharedWorkspaceFolderId
                : params.nodeKey.startsWith('member:')
                  ? record.memberFolderIds[params.nodeKey.slice('member:'.length)] || null
                  : record.subfolders[params.nodeKey.slice('sub:'.length)] || null;

        // 1. Always prefer & verify persisted unique Folder ID — never fall back to name lookup!
        if (storedId) {
          const check = await this.verifyFolderId({
            fetchImpl: params.fetchImpl,
            accessToken: params.accessToken,
            folderId: storedId,
            expectedParentId: params.parentId,
            expectedAccountEmail: expectedEmail,
          });
          if (check.ok) {
            const nowIso = new Date().toISOString();
            if (!record.lastVerifiedAtIso || record.status === 'repair_required') {
              await this.saveRecord({
                ...record,
                status: 'healthy',
                repairReason: null,
                lastVerifiedAtIso: nowIso,
              });
            }
            return storedId;
          }
          if (check.status === 401) {
            const err = new Error(check.reason) as Error & { status?: number };
            err.status = 401;
            throw err;
          }
          // Stored canonical ID became inaccessible/deleted/moved — enter recoverable repair state!
          await this.saveRecord({
            ...record,
            status: 'repair_required',
            repairReason: check.reason,
          });
          throw new DriveFolderRepairError('DRIVE_FOLDER_REPAIR_REQUIRED', check.reason, {
            folderId: storedId,
          });
        }

        // 2. First-time bootstrap only: search by name + parent, check for duplicates!
        const qParts = [
          `name='${params.folderName.replace(/'/g, "\\'")}'`,
          `mimeType='${DRIVE_FOLDER_MIME}'`,
          `trashed=false`,
        ];
        if (params.parentId) {
          qParts.push(`'${params.parentId}' in parents`);
        }
        const listResp = await params.fetchImpl(
          `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(qParts.join(' and '))}&spaces=drive&orderBy=createdTime%20asc&fields=files(id,name,createdTime,modifiedTime,parents,owners(emailAddress,me))&pageSize=20`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        if (listResp.status === 401) {
          const err = new Error('Google Drive authorization expired.') as Error & { status?: number };
          err.status = 401;
          throw err;
        }
        if (!listResp.ok) {
          throw new Error(`Google Drive folder lookup failed (${listResp.status}).`);
        }
        const listJson = (await listResp.json()) as { files?: DriveFileMetadata[] };
        const matches = (listJson.files || []).filter((f) => Boolean(f.id));

        if (
          (params.nodeKey === 'root' ||
            params.nodeKey === 'workspace' ||
            params.nodeKey.startsWith('member:')) &&
          matches.length > 1
        ) {
          const dupIds = matches.map((f) => f.id);
          await this.saveRecord({
            ...record,
            status: 'repair_required',
            ...(params.nodeKey === 'root' ? { duplicateRootFolderIds: dupIds } : {}),
            repairReason: `Found ${matches.length} folders named "${params.folderName}". Inspect and bind a canonical folder ID before creating or overwriting data.`,
          });
          throw new DriveFolderRepairError(
            'DUPLICATE_DRIVE_FOLDERS_DETECTED',
            `Multiple (${matches.length}) Google Drive folders named "${params.folderName}" were detected. None were deleted or modified. Run duplicate inspection and bind the canonical folder ID.`,
            { duplicateFolderIds: dupIds }
          );
        }

        let targetId: string;
        if (matches.length >= 1) {
          targetId = matches[0]!.id;
        } else if (!createIfMissing) {
          return '';
        } else {
          const createResp = await params.fetchImpl(
            'https://www.googleapis.com/drive/v3/files?fields=id,name,parents,owners(emailAddress,me)',
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${params.accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                name: params.folderName,
                mimeType: DRIVE_FOLDER_MIME,
                ...(params.parentId ? { parents: [params.parentId] } : {}),
              }),
            }
          );
          if (createResp.status === 401) {
            const err = new Error('Google Drive authorization expired.') as Error & { status?: number };
            err.status = 401;
            throw err;
          }
          if (!createResp.ok) {
            throw new Error(`Google Drive folder creation failed (${createResp.status}).`);
          }
          const created = (await createResp.json()) as { id: string };
          targetId = created.id;
        }

        // 3. Persist the canonical unique Google Drive Folder ID immediately
        const nowIso = new Date().toISOString();
        const updated: DriveFolderRegistryRecord = {
          ...record,
          driveAccountEmail: expectedEmail || null,
          status: 'healthy',
          repairReason: null,
          lastVerifiedAtIso: nowIso,
        };
        if (params.nodeKey === 'root') updated.rootFolderId = targetId;
        else if (params.nodeKey === 'workspace') updated.workspaceFolderId = targetId;
        else if (params.nodeKey === 'shared_workspace') updated.sharedWorkspaceFolderId = targetId;
        else if (params.nodeKey.startsWith('member:')) {
          updated.memberFolderIds = {
            ...updated.memberFolderIds,
            [params.nodeKey.slice('member:'.length)]: targetId,
          };
        } else {
          updated.subfolders = {
            ...updated.subfolders,
            [params.nodeKey.slice('sub:'.length)]: targetId,
          };
        }
        await this.saveRecord(updated);
        return targetId;
      });
    },

    /**
     * Ensures the strict two-level Google Drive hierarchy for a Company Admin:
     *   My Drive / Veylo CRM / <ADMIN_FIREBASE_UID>
     * Persists real Drive file IDs directly to the Admin workspace record and canonical registry.
     */
    async ensureTwoLevelRootAndAdminFolder(params: {
      workspaceId: string;
      adminUid: string;
      driveAccountEmail?: string | null;
      fetchImpl: typeof fetch;
      accessToken: string;
    }): Promise<{
      rootFolderId: string;
      adminFolderId: string;
      record: DriveFolderRegistryRecord;
    }> {
      const rootFolderId = await this.resolveOrCreateCanonicalFolder({
        workspaceId: params.workspaceId,
        nodeKey: 'root',
        folderName: CANONICAL_ROOT_FOLDER_NAME,
        driveAccountEmail: params.driveAccountEmail ?? null,
        createIfMissing: true,
        fetchImpl: params.fetchImpl,
        accessToken: params.accessToken,
      });

      const rootVerify = await this.verifyFolderId({
        fetchImpl: params.fetchImpl,
        accessToken: params.accessToken,
        folderId: rootFolderId,
        expectedAccountEmail: params.driveAccountEmail ?? null,
      });
      if (!rootVerify.ok) {
        const rec = await this.getRecord(params.workspaceId);
        await this.saveRecord({
          ...rec,
          status: 'repair_required',
          verificationStatus: 'repair_required',
          repairReason: rootVerify.reason,
        });
        throw new DriveFolderRepairError('DRIVE_FOLDER_REPAIR_REQUIRED', rootVerify.reason, {
          folderId: rootFolderId,
        });
      }

      const memberResult = await this.ensureTwoLevelMemberFolder({
        workspaceId: params.workspaceId,
        memberUid: params.adminUid,
        expectedRootFolderId: rootFolderId,
        driveAccountEmail: params.driveAccountEmail ?? null,
        fetchImpl: params.fetchImpl,
        accessToken: params.accessToken,
      });

      const current = await this.getRecord(params.workspaceId);
      const nowIso = new Date().toISOString();
      const adminMeta: DriveEmployeeFolderMetadata = {
        ...memberResult.meta,
        uid: params.adminUid,
        folderId: memberResult.folderId,
        parentId: rootFolderId,
        provisioningStatus: 'completed',
        verificationStatus: 'verified',
        lastCheckpoint: 'completed',
        lastError: null,
        verifiedAtIso: nowIso,
        updatedAtIso: nowIso,
      };
      const updated = await this.saveRecord({
        ...current,
        adminUid: params.adminUid,
        rootFolderId,
        rootFolderName: CANONICAL_ROOT_FOLDER_NAME,
        rootMimeType: rootVerify.meta.mimeType,
        rootParentId: rootVerify.meta.parents?.[0] ?? null,
        registryVersion: DRIVE_REGISTRY_VERSION,
        hierarchyMode: 'two_level',
        connectionStatus: 'connected',
        verificationStatus: 'verified',
        adminFolderId: memberResult.folderId,
        adminFolderMeta: adminMeta,
        memberFolderIds: {
          ...current.memberFolderIds,
          [params.adminUid]: memberResult.folderId,
        },
        memberFolderMeta: {
          ...current.memberFolderMeta,
          [params.adminUid]: adminMeta,
        },
        status: 'healthy',
        repairReason: null,
        lastVerifiedAtIso: nowIso,
      });

      return {
        rootFolderId,
        adminFolderId: memberResult.folderId,
        record: updated,
      };
    },

    /**
     * Locked, idempotent, checkpointed provisioning for any employee UID folder directly under
     * the canonical `Veylo CRM` root folder. Verifies parent ID, connected Admin Drive account,
     * MIME type, trashed status, and registry mapping BEFORE marking provisioning complete.
     * On ANY error, preserves existing metadata, saves the failing checkpoint, and throws.
     */
    async ensureTwoLevelMemberFolder(params: {
      workspaceId: string;
      memberUid: string;
      expectedRootFolderId?: string;
      driveAccountEmail?: string | null;
      fetchImpl: typeof fetch;
      accessToken: string;
      onCheckpoint?: (checkpoint: DriveProvisioningCheckpoint) => void | Promise<void>;
    }): Promise<{
      rootFolderId: string;
      folderId: string;
      meta: DriveEmployeeFolderMetadata;
      record: DriveFolderRegistryRecord;
    }> {
      const uid = params.memberUid.trim();
      if (!uid || uid.includes('/')) {
        throw new Error('Invalid Firebase UID for employee Drive folder provisioning.');
      }
      return withLock(`${params.workspaceId}::member:${uid}`, async () => {
        const record = await this.getRecord(params.workspaceId);
        const nowIso = new Date().toISOString();
        const existingMeta = record.memberFolderMeta[uid];
        const expectedEmail = params.driveAccountEmail ?? record.driveAccountEmail;

        const saveCheckpoint = async (
          checkpoint: DriveProvisioningCheckpoint,
          patch: Partial<DriveEmployeeFolderMetadata> = {}
        ) => {
          const cur = await this.getRecord(params.workspaceId);
          const prevMeta = cur.memberFolderMeta[uid];
          const nextMeta: DriveEmployeeFolderMetadata = {
            workspaceId: params.workspaceId,
            uid,
            folderId: patch.folderId ?? prevMeta?.folderId ?? cur.memberFolderIds[uid] ?? '',
            parentId: patch.parentId ?? prevMeta?.parentId ?? cur.rootFolderId ?? '',
            mimeType: patch.mimeType ?? prevMeta?.mimeType ?? DRIVE_FOLDER_MIME,
            provisioningStatus: patch.provisioningStatus ?? 'in_progress',
            verificationStatus: patch.verificationStatus ?? 'unverified',
            lastCheckpoint: checkpoint,
            lastError: patch.lastError ?? null,
            verifiedAtIso: patch.verifiedAtIso ?? prevMeta?.verifiedAtIso ?? null,
            updatedAtIso: new Date().toISOString(),
          };
          await this.saveRecord({
            ...cur,
            memberFolderMeta: {
              ...cur.memberFolderMeta,
              [uid]: nextMeta,
            },
          });
          await params.onCheckpoint?.(checkpoint);
          return nextMeta;
        };

        try {
          // Checkpoint 1: Verify canonical Veylo CRM root folder ID
          await saveCheckpoint('verify_root', { provisioningStatus: 'in_progress' });
          const rootFolderId = params.expectedRootFolderId || record.rootFolderId;
          if (!rootFolderId) {
            throw new DriveFolderRepairError(
              'DRIVE_FOLDER_REPAIR_REQUIRED',
              'Canonical Veylo CRM root folder ID is not bound to this workspace yet.'
            );
          }
          const rootCheck = await this.verifyFolderId({
            fetchImpl: params.fetchImpl,
            accessToken: params.accessToken,
            folderId: rootFolderId,
            expectedAccountEmail: expectedEmail,
          });
          if (!rootCheck.ok) {
            if (rootCheck.status === 401) {
              const err = new Error(rootCheck.reason) as Error & { status?: number };
              err.status = 401;
              throw err;
            }
            const cur = await this.getRecord(params.workspaceId);
            await this.saveRecord({
              ...cur,
              status: 'repair_required',
              verificationStatus: 'repair_required',
              repairReason: rootCheck.reason,
            });
            throw new DriveFolderRepairError('DRIVE_FOLDER_REPAIR_REQUIRED', rootCheck.reason, {
              folderId: rootFolderId,
            });
          }

          // Checkpoint 2: Resolve existing canonical Drive folder ID or create directly under root
          await saveCheckpoint('resolve_member_folder', {
            parentId: rootFolderId,
            provisioningStatus: 'in_progress',
          });
          const existingFolderId = record.memberFolderIds[uid] || existingMeta?.folderId || null;
          let targetFolderId: string;

          if (existingFolderId) {
            const check = await this.verifyFolderId({
              fetchImpl: params.fetchImpl,
              accessToken: params.accessToken,
              folderId: existingFolderId,
              expectedParentId: rootFolderId,
              expectedAccountEmail: expectedEmail,
            });
            if (!check.ok) {
              if (check.status === 401) {
                const err = new Error(check.reason) as Error & { status?: number };
                err.status = 401;
                throw err;
              }
              const cur = await this.getRecord(params.workspaceId);
              await this.saveRecord({
                ...cur,
                status: 'repair_required',
                verificationStatus: 'repair_required',
                repairReason: check.reason,
              });
              throw new DriveFolderRepairError('DRIVE_FOLDER_REPAIR_REQUIRED', check.reason, {
                folderId: existingFolderId,
              });
            }
            targetFolderId = existingFolderId;
          } else {
            const qParts = [
              `name='${uid.replace(/'/g, "\\'")}'`,
              `mimeType='${DRIVE_FOLDER_MIME}'`,
              `trashed=false`,
              `'${rootFolderId}' in parents`,
            ];
            const listResp = await params.fetchImpl(
              `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(qParts.join(' and '))}&spaces=drive&orderBy=createdTime%20asc&fields=files(id,name,mimeType,trashed,parents,owners(emailAddress,me))&pageSize=20`,
              { headers: { Authorization: `Bearer ${params.accessToken}` } }
            );
            if (listResp.status === 401) {
              const err = new Error('Google Drive authorization expired.') as Error & { status?: number };
              err.status = 401;
              throw err;
            }
            if (!listResp.ok) {
              throw new Error(`Google Drive employee folder lookup failed (${listResp.status}).`);
            }
            const listJson = (await listResp.json()) as { files?: DriveFileMetadata[] };
            const matches = (listJson.files || []).filter((f) => Boolean(f.id));
            if (matches.length > 1) {
              const dupIds = matches.map((m) => m.id);
              const cur = await this.getRecord(params.workspaceId);
              await this.saveRecord({
                ...cur,
                status: 'repair_required',
                verificationStatus: 'repair_required',
                repairReason: `Found ${matches.length} Drive folders named "${uid}" under Veylo CRM root. Manual canonical binding required.`,
              });
              throw new DriveFolderRepairError(
                'DUPLICATE_DRIVE_FOLDERS_DETECTED',
                `Multiple (${matches.length}) Google Drive folders named "${uid}" were detected under Veylo CRM root. None were deleted or modified.`,
                { duplicateFolderIds: dupIds }
              );
            }
            if (matches.length === 1) {
              targetFolderId = matches[0]!.id;
            } else {
              const createResp = await params.fetchImpl(
                'https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType,parents,owners(emailAddress,me)',
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${params.accessToken}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({
                    name: uid,
                    mimeType: DRIVE_FOLDER_MIME,
                    parents: [rootFolderId],
                  }),
                }
              );
              if (createResp.status === 401) {
                const err = new Error('Google Drive authorization expired.') as Error & { status?: number };
                err.status = 401;
                throw err;
              }
              if (!createResp.ok) {
                throw new Error(`Google Drive employee folder creation failed (${createResp.status}).`);
              }
              const created = (await createResp.json()) as { id?: string };
              if (!created.id) {
                throw new Error('Google Drive did not return a valid folder ID for the employee folder.');
              }
              targetFolderId = created.id;
            }
          }

          // Checkpoint 3: Persist the real Drive folder ID against the employee UID and workspace
          await saveCheckpoint('persist_mapping', {
            folderId: targetFolderId,
            parentId: rootFolderId,
            provisioningStatus: 'in_progress',
          });
          const preVerifyRec = await this.getRecord(params.workspaceId);
          await this.saveRecord({
            ...preVerifyRec,
            rootFolderId,
            rootFolderName: CANONICAL_ROOT_FOLDER_NAME,
            registryVersion: DRIVE_REGISTRY_VERSION,
            hierarchyMode: 'two_level',
            driveAccountEmail: expectedEmail || preVerifyRec.driveAccountEmail,
            memberFolderIds: {
              ...preVerifyRec.memberFolderIds,
              [uid]: targetFolderId,
            },
          });

          // Checkpoint 4: Re-verify parent ID, connected Admin Drive account, MIME type, trashed status
          await saveCheckpoint('verify_mapping', {
            folderId: targetFolderId,
            parentId: rootFolderId,
            provisioningStatus: 'in_progress',
          });
          const finalCheck = await this.verifyFolderId({
            fetchImpl: params.fetchImpl,
            accessToken: params.accessToken,
            folderId: targetFolderId,
            expectedParentId: rootFolderId,
            expectedAccountEmail: expectedEmail,
          });
          if (!finalCheck.ok) {
            throw new DriveFolderRepairError('DRIVE_FOLDER_REPAIR_REQUIRED', finalCheck.reason, {
              folderId: targetFolderId,
            });
          }

          const verifiedIso = new Date().toISOString();
          const finalMeta: DriveEmployeeFolderMetadata = {
            workspaceId: params.workspaceId,
            uid,
            folderId: targetFolderId,
            parentId: rootFolderId,
            mimeType: finalCheck.meta.mimeType,
            provisioningStatus: 'completed',
            verificationStatus: 'verified',
            lastCheckpoint: 'completed',
            lastError: null,
            verifiedAtIso: verifiedIso,
            updatedAtIso: verifiedIso,
          };
          const latest = await this.getRecord(params.workspaceId);
          const isAdmin = latest.adminUid === uid;
          const savedRecord = await this.saveRecord({
            ...latest,
            rootFolderId,
            connectionStatus: 'connected',
            verificationStatus: 'verified',
            ...(isAdmin ? { adminFolderId: targetFolderId, adminFolderMeta: finalMeta } : {}),
            memberFolderIds: {
              ...latest.memberFolderIds,
              [uid]: targetFolderId,
            },
            memberFolderMeta: {
              ...latest.memberFolderMeta,
              [uid]: finalMeta,
            },
            status: latest.status === 'repair_required' ? 'healthy' : latest.status,
            repairReason: latest.status === 'repair_required' ? null : latest.repairReason,
            lastVerifiedAtIso: verifiedIso,
          });
          await params.onCheckpoint?.('completed');

          return {
            rootFolderId,
            folderId: targetFolderId,
            meta: finalMeta,
            record: savedRecord,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const cur = await this.getRecord(params.workspaceId);
          const prevMeta = cur.memberFolderMeta[uid];
          const failedCheckpoint = prevMeta?.lastCheckpoint ?? 'verify_root';
          await this.saveRecord({
            ...cur,
            memberFolderMeta: {
              ...cur.memberFolderMeta,
              [uid]: {
                workspaceId: params.workspaceId,
                uid,
                folderId: prevMeta?.folderId ?? cur.memberFolderIds[uid] ?? '',
                parentId: prevMeta?.parentId ?? cur.rootFolderId ?? '',
                mimeType: prevMeta?.mimeType ?? DRIVE_FOLDER_MIME,
                provisioningStatus: 'failed',
                verificationStatus:
                  err instanceof DriveFolderRepairError ? 'repair_required' : 'unverified',
                lastCheckpoint: failedCheckpoint,
                lastError: message,
                verifiedAtIso: prevMeta?.verifiedAtIso ?? null,
                updatedAtIso: nowIso,
              },
            },
          });
          throw err;
        }
      });
    },

    /**
     * Strict read-only canonical identity-to-folder resolution for an employee UID.
     * NEVER searches by name, NEVER assumes UID is a Drive file ID, and NEVER creates a folder.
     */
    async resolveCanonicalEmployeeFolderId(params: {
      workspaceId: string;
      uid: string;
      expectedAccountEmail?: string | null;
      fetchImpl: typeof fetch;
      accessToken: string;
    }): Promise<{ rootFolderId: string; folderId: string; meta: DriveEmployeeFolderMetadata }> {
      const uid = params.uid.trim();
      const record = await this.getRecord(params.workspaceId);
      if (!record.rootFolderId) {
        throw new DriveFolderRepairError(
          'DRIVE_FOLDER_REPAIR_REQUIRED',
          'Canonical Veylo CRM root folder ID is missing from workspace registry.'
        );
      }
      const mappedFolderId =
        record.memberFolderIds[uid] ||
        (record.adminUid === uid ? record.adminFolderId : null) ||
        record.memberFolderMeta[uid]?.folderId ||
        null;
      if (!mappedFolderId) {
        throw new DriveFolderRepairError(
          'DRIVE_FOLDER_REPAIR_REQUIRED',
          `Canonical Drive folder ID mapping is missing for user ${uid}.`
        );
      }
      // Guard: never mistake a Firebase UID for a Google Drive file ID if misconfigured
      if (mappedFolderId === uid) {
        throw new DriveFolderRepairError(
          'DRIVE_FOLDER_REPAIR_REQUIRED',
          `Invalid canonical mapping for ${uid}: stored Drive folder ID equals the Firebase UID.`
        );
      }
      const check = await this.verifyFolderId({
        fetchImpl: params.fetchImpl,
        accessToken: params.accessToken,
        folderId: mappedFolderId,
        expectedParentId: record.rootFolderId,
        expectedAccountEmail: params.expectedAccountEmail ?? record.driveAccountEmail,
      });
      if (!check.ok) {
        if (check.status === 401) {
          const err = new Error(check.reason) as Error & { status?: number };
          err.status = 401;
          throw err;
        }
        await this.saveRecord({
          ...record,
          status: 'repair_required',
          verificationStatus: 'repair_required',
          repairReason: check.reason,
        });
        throw new DriveFolderRepairError('DRIVE_FOLDER_REPAIR_REQUIRED', check.reason, {
          folderId: mappedFolderId,
        });
      }
      const meta: DriveEmployeeFolderMetadata = {
        workspaceId: params.workspaceId,
        uid,
        folderId: mappedFolderId,
        parentId: record.rootFolderId,
        mimeType: check.meta.mimeType,
        provisioningStatus: 'completed',
        verificationStatus: 'verified',
        lastCheckpoint: 'completed',
        lastError: null,
        verifiedAtIso: new Date().toISOString(),
        updatedAtIso: new Date().toISOString(),
      };
      return {
        rootFolderId: record.rootFolderId,
        folderId: mappedFolderId,
        meta,
      };
    },

    async recordCanonicalFileId(params: {
      workspaceId: string;
      uid: string;
      relativePath: string;
      fileId: string;
      parentFolderId: string;
      mimeType?: string;
      revision?: number;
      checksum?: string | null;
    }): Promise<void> {
      const key = `${params.uid}::${params.relativePath.replace(/^\/+/, '')}`;
      await withLock(`${params.workspaceId}::files`, async () => {
        const current = await this.getRecord(params.workspaceId);
        const existing = current.canonicalFileIds[key];
        await this.saveRecord({
          ...current,
          canonicalFileIds: {
            ...current.canonicalFileIds,
            [key]: {
              fileId: params.fileId,
              workspaceId: params.workspaceId,
              uid: params.uid,
              parentFolderId: params.parentFolderId,
              relativePath: params.relativePath.replace(/^\/+/, ''),
              mimeType: params.mimeType || 'application/json',
              revision: params.revision ?? (existing ? existing.revision + 1 : 1),
              checksum: params.checksum ?? existing?.checksum ?? null,
              updatedAtIso: new Date().toISOString(),
            },
          },
        });
      });
    },

    async getCanonicalFileId(params: {
      workspaceId: string;
      uid: string;
      relativePath: string;
    }): Promise<CanonicalDriveFileEntry | null> {
      const key = `${params.uid}::${params.relativePath.replace(/^\/+/, '')}`;
      const current = await this.getRecord(params.workspaceId);
      return current.canonicalFileIds[key] ?? null;
    },

    async deleteCanonicalFileId(params: {
      workspaceId: string;
      uid: string;
      relativePath: string;
    }): Promise<boolean> {
      const key = `${params.uid}::${params.relativePath.replace(/^\/+/, '')}`;
      let removed = false;
      await withLock(`${params.workspaceId}::files`, async () => {
        const current = await this.getRecord(params.workspaceId);
        if (!(key in current.canonicalFileIds)) return;
        const nextFiles = { ...current.canonicalFileIds };
        delete nextFiles[key];
        await this.saveRecord({
          ...current,
          canonicalFileIds: nextFiles,
        });
        removed = true;
      });
      return removed;
    },

    async listCanonicalFileIds(workspaceId: string): Promise<CanonicalDriveFileEntry[]> {
      const current = await this.getRecord(workspaceId);
      return Object.values(current.canonicalFileIds || {}).filter(
        (entry) => entry.workspaceId === workspaceId
      );
    },

    async markConnectionNeedsReconnect(
      workspaceId: string,
      reason: string
    ): Promise<DriveFolderRegistryRecord> {
      return withLock(`${workspaceId}::connection`, async () => {
        const current = await this.getRecord(workspaceId);
        return this.saveRecord({
          ...current,
          connectionStatus: 'needs_reconnect',
          repairReason: reason,
        });
      });
    },

    async detectLegacyHierarchy(workspaceId: string): Promise<{
      isLegacyThreeLevel: boolean;
      legacyRootFolderName: string | null;
      legacyWorkspaceFolderId: string | null;
      recommendation: string;
    }> {
      const record = await this.getRecord(workspaceId);
      const isLegacy =
        record.hierarchyMode === 'legacy_three_level' ||
        Boolean(record.workspaceFolderId) ||
        record.rootFolderName === LEGACY_ROOT_FOLDER_NAME;
      return {
        isLegacyThreeLevel: isLegacy,
        legacyRootFolderName:
          record.rootFolderName === LEGACY_ROOT_FOLDER_NAME ? LEGACY_ROOT_FOLDER_NAME : null,
        legacyWorkspaceFolderId: record.workspaceFolderId,
        recommendation: isLegacy
          ? 'Legacy three-level layout detected. Preserve existing folder IDs and run an authorized migration inventory before modifying Drive.'
          : 'Workspace uses the canonical two-level Veylo CRM hierarchy.',
      };
    },

    /**
     * Non-destructively inspects all non-trashed Google Drive folders matching `rootFolderName`
     * (default `Veylo CRM`), compares their contents/manifests, and recommends which folder ID
     * should be bound as canonical — NEVER deleting or overwriting any folder.
     */
    async inspectDuplicateRootFolders(params: {
      workspaceId: string;
      rootFolderName?: string;
      fetchImpl: typeof fetch;
      accessToken: string;
    }): Promise<DuplicateFolderInspectionReport> {
      const folderName = params.rootFolderName || CANONICAL_ROOT_FOLDER_NAME;
      const record = await this.getRecord(params.workspaceId);
      const q = encodeURIComponent(
        `name='${folderName.replace(/'/g, "\\'")}' and mimeType='${DRIVE_FOLDER_MIME}' and trashed=false`
      );
      const rootResp = await params.fetchImpl(
        `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&orderBy=createdTime%20asc&fields=files(id,name,createdTime,modifiedTime,owners(emailAddress,me))&pageSize=100`,
        { headers: { Authorization: `Bearer ${params.accessToken}` } }
      );
      if (!rootResp.ok) {
        throw new Error(`Unable to inspect Google Drive folders (${rootResp.status}).`);
      }
      const rootJson = (await rootResp.json()) as { files?: DriveFileMetadata[] };
      const rootFolders = (rootJson.files || []).filter((f) => Boolean(f.id));

      const summaries: DuplicateRootFolderSummary[] = [];
      for (const rf of rootFolders) {
        const childQ = encodeURIComponent(`'${rf.id}' in parents and trashed=false`);
        const childResp = await params.fetchImpl(
          `https://www.googleapis.com/drive/v3/files?q=${childQ}&spaces=drive&fields=files(id,name,mimeType,size,parents,createdTime,modifiedTime,owners(emailAddress,me))&pageSize=200`,
          { headers: { Authorization: `Bearer ${params.accessToken}` } }
        );
        const childJson = childResp.ok
          ? ((await childResp.json()) as { files?: DriveFileMetadata[] })
          : { files: [] };
        const children = childJson.files || [];
        const wsDirs = children.filter((c) => c.mimeType === DRIVE_FOLDER_MIME);
        const directFiles = children.filter((c) => c.mimeType !== DRIVE_FOLDER_MIME);

        const wsSummaries: DuplicateRootFolderSummary['workspaceFolders'] = [];
        let latestWatermark = -1;
        let latestVerifiedAt: string | null = null;
        let totalFilesCount = directFiles.length;

        for (const wd of wsDirs) {
          const innerQ = encodeURIComponent(`'${wd.id}' in parents and trashed=false`);
          const innerResp = await params.fetchImpl(
            `https://www.googleapis.com/drive/v3/files?q=${innerQ}&spaces=drive&fields=files(id,name,mimeType,size,modifiedTime)&pageSize=200`,
            { headers: { Authorization: `Bearer ${params.accessToken}` } }
          );
          const innerFiles = innerResp.ok
            ? (((await innerResp.json()) as { files?: DriveFileMetadata[] }).files || [])
            : [];
          totalFilesCount += innerFiles.length;
          const hasLegacy = innerFiles.some(
            (f) => f.name === 'veylo-workspace.json' || f.name === 'veylo-crm-workspace.json'
          );

          let hasManifest = false;
          let manifestVersion: number | null = null;
          let watermarkSeq: number | null = null;
          let manifestVerifiedAt: string | null = null;
          let totalActiveRecords: number | null = null;

          const archiveDir = innerFiles.find(
            (f) => f.mimeType === DRIVE_FOLDER_MIME && f.name === 'archive'
          );
          if (archiveDir) {
            const mQ = encodeURIComponent(
              `'${archiveDir.id}' in parents and name='manifest.json' and trashed=false`
            );
            const mResp = await params.fetchImpl(
              `https://www.googleapis.com/drive/v3/files?q=${mQ}&spaces=drive&fields=files(id)&pageSize=1`,
              { headers: { Authorization: `Bearer ${params.accessToken}` } }
            );
            const mFileId = mResp.ok
              ? ((await mResp.json()) as { files?: Array<{ id?: string }> }).files?.[0]?.id
              : undefined;
            if (mFileId) {
              const dlResp = await params.fetchImpl(
                `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(mFileId)}?alt=media`,
                { headers: { Authorization: `Bearer ${params.accessToken}` } }
              );
              if (dlResp.ok) {
                try {
                  const manifest = (await dlResp.json()) as {
                    manifestVersion?: number;
                    watermarkSeq?: number;
                    verifiedAt?: string;
                    counts?: { totalActiveRecords?: number };
                  };
                  hasManifest = true;
                  manifestVersion = Number(manifest.manifestVersion ?? 0);
                  watermarkSeq = Number(manifest.watermarkSeq ?? 0);
                  manifestVerifiedAt = manifest.verifiedAt || null;
                  totalActiveRecords =
                    typeof manifest.counts?.totalActiveRecords === 'number'
                      ? manifest.counts.totalActiveRecords
                      : null;
                  if (watermarkSeq > latestWatermark) {
                    latestWatermark = watermarkSeq;
                    latestVerifiedAt = manifestVerifiedAt;
                  }
                } catch {
                  // Leave unparseable manifest uncounted
                }
              }
            }
          }

          wsSummaries.push({
            folderId: wd.id,
            name: wd.name,
            parentId: wd.parents?.[0] || rf.id,
            createdTime: wd.createdTime || null,
            modifiedTime: wd.modifiedTime || null,
            ownerEmails: (wd.owners || [])
              .map((o) => o.emailAddress)
              .filter((e): e is string => Boolean(e)),
            hasManifest,
            manifestVersion,
            watermarkSeq,
            manifestVerifiedAt,
            totalActiveRecords,
            hasLegacyWorkspaceFile: hasLegacy,
            fileCount: innerFiles.length,
            matchesStoredCanonicalId: record.workspaceFolderId === wd.id,
          });
        }

        summaries.push({
          folderId: rf.id,
          name: rf.name,
          createdTime: rf.createdTime || null,
          modifiedTime: rf.modifiedTime || null,
          ownerEmails: (rf.owners || [])
            .map((o) => o.emailAddress)
            .filter((e): e is string => Boolean(e)),
          workspaceFolders: wsSummaries,
          latestManifestWatermark: latestWatermark >= 0 ? latestWatermark : 0,
          latestManifestVerifiedAt: latestVerifiedAt,
          totalFilesCount,
          matchesStoredCanonicalId: record.rootFolderId === rf.id,
        });
      }

      // Detect duplicate workspace folders for THIS workspaceId inside any root
      // (including legacy partition-key variants like `ws_<wsId>__<uid>` or `ws_<uid>__<wsId>`).
      const cleanWsSlug = params.workspaceId.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
      const exactWsSlug = cleanWsSlug ? `ws_${cleanWsSlug}` : null;
      const wsCandidates: DuplicateWorkspaceFolderCandidate[] = [];
      for (const rf of summaries) {
        for (const wf of rf.workspaceFolders) {
          const matchesThisWorkspace =
            Boolean(exactWsSlug) &&
            (wf.name === exactWsSlug ||
              wf.name.startsWith(`${exactWsSlug}__`) ||
              wf.name.endsWith(`__${cleanWsSlug}`) ||
              wf.folderId === record.workspaceFolderId);
          if (matchesThisWorkspace) {
            wsCandidates.push({
              folderId: wf.folderId,
              parentId: wf.parentId || rf.folderId,
              name: wf.name,
              createdTime: wf.createdTime ?? null,
              modifiedTime: wf.modifiedTime ?? null,
              ownerEmails: wf.ownerEmails ?? [],
              hasManifest: wf.hasManifest,
              manifestVersion: wf.manifestVersion,
              watermarkSeq: wf.watermarkSeq,
              manifestVerifiedAt: wf.manifestVerifiedAt,
              totalActiveRecords: wf.totalActiveRecords,
              hasLegacyWorkspaceFile: wf.hasLegacyWorkspaceFile,
              fileCount: wf.fileCount,
              matchesStoredCanonicalId: wf.folderId === record.workspaceFolderId,
            });
          }
        }
      }

      const rankByEvidence = <
        T extends {
          matchesStoredCanonicalId: boolean;
          hasManifest?: boolean;
          watermarkSeq?: number | null;
          manifestVerifiedAt?: string | null;
          latestManifestWatermark?: number;
          latestManifestVerifiedAt?: string | null;
          fileCount?: number;
          totalFilesCount?: number;
        },
      >(
        a: T,
        b: T
      ) => {
        const aWm = a.latestManifestWatermark ?? a.watermarkSeq ?? 0;
        const bWm = b.latestManifestWatermark ?? b.watermarkSeq ?? 0;
        if (bWm !== aWm) return bWm - aWm;
        const aTimeStr = a.latestManifestVerifiedAt ?? a.manifestVerifiedAt;
        const bTimeStr = b.latestManifestVerifiedAt ?? b.manifestVerifiedAt;
        const aTime = aTimeStr ? Date.parse(aTimeStr) : 0;
        const bTime = bTimeStr ? Date.parse(bTimeStr) : 0;
        if (bTime !== aTime) return bTime - aTime;
        if (a.matchesStoredCanonicalId !== b.matchesStoredCanonicalId) {
          return a.matchesStoredCanonicalId ? -1 : 1;
        }
        return (b.totalFilesCount ?? b.fileCount ?? 0) - (a.totalFilesCount ?? a.fileCount ?? 0);
      };

      // Rank candidates: highest verified manifest watermark > latest verified timestamp > stored canonical match > most files
      const ranked = [...summaries].sort(rankByEvidence);
      const rankedWs = [...wsCandidates].sort(rankByEvidence);
      const hasWorkspaceDuplicates = wsCandidates.length > 1;
      const wsWinner = rankedWs[0] || null;

      const winner = ranked[0] || null;
      const reason = !winner
        ? `No "${folderName}" folder exists yet.`
        : summaries.length === 1 && !hasWorkspaceDuplicates
          ? 'Single canonical folder found.'
          : hasWorkspaceDuplicates && wsWinner
            ? `Detected ${wsCandidates.length} workspace folders for ${params.workspaceId}. ${
                (wsWinner.watermarkSeq ?? 0) > 0
                  ? `Workspace folder ${wsWinner.folderId} (${wsWinner.name}) holds the highest verified manifest watermark (seq ${wsWinner.watermarkSeq}).`
                  : `Workspace folder ${wsWinner.folderId} (${wsWinner.name}) contains ${wsWinner.fileCount} files; verify both folders before binding or reconciling.`
              }`
            : winner.latestManifestWatermark > 0
              ? `Folder ${winner.folderId} holds the highest verified archive watermark (seq ${winner.latestManifestWatermark}).`
              : `Folder ${winner.folderId} contains the most files (${winner.totalFilesCount}); verify contents before binding.`;

      if (summaries.length > 1 || hasWorkspaceDuplicates) {
        await this.saveRecord({
          ...record,
          duplicateRootFolderIds:
            summaries.length > 1 ? summaries.map((s) => s.folderId) : record.duplicateRootFolderIds,
          ...(hasWorkspaceDuplicates
            ? {
                status: 'repair_required' as const,
                repairReason: reason,
              }
            : {}),
        });
      }

      return {
        workspaceId: params.workspaceId,
        canonicalRootFolderId: record.rootFolderId,
        canonicalWorkspaceFolderId: record.workspaceFolderId,
        duplicateCount: summaries.length,
        hasDuplicates: summaries.length > 1 || hasWorkspaceDuplicates,
        hasWorkspaceDuplicates,
        duplicateWorkspaceFolders: wsCandidates,
        recommendedWorkspaceFolderId: wsWinner?.folderId ?? null,
        folders: summaries,
        recommendedCanonicalFolderId: winner?.folderId ?? null,
        recommendedReason: reason,
        requiresApprovalForCleanup: true,
        inspectedAtIso: new Date().toISOString(),
      };
    },
  };
}

export type DriveFolderRegistry = ReturnType<typeof createDriveFolderRegistry>;
