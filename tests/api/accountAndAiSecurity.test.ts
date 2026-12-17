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

  it('ignores process.env.GEMINI_API_KEY in POST /api/ai/models and redacts secrets in upstream errors', async () => {
    const prevGeminiEnv = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'AIzaSyPlatformSecretShouldBeIgnored';

    try {
      const mockFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            error: {
              message: 'API key not valid: AIzaSyLeakedUpstreamSecret1234567890',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const app = await createApp({
        enableVite: false,
        fetchImpl: mockFetch as unknown as typeof fetch,
      });

      // Without X-BYOK-API-Key, must NOT silently fall back to process.env.GEMINI_API_KEY
      const missingKeyRes = await request(app)
        .post('/api/ai/models')
        .send({ provider: 'gemini' })
        .expect(400);
      expect(missingKeyRes.body.ok).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();

      // With caller key + upstream error containing secret-shaped token -> redacted
      const upstreamErrRes = await request(app)
        .post('/api/ai/models')
        .set('X-BYOK-API-Key', 'AIzaSyUserTestKey9999999999999999999')
        .send({ provider: 'gemini' })
        .expect(400);
      expect(upstreamErrRes.body.ok).toBe(false);
      expect(upstreamErrRes.body.error).not.toContain('AIzaSyLeakedUpstreamSecret1234567890');
    } finally {
      if (prevGeminiEnv === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGeminiEnv;
    }
  });
});
