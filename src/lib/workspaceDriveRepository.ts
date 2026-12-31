import type { PostgresExecutor } from './postgresPool.ts';

export type WorkspaceDriveConnectionStatus =
  | 'disconnected'
  | 'provisioning'
  | 'connected'
  | 'ready'
  | 'provisioning_failed'
  | 'needs_reconnect';

export type WorkspaceMemberProvisionStatus =
  | 'pending_drive_connection'
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed';

export type WorkspaceMemberAccessStatus = 'active' | 'suspended' | 'revoked';

export type WorkspaceMemberRoleKind = 'company_admin' | 'company_staff';

export type WorkspaceDriveSubfolderKind =
  | 'crm'
  | 'imports'
  | 'attachments'
  | 'exports'
  | 'documents'
  | 'shared_files'
  | 'shared_documents';

export interface WorkspaceDriveConnectionRecord {
  workspaceId: string;
  googleAccountId: string | null;
  rootFolderId: string | null;
  workspaceRootFolderId: string | null;
  membersFolderId: string | null;
  connectionStatus: WorkspaceDriveConnectionStatus;
  encryptedRefreshTokenReference: string | null;
  connectedByUserId: string | null;
  lastError: string | null;
  connectedAt: string | null;
  verifiedAt: string | null;
  updatedAt: string;
}

export interface WorkspaceMemberDriveFolderRecord {
  id: number;
  workspaceId: string;
  userId: string;
  membershipId: string | null;
  memberRole: WorkspaceMemberRoleKind;
  memberRootFolderId: string | null;
  crmFolderId: string | null;
  otherCollectionsFolderId: string | null;
  importsFolderId: string | null;
  attachmentsFolderId: string | null;
  exportsFolderId: string | null;
  documentsFolderId: string | null;
  provisionStatus: WorkspaceMemberProvisionStatus;
  accessStatus: WorkspaceMemberAccessStatus;
  lastError: string | null;
  verifiedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceSharedDriveFoldersRecord {
  workspaceId: string;
  sharedRootFolderId: string | null;
  sharedFilesFolderId: string | null;
  sharedDocumentsFolderId: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceDriveFileRecord {
  id: number;
  workspaceId: string;
  ownerUid: string;
  memberFolderId: string | null;
  parentFolderId: string;
  subfolderKind: WorkspaceDriveSubfolderKind;
  driveFileId: string;
  originalFilename: string;
  contentType: string;
  sizeBytes: number;
  sha256Checksum: string | null;
  revision: number;
  sourceCategory: string;
  isShared: boolean;
  deduplicated?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PreviousSnapshotRef {
  version: number;
  filename: string;
  driveFileId: string;
  sha256Checksum: string;
  watermarkSeq: number;
  recordCount: number;
  verifiedAt: string;
}

export interface WorkspaceDriveCollectionSyncRecord {
  workspaceId: string;
  ownerUid: string;
  collectionName: string;
  collectionFolderId: string | null;
  snapshotsFolderId: string | null;
  journalFolderId: string | null;
  manifestFileId: string | null;
  schemaFileId: string | null;
  latestSnapshotFileId: string | null;
  latestSnapshotFilename: string | null;
  latestSnapshotVersion: number;
  latestSnapshotSha256: string | null;
  latestSnapshotCodec: string | null;
  latestRecordCount: number;
  previousSnapshots: PreviousSnapshotRef[];
  journalFileId: string | null;
  lastSyncedSeq: number;
  schemaVersion: number;
  syncStatus: 'pending' | 'syncing' | 'synced' | 'failed';
  attemptCount: number;
  nextRetryAt: string | null;
  lastError: string | null;
  lastVerifiedAt: string | null;
  updatedAt: string;
}

function toIsoOrNull(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  const str = String(val);
  return str.trim() ? str : null;
}

function mapConnectionRow(row: Record<string, unknown>): WorkspaceDriveConnectionRecord {
  return {
    workspaceId: String(row.workspace_id),
    googleAccountId: row.google_account_id ? String(row.google_account_id) : null,
    rootFolderId: row.root_folder_id ? String(row.root_folder_id) : null,
    workspaceRootFolderId: row.workspace_root_folder_id ? String(row.workspace_root_folder_id) : null,
    membersFolderId: row.members_folder_id ? String(row.members_folder_id) : null,
    connectionStatus: String(row.connection_status || 'disconnected') as WorkspaceDriveConnectionStatus,
    encryptedRefreshTokenReference: row.encrypted_refresh_token_reference
      ? String(row.encrypted_refresh_token_reference)
      : null,
    connectedByUserId: row.connected_by_user_id ? String(row.connected_by_user_id) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    connectedAt: toIsoOrNull(row.connected_at),
    verifiedAt: toIsoOrNull(row.verified_at),
    updatedAt: toIsoOrNull(row.updated_at) || new Date().toISOString(),
  };
}

function mapMemberRow(row: Record<string, unknown>): WorkspaceMemberDriveFolderRecord {
  return {
    id: Number(row.id),
    workspaceId: String(row.workspace_id),
    userId: String(row.user_id),
    membershipId: row.membership_id ? String(row.membership_id) : null,
    memberRole: String(row.member_role || 'company_staff') as WorkspaceMemberRoleKind,
    memberRootFolderId: row.member_root_folder_id ? String(row.member_root_folder_id) : null,
    crmFolderId: row.crm_folder_id ? String(row.crm_folder_id) : null,
    otherCollectionsFolderId: row.other_collections_folder_id ? String(row.other_collections_folder_id) : null,
    importsFolderId: row.imports_folder_id ? String(row.imports_folder_id) : null,
    attachmentsFolderId: row.attachments_folder_id ? String(row.attachments_folder_id) : null,
    exportsFolderId: row.exports_folder_id ? String(row.exports_folder_id) : null,
    documentsFolderId: row.documents_folder_id ? String(row.documents_folder_id) : null,
    provisionStatus: String(
      row.provision_status || 'pending_drive_connection'
    ) as WorkspaceMemberProvisionStatus,
    accessStatus: String(row.access_status || 'active') as WorkspaceMemberAccessStatus,
    lastError: row.last_error ? String(row.last_error) : null,
    verifiedAt: toIsoOrNull(row.verified_at),
    revokedAt: toIsoOrNull(row.revoked_at),
    createdAt: toIsoOrNull(row.created_at) || new Date().toISOString(),
    updatedAt: toIsoOrNull(row.updated_at) || new Date().toISOString(),
  };
}

function mapSharedRow(row: Record<string, unknown>): WorkspaceSharedDriveFoldersRecord {
  return {
    workspaceId: String(row.workspace_id),
    sharedRootFolderId: row.shared_root_folder_id ? String(row.shared_root_folder_id) : null,
    sharedFilesFolderId: row.shared_files_folder_id ? String(row.shared_files_folder_id) : null,
    sharedDocumentsFolderId: row.shared_documents_folder_id ? String(row.shared_documents_folder_id) : null,
    verifiedAt: toIsoOrNull(row.verified_at),
    createdAt: toIsoOrNull(row.created_at) || new Date().toISOString(),
    updatedAt: toIsoOrNull(row.updated_at) || new Date().toISOString(),
  };
}

function mapFileRow(row: Record<string, unknown>): WorkspaceDriveFileRecord {
  return {
    id: Number(row.id),
    workspaceId: String(row.workspace_id),
    ownerUid: String(row.owner_uid),
    memberFolderId: row.member_folder_id ? String(row.member_folder_id) : null,
    parentFolderId: String(row.parent_folder_id),
    subfolderKind: String(row.subfolder_kind) as WorkspaceDriveSubfolderKind,
    driveFileId: String(row.drive_file_id),
    originalFilename: String(row.original_filename),
    contentType: String(row.content_type || 'application/octet-stream'),
    sizeBytes: Number(row.size_bytes || 0),
    sha256Checksum: row.sha256_checksum ? String(row.sha256_checksum) : null,
    revision: Number(row.revision || 1),
    sourceCategory: String(row.source_category || 'attachment'),
    isShared: Boolean(row.is_shared),
    createdAt: toIsoOrNull(row.created_at) || new Date().toISOString(),
    updatedAt: toIsoOrNull(row.updated_at) || new Date().toISOString(),
  };
}

function mapCollectionSyncRow(row: Record<string, unknown>): WorkspaceDriveCollectionSyncRecord {
  let previousSnapshots: PreviousSnapshotRef[] = [];
  const rawPrev = row.previous_snapshots_json;
  if (Array.isArray(rawPrev)) {
    previousSnapshots = rawPrev as PreviousSnapshotRef[];
  } else if (typeof rawPrev === 'string') {
    try {
      const parsed = JSON.parse(rawPrev);
      if (Array.isArray(parsed)) previousSnapshots = parsed as PreviousSnapshotRef[];
    } catch {
      previousSnapshots = [];
    }
  }
  return {
    workspaceId: String(row.workspace_id),
    ownerUid: String(row.owner_uid),
    collectionName: String(row.collection_name),
    collectionFolderId: row.collection_folder_id ? String(row.collection_folder_id) : null,
    snapshotsFolderId: row.snapshots_folder_id ? String(row.snapshots_folder_id) : null,
    journalFolderId: row.journal_folder_id ? String(row.journal_folder_id) : null,
    manifestFileId: row.manifest_file_id ? String(row.manifest_file_id) : null,
    schemaFileId: row.schema_file_id ? String(row.schema_file_id) : null,
    latestSnapshotFileId: row.latest_snapshot_file_id ? String(row.latest_snapshot_file_id) : null,
    latestSnapshotFilename: row.latest_snapshot_filename ? String(row.latest_snapshot_filename) : null,
    latestSnapshotVersion: Number(row.latest_snapshot_version || 0),
    latestSnapshotSha256: row.latest_snapshot_sha256 ? String(row.latest_snapshot_sha256) : null,
    latestSnapshotCodec: row.latest_snapshot_codec ? String(row.latest_snapshot_codec) : null,
    latestRecordCount: Number(row.latest_record_count || 0),
    previousSnapshots,
    journalFileId: row.journal_file_id ? String(row.journal_file_id) : null,
    lastSyncedSeq: Number(row.last_synced_seq || 0),
    schemaVersion: Number(row.schema_version || 1),
    syncStatus: String(row.sync_status || 'pending') as WorkspaceDriveCollectionSyncRecord['syncStatus'],
    attemptCount: Number(row.attempt_count || 0),
    nextRetryAt: toIsoOrNull(row.next_retry_at),
    lastError: row.last_error ? String(row.last_error) : null,
    lastVerifiedAt: toIsoOrNull(row.last_verified_at),
    updatedAt: toIsoOrNull(row.updated_at) || new Date().toISOString(),
  };
}

function assertNonEmptyId(value: string, label: string): string {
  const trimmed = String(value || '').trim();
  if (!trimmed) {
    throw new Error(`${label} is required.`);
  }
  return trimmed;
}

export class WorkspaceDriveRepository {
  constructor(private readonly executor: PostgresExecutor) {}

  async withAdvisoryLock<T>(
    lockKey: string,
    fn: () => Promise<T>
  ): Promise<{ acquired: boolean; result?: T }> {
    return this.executor.withAdvisoryLock(lockKey, fn);
  }

  async ensureConnectionRow(workspaceId: string): Promise<void> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    await this.executor.query(
      `INSERT INTO workspace_drive_connections (workspace_id, connection_status)
       VALUES ($1, 'disconnected')
       ON CONFLICT (workspace_id) DO NOTHING`,
      [wsId]
    );
  }

  async getConnection(workspaceId: string): Promise<WorkspaceDriveConnectionRecord | null> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const res = await this.executor.query<Record<string, unknown>>(
      `SELECT * FROM workspace_drive_connections WHERE workspace_id = $1`,
      [wsId]
    );
    return res.rows[0] ? mapConnectionRow(res.rows[0]) : null;
  }

  async upsertConnection(input: {
    workspaceId: string;
    googleAccountId?: string | null;
    rootFolderId?: string | null;
    workspaceRootFolderId?: string | null;
    membersFolderId?: string | null;
    connectionStatus: WorkspaceDriveConnectionStatus;
    encryptedRefreshTokenReference?: string | null;
    connectedByUserId?: string | null;
    lastError?: string | null;
    connectedAt?: Date | string | null;
    verifiedAt?: Date | string | null;
  }): Promise<WorkspaceDriveConnectionRecord> {
    const wsId = assertNonEmptyId(input.workspaceId, 'workspaceId');
    const connectedAtIso = input.connectedAt
      ? input.connectedAt instanceof Date
        ? input.connectedAt.toISOString()
        : input.connectedAt
      : null;
    const verifiedAtIso = input.verifiedAt
      ? input.verifiedAt instanceof Date
        ? input.verifiedAt.toISOString()
        : input.verifiedAt
      : null;

    const res = await this.executor.query<Record<string, unknown>>(
      `INSERT INTO workspace_drive_connections (
        workspace_id,
        google_account_id,
        root_folder_id,
        workspace_root_folder_id,
        members_folder_id,
        connection_status,
        encrypted_refresh_token_reference,
        connected_by_user_id,
        last_error,
        connected_at,
        verified_at,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11::timestamptz, NOW())
      ON CONFLICT (workspace_id) DO UPDATE SET
        google_account_id = COALESCE(EXCLUDED.google_account_id, workspace_drive_connections.google_account_id),
        root_folder_id = COALESCE(EXCLUDED.root_folder_id, workspace_drive_connections.root_folder_id),
        workspace_root_folder_id = COALESCE(EXCLUDED.workspace_root_folder_id, workspace_drive_connections.workspace_root_folder_id),
        members_folder_id = COALESCE(EXCLUDED.members_folder_id, workspace_drive_connections.members_folder_id),
        connection_status = EXCLUDED.connection_status,
        encrypted_refresh_token_reference = COALESCE(
          EXCLUDED.encrypted_refresh_token_reference,
          workspace_drive_connections.encrypted_refresh_token_reference
        ),
        connected_by_user_id = COALESCE(EXCLUDED.connected_by_user_id, workspace_drive_connections.connected_by_user_id),
        last_error = EXCLUDED.last_error,
        connected_at = COALESCE(EXCLUDED.connected_at, workspace_drive_connections.connected_at),
        verified_at = COALESCE(EXCLUDED.verified_at, workspace_drive_connections.verified_at),
        updated_at = NOW()
      RETURNING *`,
      [
        wsId,
        input.googleAccountId ?? null,
        input.rootFolderId ?? null,
        input.workspaceRootFolderId ?? null,
        input.membersFolderId ?? null,
        input.connectionStatus,
        input.encryptedRefreshTokenReference ?? null,
        input.connectedByUserId ?? null,
        input.lastError ?? null,
        connectedAtIso,
        verifiedAtIso,
      ]
    );
    return mapConnectionRow(res.rows[0]);
  }

  async markConnectionStatus(
    workspaceId: string,
    status: WorkspaceDriveConnectionStatus,
    extra?: { lastError?: string | null; connectedByUserId?: string | null }
  ): Promise<WorkspaceDriveConnectionRecord | null> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const res = await this.executor.query<Record<string, unknown>>(
      `INSERT INTO workspace_drive_connections (
         workspace_id,
         connection_status,
         last_error,
         connected_by_user_id,
         updated_at
       ) VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (workspace_id) DO UPDATE SET
         connection_status = EXCLUDED.connection_status,
         last_error = EXCLUDED.last_error,
         connected_by_user_id = COALESCE(EXCLUDED.connected_by_user_id, workspace_drive_connections.connected_by_user_id),
         updated_at = NOW()
       RETURNING *`,
      [wsId, status, extra?.lastError ?? null, extra?.connectedByUserId ?? null]
    );
    return res.rows[0] ? mapConnectionRow(res.rows[0]) : null;
  }

  async getMemberFolder(
    workspaceId: string,
    userId: string
  ): Promise<WorkspaceMemberDriveFolderRecord | null> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const uid = assertNonEmptyId(userId, 'userId');
    const res = await this.executor.query<Record<string, unknown>>(
      `SELECT * FROM workspace_member_drive_folders
       WHERE workspace_id = $1 AND user_id = $2`,
      [wsId, uid]
    );
    return res.rows[0] ? mapMemberRow(res.rows[0]) : null;
  }

  async listMemberFolders(
    workspaceId: string,
    options?: { includeRevoked?: boolean }
  ): Promise<WorkspaceMemberDriveFolderRecord[]> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const includeRevoked = options?.includeRevoked !== false;
    const res = includeRevoked
      ? await this.executor.query<Record<string, unknown>>(
          `SELECT * FROM workspace_member_drive_folders
           WHERE workspace_id = $1
           ORDER BY created_at ASC, user_id ASC`,
          [wsId]
        )
      : await this.executor.query<Record<string, unknown>>(
          `SELECT * FROM workspace_member_drive_folders
           WHERE workspace_id = $1 AND access_status = 'active'
           ORDER BY created_at ASC, user_id ASC`,
          [wsId]
        );
    return res.rows.map(mapMemberRow);
  }

  async listPendingMemberFolders(workspaceId: string): Promise<WorkspaceMemberDriveFolderRecord[]> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const res = await this.executor.query<Record<string, unknown>>(
      `SELECT * FROM workspace_member_drive_folders
       WHERE workspace_id = $1
         AND access_status = 'active'
         AND provision_status IN ('pending_drive_connection', 'pending', 'failed')
       ORDER BY created_at ASC, user_id ASC`,
      [wsId]
    );
    return res.rows.map(mapMemberRow);
  }

  async upsertMemberFolder(input: {
    workspaceId: string;
    userId: string;
    membershipId?: string | null;
    memberRole?: WorkspaceMemberRoleKind;
    memberRootFolderId?: string | null;
    crmFolderId?: string | null;
    otherCollectionsFolderId?: string | null;
    importsFolderId?: string | null;
    attachmentsFolderId?: string | null;
    exportsFolderId?: string | null;
    documentsFolderId?: string | null;
    provisionStatus: WorkspaceMemberProvisionStatus;
    accessStatus?: WorkspaceMemberAccessStatus;
    lastError?: string | null;
    verifiedAt?: Date | string | null;
  }): Promise<WorkspaceMemberDriveFolderRecord> {
    const wsId = assertNonEmptyId(input.workspaceId, 'workspaceId');
    const uid = assertNonEmptyId(input.userId, 'userId');
    const verifiedAtIso = input.verifiedAt
      ? input.verifiedAt instanceof Date
        ? input.verifiedAt.toISOString()
        : input.verifiedAt
      : null;

    return this.executor.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO workspace_drive_connections (workspace_id, connection_status)
         VALUES ($1, 'disconnected')
         ON CONFLICT (workspace_id) DO NOTHING`,
        [wsId]
      );
      const res = await tx.query<Record<string, unknown>>(
        `INSERT INTO workspace_member_drive_folders (
          workspace_id,
          user_id,
          membership_id,
          member_role,
          member_root_folder_id,
          crm_folder_id,
          other_collections_folder_id,
          imports_folder_id,
          attachments_folder_id,
          exports_folder_id,
          documents_folder_id,
          provision_status,
          access_status,
          last_error,
          verified_at,
          updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz, NOW())
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET
          membership_id = COALESCE(EXCLUDED.membership_id, workspace_member_drive_folders.membership_id),
          member_role = COALESCE(EXCLUDED.member_role, workspace_member_drive_folders.member_role),
          member_root_folder_id = COALESCE(
            EXCLUDED.member_root_folder_id,
            workspace_member_drive_folders.member_root_folder_id
          ),
          crm_folder_id = COALESCE(EXCLUDED.crm_folder_id, workspace_member_drive_folders.crm_folder_id),
          other_collections_folder_id = COALESCE(
            EXCLUDED.other_collections_folder_id,
            workspace_member_drive_folders.other_collections_folder_id
          ),
          imports_folder_id = COALESCE(
            EXCLUDED.imports_folder_id,
            workspace_member_drive_folders.imports_folder_id
          ),
          attachments_folder_id = COALESCE(
            EXCLUDED.attachments_folder_id,
            workspace_member_drive_folders.attachments_folder_id
          ),
          exports_folder_id = COALESCE(
            EXCLUDED.exports_folder_id,
            workspace_member_drive_folders.exports_folder_id
          ),
          documents_folder_id = COALESCE(
            EXCLUDED.documents_folder_id,
            workspace_member_drive_folders.documents_folder_id
          ),
          provision_status = EXCLUDED.provision_status,
          access_status = CASE
            WHEN workspace_member_drive_folders.access_status IN ('revoked', 'suspended')
            THEN workspace_member_drive_folders.access_status
            ELSE COALESCE(EXCLUDED.access_status, workspace_member_drive_folders.access_status)
          END,
          last_error = EXCLUDED.last_error,
          verified_at = COALESCE(EXCLUDED.verified_at, workspace_member_drive_folders.verified_at),
          updated_at = NOW()
        RETURNING *`,
        [
          wsId,
          uid,
          input.membershipId ?? null,
          input.memberRole ?? 'company_staff',
          input.memberRootFolderId ?? null,
          input.crmFolderId ?? null,
          input.otherCollectionsFolderId ?? null,
          input.importsFolderId ?? null,
          input.attachmentsFolderId ?? null,
          input.exportsFolderId ?? null,
          input.documentsFolderId ?? null,
          input.provisionStatus,
          input.accessStatus ?? 'active',
          input.lastError ?? null,
          verifiedAtIso,
        ]
      );
      return mapMemberRow(res.rows[0]);
    });
  }

  async setMemberOtherCollectionsFolderId(
    workspaceId: string,
    userId: string,
    otherCollectionsFolderId: string
  ): Promise<WorkspaceMemberDriveFolderRecord | null> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const uid = assertNonEmptyId(userId, 'userId');
    const folderId = assertNonEmptyId(otherCollectionsFolderId, 'otherCollectionsFolderId');
    const res = await this.executor.query<Record<string, unknown>>(
      `UPDATE workspace_member_drive_folders
       SET other_collections_folder_id = $3,
           updated_at = NOW()
       WHERE workspace_id = $1 AND user_id = $2
       RETURNING *`,
      [wsId, uid, folderId]
    );
    return res.rows[0] ? mapMemberRow(res.rows[0]) : null;
  }

  /**
   * Records a pending provisioning intent when a Staff member accepts an invite
   * before Google Drive is connected. Never downgrades an already completed folder.
   */
  async recordPendingMemberFolder(input: {
    workspaceId: string;
    userId: string;
    membershipId?: string | null;
    memberRole?: WorkspaceMemberRoleKind;
  }): Promise<WorkspaceMemberDriveFolderRecord> {
    const wsId = assertNonEmptyId(input.workspaceId, 'workspaceId');
    const uid = assertNonEmptyId(input.userId, 'userId');
    return this.executor.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO workspace_drive_connections (workspace_id, connection_status)
         VALUES ($1, 'disconnected')
         ON CONFLICT (workspace_id) DO NOTHING`,
        [wsId]
      );
      const res = await tx.query<Record<string, unknown>>(
        `INSERT INTO workspace_member_drive_folders (
          workspace_id,
          user_id,
          membership_id,
          member_role,
          provision_status,
          access_status,
          updated_at
        ) VALUES ($1, $2, $3, $4, 'pending_drive_connection', 'active', NOW())
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET
          membership_id = COALESCE(EXCLUDED.membership_id, workspace_member_drive_folders.membership_id),
          provision_status = CASE
            WHEN workspace_member_drive_folders.access_status IN ('revoked', 'suspended')
            THEN workspace_member_drive_folders.provision_status
            WHEN workspace_member_drive_folders.provision_status = 'completed'
              AND workspace_member_drive_folders.member_root_folder_id IS NOT NULL
            THEN 'completed'
            ELSE 'pending_drive_connection'
          END,
          updated_at = NOW()
        RETURNING *`,
        [wsId, uid, input.membershipId ?? null, input.memberRole ?? 'company_staff']
      );
      return mapMemberRow(res.rows[0]);
    });
  }

  /**
   * Immediately suspends a member's Drive access in PostgreSQL while
   * preserving ALL canonical Google Drive folder IDs intact.
   */
  async suspendMemberAccess(
    workspaceId: string,
    userId: string
  ): Promise<WorkspaceMemberDriveFolderRecord | null> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const uid = assertNonEmptyId(userId, 'userId');
    const res = await this.executor.query<Record<string, unknown>>(
      `UPDATE workspace_member_drive_folders
       SET access_status = CASE
             WHEN access_status = 'revoked' THEN 'revoked'
             ELSE 'suspended'
           END,
           revoked_at = COALESCE(revoked_at, NOW()),
           updated_at = NOW()
       WHERE workspace_id = $1 AND user_id = $2
       RETURNING *`,
      [wsId, uid]
    );
    return res.rows[0] ? mapMemberRow(res.rows[0]) : null;
  }

  /**
   * Immediately revokes a departing member's access in PostgreSQL while
   * preserving ALL canonical Google Drive folder IDs intact.
   */
  async revokeMemberAccess(
    workspaceId: string,
    userId: string
  ): Promise<WorkspaceMemberDriveFolderRecord | null> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const uid = assertNonEmptyId(userId, 'userId');
    const res = await this.executor.query<Record<string, unknown>>(
      `UPDATE workspace_member_drive_folders
       SET access_status = 'revoked',
           revoked_at = NOW(),
           updated_at = NOW()
       WHERE workspace_id = $1 AND user_id = $2
       RETURNING *`,
      [wsId, uid]
    );
    return res.rows[0] ? mapMemberRow(res.rows[0]) : null;
  }

  /**
   * Explicit authorized reactivation ONLY — never called automatically by provisioning or invite retries.
   */
  async reactivateMemberAccess(
    workspaceId: string,
    userId: string
  ): Promise<WorkspaceMemberDriveFolderRecord | null> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const uid = assertNonEmptyId(userId, 'userId');
    const res = await this.executor.query<Record<string, unknown>>(
      `UPDATE workspace_member_drive_folders
       SET access_status = 'active',
           revoked_at = NULL,
           updated_at = NOW()
       WHERE workspace_id = $1 AND user_id = $2
       RETURNING *`,
      [wsId, uid]
    );
    return res.rows[0] ? mapMemberRow(res.rows[0]) : null;
  }

  async getSharedFolders(workspaceId: string): Promise<WorkspaceSharedDriveFoldersRecord | null> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const res = await this.executor.query<Record<string, unknown>>(
      `SELECT * FROM workspace_shared_drive_folders WHERE workspace_id = $1`,
      [wsId]
    );
    return res.rows[0] ? mapSharedRow(res.rows[0]) : null;
  }

  async upsertSharedFolders(input: {
    workspaceId: string;
    sharedRootFolderId: string;
    sharedFilesFolderId: string;
    sharedDocumentsFolderId: string;
    verifiedAt?: Date | string | null;
  }): Promise<WorkspaceSharedDriveFoldersRecord> {
    const wsId = assertNonEmptyId(input.workspaceId, 'workspaceId');
    const verifiedAtIso = input.verifiedAt
      ? input.verifiedAt instanceof Date
        ? input.verifiedAt.toISOString()
        : input.verifiedAt
      : new Date().toISOString();

    return this.executor.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO workspace_drive_connections (workspace_id, connection_status)
         VALUES ($1, 'disconnected')
         ON CONFLICT (workspace_id) DO NOTHING`,
        [wsId]
      );
      const res = await tx.query<Record<string, unknown>>(
        `INSERT INTO workspace_shared_drive_folders (
          workspace_id,
          shared_root_folder_id,
          shared_files_folder_id,
          shared_documents_folder_id,
          verified_at,
          updated_at
        ) VALUES ($1, $2, $3, $4, $5::timestamptz, NOW())
        ON CONFLICT (workspace_id) DO UPDATE SET
          shared_root_folder_id = EXCLUDED.shared_root_folder_id,
          shared_files_folder_id = EXCLUDED.shared_files_folder_id,
          shared_documents_folder_id = EXCLUDED.shared_documents_folder_id,
          verified_at = EXCLUDED.verified_at,
          updated_at = NOW()
        RETURNING *`,
        [
          wsId,
          input.sharedRootFolderId,
          input.sharedFilesFolderId,
          input.sharedDocumentsFolderId,
          verifiedAtIso,
        ]
      );
      return mapSharedRow(res.rows[0]);
    });
  }

  async registerDriveFile(input: {
    workspaceId: string;
    ownerUid: string;
    memberFolderId?: string | null;
    parentFolderId: string;
    subfolderKind: WorkspaceDriveSubfolderKind;
    driveFileId: string;
    originalFilename: string;
    contentType: string;
    sizeBytes: number;
    sha256Checksum?: string | null;
    revision?: number;
    sourceCategory?: string;
    isShared?: boolean;
  }): Promise<WorkspaceDriveFileRecord> {
    const wsId = assertNonEmptyId(input.workspaceId, 'workspaceId');
    const ownerUid = assertNonEmptyId(input.ownerUid, 'ownerUid');
    const parentFolderId = assertNonEmptyId(input.parentFolderId, 'parentFolderId');
    const driveFileId = assertNonEmptyId(input.driveFileId, 'driveFileId');

    const res = await this.executor.query<Record<string, unknown>>(
      `INSERT INTO workspace_drive_files (
        workspace_id,
        owner_uid,
        member_folder_id,
        parent_folder_id,
        subfolder_kind,
        drive_file_id,
        original_filename,
        content_type,
        size_bytes,
        sha256_checksum,
        revision,
        source_category,
        is_shared,
        updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())
      ON CONFLICT (workspace_id, drive_file_id) DO UPDATE SET
        parent_folder_id = EXCLUDED.parent_folder_id,
        subfolder_kind = EXCLUDED.subfolder_kind,
        original_filename = EXCLUDED.original_filename,
        content_type = EXCLUDED.content_type,
        size_bytes = EXCLUDED.size_bytes,
        sha256_checksum = COALESCE(EXCLUDED.sha256_checksum, workspace_drive_files.sha256_checksum),
        revision = EXCLUDED.revision,
        source_category = EXCLUDED.source_category,
        is_shared = EXCLUDED.is_shared,
        updated_at = NOW()
      RETURNING *`,
      [
        wsId,
        ownerUid,
        input.memberFolderId ?? null,
        parentFolderId,
        input.subfolderKind,
        driveFileId,
        input.originalFilename,
        input.contentType || 'application/octet-stream',
        Math.max(0, Math.floor(Number(input.sizeBytes) || 0)),
        input.sha256Checksum ?? null,
        Math.max(1, Math.floor(Number(input.revision) || 1)),
        input.sourceCategory || 'attachment',
        Boolean(input.isShared),
      ]
    );
    return mapFileRow(res.rows[0]);
  }

  async getDriveFileById(
    workspaceId: string,
    driveFileId: string
  ): Promise<WorkspaceDriveFileRecord | null> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const fid = assertNonEmptyId(driveFileId, 'driveFileId');
    const res = await this.executor.query<Record<string, unknown>>(
      `SELECT * FROM workspace_drive_files
       WHERE workspace_id = $1 AND drive_file_id = $2`,
      [wsId, fid]
    );
    return res.rows[0] ? mapFileRow(res.rows[0]) : null;
  }

  async findMatchingDriveFile(input: {
    workspaceId: string;
    ownerUid: string;
    parentFolderId: string;
    originalFilename: string;
    sha256Checksum: string;
  }): Promise<WorkspaceDriveFileRecord | null> {
    const wsId = assertNonEmptyId(input.workspaceId, 'workspaceId');
    const ownerUid = assertNonEmptyId(input.ownerUid, 'ownerUid');
    const parentFolderId = assertNonEmptyId(input.parentFolderId, 'parentFolderId');
    const filename = assertNonEmptyId(input.originalFilename, 'originalFilename');
    const checksum = assertNonEmptyId(input.sha256Checksum, 'sha256Checksum');

    const res = await this.executor.query<Record<string, unknown>>(
      `SELECT * FROM workspace_drive_files
       WHERE workspace_id = $1 AND owner_uid = $2 AND parent_folder_id = $3
         AND original_filename = $4 AND sha256_checksum = $5
       ORDER BY created_at DESC
       LIMIT 1`,
      [wsId, ownerUid, parentFolderId, filename, checksum]
    );
    return res.rows[0] ? mapFileRow(res.rows[0]) : null;
  }

  async updateDriveFileMetadata(input: {
    workspaceId: string;
    driveFileId: string;
    ownerUid?: string;
    originalFilename?: string;
    sourceCategory?: string;
  }): Promise<WorkspaceDriveFileRecord | null> {
    const wsId = assertNonEmptyId(input.workspaceId, 'workspaceId');
    const fid = assertNonEmptyId(input.driveFileId, 'driveFileId');

    const updates: string[] = ['updated_at = NOW()'];
    const values: unknown[] = [wsId, fid];
    let paramIndex = 3;

    if (input.ownerUid) {
      updates.push(`owner_uid = $${paramIndex++}`);
      values.push(input.ownerUid.trim());
    }
    if (input.originalFilename) {
      updates.push(`original_filename = $${paramIndex++}`);
      values.push(input.originalFilename.trim());
    }
    if (input.sourceCategory) {
      updates.push(`source_category = $${paramIndex++}`);
      values.push(input.sourceCategory.trim());
    }

    const res = await this.executor.query<Record<string, unknown>>(
      `UPDATE workspace_drive_files
       SET ${updates.join(', ')}
       WHERE workspace_id = $1 AND drive_file_id = $2
       RETURNING *`,
      values
    );
    return res.rows[0] ? mapFileRow(res.rows[0]) : null;
  }

  async listDriveFilesForMember(
    workspaceId: string,
    ownerUid: string,
    subfolderKind?: WorkspaceDriveSubfolderKind
  ): Promise<WorkspaceDriveFileRecord[]> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const uid = assertNonEmptyId(ownerUid, 'ownerUid');
    const res = subfolderKind
      ? await this.executor.query<Record<string, unknown>>(
          `SELECT * FROM workspace_drive_files
           WHERE workspace_id = $1 AND owner_uid = $2 AND subfolder_kind = $3
           ORDER BY created_at DESC`,
          [wsId, uid, subfolderKind]
        )
      : await this.executor.query<Record<string, unknown>>(
          `SELECT * FROM workspace_drive_files
           WHERE workspace_id = $1 AND owner_uid = $2
           ORDER BY created_at DESC`,
          [wsId, uid]
        );
    return res.rows.map(mapFileRow);
  }

  async listDriveFilesForWorkspace(
    workspaceId: string,
    subfolderKind?: WorkspaceDriveSubfolderKind
  ): Promise<WorkspaceDriveFileRecord[]> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const res = subfolderKind
      ? await this.executor.query<Record<string, unknown>>(
          `SELECT * FROM workspace_drive_files
           WHERE workspace_id = $1 AND subfolder_kind = $2
           ORDER BY created_at DESC`,
          [wsId, subfolderKind]
        )
      : await this.executor.query<Record<string, unknown>>(
          `SELECT * FROM workspace_drive_files
           WHERE workspace_id = $1
           ORDER BY created_at DESC`,
          [wsId]
        );
    return res.rows.map(mapFileRow);
  }

  async deleteDriveFileMapping(workspaceId: string, driveFileId: string): Promise<boolean> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const fid = assertNonEmptyId(driveFileId, 'driveFileId');
    const res = await this.executor.query(
      `DELETE FROM workspace_drive_files WHERE workspace_id = $1 AND drive_file_id = $2`,
      [wsId, fid]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async getWorkspaceFolderSnapshot(workspaceId: string): Promise<{
    connection: WorkspaceDriveConnectionRecord | null;
    sharedFolders: WorkspaceSharedDriveFoldersRecord | null;
    memberFolders: WorkspaceMemberDriveFolderRecord[];
  }> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const [connection, sharedFolders, memberFolders] = await Promise.all([
      this.getConnection(wsId),
      this.getSharedFolders(wsId),
      this.listMemberFolders(wsId, { includeRevoked: true }),
    ]);
    return { connection, sharedFolders, memberFolders };
  }

  async getCollectionSync(
    workspaceId: string,
    ownerUid: string,
    collectionName: string
  ): Promise<WorkspaceDriveCollectionSyncRecord | null> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const uid = assertNonEmptyId(ownerUid, 'ownerUid');
    const col = assertNonEmptyId(collectionName, 'collectionName');
    const res = await this.executor.query<Record<string, unknown>>(
      `SELECT * FROM workspace_drive_collection_sync
       WHERE workspace_id = $1 AND owner_uid = $2 AND collection_name = $3`,
      [wsId, uid, col]
    );
    return res.rows[0] ? mapCollectionSyncRow(res.rows[0]) : null;
  }

  async listCollectionSyncsForWorkspace(
    workspaceId: string,
    ownerUid?: string
  ): Promise<WorkspaceDriveCollectionSyncRecord[]> {
    const wsId = assertNonEmptyId(workspaceId, 'workspaceId');
    const res = ownerUid
      ? await this.executor.query<Record<string, unknown>>(
          `SELECT * FROM workspace_drive_collection_sync
           WHERE workspace_id = $1 AND owner_uid = $2
           ORDER BY collection_name ASC`,
          [wsId, assertNonEmptyId(ownerUid, 'ownerUid')]
        )
      : await this.executor.query<Record<string, unknown>>(
          `SELECT * FROM workspace_drive_collection_sync
           WHERE workspace_id = $1
           ORDER BY owner_uid ASC, collection_name ASC`,
          [wsId]
        );
    return res.rows.map(mapCollectionSyncRow);
  }

  async upsertCollectionSync(input: {
    workspaceId: string;
    ownerUid: string;
    collectionName: string;
    collectionFolderId?: string | null;
    snapshotsFolderId?: string | null;
    journalFolderId?: string | null;
    manifestFileId?: string | null;
    schemaFileId?: string | null;
    latestSnapshotFileId?: string | null;
    latestSnapshotFilename?: string | null;
    latestSnapshotVersion?: number;
    latestSnapshotSha256?: string | null;
    latestSnapshotCodec?: string | null;
    latestRecordCount?: number;
    previousSnapshots?: PreviousSnapshotRef[];
    journalFileId?: string | null;
    lastSyncedSeq?: number;
    schemaVersion?: number;
    syncStatus: WorkspaceDriveCollectionSyncRecord['syncStatus'];
    attemptCount?: number;
    nextRetryAt?: Date | string | null;
    lastError?: string | null;
    lastVerifiedAt?: Date | string | null;
  }): Promise<WorkspaceDriveCollectionSyncRecord> {
    const wsId = assertNonEmptyId(input.workspaceId, 'workspaceId');
    const uid = assertNonEmptyId(input.ownerUid, 'ownerUid');
    const col = assertNonEmptyId(input.collectionName, 'collectionName');
    const nextRetryIso = input.nextRetryAt
      ? input.nextRetryAt instanceof Date
        ? input.nextRetryAt.toISOString()
        : input.nextRetryAt
      : null;
    const verifiedIso = input.lastVerifiedAt
      ? input.lastVerifiedAt instanceof Date
        ? input.lastVerifiedAt.toISOString()
        : input.lastVerifiedAt
      : null;

    const res = await this.executor.query<Record<string, unknown>>(
      `INSERT INTO workspace_drive_collection_sync (
        workspace_id,
        owner_uid,
        collection_name,
        collection_folder_id,
        snapshots_folder_id,
        journal_folder_id,
        manifest_file_id,
        schema_file_id,
        latest_snapshot_file_id,
        latest_snapshot_filename,
        latest_snapshot_version,
        latest_snapshot_sha256,
        latest_snapshot_codec,
        latest_record_count,
        previous_snapshots_json,
        journal_file_id,
        last_synced_seq,
        schema_version,
        sync_status,
        attempt_count,
        next_retry_at,
        last_error,
        last_verified_at,
        updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
        $11, $12, $13, $14, $15::jsonb, $16, $17, $18, $19, $20,
        $21::timestamptz, $22, $23::timestamptz, NOW()
      )
      ON CONFLICT (workspace_id, owner_uid, collection_name) DO UPDATE SET
        collection_folder_id = COALESCE(EXCLUDED.collection_folder_id, workspace_drive_collection_sync.collection_folder_id),
        snapshots_folder_id = COALESCE(EXCLUDED.snapshots_folder_id, workspace_drive_collection_sync.snapshots_folder_id),
        journal_folder_id = COALESCE(EXCLUDED.journal_folder_id, workspace_drive_collection_sync.journal_folder_id),
        manifest_file_id = COALESCE(EXCLUDED.manifest_file_id, workspace_drive_collection_sync.manifest_file_id),
        schema_file_id = COALESCE(EXCLUDED.schema_file_id, workspace_drive_collection_sync.schema_file_id),
        latest_snapshot_file_id = COALESCE(EXCLUDED.latest_snapshot_file_id, workspace_drive_collection_sync.latest_snapshot_file_id),
        latest_snapshot_filename = COALESCE(EXCLUDED.latest_snapshot_filename, workspace_drive_collection_sync.latest_snapshot_filename),
        latest_snapshot_version = GREATEST(workspace_drive_collection_sync.latest_snapshot_version, EXCLUDED.latest_snapshot_version),
        latest_snapshot_sha256 = COALESCE(EXCLUDED.latest_snapshot_sha256, workspace_drive_collection_sync.latest_snapshot_sha256),
        latest_snapshot_codec = COALESCE(EXCLUDED.latest_snapshot_codec, workspace_drive_collection_sync.latest_snapshot_codec),
        latest_record_count = CASE
          WHEN EXCLUDED.sync_status = 'synced' THEN EXCLUDED.latest_record_count
          ELSE workspace_drive_collection_sync.latest_record_count
        END,
        previous_snapshots_json = CASE
          WHEN EXCLUDED.previous_snapshots_json::text = '[]' AND workspace_drive_collection_sync.previous_snapshots_json::text <> '[]'
          THEN workspace_drive_collection_sync.previous_snapshots_json
          ELSE EXCLUDED.previous_snapshots_json
        END,
        journal_file_id = COALESCE(EXCLUDED.journal_file_id, workspace_drive_collection_sync.journal_file_id),
        last_synced_seq = GREATEST(workspace_drive_collection_sync.last_synced_seq, EXCLUDED.last_synced_seq),
        schema_version = GREATEST(workspace_drive_collection_sync.schema_version, EXCLUDED.schema_version),
        sync_status = EXCLUDED.sync_status,
        attempt_count = EXCLUDED.attempt_count,
        next_retry_at = EXCLUDED.next_retry_at,
        last_error = EXCLUDED.last_error,
        last_verified_at = COALESCE(EXCLUDED.last_verified_at, workspace_drive_collection_sync.last_verified_at),
        updated_at = NOW()
      RETURNING *`,
      [
        wsId,
        uid,
        col,
        input.collectionFolderId ?? null,
        input.snapshotsFolderId ?? null,
        input.journalFolderId ?? null,
        input.manifestFileId ?? null,
        input.schemaFileId ?? null,
        input.latestSnapshotFileId ?? null,
        input.latestSnapshotFilename ?? null,
        input.latestSnapshotVersion ?? 0,
        input.latestSnapshotSha256 ?? null,
        input.latestSnapshotCodec ?? null,
        input.latestRecordCount ?? 0,
        JSON.stringify(input.previousSnapshots ?? []),
        input.journalFileId ?? null,
        input.lastSyncedSeq ?? 0,
        input.schemaVersion ?? 1,
        input.syncStatus,
        input.attemptCount ?? 0,
        nextRetryIso,
        input.lastError ?? null,
        verifiedIso,
      ]
    );
    return mapCollectionSyncRow(res.rows[0]);
  }
}
