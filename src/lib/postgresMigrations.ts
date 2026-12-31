import type { PostgresExecutor } from './postgresPool.ts';

export interface PostgresMigrationDefinition {
  version: number;
  name: string;
  statements: readonly string[];
}

export const POSTGRES_SYNC_MIGRATIONS: readonly PostgresMigrationDefinition[] = [
  {
    version: 1,
    name: '001_initial_sync_hub',
    statements: [
      `CREATE TABLE IF NOT EXISTS sync_workspace_state (
        workspace_id TEXT PRIMARY KEY,
        next_seq_no BIGINT NOT NULL DEFAULT 1,
        last_accepted_seq_no BIGINT NOT NULL DEFAULT 0,
        last_accepted_change_at TIMESTAMPTZ,
        archive_due_at TIMESTAMPTZ,
        archival_status TEXT NOT NULL DEFAULT 'idle',
        active_archive_id TEXT,
        active_archive_watermark BIGINT,
        last_verified_archive_id TEXT,
        last_verified_manifest_version INTEGER NOT NULL DEFAULT 0,
        last_verified_seq_watermark BIGINT NOT NULL DEFAULT 0,
        last_verified_drive_provider TEXT,
        last_verified_drive_path TEXT,
        last_verified_manifest_sha256 TEXT,
        last_verified_at TIMESTAMPTZ,
        schema_version INTEGER NOT NULL DEFAULT 2,
        last_error TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_ws_archive_due
        ON sync_workspace_state (archive_due_at, archival_status)`,
      `CREATE TABLE IF NOT EXISTS sync_operations (
        id BIGSERIAL PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        seq_no BIGINT NOT NULL,
        actor_uid TEXT NOT NULL,
        actor_name TEXT NOT NULL DEFAULT '',
        module TEXT NOT NULL,
        record_id TEXT NOT NULL,
        op_type TEXT NOT NULL,
        base_revision INTEGER NOT NULL DEFAULT 0,
        resulting_revision INTEGER NOT NULL DEFAULT 1,
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        changed_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        schema_version INTEGER NOT NULL DEFAULT 2,
        client_created_at TIMESTAMPTZ NOT NULL,
        server_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        idempotency_key TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'accepted',
        archive_id TEXT,
        drive_verified_at TIMESTAMPTZ,
        CONSTRAINT uq_sync_ops_workspace_op UNIQUE (workspace_id, operation_id),
        CONSTRAINT uq_sync_ops_workspace_seq UNIQUE (workspace_id, seq_no),
        CONSTRAINT uq_sync_ops_workspace_idem UNIQUE (workspace_id, idempotency_key)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_ops_ws_seq
        ON sync_operations (workspace_id, seq_no ASC)`,
      `CREATE INDEX IF NOT EXISTS idx_sync_ops_ws_status
        ON sync_operations (workspace_id, status, seq_no ASC)`,
      `CREATE TABLE IF NOT EXISTS sync_records (
        workspace_id TEXT NOT NULL,
        module TEXT NOT NULL,
        record_id TEXT NOT NULL,
        current_revision INTEGER NOT NULL DEFAULT 1,
        owner_uid TEXT,
        data_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        field_revisions_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
        deleted_at TIMESTAMPTZ,
        last_seq_no BIGINT NOT NULL,
        last_operation_id TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (workspace_id, module, record_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_records_ws_seq
        ON sync_records (workspace_id, last_seq_no ASC)`,
      `CREATE TABLE IF NOT EXISTS sync_conflicts (
        conflict_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        module TEXT NOT NULL,
        record_id TEXT NOT NULL,
        conflict_type TEXT NOT NULL,
        base_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        local_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        remote_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        conflicting_fields_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        local_op_id TEXT NOT NULL,
        remote_op_id TEXT NOT NULL,
        local_actor_uid TEXT NOT NULL,
        remote_actor_uid TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        resolution_json JSONB,
        resolved_by_uid TEXT,
        resolved_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_conflicts_ws_status
        ON sync_conflicts (workspace_id, status, created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS sync_archives (
        archive_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        manifest_version INTEGER NOT NULL,
        watermark_seq BIGINT NOT NULL,
        op_count INTEGER NOT NULL DEFAULT 0,
        record_count INTEGER NOT NULL DEFAULT 0,
        tombstone_count INTEGER NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 2,
        manifest_sha256 TEXT,
        checksums_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        drive_files_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        status TEXT NOT NULL DEFAULT 'building',
        attempt_count INTEGER NOT NULL DEFAULT 1,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        verified_at TIMESTAMPTZ,
        cleaned_at TIMESTAMPTZ
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_archives_ws_ver
        ON sync_archives (workspace_id, manifest_version DESC)`,
      `CREATE TABLE IF NOT EXISTS sync_consumer_cursors (
        workspace_id TEXT NOT NULL,
        consumer_id TEXT NOT NULL,
        user_uid TEXT NOT NULL,
        last_acked_seq BIGINT NOT NULL DEFAULT 0,
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (workspace_id, consumer_id)
      )`,
      `CREATE TABLE IF NOT EXISTS sync_sse_tickets (
        ticket_hash TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        user_uid TEXT NOT NULL,
        role TEXT NOT NULL,
        is_master BOOLEAN NOT NULL DEFAULT FALSE,
        expires_at TIMESTAMPTZ NOT NULL,
        consumed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sync_sse_tickets_exp
        ON sync_sse_tickets (expires_at)`,
    ],
  },
  {
    version: 2,
    name: '002_incremental_dirty_age_and_stage',
    statements: [
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS dirty_since_at TIMESTAMPTZ`,
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS verified_sync_count INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS last_full_snapshot_version INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS last_full_snapshot_at TIMESTAMPTZ`,
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS last_module_checksums_json JSONB NOT NULL DEFAULT '{}'::jsonb`,
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS current_sync_stage TEXT`,
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS current_sync_op_id TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_sync_ws_dirty_since
        ON sync_workspace_state (dirty_since_at, archival_status)`,
    ],
  },
  {
    version: 3,
    name: '003_migrate_ops_and_scheduler_to_postgres',
    statements: [
      `CREATE TABLE IF NOT EXISTS feedback_reports (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'under_review',
        admin_read BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb
      )`,
      `CREATE INDEX IF NOT EXISTS idx_feedback_reports_user_created
        ON feedback_reports (user_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_feedback_reports_ws
        ON feedback_reports (workspace_id)`,
      `CREATE INDEX IF NOT EXISTS idx_feedback_reports_created
        ON feedback_reports (created_at DESC)`,
      `CREATE TABLE IF NOT EXISTS tally_support_receipts (
        dedup_key TEXT PRIMARY KEY,
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_tally_support_receipts_received
        ON tally_support_receipts (received_at DESC)`,
      `CREATE TABLE IF NOT EXISTS tally_runtime_config (
        config_key TEXT PRIMARY KEY,
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS system_announcements (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_system_announcements_active_updated
        ON system_announcements (active, updated_at DESC)`,
      `CREATE TABLE IF NOT EXISTS scheduler_links (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        public_token TEXT NOT NULL UNIQUE,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb
      )`,
      `CREATE INDEX IF NOT EXISTS idx_scheduler_links_ws_updated
        ON scheduler_links (workspace_id, updated_at DESC)`,
      `CREATE TABLE IF NOT EXISTS scheduler_bookings (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        booking_link_id TEXT NOT NULL,
        manage_token_hash TEXT UNIQUE,
        idempotency_composite TEXT UNIQUE,
        start_iso TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb
      )`,
      `CREATE INDEX IF NOT EXISTS idx_scheduler_bookings_ws_start
        ON scheduler_bookings (workspace_id, start_iso ASC)`,
      `CREATE TABLE IF NOT EXISTS scheduler_sync_spool (
        workspace_id TEXT NOT NULL,
        booking_id TEXT NOT NULL,
        payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (workspace_id, booking_id)
      )`,
      `CREATE TABLE IF NOT EXISTS calendar_oauth_tokens (
        workspace_id TEXT NOT NULL,
        storage_key TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'google-calendar',
        envelope_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (workspace_id, storage_key)
      )`,
    ],
  },
  {
    version: 4,
    name: '004_workspace_drive_folder_registry',
    statements: [
      `CREATE TABLE IF NOT EXISTS workspace_drive_connections (
        workspace_id TEXT PRIMARY KEY,
        google_account_id TEXT,
        root_folder_id TEXT,
        workspace_root_folder_id TEXT,
        members_folder_id TEXT,
        connection_status TEXT NOT NULL DEFAULT 'disconnected',
        encrypted_refresh_token_reference TEXT,
        connected_by_user_id TEXT,
        last_error TEXT,
        connected_at TIMESTAMPTZ,
        verified_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_ws_drive_connections_status
        ON workspace_drive_connections (connection_status)`,
      `CREATE TABLE IF NOT EXISTS workspace_member_drive_folders (
        id BIGSERIAL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspace_drive_connections(workspace_id) ON DELETE RESTRICT,
        user_id TEXT NOT NULL,
        membership_id TEXT,
        member_role TEXT NOT NULL DEFAULT 'company_staff',
        member_root_folder_id TEXT,
        crm_folder_id TEXT,
        imports_folder_id TEXT,
        attachments_folder_id TEXT,
        exports_folder_id TEXT,
        documents_folder_id TEXT,
        provision_status TEXT NOT NULL DEFAULT 'pending_drive_connection',
        access_status TEXT NOT NULL DEFAULT 'active',
        last_error TEXT,
        verified_at TIMESTAMPTZ,
        revoked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_workspace_member_drive_folders_ws_user UNIQUE (workspace_id, user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_ws_member_drive_folders_ws_status
        ON workspace_member_drive_folders (workspace_id, provision_status)`,
      `CREATE INDEX IF NOT EXISTS idx_ws_member_drive_folders_user
        ON workspace_member_drive_folders (user_id)`,
      `CREATE INDEX IF NOT EXISTS idx_ws_member_drive_folders_root_id
        ON workspace_member_drive_folders (member_root_folder_id)`,
      `CREATE TABLE IF NOT EXISTS workspace_shared_drive_folders (
        workspace_id TEXT PRIMARY KEY REFERENCES workspace_drive_connections(workspace_id) ON DELETE RESTRICT,
        shared_root_folder_id TEXT,
        shared_files_folder_id TEXT,
        shared_documents_folder_id TEXT,
        verified_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS workspace_drive_files (
        id BIGSERIAL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspace_drive_connections(workspace_id) ON DELETE RESTRICT,
        owner_uid TEXT NOT NULL,
        member_folder_id TEXT,
        parent_folder_id TEXT NOT NULL,
        subfolder_kind TEXT NOT NULL,
        drive_file_id TEXT NOT NULL,
        original_filename TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
        size_bytes BIGINT NOT NULL DEFAULT 0,
        sha256_checksum TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        source_category TEXT NOT NULL DEFAULT 'attachment',
        is_shared BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_workspace_drive_files_ws_file UNIQUE (workspace_id, drive_file_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_ws_drive_files_ws_owner_kind
        ON workspace_drive_files (workspace_id, owner_uid, subfolder_kind)`,
      `CREATE INDEX IF NOT EXISTS idx_ws_drive_files_ws_parent
        ON workspace_drive_files (workspace_id, parent_folder_id)`,
    ],
  },
  {
    version: 5,
    name: '005_oauth_pending_states',
    statements: [
      `CREATE TABLE IF NOT EXISTS oauth_pending_states (
        state_hash TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        uid TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        opener_origin TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        consumed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE INDEX IF NOT EXISTS idx_oauth_pending_states_exp
        ON oauth_pending_states (expires_at)`,
    ],
  },
  {
    version: 6,
    name: '006_stage2_drive_sync_outbox',
    statements: [
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS drive_sync_status TEXT NOT NULL DEFAULT 'idle'`,
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS drive_sync_attempts INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS drive_next_retry_at TIMESTAMPTZ`,
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS drive_last_error TEXT`,
      `ALTER TABLE sync_workspace_state
        ADD COLUMN IF NOT EXISTS drive_last_synced_seq BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE sync_operations
        ADD COLUMN IF NOT EXISTS drive_sync_status TEXT NOT NULL DEFAULT 'pending'`,
      `ALTER TABLE sync_operations
        ADD COLUMN IF NOT EXISTS drive_sync_attempts INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE sync_operations
        ADD COLUMN IF NOT EXISTS drive_next_retry_at TIMESTAMPTZ`,
      `ALTER TABLE sync_operations
        ADD COLUMN IF NOT EXISTS drive_last_error TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_sync_ops_drive_pending
        ON sync_operations (workspace_id, drive_sync_status, seq_no ASC)`,
      `CREATE TABLE IF NOT EXISTS workspace_drive_collection_sync (
        workspace_id TEXT NOT NULL REFERENCES workspace_drive_connections(workspace_id) ON DELETE RESTRICT,
        owner_uid TEXT NOT NULL,
        collection_name TEXT NOT NULL,
        collection_folder_id TEXT,
        snapshots_folder_id TEXT,
        journal_folder_id TEXT,
        manifest_file_id TEXT,
        schema_file_id TEXT,
        latest_snapshot_file_id TEXT,
        latest_snapshot_filename TEXT,
        latest_snapshot_version INTEGER NOT NULL DEFAULT 0,
        latest_snapshot_sha256 TEXT,
        latest_snapshot_codec TEXT,
        latest_record_count INTEGER NOT NULL DEFAULT 0,
        previous_snapshots_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        journal_file_id TEXT,
        last_synced_seq BIGINT NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 1,
        sync_status TEXT NOT NULL DEFAULT 'pending',
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_retry_at TIMESTAMPTZ,
        last_error TEXT,
        last_verified_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (workspace_id, owner_uid, collection_name)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_ws_drive_col_sync_status
        ON workspace_drive_collection_sync (workspace_id, sync_status)`,
    ],
  },
  {
    version: 7,
    name: '007_stage2_sync_leases_and_other_folders',
    statements: [
      `ALTER TABLE sync_operations
        ADD COLUMN IF NOT EXISTS drive_sync_started_at TIMESTAMPTZ`,
      `ALTER TABLE sync_operations
        ADD COLUMN IF NOT EXISTS drive_sync_lease_expires_at TIMESTAMPTZ`,
      `ALTER TABLE sync_operations
        ADD COLUMN IF NOT EXISTS drive_sync_lease_owner TEXT`,
      `CREATE INDEX IF NOT EXISTS idx_sync_ops_drive_lease
        ON sync_operations (workspace_id, drive_sync_status, drive_sync_lease_expires_at)`,
      `ALTER TABLE workspace_member_drive_folders
        ADD COLUMN IF NOT EXISTS other_collections_folder_id TEXT`,
    ],
  },
  {
    version: 8,
    name: '008_drive_pull_audits',
    statements: [
      `CREATE TABLE IF NOT EXISTS drive_pull_audits (
        pull_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        actor_uid TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        apply_mode TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        collections_checked INTEGER NOT NULL DEFAULT 0,
        restored_count INTEGER NOT NULL DEFAULT 0,
        skipped_identical_count INTEGER NOT NULL DEFAULT 0,
        preserved_pg_count INTEGER NOT NULL DEFAULT 0,
        conflict_count INTEGER NOT NULL DEFAULT 0,
        tombstones_preserved_count INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        stage1_fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
        details_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        error_message TEXT,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMPTZ
      )`,
      `CREATE INDEX IF NOT EXISTS idx_drive_pull_audits_ws_started
        ON drive_pull_audits (workspace_id, started_at DESC)`,
    ],
  },
];

export async function runPostgresSyncMigrations(
  executor: PostgresExecutor
): Promise<{ appliedVersions: number[]; currentVersion: number }> {
  await executor.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const appliedRes = await executor.query<{ version: number }>(
    'SELECT version FROM schema_migrations ORDER BY version ASC'
  );
  const alreadyApplied = new Set(appliedRes.rows.map((r) => Number(r.version)));
  const newlyApplied: number[] = [];

  for (const migration of POSTGRES_SYNC_MIGRATIONS) {
    if (alreadyApplied.has(migration.version)) {
      continue;
    }
    await executor.transaction(async (tx) => {
      const checkAgain = await tx.query<{ version: number }>(
        'SELECT version FROM schema_migrations WHERE version = $1',
        [migration.version]
      );
      if (checkAgain.rows.length > 0) {
        return;
      }
      for (const stmt of migration.statements) {
        await tx.query(stmt);
      }
      await tx.query(
        'INSERT INTO schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING',
        [migration.version, migration.name]
      );
      newlyApplied.push(migration.version);
    });
  }

  const latestVersion = POSTGRES_SYNC_MIGRATIONS.reduce(
    (max, item) => Math.max(max, item.version),
    0
  );
  return {
    appliedVersions: newlyApplied,
    currentVersion: latestVersion,
  };
}

export const REQUIRED_SYNC_TABLES = [
  'schema_migrations',
  'sync_workspace_state',
  'sync_operations',
  'sync_records',
  'sync_conflicts',
  'sync_archives',
  'sync_consumer_cursors',
  'sync_sse_tickets',
  'feedback_reports',
  'tally_support_receipts',
  'tally_runtime_config',
  'system_announcements',
  'scheduler_links',
  'scheduler_bookings',
  'scheduler_sync_spool',
  'calendar_oauth_tokens',
  'workspace_drive_connections',
  'workspace_member_drive_folders',
  'workspace_shared_drive_folders',
  'workspace_drive_files',
  'workspace_drive_collection_sync',
  'oauth_pending_states',
  'drive_pull_audits',
] as const;

export interface PostgresMigrationStatus {
  currentVersion: number;
  latestExpectedVersion: number;
  appliedVersions: number[];
  requiredTablesPresent: boolean;
  missingTables: string[];
  upToDate: boolean;
}

export async function getPostgresMigrationStatus(
  executor: PostgresExecutor
): Promise<PostgresMigrationStatus> {
  const latestExpectedVersion = POSTGRES_SYNC_MIGRATIONS.reduce(
    (max, item) => Math.max(max, item.version),
    0
  );

  const tablesRes = await executor.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = current_schema()
       AND table_name = ANY($1::text[])`,
    [REQUIRED_SYNC_TABLES]
  );
  const presentSet = new Set(tablesRes.rows.map((r) => String(r.table_name)));
  const missingTables = REQUIRED_SYNC_TABLES.filter((t) => !presentSet.has(t));

  let appliedVersions: number[] = [];
  if (presentSet.has('schema_migrations')) {
    const migRes = await executor.query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version ASC'
    );
    appliedVersions = migRes.rows.map((r) => Number(r.version));
  }

  const currentVersion = appliedVersions.reduce((max, v) => Math.max(max, v), 0);
  const requiredTablesPresent = missingTables.length === 0;
  return {
    currentVersion,
    latestExpectedVersion,
    appliedVersions,
    requiredTablesPresent,
    missingTables,
    upToDate: requiredTablesPresent && currentVersion >= latestExpectedVersion,
  };
}
