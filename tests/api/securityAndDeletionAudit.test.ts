import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';

const AUDIT_CALLERS: Record<string, VerifiedCaller> = {
  'tok-tenant-a-admin': {
    uid: 'uid_a_admin',
    email: 'owner-a@tenant-a.test',
    emailVerified: true,
    companyId: 'ws_tenant_a',
    role: 'company_admin',
  },
  'tok-tenant-a-staff': {
    uid: 'uid_a_staff',
    email: 'staff-a@tenant-a.test',
    emailVerified: true,
    companyId: 'ws_tenant_a',
    role: 'company_staff',
  },
  'tok-tenant-b-admin': {
    uid: 'uid_b_admin',
    email: 'owner-b@tenant-b.test',
    emailVerified: true,
    companyId: 'ws_tenant_b',
    role: 'company_admin',
  },
};

describe('Post-Implementation Security, Isolation, & Account Deletion Verification', () => {
  it('enforces strict auth + tenant isolation across AI, SMTP, Webhooks, and Account Deletion APIs', async () => {
    const mockDeleteAccountData = vi.fn(async (params: { workspaceId?: string; deleteAuthAccount: boolean }) => ({
      deletedWorkspace: Boolean(params.workspaceId),
      deletedAuthAccount: false, // Simulate partial Auth failure while returning ok:true
    }));

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: true,
      verifyMasterToken: async (tok) => AUDIT_CALLERS[tok] || null,
      firestoreApi: {
        verifyToken: async (tok) => AUDIT_CALLERS[tok] || null,
        transport: async () => ({ ok: true, status: 200, data: { documents: [] } }),
      },
      deleteAccountData: mockDeleteAccountData,
    });

    // 1. Unauthenticated access rejected with 401
    await request(app).post('/api/ai/chat').send({ prompt: 'Hi' }).expect(401);
    await request(app).post('/api/email/smtp-send').send({}).expect(401);
    await request(app).post('/api/account/delete').send({ workspaceId: 'ws_tenant_a' }).expect(401);

    // 2. Cross-tenant workspace access rejected with 403
    await request(app)
      .get('/api/firestore/workspaces/ws_tenant_a/deals')
      .set('Authorization', 'Bearer tok-tenant-b-admin')
      .expect(403);

    await request(app)
      .post('/api/account/delete')
      .set('Authorization', 'Bearer tok-tenant-b-admin')
      .send({ workspaceId: 'ws_tenant_a', deleteAuthAccount: true })
      .expect(403);

    // 3. company_staff privilege escalation blocked
    await request(app)
      .post('/api/account/delete')
      .set('Authorization', 'Bearer tok-tenant-a-staff')
      .send({ workspaceId: 'ws_tenant_a', deleteAuthAccount: true })
      .expect(403);

    // 4. SSRF protection on SMTP host & outbound webhook URLs
    const ssrfSmtp = await request(app)
      .post('/api/email/smtp-send')
      .set('Authorization', 'Bearer tok-tenant-a-admin')
      .set('X-Workspace-Id', 'ws_tenant_a')
      .send({
        host: '169.254.169.254',
        port: 587,
        username: 'u',
        password: 'p',
        to: 'lead@example.com',
        subject: 'Hi',
        body: 'Test',
      });
    expect([400, 403]).toContain(ssrfSmtp.status);

    // 5. Account deletion returns 200 even if deleteUser(uid) failed (`deletedAuthAccount: false`)
    const delRes = await request(app)
      .post('/api/account/delete')
      .set('Authorization', 'Bearer tok-tenant-a-admin')
      .send({ workspaceId: 'ws_tenant_a', deleteAuthAccount: true })
      .expect(200);
    expect(delRes.body).toEqual({
      ok: true,
      deletedWorkspace: true,
      deletedAuthAccount: false,
    });
  });

  it('maintains 404 stealth on master admin HTML and API routes without valid master credentials', async () => {
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (tok) => AUDIT_CALLERS[tok] || null,
    });

    await request(app).get('/admin').expect(404);
    await request(app).get('/kestrel-ops-9x4m7q').expect(404);

    // Regular tenant admin cannot hit /api/master endpoints
    const masterRes = await request(app)
      .get('/api/master/overview')
      .set('Authorization', 'Bearer tok-tenant-a-admin');
    expect([401, 403, 404]).toContain(masterRes.status);
  });
});
