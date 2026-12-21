import type { User } from 'firebase/auth';
import { describe, expect, it } from 'vitest';
import {
  canDeletePlatformWorkspaces,
  canInviteOrDeletePlatformAdmins,
  canOperateMasterConsole,
} from '../../src/lib/adminConfig';
import {
  canAccessAssignedRecord,
  canAccessMasterAdmin,
  canDeleteWorkspace,
  canInviteOrDeleteAdminStaff,
  canManageStorageConnections,
  canManageTeam,
  extractAccessContextFromTokenResult,
  filterRecordsForStaffVisibility,
} from '../../src/lib/rbac';

import {
  ALLOWED_CUSTOM_ROLE_PERMISSIONS,
  CROSS_TENANT_FORBIDDEN_PERMISSIONS,
} from '../../src/lib/teamHubService';

describe('3-Role RBAC (master_admin, company_admin, company_staff) + delegated admin_staff', () => {
  it('restricts company_staff from team management, storage disconnection, workspace deletion, and master admin', () => {
    const staffCtx = extractAccessContextFromTokenResult(
      { uid: 'staff_1', email: 'staff@acme.com', emailVerified: true } as User,
      { claims: { role: 'company_staff', companyId: 'ws_acme' } },
      { id: 'ws_acme', ownerId: 'owner_1', companyId: 'ws_acme' }
    );

    expect(staffCtx.systemRole).toBe('company_staff');
    expect(staffCtx.companyId).toBe('ws_acme');
    expect(staffCtx.isCompanyStaff).toBe(true);
    expect(staffCtx.isCompanyAdmin).toBe(false);
    expect(staffCtx.isMasterAdmin).toBe(false);

    expect(canManageTeam(staffCtx)).toBe(false);
    expect(canManageStorageConnections(staffCtx)).toBe(false);
    expect(canDeleteWorkspace(staffCtx)).toBe(false);
    expect(canAccessMasterAdmin(staffCtx)).toBe(false);
  });

  it('grants company_admin team, storage, and workspace controls without master admin privilege', () => {
    const adminCtx = extractAccessContextFromTokenResult(
      { uid: 'owner_1', email: 'owner@acme.com', emailVerified: true } as User,
      { claims: { role: 'company_admin', companyId: 'ws_acme' } },
      { id: 'ws_acme', ownerId: 'owner_1', companyId: 'ws_acme' }
    );

    expect(adminCtx.systemRole).toBe('company_admin');
    expect(canManageTeam(adminCtx)).toBe(true);
    expect(canManageStorageConnections(adminCtx)).toBe(true);
    expect(canDeleteWorkspace(adminCtx)).toBe(true);
    expect(canAccessMasterAdmin(adminCtx)).toBe(false);
  });

  it('requires verified admin === true claim for master_admin', () => {
    const masterCtx = extractAccessContextFromTokenResult(
      { uid: 'm_1', email: 'alanricky111@gmail.com', emailVerified: true } as User,
      { claims: { admin: true } },
      null
    );

    expect(masterCtx.systemRole).toBe('master_admin');
    expect(masterCtx.isMasterAdmin).toBe(true);
    expect(canAccessMasterAdmin(masterCtx)).toBe(true);
  });

  it('locks Master Console operation, invites, and deletions strictly to master_admin', () => {
    expect(canOperateMasterConsole('master_admin')).toBe(true);
    expect(canOperateMasterConsole('admin_staff')).toBe(false);
    expect(canOperateMasterConsole(null)).toBe(false);

    expect(canInviteOrDeletePlatformAdmins('master_admin')).toBe(true);
    expect(canInviteOrDeletePlatformAdmins('admin_staff')).toBe(false);
    expect(canInviteOrDeletePlatformAdmins(null)).toBe(false);

    expect(canDeletePlatformWorkspaces('master_admin')).toBe(true);
    expect(canDeletePlatformWorkspaces('admin_staff')).toBe(false);

    expect(canInviteOrDeleteAdminStaff('master_admin')).toBe(true);
    expect(canInviteOrDeleteAdminStaff('admin_staff')).toBe(false);
    expect(canInviteOrDeleteAdminStaff(null)).toBe(false);
  });

  it('enforces Staff Visibility Mode (all vs assigned) and grants co-access via accepted sharedWithUids', () => {
    const staffCtx = extractAccessContextFromTokenResult(
      { uid: 'staff_1', email: 'staff@acme.com', emailVerified: true } as User,
      { claims: { role: 'company_staff', companyId: 'ws_acme' } },
      { id: 'ws_acme', ownerId: 'owner_1', companyId: 'ws_acme' }
    );
    const adminCtx = extractAccessContextFromTokenResult(
      { uid: 'owner_1', email: 'owner@acme.com', emailVerified: true } as User,
      { claims: { role: 'company_admin', companyId: 'ws_acme' } },
      { id: 'ws_acme', ownerId: 'owner_1', companyId: 'ws_acme' }
    );

    const records = [
      { id: 'd1', ownerId: 'owner_1', title: 'Enterprise Deal', sharedWithUids: [] as string[] },
      { id: 'd2', ownerId: 'staff_1', title: 'Staff Assigned Deal', sharedWithUids: [] as string[] },
      {
        id: 'd3',
        ownerId: 'owner_1',
        title: 'Shared Deal After Acceptance',
        sharedWithUids: ['staff_1'],
      },
    ];

    expect(filterRecordsForStaffVisibility(records, staffCtx, 'all')).toHaveLength(3);
    expect(filterRecordsForStaffVisibility(records, staffCtx, 'assigned')).toEqual([
      records[1],
      records[2],
    ]);
    expect(
      canAccessAssignedRecord(staffCtx, records[0].ownerId, 'assigned', records[0].sharedWithUids)
    ).toBe(false);
    expect(
      canAccessAssignedRecord(staffCtx, records[1].ownerId, 'assigned', records[1].sharedWithUids)
    ).toBe(true);
    expect(
      canAccessAssignedRecord(staffCtx, records[2].ownerId, 'assigned', records[2].sharedWithUids)
    ).toBe(true);

    expect(filterRecordsForStaffVisibility(records, adminCtx, 'assigned')).toHaveLength(3);
    expect(
      canAccessAssignedRecord(adminCtx, records[0].ownerId, 'assigned', records[0].sharedWithUids)
    ).toBe(true);
  });

  it('enforces the exact 15 custom role permissions across 5 groups while blocking legacy, admin-only, and cross-tenant privileges', () => {
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.size).toBe(15);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('create_leads')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('create_contacts')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('create_companies')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('manage_deals')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('share_records')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('accept_assignments')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('transfer_records')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('assign_leads')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('manage_sales_pipeline')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('view_team_performance')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('view_company_revenue')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('export_reports')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('invite_team_members')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('suspend_team_members')).toBe(true);
    expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has('manage_custom_roles')).toBe(true);

    // Removed legacy / strictly Company Admin-protected permissions
    for (const removed of [
      'view_team_overview',
      'manage_leads',
      'manage_team_members',
      'manage_billing',
      'manage_storage_connectors',
      'manage_workspace_settings',
      'view_audit_logs',
      'transfer_workspace_ownership',
      'delete_workspace',
    ]) {
      expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has(removed as never)).toBe(false);
    }

    for (const forbidden of CROSS_TENANT_FORBIDDEN_PERMISSIONS) {
      expect(ALLOWED_CUSTOM_ROLE_PERMISSIONS.has(forbidden as never)).toBe(false);
    }
  });
});

