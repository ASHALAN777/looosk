import { describe, expect, it, vi } from 'vitest';
import {
  createDriveFolderRegistry,
  createInMemoryFolderRegistryBackend,
} from '../../src/lib/driveFolderRegistry';
import {
  ByosBrokerError,
  createFullServerCloudByosTransport,
  createServerByosBroker,
} from '../../src/lib/serverByosBroker';
import {
  STAGE3_CANONICAL_ARCHIVE_FORMAT_SPEC,
  StorageServiceError,
  computeSha256Hex,
  createGoogleDriveStorageAdapter,
  createWorkspaceStorageService,
  sanitizeStorageRelativePath,
  validateParquetArchiveManifestV3,
} from '../../src/lib/storageService';
import type { GoogleByosTokenStore } from '../../src/lib/googleByosTokens';
import type { ByosFileTransport } from '../../src/lib/byosPartitionEngine';

function createMemoryTokenStore(): GoogleByosTokenStore & {
  savedTokens: Map<string, any>;
} {
  const savedTokens = new Map<string, any>();
  const key = (ws: string, provider = 'google-drive') => `${ws}::${provider}`;
  return {
    savedTokens,
    async saveToken(entry: { workspaceId: string; provider?: string; [k: string]: unknown }) {
      savedTokens.set(key(entry.workspaceId, entry.provider), { ...entry });
    },
    async getToken({ workspaceId, provider }: { workspaceId: string; provider?: string }) {
      return savedTokens.get(key(workspaceId, provider)) || null;
    },
    async getWorkspaceSharedToken({
      workspaceId,
      provider,
    }: {
      workspaceId: string;
      provider?: string;
    }) {
      return savedTokens.get(key(workspaceId, provider)) || null;
    },
    async deleteToken({ workspaceId, provider }: { workspaceId: string; provider?: string }) {
      savedTokens.delete(key(workspaceId, provider));
    },
    async deleteWorkspaceTokens(workspaceId: string) {
      for (const k of [...savedTokens.keys()]) {
        if (k.startsWith(`${workspaceId}::`)) savedTokens.delete(k);
      }
    },
    async listWorkspaceTokens(workspaceId: string) {
      return [...savedTokens.values()].filter((t) => t.workspaceId === workspaceId);
    },
  } as unknown as GoogleByosTokenStore & { savedTokens: Map<string, any> };
}

describe('Stage 2 Google Drive BYOS Foundation (Mocked Google Drive API)', () => {
  it('persists, lists, deletes canonical file IDs and marks needs_reconnect without losing folder IDs', async () => {
    const backend = createInMemoryFolderRegistryBackend();
    const registry = createDriveFolderRegistry({ backend });

    await registry.saveRecord({
      ...(await registry.getRecord('ws_1')),
      rootFolderId: 'drive_root_1',
      adminUid: 'admin_1',
      adminFolderId: 'drive_admin_1',
      memberFolderIds: { admin_1: 'drive_admin_1' },
      connectionStatus: 'connected',
      verificationStatus: 'verified',
      status: 'healthy',
    });

    await registry.recordCanonicalFileId({
      workspaceId: 'ws_1',
      uid: 'admin_1',
      relativePath: 'user_admin_1/contacts-import.csv',
      fileId: 'drive_csv_001',
      parentFolderId: 'drive_admin_1',
      mimeType: 'text/csv',
      checksum: 'a'.repeat(64),
    });

    const found = await registry.getCanonicalFileId({
      workspaceId: 'ws_1',
      uid: 'admin_1',
      relativePath: 'user_admin_1/contacts-import.csv',
    });
    expect(found?.fileId).toBe('drive_csv_001');

    const listed = await registry.listCanonicalFileIds('ws_1');
    expect(listed).toHaveLength(1);

    const reconnected = await registry.markConnectionNeedsReconnect(
      'ws_1',
      'Refresh token revoked'
    );
    expect(reconnected.connectionStatus).toBe('needs_reconnect');
    expect(reconnected.rootFolderId).toBe('drive_root_1');
    expect(reconnected.adminFolderId).toBe('drive_admin_1');
    expect(reconnected.canonicalFileIds['admin_1::user_admin_1/contacts-import.csv']?.fileId).toBe(
      'drive_csv_001'
    );

    const deleted = await registry.deleteCanonicalFileId({
      workspaceId: 'ws_1',
      uid: 'admin_1',
      relativePath: 'user_admin_1/contacts-import.csv',
    });
    expect(deleted).toBe(true);
    expect(await registry.listCanonicalFileIds('ws_1')).toHaveLength(0);
    // Folder IDs remain intact after deleting a file mapping
    expect((await registry.getRecord('ws_1')).rootFolderId).toBe('drive_root_1');
  });

  it('handles revoked refresh token (invalid_grant) by clearing stale access token and throwing DRIVE_RECONNECT_REQUIRED', async () => {
    const backend = createInMemoryFolderRegistryBackend();
    const folderRegistry = createDriveFolderRegistry({ backend });
    await folderRegistry.saveRecord({
      ...(await folderRegistry.getRecord('ws_revoked')),
      rootFolderId: 'root_rev',
      adminUid: 'owner_1',
      adminFolderId: 'adm_rev',
      memberFolderIds: { owner_1: 'adm_rev' },
      connectionStatus: 'connected',
      verificationStatus: 'verified',
      status: 'healthy',
    });

    const tokenStore = createMemoryTokenStore();
    await tokenStore.saveToken({
      workspaceId: 'ws_revoked',
      uid: 'owner_1',
      email: 'owner@example.com',
      provider: 'google-drive',
      credentialScope: 'owner_workspace_shared',
      refreshToken: 'revoked_refresh_token',
      accessToken: 'stale_access_token',
      accessTokenExpiresAtIso: new Date(Date.now() - 60_000).toISOString(),
    });

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('oauth2.googleapis.com/token')) {
        return new Response(
          JSON.stringify({
            error: 'invalid_grant',
            error_description: 'Token has been expired or revoked.',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${String(url)}`);
    }) as unknown as typeof fetch;

    const broker = createServerByosBroker({
      tokenStore,
      folderRegistry,
      oauthFetch: mockFetch,
      getOAuthCreds: () => ({
        googleClientId: 'mock-client-id',
        googleClientSecret: 'mock-client-secret',
      }),
    });

    let caught: unknown;
    try {
      await broker.resolveActiveCloudConnection('ws_revoked');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ByosBrokerError);
    expect((caught as ByosBrokerError).status).toBe(401);
    expect((caught as ByosBrokerError).code).toBe('DRIVE_RECONNECT_REQUIRED');

    const updatedToken = tokenStore.savedTokens.get('ws_revoked::google-drive');
    expect(updatedToken.accessToken).toBeUndefined();
    const updatedRegistry = await folderRegistry.getRecord('ws_revoked');
    expect(updatedRegistry.connectionStatus).toBe('needs_reconnect');
    expect(updatedRegistry.rootFolderId).toBe('root_rev');
  });

  it('records uploaded binary canonical file IDs, blocks cross-workspace file IDs, and removes mapping on delete', async () => {
    const backend = createInMemoryFolderRegistryBackend();
    const folderRegistry = createDriveFolderRegistry({ backend });
    await folderRegistry.saveRecord({
      ...(await folderRegistry.getRecord('ws_bin')),
      rootFolderId: 'drive_root_bin',
      adminUid: 'u1',
      adminFolderId: 'drive_u1_bin',
      memberFolderIds: { u1: 'drive_u1_bin' },
      connectionStatus: 'connected',
      verificationStatus: 'verified',
      status: 'healthy',
    });

    const storedBytes = new Map<string, Uint8Array>();
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();

      // Root & member folder metadata checks
      if (url.includes('/drive/v3/files/drive_root_bin?')) {
        return new Response(
          JSON.stringify({
            id: 'drive_root_bin',
            name: 'Veylo CRM',
            mimeType: 'application/vnd.google-apps.folder',
            trashed: false,
          }),
          { status: 200 }
        );
      }
      if (url.includes('/drive/v3/files/drive_u1_bin?')) {
        return new Response(
          JSON.stringify({
            id: 'drive_u1_bin',
            name: 'u1',
            mimeType: 'application/vnd.google-apps.folder',
            parents: ['drive_root_bin'],
            trashed: false,
          }),
          { status: 200 }
        );
      }
      // Name lookup returns empty initially
      if (url.includes('/drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      // Resumable upload initiation
      if (url.includes('/upload/drive/v3/files') && method === 'POST') {
        return new Response('', {
          status: 200,
          headers: { Location: 'https://mock-upload.googleapis.com/session/123' },
        });
      }
      // Resumable upload PUT
      if (url.startsWith('https://mock-upload.googleapis.com/session/123') && method === 'PUT') {
        const body = init?.body as Uint8Array;
        storedBytes.set('drive_file_csv_42', body);
        return new Response(
          JSON.stringify({
            id: 'drive_file_csv_42',
            size: String(body.byteLength),
            modifiedTime: '2026-12-29T10:00:00.000Z',
          }),
          { status: 200 }
        );
      }
      // Download media
      if (url.includes('/drive/v3/files/drive_file_csv_42?alt=media')) {
        const data = storedBytes.get('drive_file_csv_42') || new Uint8Array();
        return new Response(Buffer.from(data), {
          status: 200,
          headers: { 'content-type': 'text/csv' },
        });
      }
      // Delete file
      if (url.includes('/drive/v3/files/drive_file_csv_42') && method === 'DELETE') {
        storedBytes.delete('drive_file_csv_42');
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected mock Drive call: ${method} ${url}`);
    }) as unknown as typeof fetch;

    const transport = createFullServerCloudByosTransport({
      workspaceId: 'ws_bin',
      provider: 'google-drive',
      accessToken: 'mock-access-token',
      fetchImpl: mockFetch,
      folderRegistry,
    });

    const csvPayload = new TextEncoder().encode('name,email\nAda,ada@example.com');
    const uploadRes = await transport.uploadBinaryStream({
      relativePath: 'user_u1/leads.csv',
      mimeType: 'text/csv',
      sizeBytes: csvPayload.byteLength,
      bodyStream: csvPayload,
    });

    expect(uploadRes.externalId).toBe('drive_file_csv_42');
    const registered = await folderRegistry.getCanonicalFileId({
      workspaceId: 'ws_bin',
      uid: 'u1',
      relativePath: 'user_u1/leads.csv',
    });
    expect(registered?.fileId).toBe('drive_file_csv_42');

    // Cross-workspace arbitrary Drive file ID MUST be rejected
    await expect(
      transport.downloadBinaryStream({
        externalId: 'other_workspace_drive_file_999',
      })
    ).rejects.toMatchObject({ code: 'workspace_mismatch', status: 403 });

    await expect(
      transport.deleteBinaryFile({
        externalId: 'other_workspace_drive_file_999',
      })
    ).rejects.toMatchObject({ code: 'workspace_mismatch', status: 403 });

    // Valid delete removes canonical registry mapping
    await transport.deleteBinaryFile({
      externalId: 'drive_file_csv_42',
      relativePath: 'user_u1/leads.csv',
    });
    expect(
      await folderRegistry.getCanonicalFileId({
        workspaceId: 'ws_bin',
        uid: 'u1',
        relativePath: 'user_u1/leads.csv',
      })
    ).toBeNull();
  });

  it('WorkspaceStorageService enforces auth, path safety, checksum verification, and canonical IDs', async () => {
    const backend = createInMemoryFolderRegistryBackend();
    const folderRegistry = createDriveFolderRegistry({ backend });
    await folderRegistry.saveRecord({
      ...(await folderRegistry.getRecord('ws_svc')),
      rootFolderId: 'root_svc',
      adminUid: 'u_owner',
      adminFolderId: 'folder_owner',
      memberFolderIds: { u_owner: 'folder_owner' },
      connectionStatus: 'connected',
      verificationStatus: 'verified',
      status: 'healthy',
    });

    const mem = new Map<string, string>();
    const transport: ByosFileTransport = {
      providerId: 'google-drive',
      async listFiles() {
        return [...mem.keys()].map((p) => ({
          path: p,
          modifiedAt: '2026-12-29T10:00:00.000Z',
        }));
      },
      async readFile(p) {
        const val = mem.get(p);
        return val ? { content: val, modifiedAt: '2026-12-29T10:00:00.000Z' } : null;
      },
      async writeFileConditional(p, content) {
        mem.set(p, content);
        return { modifiedAt: '2026-12-29T10:00:00.000Z' };
      },
      async deleteFile(p) {
        mem.delete(p);
      },
    };

    const adapter = createGoogleDriveStorageAdapter({ transport, folderRegistry });
    const service = createWorkspaceStorageService({
      adapter,
      authorizeWorkspace: async (wsId, uid) => wsId === 'ws_svc' && uid === 'u_owner',
    });

    expect(() => sanitizeStorageRelativePath('../escape/secret.csv')).toThrow(StorageServiceError);

    const bytes = new TextEncoder().encode('id,name\n1,Acme Corp');
    const sha256 = await computeSha256Hex(bytes);

    await expect(
      service.upload({
        workspaceId: 'ws_svc',
        callerUid: 'intruder',
        ownerUid: 'u_owner',
        relativePath: 'user_u_owner/import.csv',
        contentType: 'text/csv',
        bytes,
      })
    ).rejects.toMatchObject({ code: 'STORAGE_UNAUTHORIZED', status: 403 });

    const meta = await service.upload({
      workspaceId: 'ws_svc',
      callerUid: 'u_owner',
      ownerUid: 'u_owner',
      relativePath: 'user_u_owner/import.csv',
      contentType: 'text/csv',
      bytes,
    });
    expect(meta.sha256Checksum).toBe(sha256);
    expect(await service.exists({
      workspaceId: 'ws_svc',
      callerUid: 'u_owner',
      ownerUid: 'u_owner',
      relativePath: 'user_u_owner/import.csv',
    })).toBe(true);

    const dl = await service.download({
      workspaceId: 'ws_svc',
      callerUid: 'u_owner',
      canonicalFileId: meta.canonicalFileId,
      relativePath: 'user_u_owner/import.csv',
      expectedSha256: sha256,
    });
    expect(new TextDecoder().decode(dl.bytes)).toBe('id,name\n1,Acme Corp');

    await expect(
      service.download({
        workspaceId: 'ws_svc',
        callerUid: 'u_owner',
        canonicalFileId: 'drive_id_from_another_workspace',
        relativePath: 'user_u_owner/import.csv',
      })
    ).rejects.toMatchObject({ code: 'STORAGE_CROSS_WORKSPACE_ACCESS', status: 403 });

    await expect(
      service.download({
        workspaceId: 'ws_svc',
        callerUid: 'u_owner',
        canonicalFileId: meta.canonicalFileId,
        relativePath: 'user_u_owner/import.csv',
        expectedSha256: '0'.repeat(64),
      })
    ).rejects.toMatchObject({ code: 'STORAGE_CHECKSUM_MISMATCH', status: 500 });

    const list = await service.list({ workspaceId: 'ws_svc', callerUid: 'u_owner' });
    expect(list).toHaveLength(1);

    await service.delete({
      workspaceId: 'ws_svc',
      callerUid: 'u_owner',
      ownerUid: 'u_owner',
      canonicalFileId: meta.canonicalFileId,
      relativePath: 'user_u_owner/import.csv',
    });
    expect(await service.exists({
      workspaceId: 'ws_svc',
      callerUid: 'u_owner',
      ownerUid: 'u_owner',
      relativePath: 'user_u_owner/import.csv',
    })).toBe(false);
  });

  it('validates Stage 3 Parquet archive manifest readiness contract (ZSTD internal codec, no double .zst)', () => {
    const valid = validateParquetArchiveManifestV3({
      workspaceId: 'ws_1',
      snapshotVersion: 1,
      schemaVersion: '3.0.0',
      entityType: 'contacts',
      format: STAGE3_CANONICAL_ARCHIVE_FORMAT_SPEC,
      recordCount: 120,
      sizeBytes: 4096,
      sha256Checksum: 'b'.repeat(64),
      canonicalDriveFileId: 'drive_parquet_1',
      createdAtIso: '2026-12-29T10:00:00.000Z',
      previousSnapshotId: null,
      deltaSegmentRefs: [],
      verificationStatus: 'pending_verification',
    });
    expect(valid.valid).toBe(true);

    const doubleZst = validateParquetArchiveManifestV3({
      workspaceId: 'ws_1',
      snapshotVersion: 1,
      schemaVersion: '3.0.0',
      entityType: 'contacts',
      format: {
        ...STAGE3_CANONICAL_ARCHIVE_FORMAT_SPEC,
        snapshotFileExtension: '.parquet.zst' as '.parquet',
      },
      recordCount: 120,
      sizeBytes: 4096,
      sha256Checksum: 'not-a-sha256',
      canonicalDriveFileId: 'drive_parquet_1',
      createdAtIso: '2026-12-29T10:00:00.000Z',
      previousSnapshotId: null,
      deltaSegmentRefs: [],
      verificationStatus: 'pending_verification',
    });
    expect(doubleZst.valid).toBe(false);
    expect(doubleZst.errors.join(' ')).toContain('no double .zst');
    expect(doubleZst.errors.join(' ')).toContain('64-character hex');
  });
});
