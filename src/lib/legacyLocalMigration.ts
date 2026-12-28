export interface LegacyLocalOperation {
  operationId: string;
  workspaceId: string;
  actorUid: string;
  entityType: string;
  entityId: string;
  operationType: 'create' | 'update' | 'delete';
  baseRevision: number | null;
  payload: Record<string, unknown>;
  ownerUid?: string | null;
  assignedToUid?: string | null;
  createdAtIso: string;
  itemKind?: 'crm_record' | 'binary_attachment';
  attachmentChecksum?: string | null;
  destinationDriveFileId?: string | null;
}

export interface ServerEntityHead {
  entityType: string;
  entityId: string;
  revision: number;
  deleted: boolean;
  ownerUid?: string | null;
  lastOperationId?: string | null;
  payloadHash?: string | null;
}

export interface LegacyDatabaseInventorySummary {
  workspaceKey: string;
  userUid: string;
  inspectedAtIso: string;
  hasLocalSqliteDatabase: boolean;
  pendingOperationsCount: number;
  unsynchronizedRecordsCount: number;
  operations: LegacyLocalOperation[];
  readOnly: true;
  localDataDeleted: false;
}

export type MigrationClassification =
  | 'eligible_missing_non_conflicting'
  | 'duplicate_already_committed'
  | 'conflict_concurrent_edit'
  | 'conflict_deletion'
  | 'ambiguous_ownership'
  | 'unauthorized_workspace_or_uid';

export interface ClassifiedMigrationOperation {
  operation: LegacyLocalOperation;
  classification: MigrationClassification;
  reason: string;
  serverRevision: number | null;
}

export interface LegacyMigrationCheckpoint {
  workspaceId: string;
  userUid: string;
  committedOperationIds: string[];
  duplicateOperationIds: string[];
  unresolvedOperations: ClassifiedMigrationOperation[];
  verifiedAtIso: string | null;
  localDatabaseRetired: boolean;
  status: 'pending' | 'in_progress' | 'needs_manual_resolution' | 'verified_complete';
  updatedAtIso: string;
}

export interface LegacyMigrationCommitResult {
  ok: boolean;
  serverSeq?: number;
  duplicate?: boolean;
  conflict?: boolean;
  error?: string;
}

export interface LegacyMigrationStoreAdapter {
  readInventory: (params: {
    workspaceId: string;
    userUid: string;
  }) => Promise<LegacyDatabaseInventorySummary>;
  loadCheckpoint: (params: {
    workspaceId: string;
    userUid: string;
  }) => Promise<LegacyMigrationCheckpoint | null>;
  saveCheckpoint: (checkpoint: LegacyMigrationCheckpoint) => Promise<void>;
  retireLocalDatabaseAfterVerification: (params: {
    workspaceId: string;
    userUid: string;
    verifiedOperationIds: string[];
  }) => Promise<void>;
}

export function buildEntityHeadKey(entityType: string, entityId: string): string {
  return `${entityType}::${entityId}`;
}

/**
 * Pure read-only inventory builder over existing SQLite/OPFS snapshots and outbox ops.
 * Never deletes or mutates local data.
 */
export function buildReadOnlyLegacyInventory(params: {
  workspaceId: string;
  userUid: string;
  hasLocalSqliteDatabase: boolean;
  operations: LegacyLocalOperation[];
}): LegacyDatabaseInventorySummary {
  const seen = new Set<string>();
  const uniqueOps: LegacyLocalOperation[] = [];
  for (const op of params.operations) {
    if (!op.operationId || seen.has(op.operationId)) continue;
    seen.add(op.operationId);
    uniqueOps.push({ ...op });
  }
  const uniqueEntityKeys = new Set(
    uniqueOps.map((op) => buildEntityHeadKey(op.entityType, op.entityId))
  );
  return {
    workspaceKey: params.workspaceId,
    userUid: params.userUid,
    inspectedAtIso: new Date().toISOString(),
    hasLocalSqliteDatabase: params.hasLocalSqliteDatabase,
    pendingOperationsCount: uniqueOps.length,
    unsynchronizedRecordsCount: uniqueEntityKeys.size,
    operations: uniqueOps,
    readOnly: true,
    localDataDeleted: false,
  };
}

export interface Stage0InventoryReport {
  workspaceId: string;
  userUid: string;
  inspectedAtIso: string;
  totalItems: number;
  eligibleCrmCount: number;
  eligibleBinaryCount: number;
  duplicateCount: number;
  conflictCount: number;
  ambiguousOwnershipCount: number;
  unauthorizedCount: number;
  requiresUserConfirmation: boolean;
  summaryMessage: string;
  classifiedOperations: ClassifiedMigrationOperation[];
  readOnly: true;
  localDataDeleted: false;
}

/**
 * Stage 0 read-only inventory report separating CRM operations from binary attachments.
 * Never assumes total outbox count equals binary uploads and never triggers uploads automatically.
 */
export function buildStage0ReadOnlyInventoryReport(params: {
  inventory: LegacyDatabaseInventorySummary;
  callerRole: 'company_admin' | 'company_staff' | 'master_admin';
  serverHeadsByKey: Record<string, ServerEntityHead>;
  committedOperationIds: Set<string>;
  authorizedMemberUids?: Set<string>;
}): Stage0InventoryReport {
  const { inventory } = params;
  const classifiedOperations = inventory.operations.map((op) =>
    classifyMigrationOperation({
      op,
      callerUid: inventory.userUid,
      callerWorkspaceId: inventory.workspaceKey,
      callerRole: params.callerRole,
      serverHeadsByKey: params.serverHeadsByKey,
      committedOperationIds: params.committedOperationIds,
      authorizedMemberUids: params.authorizedMemberUids,
    })
  );

  let eligibleCrmCount = 0;
  let eligibleBinaryCount = 0;
  let duplicateCount = 0;
  let conflictCount = 0;
  let ambiguousOwnershipCount = 0;
  let unauthorizedCount = 0;

  for (const item of classifiedOperations) {
    const isBinary =
      item.operation.itemKind === 'binary_attachment' ||
      item.operation.entityType === 'attachment' ||
      item.operation.entityType === 'file_attachment';

    if (item.classification === 'eligible_missing_non_conflicting') {
      if (isBinary) eligibleBinaryCount += 1;
      else eligibleCrmCount += 1;
    } else if (item.classification === 'duplicate_already_committed') {
      duplicateCount += 1;
    } else if (
      item.classification === 'conflict_concurrent_edit' ||
      item.classification === 'conflict_deletion'
    ) {
      conflictCount += 1;
    } else if (item.classification === 'ambiguous_ownership') {
      ambiguousOwnershipCount += 1;
    } else {
      unauthorizedCount += 1;
    }
  }

  const totalNeedsReview = conflictCount + ambiguousOwnershipCount + unauthorizedCount;
  const parts: string[] = [];
  if (classifiedOperations.length === 0) {
    parts.push('No pending legacy local items found.');
  } else {
    if (eligibleCrmCount > 0) {
      parts.push(`${eligibleCrmCount} CRM change${eligibleCrmCount === 1 ? '' : 's'} eligible`);
    }
    if (eligibleBinaryCount > 0) {
      parts.push(
        `${eligibleBinaryCount} attachment${eligibleBinaryCount === 1 ? '' : 's'} awaiting Drive verification`
      );
    }
    if (duplicateCount > 0) {
      parts.push(`${duplicateCount} duplicate${duplicateCount === 1 ? '' : 's'} already committed`);
    }
    if (totalNeedsReview > 0) {
      parts.push(
        `${totalNeedsReview} item${totalNeedsReview === 1 ? '' : 's'} require${totalNeedsReview === 1 ? 's' : ''} review`
      );
    }
  }

  return {
    workspaceId: inventory.workspaceKey,
    userUid: inventory.userUid,
    inspectedAtIso: inventory.inspectedAtIso,
    totalItems: classifiedOperations.length,
    eligibleCrmCount,
    eligibleBinaryCount,
    duplicateCount,
    conflictCount,
    ambiguousOwnershipCount,
    unauthorizedCount,
    requiresUserConfirmation: eligibleCrmCount + eligibleBinaryCount > 0,
    summaryMessage: parts.join(', '),
    classifiedOperations,
    readOnly: true,
    localDataDeleted: false,
  };
}

/**
 * Pure conflict-aware verifier for a single legacy SQLite/OPFS pending operation.
 * Guarantees we never blindly overwrite newer server state, deletions, or ambiguous ownership.
 */
export function classifyMigrationOperation(params: {
  op: LegacyLocalOperation;
  callerUid: string;
  callerWorkspaceId: string;
  callerRole: 'company_admin' | 'company_staff' | 'master_admin';
  serverHeadsByKey: Record<string, ServerEntityHead>;
  committedOperationIds: Set<string>;
  authorizedMemberUids?: Set<string>;
}): ClassifiedMigrationOperation {
  const { op, callerUid, callerWorkspaceId, callerRole, serverHeadsByKey, committedOperationIds } =
    params;

  // 1. Authorization / workspace boundary check
  if (!op.workspaceId || op.workspaceId !== callerWorkspaceId) {
    return {
      operation: op,
      classification: 'unauthorized_workspace_or_uid',
      reason: 'Operation workspace ID does not match the authenticated workspace.',
      serverRevision: null,
    };
  }
  if (!op.actorUid || (op.actorUid !== callerUid && callerRole === 'company_staff')) {
    return {
      operation: op,
      classification: 'unauthorized_workspace_or_uid',
      reason: 'Staff member cannot migrate operations authored by another Firebase UID.',
      serverRevision: null,
    };
  }

  // 2. Duplicate / idempotency check
  if (committedOperationIds.has(op.operationId)) {
    return {
      operation: op,
      classification: 'duplicate_already_committed',
      reason: 'Operation ID is already committed in PostgreSQL.',
      serverRevision: null,
    };
  }

  const headKey = buildEntityHeadKey(op.entityType, op.entityId);
  const head = serverHeadsByKey[headKey] ?? null;

  if (head?.lastOperationId && head.lastOperationId === op.operationId) {
    return {
      operation: op,
      classification: 'duplicate_already_committed',
      reason: 'Server head already reflects this operation ID.',
      serverRevision: head.revision,
    };
  }

  // 3. Ownership ambiguity check
  const localOwner = op.ownerUid ?? (typeof op.payload?.ownerId === 'string' ? op.payload.ownerId : null);
  const serverOwner = head?.ownerUid ?? null;
  if (
    params.authorizedMemberUids &&
    localOwner &&
    !params.authorizedMemberUids.has(localOwner)
  ) {
    return {
      operation: op,
      classification: 'ambiguous_ownership',
      reason: `Record owner "${localOwner}" is not an authorized member of this workspace.`,
      serverRevision: head?.revision ?? null,
    };
  }
  if (serverOwner && localOwner && serverOwner !== localOwner) {
    return {
      operation: op,
      classification: 'ambiguous_ownership',
      reason: `Local record owner (${localOwner}) differs from server owner (${serverOwner}).`,
      serverRevision: head?.revision ?? null,
    };
  }

  // 4. Deletion conflict check
  if (head?.deleted && op.operationType !== 'delete') {
    return {
      operation: op,
      classification: 'conflict_deletion',
      reason: 'Record was deleted on PostgreSQL; local update preserved for manual review.',
      serverRevision: head.revision,
    };
  }
  if (head && !head.deleted && op.operationType === 'delete' && op.baseRevision !== null && head.revision > op.baseRevision) {
    return {
      operation: op,
      classification: 'conflict_deletion',
      reason: 'Record was modified on PostgreSQL after local delete; preserved for manual review.',
      serverRevision: head.revision,
    };
  }

  // 5. Concurrent edit check
  if (head) {
    if (op.operationType === 'create') {
      return {
        operation: op,
        classification: 'conflict_concurrent_edit',
        reason: 'Record already exists on PostgreSQL with a different operation ID.',
        serverRevision: head.revision,
      };
    }
    if (op.baseRevision === null || head.revision > op.baseRevision) {
      return {
        operation: op,
        classification: 'conflict_concurrent_edit',
        reason: `Server revision (${head.revision}) is ahead of local base revision (${op.baseRevision ?? 'unknown'}).`,
        serverRevision: head.revision,
      };
    }
  }

  // 6. Verified missing / non-conflicting change eligible for automatic migration
  return {
    operation: op,
    classification: 'eligible_missing_non_conflicting',
    reason: head
      ? 'Local edit matches current server revision and ownership.'
      : 'Verified missing record authored by authorized member.',
    serverRevision: head?.revision ?? null,
  };
}

/**
 * Resumable, idempotent migration executor implementing Rule 3:
 * - Performs read-only inventory first.
 * - Migrates ONLY verified, missing, non-conflicting ops to PostgreSQL.
 * - Preserves all duplicates/conflicts/ambiguous ops in unresolved recovery state.
 * - NEVER disables or deletes the old local SQLite DB until ALL eligible ops are verified committed
 *   AND zero unresolved items remain.
 */
export async function executeVerifiedLegacyLocalMigration(params: {
  workspaceId: string;
  userUid: string;
  callerRole: 'company_admin' | 'company_staff' | 'master_admin';
  serverHeadsByKey: Record<string, ServerEntityHead>;
  serverCommittedOperationIds: string[];
  authorizedMemberUids?: Set<string>;
  adapter: LegacyMigrationStoreAdapter;
  commitOperationToPostgres: (op: LegacyLocalOperation) => Promise<LegacyMigrationCommitResult>;
  /** Explicit user confirmation required before uploading/migrating eligible items. */
  userConfirmedUpload?: boolean;
}): Promise<LegacyMigrationCheckpoint> {
  if (params.userConfirmedUpload === false) {
    throw new Error('LEGACY_UPLOAD_CONFIRMATION_REQUIRED: User must confirm before migrating pending legacy items.');
  }
  const inventory = await params.adapter.readInventory({
    workspaceId: params.workspaceId,
    userUid: params.userUid,
  });
  const prior = await params.adapter.loadCheckpoint({
    workspaceId: params.workspaceId,
    userUid: params.userUid,
  });

  const committedSet = new Set<string>([
    ...params.serverCommittedOperationIds,
    ...(prior?.committedOperationIds ?? []),
  ]);
  const duplicateSet = new Set<string>(prior?.duplicateOperationIds ?? []);
  const unresolved: ClassifiedMigrationOperation[] = [];

  const checkpoint: LegacyMigrationCheckpoint = {
    workspaceId: params.workspaceId,
    userUid: params.userUid,
    committedOperationIds: Array.from(committedSet),
    duplicateOperationIds: Array.from(duplicateSet),
    unresolvedOperations: [],
    verifiedAtIso: null,
    localDatabaseRetired: Boolean(prior?.localDatabaseRetired),
    status: 'in_progress',
    updatedAtIso: new Date().toISOString(),
  };
  await params.adapter.saveCheckpoint(checkpoint);

  let eligibleTotal = 0;
  let eligibleVerified = 0;

  for (const op of inventory.operations) {
    const classified = classifyMigrationOperation({
      op,
      callerUid: params.userUid,
      callerWorkspaceId: params.workspaceId,
      callerRole: params.callerRole,
      serverHeadsByKey: params.serverHeadsByKey,
      committedOperationIds: committedSet,
      authorizedMemberUids: params.authorizedMemberUids,
    });

    if (classified.classification === 'duplicate_already_committed') {
      duplicateSet.add(op.operationId);
      checkpoint.duplicateOperationIds = Array.from(duplicateSet);
      continue;
    }

    if (classified.classification !== 'eligible_missing_non_conflicting') {
      unresolved.push(classified);
      continue;
    }

    eligibleTotal += 1;
    const commitRes = await params.commitOperationToPostgres(op);
    if (commitRes.ok && (typeof commitRes.serverSeq === 'number' || commitRes.duplicate)) {
      if (commitRes.duplicate) {
        duplicateSet.add(op.operationId);
      } else {
        committedSet.add(op.operationId);
      }
      eligibleVerified += 1;
      checkpoint.committedOperationIds = Array.from(committedSet);
      checkpoint.duplicateOperationIds = Array.from(duplicateSet);
      checkpoint.updatedAtIso = new Date().toISOString();
      // Save checkpoint after every committed op so refreshes/retries resume cleanly
      await params.adapter.saveCheckpoint({ ...checkpoint, unresolvedOperations: [...unresolved] });
    } else {
      unresolved.push({
        operation: op,
        classification: commitRes.conflict ? 'conflict_concurrent_edit' : 'ambiguous_ownership',
        reason: commitRes.error || 'PostgreSQL rejected or could not confirm migration commit.',
        serverRevision: classified.serverRevision,
      });
    }
  }

  checkpoint.unresolvedOperations = unresolved;
  checkpoint.updatedAtIso = new Date().toISOString();

  const allEligibleCommitted = eligibleVerified === eligibleTotal;
  const canRetireLocalDb =
    allEligibleCommitted && unresolved.length === 0 && !checkpoint.localDatabaseRetired;

  if (unresolved.length > 0 || !allEligibleCommitted) {
    checkpoint.status = 'needs_manual_resolution';
    checkpoint.verifiedAtIso = null;
    checkpoint.localDatabaseRetired = false;
    await params.adapter.saveCheckpoint(checkpoint);
    return checkpoint;
  }

  checkpoint.status = 'verified_complete';
  checkpoint.verifiedAtIso = new Date().toISOString();

  if (canRetireLocalDb && inventory.hasLocalSqliteDatabase) {
    await params.adapter.retireLocalDatabaseAfterVerification({
      workspaceId: params.workspaceId,
      userUid: params.userUid,
      verifiedOperationIds: Array.from(committedSet),
    });
    checkpoint.localDatabaseRetired = true;
  }

  await params.adapter.saveCheckpoint(checkpoint);
  return checkpoint;
}
