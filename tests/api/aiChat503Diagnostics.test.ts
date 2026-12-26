import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server';
import {
  classifyAiInfrastructureError,
  isGeminiApiKeyConfigured,
} from '../../src/lib/aiChatService';
import { createInMemoryAiCreditStoreForTests } from '../../src/lib/aiCredits';
import { EncryptedTtlSpool } from '../../src/lib/encryptedTtlSpool';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';

const ADMIN_CALLER: VerifiedCaller = {
  uid: 'uid_diag_admin',
  email: 'diag@veylo.test',
  displayName: 'Diag Admin',
  emailVerified: true,
  companyId: 'ws_diag',
  role: 'company_admin',
};

describe('Veylo AI Chat 503 diagnostics & infrastructure error classification', () => {
  it('classifies Firestore, Firebase Admin, and spool I/O failures without mislabeling them as Gemini errors', () => {
    expect(
      classifyAiInfrastructureError(Object.assign(new Error('5 NOT_FOUND: Database does not exist'), { code: 5 }))
    ).toMatchObject({ status: 503, code: 'FIRESTORE_DATABASE_NOT_FOUND' });

    expect(
      classifyAiInfrastructureError(Object.assign(new Error('7 PERMISSION_DENIED'), { code: 7 }))
    ).toMatchObject({ status: 503, code: 'FIRESTORE_PERMISSION_DENIED' });

    expect(
      classifyAiInfrastructureError(new Error('Could not load the default credentials'))
    ).toMatchObject({ status: 503, code: 'FIREBASE_ADMIN_UNAVAILABLE' });

    expect(
      classifyAiInfrastructureError(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
    ).toMatchObject({ status: 503, code: 'AI_SPOOL_IO_ERROR' });

    expect(
      classifyAiInfrastructureError(Object.assign(new Error('14 UNAVAILABLE'), { code: 14 }))
    ).toMatchObject({ status: 503, code: 'FIRESTORE_UNAVAILABLE' });

    expect(classifyAiInfrastructureError(new Error('boom'))).toMatchObject({
      status: 503,
      code: 'AI_PREFLIGHT_UNAVAILABLE',
    });
  });

  it('treats missing and placeholder MY_GEMINI_API_KEY consistently as unconfigured', () => {
    expect(isGeminiApiKeyConfigured({ apiKey: '' })).toBe(false);
    expect(isGeminiApiKeyConfigured({ apiKey: '   ' })).toBe(false);
    expect(isGeminiApiKeyConfigured({ apiKey: 'MY_GEMINI_API_KEY' })).toBe(false);
    expect(isGeminiApiKeyConfigured({ apiKey: 'real_test_key_value' })).toBe(true);
  });

  it('returns structured Firestore error codes instead of silent bare 503 on /api/ai/status and /api/ai/chat', async () => {
    const baseStore = createInMemoryAiCreditStoreForTests();
    const brokenStore = {
      ...baseStore,
      getGlobalKillSwitch: vi.fn().mockRejectedValue(
        Object.assign(new Error('5 NOT_FOUND: The database ai-studio-xxx does not exist'), { code: 5 })
      ),
    };
    const spool = new EncryptedTtlSpool({
      persistToDisk: false,
      encryptionKeySecret: 'test-spool-secret-diag',
    });

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: false,
      verifyMasterToken: async (tok) => (tok === 'tok-diag' ? ADMIN_CALLER : null),
      checkWorkspaceMember: async () => 'owner',
      aiCreditStore: brokenStore,
      encryptedSpool: spool,
    });

    const statusRes = await request(app)
      .get('/api/ai/status')
      .set('Authorization', 'Bearer tok-diag')
      .set('X-Workspace-Id', 'ws_diag')
      .expect(503);
    expect(statusRes.body.code).toBe('FIRESTORE_DATABASE_NOT_FOUND');

    const chatRes = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-diag')
      .set('X-Workspace-Id', 'ws_diag')
      .send({ messages: [{ role: 'user', content: 'Hello' }] })
      .expect(503);
    expect(chatRes.body.code).toBe('FIRESTORE_DATABASE_NOT_FOUND');
    expect(JSON.stringify(chatRes.body)).not.toContain('ai-studio-xxx');
  });

  it('classifies reserveCredit Firestore failures as Firestore errors (not Gemini AI_AUTH_ERROR) and exposes readiness booleans', async () => {
    const baseStore = createInMemoryAiCreditStoreForTests();
    const brokenReserveStore = {
      ...baseStore,
      getGlobalKillSwitch: vi.fn().mockResolvedValue(false),
      reserveCredit: vi.fn().mockRejectedValue(
        Object.assign(new Error('7 PERMISSION_DENIED: Missing or insufficient permissions'), { code: 7 })
      ),
    };
    const spool = new EncryptedTtlSpool({
      persistToDisk: false,
      encryptionKeySecret: 'test-spool-secret-diag',
    });

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: false,
      verifyMasterToken: async (tok) => (tok === 'tok-diag' ? ADMIN_CALLER : null),
      checkWorkspaceMember: async () => 'owner',
      aiCreditStore: brokenReserveStore,
      encryptedSpool: spool,
    });

    const readyRes = await request(app).get('/api/ready').expect(200);
    expect(typeof readyRes.body.aiConfigured).toBe('boolean');
    expect(typeof readyRes.body.aiSpoolSecretConfigured).toBe('boolean');
    expect(typeof readyRes.body.firebaseAdminConfigured).toBe('boolean');
    expect(readyRes.body.aiQueue).toMatchObject({
      mode: 'in_memory_fallback',
      configured: true,
      connected: true,
    });

    const chatRes = await request(app)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-diag')
      .set('X-Workspace-Id', 'ws_diag')
      .send({ messages: [{ role: 'user', content: 'Hello' }] })
      .expect(503);
    expect(chatRes.body.code).toBe('FIRESTORE_PERMISSION_DENIED');
  });

  it('does not consume credits on preflight failure and refunds cleanly on spool staging 503', async () => {
    const baseStore = createInMemoryAiCreditStoreForTests({ starterCredits: 5 });
    baseStore.seedWorkspace('ws_diag', 0, true, 'uid_diag_admin');
    baseStore.seedUserFreeGrant('uid_diag_admin', 5, 'ws_diag');
    const reserveSpy = vi.spyOn(baseStore, 'reserveCredit');
    const refundSpy = vi.spyOn(baseStore, 'refundIdempotent');

    const failKillSwitchStore = {
      ...baseStore,
      getGlobalKillSwitch: vi.fn().mockRejectedValue(
        Object.assign(new Error('5 NOT_FOUND: Database does not exist'), { code: 5 })
      ),
    };
    const appPreflight = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: false,
      verifyMasterToken: async (tok) => (tok === 'tok-diag' ? ADMIN_CALLER : null),
      checkWorkspaceMember: async () => 'owner',
      aiCreditStore: failKillSwitchStore,
      encryptedSpool: new EncryptedTtlSpool({
        persistToDisk: false,
        encryptionKeySecret: 'test-spool-secret-diag',
      }),
    });
    await request(appPreflight)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-diag')
      .set('X-Workspace-Id', 'ws_diag')
      .send({ messages: [{ role: 'user', content: 'Hi' }] })
      .expect(503);
    expect(reserveSpy).not.toHaveBeenCalled();
    expect((await baseStore.getUserFreeEntitlement('uid_diag_admin')).remaining).toBe(5);

    // Simulate spool failure after credit reservation -> must refund back to 5
    const failingSpool = new EncryptedTtlSpool({
      persistToDisk: false,
      encryptionKeySecret: 'test-spool-secret-diag',
    });
    const { SpoolError } = await import('../../src/lib/encryptedTtlSpool');
    vi.spyOn(failingSpool, 'stageAiJobInput').mockRejectedValue(
      new SpoolError(
        503,
        'SPOOL_SECRET_REQUIRED',
        'Server VEYLO_SPOOL_SECRET is required for encrypted temporary staging.'
      )
    );
    const appSpool = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: false,
      verifyMasterToken: async (tok) => (tok === 'tok-diag' ? ADMIN_CALLER : null),
      checkWorkspaceMember: async () => 'owner',
      aiCreditStore: baseStore,
      encryptedSpool: failingSpool,
    });
    const spoolRes = await request(appSpool)
      .post('/api/ai/chat')
      .set('Authorization', 'Bearer tok-diag')
      .set('X-Workspace-Id', 'ws_diag')
      .send({ messages: [{ role: 'user', content: 'Hi' }] })
      .expect(503);
    expect(spoolRes.body.code).toBe('SPOOL_SECRET_REQUIRED');
    expect(refundSpy).toHaveBeenCalledTimes(1);
    expect((await baseStore.getUserFreeEntitlement('uid_diag_admin')).remaining).toBe(5);
  });
});
