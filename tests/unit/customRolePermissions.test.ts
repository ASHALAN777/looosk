import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALLOWED_CUSTOM_ROLE_PERMISSIONS,
  CUSTOM_ROLE_PERMISSION_GROUPS,
  CUSTOM_ROLE_PERMISSION_LABELS,
  LEGACY_REMOVED_CUSTOM_ROLE_PERMISSIONS,
  normalizeCustomRolePermissions,
} from '../../src/types/crm';
import {
  CROSS_TENANT_FORBIDDEN_PERMISSIONS,
  TeamHubService,
  type TeamCallerContext,
} from '../../src/lib/teamHubService';
import { EncryptedTtlSpool } from '../../src/lib/encryptedTtlSpool';
import type {
  TeamHubByosBundle,
  TeamHubByosPersistenceAdapter,
} from '../../src/lib/serverByosBroker';

function makePersistenceAdapter() {
  const bundles = new Map<string, TeamHubByosBundle>();
  const adapter: TeamHubByosPersistenceAdapter = {
    async getPersistenceMode() {
      return { mode: 'cloud_byos_server_brokered', provider: 'google-drive' };
    },
    async loadTeamHubBundle(workspaceId: string) {
      const b = bundles.get(workspaceId);
      return {
        mode: 'cloud_byos_server_brokered',
        provider: 'google-drive',
        bundle: b ? structuredClone(b) : null,
        teamSettings: null,
      };
    },
    async saveTeamHubBundle(workspaceId: string, bundle: TeamHubByosBundle) {
      bundles.set(workspaceId, structuredClone(bundle));
      return { saved: true, mode: 'cloud_byos_server_brokered', provider: 'google-drive' };
    },
  };
  return { adapter, bundles };
}

describe('Custom Role Builder — Exact 5 Groups / 15 Permissions & Server Enforcement', () => {
  it('defines exactly 5 groups with 4 + 3 + 2 + 3 + 3 = 15 unique permissions', () => {
    expect(CUSTOM_ROLE_PERMISSION_GROUPS).toHaveLength(5);
    expect(CUSTOM_ROLE_PERMISSION_GROUPS.map((g) => g.title)).toEqual([
      'CRM Operations',
      'Team Collaboration',
      'Sales Management',
      'Analytics',
      'Team Administration',
    ]);
    expect(CUSTOM_ROLE_PERMISSION_GROUPS.map((g) => g.permissions.length)).toEqual([
      4, 3, 2, 3, 3,
    ]);

    const flatKeys = CUSTOM_ROLE_PERMISSION_GROUPS.flatMap((g) =>
      g.permissions.map((p) => p.key)
    );
    expect(flatKeys).toHaveLength(15);
    expect(new Set(flatKeys).size).toBe(15);
    expect(flatKeys).toEqual([...ALLOWED_CUSTOM_ROLE_PERMISSIONS]);

    for (const group of CUSTOM_ROLE_PERMISSION_GROUPS) {
      for (const perm of group.permissions) {
        expect(perm.label.trim().length).toBeGreaterThan(0);
        expect(perm.description.trim().length).toBeGreaterThan(0);
        expect(CUSTOM_ROLE_PERMISSION_LABELS[perm.key]).toBe(perm.label);
      }
    }
  });

  it('safely migrates legacy persisted role arrays without escalating privileges', () => {
    const result = normalizeCustomRolePermissions([
      'view_team_overview',
      'manage_leads',
      'manage_billing',
      'manage_team_members',
      'manage_storage_connectors',
      'manage_workspace_settings',
      'view_audit_logs',
      'transfer_workspace_ownership',
      'delete_workspace',
      'share_records',
      'create_leads',
      'share_records',
      'unknown_future_perm',
    ]);

    expect(result.permissions).toEqual(['create_leads', 'share_records']);
    expect(result.removedLegacyPermissions).toEqual(
      expect.arrayContaining([
        ...LEGACY_REMOVED_CUSTOM_ROLE_PERMISSIONS,
        'unknown_future_perm',
      ])
    );
    // Ensure removing manage_leads did NOT auto-grant create_contacts/create_companies/manage_deals
    expect(result.permissions).not.toContain('create_contacts');
    expect(result.permissions).not.toContain('create_companies');
    expect(result.permissions).not.toContain('manage_deals');
    // Ensure removing manage_team_members did NOT auto-grant invite/suspend/manage_custom_roles
    expect(result.permissions).not.toContain('invite_team_members');
    expect(result.permissions).not.toContain('suspend_team_members');
    expect(result.permissions).not.toContain('manage_custom_roles');
  });

  it('updates TeamHubView and demo roles with zero hardcoded legacy permission keys', () => {
    const teamHubSrc = fsSync.readFileSync(
      path.join(process.cwd(), 'src/components/TeamHubView.tsx'),
      'utf8'
    );
    expect(teamHubSrc).toContain('CUSTOM_ROLE_PERMISSION_GROUPS.map');
    expect(teamHubSrc).toContain('role-group-select-all-');
    expect(teamHubSrc).toContain('role-group-clear-all-');
    expect(teamHubSrc).toContain('custom-role-selected-counter');
    expect(teamHubSrc).toContain('of {ALLOWED_CUSTOM_ROLE_PERMISSIONS.length} selected');
    expect(teamHubSrc).not.toContain("'view_team_overview'");
    expect(teamHubSrc).not.toContain("'manage_leads'");
    expect(teamHubSrc).not.toContain("'manage_billing'");

    const crmDataSrc = fsSync.readFileSync(
      path.join(process.cwd(), 'src/hooks/useCrmData.ts'),
      'utf8'
    );
    expect(crmDataSrc).not.toContain("'view_team_overview'");
    expect(crmDataSrc).not.toContain("'manage_leads'");
  });

  describe('TeamHubService backend authorization enforcement', () => {
    let tmpDir: string;
    let spool: EncryptedTtlSpool;
    let svc: TeamHubService;
    let persistence: ReturnType<typeof makePersistenceAdapter>;

    const wsId = 'ws_rbac_15';
    const adminCtx: TeamCallerContext = {
      uid: wsId,
      email: 'owner@acme.test',
      displayName: 'Owner',
      role: 'company_admin',
      companyId: wsId,
    };
    const staffACtx: TeamCallerContext = {
      uid: 'uid_staff_a',
      email: 'alice@acme.test',
      displayName: 'Alice',
      role: 'company_staff',
      companyId: wsId,
    };
    const staffBCtx: TeamCallerContext = {
      uid: 'uid_staff_b',
      email: 'bob@acme.test',
      displayName: 'Bob',
      role: 'company_staff',
      companyId: wsId,
    };

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'veylo-custom-roles-'));
      spool = new EncryptedTtlSpool({
        spoolDir: tmpDir,
        encryptionKeySecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        persistToDisk: false,
      });
      persistence = makePersistenceAdapter();
      svc = new TeamHubService({ spool, byosPersistence: persistence.adapter });

      const invA = svc.createInvite(wsId, adminCtx, { email: staffACtx.email });
      svc.acceptInvite(wsId, invA.code, staffACtx);
      const invB = svc.createInvite(wsId, adminCtx, { email: staffBCtx.email });
      svc.acceptInvite(wsId, invB.code, staffBCtx);
    });

    afterEach(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('rejects unsupported legacy keys (400) and cross-tenant keys (403)', () => {
      expect(() =>
        svc.createOrUpdateCustomRole(wsId, adminCtx, {
          name: 'Bad Legacy',
          permissions: ['manage_billing'],
        })
      ).toThrow(/Unsupported custom role permission/i);

      expect(() =>
        svc.createOrUpdateCustomRole(wsId, adminCtx, {
          name: 'Bad Legacy 2',
          permissions: ['manage_team_members'],
        })
      ).toThrow(/Unsupported custom role permission/i);

      const firstForbidden = Array.from(CROSS_TENANT_FORBIDDEN_PERMISSIONS)[0];
      expect(() =>
        svc.createOrUpdateCustomRole(wsId, adminCtx, {
          name: 'Bad Cross Tenant',
          permissions: [firstForbidden],
        })
      ).toThrow(/restricted to platform operations/i);
    });

    it('enforces invite_team_members and suspend_team_members separately and protects Company Admin', () => {
      const limitedRole = svc.createOrUpdateCustomRole(wsId, adminCtx, {
        name: 'Inviter Only',
        permissions: ['invite_team_members'],
      });
      svc.updateMember(wsId, adminCtx, staffACtx.uid, { customRoleId: limitedRole.id });

      // Can invite & revoke
      const createdInv = svc.createInvite(wsId, staffACtx, { email: 'new@acme.test' });
      expect(createdInv.email).toBe('new@acme.test');
      svc.revokeInvite(wsId, staffACtx, createdInv.id);

      // Cannot suspend without suspend_team_members
      expect(() =>
        svc.updateMember(wsId, staffACtx, staffBCtx.uid, { status: 'suspended' })
      ).toThrow(/Suspend and Reactivate Team Members/i);

      // Now grant suspend_team_members -> can suspend staff B, NEVER Company Admin
      const suspRole = svc.createOrUpdateCustomRole(wsId, adminCtx, {
        name: 'Staff Moderator',
        permissions: ['suspend_team_members'],
      });
      svc.updateMember(wsId, adminCtx, staffACtx.uid, { customRoleId: suspRole.id });
      const suspended = svc.updateMember(wsId, staffACtx, staffBCtx.uid, { status: 'suspended' });
      expect(suspended.status).toBe('suspended');
      const reactivated = svc.updateMember(wsId, staffACtx, staffBCtx.uid, { status: 'active' });
      expect(reactivated.status).toBe('active');

      expect(() =>
        svc.updateMember(wsId, staffACtx, adminCtx.uid, { status: 'suspended' })
      ).toThrow(/Company Owner|Company Admin/i);

      expect(() => svc.createInvite(wsId, staffACtx, { email: 'denied@acme.test' })).toThrow(
        /Invite Team Members/i
      );
    });

    it('enforces anti-escalation for delegated manage_custom_roles', () => {
      const roleManager = svc.createOrUpdateCustomRole(wsId, adminCtx, {
        name: 'Role Manager',
        permissions: ['manage_custom_roles', 'create_leads', 'share_records'],
      });
      svc.updateMember(wsId, adminCtx, staffACtx.uid, { customRoleId: roleManager.id });

      // Can create subset role
      const subRole = svc.createOrUpdateCustomRole(wsId, staffACtx, {
        name: 'Junior SDR',
        permissions: ['create_leads'],
      });
      expect(subRole.permissions).toEqual(['create_leads']);
      svc.updateMember(wsId, staffACtx, staffBCtx.uid, { customRoleId: subRole.id });

      // Cannot escalate beyond own permissions
      expect(() =>
        svc.createOrUpdateCustomRole(wsId, staffACtx, {
          name: 'Escalated',
          permissions: ['create_leads', 'view_company_revenue'],
        })
      ).toThrow(/your role does not include it/i);

      const adminOnlyRole = svc.createOrUpdateCustomRole(wsId, adminCtx, {
        name: 'Revenue Viewer',
        permissions: ['view_company_revenue'],
      });
      expect(() =>
        svc.updateMember(wsId, staffACtx, staffBCtx.uid, { customRoleId: adminOnlyRole.id })
      ).toThrow(/cannot assign a custom role/i);

      expect(() =>
        svc.createInvite(wsId, staffACtx, {
          email: 'sneaky@acme.test',
          customRoleId: adminOnlyRole.id,
        })
      ).toThrow(/Invite Team Members|cannot attach/i);
    });

    it('keeps share_records, accept_assignments, and transfer_records strictly independent', async () => {
      const shareOnly = svc.createOrUpdateCustomRole(wsId, adminCtx, {
        name: 'Sharer Only',
        permissions: ['share_records'],
      });
      const acceptOnly = svc.createOrUpdateCustomRole(wsId, adminCtx, {
        name: 'Acceptor Only',
        permissions: ['accept_assignments'],
      });
      const transferOnly = svc.createOrUpdateCustomRole(wsId, adminCtx, {
        name: 'Transfer Only',
        permissions: ['transfer_records'],
      });

      svc.updateMember(wsId, adminCtx, staffACtx.uid, { customRoleId: shareOnly.id });
      svc.updateMember(wsId, adminCtx, staffBCtx.uid, { customRoleId: acceptOnly.id });

      // Share works with share_records
      const shares = await svc.createScopedShares(wsId, staffACtx, {
        entityType: 'deal',
        entityId: 'deal_1',
        entityLabel: 'Acme Deal',
        scope: 'single',
        recipientUids: [staffBCtx.uid],
        permission: 'view',
        recordPayload: { id: 'deal_1', title: 'Acme Deal', value: 12000 },
      });
      expect(shares).toHaveLength(1);

      // Transfer fails without transfer_records
      await expect(
        svc.initiateOwnershipTransfer(wsId, staffACtx, {
          entityType: 'deal',
          entityId: 'deal_1',
          entityLabel: 'Acme Deal',
          newOwnerUid: staffBCtx.uid,
          recordPayload: { id: 'deal_1', title: 'Acme Deal', value: 12000 },
        })
      ).rejects.toThrow(/Transfer Record Ownership/i);

      // Bob CAN accept because Bob has accept_assignments
      const accepted = await svc.actOnScopedShare(wsId, staffBCtx, shares[0].id, 'accept');
      expect(accepted.coordination.status).toBe('accepted');

      // Staff A with transfer_records ONLY cannot share
      svc.updateMember(wsId, adminCtx, staffACtx.uid, { customRoleId: transferOnly.id });
      await expect(
        svc.createScopedShares(wsId, staffACtx, {
          entityType: 'deal',
          entityId: 'deal_2',
          entityLabel: 'Beta Deal',
          scope: 'single',
          recipientUids: [staffBCtx.uid],
          permission: 'view',
          recordPayload: { id: 'deal_2', title: 'Beta Deal', value: 5000 },
        })
      ).rejects.toThrow(/Share Records/i);

      // But Staff A CAN initiate transfer
      const xf = await svc.initiateOwnershipTransfer(wsId, staffACtx, {
        entityType: 'deal',
        entityId: 'deal_2',
        entityLabel: 'Beta Deal',
        newOwnerUid: staffBCtx.uid,
        recordPayload: { id: 'deal_2', title: 'Beta Deal', value: 5000 },
      });
      expect(xf.status).toBe('awaiting_destination_ack');
    });

    it('gates assign_leads (manager_selected), view_team_performance, and view_company_revenue', () => {
      const noSalesRole = svc.createOrUpdateCustomRole(wsId, adminCtx, {
        name: 'Basic Staff Role',
        permissions: ['create_leads'],
      });
      svc.updateMember(wsId, adminCtx, staffACtx.uid, { customRoleId: noSalesRole.id });

      expect(() =>
        svc.assignLead(wsId, staffACtx, {
          leadId: 'lead_1',
          leadName: 'Lead One',
          leadEmail: 'lead1@test.com',
          mode: 'manager_selected',
          assigneeUid: staffBCtx.uid,
        })
      ).toThrow(/Assign and Route Inbound Leads/i);

      svc.recordMemberAttestation(wsId, staffACtx, {
        closedWonValue: 15000,
        closedWonCount: 1,
        openPipelineValue: 8000,
        openDealsCount: 2,
        contactsCount: 10,
        activitiesCompletedCount: 4,
      });
      svc.recordMemberAttestation(wsId, staffBCtx, {
        closedWonValue: 45000,
        closedWonCount: 3,
        openPipelineValue: 22000,
        openDealsCount: 4,
        contactsCount: 20,
        activitiesCompletedCount: 9,
      });

      const perfLimited = svc.getTeamPerformanceSummary(wsId, staffACtx);
      expect(perfLimited.revenueRedacted).toBe(true);
      expect(perfLimited.totalClosedWonValue).toBe(0);
      expect(perfLimited.totalOpenPipelineValue).toBe(0);
      expect(perfLimited.members).toHaveLength(1);
      expect(perfLimited.members[0].uid).toBe(staffACtx.uid);

      const managerRole = svc.createOrUpdateCustomRole(wsId, adminCtx, {
        name: 'Sales Manager',
        permissions: ['assign_leads', 'view_team_performance', 'view_company_revenue'],
      });
      svc.updateMember(wsId, adminCtx, staffACtx.uid, { customRoleId: managerRole.id });

      const assigned = svc.assignLead(wsId, staffACtx, {
        leadId: 'lead_1',
        leadName: 'Lead One',
        leadEmail: 'lead1@test.com',
        mode: 'manager_selected',
        assigneeUid: staffBCtx.uid,
      });
      expect(assigned.assignedToUid).toBe(staffBCtx.uid);

      const perfFull = svc.getTeamPerformanceSummary(wsId, staffACtx);
      expect(perfFull.revenueRedacted).toBeUndefined();
      expect(perfFull.members).toHaveLength(2);
      expect(perfFull.totalClosedWonValue).toBe(60000);
      expect(perfFull.totalOpenPipelineValue).toBe(30000);
    });

    it('returns effectivePermissions accurately and strips legacy persisted keys', () => {
      const adminEff = svc.getEffectivePermissions(wsId, adminCtx);
      expect(adminEff.isCompanyAdmin).toBe(true);
      expect(adminEff.permissions).toHaveLength(15);

      const customRole = svc.createOrUpdateCustomRole(wsId, adminCtx, {
        name: 'Exporter',
        permissions: ['export_reports', 'view_team_performance'],
      });
      svc.updateMember(wsId, adminCtx, staffACtx.uid, { customRoleId: customRole.id });

      const staffEff = svc.getEffectivePermissions(wsId, staffACtx);
      expect(staffEff.isCompanyAdmin).toBe(false);
      expect(staffEff.hasCustomRole).toBe(true);
      expect(staffEff.permissions).toEqual(['view_team_performance', 'export_reports']);
    });
  });
});
