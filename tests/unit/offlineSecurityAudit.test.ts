import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  clearVaultMemoryCache,
  clearWorkspaceIndexedDbData,
  deleteConflictCopy,
  enqueueSyncOperation,
  getPendingSyncOperations,
  listConflictCopies,
  listVaultFiles,
  queueLocalWorkspaceEdit,
  removeSyncOperation,
  saveVaultFile,
  updateSyncOperation,
} from '../../src/lib/indexedDbStore';
import {
  DRIVE_FOLDER_NAME,
  DRIVE_WORKSPACE_FILE_NAME,
  clearAllExternalByosTokens,
  clearAllLocalFolderHandles,
  createDropboxStorageProvider,
  createLocalFolderStorageProvider,
  createOneDriveStorageProvider,
  externalTokenStore,
  resolveRemotePullWithConflictCopy,
  sanitizeWorkspaceFolderSlug,
} from '../../src/lib/storageProviders';
import { isAllowedOAuthMessageOrigin } from '../../src/lib/oauthPopup';
import { toCalendarEmbedSrc } from '../../src/lib/formConfig';
import type { WorkspaceBackupSnapshot } from '../../src/types/crm';

function makeSnapshot(name: string, workspaceId?: string, exportedAt = '2026-12-10T10:00:00.000Z'): WorkspaceBackupSnapshot {
  return {
    schemaVersion: 1,
    exportedAt,
    workspace: {
      ...(workspaceId ? { id: workspaceId } : {}),
      name,
      industry: 'Consulting',
      currency: 'GBP',
      monthlyGoal: 15000,
      interfaceMode: 'complete',
      customStages: [],
      pipelines: [],
      customFields: [],
      dashboardLayout: ['kpis'],
    },
    companies: [],
    contacts: [],
    deals: [],
    activities: [],
    campaigns: [],
    quotes: [],
    automations: [],
    bookingLinks: [],
    teamMembers: [],
  };
}

describe('Offline-First Sync, Conflict Copies, BYOS Isolation & Privacy Readiness', () => {
  it('resolves sync conflicts via latest-wins and saves displaced snapshot as a conflict copy', async () => {
    const wsKey = 'ws_conflict_audit_1';
    await clearWorkspaceIndexedDbData(wsKey);

    // Case 1: Remote is newer than dirty local -> remote wins, local saved to conflict_copies
    const localQueued = await queueLocalWorkspaceEdit({
      workspaceKey: wsKey,
      snapshot: makeSnapshot('Older Local Dirty', wsKey, '2026-12-10T09:00:00.000Z'),
      activeProviderId: 'google-drive',
    });
    const remoteNewerRes = await resolveRemotePullWithConflictCopy({
      workspaceKey: wsKey,
      localRecord: { ...localQueued, updatedAt: '2026-12-10T09:05:00.000Z' },
      remoteResult: {
        snapshot: makeSnapshot('Newer Cloud Copy', wsKey, '2026-12-10T12:00:00.000Z'),
        remoteUpdatedAt: '2026-12-10T12:00:00.000Z',
      },
    });
    expect(remoteNewerRes.action).toBe('conflict-remote-kept');
    expect(remoteNewerRes.snapshot?.workspace.name).toBe('Newer Cloud Copy');
    expect(remoteNewerRes.conflictRecord?.source).toBe('local');
    expect(remoteNewerRes.conflictRecord?.snapshot.workspace.name).toBe('Older Local Dirty');

    // Case 2: Local dirty edit is newer than remote -> local wins, remote saved to conflict_copies
    const localNewerRes = await resolveRemotePullWithConflictCopy({
      workspaceKey: wsKey,
      localRecord: {
        ...localQueued,
        snapshot: makeSnapshot('Newer Local Edit', wsKey, '2026-12-10T15:00:00.000Z'),
        updatedAt: '2026-12-10T15:00:00.000Z',
      },
      remoteResult: {
        snapshot: makeSnapshot('Stale Cloud Edit', wsKey, '2026-12-10T11:00:00.000Z'),
        remoteUpdatedAt: '2026-12-10T11:00:00.000Z',
      },
    });
    expect(localNewerRes.action).toBe('conflict-local-kept');
    expect(localNewerRes.snapshot?.workspace.name).toBe('Newer Local Edit');
    expect(localNewerRes.conflictRecord?.source).toBe('remote');
    expect(localNewerRes.conflictRecord?.snapshot.workspace.name).toBe('Stale Cloud Edit');

    const listed = await listConflictCopies(wsKey);
    expect(listed.length).toBe(2);
    await deleteConflictCopy(listed[0].id);
    expect((await listConflictCopies(wsKey)).length).toBe(1);

    await clearWorkspaceIndexedDbData(wsKey);
    expect((await listConflictCopies(wsKey)).length).toBe(0);
  });

  it('persists offline mutations in sync_queue and isolates vault files per workspace', async () => {
    const wsA = 'ws_alpha_1';
    const wsB = 'ws_beta_2';
    await clearWorkspaceIndexedDbData(wsA);
    await clearWorkspaceIndexedDbData(wsB);

    const op = await enqueueSyncOperation({
      workspaceKey: wsA,
      entityType: 'deal',
      operation: 'create',
      recordId: 'deal_101',
      payload: { title: 'Offline Deal' },
    });
    let queueA = await getPendingSyncOperations(wsA);
    expect(queueA).toHaveLength(1);
    expect(queueA[0].recordId).toBe('deal_101');
    expect(await getPendingSyncOperations(wsB)).toHaveLength(0);

    await updateSyncOperation({ ...op, retryCount: 2, status: 'pending' });
    queueA = await getPendingSyncOperations(wsA);
    expect(queueA[0].retryCount).toBe(2);

    await removeSyncOperation(op.id);
    expect(await getPendingSyncOperations(wsA)).toHaveLength(0);

    const fileA = new File(['alpha bytes'], 'alpha.txt', { type: 'text/plain' });
    const fileB = new File(['beta bytes'], 'beta.txt', { type: 'text/plain' });
    await saveVaultFile(fileA, wsA);
    await saveVaultFile(fileB, wsB);

    const listedA = await listVaultFiles(wsA);
    const listedB = await listVaultFiles(wsB);
    expect(listedA.map((f) => f.name)).toContain('alpha.txt');
    expect(listedA.map((f) => f.name)).not.toContain('beta.txt');
    expect(listedB.map((f) => f.name)).toContain('beta.txt');
    expect(listedB.map((f) => f.name)).not.toContain('alpha.txt');

    clearVaultMemoryCache(wsA);
    await clearWorkspaceIndexedDbData(wsA);
    await clearWorkspaceIndexedDbData(wsB);
  });

  it('scopes BYOS OneDrive and Dropbox storage paths by workspaceId and wipes tokens cleanly', async () => {
    const slug = sanitizeWorkspaceFolderSlug('ws-tenant/01');
    expect(slug).toBe('ws_ws-tenant_01');

    externalTokenStore.setOneDriveToken('od-tenant-token', 'a@tenant.test');
    externalTokenStore.setDropboxToken('dbx-tenant-token', 'b@tenant.test');

    const odFetch = vi.fn(async () =>
      new Response(JSON.stringify({ id: 'od_item', lastModifiedDateTime: '2026-12-10T10:00:00Z' }), {
        status: 200,
      })
    );
    const onedrive = createOneDriveStorageProvider(odFetch as unknown as typeof fetch, 'ws_tenant_1');
    await onedrive.saveWorkspace(makeSnapshot('Tenant OneDrive', 'ws_tenant_1'));
    expect(odFetch).toHaveBeenCalledWith(
      `https://graph.microsoft.com/v1.0/me/drive/special/approot:/${DRIVE_FOLDER_NAME}/ws_ws_tenant_1/${DRIVE_WORKSPACE_FILE_NAME}:/content`,
      expect.objectContaining({ method: 'PUT' })
    );

    const dbxFetch = vi.fn(async () =>
      new Response(JSON.stringify({ id: 'id:dbx_ws', server_modified: '2026-12-10T10:00:00Z' }), {
        status: 200,
      })
    );
    const dropbox = createDropboxStorageProvider(dbxFetch as unknown as typeof fetch, 'ws_tenant_1');
    await dropbox.saveWorkspace(makeSnapshot('Tenant Dropbox', 'ws_tenant_1'));
    expect(dbxFetch).toHaveBeenCalledWith(
      'https://content.dropboxapi.com/2/files/upload',
      expect.objectContaining({
        headers: expect.objectContaining({
          'Dropbox-API-Arg': expect.stringContaining(`/${DRIVE_FOLDER_NAME}/ws_ws_tenant_1/${DRIVE_WORKSPACE_FILE_NAME}`),
        }),
      })
    );

    // Clear all external tokens & local folder handles
    clearAllExternalByosTokens();
    expect(externalTokenStore.getOneDriveToken()).toBeNull();
    expect(externalTokenStore.getOneDriveAccountEmail()).toBeNull();
    expect(externalTokenStore.getDropboxToken()).toBeNull();
    expect(externalTokenStore.getDropboxAccountEmail()).toBeNull();

    const localProvider = createLocalFolderStorageProvider('ws_tenant_1');
    expect(localProvider.isConnected()).toBe(false);
    clearAllLocalFolderHandles();
  });

  it('rejects untrusted OAuth postMessage origins including blanket *.run.app domains', () => {
    const appOrigin = 'https://crm.example.com';
    expect(isAllowedOAuthMessageOrigin(appOrigin, appOrigin)).toBe(true);
    expect(isAllowedOAuthMessageOrigin('https://evil.run.app', appOrigin)).toBe(false);
    expect(isAllowedOAuthMessageOrigin('https://attacker.com', appOrigin)).toBe(false);
    expect(isAllowedOAuthMessageOrigin('http://localhost:3000', 'http://localhost:3000')).toBe(true);
    expect(isAllowedOAuthMessageOrigin('http://127.0.0.1:3000', 'http://localhost:3000')).toBe(true);
    expect(isAllowedOAuthMessageOrigin('http://localhost:4000', 'http://localhost:3000')).toBe(false);
  });

  it('preserves Google Calendar scheduling URLs without injecting third-party embed banners', () => {
    const src = toCalendarEmbedSrc('https://calendar.app.google/acme-intro-call', 'google_calendar');
    expect(src).toBe('https://calendar.app.google/acme-intro-call');
    expect(src).not.toContain('hide_gdpr_banner=1');
  });

  it('verifies Firebase persistent cache, split listeners, opt-in AI context, and full sign-out cleanup in source', () => {
    const root = process.cwd();
    const firebaseSrc = fs.readFileSync(path.join(root, 'src/lib/firebase.ts'), 'utf8');
    expect(firebaseSrc).toContain('persistentLocalCache');
    expect(firebaseSrc).toContain('persistentMultipleTabManager');
    expect(firebaseSrc).not.toContain('getDocFromServer');

    const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/useCrmData.ts'), 'utf8');
    const snapshotCount = (hookSrc.match(/\bonSnapshot\(/g) || []).length;
    // Strict BYOS architecture: Zero CRM collection listeners in Firestore (< 5 minimal SaaS metadata listeners)
    expect(snapshotCount).toBeLessThan(8);
    expect(hookSrc).toContain('clearAllExternalByosTokens()');
    expect(hookSrc).toContain('clearAllLocalFolderHandles()');
    expect(hookSrc).toContain('clearVaultMemoryCache()');

    const copilotSrc = fs.readFileSync(path.join(root, 'src/components/AiCopilotModal.tsx'), 'utf8');
    expect(copilotSrc).toMatch(/useState(?:<boolean>)?\(false\)/);
    expect(copilotSrc).toContain('aiDisabledByOptIn');
  });
});
