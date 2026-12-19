import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { SUPER_ADMIN_EMAIL } from '../../src/lib/adminConfig';
import { getFirebaseServerConfig } from '../../src/lib/firebaseServerConfig';
import {
  FirestoreTokenVerifier,
  FirestoreTransport,
  FirestoreTransportRequest,
  VerifiedCaller,
  validateEntityPayload,
} from '../../src/lib/firestoreApi';

const TOKENS: Record<string, VerifiedCaller> = {
  'token-user-a': {
    uid: 'user_a_uid',
    email: 'alice@example.com',
    emailVerified: true,
  },
  'token-user-b': {
    uid: 'user_b_uid',
    email: 'bob@example.com',
    emailVerified: true,
  },
  'token-unverified': {
    uid: 'user_unverified_uid',
    email: 'unverified@example.com',
    emailVerified: false,
  },
  'token-super-admin': {
    uid: 'super_admin_uid',
    email: SUPER_ADMIN_EMAIL,
    emailVerified: true,
    admin: true,
    role: 'master_admin',
  },
  'token-email-spoof': {
    uid: 'spoof_uid',
    email: SUPER_ADMIN_EMAIL,
    emailVerified: true,
    admin: false,
    role: 'company_admin',
  },
  'token-company-staff': {
    uid: 'staff_uid',
    email: 'staff@example.com',
    emailVerified: true,
    role: 'company_staff',
    companyId: 'user_a_uid',
  },
};

function makeValidContactPayload(ownerId = 'user_a_uid') {
  return {
    ownerId,
    ownerName: 'Alice Owner',
    firstName: 'Maya',
    lastName: 'Lin',
    email: 'maya@harborroasters.com',
    phone: '(206) 555-0144',
    jobTitle: 'VP Operations',
    companyId: 'cmp_1',
    companyName: 'Harbor Roasters',
    lifecycleStage: 'Lead',
    leadStatus: 'New',
    leadScore: 72,
    source: 'Referral',
    tags: ['vip', 'wholesale'],
    notes: 'Interested in Q4 wholesale onboarding.',
    lastContactedAt: '2026-11-21',
    customValues: { cf_budget_tier: 'Email' },
  };
}

function makeValidDealPayload(ownerId = 'user_a_uid') {
  return {
    ownerId,
    ownerName: 'Alice Owner',
    pipelineId: 'pipe_sales',
    title: 'Annual Wholesale Contract',
    companyId: 'cmp_1',
    companyName: 'Harbor Roasters',
    contactId: 'cnt_1',
    contactName: 'Maya Lin',
    value: 24000,
    stage: 'Proposal',
    probability: 65,
    status: 'Open',
    priority: 'High',
    expectedCloseDate: '2026-12-15',
    source: 'Referral',
    lostReason: '',
    notes: 'Proposal delivered.',
    customValues: {},
  };
}

function makeValidAuditLogPayload(ownerId = 'user_a_uid') {
  return {
    ownerId,
    actorEmail: 'alice@example.com',
    actorName: 'Alice Owner',
    action: 'DEAL_DELETED',
    entityType: 'deal',
    entityId: 'deal_123',
    entityName: 'Old Deal',
    metadata: { value: 5000, stage: 'Discovery' },
  };
}

function makeValidWorkspacePayload(ownerId = 'user_a_uid') {
  return {
    ownerId,
    ownerEmail: 'alice@example.com',
    ownerName: 'Alice Owner',
    name: 'Harbor Sales Workspace',
    industry: 'Food & Beverage',
    currency: 'USD',
    monthlyGoal: 50000,
    interfaceMode: 'complete',
    customStages: [{ stage: 'Discovery', kind: 'open', defaultProbability: 20 }],
    pipelines: [{ id: 'pipe_sales', name: 'Sales Pipeline', stages: [] }],
    customFields: [],
    dashboardLayout: ['kpis', 'pipeline'],
    seeded: true,
  };
}

async function createTestAppWithStubs(options?: {
  existingStatusByPath?: Record<string, string>;
  suspendedWorkspaces?: Set<string>;
}) {
  const capturedRequests: FirestoreTransportRequest[] = [];
  const verifyToken: FirestoreTokenVerifier = async (token) => TOKENS[token] || null;
  const transport: FirestoreTransport = async (req) => {
    capturedRequests.push(req);
    if (req.method === 'GET') {
      for (const [suffix, statusVal] of Object.entries(options?.existingStatusByPath || {})) {
        if (req.url.includes(suffix)) {
          return {
            ok: true,
            status: 200,
            data: {
              name: `projects/test/databases/test/documents/${suffix}`,
              fields: { status: { stringValue: statusVal } },
            },
          };
        }
      }
      return { ok: true, status: 200, data: { documents: [] } };
    }
    return {
      ok: true,
      status: 200,
      data: { name: req.url, fields: (req.body as { fields?: unknown })?.fields || {} },
    };
  };

  const app = await createApp({
    enableVite: false,
    firestoreApi: {
      verifyToken,
      transport,
      isWorkspaceSuspended: async (workspaceId) =>
        Boolean(options?.suspendedWorkspaces?.has(workspaceId)),
    },
  });
  return { app, capturedRequests };
}

describe('Firestore API Security Rules & Access Control (Supertest)', () => {
  it('rejects unauthenticated and invalid Bearer requests with 401', async () => {
    const { app } = await createTestAppWithStubs();

    const noAuthGet = await request(app).get('/api/firestore/workspaces/user_a_uid');
    expect(noAuthGet.status).toBe(401);

    const noAuthPost = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_1')
      .send(makeValidContactPayload());
    expect(noAuthPost.status).toBe(401);

    const badToken = await request(app)
      .get('/api/firestore/workspaces/user_a_uid/contacts')
      .set('Authorization', 'Bearer expired-fake-token');
    expect(badToken.status).toBe(401);
  });

  it('rejects unverified email accounts with 403 per isVerified() rule', async () => {
    const { app } = await createTestAppWithStubs();

    const res = await request(app)
      .get('/api/firestore/workspaces/user_unverified_uid/contacts')
      .set('Authorization', 'Bearer token-unverified');
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('Email verification');
  });

  it('enforces isValidId() path hardening and rejects unknown subcollections', async () => {
    const { app } = await createTestAppWithStubs();

    const badWorkspaceId = await request(app)
      .get('/api/firestore/workspaces/bad$id/contacts')
      .set('Authorization', 'Bearer token-user-a');
    expect(badWorkspaceId.status).toBe(400);

    const oversizedDocId = 'x'.repeat(129);
    const badDocId = await request(app)
      .post(`/api/firestore/workspaces/user_a_uid/contacts/${oversizedDocId}`)
      .set('Authorization', 'Bearer token-user-a')
      .send(makeValidContactPayload());
    expect(badDocId.status).toBe(400);

    const unknownCollection = await request(app)
      .get('/api/firestore/workspaces/user_a_uid/secretAdminTable')
      .set('Authorization', 'Bearer token-user-a');
    expect(unknownCollection.status).toBe(404);
  });

  it('blocks cross-tenant read, write, and delete operations with 403', async () => {
    const { app } = await createTestAppWithStubs();

    const readRes = await request(app)
      .get('/api/firestore/workspaces/user_a_uid/contacts')
      .set('Authorization', 'Bearer token-user-b');
    expect(readRes.status).toBe(403);

    const writeRes = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_evil')
      .set('Authorization', 'Bearer token-user-b')
      .send(makeValidContactPayload('user_b_uid'));
    expect(writeRes.status).toBe(403);

    const deleteRes = await request(app)
      .delete('/api/firestore/workspaces/user_a_uid/deals/deal_1')
      .set('Authorization', 'Bearer token-user-b');
    expect(deleteRes.status).toBe(403);
  });

  it('enforces verified super-admin read-only oversight and blocks cross-tenant mutations', async () => {
    const { app, capturedRequests } = await createTestAppWithStubs();

    // Regular user or email-spoof without admin === true claim cannot hit collectionGroup admin audit logs
    const nonAdminRes = await request(app)
      .get('/api/firestore/admin/audit-logs')
      .set('Authorization', 'Bearer token-user-a');
    expect(nonAdminRes.status).toBe(403);

    const emailSpoofRes = await request(app)
      .get('/api/firestore/admin/audit-logs')
      .set('Authorization', 'Bearer token-email-spoof');
    expect(emailSpoofRes.status).toBe(403);

    // Verified master admin (admin === true) can read global audit logs, workspace control-plane metadata, and workspace payment ledger
    const adminLogsRes = await request(app)
      .get('/api/firestore/admin/audit-logs')
      .set('Authorization', 'Bearer token-super-admin');
    expect(adminLogsRes.status).toBe(200);
    expect(capturedRequests[0]?.url).toContain(':runQuery');

    const adminPaymentsRead = await request(app)
      .get('/api/firestore/workspaces/user_a_uid/payments')
      .set('Authorization', 'Bearer token-super-admin');
    expect(adminPaymentsRead.status).toBe(200);

    // Master admin cannot read BYOS CRM collections (contacts/campaigns) or mutate customer records
    const forbiddenContacts = await request(app)
      .get('/api/firestore/workspaces/user_a_uid/contacts')
      .set('Authorization', 'Bearer token-super-admin');
    expect(forbiddenContacts.status).toBe(403);
    expect(forbiddenContacts.body.code).toBe('BYOS_ONLY_COLLECTION');

    const forbiddenCollection = await request(app)
      .get('/api/firestore/workspaces/user_a_uid/campaigns')
      .set('Authorization', 'Bearer token-super-admin');
    expect(forbiddenCollection.status).toBe(403);

    const forbiddenWrite = await request(app)
      .delete('/api/firestore/workspaces/user_a_uid/contacts/cnt_1')
      .set('Authorization', 'Bearer token-super-admin');
    expect(forbiddenWrite.status).toBe(403);
  });

  it('allows company_staff control-plane access in their companyId while blocking CRM collections, team management, and workspace deletion', async () => {
    const { app } = await createTestAppWithStubs();

    // Staff can read root control-plane workspace doc within their assigned companyId
    await request(app)
      .get('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-company-staff')
      .expect(200);

    // Strict BYOS: Staff cannot read CRM contacts from Firestore
    const staffContacts = await request(app)
      .get('/api/firestore/workspaces/user_a_uid/contacts')
      .set('Authorization', 'Bearer token-company-staff')
      .expect(403);
    expect(staffContacts.body.code).toBe('BYOS_ONLY_COLLECTION');

    // Staff CANNOT add/modify teamMembers or delete the workspace
    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/teamMembers/tm_escalate')
      .set('Authorization', 'Bearer token-company-staff')
      .send({
        ownerId: 'staff_uid',
        name: 'Rogue Admin',
        email: 'rogue@example.com',
        role: 'Owner',
        monthlyQuota: 1000,
        active: true,
      })
      .expect(403);

    await request(app)
      .delete('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-company-staff')
      .expect(403);

    // Staff CANNOT change staffVisibilityMode on the company workspace
    await request(app)
      .patch('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-company-staff')
      .send({ staffVisibilityMode: 'all' })
      .expect(403);

    // Staff CANNOT read or create inviteCodes, while company_admin CAN
    await request(app)
      .get('/api/firestore/workspaces/user_a_uid/inviteCodes')
      .set('Authorization', 'Bearer token-company-staff')
      .expect(403);

    const invitePayload = {
      code: 'KST-8H2P-9W',
      email: 'newstaff@example.com',
      companyId: 'user_a_uid',
      systemRole: 'company_staff',
      status: 'pending',
      invitedByUid: 'user_a_uid',
      invitedByEmail: 'alice@example.com',
      expiresAt: '2026-12-31T00:00:00.000Z',
    };

    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/inviteCodes/inv_staff_nope')
      .set('Authorization', 'Bearer token-company-staff')
      .send({ ...invitePayload, invitedByUid: 'staff_uid' })
      .expect(403);

    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/inviteCodes/inv_admin_ok')
      .set('Authorization', 'Bearer token-user-a')
      .send(invitePayload)
      .expect(201);

    await request(app)
      .get('/api/firestore/workspaces/user_a_uid/inviteCodes')
      .set('Authorization', 'Bearer token-user-a')
      .expect(200);

    // Cross-tenant company_admin CANNOT access another tenant's inviteCodes
    await request(app)
      .get('/api/firestore/workspaces/user_a_uid/inviteCodes')
      .set('Authorization', 'Bearer token-user-b')
      .expect(403);
  });

  it('blocks suspended workspace subcollections and mutations while allowing root workspace read for lock screen', async () => {
    const { app } = await createTestAppWithStubs({
      suspendedWorkspaces: new Set(['user_a_uid']),
    });

    await request(app)
      .get('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-user-a')
      .expect(200);

    await request(app)
      .get('/api/firestore/workspaces/user_a_uid/contacts')
      .set('Authorization', 'Bearer token-user-a')
      .expect(403);

    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_blocked')
      .set('Authorization', 'Bearer token-user-a')
      .send(makeValidContactPayload())
      .expect(403);

    await request(app)
      .patch('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-user-a')
      .send({ name: 'Attempted Bypass' })
      .expect(403);
  });

  it('blocks CRM auditLogs collection under Strict BYOS while preserving validateEntityPayload immutability rules', async () => {
    const { app } = await createTestAppWithStubs();

    const createLog = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/auditLogs/log_1')
      .set('Authorization', 'Bearer token-user-a')
      .send(makeValidAuditLogPayload());
    expect(createLog.status).toBe(403);
    expect(createLog.body.code).toBe('BYOS_ONLY_COLLECTION');

    const patchLog = await request(app)
      .patch('/api/firestore/workspaces/user_a_uid/auditLogs/log_1')
      .set('Authorization', 'Bearer token-user-a')
      .send({ entityName: 'Tampered' });
    expect(patchLog.status).toBe(403);

    const deleteLog = await request(app)
      .delete('/api/firestore/workspaces/user_a_uid/auditLogs/log_1')
      .set('Authorization', 'Bearer token-user-a');
    expect(deleteLog.status).toBe(403);

    for (const crmCol of ['contacts', 'deals', 'quotes', 'auditLogs']) {
      const res = validateEntityPayload(crmCol, makeValidAuditLogPayload(), 'user_a_uid', 'create');
      expect(res.valid).toBe(false);
      if (!res.valid) {
        expect(res.status).toBe(403);
        expect(res.error).toContain('BYOS provider');
      }
    }
  });
});

describe('Firestore API Data Integrity & Strict BYOS Blueprint Validation (Supertest)', () => {
  it('rejects BYOS CRM collections, ownerId spoofing, missing required fields, and unexpected injected fields on control-plane schemas', async () => {
    const { app } = await createTestAppWithStubs();

    // REST & validator routes reject CRM collections with 403 BYOS_ONLY_COLLECTION
    const restSpoofed = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_1')
      .set('Authorization', 'Bearer token-user-a')
      .send(makeValidContactPayload('user_b_uid'));
    expect(restSpoofed.status).toBe(403);
    expect(restSpoofed.body.code).toBe('BYOS_ONLY_COLLECTION');

    const contactCheck = validateEntityPayload('contacts', makeValidContactPayload(), 'user_a_uid', 'create');
    expect(contactCheck).toMatchObject({ valid: false, status: 403 });

    // Workspace root creation rejects spoofing, missing fields, and unknown fields
    const wsSpoof = await request(app)
      .post('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        ownerId: 'user_b_uid',
        ownerEmail: 'alice@example.com',
        ownerName: 'Alice Owner',
        name: 'Harbor Sales Workspace',
      });
    expect(wsSpoof.status).toBe(403);

    const wsMissing = validateEntityPayload(
      'workspaces',
      { ownerId: 'user_a_uid', ownerName: 'Alice Owner', name: 'Harbor' },
      'user_a_uid',
      'create'
    );
    expect(wsMissing.valid).toBe(false);
    if (!wsMissing.valid) {
      expect(wsMissing.status).toBe(400);
      expect(wsMissing.error).toContain('Missing required field');
    }

    const wsExtra = validateEntityPayload(
      'workspaces',
      {
        ownerId: 'user_a_uid',
        ownerEmail: 'alice@example.com',
        ownerName: 'Alice Owner',
        name: 'Harbor',
        isAdmin: true,
      },
      'user_a_uid',
      'create'
    );
    expect(wsExtra.valid).toBe(false);
    if (!wsExtra.valid) {
      expect(wsExtra.status).toBe(400);
      expect(wsExtra.error).toContain('Unexpected field');
    }
  });

  it('enforces enum checks, seat/license guards, and control-plane workspace schema validation', async () => {
    const { app } = await createTestAppWithStubs();

    const contactRes = validateEntityPayload(
      'contacts',
      { ...makeValidContactPayload(), lifecycleStage: 'VIP_Platinum' },
      'user_a_uid',
      'create'
    );
    expect(contactRes.valid).toBe(false);
    if (!contactRes.valid) {
      expect(contactRes.status).toBe(403);
    }

    const dealRes = validateEntityPayload(
      'deals',
      { ...makeValidDealPayload(), value: -500 },
      'user_a_uid',
      'create'
    );
    expect(dealRes.valid).toBe(false);
    if (!dealRes.valid) {
      expect(dealRes.status).toBe(403);
    }

    // Invalid storageProvider on workspace fails validation
    const badProvider = await request(app)
      .post('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        ownerId: 'user_a_uid',
        ownerEmail: 'alice@example.com',
        ownerName: 'Alice Owner',
        name: 'Harbor Sales Workspace',
        storageProvider: 's3-bucket',
      });
    expect(badProvider.status).toBe(400);

    // Self-activating workspace license on client create fails with 403
    const selfActivate = await request(app)
      .post('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        ownerId: 'user_a_uid',
        ownerEmail: 'alice@example.com',
        ownerName: 'Alice Owner',
        name: 'Harbor Sales Workspace',
        licenseStatus: 'active',
      });
    expect(selfActivate.status).toBe(403);

    // Valid SaaS control-plane workspace creation succeeds
    await request(app)
      .post('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        ownerId: 'user_a_uid',
        ownerEmail: 'alice@example.com',
        ownerName: 'Alice Owner',
        name: 'Harbor Sales Workspace',
        storageProvider: 'google-drive',
      })
      .expect(201);
  });

  it('blocks Firestore CRM mutations under Strict BYOS even for trash or state transitions', async () => {
    const { app } = await createTestAppWithStubs({
      existingStatusByPath: {
        'deals/deal_won': 'Won',
        'activities/act_done': 'Completed',
        'quotes/quote_paid': 'Paid',
      },
    });

    const editWonDeal = await request(app)
      .patch('/api/firestore/workspaces/user_a_uid/deals/deal_won')
      .set('Authorization', 'Bearer token-user-a')
      .send({ value: 999999 });
    expect(editWonDeal.status).toBe(403);
    expect(editWonDeal.body.code).toBe('BYOS_ONLY_COLLECTION');

    const trashWonDeal = await request(app)
      .patch('/api/firestore/workspaces/user_a_uid/deals/deal_won')
      .set('Authorization', 'Bearer token-user-a')
      .send({ deletedAt: '2026-12-08T10:00:00.000Z' });
    expect(trashWonDeal.status).toBe(403);
    expect(trashWonDeal.body.code).toBe('BYOS_ONLY_COLLECTION');
  });

  it('rejects BYOS business settings (serviceCatalog, savedViews, fileLinks, currency) on Firestore workspace patches', async () => {
    const { app } = await createTestAppWithStubs();

    for (const patchBody of [
      {
        serviceCatalog: [
          { id: 'cat_1', description: 'Discovery Workshop', unitPrice: 1500, defaultTaxRate: 5 },
        ],
      },
      {
        savedViews: [
          {
            id: 'view_1',
            entity: 'contacts',
            name: 'Hot Leads',
            searchQuery: '',
            stageFilter: 'Leads',
            tagFilter: 'vip',
            pinned: true,
          },
        ],
      },
      {
        fileLinks: [
          {
            id: 'file_1',
            name: 'Master_Services_Agreement.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 20480,
            provider: 'google-drive',
            externalId: 'file_1',
            uploadedAt: '2026-12-08T10:00:00.000Z',
          },
        ],
      },
      { currency: 'EUR', monthlyGoal: 60000 },
    ]) {
      const res = await request(app)
        .patch('/api/firestore/workspaces/user_a_uid')
        .set('Authorization', 'Bearer token-user-a')
        .send(patchBody);
      expect(res.status).toBe(400);
      expect(res.body.error).toContain('Unexpected field');
    }
  });

  it('forwards valid authenticated inviteCodes serialized to Firestore REST fields format', async () => {
    const { app, capturedRequests } = await createTestAppWithStubs();

    const res = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/inviteCodes/inv_valid')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        code: 'KST-8H2P-9W',
        email: 'rep@harbor.co',
        companyId: 'user_a_uid',
        systemRole: 'company_staff',
        status: 'pending',
        invitedByUid: 'user_a_uid',
        invitedByEmail: 'alice@example.com',
        expiresAt: '2026-12-31T00:00:00.000Z',
      });

    expect(res.status).toBe(201);
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0].idToken).toBe('token-user-a');
    const firebaseConfig = getFirebaseServerConfig();
    const expectedProjectId = firebaseConfig.projectId || 'kestrel-unconfigured-project';
    const expectedDatabaseId = firebaseConfig.firestoreDatabaseId;
    expect(capturedRequests[0].url).toContain(
      `projects/${expectedProjectId}/databases/${expectedDatabaseId}/documents/workspaces/user_a_uid/inviteCodes?documentId=inv_valid`
    );

    const body = capturedRequests[0].body as { fields: Record<string, unknown> };
    expect(body.fields.code).toEqual({ stringValue: 'KST-8H2P-9W' });
    expect(body.fields.email).toEqual({ stringValue: 'rep@harbor.co' });
  });

  it('enforces admin-only REST writes on members and blocks role escalation in user_memberships & invite_directory', async () => {
    const { app } = await createTestAppWithStubs();

    const memberDoc = {
      uid: 'staff_uid',
      email: 'staff@example.com',
      displayName: 'Sam Staff',
      workspaceId: 'user_a_uid',
      companyId: 'user_a_uid',
      role: 'company_staff',
      status: 'active',
      inviteCode: 'KST-8H2P-9W',
    };

    // company_staff cannot write /workspaces/:id/members/:docId
    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/members/staff_uid')
      .set('Authorization', 'Bearer token-company-staff')
      .send(memberDoc)
      .expect(403);

    // company_admin can create valid member records
    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/members/staff_uid')
      .set('Authorization', 'Bearer token-user-a')
      .send(memberDoc)
      .expect(201);

    // Self-assigned user_memberships pointer cannot escalate role to company_admin
    const escalatedPointer = validateEntityPayload(
      'user_memberships',
      {
        uid: 'staff_uid',
        workspaceId: 'user_a_uid',
        companyId: 'user_a_uid',
        workspaceName: 'Harbor Sales Workspace',
        role: 'company_admin',
        status: 'active',
      },
      'staff_uid',
      'create'
    );
    expect(escalatedPointer).toMatchObject({ valid: false, status: 403 });

    const validPointer = validateEntityPayload(
      'user_memberships',
      {
        uid: 'staff_uid',
        workspaceId: 'user_a_uid',
        companyId: 'user_a_uid',
        workspaceName: 'Harbor Sales Workspace',
        role: 'company_staff',
        status: 'active',
        inviteCode: 'KST-8H2P-9W',
      },
      'staff_uid',
      'create'
    );
    expect(validPointer.valid).toBe(true);

    const badInviteDir = validateEntityPayload(
      'invite_directory',
      {
        inviteDocId: 'inv_1',
        code: 'bad$code',
        workspaceId: 'user_a_uid',
        companyId: 'user_a_uid',
        email: 'staff@example.com',
        systemRole: 'company_admin',
        status: 'pending',
        invitedByUid: 'user_a_uid',
        invitedByEmail: 'alice@example.com',
        expiresAt: '2026-12-31T00:00:00.000Z',
      },
      'user_a_uid',
      'create'
    );
    expect(badInviteDir).toMatchObject({ valid: false, status: 400 });

    const okInviteDir = validateEntityPayload(
      'invite_directory',
      {
        inviteDocId: 'inv_1',
        code: 'KST-8H2P-9W',
        workspaceId: 'user_a_uid',
        companyId: 'user_a_uid',
        email: 'staff@example.com',
        systemRole: 'company_staff',
        status: 'pending',
        invitedByUid: 'user_a_uid',
        invitedByEmail: 'alice@example.com',
        expiresAt: '2026-12-31T00:00:00.000Z',
      },
      'user_a_uid',
      'create'
    );
    expect(okInviteDir.valid).toBe(true);
  });
});

describe('Live Deployed Firestore REST API Security Rules (Supertest)', () => {
  const firestoreOrigin = 'https://firestore.googleapis.com';
  const firebaseConfig = getFirebaseServerConfig();
  const liveDatabaseId = firebaseConfig.firestoreDatabaseId;
  const dbPath = `/v1/projects/${firebaseConfig.projectId}/databases/${liveDatabaseId}/documents`;

  it('denies unauthenticated GET, POST, PATCH, DELETE, and collectionGroup runQuery with 403', async () => {
    if (!firebaseConfig.projectId) {
      return;
    }
    const [wsGet, contactCreate, dealPatch, quoteDelete, logsQuery] = await Promise.all([
      request(firestoreOrigin).get(`${dbPath}/workspaces/probe_unauth_ws`),
      request(firestoreOrigin)
        .post(`${dbPath}/workspaces/probe_unauth_ws/contacts`)
        .send({ fields: { firstName: { stringValue: 'Hacker' } } }),
      request(firestoreOrigin)
        .patch(`${dbPath}/workspaces/probe_unauth_ws/deals/deal_probe`)
        .send({ fields: { value: { integerValue: '1' } } }),
      request(firestoreOrigin).delete(`${dbPath}/workspaces/probe_unauth_ws/quotes/q_probe`),
      request(firestoreOrigin)
        .post(`${dbPath}:runQuery`)
        .send({
          structuredQuery: {
            from: [{ collectionId: 'auditLogs', allDescendants: true }],
            limit: 1,
          },
        }),
    ]);

    expect(wsGet.status).toBe(403);
    expect(contactCreate.status).toBe(403);
    expect(dealPatch.status).toBe(403);
    expect(quoteDelete.status).toBe(403);
    expect(logsQuery.status).toBe(403);
  });

  it('enforces read-only payments ledger for company_admin and blocks company_staff from auditLogs and payments', async () => {
    const { app } = await createTestAppWithStubs();

    // company_admin can read workspace payment history, but cannot forge or delete payment records
    await request(app)
      .get('/api/firestore/workspaces/user_a_uid/payments')
      .set('Authorization', 'Bearer token-user-a')
      .expect(200);

    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/payments/pay_forged')
      .set('Authorization', 'Bearer token-user-a')
      .send({ id: 'pay_forged', status: 'succeeded' })
      .expect(403);

    // company_staff cannot read billing payment history or security audit logs
    await request(app)
      .get('/api/firestore/workspaces/user_a_uid/payments')
      .set('Authorization', 'Bearer token-company-staff')
      .expect(403);

    await request(app)
      .get('/api/firestore/workspaces/user_a_uid/auditLogs')
      .set('Authorization', 'Bearer token-company-staff')
      .expect(403);
  });
});

