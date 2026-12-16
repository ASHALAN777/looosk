import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { getFirebaseAdminFirestore } from './firebaseAdmin.ts';

export interface StoredGoogleByosToken {
  workspaceId: string;
  uid: string;
  email: string | null;
  refreshToken: string;
  updatedAtIso: string;
}

export interface GoogleByosTokenStore {
  saveToken: (params: {
    workspaceId: string;
    uid: string;
    email: string | null;
    refreshToken: string;
  }) => Promise<void>;
  getToken: (params: {
    workspaceId: string;
    uid: string;
  }) => Promise<StoredGoogleByosToken | null>;
  deleteToken: (params: { workspaceId: string; uid: string }) => Promise<void>;
}

interface EncryptedTokenRecord {
  workspaceId: string;
  uid: string;
  email: string | null;
  iv: string;
  authTag: string;
  ciphertext: string;
  updatedAtIso: string;
}

const EPHEMERAL_FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

function deriveAes256Key(secretSource?: string): Buffer {
  const rawSecret = (
    secretSource ||
    process.env.BYOS_TOKEN_ENCRYPTION_KEY ||
    process.env.MASTER_SESSION_SECRET ||
    process.env.GOOGLE_OAUTH_CLIENT_SECRET ||
    process.env.GOOGLE_CLIENT_SECRET ||
    EPHEMERAL_FALLBACK_SECRET
  ).trim();
  return crypto.createHash('sha256').update(rawSecret, 'utf8').digest();
}

export function encryptGoogleRefreshToken(
  refreshToken: string,
  secretSource?: string
): { iv: string; authTag: string; ciphertext: string } {
  const key = deriveAes256Key(secretSource);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(refreshToken, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

export function decryptGoogleRefreshToken(
  payload: { iv: string; authTag: string; ciphertext: string },
  secretSource?: string
): string {
  const key = deriveAes256Key(secretSource);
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
}

function isMissingAdminCredentialsError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /could not load the default credentials|default credentials|service account|FIREBASE_SERVICE_ACCOUNT|Unable to detect a Project Id/i.test(
    message
  );
}

/**
 * Stores encrypted Google Drive OAuth refresh tokens in Firestore (`byos_google_tokens`
 * server-only collection) with an encrypted in-memory fallback when Admin credentials
 * are absent in local dev or test environments.
 */
export function createGoogleByosTokenStore(options?: {
  encryptionSecret?: string;
  useFirestore?: boolean;
}): GoogleByosTokenStore {
  const memoryFallback = new Map<string, EncryptedTokenRecord>();
  const useFirestore =
    options?.useFirestore ??
    (process.env.NODE_ENV !== 'test' &&
      process.env.VITEST !== 'true' &&
      !process.env.VITEST_WORKER_ID);

  const docKey = (workspaceId: string, uid: string) => `${workspaceId}__${uid}`;

  return {
    async saveToken({ workspaceId, uid, email, refreshToken }) {
      const cleanToken = refreshToken.trim();
      if (!cleanToken) return;
      const encrypted = encryptGoogleRefreshToken(cleanToken, options?.encryptionSecret);
      const updatedAtIso = new Date().toISOString();
      const record: EncryptedTokenRecord = {
        workspaceId,
        uid,
        email: email ? email.trim().slice(0, 200) : null,
        ...encrypted,
        updatedAtIso,
      };
      const id = docKey(workspaceId, uid);
      memoryFallback.set(id, record);

      if (!useFirestore) return;
      try {
        const db = getFirebaseAdminFirestore();
        await db.collection('byos_google_tokens').doc(id).set({
          ...record,
          updatedAt: FieldValue.serverTimestamp(),
        });
      } catch (err) {
        if (!isMissingAdminCredentialsError(err)) {
          throw err;
        }
      }
    },

    async getToken({ workspaceId, uid }) {
      const id = docKey(workspaceId, uid);
      let record: EncryptedTokenRecord | null = memoryFallback.get(id) ?? null;

      if (!record && useFirestore) {
        try {
          const db = getFirebaseAdminFirestore();
          const snap = await db.collection('byos_google_tokens').doc(id).get();
          if (snap.exists) {
            const d = snap.data() || {};
            if (
              typeof d.iv === 'string' &&
              typeof d.authTag === 'string' &&
              typeof d.ciphertext === 'string'
            ) {
              record = {
                workspaceId: String(d.workspaceId || workspaceId),
                uid: String(d.uid || uid),
                email: typeof d.email === 'string' ? d.email : null,
                iv: d.iv,
                authTag: d.authTag,
                ciphertext: d.ciphertext,
                updatedAtIso:
                  typeof d.updatedAtIso === 'string' ? d.updatedAtIso : new Date().toISOString(),
              };
              memoryFallback.set(id, record);
            }
          }
        } catch (err) {
          if (!isMissingAdminCredentialsError(err)) {
            throw err;
          }
        }
      }

      if (!record) return null;
      try {
        const refreshToken = decryptGoogleRefreshToken(record, options?.encryptionSecret);
        return {
          workspaceId: record.workspaceId,
          uid: record.uid,
          email: record.email,
          refreshToken,
          updatedAtIso: record.updatedAtIso,
        };
      } catch {
        return null;
      }
    },

    async deleteToken({ workspaceId, uid }) {
      const id = docKey(workspaceId, uid);
      memoryFallback.delete(id);
      if (!useFirestore) return;
      try {
        const db = getFirebaseAdminFirestore();
        await db.collection('byos_google_tokens').doc(id).delete();
      } catch (err) {
        if (!isMissingAdminCredentialsError(err)) {
          throw err;
        }
      }
    },
  };
}
