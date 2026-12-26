import { PGlite } from '@electric-sql/pglite';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';
import { runPostgresSyncMigrations } from '../../src/lib/postgresMigrations';
import { createPgliteExecutor } from '../../src/lib/postgresPool';

const WS_ID = 'ws_custom_roles_api';

const CALLERS: Record<string, VerifiedCaller> = {
  'tok-admin': {
    uid: WS_ID,
    email: 'owner@roles.test',
    displayName: 'Workspace Owner',
    emailVerified: true,
    companyId: WS_ID,
    role: 'company_admin',
  },
  'tok-staff-a': {
    uid: 'uid_staff_a',
    email: 'alice@roles.test',
    displayName: 'Alice Staff',
    emailVerified: true,
    companyId: WS_ID,
    role: 'company_staff',
  },
  'tok-staff-b': {
    uid: 'uid_staff_b',
    email: 'bob@roles.test',
    displayName: 'Bob Staff',
    emailVerified: true,
    companyId: WS_ID,
    role: 'company_staff',
  },
};

describe('Custom Role End-to-End API Route Enforcement', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined);
    }
  });

  async function setupApp() {
    const pglite = new PGlite();
    const pgExecutor = createPgliteExecutor(pglite);
    await runPostgresSyncMigrations(pgExecutor);

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: false,
      postgresExecutor: pgExecutor,
      startArchiveScheduler: false,
      firestoreApi: {
        verifyToken: async (token) => CALLERS[token] ?? null,
      },
    });

    cleanups.push(async () => {
      await (app.locals.syncSseBroker as { close?: () => void } | undefined)?.close?.();
      await pgExecutor.drain();
    });

    // Seed Staff A & Staff B as active workspace members via invites
    const invARes = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/invites`)
      .set('Authorization', 'Bearer tok-admin')
      .send({ email: 'alice@roles.test' });
    expect(invARes.status).toBe(201);
    const redeemA = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/invites/redeem`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ code: invARes.body.invite.code, displayName: 'Alice Staff' });
    expect(redeemA.status).toBe(200);

    const invBRes = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/invites`)
      .set('Authorization', 'Bearer tok-admin')
      .send({ email: 'bob@roles.test' });
    expect(invBRes.status).toBe(201);
    const redeemB = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/invites/redeem`)
      .set('Authorization', 'Bearer tok-staff-b')
      .send({ code: invBRes.body.invite.code, displayName: 'Bob Staff' });
    expect(redeemB.status).toBe(200);

    return { app };
  }

  it('enforces delegated Team Administration routes with strict anti-escalation & owner protection', async () => {
    const { app } = await setupApp();

    // Unassigned Staff B cannot invite, suspend, or manage custom roles
    const unassignedInvite = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/invites`)
      .set('Authorization', 'Bearer tok-staff-b')
      .send({ email: 'denied@roles.test' });
    expect(unassignedInvite.status).toBe(403);

    const unassignedRole = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/custom-roles`)
      .set('Authorization', 'Bearer tok-staff-b')
      .send({ name: 'Rogue', permissions: ['create_leads'] });
    expect(unassignedRole.status).toBe(403);

    // Admin creates a delegated admin-ops role
    const delegatedRoleRes = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/custom-roles`)
      .set('Authorization', 'Bearer tok-admin')
      .send({
        name: 'Team Coordinator',
        permissions: [
          'invite_team_members',
          'suspend_team_members',
          'manage_custom_roles',
          'create_leads',
        ],
      });
    expect(delegatedRoleRes.status).toBe(201);
    const delegatedRoleId = delegatedRoleRes.body.role.id as string;

    const adminOnlyRoleRes = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/custom-roles`)
      .set('Authorization', 'Bearer tok-admin')
      .send({
        name: 'Executive Revenue',
        permissions: ['view_company_revenue', 'export_reports'],
      });
    expect(adminOnlyRoleRes.status).toBe(201);
    const adminOnlyRoleId = adminOnlyRoleRes.body.role.id as string;

    // Assign Coordinator role to Staff A
    const assignARes = await request(app)
      .patch(`/api/workspaces/${WS_ID}/team/members/uid_staff_a`)
      .set('Authorization', 'Bearer tok-admin')
      .send({ customRoleId: delegatedRoleId });
    expect(assignARes.status).toBe(200);

    // Staff A CAN create and revoke an invite
    const delegatedInviteRes = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/invites`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ email: 'newrep@roles.test' });
    expect(delegatedInviteRes.status).toBe(201);

    const revokeInviteRes = await request(app)
      .delete(`/api/workspaces/${WS_ID}/team/invites/${delegatedInviteRes.body.invite.id}`)
      .set('Authorization', 'Bearer tok-staff-a');
    expect(revokeInviteRes.status).toBe(200);

    // Staff A CAN suspend and reactivate Staff B, CANNOT suspend Company Owner
    const suspB = await request(app)
      .patch(`/api/workspaces/${WS_ID}/team/members/uid_staff_b`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ status: 'suspended' });
    expect(suspB.status).toBe(200);
    expect(suspB.body.member.status).toBe('suspended');

    const reactivateB = await request(app)
      .patch(`/api/workspaces/${WS_ID}/team/members/uid_staff_b`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ status: 'active' });
    expect(reactivateB.status).toBe(200);
    expect(reactivateB.body.member.status).toBe('active');

    const suspOwner = await request(app)
      .patch(`/api/workspaces/${WS_ID}/team/members/${WS_ID}`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ status: 'suspended' });
    expect(suspOwner.status).toBe(403);

    // Staff A CAN create & delete subset custom role, CANNOT escalate beyond own permissions
    const subsetRole = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/custom-roles`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ name: 'Lead Creator', permissions: ['create_leads'] });
    expect(subsetRole.status).toBe(201);

    const escalatedRole = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/custom-roles`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ name: 'Escalated', permissions: ['create_leads', 'view_company_revenue'] });
    expect(escalatedRole.status).toBe(403);

    const assignEscalated = await request(app)
      .patch(`/api/workspaces/${WS_ID}/team/members/uid_staff_b`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ customRoleId: adminOnlyRoleId });
    expect(assignEscalated.status).toBe(403);

    const deleteSubset = await request(app)
      .delete(`/api/workspaces/${WS_ID}/team/custom-roles/${subsetRole.body.role.id}`)
      .set('Authorization', 'Bearer tok-staff-a');
    expect(deleteSubset.status).toBe(200);

    // Staff A CANNOT edit team settings or hit emergency-suspend (remain Admin-only)
    const staffSettings = await request(app)
      .put(`/api/workspaces/${WS_ID}/team/settings`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ staffVisibilityMode: 'assigned' });
    expect(staffSettings.status).toBe(403);

    const staffEmergency = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/members/uid_staff_b/emergency-suspend`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({ operationId: 'op_es_1', reason: 'Attempt bypass' });
    expect(staffEmergency.status).toBe(403);
  });

  it('enforces export_reports authorization and CRM/ownership custom role rules on /sync/operations', async () => {
    const { app } = await setupApp();

    // Create a Leads-only custom role (no create_contacts, create_companies, manage_deals, assign_leads, transfer_records, export_reports, manage_sales_pipeline)
    const leadsOnlyRoleRes = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/custom-roles`)
      .set('Authorization', 'Bearer tok-admin')
      .send({
        name: 'Inbound SDR',
        permissions: ['create_leads'],
      });
    expect(leadsOnlyRoleRes.status).toBe(201);
    const leadsOnlyRoleId = leadsOnlyRoleRes.body.role.id as string;

    await request(app)
      .patch(`/api/workspaces/${WS_ID}/team/members/uid_staff_a`)
      .set('Authorization', 'Bearer tok-admin')
      .send({ customRoleId: leadsOnlyRoleId });

    // Report export authorization fails without export_reports, succeeds for Admin & baseline Staff B
    const exportDenied = await request(app)
      .post(`/api/workspaces/${WS_ID}/reports/authorize-export`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({});
    expect(exportDenied.status).toBe(403);
    expect(exportDenied.body.code).toBe('CUSTOM_ROLE_FORBIDDEN');
    expect(exportDenied.body.permission).toBe('export_reports');

    const exportAllowedBaseline = await request(app)
      .post(`/api/workspaces/${WS_ID}/reports/authorize-export`)
      .set('Authorization', 'Bearer tok-staff-b')
      .send({});
    expect(exportAllowedBaseline.status).toBe(200);

    // Staff A CAN create a Lead contact via PostgreSQL sync
    const leadCreate = await request(app)
      .post(`/api/workspaces/${WS_ID}/sync/operations`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_lead_ok',
        module: 'contacts',
        recordId: 'lead_1',
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: 'lead_1',
          firstName: 'Lead',
          lastName: 'One',
          lifecycleStage: 'Lead',
          ownerId: 'uid_staff_a',
        },
      });
    expect(leadCreate.status).toBe(200);

    // Staff A CANNOT create a Customer Contact (403 create_contacts)
    const contactCreateDenied = await request(app)
      .post(`/api/workspaces/${WS_ID}/sync/operations`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_contact_denied',
        module: 'contacts',
        recordId: 'ct_1',
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: 'ct_1',
          firstName: 'Cust',
          lastName: 'One',
          lifecycleStage: 'Customer',
          ownerId: 'uid_staff_a',
        },
      });
    expect(contactCreateDenied.status).toBe(403);
    expect(contactCreateDenied.body.permission).toBe('create_contacts');

    // Staff A CANNOT create a Company (403 create_companies)
    const companyCreateDenied = await request(app)
      .post(`/api/workspaces/${WS_ID}/sync/operations`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_co_denied',
        module: 'companies',
        recordId: 'co_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'co_1', name: 'Denied Co', ownerId: 'uid_staff_a' },
      });
    expect(companyCreateDenied.status).toBe(403);
    expect(companyCreateDenied.body.permission).toBe('create_companies');

    // Staff A CANNOT create a Deal (403 manage_deals)
    const dealCreateDenied = await request(app)
      .post(`/api/workspaces/${WS_ID}/sync/operations`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_deal_denied',
        module: 'deals',
        recordId: 'dl_1',
        opType: 'create',
        baseRevision: 0,
        payload: { id: 'dl_1', title: 'Denied Deal', value: 1000, status: 'Open', ownerId: 'uid_staff_a' },
      });
    expect(dealCreateDenied.status).toBe(403);
    expect(dealCreateDenied.body.permission).toBe('manage_deals');

    // Staff A CANNOT change sales pipeline settings (403 manage_sales_pipeline)
    const pipelineDenied = await request(app)
      .post(`/api/workspaces/${WS_ID}/sync/operations`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_pipe_denied',
        module: 'workspace',
        recordId: WS_ID,
        opType: 'settings_update',
        baseRevision: 0,
        changedFields: ['pipelines'],
        payload: { id: WS_ID, pipelines: [] },
      });
    expect(pipelineDenied.status).toBe(403);
    expect(pipelineDenied.body.permission).toBe('manage_sales_pipeline');

    // Staff A CANNOT reassign lead_1 ownerId to uid_staff_b without assign_leads/transfer_records
    const reassignLeadDenied = await request(app)
      .post(`/api/workspaces/${WS_ID}/sync/operations`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_lead_reassign_denied',
        module: 'contacts',
        recordId: 'lead_1',
        opType: 'update',
        baseRevision: 1,
        changedFields: ['ownerId'],
        payload: {
          id: 'lead_1',
          firstName: 'Lead',
          lastName: 'One',
          lifecycleStage: 'Lead',
          ownerId: 'uid_staff_b',
        },
      });
    expect(reassignLeadDenied.status).toBe(403);
    expect(reassignLeadDenied.body.permission).toBe('assign_leads');

    // Admin grants Staff A assign_leads + export_reports -> now lead reassignment AND report export succeed!
    const updatedRoleRes = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/custom-roles`)
      .set('Authorization', 'Bearer tok-admin')
      .send({
        id: leadsOnlyRoleId,
        name: 'Inbound SDR + Routing',
        permissions: ['create_leads', 'assign_leads', 'export_reports'],
      });
    expect(updatedRoleRes.status).toBe(201);

    const exportAllowedAfterGrant = await request(app)
      .post(`/api/workspaces/${WS_ID}/reports/authorize-export`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({});
    expect(exportAllowedAfterGrant.status).toBe(200);

    const reassignLeadAllowed = await request(app)
      .post(`/api/workspaces/${WS_ID}/sync/operations`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_lead_reassign_ok',
        module: 'contacts',
        recordId: 'lead_1',
        opType: 'update',
        baseRevision: 1,
        changedFields: ['ownerId'],
        payload: {
          id: 'lead_1',
          firstName: 'Lead',
          lastName: 'One',
          lifecycleStage: 'Lead',
          ownerId: 'uid_staff_b',
        },
      });
    expect(reassignLeadAllowed.status).toBe(200);

    // Non-lead deal ownership transfer still rejected without transfer_records
    const adminDeal = await request(app)
      .post(`/api/workspaces/${WS_ID}/sync/operations`)
      .set('Authorization', 'Bearer tok-admin')
      .send({
        operationId: 'op_admin_deal_1',
        module: 'deals',
        recordId: 'dl_transfer_1',
        opType: 'create',
        baseRevision: 0,
        payload: {
          id: 'dl_transfer_1',
          title: 'Admin Deal',
          value: 4500,
          status: 'Open',
          ownerId: 'uid_staff_a',
        },
      });
    expect(adminDeal.status).toBe(200);

    // Grant manage_deals too so we prove assign_leads + manage_deals alone still blocks non-lead deal transfer without transfer_records
    const grantManageDealsRes = await request(app)
      .post(`/api/workspaces/${WS_ID}/team/custom-roles`)
      .set('Authorization', 'Bearer tok-admin')
      .send({
        id: leadsOnlyRoleId,
        name: 'Sales Rep Without Transfer',
        permissions: ['create_leads', 'assign_leads', 'export_reports', 'manage_deals'],
      });
    expect(grantManageDealsRes.status).toBe(201);

    const dealTransferDenied = await request(app)
      .post(`/api/workspaces/${WS_ID}/sync/operations`)
      .set('Authorization', 'Bearer tok-staff-a')
      .send({
        operationId: 'op_deal_transfer_denied',
        module: 'deals',
        recordId: 'dl_transfer_1',
        opType: 'update',
        baseRevision: 1,
        changedFields: ['ownerId'],
        payload: {
          id: 'dl_transfer_1',
          title: 'Admin Deal',
          value: 4500,
          status: 'Open',
          ownerId: 'uid_staff_b',
        },
      });
    expect(dealTransferDenied.status).toBe(403);
    expect(dealTransferDenied.body.permission).toBe('transfer_records');
  });
});
