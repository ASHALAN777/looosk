import crypto from 'node:crypto';
import {
  CANONICAL_ROOT_FOLDER_NAME,
  DRIVE_FOLDER_MIME,
  DriveFolderRepairError,
} from './driveFolderRegistry.ts';
import {
  DriveIdentityError,
  type DriveIdentityRegistry,
} from './driveIdentityRegistry.ts';
import {
  type WorkspaceDriveConnectionRecord,
  type WorkspaceDriveFileRecord,
  WorkspaceDriveRepository,
  type WorkspaceDriveSubfolderKind,
  type WorkspaceMemberDriveFolderRecord,
  type WorkspaceMemberRoleKind,
  type WorkspaceSharedDriveFoldersRecord,
} from './workspaceDriveRepository.ts';

export const WORKSPACE_ROOT_PARENT_NAME = CANONICAL_ROOT_FOLDER_NAME;
export const MEMBERS_CONTAINER_NAME = 'Members';
export const WORKSPACE_SHARED_CONTAINER_NAME = 'WorkspaceShared';

export const MEMBER_SUBFOLDER_SPECS: ReadonlyArray<{
  kind: Exclude<WorkspaceDriveSubfolderKind, 'shared_files' | 'shared_documents'>;
  folderName: string;
}> = [
  { kind: 'crm', folderName: 'CRM' },
  { kind: 'imports', folderName: 'Imports' },
  { kind: 'attachments', folderName: 'Attachments' },
  { kind: 'exports', folderName: 'Exports' },
  { kind: 'documents', folderName: 'Documents' },
];

export const SHARED_SUBFOLDER_SPECS: ReadonlyArray<{
  kind: 'shared_files' | 'shared_documents';
  folderName: string;
}> = [
  { kind: 'shared_files', folderName: 'SharedFiles' },
  { kind: 'shared_documents', folderName: 'SharedDocuments' },
];

export type Stage2ProvisionCheckpoint =
  | 'verify_workspace_root'
  | 'resolve_members_container'
  | 'resolve_member_folder'
  | 'resolve_member_subfolders'
  | 'resolve_shared_folders'
  | 'persist_postgres'
  | 'verify_postgres'
  | 'completed';

export class WorkspaceDriveAccessError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'WorkspaceDriveAccessError';
    this.status = status;
    this.code = code;
  }
}

interface DriveApiFileNode {
  id: string;
  name?: string;
  mimeType?: string;
  trashed?: boolean;
  parents?: string[];
  appProperties?: Record<string, string>;
  size?: string;
}

export interface WorkspaceDriveProvisionerOptions {
  repository: WorkspaceDriveRepository;
  fetchImpl?: typeof fetch;
  /** Optional distributed lock wrapper (e.g. Redis lock) to serialize across replicas. */
  withDistributedLock?: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
  /** Optional PostgreSQL advisory lock wrapper used directly or as Redis outage fallback. */
  withPgAdvisoryLock?: <T>(
    key: string,
    fn: () => Promise<T>
  ) => Promise<{ acquired: boolean; result?: T }>;
  /**
   * Optional lookup for a pre-Stage-2 canonical root folder ID persisted in the legacy registry.
   * When PostgreSQL has no root_folder_id yet, Stage 2 verifies and adopts this exact Drive ID
   * instead of creating a parallel root folder.
   */
  getLegacyRootFolderId?: (
    workspaceId: string
  ) => Promise<{ rootFolderId: string | null; driveAccountEmail?: string | null } | null>;
  /**
   * Optional Firestore-authoritative Drive identity registry.
   * When attached, Firestore is the source of truth for workspaces/{workspaceId},
   * users/{firebaseUid}, and workspace_drive_files/{driveFileId}.
   */
  identityRegistry?: DriveIdentityRegistry;
}

function escapeDriveQueryValue(val: string): string {
  return String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function safeIdSegment(val: string): string {
  return String(val || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 128);
}

function sanitizeUploadFilename(raw: string): string {
  const base = String(raw || '').trim();
  if (!base || base.includes('\0') || base.includes('..') || base.includes('/') || base.includes('\\')) {
    throw new WorkspaceDriveAccessError(
      400,
      'INVALID_FILENAME',
      'Invalid filename: path separators and traversal segments are not allowed.'
    );
  }
  const cleaned = base.replace(/[\r\n]/g, '').slice(0, 180);
  if (!cleaned) {
    throw new WorkspaceDriveAccessError(400, 'INVALID_FILENAME', 'Filename is required.');
  }
  return cleaned;
}

function getSubfolderColumnValue(
  member: WorkspaceMemberDriveFolderRecord,
  kind: Exclude<WorkspaceDriveSubfolderKind, 'shared_files' | 'shared_documents'>
): string | null {
  switch (kind) {
    case 'crm':
      return member.crmFolderId;
    case 'imports':
      return member.importsFolderId;
    case 'attachments':
      return member.attachmentsFolderId;
    case 'exports':
      return member.exportsFolderId;
    case 'documents':
      return member.documentsFolderId;
  }
}

export interface ProvisionWorkspaceRootResult {
  connection: WorkspaceDriveConnectionRecord;
  sharedFolders: WorkspaceSharedDriveFoldersRecord;
  adminFolder: WorkspaceMemberDriveFolderRecord;
  reusedExistingWorkspaceRoot: boolean;
}

export interface ProvisionMemberFolderResult {
  status: 'completed' | 'pending_drive_connection';
  memberFolder: WorkspaceMemberDriveFolderRecord;
  workspaceRootFolderId: string | null;
}

export interface ProvisionPendingMembersResult {
  succeeded: WorkspaceMemberDriveFolderRecord[];
  failed: Array<{ userId: string; error: string }>;
}

export interface ReconcileWorkspaceFoldersResult {
  ok: boolean;
  checkedAtIso: string;
  connectionStatus: WorkspaceDriveConnectionRecord['connectionStatus'];
  issues: Array<{
    scope: 'root' | 'workspace_root' | 'members' | 'shared' | 'member';
    id?: string | null;
    userId?: string;
    reason: string;
  }>;
}

export function createWorkspaceDriveProvisioner(options: WorkspaceDriveProvisionerOptions) {
  const { repository } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const localLocks = new Map<string, Promise<unknown>>();

  const withWorkspaceLock = async <T>(workspaceId: string, fn: () => Promise<T>): Promise<T> => {
    const key = `ws_drive_provision:${workspaceId}`;
    const executeLocal = async (): Promise<T> => {
      const prior = localLocks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prior.then(() => gate);
      localLocks.set(key, tail);
      await prior.catch(() => undefined);
      try {
        return await fn();
      } finally {
        release();
        if (localLocks.get(key) === tail) {
          localLocks.delete(key);
        }
      }
    };

    const pgLockFn =
      options.withPgAdvisoryLock ??
      (typeof (repository as { withAdvisoryLock?: unknown }).withAdvisoryLock === 'function'
        ? <R>(lockKey: string, work: () => Promise<R>) => repository.withAdvisoryLock(lockKey, work)
        : null);

    const executePgGuarded = async (): Promise<T> => {
      if (!pgLockFn) {
        return executeLocal();
      }
      let pgOutcome: { acquired: boolean; result?: T };
      let enteredWork = false;
      try {
        pgOutcome = await pgLockFn(key, () => {
          enteredWork = true;
          return executeLocal();
        });
      } catch (err) {
        if (!enteredWork) {
          throw new WorkspaceDriveAccessError(
            503,
            'POSTGRES_LOCK_UNAVAILABLE',
            'PostgreSQL advisory lock is required and currently unavailable for Drive provisioning.'
          );
        }
        throw err;
      }
      if (!pgOutcome.acquired) {
        throw new WorkspaceDriveAccessError(
          409,
          'DRIVE_PROVISION_LOCK_BUSY',
          'Another provisioning operation is already in progress for this workspace. Please retry shortly.'
        );
      }
      return pgOutcome.result as T;
    };

    if (options.withDistributedLock) {
      let enteredDistributedCallback = false;
      try {
        return await options.withDistributedLock(key, () => {
          enteredDistributedCallback = true;
          return executePgGuarded();
        });
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: unknown }).code)
            : '';
        if (enteredDistributedCallback || code === 'DRIVE_PROVISION_LOCK_BUSY') {
          throw err;
        }
        console.warn(
          '[drive] Redis provisioning lock unavailable; falling back to PostgreSQL advisory lock:',
          err instanceof Error ? err.message : String(err)
        );
        return executePgGuarded();
      }
    }

    return executePgGuarded();
  };

  const driveGetNodeById = async (
    accessToken: string,
    fileId: string
  ): Promise<DriveApiFileNode | null> => {
    const fields = encodeURIComponent('id,name,mimeType,trashed,parents,appProperties,size');
    const resp = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=${fields}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );
    if (resp.status === 404) return null;
    if (resp.status === 401) {
      throw new WorkspaceDriveAccessError(
        401,
        'DRIVE_RECONNECT_REQUIRED',
        'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
      );
    }
    if (!resp.ok) {
      throw new WorkspaceDriveAccessError(
        502,
        'DRIVE_API_ERROR',
        `Google Drive folder verification failed (${resp.status}).`
      );
    }
    return (await resp.json()) as DriveApiFileNode;
  };

  /**
   * Controlled recovery strictly by immutable Drive appProperties — NEVER by folder name,
   * employee name, email, display name, or search-result order.
   */
  const recoverByAppProperties = async (params: {
    accessToken: string;
    parentId?: string | null;
    appProps: Record<string, string>;
  }): Promise<DriveApiFileNode | null> => {
    const clauses: string[] = [
      `mimeType = '${DRIVE_FOLDER_MIME}'`,
      'trashed = false',
    ];
    if (params.parentId) {
      clauses.push(`'${escapeDriveQueryValue(params.parentId)}' in parents`);
    }
    for (const [k, v] of Object.entries(params.appProps)) {
      clauses.push(
        `appProperties has { key='${escapeDriveQueryValue(k)}' and value='${escapeDriveQueryValue(v)}' }`
      );
    }
    const q = encodeURIComponent(clauses.join(' and '));
    const fields = encodeURIComponent('files(id,name,mimeType,trashed,parents,appProperties)');
    const resp = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=10&fields=${fields}`,
      {
        headers: { Authorization: `Bearer ${params.accessToken}` },
      }
    );
    if (resp.status === 401) {
      throw new WorkspaceDriveAccessError(
        401,
        'DRIVE_RECONNECT_REQUIRED',
        'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
      );
    }
    if (!resp.ok) {
      throw new WorkspaceDriveAccessError(
        502,
        'DRIVE_API_ERROR',
        `Google Drive recovery lookup failed (${resp.status}).`
      );
    }
    const data = (await resp.json().catch(() => ({}))) as { files?: DriveApiFileNode[] };
    const matches = (data.files || []).filter(
      (f) => f && f.id && f.mimeType === DRIVE_FOLDER_MIME && !f.trashed
    );
    if (matches.length === 0) return null;
    if (matches.length > 1) {
      throw new DriveFolderRepairError(
        'DUPLICATE_DRIVE_FOLDERS_DETECTED',
        'Multiple folders matched the same canonical identity metadata. Admin repair is required.',
        { duplicateFolderIds: matches.map((m) => m.id) }
      );
    }
    return matches[0];
  };

  const listFoldersByExactName = async (params: {
    accessToken: string;
    name: string;
    parentId?: string | null;
  }): Promise<DriveApiFileNode[]> => {
    const clauses: string[] = [
      `mimeType = '${DRIVE_FOLDER_MIME}'`,
      `name = '${escapeDriveQueryValue(params.name)}'`,
      'trashed = false',
    ];
    if (params.parentId) {
      clauses.push(`'${escapeDriveQueryValue(params.parentId)}' in parents`);
    }
    const q = encodeURIComponent(clauses.join(' and '));
    const fields = encodeURIComponent('files(id,name,mimeType,trashed,parents,appProperties)');
    const resp = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files?q=${q}&pageSize=20&fields=${fields}`,
      {
        headers: { Authorization: `Bearer ${params.accessToken}` },
      }
    );
    if (resp.status === 401) {
      throw new WorkspaceDriveAccessError(
        401,
        'DRIVE_RECONNECT_REQUIRED',
        'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
      );
    }
    if (!resp.ok) {
      throw new WorkspaceDriveAccessError(
        502,
        'DRIVE_API_ERROR',
        `Google Drive folder reconciliation lookup failed (${resp.status}).`
      );
    }
    const data = (await resp.json().catch(() => ({}))) as { files?: DriveApiFileNode[] };
    return (data.files || []).filter((f) => {
      if (!f || !f.id || f.trashed || f.mimeType !== DRIVE_FOLDER_MIME) return false;
      if (f.name !== params.name) return false;
      if (params.parentId && Array.isArray(f.parents) && !f.parents.includes(params.parentId)) {
        return false;
      }
      return true;
    });
  };

  const createDriveFolder = async (params: {
    accessToken: string;
    name: string;
    parentId?: string | null;
    appProps: Record<string, string>;
  }): Promise<DriveApiFileNode> => {
    const body: Record<string, unknown> = {
      name: params.name,
      mimeType: DRIVE_FOLDER_MIME,
      appProperties: params.appProps,
    };
    if (params.parentId) {
      body.parents = [params.parentId];
    }
    const fields = encodeURIComponent('id,name,mimeType,trashed,parents,appProperties');
    const resp = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files?fields=${fields}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }
    );
    if (resp.status === 401) {
      throw new WorkspaceDriveAccessError(
        401,
        'DRIVE_RECONNECT_REQUIRED',
        'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
      );
    }
    if (!resp.ok) {
      throw new WorkspaceDriveAccessError(
        502,
        'DRIVE_CREATE_FOLDER_FAILED',
        `Google Drive folder creation failed (${resp.status}).`
      );
    }
    const created = (await resp.json()) as DriveApiFileNode;
    if (!created?.id) {
      throw new WorkspaceDriveAccessError(
        502,
        'DRIVE_CREATE_FOLDER_FAILED',
        'Google Drive did not return a canonical folder ID.'
      );
    }
    return created;
  };

  const ensureCanonicalFolder = async (params: {
    accessToken: string;
    storedFolderId?: string | null;
    displayName: string;
    expectedParentId?: string | null;
    appProps: Record<string, string>;
    nodeLabel: string;
    /** Allow adopting a verified pre-Stage-2 canonical root folder created before Stage 2 appProperties existed. */
    allowLegacyMissingAppProps?: boolean;
    /** Fail closed if one or more unmapped folders with the exact same name already exist (never create a duplicate root). */
    failIfUnmappedNameExists?: boolean;
  }): Promise<{ id: string; recovered: boolean; created: boolean }> => {
    // 1. Always prefer canonical Google Drive file ID stored in PostgreSQL (or verified legacy registry).
    if (params.storedFolderId) {
      const existing = await driveGetNodeById(params.accessToken, params.storedFolderId);
      if (!existing || existing.trashed || existing.mimeType !== DRIVE_FOLDER_MIME) {
        throw new DriveFolderRepairError(
          'DRIVE_FOLDER_REPAIR_REQUIRED',
          `Stored canonical folder for ${params.nodeLabel} is missing, trashed, or no longer a folder.`,
          { folderId: params.storedFolderId }
        );
      }
      if (params.expectedParentId) {
        if (!Array.isArray(existing.parents) || existing.parents.length === 0) {
          throw new DriveFolderRepairError(
            'DRIVE_FOLDER_REPAIR_REQUIRED',
            `Stored canonical folder for ${params.nodeLabel} returned an incomplete Google Drive response without parent metadata.`,
            { folderId: params.storedFolderId }
          );
        }
        if (!existing.parents.includes(params.expectedParentId)) {
          throw new DriveFolderRepairError(
            'DRIVE_FOLDER_REPAIR_REQUIRED',
            `Stored canonical folder for ${params.nodeLabel} is no longer inside its expected parent folder.`,
            { folderId: params.storedFolderId }
          );
        }
      }
      const expectedPropEntries = Object.entries(params.appProps);
      if (expectedPropEntries.length > 0) {
        const actualProps = existing.appProperties;
        const hasAnyProps = Boolean(actualProps && typeof actualProps === 'object' && Object.keys(actualProps).length > 0);
        if (!hasAnyProps && params.allowLegacyMissingAppProps) {
          // Verified pre-Stage-2 canonical root folder from authoritative registry — preserve without replacing.
          return { id: existing.id, recovered: false, created: false };
        }
        if (!actualProps || typeof actualProps !== 'object') {
          throw new DriveFolderRepairError(
            'DRIVE_FOLDER_REPAIR_REQUIRED',
            `Stored canonical folder for ${params.nodeLabel} is missing ownership appProperties metadata.`,
            { folderId: params.storedFolderId }
          );
        }
        for (const [k, expectedVal] of expectedPropEntries) {
          const actualVal = actualProps[k];
          if (actualVal === undefined && params.allowLegacyMissingAppProps) {
            // Allow legacy root missing new Stage 2 tag keys, as long as no conflicting workspace/scope tag exists.
            if (actualProps.veyloWorkspaceId || (k === 'veyloScope' && actualProps.veyloScope && actualProps.veyloScope !== expectedVal)) {
              throw new DriveFolderRepairError(
                'DRIVE_FOLDER_REPAIR_REQUIRED',
                `Stored canonical folder for ${params.nodeLabel} carries conflicting ownership metadata.`,
                { folderId: params.storedFolderId }
              );
            }
            continue;
          }
          if (actualVal !== expectedVal) {
            throw new DriveFolderRepairError(
              'DRIVE_FOLDER_REPAIR_REQUIRED',
              `Stored canonical folder for ${params.nodeLabel} failed ownership metadata check (${k}).`,
              { folderId: params.storedFolderId }
            );
          }
        }
        if (params.allowLegacyMissingAppProps && actualProps.veyloWorkspaceId) {
          throw new DriveFolderRepairError(
            'DRIVE_FOLDER_REPAIR_REQUIRED',
            `Stored legacy root folder for ${params.nodeLabel} is unexpectedly scoped to a specific workspace.`,
            { folderId: params.storedFolderId }
          );
        }
      }
      return { id: existing.id, recovered: false, created: false };
    }

    // 2. If no ID is stored yet (or prior PG write failed post-create), recover strictly via appProperties.
    const recovered = await recoverByAppProperties({
      accessToken: params.accessToken,
      parentId: params.expectedParentId,
      appProps: params.appProps,
    });
    if (recovered) {
      return { id: recovered.id, recovered: true, created: false };
    }

    // 3. Before creating a global root, fail closed if any unmapped folder(s) with the canonical name already exist.
    //    Never guess by name or creation order, and never silently create a duplicate root folder.
    if (params.failIfUnmappedNameExists) {
      const candidates = await listFoldersByExactName({
        accessToken: params.accessToken,
        name: params.displayName,
        parentId: params.expectedParentId,
      });
      if (candidates.length > 0) {
        throw new DriveFolderRepairError(
          candidates.length > 1 ? 'DUPLICATE_DRIVE_FOLDERS_DETECTED' : 'DRIVE_FOLDER_REPAIR_REQUIRED',
          candidates.length > 1
            ? `Multiple existing "${params.displayName}" folders were found without a canonical binding. Admin must bind the original root folder ID before continuing.`
            : `An existing "${params.displayName}" folder was found without a canonical binding. Refusing to create a duplicate root folder; bind the original folder ID first.`,
          { duplicateFolderIds: candidates.map((c) => c.id) }
        );
      }
    }

    // 4. Create once, with immutable appProperties for future safe recovery.
    const created = await createDriveFolder({
      accessToken: params.accessToken,
      name: params.displayName,
      parentId: params.expectedParentId,
      appProps: params.appProps,
    });
    return { id: created.id, recovered: false, created: true };
  };

  const provisionMemberTreeUnlocked = async (params: {
    workspaceId: string;
    membersFolderId: string;
    userId: string;
    role: WorkspaceMemberRoleKind;
    membershipId?: string | null;
    accessToken: string;
    onCheckpoint?: (cp: Stage2ProvisionCheckpoint) => void | Promise<void>;
  }): Promise<WorkspaceMemberDriveFolderRecord> => {
    const existingMember = await repository.getMemberFolder(params.workspaceId, params.userId);
    if (
      existingMember &&
      (existingMember.accessStatus === 'revoked' || existingMember.accessStatus === 'suspended')
    ) {
      throw new WorkspaceDriveAccessError(
        403,
        existingMember.accessStatus === 'revoked'
          ? 'MEMBER_ACCESS_REVOKED'
          : 'MEMBER_ACCESS_SUSPENDED',
        'Cannot provision or reactivate a revoked or suspended member folder automatically. Explicit authorized reactivation is required.'
      );
    }
    const effectiveRole: WorkspaceMemberRoleKind =
      existingMember?.memberRole === 'company_admin' || params.role === 'company_admin'
        ? 'company_admin'
        : 'company_staff';
    const prefix = effectiveRole === 'company_admin' ? 'Admin' : 'Staff';
    const folderLabel = `${prefix}_${safeIdSegment(params.userId)}`;

    await params.onCheckpoint?.('resolve_member_folder');
    const memberRoot = await ensureCanonicalFolder({
      accessToken: params.accessToken,
      storedFolderId: existingMember?.memberRootFolderId,
      displayName: folderLabel,
      expectedParentId: params.membersFolderId,
      appProps: {
        veyloWorkspaceId: params.workspaceId,
        veyloUserId: params.userId,
        veyloNodeKey: `member:${params.userId}`,
      },
      nodeLabel: `member (${params.userId})`,
    });

    await params.onCheckpoint?.('resolve_member_subfolders');
    const subfolderIds: Record<
      Exclude<WorkspaceDriveSubfolderKind, 'shared_files' | 'shared_documents'>,
      string
    > = {
      crm: '',
      imports: '',
      attachments: '',
      exports: '',
      documents: '',
    };

    for (const spec of MEMBER_SUBFOLDER_SPECS) {
      const priorId = existingMember ? getSubfolderColumnValue(existingMember, spec.kind) : null;
      const ensured = await ensureCanonicalFolder({
        accessToken: params.accessToken,
        storedFolderId: priorId,
        displayName: spec.folderName,
        expectedParentId: memberRoot.id,
        appProps: {
          veyloWorkspaceId: params.workspaceId,
          veyloUserId: params.userId,
          veyloNodeKey: `member:${params.userId}:${spec.kind}`,
          veyloSubfolder: spec.kind,
        },
        nodeLabel: `member (${params.userId})/${spec.folderName}`,
      });
      subfolderIds[spec.kind] = ensured.id;
    }

    await params.onCheckpoint?.('persist_postgres');
    const saved = await repository.upsertMemberFolder({
      workspaceId: params.workspaceId,
      userId: params.userId,
      membershipId: params.membershipId ?? existingMember?.membershipId ?? null,
      memberRole: effectiveRole,
      memberRootFolderId: memberRoot.id,
      crmFolderId: subfolderIds.crm,
      importsFolderId: subfolderIds.imports,
      attachmentsFolderId: subfolderIds.attachments,
      exportsFolderId: subfolderIds.exports,
      documentsFolderId: subfolderIds.documents,
      provisionStatus: 'completed',
      accessStatus: 'active',
      lastError: null,
      verifiedAt: new Date(),
    });

    await params.onCheckpoint?.('verify_postgres');
    if (
      !saved.memberRootFolderId ||
      !saved.crmFolderId ||
      !saved.importsFolderId ||
      !saved.attachmentsFolderId ||
      !saved.exportsFolderId ||
      !saved.documentsFolderId
    ) {
      throw new WorkspaceDriveAccessError(
        500,
        'DRIVE_REGISTRY_PERSISTENCE_INCOMPLETE',
        'Member Drive folder IDs could not be fully verified in PostgreSQL.'
      );
    }

    if (options.identityRegistry) {
      await options.identityRegistry.recordUserDriveIdentity({
        firebaseUid: params.userId,
        workspaceId: params.workspaceId,
        driveFolderId: saved.memberRootFolderId,
      });
    }

    return saved;
  };

  return {
    repository,

    async provisionWorkspaceRootAndAdmin(params: {
      workspaceId: string;
      adminUid: string;
      googleAccountId?: string | null;
      encryptedRefreshTokenReference?: string | null;
      membershipId?: string | null;
      accessToken: string;
      /** Explicit pre-Stage-2 legacy root folder ID to adopt if PostgreSQL has no root_folder_id yet. */
      legacyRootFolderId?: string | null;
      /** Google account email associated with the legacy root mapping, checked before adoption. */
      legacyDriveAccountEmail?: string | null;
      onCheckpoint?: (cp: Stage2ProvisionCheckpoint) => void | Promise<void>;
    }): Promise<ProvisionWorkspaceRootResult> {
      return withWorkspaceLock(params.workspaceId, async () => {
        const existingConn = await repository.getConnection(params.workspaceId);
        const existingShared = await repository.getSharedFolders(params.workspaceId);
        const reusedExistingWorkspaceRoot = Boolean(existingConn?.workspaceRootFolderId);

        // Priority 1: authoritative Firestore workspaces/{workspaceId}.rootFolderId.
        // Priority 2: existing PostgreSQL canonical root_folder_id (must match Firestore if both exist).
        // Priority 3: verified legacy registry root_folder_id (never silently create a parallel root).
        let fsWorkspace: Awaited<ReturnType<DriveIdentityRegistry['getWorkspaceIdentity']>> = null;
        if (options.identityRegistry) {
          const checked = await options.identityRegistry.assertPostgresMatchesFirestore({
            workspaceId: params.workspaceId,
            pgRootFolderId: existingConn?.rootFolderId ?? null,
            pgWorkspaceFolderId: existingConn?.workspaceRootFolderId ?? null,
            pgMembersFolderId: existingConn?.membersFolderId ?? null,
            pgSharedFolderId: existingShared?.sharedRootFolderId ?? null,
          });
          fsWorkspace = checked.workspace;
        }
        let candidateRootId: string | null =
          fsWorkspace?.rootFolderId ?? existingConn?.rootFolderId ?? null;
        let adoptingLegacyRoot = false;
        if (!candidateRootId) {
          let legacyId = params.legacyRootFolderId?.trim() || null;
          let legacyEmail = params.legacyDriveAccountEmail?.trim() || null;
          if (!legacyId && options.getLegacyRootFolderId) {
            const legacyRec = await options.getLegacyRootFolderId(params.workspaceId).catch(() => null);
            legacyId = legacyRec?.rootFolderId?.trim() || null;
            legacyEmail = legacyEmail || legacyRec?.driveAccountEmail?.trim() || null;
          }
          if (legacyId) {
            if (
              legacyEmail &&
              params.googleAccountId &&
              legacyEmail.toLowerCase() !== params.googleAccountId.trim().toLowerCase()
            ) {
              throw new WorkspaceDriveAccessError(
                409,
                'DRIVE_ACCOUNT_MISMATCH',
                'Connected Google account does not match the account associated with the original Veylo CRM root folder.'
              );
            }
            candidateRootId = legacyId;
            adoptingLegacyRoot = true;
          }
        }

        try {
          await params.onCheckpoint?.('verify_workspace_root');
          const veyloRoot = await ensureCanonicalFolder({
            accessToken: params.accessToken,
            storedFolderId: candidateRootId,
            displayName: WORKSPACE_ROOT_PARENT_NAME,
            appProps: {
              veyloScope: 'veylo_global_root',
              veyloNodeKey: 'veylo_root',
            },
            nodeLabel: `${WORKSPACE_ROOT_PARENT_NAME} root`,
            allowLegacyMissingAppProps: adoptingLegacyRoot || Boolean(existingConn?.rootFolderId),
            failIfUnmappedNameExists: true,
          });

          const wsRoot = await ensureCanonicalFolder({
            accessToken: params.accessToken,
            storedFolderId: existingConn?.workspaceRootFolderId,
            displayName: `Workspace_${safeIdSegment(params.workspaceId)}`,
            expectedParentId: veyloRoot.id,
            appProps: {
              veyloWorkspaceId: params.workspaceId,
              veyloNodeKey: `workspace:${params.workspaceId}`,
            },
            nodeLabel: `Workspace_${params.workspaceId}`,
          });

          await params.onCheckpoint?.('resolve_members_container');
          const membersContainer = await ensureCanonicalFolder({
            accessToken: params.accessToken,
            storedFolderId: existingConn?.membersFolderId,
            displayName: MEMBERS_CONTAINER_NAME,
            expectedParentId: wsRoot.id,
            appProps: {
              veyloWorkspaceId: params.workspaceId,
              veyloNodeKey: `workspace:${params.workspaceId}:members`,
            },
            nodeLabel: `Workspace_${params.workspaceId}/Members`,
          });

          // Persist workspace-level container IDs early (still 'provisioning' — NOT 'ready' yet)
          // so partial retries always reuse canonical IDs.
          await repository.upsertConnection({
            workspaceId: params.workspaceId,
            googleAccountId: params.googleAccountId ?? existingConn?.googleAccountId ?? null,
            rootFolderId: veyloRoot.id,
            workspaceRootFolderId: wsRoot.id,
            membersFolderId: membersContainer.id,
            connectionStatus: 'provisioning',
            encryptedRefreshTokenReference:
              params.encryptedRefreshTokenReference ??
              existingConn?.encryptedRefreshTokenReference ??
              null,
            connectedByUserId: params.adminUid,
            lastError: null,
            connectedAt: existingConn?.connectedAt ?? new Date(),
          });

          await params.onCheckpoint?.('resolve_shared_folders');
          const sharedRoot = await ensureCanonicalFolder({
            accessToken: params.accessToken,
            storedFolderId: existingShared?.sharedRootFolderId,
            displayName: WORKSPACE_SHARED_CONTAINER_NAME,
            expectedParentId: wsRoot.id,
            appProps: {
              veyloWorkspaceId: params.workspaceId,
              veyloNodeKey: `workspace:${params.workspaceId}:shared`,
            },
            nodeLabel: `Workspace_${params.workspaceId}/WorkspaceShared`,
          });

          const sharedSubIds: Record<'shared_files' | 'shared_documents', string> = {
            shared_files: '',
            shared_documents: '',
          };
          for (const spec of SHARED_SUBFOLDER_SPECS) {
            const priorId =
              spec.kind === 'shared_files'
                ? existingShared?.sharedFilesFolderId
                : existingShared?.sharedDocumentsFolderId;
            const ensured = await ensureCanonicalFolder({
              accessToken: params.accessToken,
              storedFolderId: priorId,
              displayName: spec.folderName,
              expectedParentId: sharedRoot.id,
              appProps: {
                veyloWorkspaceId: params.workspaceId,
                veyloNodeKey: `workspace:${params.workspaceId}:shared:${spec.kind}`,
                veyloSubfolder: spec.kind,
              },
              nodeLabel: `Workspace_${params.workspaceId}/WorkspaceShared/${spec.folderName}`,
            });
            sharedSubIds[spec.kind] = ensured.id;
          }

          const savedShared = await repository.upsertSharedFolders({
            workspaceId: params.workspaceId,
            sharedRootFolderId: sharedRoot.id,
            sharedFilesFolderId: sharedSubIds.shared_files,
            sharedDocumentsFolderId: sharedSubIds.shared_documents,
            verifiedAt: new Date(),
          });

          const adminFolder = await provisionMemberTreeUnlocked({
            workspaceId: params.workspaceId,
            membersFolderId: membersContainer.id,
            userId: params.adminUid,
            role: 'company_admin',
            membershipId: params.membershipId,
            accessToken: params.accessToken,
            onCheckpoint: params.onCheckpoint,
          });

          // Mark connection ready ONLY after root, workspace root, Members, WorkspaceShared, and Admin folder are all verified & persisted.
          const finalConn = await repository.upsertConnection({
            workspaceId: params.workspaceId,
            googleAccountId: params.googleAccountId ?? existingConn?.googleAccountId ?? null,
            rootFolderId: veyloRoot.id,
            workspaceRootFolderId: wsRoot.id,
            membersFolderId: membersContainer.id,
            connectionStatus: 'ready',
            encryptedRefreshTokenReference:
              params.encryptedRefreshTokenReference ??
              existingConn?.encryptedRefreshTokenReference ??
              null,
            connectedByUserId: params.adminUid,
            lastError: null,
            connectedAt: existingConn?.connectedAt ?? new Date(),
            verifiedAt: new Date(),
          });

          if (options.identityRegistry) {
            await options.identityRegistry.recordWorkspaceDriveIdentity({
              workspaceId: params.workspaceId,
              rootFolderId: veyloRoot.id,
              workspaceFolderId: wsRoot.id,
              membersFolderId: membersContainer.id,
              sharedFolderId: sharedRoot.id,
              driveConnectionStatus: 'ready',
              driveAccountEmail: params.googleAccountId ?? existingConn?.googleAccountId ?? null,
            });
          }

          await params.onCheckpoint?.('completed');
          return {
            connection: finalConn,
            sharedFolders: savedShared,
            adminFolder,
            reusedExistingWorkspaceRoot,
          };
        } catch (err) {
          const isAuthFailure =
            err instanceof WorkspaceDriveAccessError &&
            (err.status === 401 || err.code === 'DRIVE_RECONNECT_REQUIRED');
          const message = err instanceof Error ? err.message : String(err);
          await repository
            .upsertConnection({
              workspaceId: params.workspaceId,
              googleAccountId: params.googleAccountId ?? existingConn?.googleAccountId ?? null,
              rootFolderId: existingConn?.rootFolderId ?? null,
              workspaceRootFolderId: existingConn?.workspaceRootFolderId ?? null,
              membersFolderId: existingConn?.membersFolderId ?? null,
              connectionStatus: isAuthFailure ? 'needs_reconnect' : 'provisioning_failed',
              encryptedRefreshTokenReference:
                params.encryptedRefreshTokenReference ??
                existingConn?.encryptedRefreshTokenReference ??
                null,
              connectedByUserId: params.adminUid,
              lastError: message.slice(0, 500),
              connectedAt: existingConn?.connectedAt ?? null,
            })
            .catch(() => undefined);
          throw err;
        }
      });
    },

    async provisionMemberFolder(params: {
      workspaceId: string;
      userId: string;
      role?: WorkspaceMemberRoleKind;
      membershipId?: string | null;
      accessToken?: string | null;
      onCheckpoint?: (cp: Stage2ProvisionCheckpoint) => void | Promise<void>;
    }): Promise<ProvisionMemberFolderResult> {
      return withWorkspaceLock(params.workspaceId, async () => {
        const existingMember = await repository.getMemberFolder(params.workspaceId, params.userId);
        if (
          existingMember &&
          (existingMember.accessStatus === 'revoked' || existingMember.accessStatus === 'suspended')
        ) {
          throw new WorkspaceDriveAccessError(
            403,
            existingMember.accessStatus === 'revoked'
              ? 'MEMBER_ACCESS_REVOKED'
              : 'MEMBER_ACCESS_SUSPENDED',
            'Cannot provision or reactivate a revoked or suspended member folder automatically. Explicit authorized reactivation is required.'
          );
        }

        const conn = await repository.getConnection(params.workspaceId);
        const isReady =
          conn &&
          (conn.connectionStatus === 'ready' || conn.connectionStatus === 'connected') &&
          Boolean(conn.membersFolderId) &&
          Boolean(conn.workspaceRootFolderId);

        if (!isReady || !params.accessToken) {
          const pending = await repository.recordPendingMemberFolder({
            workspaceId: params.workspaceId,
            userId: params.userId,
            membershipId: params.membershipId,
            memberRole: params.role ?? 'company_staff',
          });
          return {
            status: 'pending_drive_connection',
            memberFolder: pending,
            workspaceRootFolderId: conn?.workspaceRootFolderId ?? null,
          };
        }

        try {
          const memberFolder = await provisionMemberTreeUnlocked({
            workspaceId: params.workspaceId,
            membersFolderId: conn.membersFolderId!,
            userId: params.userId,
            role: params.role ?? 'company_staff',
            membershipId: params.membershipId,
            accessToken: params.accessToken,
            onCheckpoint: params.onCheckpoint,
          });
          await params.onCheckpoint?.('completed');
          return {
            status: 'completed',
            memberFolder,
            workspaceRootFolderId: conn.workspaceRootFolderId,
          };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await repository
            .upsertMemberFolder({
              workspaceId: params.workspaceId,
              userId: params.userId,
              membershipId: params.membershipId,
              memberRole: params.role ?? 'company_staff',
              provisionStatus: 'failed',
              accessStatus: 'active',
              lastError: message.slice(0, 500),
            })
            .catch(() => undefined);
          throw err;
        }
      });
    },

    async provisionPendingMembersAfterConnect(params: {
      workspaceId: string;
      accessToken: string;
    }): Promise<ProvisionPendingMembersResult> {
      return withWorkspaceLock(params.workspaceId, async () => {
        const conn = await repository.getConnection(params.workspaceId);
        if (!conn?.membersFolderId || (conn.connectionStatus !== 'ready' && conn.connectionStatus !== 'connected')) {
          return { succeeded: [], failed: [] };
        }
        const pendingRows = await repository.listPendingMemberFolders(params.workspaceId);
        const succeeded: WorkspaceMemberDriveFolderRecord[] = [];
        const failed: Array<{ userId: string; error: string }> = [];

        for (const row of pendingRows) {
          try {
            const provisioned = await provisionMemberTreeUnlocked({
              workspaceId: params.workspaceId,
              membersFolderId: conn.membersFolderId,
              userId: row.userId,
              role: row.memberRole,
              membershipId: row.membershipId,
              accessToken: params.accessToken,
            });
            succeeded.push(provisioned);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            await repository
              .upsertMemberFolder({
                workspaceId: params.workspaceId,
                userId: row.userId,
                membershipId: row.membershipId,
                memberRole: row.memberRole,
                provisionStatus: 'failed',
                accessStatus: 'active',
                lastError: message.slice(0, 500),
              })
              .catch(() => undefined);
            failed.push({ userId: row.userId, error: message });
          }
        }

        return { succeeded, failed };
      });
    },

    /**
     * Resolves ONLY the authenticated caller's authorized folder ID from PostgreSQL.
     * Possession of a raw Drive folder ID never grants access.
     */
    async resolveAuthorizedMemberSubfolder(params: {
      workspaceId: string;
      authenticatedUserId: string;
      requestedSubfolder: WorkspaceDriveSubfolderKind;
      allowShared?: boolean;
    }): Promise<{ folderId: string; memberFolderId: string | null; isShared: boolean }> {
      const conn = await repository.getConnection(params.workspaceId);
      if (!conn) {
        throw new WorkspaceDriveAccessError(
          409,
          'DRIVE_CONNECTION_NOT_READY',
          'Google Drive is not connected for this workspace.'
        );
      }
      if (conn.connectionStatus === 'needs_reconnect') {
        throw new WorkspaceDriveAccessError(
          401,
          'DRIVE_RECONNECT_REQUIRED',
          conn.lastError || 'Google Drive authorization expired or was revoked. Reconnect Google Drive in Settings.'
        );
      }
      if (conn.connectionStatus !== 'ready' && conn.connectionStatus !== 'connected') {
        throw new WorkspaceDriveAccessError(
          409,
          'DRIVE_CONNECTION_NOT_READY',
          `Google Drive connection is currently "${conn.connectionStatus}" and not ready for file operations.`
        );
      }

      if (
        params.requestedSubfolder === 'shared_files' ||
        params.requestedSubfolder === 'shared_documents'
      ) {
        if (!params.allowShared) {
          throw new WorkspaceDriveAccessError(
            403,
            'SHARED_FOLDER_FORBIDDEN',
            'You are not authorized to access the workspace shared folder for this operation.'
          );
        }
        const callerRecord = await repository.getMemberFolder(
          params.workspaceId,
          params.authenticatedUserId
        );
        if (!callerRecord) {
          throw new WorkspaceDriveAccessError(
            403,
            'MEMBER_FOLDER_NOT_PROVISIONED',
            'An active workspace member record is required to access shared Drive folders.'
          );
        }
        if (callerRecord.accessStatus !== 'active') {
          throw new WorkspaceDriveAccessError(
            403,
            callerRecord.accessStatus === 'suspended'
              ? 'MEMBER_ACCESS_SUSPENDED'
              : 'MEMBER_ACCESS_REVOKED',
            'Your access to this workspace Drive storage has been revoked or suspended.'
          );
        }
        const shared = await repository.getSharedFolders(params.workspaceId);
        const targetSharedId =
          params.requestedSubfolder === 'shared_files'
            ? shared?.sharedFilesFolderId
            : shared?.sharedDocumentsFolderId;
        if (!targetSharedId) {
          throw new WorkspaceDriveAccessError(
            409,
            'SHARED_FOLDER_NOT_READY',
            'Workspace shared Drive folder is not provisioned yet.'
          );
        }
        return { folderId: targetSharedId, memberFolderId: callerRecord.memberRootFolderId ?? null, isShared: true };
      }

      const member = await repository.getMemberFolder(params.workspaceId, params.authenticatedUserId);
      if (!member) {
        throw new WorkspaceDriveAccessError(
          404,
          'MEMBER_FOLDER_NOT_PROVISIONED',
          'No personal Google Drive folder is registered for this user in this workspace.'
        );
      }
      if (member.accessStatus !== 'active') {
        throw new WorkspaceDriveAccessError(
          403,
          member.accessStatus === 'suspended'
            ? 'MEMBER_ACCESS_SUSPENDED'
            : 'MEMBER_ACCESS_REVOKED',
          'Your access to this workspace Drive storage has been revoked or suspended.'
        );
      }
      if (member.provisionStatus !== 'completed' || !member.memberRootFolderId) {
        throw new WorkspaceDriveAccessError(
          409,
          'MEMBER_FOLDER_PENDING',
          'Your personal Google Drive folder is still pending provisioning.'
        );
      }
      const targetId = getSubfolderColumnValue(member, params.requestedSubfolder);
      if (!targetId) {
        throw new WorkspaceDriveAccessError(
          409,
          'MEMBER_SUBFOLDER_MISSING',
          `Subfolder "${params.requestedSubfolder}" is not provisioned yet.`
        );
      }
      return { folderId: targetId, memberFolderId: member.memberRootFolderId, isShared: false };
    },

    async uploadFileToAuthorizedSubfolder(params: {
      workspaceId: string;
      authenticatedUserId: string;
      subfolder: WorkspaceDriveSubfolderKind;
      filename: string;
      contentType: string;
      bytes: Uint8Array;
      sourceCategory?: string;
      allowShared?: boolean;
      uploadOperationId?: string;
      accessToken: string;
    }): Promise<WorkspaceDriveFileRecord> {
      const cleanName = sanitizeUploadFilename(params.filename);
      const target = await this.resolveAuthorizedMemberSubfolder({
        workspaceId: params.workspaceId,
        authenticatedUserId: params.authenticatedUserId,
        requestedSubfolder: params.subfolder,
        allowShared: params.allowShared,
      });

      const sha256Checksum = crypto.createHash('sha256').update(params.bytes).digest('hex');

      // Idempotent retry deduplication: check if identical file already exists in this folder
      const existingMatch = await repository.findMatchingDriveFile({
        workspaceId: params.workspaceId,
        ownerUid: params.authenticatedUserId,
        parentFolderId: target.folderId,
        originalFilename: cleanName,
        sha256Checksum,
      });

      if (existingMatch) {
        try {
          const checkResp = await fetchImpl(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existingMatch.driveFileId)}?fields=id,trashed`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${params.accessToken}` },
            }
          );
          if (checkResp.ok) {
            const checkNode = (await checkResp.json()) as { id?: string; trashed?: boolean };
            if (checkNode?.id && !checkNode.trashed) {
              return {
                ...existingMatch,
                deduplicated: true,
              };
            }
          }
        } catch {
          // If check fails or remote file was deleted, re-upload
        }
      }

      const boundary = `veylo_${crypto.randomBytes(12).toString('hex')}`;
      const metadata = JSON.stringify({
        name: cleanName,
        parents: [target.folderId],
        appProperties: {
          veyloWorkspaceId: params.workspaceId,
          veyloOwnerUid: params.authenticatedUserId,
          veyloSubfolder: params.subfolder,
          veyloSha256: sha256Checksum,
          ...(params.uploadOperationId ? { veyloUploadOpId: params.uploadOperationId } : {}),
        },
      });
      const mimeType = params.contentType || 'application/octet-stream';
      const head = Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
        'utf8'
      );
      const tail = Buffer.from(`\r\n--${boundary}--`, 'utf8');
      const body = Buffer.concat([head, Buffer.from(params.bytes), tail]);

      const resp = await fetchImpl(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,parents',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            'Content-Type': `multipart/related; boundary=${boundary}`,
          },
          body,
        }
      );
      if (resp.status === 401) {
        throw new WorkspaceDriveAccessError(
          401,
          'DRIVE_RECONNECT_REQUIRED',
          'Google Drive authorization expired or was revoked. Please reconnect Google Drive.'
        );
      }
      if (!resp.ok) {
        throw new WorkspaceDriveAccessError(
          502,
          'DRIVE_UPLOAD_FAILED',
          `Google Drive file upload failed (${resp.status}).`
        );
      }
      const uploaded = (await resp.json()) as DriveApiFileNode;
      if (!uploaded?.id) {
        throw new WorkspaceDriveAccessError(
          502,
          'DRIVE_UPLOAD_FAILED',
          'Google Drive did not return a canonical file ID for the uploaded file.'
        );
      }

      if (options.identityRegistry) {
        // Authoritative Firestore file registry keyed strictly by Google Drive fileId.
        // If this fails, do NOT report a successful registration — caller can retry safely.
        await options.identityRegistry.registerCanonicalDriveFile({
          driveFileId: uploaded.id,
          workspaceId: params.workspaceId,
          ownerUid: params.authenticatedUserId,
          parentFolderId: target.folderId,
          subfolderKind: params.subfolder,
          sourceCategory: params.sourceCategory || params.subfolder,
          contentType: mimeType,
          sizeBytes: params.bytes.byteLength,
          sha256Checksum,
          version: 1,
          revision: 1,
          originalFilename: cleanName,
          isShared: target.isShared,
          syncStatus: 'synced',
          status: 'active',
          appProperties: {
            veyloWorkspaceId: params.workspaceId,
            veyloOwnerUid: params.authenticatedUserId,
            veyloSubfolder: params.subfolder,
            veyloSha256: sha256Checksum,
            ...(params.uploadOperationId ? { veyloUploadOpId: params.uploadOperationId } : {}),
          },
        });
      }

      return repository.registerDriveFile({
        workspaceId: params.workspaceId,
        ownerUid: params.authenticatedUserId,
        memberFolderId: target.memberFolderId,
        parentFolderId: target.folderId,
        subfolderKind: params.subfolder,
        driveFileId: uploaded.id,
        originalFilename: cleanName,
        contentType: mimeType,
        sizeBytes: params.bytes.byteLength,
        sha256Checksum,
        revision: 1,
        sourceCategory: params.sourceCategory || params.subfolder,
        isShared: target.isShared,
      });
    },

    async handleStaffSuspension(params: {
      workspaceId: string;
      userId: string;
    }): Promise<WorkspaceMemberDriveFolderRecord | null> {
      // Immediately suspend Drive access in PostgreSQL — NEVER delete any Drive folder!
      return repository.suspendMemberAccess(params.workspaceId, params.userId);
    },

    async handleStaffDeparture(params: {
      workspaceId: string;
      departingUserId: string;
    }): Promise<WorkspaceMemberDriveFolderRecord | null> {
      // Strictly revoke access flags in PostgreSQL — NEVER delete any Drive folder!
      return repository.revokeMemberAccess(params.workspaceId, params.departingUserId);
    },

    async explicitlyReactivateMember(params: {
      workspaceId: string;
      userId: string;
      authorizedByAdminUid: string;
    }): Promise<WorkspaceMemberDriveFolderRecord | null> {
      if (!params.authorizedByAdminUid || !params.authorizedByAdminUid.trim()) {
        throw new WorkspaceDriveAccessError(
          403,
          'REACTIVATION_AUTH_REQUIRED',
          'An authorized Company Admin identity is required to reactivate a member.'
        );
      }
      return repository.reactivateMemberAccess(params.workspaceId, params.userId);
    },

    async listAuthorizedFiles(params: {
      workspaceId: string;
      authenticatedUserId: string;
      isWorkspaceAdmin: boolean;
      subfolder?: WorkspaceDriveSubfolderKind;
      includeWorkspaceShared?: boolean;
    }): Promise<WorkspaceDriveFileRecord[]> {
      const caller = await repository.getMemberFolder(
        params.workspaceId,
        params.authenticatedUserId
      );
      if (caller && caller.accessStatus !== 'active') {
        throw new WorkspaceDriveAccessError(
          403,
          caller.accessStatus === 'suspended'
            ? 'MEMBER_ACCESS_SUSPENDED'
            : 'MEMBER_ACCESS_REVOKED',
          'Your access to this workspace Drive storage has been revoked or suspended.'
        );
      }
      if (params.isWorkspaceAdmin) {
        return repository.listDriveFilesForWorkspace(params.workspaceId, params.subfolder);
      }
      if (!caller) {
        throw new WorkspaceDriveAccessError(
          404,
          'MEMBER_FOLDER_NOT_PROVISIONED',
          'No personal Google Drive folder is registered for this user in this workspace.'
        );
      }
      const own = await repository.listDriveFilesForMember(
        params.workspaceId,
        params.authenticatedUserId,
        params.subfolder
      );
      if (!params.includeWorkspaceShared) {
        return own;
      }
      const sharedFiles = (await repository.listDriveFilesForWorkspace(params.workspaceId, params.subfolder))
        .filter((f) => f.isShared && f.ownerUid !== params.authenticatedUserId);
      return [...own, ...sharedFiles];
    },

    async downloadAuthorizedFile(params: {
      workspaceId: string;
      authenticatedUserId: string;
      isWorkspaceAdmin: boolean;
      driveFileId: string;
      accessToken: string;
    }): Promise<{ file: WorkspaceDriveFileRecord; body: ReadableStream<Uint8Array> | null; bytes: () => Promise<Buffer> }> {
      const conn = await repository.getConnection(params.workspaceId);
      if (!conn || (conn.connectionStatus !== 'ready' && conn.connectionStatus !== 'connected')) {
        throw new WorkspaceDriveAccessError(
          conn?.connectionStatus === 'needs_reconnect' ? 401 : 409,
          conn?.connectionStatus === 'needs_reconnect'
            ? 'DRIVE_RECONNECT_REQUIRED'
            : 'DRIVE_CONNECTION_NOT_READY',
          'Google Drive connection is not ready for file downloads.'
        );
      }
      const caller = await repository.getMemberFolder(
        params.workspaceId,
        params.authenticatedUserId
      );
      if (!params.isWorkspaceAdmin && !caller) {
        throw new WorkspaceDriveAccessError(403, 'MEMBER_FOLDER_NOT_PROVISIONED', 'Forbidden: member folder not provisioned.');
      }
      if (caller && caller.accessStatus !== 'active') {
        throw new WorkspaceDriveAccessError(
          403,
          caller.accessStatus === 'suspended' ? 'MEMBER_ACCESS_SUSPENDED' : 'MEMBER_ACCESS_REVOKED',
          'Your access to this workspace Drive storage has been revoked or suspended.'
        );
      }
      // Never accept raw Drive file ID without canonical Firestore / PG ownership record
      if (options.identityRegistry) {
        await options.identityRegistry.resolveAuthorizedDriveFile({
          workspaceId: params.workspaceId,
          firebaseUid: params.authenticatedUserId,
          isCompanyAdmin: params.isWorkspaceAdmin,
          driveFileId: params.driveFileId,
        });
      }
      const record = await repository.getDriveFileById(params.workspaceId, params.driveFileId);
      if (!record) {
        throw new WorkspaceDriveAccessError(
          404,
          'DRIVE_FILE_NOT_FOUND',
          'File is not registered to this workspace.'
        );
      }
      if (!record.isShared && record.ownerUid !== params.authenticatedUserId && !params.isWorkspaceAdmin) {
        throw new WorkspaceDriveAccessError(
          403,
          'CROSS_USER_FILE_FORBIDDEN',
          'Forbidden: you cannot access another member\'s private file.'
        );
      }
      // Verify file still exists, is not trashed, and remains inside its registered parent folder (detects moved files)
      const metaNode = await driveGetNodeById(params.accessToken, record.driveFileId);
      if (!metaNode || metaNode.trashed) {
        throw new WorkspaceDriveAccessError(404, 'DRIVE_FILE_NOT_FOUND', 'File no longer exists on Google Drive.');
      }
      if (
        Array.isArray(metaNode.parents) &&
        metaNode.parents.length > 0 &&
        record.parentFolderId &&
        !metaNode.parents.includes(record.parentFolderId)
      ) {
        throw new DriveIdentityError(
          409,
          'DRIVE_IDENTITY_PARENT_MISMATCH',
          'Google Drive file has been moved outside its registered parent folder.',
          {
            driveFileId: record.driveFileId,
            expectedParentFolderId: record.parentFolderId,
          }
        );
      }
      const resp = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(record.driveFileId)}?alt=media`,
        { headers: { Authorization: `Bearer ${params.accessToken}` } }
      );
      if (resp.status === 401) {
        throw new WorkspaceDriveAccessError(401, 'DRIVE_RECONNECT_REQUIRED', 'Google Drive authorization expired.');
      }
      if (resp.status === 404) {
        throw new WorkspaceDriveAccessError(404, 'DRIVE_FILE_NOT_FOUND', 'File no longer exists on Google Drive.');
      }
      if (!resp.ok) {
        throw new WorkspaceDriveAccessError(502, 'DRIVE_DOWNLOAD_FAILED', `Google Drive download failed (${resp.status}).`);
      }
      return {
        file: record,
        body: resp.body,
        bytes: async () => Buffer.from(await resp.arrayBuffer()),
      };
    },

    async deleteAuthorizedFile(params: {
      workspaceId: string;
      authenticatedUserId: string;
      isWorkspaceAdmin: boolean;
      driveFileId: string;
      accessToken: string;
    }): Promise<{ deleted: true; file: WorkspaceDriveFileRecord }> {
      const conn = await repository.getConnection(params.workspaceId);
      if (!conn || (conn.connectionStatus !== 'ready' && conn.connectionStatus !== 'connected')) {
        throw new WorkspaceDriveAccessError(
          conn?.connectionStatus === 'needs_reconnect' ? 401 : 409,
          conn?.connectionStatus === 'needs_reconnect'
            ? 'DRIVE_RECONNECT_REQUIRED'
            : 'DRIVE_CONNECTION_NOT_READY',
          'Google Drive connection is not ready for file deletions.'
        );
      }
      const caller = await repository.getMemberFolder(
        params.workspaceId,
        params.authenticatedUserId
      );
      if (!params.isWorkspaceAdmin && !caller) {
        throw new WorkspaceDriveAccessError(403, 'MEMBER_FOLDER_NOT_PROVISIONED', 'Forbidden: member folder not provisioned.');
      }
      if (caller && caller.accessStatus !== 'active') {
        throw new WorkspaceDriveAccessError(
          403,
          caller.accessStatus === 'suspended' ? 'MEMBER_ACCESS_SUSPENDED' : 'MEMBER_ACCESS_REVOKED',
          'Your access to this workspace Drive storage has been revoked or suspended.'
        );
      }
      if (options.identityRegistry) {
        await options.identityRegistry.resolveAuthorizedDriveFile({
          workspaceId: params.workspaceId,
          firebaseUid: params.authenticatedUserId,
          isCompanyAdmin: params.isWorkspaceAdmin,
          driveFileId: params.driveFileId,
        });
      }
      const record = await repository.getDriveFileById(params.workspaceId, params.driveFileId);
      if (!record) {
        throw new WorkspaceDriveAccessError(404, 'DRIVE_FILE_NOT_FOUND', 'File is not registered to this workspace.');
      }
      if (record.isShared && !params.isWorkspaceAdmin) {
        throw new WorkspaceDriveAccessError(403, 'SHARED_FOLDER_FORBIDDEN', 'Forbidden: only Company Admin may delete workspace shared files.');
      }
      if (!record.isShared && record.ownerUid !== params.authenticatedUserId && !params.isWorkspaceAdmin) {
        throw new WorkspaceDriveAccessError(403, 'CROSS_USER_FILE_FORBIDDEN', 'Forbidden: you cannot delete another member\'s private file.');
      }
      const resp = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(record.driveFileId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${params.accessToken}` },
        }
      );
      if (resp.status === 401) {
        throw new WorkspaceDriveAccessError(401, 'DRIVE_RECONNECT_REQUIRED', 'Google Drive authorization expired.');
      }
      if (!resp.ok && resp.status !== 404) {
        throw new WorkspaceDriveAccessError(502, 'DRIVE_DELETE_FAILED', `Google Drive delete failed (${resp.status}).`);
      }
      if (options.identityRegistry) {
        await options.identityRegistry.markDriveFileDeleted({
          workspaceId: params.workspaceId,
          driveFileId: record.driveFileId,
        });
      }
      await repository.deleteDriveFileMapping(params.workspaceId, record.driveFileId);
      return { deleted: true, file: record };
    },

    async replaceCompanyAdmin(params: {
      workspaceId: string;
      newAdminUid: string;
      newMembershipId?: string | null;
      googleAccountId?: string | null;
      encryptedRefreshTokenReference?: string | null;
      accessToken: string;
    }): Promise<ProvisionWorkspaceRootResult> {
      // Reuses provisionWorkspaceRootAndAdmin which strictly preserves workspace_id,
      // root_folder_id, workspace_root_folder_id, members_folder_id, WorkspaceShared,
      // and all existing member folders (and upgrades the new Admin's existing folder if present!).
      return this.provisionWorkspaceRootAndAdmin({
        workspaceId: params.workspaceId,
        adminUid: params.newAdminUid,
        membershipId: params.newMembershipId,
        googleAccountId: params.googleAccountId,
        encryptedRefreshTokenReference: params.encryptedRefreshTokenReference,
        accessToken: params.accessToken,
      });
    },

    async reconcileWorkspaceFolders(params: {
      workspaceId: string;
      accessToken: string;
    }): Promise<ReconcileWorkspaceFoldersResult> {
      const snapshot = await repository.getWorkspaceFolderSnapshot(params.workspaceId);
      const issues: ReconcileWorkspaceFoldersResult['issues'] = [];
      const conn = snapshot.connection;
      if (!conn) {
        return {
          ok: false,
          checkedAtIso: new Date().toISOString(),
          connectionStatus: 'disconnected',
          issues: [{ scope: 'workspace_root', reason: 'No workspace Drive connection record found.' }],
        };
      }

      const checkNode = async (
        scope: ReconcileWorkspaceFoldersResult['issues'][number]['scope'],
        id: string | null | undefined,
        expectedParent: string | null | undefined,
        userId?: string
      ) => {
        if (!id) {
          issues.push({ scope, id: null, userId, reason: 'Missing canonical Drive folder ID in PostgreSQL.' });
          return;
        }
        const node = await driveGetNodeById(params.accessToken, id);
        if (!node || node.trashed || node.mimeType !== DRIVE_FOLDER_MIME) {
          issues.push({ scope, id, userId, reason: 'Drive folder is missing, trashed, or invalid MIME type.' });
          return;
        }
        if (expectedParent && (!Array.isArray(node.parents) || !node.parents.includes(expectedParent))) {
          issues.push({
            scope,
            id,
            userId,
            reason: !Array.isArray(node.parents) || node.parents.length === 0
              ? 'Drive folder parents metadata missing.'
              : 'Drive folder parent mismatch.',
          });
        }
      };

      await checkNode('root', conn.rootFolderId, null);
      await checkNode('workspace_root', conn.workspaceRootFolderId, conn.rootFolderId);
      await checkNode('members', conn.membersFolderId, conn.workspaceRootFolderId);
      await checkNode('shared', snapshot.sharedFolders?.sharedRootFolderId, conn.workspaceRootFolderId);
      await checkNode(
        'shared',
        snapshot.sharedFolders?.sharedFilesFolderId,
        snapshot.sharedFolders?.sharedRootFolderId
      );
      await checkNode(
        'shared',
        snapshot.sharedFolders?.sharedDocumentsFolderId,
        snapshot.sharedFolders?.sharedRootFolderId
      );

      for (const member of snapshot.memberFolders) {
        if (member.provisionStatus !== 'completed') continue;
        await checkNode('member', member.memberRootFolderId, conn.membersFolderId, member.userId);
        for (const spec of MEMBER_SUBFOLDER_SPECS) {
          await checkNode(
            'member',
            getSubfolderColumnValue(member, spec.kind),
            member.memberRootFolderId,
            member.userId
          );
        }
      }

      return {
        ok: issues.length === 0,
        checkedAtIso: new Date().toISOString(),
        connectionStatus: conn.connectionStatus,
        issues,
      };
    },
  };
}
