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

    // Verified master admin (admin === true) can read global audit logs and customer workspace oversight collections
    const adminLogsRes = await request(app)
      .get('/api/firestore/admin/audit-logs')
      .set('Authorization', 'Bearer token-super-admin');
    expect(adminLogsRes.status).toBe(200);
    expect(capturedRequests[0]?.url).toContain(':runQuery');

    const adminWsRead = await request(app)
      .get('/api/firestore/workspaces/user_a_uid/contacts')
      .set('Authorization', 'Bearer token-super-admin');
    expect(adminWsRead.status).toBe(200);

    // Master admin cannot read non-oversight collections (e.g. campaigns) or mutate customer records
    const forbiddenCollection = await request(app)
      .get('/api/firestore/workspaces/user_a_uid/campaigns')
      .set('Authorization', 'Bearer token-super-admin');
    expect(forbiddenCollection.status).toBe(403);

    const forbiddenWrite = await request(app)
      .delete('/api/firestore/workspaces/user_a_uid/contacts/cnt_1')
      .set('Authorization', 'Bearer token-super-admin');
    expect(forbiddenWrite.status).toBe(403);
  });

  it('allows company_staff CRM access in their companyId while blocking team management and workspace deletion', async () => {
    const { app } = await createTestAppWithStubs();

    // Staff can read contacts within their assigned companyId
    await request(app)
      .get('/api/firestore/workspaces/user_a_uid/contacts')
      .set('Authorization', 'Bearer token-company-staff')
      .expect(200);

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

  it('enforces append-only immutability on auditLogs (allows POST, blocks PATCH/PUT/DELETE)', async () => {
    const { app } = await createTestAppWithStubs();

    const createLog = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/auditLogs/log_1')
      .set('Authorization', 'Bearer token-user-a')
      .send(makeValidAuditLogPayload());
    expect(createLog.status).toBe(201);

    const patchLog = await request(app)
      .patch('/api/firestore/workspaces/user_a_uid/auditLogs/log_1')
      .set('Authorization', 'Bearer token-user-a')
      .send({ entityName: 'Tampered' });
    expect(patchLog.status).toBe(403);

    const deleteLog = await request(app)
      .delete('/api/firestore/workspaces/user_a_uid/auditLogs/log_1')
      .set('Authorization', 'Bearer token-user-a');
    expect(deleteLog.status).toBe(403);
  });
});

describe('Firestore API Data Integrity & Blueprint Validation (Supertest)', () => {
  it('rejects ownerId spoofing, missing required fields, and unexpected injected fields', async () => {
    const { app } = await createTestAppWithStubs();

    // Spoofed ownerId
    const spoofed = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_1')
      .set('Authorization', 'Bearer token-user-a')
      .send(makeValidContactPayload('user_b_uid'));
    expect(spoofed.status).toBe(403);

    // Missing required fields
    const missingField = makeValidContactPayload() as Record<string, unknown>;
    delete missingField.email;
    const missingRes = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_1')
      .set('Authorization', 'Bearer token-user-a')
      .send(missingField);
    expect(missingRes.status).toBe(400);
    expect(missingRes.body.error).toContain('Missing required field');

    // Injected unknown field
    const extraFieldRes = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_1')
      .set('Authorization', 'Bearer token-user-a')
      .send({ ...makeValidContactPayload(), isAdmin: true });
    expect(extraFieldRes.status).toBe(400);
    expect(extraFieldRes.body.error).toContain('Unexpected field');
  });

  it('enforces enum checks, numeric bounds, and string/array/map volumetric limits', async () => {
    const { app } = await createTestAppWithStubs();

    // Invalid lifecycleStage enum
    const badEnum = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_1')
      .set('Authorization', 'Bearer token-user-a')
      .send({ ...makeValidContactPayload(), lifecycleStage: 'VIP_Platinum' });
    expect(badEnum.status).toBe(400);

    // leadScore out of bounds (> 100)
    const badScore = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_1')
      .set('Authorization', 'Bearer token-user-a')
      .send({ ...makeValidContactPayload(), leadScore: 150 });
    expect(badScore.status).toBe(400);

    // tags array > 10
    const tooManyTags = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_1')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        ...makeValidContactPayload(),
        tags: Array.from({ length: 11 }, (_, i) => `tag_${i}`),
      });
    expect(tooManyTags.status).toBe(400);

    // Negative deal value
    const negativeDeal = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/deals/deal_1')
      .set('Authorization', 'Bearer token-user-a')
      .send({ ...makeValidDealPayload(), value: -500 });
    expect(negativeDeal.status).toBe(400);

    // Invalid audit log action enum
    const badAudit = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/auditLogs/log_bad')
      .set('Authorization', 'Bearer token-user-a')
      .send({ ...makeValidAuditLogPayload(), action: 'ARBITRARY_ACTION' });
    expect(badAudit.status).toBe(400);

    // Invalid workspace currency enum
    const badCurrency = await request(app)
      .post('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-user-a')
      .send({ ...makeValidWorkspacePayload(), currency: 'BTC' });
    expect(badCurrency.status).toBe(400);

    // Valid ISO 4217 workspace baseCurrency + currency (e.g. INR, JPY, KWD)
    await request(app)
      .post('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-user-a')
      .send({ ...makeValidWorkspacePayload(), currency: 'INR', baseCurrency: 'INR' })
      .expect(201);

    // Foreign deal with valid immutable exchangeRateSnapshot succeeds
    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/deals/deal_kwd')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        ...makeValidDealPayload(),
        value: 1500.375,
        currencyCode: 'KWD',
        exchangeRateSnapshot: {
          rateToBase: 3.257329,
          baseCurrency: 'USD',
          capturedAt: '2026-12-10T12:00:00.000Z',
        },
      })
      .expect(201);

    // Invalid currencyCode or malformed exchangeRateSnapshot is rejected with 400
    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/deals/deal_bad_curr')
      .set('Authorization', 'Bearer token-user-a')
      .send({ ...makeValidDealPayload(), currencyCode: 'BTC' })
      .expect(400);

    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/deals/deal_bad_snap')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        ...makeValidDealPayload(),
        currencyCode: 'JPY',
        exchangeRateSnapshot: {
          rateToBase: -2.5,
          baseCurrency: 'USD',
          capturedAt: '2026-12-10T12:00:00.000Z',
        },
      })
      .expect(400);

    await request(app)
      .post('/api/firestore/workspaces/user_a_uid/quotes/qt_jpy')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        ownerId: 'user_a_uid',
        ownerName: 'Alice Owner',
        number: 'QT-JPY-1',
        kind: 'Quote',
        title: 'Tokyo Rollout',
        dealId: 'deal_1',
        dealTitle: 'Annual Wholesale Contract',
        contactId: 'cnt_1',
        contactName: 'Maya Lin',
        companyId: 'cmp_1',
        companyName: 'Harbor Roasters',
        status: 'Sent',
        issueDate: '2026-12-01',
        dueDate: '2026-12-30',
        taxRate: 10,
        discount: 0,
        total: 550000,
        currencyCode: 'JPY',
        exchangeRateSnapshot: {
          rateToBase: 0.006515,
          baseCurrency: 'USD',
          capturedAt: '2026-12-10T12:00:00.000Z',
        },
        items: [{ id: 'li_1', description: 'Setup', quantity: 1, unitPrice: 500000 }],
        notes: 'Net 30',
      })
      .expect(201);
  });

  it('enforces state-transition immutability on Closed Deals, Completed Activities, and Paid Quotes', async () => {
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

    const editDoneAct = await request(app)
      .patch('/api/firestore/workspaces/user_a_uid/activities/act_done')
      .set('Authorization', 'Bearer token-user-a')
      .send({ subject: 'Reopen task' });
    expect(editDoneAct.status).toBe(403);

    const editPaidQuote = await request(app)
      .patch('/api/firestore/workspaces/user_a_uid/quotes/quote_paid')
      .set('Authorization', 'Bearer token-user-a')
      .send({ total: 0 });
    expect(editPaidQuote.status).toBe(403);

    // Moving closed/completed/paid records to 30-day Trash or restoring them (deletedAt only) succeeds
    const trashWonDeal = await request(app)
      .patch('/api/firestore/workspaces/user_a_uid/deals/deal_won')
      .set('Authorization', 'Bearer token-user-a')
      .send({ deletedAt: '2026-12-08T10:00:00.000Z' });
    expect(trashWonDeal.status).toBe(200);

    const restorePaidQuote = await request(app)
      .patch('/api/firestore/workspaces/user_a_uid/quotes/quote_paid')
      .set('Authorization', 'Bearer token-user-a')
      .send({ deletedAt: null });
    expect(restorePaidQuote.status).toBe(200);

    // Mixing deletedAt with content edits on a locked record must still be rejected
    const mixedEditOnClosed = await request(app)
      .patch('/api/firestore/workspaces/user_a_uid/deals/deal_won')
      .set('Authorization', 'Bearer token-user-a')
      .send({ deletedAt: null, value: 999999 });
    expect(mixedEditOnClosed.status).toBe(403);
  });

  it('validates workspace serviceCatalog, savedViews, and fileLinks updates', async () => {
    const { app } = await createTestAppWithStubs();

    await request(app)
      .patch('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        serviceCatalog: [
          { id: 'cat_1', description: 'Discovery Workshop', unitPrice: 1500, defaultTaxRate: 5 },
        ],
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
        fileLinks: [
          {
            id: 'file_1',
            name: 'Master_Services_Agreement.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 20480,
            provider: 'demo-vault',
            externalId: 'file_1',
            uploadedAt: '2026-12-08T10:00:00.000Z',
            linkedEntityType: 'deal',
            linkedEntityId: 'deal_1',
            linkedEntityName: 'Annual Wholesale Contract',
          },
        ],
      })
      .expect(200);

    await request(app)
      .patch('/api/firestore/workspaces/user_a_uid')
      .set('Authorization', 'Bearer token-user-a')
      .send({
        savedViews: [{ id: 'bad', entity: 'invoices', name: 'Bad' }],
      })
      .expect(400);
  });

  it('forwards valid authenticated records serialized to Firestore REST fields format', async () => {
    const { app, capturedRequests } = await createTestAppWithStubs();

    const res = await request(app)
      .post('/api/firestore/workspaces/user_a_uid/contacts/cnt_valid')
      .set('Authorization', 'Bearer token-user-a')
      .send(makeValidContactPayload());

    expect(res.status).toBe(201);
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0].idToken).toBe('token-user-a');
    const firebaseConfig = getFirebaseServerConfig();
    const expectedProjectId = firebaseConfig.projectId || 'kestrel-unconfigured-project';
    const expectedDatabaseId = firebaseConfig.firestoreDatabaseId;
    expect(capturedRequests[0].url).toContain(
      `projects/${expectedProjectId}/databases/${expectedDatabaseId}/documents/workspaces/user_a_uid/contacts?documentId=cnt_valid`
    );

    const body = capturedRequests[0].body as { fields: Record<string, unknown> };
    expect(body.fields.firstName).toEqual({ stringValue: 'Maya' });
    expect(body.fields.leadScore).toEqual({ integerValue: '72' });
    expect(body.fields.customValues).toEqual({
      mapValue: { fields: { cf_budget_tier: { stringValue: 'Email' } } },
    });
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

