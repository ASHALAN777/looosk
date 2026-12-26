import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CustomRolePermissionError,
  assertCustomRolePermission,
  assertCustomRoleSnapshotPermissions,
  assertSyncOwnershipChangePermission,
  canPerformCustomRoleAction,
  type EffectiveCustomRolePermissions,
} from './customRoleEnforcement';
import {
  ALLOWED_CUSTOM_ROLE_PERMISSIONS,
  DEFAULT_PIPELINES,
  DEFAULT_PIPELINE_STAGES,
  type CustomRolePermissionKey,
  type WorkspaceBackupSnapshot,
} from '../types/crm';

function makeSnapshot(overrides: Partial<WorkspaceBackupSnapshot> = {}): WorkspaceBackupSnapshot {
  return {
    version: 1,
    exportedAt: '2026-12-25T00:00:00.000Z',
    workspace: {
      id: 'ws_1',
      name: 'Acme Inc',
      ownerId: 'owner_1',
      currency: 'USD',
      baseCurrency: 'USD',
      monthlyGoal: 10000,
      industry: 'SaaS',
      customStages: structuredClone(DEFAULT_PIPELINE_STAGES),
      pipelines: structuredClone(DEFAULT_PIPELINES),
      customFields: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    contacts: [
      {
        id: 'ct_existing',
        ownerId: 'staff_1',
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'ada@example.com',
        lifecycleStage: 'Customer',
        leadStatus: 'Qualified',
        source: 'Referral',
        tags: [],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      } as any,
    ],
    companies: [
      {
        id: 'co_existing',
        ownerId: 'staff_1',
        name: 'Analytical Engines',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      } as any,
    ],
    deals: [
      {
        id: 'dl_existing',
        ownerId: 'staff_1',
        title: 'Engine Upgrade',
        value: 5000,
        currency: 'USD',
        pipelineId: DEFAULT_PIPELINES[0].id,
        stage: DEFAULT_PIPELINE_STAGES[0].stage,
        status: 'Open',
        probability: 20,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      } as any,
    ],
    activities: [],
    quotes: [],
    ...overrides,
  } as WorkspaceBackupSnapshot;
}

function makeRole(
  permissions: CustomRolePermissionKey[],
  overrides: Partial<EffectiveCustomRolePermissions> = {}
): EffectiveCustomRolePermissions {
  return {
    isCompanyAdmin: false,
    hasCustomRole: true,
    customRoleId: 'role_1',
    customRoleName: 'Restricted Rep',
    permissions,
    ...overrides,
  };
}

test('Company Admin bypasses all snapshot and export restrictions', () => {
  const existing = makeSnapshot();
  const incoming = makeSnapshot();
  incoming.contacts.push({ id: 'lead_1', lifecycleStage: 'Lead' } as any);
  incoming.contacts.push({ id: 'ct_2', lifecycleStage: 'Customer' } as any);
  incoming.companies.push({ id: 'co_2', name: 'NewCo' } as any);
  incoming.deals.push({ id: 'dl_2', title: 'New Deal', value: 100 } as any);
  incoming.workspace.pipelines = [
    ...incoming.workspace.pipelines,
    { id: 'pipe_custom', name: 'Custom', stages: DEFAULT_PIPELINE_STAGES },
  ];

  const admin = makeRole([], { isCompanyAdmin: true, hasCustomRole: false });
  assert.doesNotThrow(() =>
    assertCustomRoleSnapshotPermissions({
      existingSnapshot: existing,
      incomingSnapshot: incoming,
      effectivePermissions: admin,
    })
  );
  assert.doesNotThrow(() =>
    assertCustomRolePermission(admin, 'export_reports', { denyIfNoCustomRole: true })
  );
});

test('Staff without an assigned custom role retains baseline CRM snapshot writes', () => {
  const existing = makeSnapshot();
  const incoming = makeSnapshot();
  incoming.contacts.push({ id: 'lead_1', lifecycleStage: 'Lead' } as any);
  incoming.deals.push({ id: 'dl_2', title: 'New Deal', value: 100 } as any);

  const unassignedStaff = makeRole([], { isCompanyAdmin: false, hasCustomRole: false });
  assert.doesNotThrow(() =>
    assertCustomRoleSnapshotPermissions({
      existingSnapshot: existing,
      incomingSnapshot: incoming,
      effectivePermissions: unassignedStaff,
    })
  );
});

test('create_leads blocks creating new Lead contacts when missing, allows when granted', () => {
  const existing = makeSnapshot();
  const incoming = makeSnapshot();
  incoming.contacts.push({ id: 'lead_new', lifecycleStage: 'Lead', firstName: 'Grace' } as any);

  assert.throws(
    () =>
      assertCustomRoleSnapshotPermissions({
        existingSnapshot: existing,
        incomingSnapshot: incoming,
        effectivePermissions: makeRole(['create_contacts']),
      }),
    (err: unknown) => err instanceof CustomRolePermissionError && err.permission === 'create_leads' && err.status === 403
  );

  assert.doesNotThrow(() =>
    assertCustomRoleSnapshotPermissions({
      existingSnapshot: existing,
      incomingSnapshot: incoming,
      effectivePermissions: makeRole(['create_leads']),
    })
  );
});

test('create_contacts blocks creating non-lead contacts when missing, allows editing existing ones', () => {
  const existing = makeSnapshot();
  const incomingNew = makeSnapshot();
  incomingNew.contacts.push({ id: 'ct_new', lifecycleStage: 'MQL', firstName: 'Alan' } as any);

  assert.throws(
    () =>
      assertCustomRoleSnapshotPermissions({
        existingSnapshot: existing,
        incomingSnapshot: incomingNew,
        effectivePermissions: makeRole(['create_leads']),
      }),
    (err: unknown) =>
      err instanceof CustomRolePermissionError && err.permission === 'create_contacts' && err.status === 403
  );

  const incomingEdit = makeSnapshot();
  incomingEdit.contacts[0] = { ...incomingEdit.contacts[0], firstName: 'Ada Updated' };
  assert.doesNotThrow(() =>
    assertCustomRoleSnapshotPermissions({
      existingSnapshot: existing,
      incomingSnapshot: incomingEdit,
      effectivePermissions: makeRole([]),
    })
  );
});

test('create_companies blocks creating new companies when missing, allows editing existing ones', () => {
  const existing = makeSnapshot();
  const incomingNew = makeSnapshot();
  incomingNew.companies.push({ id: 'co_new', name: 'New Ventures' } as any);

  assert.throws(
    () =>
      assertCustomRoleSnapshotPermissions({
        existingSnapshot: existing,
        incomingSnapshot: incomingNew,
        effectivePermissions: makeRole(['create_leads', 'create_contacts']),
      }),
    (err: unknown) =>
      err instanceof CustomRolePermissionError && err.permission === 'create_companies' && err.status === 403
  );

  const incomingEdit = makeSnapshot();
  incomingEdit.companies[0] = { ...incomingEdit.companies[0], name: 'Analytical Engines Ltd' };
  assert.doesNotThrow(() =>
    assertCustomRoleSnapshotPermissions({
      existingSnapshot: existing,
      incomingSnapshot: incomingEdit,
      effectivePermissions: makeRole([]),
    })
  );
});

test('manage_deals blocks creating, editing, or deleting deals when missing', () => {
  const existing = makeSnapshot();

  const added = makeSnapshot();
  added.deals.push({ id: 'dl_new', title: 'Expansion', value: 2500 } as any);
  assert.throws(
    () =>
      assertCustomRoleSnapshotPermissions({
        existingSnapshot: existing,
        incomingSnapshot: added,
        effectivePermissions: makeRole([]),
      }),
    (err: unknown) => err instanceof CustomRolePermissionError && err.permission === 'manage_deals'
  );

  const edited = makeSnapshot();
  edited.deals[0] = { ...edited.deals[0], value: 9999 };
  assert.throws(
    () =>
      assertCustomRoleSnapshotPermissions({
        existingSnapshot: existing,
        incomingSnapshot: edited,
        effectivePermissions: makeRole([]),
      }),
    (err: unknown) => err instanceof CustomRolePermissionError && err.permission === 'manage_deals'
  );

  const deleted = makeSnapshot({ deals: [] });
  assert.throws(
    () =>
      assertCustomRoleSnapshotPermissions({
        existingSnapshot: existing,
        incomingSnapshot: deleted,
        effectivePermissions: makeRole([]),
      }),
    (err: unknown) => err instanceof CustomRolePermissionError && err.permission === 'manage_deals'
  );

  assert.doesNotThrow(() =>
    assertCustomRoleSnapshotPermissions({
      existingSnapshot: existing,
      incomingSnapshot: edited,
      effectivePermissions: makeRole(['manage_deals']),
    })
  );
});

test('manage_sales_pipeline blocks pipeline/stage mutations and allows default seeding when existingSnapshot is null', () => {
  const existing = makeSnapshot();
  const modified = makeSnapshot();
  modified.workspace.customStages = [
    ...modified.workspace.customStages,
    {
      stage: 'Legal Review',
      label: 'Legal Review',
      defaultProbability: 70,
      kind: 'open',
      color: '#2563EB',
    } as any,
  ];

  assert.throws(
    () =>
      assertCustomRoleSnapshotPermissions({
        existingSnapshot: existing,
        incomingSnapshot: modified,
        effectivePermissions: makeRole(['manage_deals']),
      }),
    (err: unknown) =>
      err instanceof CustomRolePermissionError && err.permission === 'manage_sales_pipeline'
  );

  assert.doesNotThrow(() =>
    assertCustomRoleSnapshotPermissions({
      existingSnapshot: existing,
      incomingSnapshot: modified,
      effectivePermissions: makeRole(['manage_sales_pipeline']),
    })
  );

  // Null existing snapshot with default pipelines/stages should NOT throw pipeline error
  const freshDefault = makeSnapshot({ contacts: [], companies: [], deals: [] });
  assert.doesNotThrow(() =>
    assertCustomRoleSnapshotPermissions({
      existingSnapshot: null,
      incomingSnapshot: freshDefault,
      effectivePermissions: makeRole([]),
    })
  );
});

test('export_reports blocks when missing from assigned custom role and allows when granted', () => {
  assert.throws(
    () => assertCustomRolePermission(makeRole(['view_team_performance']), 'export_reports'),
    (err: unknown) =>
      err instanceof CustomRolePermissionError && err.permission === 'export_reports' && err.status === 403
  );
  assert.doesNotThrow(() =>
    assertCustomRolePermission(makeRole(['export_reports']), 'export_reports')
  );
});

test('canPerformCustomRoleAction evaluates all 15 permissions for admin, baseline staff, and custom-role staff', () => {
  const admin = makeRole([], { isCompanyAdmin: true, hasCustomRole: false });
  const baselineStaff = makeRole([], { isCompanyAdmin: false, hasCustomRole: false });
  const delegatedOrAdminOnly = new Set<CustomRolePermissionKey>([
    'invite_team_members',
    'suspend_team_members',
    'manage_custom_roles',
    'view_company_revenue',
  ]);

  assert.equal(ALLOWED_CUSTOM_ROLE_PERMISSIONS.length, 15);
  for (const perm of ALLOWED_CUSTOM_ROLE_PERMISSIONS) {
    assert.equal(canPerformCustomRoleAction(admin, perm), true, `admin should allow ${perm}`);
    assert.equal(
      canPerformCustomRoleAction(baselineStaff, perm),
      !delegatedOrAdminOnly.has(perm),
      `baseline staff expectation failed for ${perm}`
    );
    assert.equal(
      canPerformCustomRoleAction(makeRole([perm]), perm),
      true,
      `custom role with ${perm} should allow ${perm}`
    );
    const others = ALLOWED_CUSTOM_ROLE_PERMISSIONS.filter((p) => p !== perm);
    assert.equal(
      canPerformCustomRoleAction(makeRole(others), perm),
      false,
      `custom role without ${perm} should deny ${perm}`
    );
  }
});

test('assertSyncOwnershipChangePermission enforces assign_leads vs transfer_records on ownerId changes', () => {
  // Lead contact owner reassignment allows assign_leads OR transfer_records
  assert.throws(
    () =>
      assertSyncOwnershipChangePermission({
        module: 'contacts',
        opType: 'update',
        existingRecord: { id: 'lead_1', lifecycleStage: 'Lead', ownerId: 'staff_1' },
        incomingPayload: { id: 'lead_1', lifecycleStage: 'Lead', ownerId: 'staff_2' },
        effectivePermissions: makeRole(['create_leads']),
      }),
    (err: unknown) => err instanceof CustomRolePermissionError && err.permission === 'assign_leads'
  );

  assert.doesNotThrow(() =>
    assertSyncOwnershipChangePermission({
      module: 'contacts',
      opType: 'update',
      existingRecord: { id: 'lead_1', lifecycleStage: 'Lead', ownerId: 'staff_1' },
      incomingPayload: { id: 'lead_1', lifecycleStage: 'Lead', ownerId: 'staff_2' },
      effectivePermissions: makeRole(['assign_leads']),
    })
  );

  // Non-lead contact, company, and deal require transfer_records (assign_leads alone is not enough)
  for (const scenario of [
    {
      module: 'contacts',
      existingRecord: { id: 'ct_1', lifecycleStage: 'Customer', ownerId: 'staff_1' },
      incomingPayload: { id: 'ct_1', lifecycleStage: 'Customer', ownerId: 'staff_2' },
    },
    {
      module: 'companies',
      existingRecord: { id: 'co_1', ownerId: 'staff_1' },
      incomingPayload: { id: 'co_1', ownerId: 'staff_2' },
    },
    {
      module: 'deals',
      existingRecord: { id: 'dl_1', ownerId: 'staff_1' },
      incomingPayload: { id: 'dl_1', ownerId: 'staff_2' },
    },
  ]) {
    assert.throws(
      () =>
        assertSyncOwnershipChangePermission({
          ...scenario,
          opType: 'update',
          effectivePermissions: makeRole(['assign_leads', 'manage_deals']),
        }),
      (err: unknown) => err instanceof CustomRolePermissionError && err.permission === 'transfer_records'
    );
    assert.doesNotThrow(() =>
      assertSyncOwnershipChangePermission({
        ...scenario,
        opType: 'restore',
        effectivePermissions: makeRole(['transfer_records']),
      })
    );
  }
});

