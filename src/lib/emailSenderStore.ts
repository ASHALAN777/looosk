import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { EmailProviderId, EmailSenderAccountPublic, EmailSenderStatus } from '../types/crm';
import { getFirebaseAdminFirestore, resolveFirebaseAdminCredentialConfig } from './firebaseAdmin.ts';
import {
  ByosCredentialStoreError,
  decryptGoogleRefreshToken,
  encryptGoogleRefreshToken,
} from './googleByosTokens.ts';

export type EmailSenderSecretPayload =
  | {
      kind: 'oauth';
      refreshToken: string;
      accessToken?: string | null;
      accessTokenExpiresAtIso?: string | null;
    }
  | {
      kind: 'smtp';
      preset: 'zoho-in' | 'zoho-global' | 'custom';
      host: string;
      port: 465 | 587 | 2525;
      username: string;
      fromEmail: string;
      fromName: string;
      appPassword: string;
    };

export interface StoredEmailSenderRecord {
  id: string;
  workspaceId: string;
  ownerUid: string;
  provider: EmailProviderId;
  email: string;
  fromName: string;
  label: string;
  scope: 'workspace' | 'user';
  smtpHost?: string;
  smtpPort?: 465 | 587 | 2525;
  smtpPreset?: 'zoho-in' | 'zoho-global' | 'custom';
  status: EmailSenderStatus;
  isDefault: boolean;
  lastTestedAtIso: string | null;
  lastError: string | null;
  keyVersion: number;
  createdAtIso: string;
  updatedAtIso: string;
  secret: EmailSenderSecretPayload;
}

export interface EncryptedEmailSenderDoc {
  v: 1;
  kind: 'email_sender';
  alg: 'aes-256-gcm';
  keyVersion: number;
  id: string;
  workspaceId: string;
  ownerUid: string;
  provider: EmailProviderId;
  email: string;
  fromName: string;
  label: string;
  scope: 'workspace' | 'user';
  smtpHost?: string;
  smtpPort?: 465 | 587 | 2525;
  smtpPreset?: 'zoho-in' | 'zoho-global' | 'custom';
  status: EmailSenderStatus;
  isDefault: boolean;
  lastTestedAtIso: string | null;
  lastError: string | null;
  iv: string;
  authTag: string;
  ciphertext: string;
  createdAtIso: string;
  updatedAtIso: string;
}

export interface EmailSenderBackend {
  name: 'firestore' | 'durable-directory' | 'test-memory';
  put: (workspaceId: string, docId: string, doc: EncryptedEmailSenderDoc) => Promise<void>;
  get: (workspaceId: string, docId: string) => Promise<EncryptedEmailSenderDoc | null>;
  list: (workspaceId: string) => Promise<EncryptedEmailSenderDoc[]>;
  delete: (workspaceId: string, docId: string) => Promise<void>;
  deleteWorkspace?: (workspaceId: string) => Promise<void>;
}

export interface EmailSenderStore {
  listSenders: (workspaceId: string) => Promise<EmailSenderAccountPublic[]>;
  getSenderWithSecret: (
    workspaceId: string,
    senderId: string
  ) => Promise<StoredEmailSenderRecord | null>;
  saveOAuthSender: (params: {
    workspaceId: string;
    ownerUid: string;
    provider: 'gmail' | 'outlook';
    email: string;
    fromName?: string;
    label?: string;
    scope?: 'workspace' | 'user';
    senderId?: string;
    refreshToken: string;
    accessToken?: string | null;
    accessTokenExpiresAtIso?: string | null;
    isDefault?: boolean;
  }) => Promise<EmailSenderAccountPublic>;
  saveSmtpSender: (params: {
    workspaceId: string;
    ownerUid: string;
    senderId?: string;
    preset: 'zoho-in' | 'zoho-global' | 'custom';
    host: string;
    port: 465 | 587 | 2525;
    username: string;
    fromEmail: string;
    fromName: string;
    label?: string;
    appPassword: string;
    scope?: 'workspace' | 'user';
    isDefault?: boolean;
  }) => Promise<EmailSenderAccountPublic>;
  updateSenderStatus: (params: {
    workspaceId: string;
    senderId: string;
    status: EmailSenderStatus;
    lastError?: string | null;
    lastTestedAtIso?: string | null;
    updatedTokens?: {
      accessToken?: string | null;
      refreshToken?: string | null;
      accessTokenExpiresAtIso?: string | null;
    };
  }) => Promise<EmailSenderAccountPublic | null>;
  setDefaultSender: (workspaceId: string, senderId: string) => Promise<EmailSenderAccountPublic | null>;
  deleteSender: (workspaceId: string, senderId: string) => Promise<boolean>;
  deleteWorkspaceSenders: (workspaceId: string) => Promise<void>;
}

function isTestRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID)
  );
}

function resolveKeyVersion(explicitVersion?: number): number {
  if (typeof explicitVersion === 'number' && Number.isInteger(explicitVersion) && explicitVersion >= 1) {
    return explicitVersion;
  }
  const envVer = Number(process.env.BYOS_TOKEN_KEY_VERSION || '1');
  return Number.isInteger(envVer) && envVer >= 1 ? envVer : 1;
}

function senderDocId(senderId: string): string {
  const safe = senderId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return safe.startsWith('email_') ? safe : `email_${safe}`;
}

export function toPublicEmailSender(
  doc: Pick<
    EncryptedEmailSenderDoc,
    | 'id'
    | 'workspaceId'
    | 'ownerUid'
    | 'provider'
    | 'email'
    | 'fromName'
    | 'label'
    | 'scope'
    | 'smtpHost'
    | 'smtpPort'
    | 'smtpPreset'
    | 'status'
    | 'isDefault'
    | 'lastTestedAtIso'
    | 'lastError'
    | 'createdAtIso'
    | 'updatedAtIso'
  >
): EmailSenderAccountPublic {
  return {
    id: doc.id,
    workspaceId: doc.workspaceId,
    ownerUid: doc.ownerUid,
    provider: doc.provider,
    email: doc.email,
    fromName: doc.fromName,
    label: doc.label,
    scope: doc.scope,
    ...(doc.smtpHost ? { smtpHost: doc.smtpHost } : {}),
    ...(doc.smtpPort ? { smtpPort: doc.smtpPort } : {}),
    ...(doc.smtpPreset ? { smtpPreset: doc.smtpPreset } : {}),
    status: doc.status,
    isDefault: Boolean(doc.isDefault),
    lastTestedAtIso: doc.lastTestedAtIso ?? null,
    lastError: doc.lastError ?? null,
    createdAtIso: doc.createdAtIso,
    updatedAtIso: doc.updatedAtIso,
  };
}

function createInMemoryEmailSenderBackend(): EmailSenderBackend {
  const store = new Map<string, Map<string, EncryptedEmailSenderDoc>>();
  const ensureWs = (wsId: string) => {
    let wsMap = store.get(wsId);
    if (!wsMap) {
      wsMap = new Map();
      store.set(wsId, wsMap);
    }
    return wsMap;
  };
  return {
    name: 'test-memory',
    async put(workspaceId, docId, doc) {
      ensureWs(workspaceId).set(docId, { ...doc });
    },
    async get(workspaceId, docId) {
      const found = ensureWs(workspaceId).get(docId);
      return found ? { ...found } : null;
    },
    async list(workspaceId) {
      return Array.from(ensureWs(workspaceId).values()).map((d) => ({ ...d }));
    },
    async delete(workspaceId, docId) {
      ensureWs(workspaceId).delete(docId);
    },
    async deleteWorkspace(workspaceId) {
      store.delete(workspaceId);
    },
  };
}

function createDurableDirectoryEmailSenderBackend(dirPath: string): EmailSenderBackend {
  const resolvedDir = path.resolve(dirPath);
  const wsDir = (workspaceId: string) => {
    const safeWs = workspaceId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(resolvedDir, safeWs);
  };
  const fileFor = (workspaceId: string, docId: string) => {
    const safeDoc = docId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(wsDir(workspaceId), `${safeDoc}.enc.json`);
  };

  return {
    name: 'durable-directory',
    async put(workspaceId, docId, doc) {
      const dir = wsDir(workspaceId);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const target = fileFor(workspaceId, docId);
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(doc), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, target);
    },
    async get(workspaceId, docId) {
      try {
        const raw = await fs.readFile(fileFor(workspaceId, docId), 'utf8');
        const parsed = JSON.parse(raw) as EncryptedEmailSenderDoc;
        return parsed && parsed.kind === 'email_sender' && typeof parsed.ciphertext === 'string'
          ? parsed
          : null;
      } catch {
        return null;
      }
    },
    async list(workspaceId) {
      try {
        const dir = wsDir(workspaceId);
        const files = await fs.readdir(dir);
        const out: EncryptedEmailSenderDoc[] = [];
        for (const f of files) {
          if (!f.startsWith('email_') || !f.endsWith('.enc.json')) continue;
          try {
            const raw = await fs.readFile(path.join(dir, f), 'utf8');
            const parsed = JSON.parse(raw) as EncryptedEmailSenderDoc;
            if (parsed && parsed.kind === 'email_sender' && typeof parsed.ciphertext === 'string') {
              out.push(parsed);
            }
          } catch {
            // Skip unreadable entry
          }
        }
        return out;
      } catch {
        return [];
      }
    },
    async delete(workspaceId, docId) {
      await fs.unlink(fileFor(workspaceId, docId)).catch(() => undefined);
    },
    async deleteWorkspace(workspaceId) {
      await fs.rm(wsDir(workspaceId), { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

function createFirestoreEmailSenderBackend(
  getDb: () => ReturnType<typeof getFirebaseAdminFirestore> = getFirebaseAdminFirestore
): EmailSenderBackend {
  const tokenCollection = (workspaceId: string) => {
    const safeWsId = workspaceId.trim();
    if (!safeWsId || safeWsId.includes('/')) {
      throw new ByosCredentialStoreError(
        400,
        'EMAIL_SENDER_INVALID_WORKSPACE_ID',
        'Invalid workspace ID for email sender storage.'
      );
    }
    return getDb().collection('workspaces').doc(safeWsId).collection('byos_tokens');
  };

  return {
    name: 'firestore',
    async put(workspaceId, docId, doc) {
      await tokenCollection(workspaceId).doc(docId).set(doc);
    },
    async get(workspaceId, docId) {
      const snap = await tokenCollection(workspaceId).doc(docId).get();
      if (!snap.exists) return null;
      const data = snap.data() as Partial<EncryptedEmailSenderDoc> | undefined;
      if (!data || data.kind !== 'email_sender' || typeof data.ciphertext !== 'string') {
        return null;
      }
      return data as EncryptedEmailSenderDoc;
    },
    async list(workspaceId) {
      const snap = await tokenCollection(workspaceId)
        .where('kind', '==', 'email_sender')
        .limit(100)
        .get();
      const out: EncryptedEmailSenderDoc[] = [];
      for (const docSnap of snap.docs) {
        const data = docSnap.data() as Partial<EncryptedEmailSenderDoc> | undefined;
        if (data && data.kind === 'email_sender' && typeof data.ciphertext === 'string') {
          out.push(data as EncryptedEmailSenderDoc);
        }
      }
      return out;
    },
    async delete(workspaceId, docId) {
      await tokenCollection(workspaceId).doc(docId).delete().catch(() => undefined);
    },
    async deleteWorkspace(workspaceId) {
      const snap = await tokenCollection(workspaceId)
        .where('kind', '==', 'email_sender')
        .limit(100)
        .get()
        .catch(() => null);
      if (snap && !snap.empty) {
        for (const d of snap.docs) {
          await d.ref.delete().catch(() => undefined);
        }
      }
    },
  };
}

export interface CreateEmailSenderStoreOptions {
  encryptionSecret?: string;
  previousSecrets?: string[];
  keyVersion?: number;
  durableStoreDir?: string;
  backend?: EmailSenderBackend;
  useFirestore?: boolean;
  firestoreDbGetter?: () => ReturnType<typeof getFirebaseAdminFirestore>;
}

export function createEmailSenderStore(
  options: CreateEmailSenderStoreOptions = {}
): EmailSenderStore {
  const previousSecrets =
    options.previousSecrets ??
    (process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV ? [process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV] : []);

  let resolvedBackend: EmailSenderBackend | null = options.backend ?? null;

  const getBackend = (): EmailSenderBackend => {
    if (resolvedBackend) return resolvedBackend;

    if (options.useFirestore === true) {
      resolvedBackend = createFirestoreEmailSenderBackend(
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
      resolvedBackend = createDurableDirectoryEmailSenderBackend(
        path.join(explicitDir, 'email-senders')
      );
      return resolvedBackend;
    }

    if (isTestRuntime()) {
      resolvedBackend = createInMemoryEmailSenderBackend();
      return resolvedBackend;
    }

    const credCfg = resolveFirebaseAdminCredentialConfig();
    if (
      options.useFirestore !== false &&
      (credCfg.serviceAccount || credCfg.projectId || process.env.NODE_ENV === 'production')
    ) {
      resolvedBackend = createFirestoreEmailSenderBackend(
        options.firestoreDbGetter || getFirebaseAdminFirestore
      );
      return resolvedBackend;
    }

    resolvedBackend = createDurableDirectoryEmailSenderBackend(
      path.join(process.cwd(), '.veylo-data', 'email-senders')
    );
    return resolvedBackend;
  };

  const encryptSecretPayload = (payload: EmailSenderSecretPayload) => {
    const keyVersion = resolveKeyVersion(options.keyVersion);
    return encryptGoogleRefreshToken(
      JSON.stringify(payload),
      options.encryptionSecret,
      keyVersion
    );
  };

  const decryptDocSecret = (doc: EncryptedEmailSenderDoc): EmailSenderSecretPayload | null => {
    try {
      const plaintext = decryptGoogleRefreshToken(
        {
          iv: doc.iv,
          authTag: doc.authTag,
          ciphertext: doc.ciphertext,
          keyVersion: doc.keyVersion,
        },
        options.encryptionSecret,
        previousSecrets
      );
      const parsed = JSON.parse(plaintext) as EmailSenderSecretPayload;
      if (!parsed || (parsed.kind !== 'oauth' && parsed.kind !== 'smtp')) return null;
      return parsed;
    } catch {
      return null;
    }
  };

  const ensureDefaultSemantics = async (
    workspaceId: string,
    targetId: string,
    requestedDefault?: boolean
  ): Promise<boolean> => {
    const existing = await getBackend().list(workspaceId);
    if (requestedDefault) {
      for (const item of existing) {
        if (item.id !== targetId && item.isDefault) {
          await getBackend().put(workspaceId, senderDocId(item.id), {
            ...item,
            isDefault: false,
            updatedAtIso: new Date().toISOString(),
          });
        }
      }
      return true;
    }
    const othersHaveDefault = existing.some((item) => item.id !== targetId && item.isDefault);
    return !othersHaveDefault;
  };

  return {
    async listSenders(workspaceId) {
      const docs = await getBackend().list(workspaceId);
      return docs
        .map(toPublicEmailSender)
        .sort((a, b) => {
          if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
          return Date.parse(b.updatedAtIso) - Date.parse(a.updatedAtIso);
        });
    },

    async getSenderWithSecret(workspaceId, senderId) {
      const doc = await getBackend().get(workspaceId, senderDocId(senderId));
      if (!doc) return null;
      const secret = decryptDocSecret(doc);
      if (!secret) return null;

      // Transparent key rotation upgrade on read when keyVersion bumped
      const targetVersion = resolveKeyVersion(options.keyVersion);
      if (doc.keyVersion !== targetVersion) {
        const reEncrypted = encryptSecretPayload(secret);
        await getBackend().put(workspaceId, senderDocId(doc.id), {
          ...doc,
          keyVersion: reEncrypted.keyVersion,
          iv: reEncrypted.iv,
          authTag: reEncrypted.authTag,
          ciphertext: reEncrypted.ciphertext,
          updatedAtIso: new Date().toISOString(),
        });
      }

      return {
        ...toPublicEmailSender(doc),
        keyVersion: targetVersion,
        secret,
      };
    },

    async saveOAuthSender({
      workspaceId,
      ownerUid,
      provider,
      email,
      fromName,
      label,
      scope = 'workspace',
      senderId,
      refreshToken,
      accessToken = null,
      accessTokenExpiresAtIso = null,
      isDefault,
    }) {
      const cleanEmail = email.trim().toLowerCase().slice(0, 200);
      const existing = await getBackend().list(workspaceId);
      const matchedExisting =
        (senderId ? existing.find((item) => item.id === senderId) : undefined) ||
        existing.find(
          (item) =>
            item.provider === provider &&
            item.email.toLowerCase() === cleanEmail &&
            item.scope === scope &&
            (scope === 'workspace' || item.ownerUid === ownerUid)
        );

      const finalId =
        matchedExisting?.id ||
        senderId ||
        `snd_${provider}_${crypto.randomBytes(6).toString('hex')}`;
      const nowIso = new Date().toISOString();
      const willBeDefault = await ensureDefaultSemantics(
        workspaceId,
        finalId,
        isDefault ?? matchedExisting?.isDefault
      );

      let finalRefresh = refreshToken.trim();
      if (!finalRefresh && matchedExisting) {
        const prevSecret = decryptDocSecret(matchedExisting);
        if (prevSecret?.kind === 'oauth') {
          finalRefresh = prevSecret.refreshToken;
        }
      }
      if (!finalRefresh) {
        throw new ByosCredentialStoreError(
          400,
          'EMAIL_OAUTH_REFRESH_MISSING',
          `${provider === 'gmail' ? 'Gmail' : 'Outlook'} did not return an offline refresh token. Please remove prior consent or select consent prompt and reconnect.`
        );
      }

      const encrypted = encryptSecretPayload({
        kind: 'oauth',
        refreshToken: finalRefresh,
        accessToken,
        accessTokenExpiresAtIso,
      });

      const doc: EncryptedEmailSenderDoc = {
        v: 1,
        kind: 'email_sender',
        alg: 'aes-256-gcm',
        keyVersion: encrypted.keyVersion,
        id: finalId,
        workspaceId,
        ownerUid: matchedExisting?.ownerUid || ownerUid,
        provider,
        email: cleanEmail,
        fromName: (fromName || matchedExisting?.fromName || '').trim().slice(0, 120),
        label:
          (label || matchedExisting?.label || cleanEmail).trim().slice(0, 120) ||
          cleanEmail,
        scope,
        status: 'connected',
        isDefault: willBeDefault,
        lastTestedAtIso: nowIso,
        lastError: null,
        iv: encrypted.iv,
        authTag: encrypted.authTag,
        ciphertext: encrypted.ciphertext,
        createdAtIso: matchedExisting?.createdAtIso || nowIso,
        updatedAtIso: nowIso,
      };

      await getBackend().put(workspaceId, senderDocId(finalId), doc);
      return toPublicEmailSender(doc);
    },

    async saveSmtpSender({
      workspaceId,
      ownerUid,
      senderId,
      preset,
      host,
      port,
      username,
      fromEmail,
      fromName,
      label,
      appPassword,
      scope = 'workspace',
      isDefault,
    }) {
      const cleanFromEmail = (fromEmail || username).trim().toLowerCase().slice(0, 200);
      const cleanHost = host.trim().toLowerCase().slice(0, 253);
      const existing = await getBackend().list(workspaceId);
      const matchedExisting = senderId
        ? existing.find((item) => item.id === senderId)
        : existing.find(
            (item) =>
              item.provider === 'smtp' &&
              item.email.toLowerCase() === cleanFromEmail &&
              item.smtpHost === cleanHost
          );

      const finalId =
        matchedExisting?.id || senderId || `snd_smtp_${crypto.randomBytes(6).toString('hex')}`;
      const nowIso = new Date().toISOString();
      const willBeDefault = await ensureDefaultSemantics(
        workspaceId,
        finalId,
        isDefault ?? matchedExisting?.isDefault
      );

      let resolvedPassword = appPassword;
      if (!resolvedPassword && matchedExisting) {
        const prevSecret = decryptDocSecret(matchedExisting);
        if (prevSecret?.kind === 'smtp') {
          resolvedPassword = prevSecret.appPassword;
        }
      }
      if (!resolvedPassword) {
        throw new ByosCredentialStoreError(
          400,
          'SMTP_PASSWORD_REQUIRED',
          'SMTP app password is required.'
        );
      }

      const encrypted = encryptSecretPayload({
        kind: 'smtp',
        preset,
        host: cleanHost,
        port,
        username: username.trim().slice(0, 200),
        fromEmail: cleanFromEmail,
        fromName: fromName.trim().slice(0, 120),
        appPassword: resolvedPassword,
      });

      const doc: EncryptedEmailSenderDoc = {
        v: 1,
        kind: 'email_sender',
        alg: 'aes-256-gcm',
        keyVersion: encrypted.keyVersion,
        id: finalId,
        workspaceId,
        ownerUid: matchedExisting?.ownerUid || ownerUid,
        provider: 'smtp',
        email: cleanFromEmail,
        fromName: fromName.trim().slice(0, 120),
        label:
          (label || fromName || `${cleanFromEmail} (SMTP)`).trim().slice(0, 120) ||
          cleanFromEmail,
        scope,
        smtpHost: cleanHost,
        smtpPort: port,
        smtpPreset: preset,
        status: 'connected',
        isDefault: willBeDefault,
        lastTestedAtIso: nowIso,
        lastError: null,
        iv: encrypted.iv,
        authTag: encrypted.authTag,
        ciphertext: encrypted.ciphertext,
        createdAtIso: matchedExisting?.createdAtIso || nowIso,
        updatedAtIso: nowIso,
      };

      await getBackend().put(workspaceId, senderDocId(finalId), doc);
      return toPublicEmailSender(doc);
    },

    async updateSenderStatus({
      workspaceId,
      senderId,
      status,
      lastError = null,
      lastTestedAtIso,
      updatedTokens,
    }) {
      const doc = await getBackend().get(workspaceId, senderDocId(senderId));
      if (!doc) return null;
      const nowIso = new Date().toISOString();
      let nextEnc = {
        keyVersion: doc.keyVersion,
        iv: doc.iv,
        authTag: doc.authTag,
        ciphertext: doc.ciphertext,
      };
      if (updatedTokens) {
        const currentSecret = decryptDocSecret(doc);
        if (currentSecret && currentSecret.kind === 'oauth') {
          const encrypted = encryptSecretPayload({
            kind: 'oauth',
            refreshToken: updatedTokens.refreshToken?.trim() || currentSecret.refreshToken,
            accessToken:
              updatedTokens.accessToken !== undefined
                ? updatedTokens.accessToken
                : currentSecret.accessToken,
            accessTokenExpiresAtIso:
              updatedTokens.accessTokenExpiresAtIso !== undefined
                ? updatedTokens.accessTokenExpiresAtIso
                : currentSecret.accessTokenExpiresAtIso,
          });
          nextEnc = encrypted;
        }
      }

      const nextDoc: EncryptedEmailSenderDoc = {
        ...doc,
        ...nextEnc,
        status,
        lastError: lastError ?? null,
        lastTestedAtIso:
          lastTestedAtIso !== undefined ? lastTestedAtIso : doc.lastTestedAtIso,
        updatedAtIso: nowIso,
      };
      await getBackend().put(workspaceId, senderDocId(senderId), nextDoc);
      return toPublicEmailSender(nextDoc);
    },

    async setDefaultSender(workspaceId, senderId) {
      const existing = await getBackend().list(workspaceId);
      const target = existing.find((item) => item.id === senderId);
      if (!target) return null;
      const nowIso = new Date().toISOString();
      let updatedTarget: EncryptedEmailSenderDoc = target;
      for (const item of existing) {
        const shouldBeDefault = item.id === senderId;
        if (item.isDefault !== shouldBeDefault) {
          const next = { ...item, isDefault: shouldBeDefault, updatedAtIso: nowIso };
          await getBackend().put(workspaceId, senderDocId(item.id), next);
          if (shouldBeDefault) updatedTarget = next;
        }
      }
      return toPublicEmailSender(updatedTarget);
    },

    async deleteSender(workspaceId, senderId) {
      const existing = await getBackend().list(workspaceId);
      const target = existing.find((item) => item.id === senderId);
      if (!target) return false;
      await getBackend().delete(workspaceId, senderDocId(senderId));
      if (target.isDefault) {
        const remaining = existing.filter((item) => item.id !== senderId);
        if (remaining.length > 0) {
          await getBackend().put(workspaceId, senderDocId(remaining[0].id), {
            ...remaining[0],
            isDefault: true,
            updatedAtIso: new Date().toISOString(),
          });
        }
      }
      return true;
    },

    async deleteWorkspaceSenders(workspaceId) {
      if (getBackend().deleteWorkspace) {
        await getBackend().deleteWorkspace!(workspaceId);
        return;
      }
      const existing = await getBackend().list(workspaceId);
      for (const item of existing) {
        await getBackend().delete(workspaceId, senderDocId(item.id));
      }
    },
  };
}
