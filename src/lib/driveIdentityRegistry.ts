import { getFirebaseAdminFirestore } from './firebaseAdmin.ts';

export const DRIVE_FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';

export type DriveConnectionIdentityStatus =
  | 'disconnected'
  | 'provisioning'
  | 'connected'
  | 'ready'
  | 'provisioning_failed'
  | 'needs_reconnect';

export type DriveFileLifecycleStatus = 'active' | 'pending_verification' | 'deleted';

/**
 * Authoritative Drive identity mapping stored on `workspaces/{workspaceId}`.
 * Additive fields — preserves all existing SaaS, billing, license, and AI metadata.
 */
export interface FirestoreWorkspaceDriveIdentity {
  workspaceId: string;
  rootFolderId: string | null;
  workspaceFolderId: string | null;
  membersFolderId: string | null;
  sharedFolderId: string | null;
  driveConnectionStatus: DriveConnectionIdentityStatus;
  driveAccountEmail: string | null;
  driveIdentityUpdatedAt: string | null;
}

/**
 * Authoritative Drive identity mapping stored on `users/{firebaseUid}`.
 * Additive fields — preserves all existing profile metadata.
 * Ordinary client profile updates are strictly blocked from modifying these fields in firestore.rules.
 */
export interface FirestoreUserDriveIdentity {
  uid: string;
  workspaceId: string | null;
  driveFolderId: string | null;
  driveFolderUpdatedAt: string | null;
}

/**
 * Authoritative Google Drive file metadata stored at `workspace_drive_files/{driveFileId}`.
 * Keyed strictly by actual Google Drive file ID — NEVER by filename, path, or display label.
 * Contains zero CRM business records or binary file payloads.
 */
export interface FirestoreCanonicalDriveFile {
  fileId: string;
  driveFileId: string;
  workspaceId: string;
  ownerUid: string;
  parentFolderId: string;
  subfolderKind: string;
  sourceCategory: string;
  collection: string | null;
  contentType: string;
  sizeBytes: number;
  sha256Checksum: string | null;
  version: number;
  revision: number;
  /** Human-readable display label only. NEVER used for identity or lookup. */
  originalFilename: string;
  isShared: boolean;
  syncStatus: 'pending' | 'synced' | 'failed';
  status: DriveFileLifecycleStatus;
  appProperties: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface ResolvedUserDriveContext {
  workspaceId: string;
  firebaseUid: string;
  workspace: FirestoreWorkspaceDriveIdentity;
  user: FirestoreUserDriveIdentity;
  rootFolderId: string;
  workspaceFolderId: string | null;
  membersFolderId: string | null;
  sharedFolderId: string | null;
  driveFolderId: string;
}

export type DriveIdentityErrorCode =
  | 'DRIVE_IDENTITY_WORKSPACE_MISSING'
  | 'DRIVE_IDENTITY_ROOT_MISSING'
  | 'DRIVE_IDENTITY_USER_MISSING'
  | 'DRIVE_IDENTITY_USER_WORKSPACE_MISMATCH'
  | 'DRIVE_IDENTITY_USER_FOLDER_MISSING'
  | 'DRIVE_IDENTITY_ROOT_ALREADY_BOUND'
  | 'DRIVE_IDENTITY_FOLDER_ALREADY_BOUND'
  | 'DRIVE_IDENTITY_MISMATCH'
  | 'DRIVE_IDENTITY_FILE_NOT_FOUND'
  | 'DRIVE_IDENTITY_FILE_DELETED'
  | 'DRIVE_IDENTITY_FILE_FORBIDDEN'
  | 'DRIVE_IDENTITY_PARENT_MISMATCH'
  | 'DRIVE_IDENTITY_UNAVAILABLE'
  | 'DRIVE_IDENTITY_INVALID_ID';

export class DriveIdentityError extends Error {
  readonly status: number;
  readonly code: DriveIdentityErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: DriveIdentityErrorCode,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'DriveIdentityError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface IdentityDocSnapshot {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface IdentityDocRef {
  get(): Promise<IdentityDocSnapshot>;
  set(data: Record<string, unknown>, options?: { merge?: boolean }): Promise<unknown>;
  update?(data: Record<string, unknown>): Promise<unknown>;
}

export interface IdentityCollectionRef {
  doc(id: string): IdentityDocRef;
}

export interface DriveIdentityFirestoreLike {
  collection(name: string): IdentityCollectionRef;
}

function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asSafeIso(val: unknown): string | null {
  if (!val) return null;
  if (typeof val === 'string' && val.trim()) return val.trim();
  if (val instanceof Date) return val.toISOString();
  if (
    typeof val === 'object' &&
    val !== null &&
    typeof (val as { toDate?: unknown }).toDate === 'function'
  ) {
    try {
      return (val as { toDate: () => Date }).toDate().toISOString();
    } catch {
      return null;
    }
  }
  return null;
}

function isSafeDocId(id: string): boolean {
  return typeof id === 'string' && id.length >= 1 && id.length <= 256 && !id.includes('/');
}

function parseWorkspaceDoc(
  workspaceId: string,
  raw: Record<string, unknown>
): FirestoreWorkspaceDriveIdentity {
  const statusRaw = asNonEmptyString(raw.driveConnectionStatus);
  const allowedStatuses: DriveConnectionIdentityStatus[] = [
    'disconnected',
    'provisioning',
    'connected',
    'ready',
    'provisioning_failed',
    'needs_reconnect',
  ];
  const driveConnectionStatus: DriveConnectionIdentityStatus =
    statusRaw && (allowedStatuses as string[]).includes(statusRaw)
      ? (statusRaw as DriveConnectionIdentityStatus)
      : 'disconnected';

  return {
    workspaceId: asNonEmptyString(raw.workspaceId) ?? workspaceId,
    rootFolderId: asNonEmptyString(raw.rootFolderId),
    workspaceFolderId: asNonEmptyString(raw.workspaceFolderId),
    membersFolderId: asNonEmptyString(raw.membersFolderId),
    sharedFolderId: asNonEmptyString(raw.sharedFolderId),
    driveConnectionStatus,
    driveAccountEmail: asNonEmptyString(raw.driveAccountEmail),
    driveIdentityUpdatedAt: asSafeIso(raw.driveIdentityUpdatedAt),
  };
}

function parseUserDoc(
  firebaseUid: string,
  raw: Record<string, unknown>
): FirestoreUserDriveIdentity {
  return {
    uid: asNonEmptyString(raw.uid) ?? firebaseUid,
    workspaceId: asNonEmptyString(raw.workspaceId),
    driveFolderId: asNonEmptyString(raw.driveFolderId),
    driveFolderUpdatedAt: asSafeIso(raw.driveFolderUpdatedAt),
  };
}

function parseFileDoc(
  driveFileId: string,
  raw: Record<string, unknown>
): FirestoreCanonicalDriveFile {
  const syncRaw = asNonEmptyString(raw.syncStatus);
  const syncStatus: 'pending' | 'synced' | 'failed' =
    syncRaw === 'synced' || syncRaw === 'failed' ? syncRaw : 'pending';
  const lifeRaw = asNonEmptyString(raw.status);
  const status: DriveFileLifecycleStatus =
    lifeRaw === 'deleted' || lifeRaw === 'pending_verification' ? lifeRaw : 'active';
  const propsRaw =
    raw.appProperties && typeof raw.appProperties === 'object'
      ? (raw.appProperties as Record<string, unknown>)
      : {};
  const appProperties: Record<string, string> = {};
  for (const [k, v] of Object.entries(propsRaw)) {
    if (typeof v === 'string') appProperties[k] = v;
  }
  const nowIso = new Date().toISOString();

  return {
    fileId: asNonEmptyString(raw.fileId) ?? driveFileId,
    driveFileId: asNonEmptyString(raw.driveFileId) ?? driveFileId,
    workspaceId: asNonEmptyString(raw.workspaceId) ?? '',
    ownerUid: asNonEmptyString(raw.ownerUid) ?? '',
    parentFolderId: asNonEmptyString(raw.parentFolderId) ?? '',
    subfolderKind: asNonEmptyString(raw.subfolderKind) ?? 'crm',
    sourceCategory: asNonEmptyString(raw.sourceCategory) ?? 'attachment',
    collection: asNonEmptyString(raw.collection),
    contentType: asNonEmptyString(raw.contentType) ?? 'application/octet-stream',
    sizeBytes: Number.isFinite(Number(raw.sizeBytes)) ? Number(raw.sizeBytes) : 0,
    sha256Checksum: asNonEmptyString(raw.sha256Checksum),
    version: Number.isFinite(Number(raw.version)) ? Number(raw.version) : 1,
    revision: Number.isFinite(Number(raw.revision)) ? Number(raw.revision) : 1,
    originalFilename: asNonEmptyString(raw.originalFilename) ?? '',
    isShared: Boolean(raw.isShared),
    syncStatus,
    status,
    appProperties,
    createdAt: asSafeIso(raw.createdAt) ?? nowIso,
    updatedAt: asSafeIso(raw.updatedAt) ?? nowIso,
  };
}

export interface RegisterDriveFileInput {
  driveFileId: string;
  workspaceId: string;
  ownerUid: string;
  parentFolderId: string;
  subfolderKind: string;
  sourceCategory?: string;
  collection?: string | null;
  contentType: string;
  sizeBytes: number;
  sha256Checksum?: string | null;
  version?: number;
  revision?: number;
  /** Human-readable label only — never used as canonical identity. */
  originalFilename: string;
  isShared?: boolean;
  syncStatus?: 'pending' | 'synced' | 'failed';
  status?: DriveFileLifecycleStatus;
  appProperties?: Record<string, string>;
}

export interface DriveIdentityRegistry {
  getWorkspaceIdentity(workspaceId: string): Promise<FirestoreWorkspaceDriveIdentity | null>;
  getUserIdentity(firebaseUid: string): Promise<FirestoreUserDriveIdentity | null>;
  getCanonicalFile(driveFileId: string): Promise<FirestoreCanonicalDriveFile | null>;

  /**
   * Persist verified canonical workspace Drive folder IDs on `workspaces/{workspaceId}`.
   * Refuses to silently overwrite a different established `rootFolderId` or `workspaceFolderId`
   * unless `allowReplace: true` is passed by an explicit authorized recovery flow.
   */
  recordWorkspaceDriveIdentity(params: {
    workspaceId: string;
    rootFolderId?: string | null;
    workspaceFolderId?: string | null;
    membersFolderId?: string | null;
    sharedFolderId?: string | null;
    driveConnectionStatus?: DriveConnectionIdentityStatus;
    driveAccountEmail?: string | null;
    allowReplace?: boolean;
  }): Promise<FirestoreWorkspaceDriveIdentity>;

  /**
   * Persist verified canonical user Drive folder ID on `users/{firebaseUid}`.
   * Refuses to silently overwrite a different established `driveFolderId` or move a user
   * across workspaces unless `allowReplace: true` is explicitly passed.
   */
  recordUserDriveIdentity(params: {
    firebaseUid: string;
    workspaceId: string;
    driveFolderId: string;
    allowReplace?: boolean;
  }): Promise<FirestoreUserDriveIdentity>;

  /**
   * Register or update canonical file metadata at `workspace_drive_files/{driveFileId}`.
   * Strictly keyed by Google Drive's actual file ID — never by filename.
   */
  registerCanonicalDriveFile(input: RegisterDriveFileInput): Promise<FirestoreCanonicalDriveFile>;

  /**
   * Soft-mark a registered file ID as deleted (only if it belongs to the specified workspace).
   */
  markDriveFileDeleted(params: {
    workspaceId: string;
    driveFileId: string;
  }): Promise<FirestoreCanonicalDriveFile | null>;

  /**
   * Exact server-side lookup sequence (Steps 3 & 4):
   * Reads `workspaces/{workspaceId}` and `users/{firebaseUid}`, enforces workspace match,
   * and returns verified canonical Drive IDs. Never searches Drive by name and never falls
   * back to stale PostgreSQL mappings.
   */
  resolveUserDriveContext(params: {
    workspaceId: string;
    firebaseUid: string;
    requireRootFolderId?: boolean;
    requireUserFolderId?: boolean;
  }): Promise<ResolvedUserDriveContext>;

  /**
   * Exact server-side file authorization lookup (Step 6):
   * Reads `workspace_drive_files/{driveFileId}`, verifies workspaceId, ownerUid/shared flag,
   * deletion status, and optional expected parentFolderId.
   */
  resolveAuthorizedDriveFile(params: {
    workspaceId: string;
    firebaseUid: string;
    isCompanyAdmin: boolean;
    driveFileId: string;
    expectedParentFolderId?: string | null;
    allowDeleted?: boolean;
  }): Promise<FirestoreCanonicalDriveFile>;

  /**
   * Detect stale PostgreSQL mappings attempting to disagree with authoritative Firestore mappings.
   * Throws `DRIVE_IDENTITY_MISMATCH` if a non-null PostgreSQL ID disagrees with a non-null Firestore ID.
   */
  assertPostgresMatchesFirestore(params: {
    workspaceId: string;
    pgRootFolderId?: string | null;
    pgWorkspaceFolderId?: string | null;
    pgMembersFolderId?: string | null;
    pgSharedFolderId?: string | null;
    firebaseUid?: string | null;
    pgUserDriveFolderId?: string | null;
  }): Promise<{
    workspace: FirestoreWorkspaceDriveIdentity | null;
    user: FirestoreUserDriveIdentity | null;
  }>;
}

export function createDriveIdentityRegistry(
  dbGetter: () => DriveIdentityFirestoreLike | null
): DriveIdentityRegistry {
  const getDbOrThrow = (): DriveIdentityFirestoreLike => {
    const db = dbGetter();
    if (!db) {
      throw new DriveIdentityError(
        503,
        'DRIVE_IDENTITY_UNAVAILABLE',
        'Authoritative Firestore Drive identity registry is currently unavailable.'
      );
    }
    return db;
  };

  const getWorkspaceIdentity = async (
    workspaceId: string
  ): Promise<FirestoreWorkspaceDriveIdentity | null> => {
    if (!isSafeDocId(workspaceId)) {
      throw new DriveIdentityError(400, 'DRIVE_IDENTITY_INVALID_ID', 'Invalid workspaceId format.');
    }
    const db = getDbOrThrow();
    const snap = await db.collection('workspaces').doc(workspaceId).get();
    if (!snap.exists) return null;
    return parseWorkspaceDoc(workspaceId, snap.data() || {});
  };

  const getUserIdentity = async (
    firebaseUid: string
  ): Promise<FirestoreUserDriveIdentity | null> => {
    if (!isSafeDocId(firebaseUid)) {
      throw new DriveIdentityError(400, 'DRIVE_IDENTITY_INVALID_ID', 'Invalid firebaseUid format.');
    }
    const db = getDbOrThrow();
    const snap = await db.collection('users').doc(firebaseUid).get();
    if (!snap.exists) return null;
    return parseUserDoc(firebaseUid, snap.data() || {});
  };

  const getCanonicalFile = async (
    driveFileId: string
  ): Promise<FirestoreCanonicalDriveFile | null> => {
    if (!isSafeDocId(driveFileId)) {
      throw new DriveIdentityError(400, 'DRIVE_IDENTITY_INVALID_ID', 'Invalid driveFileId format.');
    }
    const db = getDbOrThrow();
    const snap = await db.collection('workspace_drive_files').doc(driveFileId).get();
    if (!snap.exists) return null;
    return parseFileDoc(driveFileId, snap.data() || {});
  };

  return {
    getWorkspaceIdentity,
    getUserIdentity,
    getCanonicalFile,

    async recordWorkspaceDriveIdentity(params) {
      if (!isSafeDocId(params.workspaceId)) {
        throw new DriveIdentityError(400, 'DRIVE_IDENTITY_INVALID_ID', 'Invalid workspaceId format.');
      }
      const db = getDbOrThrow();
      const ref = db.collection('workspaces').doc(params.workspaceId);
      const snap = await ref.get();
      const existing = snap.exists ? parseWorkspaceDoc(params.workspaceId, snap.data() || {}) : null;

      if (!params.allowReplace && existing) {
        if (
          params.rootFolderId &&
          existing.rootFolderId &&
          existing.rootFolderId !== params.rootFolderId
        ) {
          throw new DriveIdentityError(
            409,
            'DRIVE_IDENTITY_ROOT_ALREADY_BOUND',
            'Workspace already has a different canonical Google Drive rootFolderId registered in Firestore. Refusing to silently overwrite.',
            {
              workspaceId: params.workspaceId,
              existingRootFolderId: existing.rootFolderId,
              attemptedRootFolderId: params.rootFolderId,
            }
          );
        }
        if (
          params.workspaceFolderId &&
          existing.workspaceFolderId &&
          existing.workspaceFolderId !== params.workspaceFolderId
        ) {
          throw new DriveIdentityError(
            409,
            'DRIVE_IDENTITY_FOLDER_ALREADY_BOUND',
            'Workspace already has a different canonical workspaceFolderId registered in Firestore. Refusing to silently overwrite.',
            {
              workspaceId: params.workspaceId,
              existingWorkspaceFolderId: existing.workspaceFolderId,
              attemptedWorkspaceFolderId: params.workspaceFolderId,
            }
          );
        }
      }

      const nowIso = new Date().toISOString();
      const patch: Record<string, unknown> = {
        workspaceId: params.workspaceId,
        driveIdentityUpdatedAt: nowIso,
      };
      if (params.rootFolderId !== undefined) {
        patch.rootFolderId = params.rootFolderId ?? existing?.rootFolderId ?? null;
      }
      if (params.workspaceFolderId !== undefined) {
        patch.workspaceFolderId = params.workspaceFolderId ?? existing?.workspaceFolderId ?? null;
      }
      if (params.membersFolderId !== undefined) {
        patch.membersFolderId = params.membersFolderId ?? existing?.membersFolderId ?? null;
      }
      if (params.sharedFolderId !== undefined) {
        patch.sharedFolderId = params.sharedFolderId ?? existing?.sharedFolderId ?? null;
      }
      if (params.driveConnectionStatus !== undefined) {
        patch.driveConnectionStatus = params.driveConnectionStatus;
      }
      if (params.driveAccountEmail !== undefined) {
        patch.driveAccountEmail = params.driveAccountEmail ?? existing?.driveAccountEmail ?? null;
      }

      await ref.set(patch, { merge: true });
      const merged: Record<string, unknown> = { ...(snap.data() || {}), ...patch };
      return parseWorkspaceDoc(params.workspaceId, merged);
    },

    async recordUserDriveIdentity(params) {
      if (!isSafeDocId(params.firebaseUid) || !isSafeDocId(params.workspaceId) || !isSafeDocId(params.driveFolderId)) {
        throw new DriveIdentityError(
          400,
          'DRIVE_IDENTITY_INVALID_ID',
          'Invalid firebaseUid, workspaceId, or driveFolderId format.'
        );
      }
      const db = getDbOrThrow();
      const ref = db.collection('users').doc(params.firebaseUid);
      const snap = await ref.get();
      const existing = snap.exists ? parseUserDoc(params.firebaseUid, snap.data() || {}) : null;

      if (!params.allowReplace && existing) {
        if (existing.workspaceId && existing.workspaceId !== params.workspaceId) {
          throw new DriveIdentityError(
            409,
            'DRIVE_IDENTITY_USER_WORKSPACE_MISMATCH',
            'User is already associated with a different workspaceId in Firestore. Refusing to silently reassign.',
            {
              firebaseUid: params.firebaseUid,
              existingWorkspaceId: existing.workspaceId,
              attemptedWorkspaceId: params.workspaceId,
            }
          );
        }
        if (existing.driveFolderId && existing.driveFolderId !== params.driveFolderId) {
          throw new DriveIdentityError(
            409,
            'DRIVE_IDENTITY_FOLDER_ALREADY_BOUND',
            'User already has a different canonical driveFolderId registered in Firestore. Refusing to silently overwrite.',
            {
              firebaseUid: params.firebaseUid,
              existingDriveFolderId: existing.driveFolderId,
              attemptedDriveFolderId: params.driveFolderId,
            }
          );
        }
      }

      const nowIso = new Date().toISOString();
      const patch: Record<string, unknown> = {
        uid: params.firebaseUid,
        workspaceId: params.workspaceId,
        driveFolderId: params.driveFolderId,
        driveFolderUpdatedAt: nowIso,
      };
      await ref.set(patch, { merge: true });
      const merged: Record<string, unknown> = { ...(snap.data() || {}), ...patch };
      return parseUserDoc(params.firebaseUid, merged);
    },

    async registerCanonicalDriveFile(input) {
      if (
        !isSafeDocId(input.driveFileId) ||
        !isSafeDocId(input.workspaceId) ||
        !isSafeDocId(input.ownerUid) ||
        !isSafeDocId(input.parentFolderId)
      ) {
        throw new DriveIdentityError(
          400,
          'DRIVE_IDENTITY_INVALID_ID',
          'driveFileId, workspaceId, ownerUid, and parentFolderId must be valid IDs.'
        );
      }
      const db = getDbOrThrow();
      const ref = db.collection('workspace_drive_files').doc(input.driveFileId);
      const existingSnap = await ref.get();
      if (existingSnap.exists) {
        const existingData = existingSnap.data() || {};
        const existingWs = asNonEmptyString(existingData.workspaceId);
        if (existingWs && existingWs !== input.workspaceId) {
          throw new DriveIdentityError(
            409,
            'DRIVE_IDENTITY_MISMATCH',
            'Google Drive file ID is already registered to a different workspace.',
            {
              driveFileId: input.driveFileId,
              existingWorkspaceId: existingWs,
              attemptedWorkspaceId: input.workspaceId,
            }
          );
        }
      }

      const nowIso = new Date().toISOString();
      const existingCreatedAt = existingSnap.exists
        ? asSafeIso((existingSnap.data() || {}).createdAt)
        : null;
      const doc: FirestoreCanonicalDriveFile = {
        fileId: input.driveFileId,
        driveFileId: input.driveFileId,
        workspaceId: input.workspaceId,
        ownerUid: input.ownerUid,
        parentFolderId: input.parentFolderId,
        subfolderKind: input.subfolderKind,
        sourceCategory: input.sourceCategory ?? input.subfolderKind,
        collection: input.collection ?? null,
        contentType: input.contentType || 'application/octet-stream',
        sizeBytes: Math.max(0, Number(input.sizeBytes || 0)),
        sha256Checksum: input.sha256Checksum ?? null,
        version: input.version ?? 1,
        revision: input.revision ?? input.version ?? 1,
        originalFilename: input.originalFilename,
        isShared: Boolean(input.isShared),
        syncStatus: input.syncStatus ?? 'synced',
        status: input.status ?? 'active',
        appProperties: { ...(input.appProperties || {}) },
        createdAt: existingCreatedAt ?? nowIso,
        updatedAt: nowIso,
      };
      await ref.set(doc as unknown as Record<string, unknown>, { merge: true });
      return doc;
    },

    async markDriveFileDeleted(params) {
      if (!isSafeDocId(params.driveFileId) || !isSafeDocId(params.workspaceId)) {
        throw new DriveIdentityError(400, 'DRIVE_IDENTITY_INVALID_ID', 'Invalid driveFileId or workspaceId.');
      }
      const db = getDbOrThrow();
      const ref = db.collection('workspace_drive_files').doc(params.driveFileId);
      const snap = await ref.get();
      if (!snap.exists) return null;
      const current = parseFileDoc(params.driveFileId, snap.data() || {});
      if (current.workspaceId !== params.workspaceId) {
        throw new DriveIdentityError(
          403,
          'DRIVE_IDENTITY_FILE_FORBIDDEN',
          'File does not belong to the specified workspace.'
        );
      }
      const nowIso = new Date().toISOString();
      await ref.set({ status: 'deleted', updatedAt: nowIso }, { merge: true });
      return { ...current, status: 'deleted', updatedAt: nowIso };
    },

    async resolveUserDriveContext(params) {
      const workspace = await getWorkspaceIdentity(params.workspaceId);
      if (!workspace) {
        throw new DriveIdentityError(
          404,
          'DRIVE_IDENTITY_WORKSPACE_MISSING',
          'Workspace Drive identity document not found in Firestore.'
        );
      }
      if (params.requireRootFolderId !== false && !workspace.rootFolderId) {
        throw new DriveIdentityError(
          409,
          'DRIVE_IDENTITY_ROOT_MISSING',
          'Workspace does not have a canonical Google Drive rootFolderId registered in Firestore.'
        );
      }

      const user = await getUserIdentity(params.firebaseUid);
      if (!user) {
        throw new DriveIdentityError(
          404,
          'DRIVE_IDENTITY_USER_MISSING',
          'User Drive identity document not found in Firestore.'
        );
      }
      if (user.workspaceId && user.workspaceId !== params.workspaceId) {
        throw new DriveIdentityError(
          403,
          'DRIVE_IDENTITY_USER_WORKSPACE_MISMATCH',
          'User workspaceId in Firestore does not match active workspace membership.'
        );
      }
      if (params.requireUserFolderId !== false && !user.driveFolderId) {
        throw new DriveIdentityError(
          409,
          'DRIVE_IDENTITY_USER_FOLDER_MISSING',
          'User does not have a canonical Google Drive driveFolderId registered in Firestore.'
        );
      }

      return {
        workspaceId: params.workspaceId,
        firebaseUid: params.firebaseUid,
        workspace,
        user,
        rootFolderId: workspace.rootFolderId ?? '',
        workspaceFolderId: workspace.workspaceFolderId,
        membersFolderId: workspace.membersFolderId,
        sharedFolderId: workspace.sharedFolderId,
        driveFolderId: user.driveFolderId ?? '',
      };
    },

    async resolveAuthorizedDriveFile(params) {
      const file = await getCanonicalFile(params.driveFileId);
      if (!file) {
        throw new DriveIdentityError(
          404,
          'DRIVE_IDENTITY_FILE_NOT_FOUND',
          'Google Drive file ID is not registered in the canonical Firestore metadata registry.'
        );
      }
      if (file.workspaceId !== params.workspaceId) {
        throw new DriveIdentityError(
          403,
          'DRIVE_IDENTITY_FILE_FORBIDDEN',
          'Forbidden: requested Google Drive file belongs to a different workspace.'
        );
      }
      if (!params.allowDeleted && file.status === 'deleted') {
        throw new DriveIdentityError(
          404,
          'DRIVE_IDENTITY_FILE_DELETED',
          'Requested Google Drive file has been deleted.'
        );
      }
      if (!file.isShared && file.ownerUid !== params.firebaseUid && !params.isCompanyAdmin) {
        throw new DriveIdentityError(
          403,
          'DRIVE_IDENTITY_FILE_FORBIDDEN',
          'Forbidden: you cannot access another member\'s private Google Drive file.'
        );
      }
      if (params.expectedParentFolderId && file.parentFolderId !== params.expectedParentFolderId) {
        throw new DriveIdentityError(
          409,
          'DRIVE_IDENTITY_PARENT_MISMATCH',
          'Registered Google Drive file parentFolderId does not match the authorized folder.',
          {
            driveFileId: file.driveFileId,
            registeredParentFolderId: file.parentFolderId,
            expectedParentFolderId: params.expectedParentFolderId,
          }
        );
      }
      return file;
    },

    async assertPostgresMatchesFirestore(params) {
      const workspace = await getWorkspaceIdentity(params.workspaceId);
      if (workspace) {
        if (workspace.rootFolderId && params.pgRootFolderId && workspace.rootFolderId !== params.pgRootFolderId) {
          throw new DriveIdentityError(
            409,
            'DRIVE_IDENTITY_MISMATCH',
            'Stale PostgreSQL root_folder_id disagrees with authoritative Firestore workspaces.rootFolderId.',
            {
              scope: 'rootFolderId',
              firestoreId: workspace.rootFolderId,
              postgresId: params.pgRootFolderId,
            }
          );
        }
        if (
          workspace.workspaceFolderId &&
          params.pgWorkspaceFolderId &&
          workspace.workspaceFolderId !== params.pgWorkspaceFolderId
        ) {
          throw new DriveIdentityError(
            409,
            'DRIVE_IDENTITY_MISMATCH',
            'Stale PostgreSQL workspace_root_folder_id disagrees with authoritative Firestore workspaces.workspaceFolderId.',
            {
              scope: 'workspaceFolderId',
              firestoreId: workspace.workspaceFolderId,
              postgresId: params.pgWorkspaceFolderId,
            }
          );
        }
        if (
          workspace.membersFolderId &&
          params.pgMembersFolderId &&
          workspace.membersFolderId !== params.pgMembersFolderId
        ) {
          throw new DriveIdentityError(
            409,
            'DRIVE_IDENTITY_MISMATCH',
            'Stale PostgreSQL members_folder_id disagrees with authoritative Firestore workspaces.membersFolderId.',
            {
              scope: 'membersFolderId',
              firestoreId: workspace.membersFolderId,
              postgresId: params.pgMembersFolderId,
            }
          );
        }
        if (
          workspace.sharedFolderId &&
          params.pgSharedFolderId &&
          workspace.sharedFolderId !== params.pgSharedFolderId
        ) {
          throw new DriveIdentityError(
            409,
            'DRIVE_IDENTITY_MISMATCH',
            'Stale PostgreSQL shared_root_folder_id disagrees with authoritative Firestore workspaces.sharedFolderId.',
            {
              scope: 'sharedFolderId',
              firestoreId: workspace.sharedFolderId,
              postgresId: params.pgSharedFolderId,
            }
          );
        }
      }

      let user: FirestoreUserDriveIdentity | null = null;
      if (params.firebaseUid) {
        user = await getUserIdentity(params.firebaseUid);
        if (user) {
          if (user.workspaceId && user.workspaceId !== params.workspaceId) {
            throw new DriveIdentityError(
              403,
              'DRIVE_IDENTITY_USER_WORKSPACE_MISMATCH',
              'User workspaceId in Firestore does not match PostgreSQL workspace context.'
            );
          }
          if (
            user.driveFolderId &&
            params.pgUserDriveFolderId &&
            user.driveFolderId !== params.pgUserDriveFolderId
          ) {
            throw new DriveIdentityError(
              409,
              'DRIVE_IDENTITY_MISMATCH',
              'Stale PostgreSQL member_root_folder_id disagrees with authoritative Firestore users.driveFolderId.',
              {
                scope: 'driveFolderId',
                firebaseUid: params.firebaseUid,
                firestoreId: user.driveFolderId,
                postgresId: params.pgUserDriveFolderId,
              }
            );
          }
        }
      }

      return { workspace, user };
    },
  };
}

/**
 * Request-scoped caching wrapper around DriveIdentityRegistry so a single request
 * never redundantly fetches the same Firestore workspace/user identity document.
 */
export function createRequestScopedDriveIdentityResolver(registry: DriveIdentityRegistry) {
  const wsCache = new Map<string, Promise<FirestoreWorkspaceDriveIdentity | null>>();
  const userCache = new Map<string, Promise<FirestoreUserDriveIdentity | null>>();

  const getWorkspaceCached = (workspaceId: string) => {
    let p = wsCache.get(workspaceId);
    if (!p) {
      p = registry.getWorkspaceIdentity(workspaceId);
      wsCache.set(workspaceId, p);
    }
    return p;
  };
  const getUserCached = (firebaseUid: string) => {
    let p = userCache.get(firebaseUid);
    if (!p) {
      p = registry.getUserIdentity(firebaseUid);
      userCache.set(firebaseUid, p);
    }
    return p;
  };

  return {
    getWorkspaceIdentity: getWorkspaceCached,
    getUserIdentity: getUserCached,
    async resolveUserDriveContext(params: {
      workspaceId: string;
      firebaseUid: string;
      requireRootFolderId?: boolean;
      requireUserFolderId?: boolean;
    }): Promise<ResolvedUserDriveContext> {
      const [workspace, user] = await Promise.all([
        getWorkspaceCached(params.workspaceId),
        getUserCached(params.firebaseUid),
      ]);
      if (!workspace) {
        throw new DriveIdentityError(
          404,
          'DRIVE_IDENTITY_WORKSPACE_MISSING',
          'Workspace Drive identity document not found in Firestore.'
        );
      }
      if (params.requireRootFolderId !== false && !workspace.rootFolderId) {
        throw new DriveIdentityError(
          409,
          'DRIVE_IDENTITY_ROOT_MISSING',
          'Workspace does not have a canonical Google Drive rootFolderId registered in Firestore.'
        );
      }
      if (!user) {
        throw new DriveIdentityError(
          404,
          'DRIVE_IDENTITY_USER_MISSING',
          'User Drive identity document not found in Firestore.'
        );
      }
      if (user.workspaceId && user.workspaceId !== params.workspaceId) {
        throw new DriveIdentityError(
          403,
          'DRIVE_IDENTITY_USER_WORKSPACE_MISMATCH',
          'User workspaceId in Firestore does not match active workspace membership.'
        );
      }
      if (params.requireUserFolderId !== false && !user.driveFolderId) {
        throw new DriveIdentityError(
          409,
          'DRIVE_IDENTITY_USER_FOLDER_MISSING',
          'User does not have a canonical Google Drive driveFolderId registered in Firestore.'
        );
      }
      return {
        workspaceId: params.workspaceId,
        firebaseUid: params.firebaseUid,
        workspace,
        user,
        rootFolderId: workspace.rootFolderId ?? '',
        workspaceFolderId: workspace.workspaceFolderId,
        membersFolderId: workspace.membersFolderId,
        sharedFolderId: workspace.sharedFolderId,
        driveFolderId: user.driveFolderId ?? '',
      };
    },
  };
}

/**
 * Production adapter backed by Firebase Admin Firestore.
 */
export function createFirebaseAdminDriveIdentityRegistry(): DriveIdentityRegistry {
  return createDriveIdentityRegistry(() => {
    try {
      return getFirebaseAdminFirestore() as unknown as DriveIdentityFirestoreLike;
    } catch {
      return null;
    }
  });
}

/**
 * Deterministic in-memory Firestore double for local automated testing.
 */
export function createInMemoryDriveIdentityFirestore(): DriveIdentityFirestoreLike & {
  dump(collectionName: string): Map<string, Record<string, unknown>>;
} {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const getCol = (name: string) => {
    let col = store.get(name);
    if (!col) {
      col = new Map();
      store.set(name, col);
    }
    return col;
  };
  return {
    dump: (collectionName: string) => getCol(collectionName),
    collection(name: string): IdentityCollectionRef {
      const col = getCol(name);
      return {
        doc(id: string): IdentityDocRef {
          return {
            async get(): Promise<IdentityDocSnapshot> {
              const entry = col.get(id);
              return {
                exists: entry !== undefined,
                data: () => (entry ? structuredClone(entry) : undefined),
              };
            },
            async set(data: Record<string, unknown>, opts?: { merge?: boolean }) {
              if (opts?.merge && col.has(id)) {
                col.set(id, { ...col.get(id)!, ...structuredClone(data) });
              } else {
                col.set(id, structuredClone(data));
              }
            },
            async update(data: Record<string, unknown>) {
              const prev = col.get(id);
              if (!prev) throw new Error(`Document ${name}/${id} does not exist`);
              col.set(id, { ...prev, ...structuredClone(data) });
            },
          };
        },
      };
    },
  };
}
