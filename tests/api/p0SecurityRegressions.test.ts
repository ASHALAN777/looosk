import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../server';
import { createInMemoryAiCreditStoreForTests } from '../../src/lib/aiCredits';
import { savePartitionedWorkspace } from '../../src/lib/byosPartitionEngine';
import type { BillingPersistenceStore, BillingWorkspaceRecord } from '../../src/lib/dodoBilling';
import type { VerifiedCaller } from '../../src/lib/firestoreApi';
import type {
  CloudByosProviderId,
  GoogleByosTokenStore,
  StoredGoogleByosToken,
} from '../../src/lib/googleByosTokens';
import {
  createDriveFolderRegistry,
  createInMemoryFolderRegistryBackend,
} from '../../src/lib/driveFolderRegistry';
import {
  createFullServerCloudByosTransport,
  createServerByosBroker,
} from '../../src/lib/serverByosBroker';
import { createInMemoryHandoverStoreForTests } from '../../src/lib/handoverPersistence.ts';
import { TeamHubService } from '../../src/lib/teamHubService.ts';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm';

const CALLERS: Record<string, VerifiedCaller> = {
  'tok-admin': {
    uid: 'uid_admin',
    email: 'admin@p0test.example',
    displayName: 'Workspace Admin',
    emailVerified: true,
    companyId: 'ws_p0',
    role: 'company_admin',
  },
  'tok-staff': {
    uid: 'uid_staff',
    email: 'staff@p0test.example',
    displayName: 'Workspace Staff',
    emailVerified: true,
    companyId: 'ws_p0',
    role: 'company_staff',
  },
};

function makeMinimalBillingStore(): BillingPersistenceStore {
  const ws: BillingWorkspaceRecord = {
    id: 'ws_p0',
    ownerId: 'uid_admin',
    name: 'P0 Security WS',
    plan: 'unactivated',
    licenseStatus: 'unactivated',
    baseSeats: 0,
    extraSeats: 0,
    licenseExpiresAt: null,
    activatedAt: null,
    suspended: false,
  };
  return {
    verifyWorkspaceAdmin: async (workspaceId: string, callerUid: string) => {
      if (workspaceId === 'ws_p0' && callerUid === 'uid_admin') {
        return { workspace: ws };
      }
      throw new Error('Forbidden');
    },
    processDodoWebhook: async () => ({ duplicate: false }),
    refundWorkspacePlan: async () => {
      throw new Error('not needed');
    },
  } as unknown as BillingPersistenceStore;
}

function makeMemoryTokenStore(): GoogleByosTokenStore {
  const map = new Map<string, StoredGoogleByosToken>([
    [
      'ws_p0::google-drive',
      {
        workspaceId: 'ws_p0',
        uid: 'uid_admin',
        provider: 'google-drive',
        credentialScope: 'owner_workspace_shared',
        email: 'owner@p0test.example',
        refreshToken: 'ref_tok',
        accessToken: 'acc_tok',
        accessTokenExpiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
        keyVersion: 1,
        updatedAtIso: new Date().toISOString(),
      },
    ],
  ]);
  return {
    async saveToken(params) {
      map.set(`${params.workspaceId}::${params.provider || 'google-drive'}`, {
        workspaceId: params.workspaceId,
        uid: params.uid,
        provider: params.provider || 'google-drive',
        credentialScope: params.credentialScope || 'owner_workspace_shared',
        email: params.email,
        refreshToken: params.refreshToken,
        accessToken: params.accessToken,
        accessTokenExpiresAtIso: params.accessTokenExpiresAtIso,
        keyVersion: 1,
        updatedAtIso: new Date().toISOString(),
      });
    },
    async getToken({ workspaceId, provider = 'google-drive' }) {
      return map.get(`${workspaceId}::${provider}`) || null;
    },
    async getWorkspaceSharedToken({ workspaceId, provider = 'google-drive' }) {
      return map.get(`${workspaceId}::${provider}`) || null;
    },
    async deleteToken({ workspaceId, provider = 'google-drive' }) {
      map.delete(`${workspaceId}::${provider}`);
    },
    async deleteWorkspaceTokens(workspaceId) {
      for (const [k, rec] of map.entries()) {
        if (rec.workspaceId === workspaceId) map.delete(k);
      }
    },
  };
}

function createGoogleDriveFetchMock() {
  const filesByKey = new Map<string, { id: string; name: string; bytes: Uint8Array; version: string; modifiedTime: string }>();
  const filesById = new Map<string, { id: string; name: string; bytes: Uint8Array; version: string; modifiedTime: string }>();
  const driveFoldersById = new Map<string, string>();
  const driveFoldersByPath = new Map<string, string>();
  let idCounter = 1;
  let versionCounter = 1;

  const ensureDriveFolder = (pathStr: string): string => {
    const existing = driveFoldersByPath.get(pathStr);
    if (existing) return existing;
    const id = `gdir_${idCounter++}`;
    driveFoldersByPath.set(pathStr, id);
    driveFoldersById.set(id, pathStr);
    return id;
  };

  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method || 'GET').toUpperCase();

    if (url.includes('/drive/v3/files?q=')) {
      const q = decodeURIComponent(new URL(url).searchParams.get('q') || '');
      const nameMatch = q.match(/name='([^']+)'/);
      const parentMatch = q.match(/'([^']+)' in parents/);
      const parentPath = parentMatch ? driveFoldersById.get(parentMatch[1]) || '' : '';
      const name = nameMatch ? nameMatch[1].replace(/\\'/g, "'") : '';
      if (q.includes("mimeType='application/vnd.google-apps.folder'")) {
        const folderRel = name === 'Veylo CRM' ? '' : parentPath ? `${parentPath}/${name}` : name;
        const folderId = driveFoldersByPath.get(folderRel);
        return new Response(JSON.stringify({ files: folderId ? [{ id: folderId }] : [] }), { status: 200 });
      }
      const key = parentPath ? `${parentPath}/${name}` : name;
      const item = filesByKey.get(key);
      return new Response(
        JSON.stringify({
          files: item
            ? [{ id: item.id, name: item.name, modifiedTime: item.modifiedTime, version: item.version, headRevisionId: item.version }]
            : [],
        }),
        { status: 200 }
      );
    }

    if (url.endsWith('/drive/v3/files?fields=id') && method === 'POST') {
      const body = JSON.parse(String(init?.body || '{}')) as { name: string; parents?: string[] };
      const parentPath = body.parents?.[0] ? driveFoldersById.get(body.parents[0]) || '' : '';
      const rel = body.name === 'Veylo CRM' ? '' : parentPath ? `${parentPath}/${body.name}` : body.name;
      const id = ensureDriveFolder(rel);
      return new Response(JSON.stringify({ id }), { status: 200 });
    }

    if (url.includes('uploadType=multipart') && method === 'POST') {
      const raw = String(init?.body || '');
      const parts = raw.split('\r\n\r\n');
      const meta = JSON.parse(parts[1].split('\r\n--')[0]) as { name: string; parents?: string[] };
      const jsonBody = parts[2].split('\r\n--veylo_srv_boundary_8x2--')[0];
      const parentPath = meta.parents?.[0] ? driveFoldersById.get(meta.parents[0]) || '' : '';
      const key = parentPath ? `${parentPath}/${meta.name}` : meta.name;
      const item = {
        id: `gd_${idCounter++}`,
        name: meta.name,
        bytes: new TextEncoder().encode(jsonBody),
        version: `v_${versionCounter++}`,
        modifiedTime: new Date().toISOString(),
      };
      filesByKey.set(key, item);
      filesById.set(item.id, item);
      return new Response(JSON.stringify({ id: item.id, modifiedTime: item.modifiedTime, version: item.version, headRevisionId: item.version }), { status: 200 });
    }

    if (url.includes('uploadType=media') && method === 'PATCH') {
      const id = decodeURIComponent(url.split('/files/')[1].split('?')[0]);
      const item = filesById.get(id);
      if (!item) return new Response('Not found', { status: 404 });
      item.bytes = new TextEncoder().encode(String(init?.body || ''));
      item.version = `v_${versionCounter++}`;
      item.modifiedTime = new Date().toISOString();
      return new Response(JSON.stringify({ id, modifiedTime: item.modifiedTime, version: item.version, headRevisionId: item.version }), { status: 200 });
    }

    if (url.includes('?alt=media') && method === 'GET') {
      const id = decodeURIComponent(url.split('/files/')[1].split('?')[0]);
      const item = filesById.get(id);
      if (!item) return new Response('Not Found', { status: 404 });
      return new Response(item.bytes.slice(), { status: 200, headers: { ETag: item.version } });
    }

    return new Response(`Unhandled URL: ${url}`, { status: 500 });
  };
  return { fetchMock };
}

describe('P0 Security & Remediation Regressions', () => {
  it('rejects untrusted checkout_url returned by Dodo API with HTTP 502', async () => {
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      billingStore: makeMinimalBillingStore(),
      dodoEnvConfig: {
        DODO_ENV: 'live',
        DODO_PAYMENTS_API_KEY: 'dodo_test_key',
        DODO_PRODUCT_TEAM: 'pdt_team_1',
        APP_BASE_URL: 'https://crm.example.com',
      },
      dodoFetch: async () =>
        new Response(
          JSON.stringify({
            checkout_url: 'https://evil.example/phish-checkout',
            session_id: 'sess_evil',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    });

    const res = await request(app)
      .post('/api/billing/dodo/checkout')
      .set('Authorization', 'Bearer tok-admin')
      .send({ workspaceId: 'ws_p0', tier: 'team', addonType: 'plan' })
      .expect(502);

    expect(res.body.error).toMatch(/untrusted checkout URL/i);
    expect(res.body.checkoutUrl).toBeUndefined();
    expect(res.body.checkout_url).toBeUndefined();
  });

  it('enforces admin-only attachment ownerId reassignment while preserving uploadedByUid and linkedEntity metadata', async () => {
    const { fetchMock } = createGoogleDriveFetchMock();
    const snapshot: WorkspaceBackupSnapshot = {
      schemaVersion: 1,
      exportedAt: '2026-12-19T00:00:00.000Z',
      workspace: {
        name: 'P0 WS',
        industry: 'SaaS',
        currency: 'USD',
        monthlyGoal: 10000,
        interfaceMode: 'complete',
        customStages: [],
        pipelines: [],
        customFields: [],
        dashboardLayout: ['kpis'],
        storageProvider: 'google-drive' as CloudByosProviderId,
        staffVisibilityMode: 'all',
        fileLinks: [
          {
            id: 'att_p0_1',
            name: 'signed-contract.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1024,
            provider: 'google-drive',
            externalId: 'gd_att_1',
            uploadedByUid: 'uid_staff',
            uploadedByName: 'Workspace Staff',
            ownerId: 'uid_staff',
            ownerName: 'Workspace Staff',
            uploadedAt: '2026-12-01T00:00:00.000Z',
            linkedEntityType: 'deal',
            linkedEntityId: 'deal_42',
            linkedEntityName: 'Annual Deal',
          },
        ],
      },
      contacts: [],
      companies: [],
      deals: [
        {
          id: 'deal_42',
          title: 'Annual Deal',
          value: 25000,
          currencyCode: 'USD',
          pipelineId: 'pipe_1',
          stage: 'Won',
          probability: 100,
          status: 'Won',
          priority: 'High',
          source: 'Inbound Form',
          lostReason: '',
          expectedCloseDate: '2026-12-01',
          companyId: '',
          companyName: '',
          contactId: '',
          contactName: '',
          notes: '',
          customValues: {},
          ownerId: 'uid_staff',
          ownerName: 'Workspace Staff',
          createdAt: new Date('2026-11-01T00:00:00Z'),
          updatedAt: new Date('2026-12-01T00:00:00Z'),
        },
      ],
      activities: [],
      quotes: [],
      campaigns: [],
      automations: [],
      bookingLinks: [],
      teamMembers: [],
    };

    const transport = createFullServerCloudByosTransport({
      workspaceId: 'ws_p0',
      provider: 'google-drive',
      accessToken: 'acc_tok',
      fetchImpl: fetchMock,
      hierarchyMode: 'legacy_three_level',
    });
    await savePartitionedWorkspace(transport, snapshot, { workspaceId: 'ws_p0' });

    const tokenStore = makeMemoryTokenStore();
    const backend = createInMemoryFolderRegistryBackend();
    const folderRegistry = createDriveFolderRegistry({ backend });
    const initial = await folderRegistry.getRecord('ws_p0');
    await backend.set({
      ...initial,
      hierarchyMode: 'legacy_three_level',
      connectionStatus: 'connected',
    });

    const app = await createApp({
      enableVite: false,
      requireAuthForPaidRoutes: true,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      firestoreApi: {
        verifyToken: async (t) => CALLERS[t] || null,
        isWorkspacePassActive: async () => true,
        isWorkspaceSuspended: async () => false,
        transport: async ({ method, url }) => {
          if (url.endsWith('workspaces/ws_p0') && method === 'GET') {
            return {
              ok: true,
              status: 200,
              data: {
                fields: {
                  ownerId: { stringValue: 'uid_admin' },
                  storageProvider: { stringValue: 'google-drive' },
                  storageConnected: { booleanValue: true },
                  staffVisibilityMode: { stringValue: 'all' },
                },
              },
            };
          }
          if (url.includes('workspaces/ws_p0/members/') && method === 'GET') {
            const uid = url.split('/').pop()!;
            return {
              ok: true,
              status: 200,
              data: {
                fields: {
                  uid: { stringValue: uid },
                  role: { stringValue: uid === 'uid_admin' ? 'company_admin' : 'company_staff' },
                  status: { stringValue: 'active' },
                },
              },
            };
          }
          return { ok: true, status: 200, data: { documents: [] } };
        },
      },
      googleByosTokenStore: tokenStore,
      byosBroker: createServerByosBroker({
        tokenStore,
        oauthFetch: fetchMock,
        folderRegistry,
      }),
      oauthFetch: fetchMock,
    });

    // Staff MUST be denied owner reassignment (403)
    await request(app)
      .patch('/api/workspaces/ws_p0/byos/files/att_p0_1')
      .set('Authorization', 'Bearer tok-staff')
      .send({ ownerId: 'uid_admin', ownerName: 'Workspace Admin' })
      .expect(403);

    // Company Admin CAN reassign ownerId/ownerName while preserving uploader & linkedEntity*
    const adminRes = await request(app)
      .patch('/api/workspaces/ws_p0/byos/files/att_p0_1')
      .set('Authorization', 'Bearer tok-admin')
      .send({ ownerId: 'uid_admin', ownerName: 'Workspace Admin' })
      .expect(200);

    expect(adminRes.body.fileLink).toMatchObject({
      id: 'att_p0_1',
      ownerId: 'uid_admin',
      ownerName: 'Workspace Admin',
      uploadedByUid: 'uid_staff',
      uploadedByName: 'Workspace Staff',
      linkedEntityType: 'deal',
      linkedEntityId: 'deal_42',
      linkedEntityName: 'Annual Deal',
    });
  });

  it('keeps internal AI Studio artifacts outside public/ and removes aistudio-build User-Agent header', () => {
    expect(fs.existsSync(path.resolve('public/assets/aistudio'))).toBe(false);
    const archivedDir = path.resolve('docs/internal-aistudio-assets');
    expect(fs.existsSync(archivedDir)).toBe(true);
    expect(fs.readdirSync(archivedDir).length).toBeGreaterThanOrEqual(50);

    const aiChatSrc = fs.readFileSync(path.resolve('src/lib/aiChatService.ts'), 'utf8');
    expect(aiChatSrc).not.toContain('aistudio-build');
  });

  it('blocks emergencyOverride bypass on AI credit transfer with HTTP 409 CRM_HANDOVER_REQUIRED', async () => {
    const aiCreditStore = createInMemoryAiCreditStoreForTests();
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      aiCreditStore,
      checkWorkspaceMember: async (_ws, uid) =>
        uid === 'uid_admin' ? 'owner' : uid === 'uid_staff' ? 'active' : 'none',
    });

    const res = await request(app)
      .post('/api/workspaces/ws_p0/departure-batches/ai-transfer')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        sourceUid: 'uid_staff',
        recipientUid: 'uid_admin',
        operationId: 'op_override_attempt_1',
        crmIntegrityPassed: false,
        emergencyOverride: true,
        reason: 'Attempted bypass during incident',
      })
      .expect(409);

    expect(res.body.code).toBe('CRM_HANDOVER_REQUIRED');
    expect(res.body.error).toMatch(/cannot bypass/i);
  });

  it('enforces RBAC, validation, strict PATCH rejection, audit metadata, and handover completion on emergency-suspend & complete-handover', async () => {
    const teamHubService = new TeamHubService();
    const state = teamHubService.getOrSeedWorkspace('ws_p0', {
      ownerId: 'uid_admin',
      ownerEmail: 'admin@p0test.example',
      ownerName: 'Workspace Admin',
      plan: 'team',
      licenseStatus: 'active',
      baseSeats: 5,
    });
    state.members.set('uid_admin', {
      uid: 'uid_admin',
      email: 'admin@p0test.example',
      displayName: 'Workspace Admin',
      workspaceId: 'ws_p0',
      companyId: 'ws_p0',
      systemRole: 'company_admin',
      status: 'active',
      joinedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    state.members.set('uid_staff', {
      uid: 'uid_staff',
      email: 'staff@p0test.example',
      displayName: 'Workspace Staff',
      workspaceId: 'ws_p0',
      companyId: 'ws_p0',
      systemRole: 'company_staff',
      status: 'active',
      joinedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const handoverPersistenceStore = createInMemoryHandoverStoreForTests();
    const aiCreditStore = createInMemoryAiCreditStoreForTests();
    aiCreditStore.seedWorkspace('ws_p0', 0, true, 'uid_admin');
    const app = await createApp({
      enableVite: false,
      verifyMasterToken: async (t) => CALLERS[t] || null,
      teamHubService,
      handoverPersistenceStore,
      aiCreditStore,
      checkWorkspaceMember: async (_ws, uid) =>
        uid === 'uid_admin' ? 'owner' : uid === 'uid_staff' ? 'active' : 'none',
    });

    // Staff denied emergency suspend (403)
    await request(app)
      .post('/api/workspaces/ws_p0/team/members/uid_staff/emergency-suspend')
      .set('Authorization', 'Bearer tok-staff')
      .send({
        operationId: 'op_susp_1',
        reason: 'Unauthorized attempt',
      })
      .expect(403);

    // Blank/short reason rejected (400)
    await request(app)
      .post('/api/workspaces/ws_p0/team/members/uid_staff/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        operationId: 'op_susp_1',
        reason: 'no',
      })
      .expect(400);

    // Same replacementUid rejected (400)
    await request(app)
      .post('/api/workspaces/ws_p0/team/members/uid_staff/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        operationId: 'op_susp_1',
        reason: 'Compromised laptop',
        replacementUid: 'uid_staff',
      })
      .expect(400);

    // Owner cannot be suspended (400)
    await request(app)
      .post('/api/workspaces/ws_p0/team/members/uid_admin/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        operationId: 'op_susp_owner',
        reason: 'Testing owner protection',
      })
      .expect(400);

    // Direct client PATCH attempting to tamper with server-only handoverPending rejected (400)
    await request(app)
      .patch('/api/workspaces/ws_p0/team/members/uid_staff')
      .set('Authorization', 'Bearer tok-admin')
      .send({ handoverPending: false })
      .expect(400);

    // Valid Admin emergency suspension: access suspended ONLY, AI NOT transferred, handoverPending=true
    const suspRes = await request(app)
      .post('/api/workspaces/ws_p0/team/members/uid_staff/emergency-suspend')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        operationId: 'op_susp_valid_1',
        reason: 'Security incident containment',
        replacementUid: 'uid_admin',
      })
      .expect(200);

    expect(suspRes.body.handoverPending).toBe(true);
    expect(suspRes.body.aiTransferred).toBe(false);
    expect(suspRes.body.member).toMatchObject({
      uid: 'uid_staff',
      status: 'suspended',
      handoverPending: true,
      handoverOperationId: 'op_susp_valid_1',
      handoverReason: 'Security incident containment',
      handoverReplacementUid: 'uid_admin',
    });
    expect(suspRes.body.audit).toMatchObject({
      action: 'MEMBER_EMERGENCY_SUSPENDED',
      actorUid: 'uid_admin',
      operationId: 'op_susp_valid_1',
      reason: 'Security incident containment',
    });
    expect(typeof suspRes.body.audit.timestampIso).toBe('string');

    // complete-handover rejects unverified CRM integrity (409)
    const incompleteRes = await request(app)
      .post('/api/workspaces/ws_p0/team/members/uid_staff/complete-handover')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        operationId: 'op_susp_valid_1',
        crmIntegrityPassed: false,
        aiHandoverStatus: 'transferred',
      })
      .expect(409);
    expect(incompleteRes.body.code).toBe('HANDOVER_INCOMPLETE');

    // Also rejects complete-handover while operation is still in access_suspended stage even if body sends crmIntegrityPassed: true
    const prematureCompleteRes = await request(app)
      .post('/api/workspaces/ws_p0/team/members/uid_staff/complete-handover')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        operationId: 'op_susp_valid_1',
        crmIntegrityPassed: true,
        aiHandoverStatus: 'not_applicable',
        replacementUid: 'uid_admin',
      })
      .expect(409);
    expect(prematureCompleteRes.body.code).toBe('HANDOVER_INCOMPLETE');

    // Persist verified CRM handover checkpoint (zero CRM records stored)
    const crmVerifiedRes = await request(app)
      .post('/api/workspaces/ws_p0/departure-batches/crm-verified')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        operationId: 'op_susp_valid_1',
        departingUid: 'uid_staff',
        replacementUid: 'uid_admin',
        manifestHash: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        crmIntegrityPassed: true,
      })
      .expect(200);
    expect(crmVerifiedRes.body.operation.stage).toBe('crm_verified');

    // complete-handover succeeds once CRM & AI handover are verified
    const completeRes = await request(app)
      .post('/api/workspaces/ws_p0/team/members/uid_staff/complete-handover')
      .set('Authorization', 'Bearer tok-admin')
      .send({
        operationId: 'op_susp_valid_1',
        crmIntegrityPassed: true,
        aiHandoverStatus: 'transferred',
        replacementUid: 'uid_admin',
      })
      .expect(200);

    expect(completeRes.body.handoverPending).toBe(false);
    expect(completeRes.body.member).toMatchObject({
      uid: 'uid_staff',
      status: 'revoked',
      handoverPending: false,
      handoverOperationId: 'op_susp_valid_1',
      handoverStage: 'completed',
      handoverCompletedByUid: 'uid_admin',
    });
    expect(completeRes.body.audit).toMatchObject({
      action: 'DEPARTURE_HANDOVER_COMPLETED',
      actorUid: 'uid_admin',
      operationId: 'op_susp_valid_1',
      aiHandoverStatus: 'transferred',
    });
  });

  it('protects all 9 server-only handover metadata fields and handover_operations in firestore.rules', () => {
    const rules = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
    expect(rules).toContain('function hasNoServerOnlyHandoverFields(data)');
    expect(rules).toContain('function doesNotTouchServerOnlyHandoverFields(data, prev)');
    const protectedFields = [
      'handoverPending',
      'handoverOperationId',
      'handoverStage',
      'handoverReason',
      'handoverSuspendedAt',
      'handoverSuspendedByUid',
      'handoverReplacementUid',
      'handoverCompletedAt',
      'handoverCompletedByUid',
    ];
    for (const field of protectedFields) {
      expect(rules.split(`'${field}'`).length - 1).toBeGreaterThanOrEqual(2);
    }
    expect(rules).toMatch(/match \/members\/\{memberUid\}[\s\S]*hasNoServerOnlyHandoverFields\(incoming\(\)\)/);
    expect(rules).toMatch(/match \/members\/\{memberUid\}[\s\S]*doesNotTouchServerOnlyHandoverFields\(incoming\(\), existing\(\)\)/);
    expect(rules).toMatch(/match \/handover_operations\/\{operationId\}[\s\S]*allow create, update, delete: if false;/);
  });

  it('excludes internal AI Studio artifacts and markdown docs from dist/ and boots bundled server.js cleanly on Node v22', async () => {
    const distDir = path.resolve('dist');
    const serverBundle = path.resolve('server.js');
    expect(fs.existsSync(distDir)).toBe(true);
    expect(fs.existsSync(serverBundle)).toBe(true);

    // Recursively assert 0 aistudio and 0 .md files inside dist/
    const walk = (dir: string): string[] =>
      fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
      });
    const distFiles = walk(distDir);
    expect(distFiles.filter((f) => /aistudio/i.test(f))).toEqual([]);
    expect(distFiles.filter((f) => f.endsWith('.md'))).toEqual([]);

    // Pick an ephemeral free port
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        srv.close(() => {
          if (addr && typeof addr === 'object') resolve(addr.port);
          else reject(new Error('Could not allocate free port'));
        });
      });
      srv.on('error', reject);
    });

    const child = spawn(process.execPath, [serverBundle], {
      env: { ...process.env, NODE_ENV: 'production', PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      let healthy = false;
      let healthBody: { ok?: boolean; status?: string } = {};
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !healthy) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/health`);
          if (r.ok) {
            healthBody = (await r.json()) as { ok?: boolean; status?: string };
            healthy = true;
            break;
          }
        } catch {
          // Wait for startup
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(healthy).toBe(true);
      expect(healthBody.ok).toBe(true);
      expect(healthBody.status).toBe('healthy');

      const rootResp = await fetch(`http://127.0.0.1:${port}/`);
      expect(rootResp.status).toBe(200);
      const html = await rootResp.text();
      expect(html).toContain('id="root"');
    } finally {
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    }
  }, 15_000);
});
