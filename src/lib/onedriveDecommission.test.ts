import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ByosExclusiveConflictError,
  ByosProviderDiscontinuedError,
  CLOUD_BYOS_PROVIDERS,
  LEGACY_DECOMMISSIONED_BYOS_PROVIDERS,
  createByosWorkspaceCoordinator,
  isLegacyDecommissionedByosProvider,
} from './byosExclusivity';
import { resolveByosConnectionState, getProviderDisplayLabel } from './byosFiles';

function makeInMemoryTokenStore(
  tokensByWorkspace: Record<string, Record<string, { email?: string; connectedAt?: string }>>
) {
  return {
    async getWorkspaceSharedToken(args: { workspaceId: string; provider: string }) {
      const ws = tokensByWorkspace[args.workspaceId];
      if (!ws || !ws[args.provider]) return null;
      return {
        workspaceId: args.workspaceId,
        provider: args.provider,
        accessToken: 'legacy-token',
        connectedAt: ws[args.provider].connectedAt || '2026-01-01T00:00:00.000Z',
        accountEmail: ws[args.provider].email || 'owner@example.com',
      } as any;
    },
    async deleteWorkspaceSharedToken(args: { workspaceId: string; provider: string }) {
      if (tokensByWorkspace[args.workspaceId]) {
        delete tokensByWorkspace[args.workspaceId][args.provider];
      }
    },
  } as any;
}

test('supported cloud BYOS providers exclude OneDrive and keep only google-drive and dropbox', () => {
  assert.deepEqual([...CLOUD_BYOS_PROVIDERS], ['google-drive', 'dropbox']);
  assert.equal(LEGACY_DECOMMISSIONED_BYOS_PROVIDERS.has('onedrive'), true);
  assert.equal(isLegacyDecommissionedByosProvider('onedrive'), true);
  assert.equal(isLegacyDecommissionedByosProvider('google-drive'), false);
  assert.equal(isLegacyDecommissionedByosProvider('dropbox'), false);
  assert.equal(isLegacyDecommissionedByosProvider('local-folder'), false);
});

test('new OneDrive BYOS connection attempts fail with HTTP 410 ByosProviderDiscontinuedError', async () => {
  const coordinator = createByosWorkspaceCoordinator({
    tokenStore: makeInMemoryTokenStore({}),
    useFirestore: false,
  });

  await assert.rejects(
    () => coordinator.assertCanConnect('ws-new', 'onedrive' as any),
    (err: unknown) => {
      assert.ok(err instanceof ByosProviderDiscontinuedError);
      assert.equal(err.status, 410);
      assert.equal(err.code, 'BYOS_PROVIDER_DISCONTINUED');
      return true;
    }
  );

  await assert.rejects(
    () => coordinator.commitConnection('ws-new', 'onedrive' as any, { email: 'u@example.com' }),
    (err: unknown) => {
      assert.ok(err instanceof ByosProviderDiscontinuedError);
      assert.equal(err.status, 410);
      return true;
    }
  );
});

test('existing legacy OneDrive workspace is preserved in decommissioning state without silent switching', async () => {
  const tokenMap: Record<string, Record<string, { email?: string }>> = {
    'ws-legacy': { onedrive: { email: 'admin@contoso.com' } },
  };
  const coordinator = createByosWorkspaceCoordinator({
    tokenStore: makeInMemoryTokenStore(tokenMap),
    useFirestore: false,
  });

  const status = await coordinator.getStatus('ws-legacy');
  assert.equal(status.activeProvider, 'onedrive');
  assert.equal(status.decommissioningRequired, true);
  assert.ok(status.decommissioningReason && status.decommissioningReason.toLowerCase().includes('discontinu'));
  assert.ok(tokenMap['ws-legacy'].onedrive, 'Legacy OneDrive token must remain intact until explicit disconnect');

  // Trying to connect Google Drive while OneDrive is still active must fail with 409 conflict
  await assert.rejects(
    () => coordinator.assertCanConnect('ws-legacy', 'google-drive'),
    (err: unknown) => {
      assert.ok(err instanceof ByosExclusiveConflictError);
      assert.equal(err.status, 409);
      return true;
    }
  );

  // Explicit disconnect invokes cleanup callback, clears legacy OneDrive cleanly, and unlocks Google Drive
  await coordinator.disconnectProvider('ws-legacy', 'onedrive' as any, {
    onDisconnectCleanup: async () => {
      delete tokenMap['ws-legacy'].onedrive;
    },
  });
  const afterDisconnect = await coordinator.getStatus('ws-legacy');
  assert.equal(afterDisconnect.activeProvider, 'none');
  assert.equal(afterDisconnect.decommissioningRequired, false);
  await coordinator.assertCanConnect('ws-legacy', 'google-drive');
});

test('legacy OneDrive connection state blocks new uploads and labels provider clearly as discontinued', async () => {
  const state = await resolveByosConnectionState({
    activeProviderId: 'onedrive',
    workspaceId: 'ws-legacy',
    isDemoMode: false,
    isOnline: true,
    serverBrokerConnected: true,
    serverBrokerProvider: 'onedrive',
  });

  assert.equal(state.canUpload, false);
  assert.ok(state.label.toLowerCase().includes('discontinued'));
  assert.ok((state.message || '').toLowerCase().includes('discontinu'));
  assert.ok(getProviderDisplayLabel('onedrive').toLowerCase().includes('discontinued'));
});
