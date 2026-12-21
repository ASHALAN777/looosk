import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createGoogleByosTokenStore } from '../../src/lib/googleByosTokens';

function createMockFirestoreDb() {
  const docs = new Map<string, Record<string, unknown>>();

  const makeDocRef = (docPath: string) => ({
    path: docPath,
    async set(data: Record<string, unknown>) {
      docs.set(docPath, { ...data });
    },
    async get() {
      const data = docs.get(docPath);
      return {
        exists: Boolean(data),
        data: () => (data ? { ...data } : undefined),
        ref: makeDocRef(docPath),
      };
    },
    async delete() {
      docs.delete(docPath);
    },
  });

  const makeCollectionRef = (colPath: string) => ({
    doc(id: string) {
      return makeDocRef(`${colPath}/${id}`);
    },
    limit() {
      return {
        async get() {
          const prefix = `${colPath}/`;
          const matched = Array.from(docs.entries())
            .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
            .map(([k, v]) => ({
              exists: true,
              data: () => ({ ...v }),
              ref: makeDocRef(k),
            }));
          return { empty: matched.length === 0, docs: matched };
        },
      };
    },
    where() {
      return this.limit();
    },
  });

  return {
    docs,
    collection(name: string) {
      return {
        ...makeCollectionRef(name),
        doc(id: string) {
          return {
            ...makeDocRef(`${name}/${id}`),
            collection(subName: string) {
              return makeCollectionRef(`${name}/${id}/${subName}`);
            },
          };
        },
      };
    },
  };
}

describe('Five Targeted Production Fixes', () => {
  it('1. stores AES-256-GCM encrypted BYOS tokens in workspaces/{workspaceId}/byos_tokens/{docId} and removes Secret Manager completely', async () => {
    const mockDb = createMockFirestoreDb();
    const origNodeEnv = process.env.NODE_ENV;
    const origVitest = process.env.VITEST;
    const origWorkerId = process.env.VITEST_WORKER_ID;
    const origByosDir = process.env.BYOS_CREDENTIAL_STORE_DIR;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Secret Manager HTTP calls must never occur');
    });

    try {
      // Simulate Railway production runtime where !isTestRuntime() and BYOS_CREDENTIAL_STORE_DIR is unset
      process.env.NODE_ENV = 'production';
      delete process.env.VITEST;
      delete process.env.VITEST_WORKER_ID;
      delete process.env.BYOS_CREDENTIAL_STORE_DIR;

      const store = createGoogleByosTokenStore({
        encryptionSecret: 'test-secret-for-firestore-byos-tokens',
        firestoreDbGetter: () => mockDb as unknown as ReturnType<typeof import('../../src/lib/firebaseAdmin').getFirebaseAdminFirestore>,
      });

      await store.saveToken({
        workspaceId: 'ws_railway_1',
        uid: 'user_owner_1',
        provider: 'google-drive',
        credentialScope: 'owner_workspace_shared',
        email: 'owner@example.com',
        refreshToken: '1//0gRefreshTokenPlaintextSecret',
        accessToken: 'ya29.access',
        accessTokenExpiresAtIso: '2026-12-20T12:00:00.000Z',
      });

      expect(fetchSpy).not.toHaveBeenCalled();

      const storedPaths = Array.from(mockDb.docs.keys());
      expect(storedPaths.length).toBe(1);
      expect(storedPaths[0]).toMatch(/^workspaces\/ws_railway_1\/byos_tokens\/byos_googledrive_[a-f0-9]+$/);

      const rawDoc = mockDb.docs.get(storedPaths[0])!;
      expect(rawDoc.alg).toBe('aes-256-gcm');
      expect(typeof rawDoc.iv).toBe('string');
      expect(typeof rawDoc.authTag).toBe('string');
      expect(typeof rawDoc.ciphertext).toBe('string');
      expect(rawDoc.encryptedToken).toBe(rawDoc.ciphertext);
      expect(rawDoc.keyVersion).toBe(1);
      expect(rawDoc.provider).toBe('google-drive');
      expect(typeof rawDoc.updatedAt).toBe('string');
      expect(JSON.stringify(rawDoc)).not.toContain('1//0gRefreshTokenPlaintextSecret');

      const loaded = await store.getToken({
        workspaceId: 'ws_railway_1',
        uid: 'user_owner_1',
        provider: 'google-drive',
      });
      expect(loaded).not.toBeNull();
      expect(loaded!.refreshToken).toBe('1//0gRefreshTokenPlaintextSecret');
      expect(loaded!.email).toBe('owner@example.com');

      const shared = await store.getWorkspaceSharedToken({
        workspaceId: 'ws_railway_1',
        provider: 'google-drive',
      });
      expect(shared?.refreshToken).toBe('1//0gRefreshTokenPlaintextSecret');

      await store.deleteWorkspaceTokens('ws_railway_1');
      expect(mockDb.docs.size).toBe(0);
    } finally {
      fetchSpy.mockRestore();
      if (origNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = origNodeEnv;
      if (origVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = origVitest;
      if (origWorkerId === undefined) delete process.env.VITEST_WORKER_ID;
      else process.env.VITEST_WORKER_ID = origWorkerId;
      if (origByosDir === undefined) delete process.env.BYOS_CREDENTIAL_STORE_DIR;
      else process.env.BYOS_CREDENTIAL_STORE_DIR = origByosDir;
    }

    const rulesSrc = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
    expect(rulesSrc).toMatch(/match \/byos_tokens\/\{tokenId\}\s*\{\s*allow read, write: if false;\s*\}/);

    const tokenSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/googleByosTokens.ts'), 'utf8');
    expect(tokenSrc).not.toContain('createGcpSecretManagerBackend');
    expect(tokenSrc).not.toContain('secretmanager.googleapis.com');
    expect(tokenSrc).not.toContain('USE_GCP_SECRET_MANAGER');
    expect(tokenSrc).not.toContain('credCfg.serviceAccount || process.env.K_SERVICE');
  });

  it('2. locks TopBar billing shortcut strictly to Company Admin (never grantable via custom role)', () => {
    const topBarSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/TopBar.tsx'), 'utf8');
    const workspaceSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/CrmWorkspace.tsx'), 'utf8');

    expect(topBarSrc).toContain('canManageBilling?: boolean;');
    expect(topBarSrc).toContain('const canAccessBilling = isDemo || isCompanyAdmin || canManageBilling;');
    expect(workspaceSrc).toContain('const hasBillingPermission = isCompanyAdmin;');
    expect(workspaceSrc).not.toContain("assignedRole?.permissions?.includes('manage_billing')");
    expect(workspaceSrc).toContain('canManageBilling={hasBillingPermission}');
  });

  it('3. shows Accept/Decline only to recipient and status pill plus Cancel Request for sender on shares/transfers', () => {
    const drawerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/RecordDetailDrawer.tsx'), 'utf8');
    const teamHubSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/TeamHubView.tsx'), 'utf8');

    expect(drawerSrc).toContain('const isRecipient = isDemoMode || currentUid === sh.recipientUid;');
    expect(drawerSrc).toContain('const isRecipient = isDemoMode || currentUid === xf.newOwnerUid;');
    expect(drawerSrc).toContain('Pending acceptance by {recipientName}');
    expect(drawerSrc).toContain('Cancel Request');

    expect(teamHubSrc).toContain('isDemoMode || currentUserUid === s.recipientUid');
    expect(teamHubSrc).toContain('isDemoMode || currentUserUid === tx.newOwnerUid');
    expect(teamHubSrc).toContain('Pending acceptance by {toLabel}');
    expect(teamHubSrc).toContain('Cancel Request');
  });

  it('4. formats team role selector dropdown labels with scope and permission counts', () => {
    const teamHubSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/TeamHubView.tsx'), 'utf8');
    expect(teamHubSrc).toContain('<option value="">Standard Staff · Base Access</option>');
    expect(teamHubSrc).toContain(
      '{r.name} · Custom Role ({r.permissions.length}/{ALLOWED_CUSTOM_ROLE_PERMISSIONS.length} permissions)'
    );
  });

  it('5. isolates invoice printing via a single document.body print portal', () => {
    const quotesSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/QuotesView.tsx'), 'utf8');
    const cssSrc = fs.readFileSync(path.join(process.cwd(), 'src/index.css'), 'utf8');

    expect(quotesSrc).toContain("import { createPortal } from 'react-dom';");
    expect(quotesSrc).toContain('data-testid="quote-print-portal"');
    expect(quotesSrc).toContain('createPortal(');
    expect(quotesSrc).not.toContain('printable-quote-content');

    expect(cssSrc).toContain('body:has(> .quote-print-portal) > :not(.quote-print-portal)');
    expect(cssSrc).toContain('display: none !important;');
    expect(cssSrc).toContain('.quote-print-portal');
  });
});
