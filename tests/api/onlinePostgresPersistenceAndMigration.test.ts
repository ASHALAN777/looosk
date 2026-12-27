import { describe, expect, it } from 'vitest';
import {
  buildReadOnlyLegacyInventory,
  classifyMigrationOperation,
  executeVerifiedLegacyLocalMigration,
  type LegacyLocalOperation,
  type LegacyMigrationCheckpoint,
} from '../../src/lib/legacyLocalMigration';
import {
  computeJitteredBackoffMs,
  createOnlineSaveCoordinator,
} from '../../src/lib/onlineSaveCoordinator';

describe('Rule 1: Online-First PostgreSQL Save Coordinator (No SQLite Fallback, Explicit User Retry)', () => {
  it('blocks saves when offline/PG unavailable, preserves drafts in memory, never confirms falsely, and waits for explicit user retry after reconnect', async () => {
    let browserOnline = false;
    let pgReachable = false;
    let submitCalls = 0;
    const submittedKeys: string[] = [];

    const coord = createOnlineSaveCoordinator<{ name: string }>({
      isBrowserOnline: () => browserOnline,
      checkConnectivity: async () => pgReachable,
      submitToPostgres: async (draft) => {
        submitCalls += 1;
        submittedKeys.push(draft.idempotencyKey);
        if (!pgReachable) {
          return { ok: false, status: 503, transient: true, error: 'PostgreSQL unavailable' };
        }
        return { ok: true, status: 200, serverSeq: 42 };
      },
      baseBackoffMs: 200,
      maxBackoffMs: 1000,
      random: () => 0.5,
      scheduleTimer: () => setTimeout(() => undefined, 99999),
      cancelTimer: (h) => clearTimeout(h),
    });

    // 1. Offline save is blocked, never confirmed, draft preserved strictly in memory
    const res1 = await coord.saveOperation({
      entityType: 'deal',
      operation: 'create',
      recordId: 'deal_1',
      payload: { name: 'Enterprise Deal' },
    });
    expect(res1.ok).toBe(false);
    expect(res1.confirmed).toBe(false);
    expect(res1.blocked).toBe(true);
    expect(coord.getSnapshot().pendingCount).toBe(1);
    expect(coord.getSnapshot().usesOfflineSqliteFallback).toBe(false);
    expect(coord.getSnapshot().hasUnsavedChanges).toBe(true);
    expect(submitCalls).toBe(0);

    // 2. Reconnect transitions to reconnected_pending_retry — ZERO silent auto-submit!
    browserOnline = true;
    pgReachable = true;
    const reachable = await coord.recheckConnection();
    expect(reachable).toBe(true);
    expect(coord.getSnapshot().connectionStatus).toBe('reconnected_pending_retry');
    expect(submitCalls).toBe(0);
    expect(coord.getSnapshot().pendingCount).toBe(1);

    // 3. Explicit user retry submits using original idempotency key and confirms only after PG ack
    const retryOutcome = await coord.retryPendingDraftsExplicitly();
    expect(retryOutcome).toEqual({ confirmedCount: 1, failedCount: 0 });
    expect(submitCalls).toBe(1);
    expect(submittedKeys[0]).toBe(res1.idempotencyKey);
    expect(coord.getSnapshot().pendingCount).toBe(0);
    expect(coord.getSnapshot().connectionStatus).toBe('online');

    coord.dispose();
  });

  it('bounds exponential backoff with jitter within [base, max]', () => {
    const d0 = computeJitteredBackoffMs({ attempt: 0, baseMs: 1000, maxMs: 10_000, random: () => 0.5 });
    const d3 = computeJitteredBackoffMs({ attempt: 3, baseMs: 1000, maxMs: 10_000, random: () => 0.5 });
    const d99 = computeJitteredBackoffMs({ attempt: 99, baseMs: 1000, maxMs: 10_000, random: () => 1.0 });
    expect(d0).toBe(1000);
    expect(d3).toBe(8000);
    expect(d99).toBeLessThanOrEqual(10_000);
  });
});

describe('Rule 3: Read-Only SQLite/OPFS Inventory & Conflict-Aware Migration', () => {
  const baseOp = (overrides: Partial<LegacyLocalOperation>): LegacyLocalOperation => ({
    operationId: 'op_1',
    workspaceId: 'ws_acme',
    actorUid: 'uid_staff_a',
    entityType: 'contact',
    entityId: 'c_1',
    operationType: 'create',
    baseRevision: null,
    payload: { name: 'Jane', ownerId: 'uid_staff_a' },
    ownerUid: 'uid_staff_a',
    createdAtIso: '2026-12-01T00:00:00Z',
    ...overrides,
  });

  it('performs read-only inventory without deleting local data and classifies duplicates/conflicts/ownership accurately', () => {
    const ops: LegacyLocalOperation[] = [
      baseOp({ operationId: 'op_ok', entityId: 'c_missing' }),
      baseOp({ operationId: 'op_dup', entityId: 'c_dup' }),
      baseOp({ operationId: 'op_conc', entityId: 'c_conc', operationType: 'update', baseRevision: 1 }),
      baseOp({ operationId: 'op_del', entityId: 'c_del', operationType: 'update', baseRevision: 1 }),
      baseOp({ operationId: 'op_other_ws', workspaceId: 'ws_other', entityId: 'c_x' }),
      baseOp({ operationId: 'op_other_uid', actorUid: 'uid_staff_b', entityId: 'c_y' }),
      baseOp({ operationId: 'op_ambig', entityId: 'c_ambig', ownerUid: 'uid_unknown' }),
    ];

    const inv = buildReadOnlyLegacyInventory({
      workspaceId: 'ws_acme',
      userUid: 'uid_staff_a',
      hasLocalSqliteDatabase: true,
      operations: ops,
    });
    expect(inv.readOnly).toBe(true);
    expect(inv.localDataDeleted).toBe(false);
    expect(inv.pendingOperationsCount).toBe(7);

    const serverHeads = {
      'contact::c_conc': { entityType: 'contact', entityId: 'c_conc', revision: 3, deleted: false, ownerUid: 'uid_staff_a' },
      'contact::c_del': { entityType: 'contact', entityId: 'c_del', revision: 2, deleted: true, ownerUid: 'uid_staff_a' },
    };
    const committed = new Set(['op_dup']);
    const members = new Set(['uid_staff_a', 'uid_admin']);

    const cls = (op: LegacyLocalOperation) =>
      classifyMigrationOperation({
        op,
        callerUid: 'uid_staff_a',
        callerWorkspaceId: 'ws_acme',
        callerRole: 'company_staff',
        serverHeadsByKey: serverHeads,
        committedOperationIds: committed,
        authorizedMemberUids: members,
      }).classification;

    expect(cls(ops[0]!)).toBe('eligible_missing_non_conflicting');
    expect(cls(ops[1]!)).toBe('duplicate_already_committed');
    expect(cls(ops[2]!)).toBe('conflict_concurrent_edit');
    expect(cls(ops[3]!)).toBe('conflict_deletion');
    expect(cls(ops[4]!)).toBe('unauthorized_workspace_or_uid');
    expect(cls(ops[5]!)).toBe('unauthorized_workspace_or_uid');
    expect(cls(ops[6]!)).toBe('ambiguous_ownership');
  });

  it('migrates only verified non-conflicting ops, preserves conflicts, and NEVER retires local DB until zero unresolved items remain', async () => {
    let savedCheckpoint: LegacyMigrationCheckpoint | null = null;
    let retired = false;
    const pushed: string[] = [];

    const ops: LegacyLocalOperation[] = [
      baseOp({ operationId: 'op_clean', entityId: 'c_clean' }),
      baseOp({ operationId: 'op_conflict', entityId: 'c_server_newer', operationType: 'update', baseRevision: 1 }),
    ];

    const adapter = {
      readInventory: async () =>
        buildReadOnlyLegacyInventory({
          workspaceId: 'ws_acme',
          userUid: 'uid_staff_a',
          hasLocalSqliteDatabase: true,
          operations: ops,
        }),
      loadCheckpoint: async () => savedCheckpoint,
      saveCheckpoint: async (cp: LegacyMigrationCheckpoint) => {
        savedCheckpoint = cp;
      },
      retireLocalDatabaseAfterVerification: async () => {
        retired = true;
      },
    };

    const result1 = await executeVerifiedLegacyLocalMigration({
      workspaceId: 'ws_acme',
      userUid: 'uid_staff_a',
      callerRole: 'company_staff',
      serverHeadsByKey: {
        'contact::c_server_newer': {
          entityType: 'contact',
          entityId: 'c_server_newer',
          revision: 4,
          deleted: false,
          ownerUid: 'uid_staff_a',
        },
      },
      serverCommittedOperationIds: [],
      adapter,
      commitOperationToPostgres: async (op) => {
        pushed.push(op.operationId);
        return { ok: true, serverSeq: 10 };
      },
    });

    // Clean op migrated, conflict preserved, local DB NOT retired!
    expect(pushed).toEqual(['op_clean']);
    expect(result1.status).toBe('needs_manual_resolution');
    expect(result1.unresolvedOperations).toHaveLength(1);
    expect(result1.unresolvedOperations[0]!.operation.operationId).toBe('op_conflict');
    expect(result1.localDatabaseRetired).toBe(false);
    expect(retired).toBe(false);

    // Re-running after conflict cleared becomes idempotent and retires local DB only once verified
    const result2 = await executeVerifiedLegacyLocalMigration({
      workspaceId: 'ws_acme',
      userUid: 'uid_staff_a',
      callerRole: 'company_staff',
      serverHeadsByKey: {},
      serverCommittedOperationIds: ['op_clean'],
      adapter: {
        ...adapter,
        readInventory: async () =>
          buildReadOnlyLegacyInventory({
            workspaceId: 'ws_acme',
            userUid: 'uid_staff_a',
            hasLocalSqliteDatabase: true,
            operations: [baseOp({ operationId: 'op_clean', entityId: 'c_clean' })],
          }),
      },
      commitOperationToPostgres: async (op) => {
        pushed.push(op.operationId);
        return { ok: true, serverSeq: 11 };
      },
    });

    expect(pushed).toEqual(['op_clean']); // idempotent — not re-pushed!
    expect(result2.status).toBe('verified_complete');
    expect(result2.localDatabaseRetired).toBe(true);
    expect(retired).toBe(true);
  });
});
