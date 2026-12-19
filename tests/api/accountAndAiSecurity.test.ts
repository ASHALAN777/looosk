import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server';

describe('Account Deletion & BYOK AI Security Hardening API', () => {
  it('enforces auth, role, and ownership checks on POST /api/account/delete', async () => {
    const deleteAccountData = vi.fn(async (params) => ({
      deletedWorkspace: Boolean(params.workspaceId),
      deletedAuthAccount: params.deleteAuthAccount,
    }));

    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (token) => {
        if (token === 'staff-tok') {
          return {
            uid: 'uid_staff',
            email: 'staff@acme.test',
            emailVerified: true,
            companyId: 'ws_owner_1',
            role: 'company_staff',
          };
        }
        if (token === 'other-owner-tok') {
          return {
            uid: 'uid_other',
            email: 'other@acme.test',
            emailVerified: true,
            companyId: 'uid_other',
            role: 'company_admin',
          };
        }
        if (token === 'owner-tok') {
          return {
            uid: 'ws_owner_1',
            email: 'owner@acme.test',
            emailVerified: true,
            companyId: 'ws_owner_1',
            role: 'company_admin',
          };
        }
        return null;
      },
      deleteAccountData,
    });

    await request(app).post('/api/account/delete').send({ workspaceId: 'ws_owner_1' }).expect(401);

    await request(app)
      .post('/api/account/delete')
      .set('Authorization', 'Bearer invalid-tok')
      .send({ workspaceId: 'ws_owner_1' })
      .expect(401);

    await request(app)
      .post('/api/account/delete')
      .set('Authorization', 'Bearer staff-tok')
      .send({ workspaceId: 'ws_owner_1' })
      .expect(403);

    await request(app)
      .post('/api/account/delete')
      .set('Authorization', 'Bearer other-owner-tok')
      .send({ workspaceId: 'ws_owner_1' })
      .expect(403);

    const okRes = await request(app)
      .post('/api/account/delete')
      .set('Authorization', 'Bearer owner-tok')
      .send({ workspaceId: 'ws_owner_1', deleteAuthAccount: true })
      .expect(200);

    expect(okRes.body).toEqual({
      ok: true,
      deletedWorkspace: true,
      deletedAuthAccount: true,
    });
    expect(deleteAccountData).toHaveBeenCalledWith({
      workspaceId: 'ws_owner_1',
      callerUid: 'ws_owner_1',
      deleteAuthAccount: true,
    });
  });

  it('removes legacy /api/ai/models, enforces auth before validation on /api/ai/chat, and ignores process.env.GEMINI_API_KEY fallback', async () => {
    const prevGeminiEnv = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'AIzaSyPlatformSecretShouldBeIgnored';

    try {
      const mockFetch = vi.fn(async () => new Response('{}', { status: 200 }));

      const app = await createApp({
        enableVite: false,
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      const removedRes = await request(app)
        .post('/api/ai/models')
        .send({ provider: 'gemini' });
      expect([404, 405]).toContain(removedRes.status);
      expect(mockFetch).not.toHaveBeenCalled();

      // Unauthenticated requests to /api/ai/chat (even with empty/legacy payload) must reject with 401 before body validation
      await request(app)
        .post('/api/ai/chat')
        .set('X-BYOK-API-Key', 'AIzaSyUserTestKey9999999999999999999')
        .send({ provider: 'gemini' })
        .expect(401);
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      if (prevGeminiEnv === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiEnv;
    }
  });
});
