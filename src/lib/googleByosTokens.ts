import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getFirebaseAdminFirestore, resolveFirebaseAdminCredentialConfig } from './firebaseAdmin.ts';

export type CloudByosProviderId = 'google-drive' | 'onedrive' | 'dropbox';
export type ByosCredentialScope = 'owner_workspace_shared' | 'user_scoped';

export interface StoredGoogleByosToken {
  workspaceId: string;
  uid: string;
  provider: CloudByosProviderId;
  credentialScope: ByosCredentialScope;
  email: string | null;
  refreshToken: string;
  accessToken?: string | null;
  accessTokenExpiresAtIso?: string | null;
  keyVersion: number;
  updatedAtIso: string;
}

export interface GoogleByosTokenStore {
  saveToken: (params: {
    workspaceId: string;
    uid: string;
    email: string | null;
    refreshToken: string;
    provider?: CloudByosProviderId;
    credentialScope?: ByosCredentialScope;
    accessToken?: string | null;
    accessTokenExpiresAtIso?: string | null;
  }) => Promise<void>;
  getToken: (params: {
    workspaceId: string;
    uid: string;
    provider?: CloudByosProviderId;
  }) => Promise<StoredGoogleByosToken | null>;
  getWorkspaceSharedToken: (params: {
    workspaceId: string;
    provider?: CloudByosProviderId;
  }) => Promise<StoredGoogleByosToken | null>;
  deleteToken: (params: {
    workspaceId: string;
    uid: string;
    provider?: CloudByosProviderId;
  }) => Promise<void>;
  deleteWorkspaceTokens: (workspaceId: string) => Promise<void>;
}

export interface EncryptedCredentialEnvelope {
  v: 2;
  alg: 'aes-256-gcm';
  keyVersion: number;
  workspaceId: string;
  uid: string;
  provider: CloudByosProviderId;
  credentialScope: ByosCredentialScope;
  email: string | null;
  iv: string;
  authTag: string;
  ciphertext: string;
  updatedAtIso: string;
}

export class ByosCredentialStoreError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ByosCredentialStoreError';
    this.status = status;
    this.code = code;
  }
}

export interface DurableCredentialBackend {
  name: 'firestore' | 'gcp-secret-manager' | 'durable-directory' | 'test-memory';
  put: (storageKey: string, envelope: EncryptedCredentialEnvelope) => Promise<void>;
  get: (storageKey: string, workspaceId?: string) => Promise<EncryptedCredentialEnvelope | null>;
  delete: (storageKey: string, workspaceId?: string) => Promise<void>;
  deleteByWorkspace?: (workspaceId: string) => Promise<void>;
}

interface DecryptedSecretPayload {
  refreshToken: string;
  accessToken?: string | null;
  accessTokenExpiresAtIso?: string | null;
}

function isTestRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID)
  );
}

function deriveAes256KeyFromSecret(secretSource: string, keyVersion: number): Buffer {
  return crypto
    .createHash('sha256')
    .update(`veylo-byos-cred-v2:kv=${keyVersion}:${secretSource.trim()}`, 'utf8')
    .digest();
}

function resolvePrimarySecret(explicitSecret?: string): string {
  const configured = (
    explicitSecret ||
    process.env.BYOS_TOKEN_ENCRYPTION_KEY ||
    process.env.APP_SECRET ||
    process.env.MASTER_SESSION_SECRET ||
    ''
  ).trim();
  if (configured) return configured;
  if (isTestRuntime()) {
    return 'veylo-test-only-byos-encryption-key-v2-do-not-use-in-prod';
  }
  throw new ByosCredentialStoreError(
    503,
    'BYOS_CREDENTIAL_KEY_MISSING',
    'Server BYOS_TOKEN_ENCRYPTION_KEY is not configured; cannot encrypt or decrypt provider credentials.'
  );
}

function resolveKeyVersion(explicitVersion?: number): number {
  if (typeof explicitVersion === 'number' && Number.isInteger(explicitVersion) && explicitVersion >= 1) {
    return explicitVersion;
  }
  const envVer = Number(process.env.BYOS_TOKEN_KEY_VERSION || '1');
  return Number.isInteger(envVer) && envVer >= 1 ? envVer : 1;
}

export function encryptGoogleRefreshToken(
  refreshToken: string,
  secretSource?: string,
  keyVersion?: number
): { iv: string; authTag: string; ciphertext: string; keyVersion: number } {
  const ver = resolveKeyVersion(keyVersion);
  const rawSecret = resolvePrimarySecret(secretSource);
  const key = deriveAes256KeyFromSecret(rawSecret, ver);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(refreshToken, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    keyVersion: ver,
  };
}

export function decryptGoogleRefreshToken(
  payload: { iv: string; authTag: string; ciphertext: string; keyVersion?: number },
  secretSource?: string,
  previousSecrets: string[] = []
): string {
  const primary = resolvePrimarySecret(secretSource);
  const candidates = [primary, ...previousSecrets.map((s) => s.trim()).filter(Boolean)];
  const versions = Array.from(
    new Set([
      typeof payload.keyVersion === 'number' && payload.keyVersion >= 1 ? payload.keyVersion : 1,
      resolveKeyVersion(),
      1,
    ])
  );

  let lastErr: unknown = null;
  for (const secret of candidates) {
    for (const ver of versions) {
      try {
        const key = deriveAes256KeyFromSecret(secret, ver);
        const decipher = crypto.createDecipheriv(
          'aes-256-gcm',
          key,
          Buffer.from(payload.iv, 'base64')
        );
        decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
        const decrypted = Buffer.concat([
          decipher.update(Buffer.from(payload.ciphertext, 'base64')),
          decipher.final(),
        ]);
        return decrypted.toString('utf8');
      } catch (err) {
        lastErr = err;
      }
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Unable to decrypt BYOS credential envelope.');
}

function buildDeterministicStorageKey(params: {
  workspaceId: string;
  uid: string;
  provider: CloudByosProviderId;
  credentialScope: ByosCredentialScope;
  hmacSecret: string;
}): string {
  const scopePart =
    params.credentialScope === 'owner_workspace_shared'
      ? `${params.workspaceId}::${params.provider}::owner_workspace_shared`
      : `${params.workspaceId}::${params.provider}::${params.uid}`;
  const digest = crypto
    .createHmac('sha256', params.hmacSecret)
    .update(scopePart)
    .digest('hex')
    .slice(0, 40);
  return `byos_${params.provider.replace(/[^a-z0-9]/g, '')}_${digest}`;
}

function createDurableDirectoryBackend(dirPath: string): DurableCredentialBackend {
  const resolvedDir = path.resolve(dirPath);
  const metaIndexPath = path.join(resolvedDir, '_workspace_index.json');

  const fileFor = (storageKey: string): string => {
    const safe = storageKey.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(resolvedDir, `${safe}.enc.json`);
  };

  const readIndex = async (): Promise<Record<string, string[]>> => {
    try {
      const raw = await fs.readFile(metaIndexPath, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, string[]>) : {};
    } catch {
      return {};
    }
  };

  const writeIndex = async (idx: Record<string, string[]>): Promise<void> => {
    await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
    const tmp = `${metaIndexPath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(idx), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, metaIndexPath);
  };

  return {
    name: 'durable-directory',
    async put(storageKey, envelope) {
      await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 });
      const target = fileFor(storageKey);
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, target);

      const idx = await readIndex();
      const set = new Set(idx[envelope.workspaceId] || []);
      set.add(storageKey);
      idx[envelope.workspaceId] = Array.from(set);
      await writeIndex(idx);
    },
    async get(storageKey) {
      try {
        const raw = await fs.readFile(fileFor(storageKey), 'utf8');
        const parsed = JSON.parse(raw) as EncryptedCredentialEnvelope;
        return parsed && typeof parsed.ciphertext === 'string' ? parsed : null;
      } catch {
        return null;
      }
    },
    async delete(storageKey) {
      await fs.unlink(fileFor(storageKey)).catch(() => undefined);
    },
    async deleteByWorkspace(workspaceId) {
      const idx = await readIndex();
      const keys = idx[workspaceId] || [];
      for (const key of keys) {
        await fs.unlink(fileFor(key)).catch(() => undefined);
      }
      if (workspaceId in idx) {
        delete idx[workspaceId];
        await writeIndex(idx);
      }
    },
  };
}

function createSignedJwtForServiceAccount(
  clientEmail: string,
  privateKey: string,
  scope: string
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claim = Buffer.from(
    JSON.stringify({
      iss: clientEmail,
      scope,
      aud: 'https://oauth2.googleapis.com/token',
      exp: nowSec + 3600,
      iat: nowSec,
    })
  ).toString('base64url');
  const unsigned = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const signature = signer.sign(privateKey, 'base64url');
  return `${unsigned}.${signature}`;
}

function createGcpSecretManagerBackend(
  projectId: string,
  fetchImpl: typeof fetch = fetch
): DurableCredentialBackend {
  let cachedToken: { token: string; expiresAtMs: number } | null = null;
  const credCfg = resolveFirebaseAdminCredentialConfig();

  const getAccessToken = async (): Promise<string> => {
    if (cachedToken && cachedToken.expiresAtMs > Date.now() + 60_000) {
      return cachedToken.token;
    }
    if (credCfg.serviceAccount?.clientEmail && credCfg.serviceAccount?.privateKey) {
      const assertion = createSignedJwtForServiceAccount(
        credCfg.serviceAccount.clientEmail,
        credCfg.serviceAccount.privateKey,
        'https://www.googleapis.com/auth/cloud-platform'
      );
      const resp = await fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
      });
      if (!resp.ok) {
        throw new ByosCredentialStoreError(
          503,
          'SECRET_MANAGER_AUTH_FAILED',
          'Unable to authenticate with GCP Secret Manager.'
        );
      }
      const json = (await resp.json()) as { access_token?: string; expires_in?: number };
      if (!json.access_token) {
        throw new ByosCredentialStoreError(
          503,
          'SECRET_MANAGER_AUTH_FAILED',
          'GCP Secret Manager token missing.'
        );
      }
      cachedToken = {
        token: json.access_token,
        expiresAtMs: Date.now() + (Number(json.expires_in) || 3500) * 1000,
      };
      return cachedToken.token;
    }

    // Cloud Run / GCE Metadata Server fallback
    const metaResp = await fetchImpl(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' } }
    ).catch(() => null);
    if (!metaResp || !metaResp.ok) {
      throw new ByosCredentialStoreError(
        503,
        'SECRET_MANAGER_UNAVAILABLE',
        'Durable GCP Secret Manager credentials unavailable.'
      );
    }
    const meta = (await metaResp.json()) as { access_token?: string; expires_in?: number };
    if (!meta.access_token) {
      throw new ByosCredentialStoreError(
        503,
        'SECRET_MANAGER_UNAVAILABLE',
        'Metadata access token missing.'
      );
    }
    cachedToken = {
      token: meta.access_token,
      expiresAtMs: Date.now() + (Number(meta.expires_in) || 3500) * 1000,
    };
    return cachedToken.token;
  };

  const baseUrl = `https://secretmanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}`;

  return {
    name: 'gcp-secret-manager',
    async put(storageKey, envelope) {
      const token = await getAccessToken();
      const secretUrl = `${baseUrl}/secrets/${encodeURIComponent(storageKey)}`;
      const existsResp = await fetchImpl(secretUrl, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (existsResp.status === 404) {
        const createResp = await fetchImpl(
          `${baseUrl}/secrets?secretId=${encodeURIComponent(storageKey)}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              replication: { automatic: {} },
              labels: {
                app: 'veylo-crm',
                provider: envelope.provider.replace(/[^a-z0-9_-]/g, '-'),
              },
            }),
          }
        );
        if (!createResp.ok && createResp.status !== 409) {
          throw new ByosCredentialStoreError(
            502,
            'SECRET_MANAGER_WRITE_FAILED',
            'Failed to initialize Secret Manager container for BYOS token.'
          );
        }
      }
      const addVerResp = await fetchImpl(`${secretUrl}:addVersion`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          payload: {
            data: Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64'),
          },
        }),
      });
      if (!addVerResp.ok) {
        throw new ByosCredentialStoreError(
          502,
          'SECRET_MANAGER_WRITE_FAILED',
          'Failed to write encrypted BYOS token version to Secret Manager.'
        );
      }
    },
    async get(storageKey) {
      const token = await getAccessToken();
      const resp = await fetchImpl(
        `${baseUrl}/secrets/${encodeURIComponent(storageKey)}/versions/latest:access`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (resp.status === 404) return null;
      if (!resp.ok) {
        throw new ByosCredentialStoreError(
          502,
          'SECRET_MANAGER_READ_FAILED',
          'Failed to read encrypted BYOS token from Secret Manager.'
        );
      }
      const json = (await resp.json()) as { payload?: { data?: string } };
      const b64 = json.payload?.data;
      if (!b64) return null;
      const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as EncryptedCredentialEnvelope;
      return parsed && typeof parsed.ciphertext === 'string' ? parsed : null;
    },
    async delete(storageKey) {
      const token = await getAccessToken();
      const resp = await fetchImpl(`${baseUrl}/secrets/${encodeURIComponent(storageKey)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!resp.ok && resp.status !== 404) {
        throw new ByosCredentialStoreError(
          502,
          'SECRET_MANAGER_DELETE_FAILED',
          'Failed to delete BYOS credential from Secret Manager.'
        );
      }
    },
  };
}

function createFirestoreCredentialBackend(
  getDb: () => ReturnType<typeof getFirebaseAdminFirestore> = getFirebaseAdminFirestore
): DurableCredentialBackend {
  const tokenCollection = (workspaceId: string) => {
    const safeWsId = workspaceId.trim();
    if (!safeWsId || safeWsId.includes('/')) {
      throw new ByosCredentialStoreError(
        400,
        'BYOS_INVALID_WORKSPACE_ID',
        'Invalid workspace ID for BYOS token storage.'
      );
    }
    return getDb().collection('workspaces').doc(safeWsId).collection('byos_tokens');
  };

  return {
    name: 'firestore',
    async put(storageKey, envelope) {
      const safeKey = storageKey.replace(/[^a-zA-Z0-9_-]/g, '_');
      await tokenCollection(envelope.workspaceId)
        .doc(safeKey)
        .set({
          v: envelope.v,
          alg: envelope.alg,
          keyVersion: envelope.keyVersion,
          workspaceId: envelope.workspaceId,
          uid: envelope.uid,
          provider: envelope.provider,
          credentialScope: envelope.credentialScope,
          email: envelope.email,
          iv: envelope.iv,
          authTag: envelope.authTag,
          ciphertext: envelope.ciphertext,
          encryptedToken: envelope.ciphertext,
          updatedAt: envelope.updatedAtIso,
          updatedAtIso: envelope.updatedAtIso,
        });
    },
    async get(storageKey, workspaceId) {
      if (!workspaceId) return null;
      const safeKey = storageKey.replace(/[^a-zA-Z0-9_-]/g, '_');
      const snap = await tokenCollection(workspaceId).doc(safeKey).get();
      if (!snap.exists) return null;
      const data = snap.data() as (Partial<EncryptedCredentialEnvelope> & {
        encryptedToken?: string;
        updatedAt?: string;
      }) | undefined;
      if (!data) return null;
      const ciphertext =
        typeof data.ciphertext === 'string' && data.ciphertext
          ? data.ciphertext
          : typeof data.encryptedToken === 'string' && data.encryptedToken
            ? data.encryptedToken
            : '';
      if (!ciphertext || typeof data.iv !== 'string' || typeof data.authTag !== 'string') {
        return null;
      }
      return {
        v: 2,
        alg: 'aes-256-gcm',
        keyVersion: typeof data.keyVersion === 'number' && data.keyVersion >= 1 ? data.keyVersion : 1,
        workspaceId: typeof data.workspaceId === 'string' ? data.workspaceId : workspaceId,
        uid: typeof data.uid === 'string' ? data.uid : '',
        provider: (data.provider as CloudByosProviderId) || 'google-drive',
        credentialScope: (data.credentialScope as ByosCredentialScope) || 'owner_workspace_shared',
        email: typeof data.email === 'string' ? data.email : null,
        iv: data.iv,
        authTag: data.authTag,
        ciphertext,
        updatedAtIso:
          typeof data.updatedAtIso === 'string'
            ? data.updatedAtIso
            : typeof data.updatedAt === 'string'
              ? data.updatedAt
              : new Date().toISOString(),
      };
    },
    async delete(storageKey, workspaceId) {
      if (!workspaceId) return;
      const safeKey = storageKey.replace(/[^a-zA-Z0-9_-]/g, '_');
      await tokenCollection(workspaceId).doc(safeKey).delete().catch(() => undefined);
    },
    async deleteByWorkspace(workspaceId) {
      const col = tokenCollection(workspaceId);
      const snap = await col.limit(200).get().catch(() => null);
      if (snap && !snap.empty) {
        for (const docSnap of snap.docs) {
          await docSnap.ref.delete().catch(() => undefined);
        }
      }
    },
  };
}

function createInMemoryTestBackend(): DurableCredentialBackend {
  const store = new Map<string, EncryptedCredentialEnvelope>();
  return {
    name: 'test-memory',
    async put(storageKey, envelope) {
      store.set(storageKey, envelope);
    },
    async get(storageKey) {
      return store.get(storageKey) ?? null;
    },
    async delete(storageKey) {
      store.delete(storageKey);
    },
    async deleteByWorkspace(workspaceId) {
      for (const [k, v] of store.entries()) {
        if (v.workspaceId === workspaceId) {
          store.delete(k);
        }
      }
    },
  };
}

async function bestEffortPurgeLegacyFirestoreTokenDoc(
  workspaceId: string,
  uid?: string
): Promise<void> {
  if (isTestRuntime()) return;
  try {
    const db = getFirebaseAdminFirestore();
    if (uid) {
      await db.collection('byos_google_tokens').doc(`${workspaceId}__${uid}`).delete().catch(() => undefined);
      await db.collection('byos_google_tokens').doc(`${workspaceId}_${uid}`).delete().catch(() => undefined);
    } else {
      const snap = await db
        .collection('byos_google_tokens')
        .where('workspaceId', '==', workspaceId)
        .limit(50)
        .get()
        .catch(() => null);
      if (snap && !snap.empty) {
        for (const docSnap of snap.docs) {
          await docSnap.ref.delete().catch(() => undefined);
        }
      }
    }
  } catch {
    // Non-fatal: Firestore legacy collection is deprecated and locked down
  }
}

export interface CreateGoogleByosTokenStoreOptions {
  encryptionSecret?: string;
  previousSecrets?: string[];
  keyVersion?: number;
  durableStoreDir?: string;
  backend?: DurableCredentialBackend;
  gcpProjectId?: string;
  fetchImpl?: typeof fetch;
  /** Opt-in override for Firestore Admin SDK storage (`workspaces/{workspaceId}/byos_tokens/{docId}`). */
  useFirestore?: boolean;
  /** Optional custom Firestore Admin getter (useful for unit testing). */
  firestoreDbGetter?: () => ReturnType<typeof getFirebaseAdminFirestore>;
}

/**
 * Durable, encrypted server-side credential store for Cloud BYOS OAuth refresh credentials.
 * - Defaults to AES-256-GCM encrypted envelopes in Firestore at
 *   `workspaces/{workspaceId}/byos_tokens/{docId}` via Firebase Admin SDK
 *   (client SDK access is strictly locked via `allow read, write: if false;` in `firestore.rules`).
 * - GCP Secret Manager is strictly opt-in via `USE_GCP_SECRET_MANAGER === 'true'`.
 * - Legacy unencrypted/top-level `byos_google_tokens` collection remains deprecated and purged.
 */
export function createGoogleByosTokenStore(
  options: CreateGoogleByosTokenStoreOptions = {}
): GoogleByosTokenStore {
  const previousSecrets =
    options.previousSecrets ??
    (process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV ? [process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV] : []);

  let resolvedBackend: DurableCredentialBackend | null = options.backend ?? null;

  const getBackend = (): DurableCredentialBackend => {
    if (resolvedBackend) return resolvedBackend;

    if (options.useFirestore === true) {
      resolvedBackend = createFirestoreCredentialBackend(
        options.firestoreDbGetter || getFirebaseAdminFirestore
      );
      return resolvedBackend;
    }

    const explicitDir = (
      options.durableStoreDir ||
      process.env.BYOS_CREDENTIAL_STORE_DIR ||
      ''
    ).trim();
    if (explicitDir) {
      resolvedBackend = createDurableDirectoryBackend(explicitDir);
      return resolvedBackend;
    }

    const credCfg = resolveFirebaseAdminCredentialConfig();
    const projectId = (
      options.gcpProjectId ||
      process.env.GOOGLE_CLOUD_PROJECT ||
      credCfg.projectId ||
      ''
    ).trim();
    // GCP Secret Manager is strictly opt-in so deployments like Railway (which set
    // Firebase Admin service-account credentials without Secret Manager IAM) use Firestore.
    if (
      !isTestRuntime() &&
      projectId &&
      process.env.USE_GCP_SECRET_MANAGER === 'true'
    ) {
      resolvedBackend = createGcpSecretManagerBackend(projectId, options.fetchImpl);
      return resolvedBackend;
    }

    if (isTestRuntime()) {
      resolvedBackend = createInMemoryTestBackend();
      return resolvedBackend;
    }

    if (
      options.useFirestore !== false &&
      (credCfg.serviceAccount || credCfg.projectId || process.env.NODE_ENV === 'production')
    ) {
      resolvedBackend = createFirestoreCredentialBackend(
        options.firestoreDbGetter || getFirebaseAdminFirestore
      );
      return resolvedBackend;
    }

    // Local non-production development storage strictly outside os.tmpdir()
    resolvedBackend = createDurableDirectoryBackend(
      path.join(process.cwd(), '.veylo-data', 'credentials')
    );
    return resolvedBackend;
  };

  const encryptEnvelope = (params: {
    workspaceId: string;
    uid: string;
    provider: CloudByosProviderId;
    credentialScope: ByosCredentialScope;
    email: string | null;
    payload: DecryptedSecretPayload;
  }): { storageKey: string; envelope: EncryptedCredentialEnvelope } => {
    const primarySecret = resolvePrimarySecret(options.encryptionSecret);
    const keyVersion = resolveKeyVersion(options.keyVersion);
    const encrypted = encryptGoogleRefreshToken(
      JSON.stringify(params.payload),
      primarySecret,
      keyVersion
    );
    const storageKey = buildDeterministicStorageKey({
      workspaceId: params.workspaceId,
      uid: params.uid,
      provider: params.provider,
      credentialScope: params.credentialScope,
      hmacSecret: primarySecret,
    });
    return {
      storageKey,
      envelope: {
        v: 2,
        alg: 'aes-256-gcm',
        keyVersion: encrypted.keyVersion,
        workspaceId: params.workspaceId,
        uid: params.uid,
        provider: params.provider,
        credentialScope: params.credentialScope,
        email: params.email ? params.email.trim().slice(0, 200) : null,
        iv: encrypted.iv,
        authTag: encrypted.authTag,
        ciphertext: encrypted.ciphertext,
        updatedAtIso: new Date().toISOString(),
      },
    };
  };

  const decryptEnvelope = async (
    envelope: EncryptedCredentialEnvelope,
    storageKey: string
  ): Promise<StoredGoogleByosToken | null> => {
    try {
      const plaintext = decryptGoogleRefreshToken(
        {
          iv: envelope.iv,
          authTag: envelope.authTag,
          ciphertext: envelope.ciphertext,
          keyVersion: envelope.keyVersion,
        },
        options.encryptionSecret,
        previousSecrets
      );
      let decoded: DecryptedSecretPayload;
      if (plaintext.startsWith('{')) {
        decoded = JSON.parse(plaintext) as DecryptedSecretPayload;
      } else {
        decoded = { refreshToken: plaintext };
      }
      if (!decoded.refreshToken) return null;

      // Transparent keyVersion rotation upgrade on read
      const targetKeyVersion = resolveKeyVersion(options.keyVersion);
      if (envelope.keyVersion !== targetKeyVersion) {
        const rotated = encryptEnvelope({
          workspaceId: envelope.workspaceId,
          uid: envelope.uid,
          provider: envelope.provider,
          credentialScope: envelope.credentialScope,
          email: envelope.email,
          payload: decoded,
        });
        await getBackend().put(storageKey, rotated.envelope);
      }

      return {
        workspaceId: envelope.workspaceId,
        uid: envelope.uid,
        provider: envelope.provider,
        credentialScope: envelope.credentialScope,
        email: envelope.email,
        refreshToken: decoded.refreshToken,
        accessToken: decoded.accessToken ?? null,
        accessTokenExpiresAtIso: decoded.accessTokenExpiresAtIso ?? null,
        keyVersion: targetKeyVersion,
        updatedAtIso: envelope.updatedAtIso,
      };
    } catch {
      return null;
    }
  };

  return {
    async saveToken({
      workspaceId,
      uid,
      email,
      refreshToken,
      provider = 'google-drive',
      credentialScope = 'owner_workspace_shared',
      accessToken = null,
      accessTokenExpiresAtIso = null,
    }) {
      const cleanToken = refreshToken.trim();
      if (!cleanToken) return;
      const backend = getBackend();
      const { storageKey, envelope } = encryptEnvelope({
        workspaceId,
        uid,
        provider,
        credentialScope,
        email,
        payload: {
          refreshToken: cleanToken,
          accessToken,
          accessTokenExpiresAtIso,
        },
      });
      await backend.put(storageKey, envelope);
      await bestEffortPurgeLegacyFirestoreTokenDoc(workspaceId, uid);
    },

    async getToken({ workspaceId, uid, provider = 'google-drive' }) {
      const primarySecret = resolvePrimarySecret(options.encryptionSecret);
      const backend = getBackend();

      // Check owner_workspace_shared first, then legacy user_scoped key
      const sharedKey = buildDeterministicStorageKey({
        workspaceId,
        uid,
        provider,
        credentialScope: 'owner_workspace_shared',
        hmacSecret: primarySecret,
      });
      const sharedEnv = await backend.get(sharedKey, workspaceId);
      if (sharedEnv) {
        return decryptEnvelope(sharedEnv, sharedKey);
      }

      const userKey = buildDeterministicStorageKey({
        workspaceId,
        uid,
        provider,
        credentialScope: 'user_scoped',
        hmacSecret: primarySecret,
      });
      const userEnv = await backend.get(userKey, workspaceId);
      if (userEnv) {
        return decryptEnvelope(userEnv, userKey);
      }
      return null;
    },

    async getWorkspaceSharedToken({ workspaceId, provider = 'google-drive' }) {
      const primarySecret = resolvePrimarySecret(options.encryptionSecret);
      const backend = getBackend();
      const sharedKey = buildDeterministicStorageKey({
        workspaceId,
        uid: workspaceId,
        provider,
        credentialScope: 'owner_workspace_shared',
        hmacSecret: primarySecret,
      });
      const sharedEnv = await backend.get(sharedKey, workspaceId);
      if (!sharedEnv) return null;
      return decryptEnvelope(sharedEnv, sharedKey);
    },

    async deleteToken({ workspaceId, uid, provider = 'google-drive' }) {
      const primarySecret = resolvePrimarySecret(options.encryptionSecret);
      const backend = getBackend();
      const sharedKey = buildDeterministicStorageKey({
        workspaceId,
        uid,
        provider,
        credentialScope: 'owner_workspace_shared',
        hmacSecret: primarySecret,
      });
      const userKey = buildDeterministicStorageKey({
        workspaceId,
        uid,
        provider,
        credentialScope: 'user_scoped',
        hmacSecret: primarySecret,
      });
      await backend.delete(sharedKey, workspaceId);
      await backend.delete(userKey, workspaceId);
      await bestEffortPurgeLegacyFirestoreTokenDoc(workspaceId, uid);
    },

    async deleteWorkspaceTokens(workspaceId: string) {
      const primarySecret = resolvePrimarySecret(options.encryptionSecret);
      const backend = getBackend();
      if (backend.deleteByWorkspace) {
        await backend.deleteByWorkspace(workspaceId);
      } else {
        for (const provider of ['google-drive', 'onedrive', 'dropbox'] as CloudByosProviderId[]) {
          const sharedKey = buildDeterministicStorageKey({
            workspaceId,
            uid: workspaceId,
            provider,
            credentialScope: 'owner_workspace_shared',
            hmacSecret: primarySecret,
          });
          await backend.delete(sharedKey, workspaceId).catch(() => undefined);
        }
      }
      await bestEffortPurgeLegacyFirestoreTokenDoc(workspaceId);
    },
  };
}
