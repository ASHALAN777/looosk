import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ByosCredentialStoreError,
  decryptGoogleRefreshToken,
  encryptGoogleRefreshToken,
} from './googleByosTokens.ts';
import { getFirebaseAdminFirestore, resolveFirebaseAdminCredentialConfig } from './firebaseAdmin.ts';
import { sanitizeExternalText } from './sanitization.ts';

export const MICROSOFT_CALENDAR_OAUTH_SCOPES = [
  'Calendars.ReadWrite',
  'Calendars.Read',
  'User.Read',
  'offline_access',
] as const;

export interface MicrosoftCalendarListItem {
  id: string;
  name: string;
  isDefaultCalendar: boolean;
  canEdit: boolean;
}

export interface StoredMicrosoftCalendarToken {
  workspaceId: string;
  uid: string;
  email: string | null;
  refreshToken: string;
  accessToken: string | null;
  accessTokenExpiresAtIso: string | null;
  selectedCalendarId: string;
  selectedCalendarSummary: string;
  grantedScopes: string[];
  status: 'connected' | 'revoked' | 'error';
  lastError: string | null;
  keyVersion: number;
  updatedAtIso: string;
}

export interface MicrosoftCalendarConnectionStatus {
  connected: boolean;
  status: 'connected' | 'revoked' | 'error' | 'disconnected';
  email: string | null;
  selectedCalendarId: string | null;
  selectedCalendarSummary: string | null;
  grantedScopes: string[];
  updatedAtIso: string | null;
  lastError: string | null;
}

interface EncryptedMsCalendarEnvelope {
  v: 2;
  alg: 'aes-256-gcm';
  provider: 'microsoft-calendar';
  keyVersion: number;
  workspaceId: string;
  uid: string;
  email: string | null;
  selectedCalendarId: string;
  selectedCalendarSummary: string;
  grantedScopes: string[];
  status: 'connected' | 'revoked' | 'error';
  lastError: string | null;
  iv: string;
  authTag: string;
  ciphertext: string;
  updatedAtIso: string;
}

export interface MicrosoftCalendarTokenStore {
  saveToken: (params: {
    workspaceId: string;
    uid: string;
    email: string | null;
    refreshToken: string;
    accessToken?: string | null;
    accessTokenExpiresAtIso?: string | null;
    selectedCalendarId?: string;
    selectedCalendarSummary?: string;
    grantedScopes?: string[];
    status?: 'connected' | 'revoked' | 'error';
    lastError?: string | null;
  }) => Promise<StoredMicrosoftCalendarToken>;
  getToken: (params: {
    workspaceId: string;
    uid: string;
  }) => Promise<StoredMicrosoftCalendarToken | null>;
  updateMetadata: (params: {
    workspaceId: string;
    uid: string;
    selectedCalendarId?: string;
    selectedCalendarSummary?: string;
    status?: 'connected' | 'revoked' | 'error';
    lastError?: string | null;
    accessToken?: string | null;
    accessTokenExpiresAtIso?: string | null;
    refreshToken?: string;
  }) => Promise<StoredMicrosoftCalendarToken | null>;
  deleteToken: (params: { workspaceId: string; uid: string }) => Promise<void>;
}

function isTestRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID)
  );
}

export function createMicrosoftCalendarTokenStore(options: {
  useFirestore?: boolean;
  firestoreDbGetter?: () => ReturnType<typeof getFirebaseAdminFirestore>;
  durableDir?: string;
} = {}): MicrosoftCalendarTokenStore {
  const memoryStore = new Map<string, EncryptedMsCalendarEnvelope>();

  const shouldUseFirestore = (): boolean => {
    if (options.useFirestore === true) return true;
    if (options.useFirestore === false) return false;
    if (isTestRuntime()) return false;
    const cfg = resolveFirebaseAdminCredentialConfig();
    return Boolean(cfg.serviceAccount || cfg.projectId || process.env.NODE_ENV === 'production');
  };

  const docIdFor = (workspaceId: string, uid: string): string =>
    `mscal_${workspaceId}_${uid}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);

  const durableFileFor = (key: string): string | null => {
    const dir = (options.durableDir || process.env.BYOS_CREDENTIAL_STORE_DIR || '').trim();
    if (!dir && isTestRuntime()) return null;
    const base = dir
      ? path.resolve(dir)
      : path.join(process.cwd(), '.veylo-data', 'microsoft-calendar');
    return path.join(base, `${key}.enc.json`);
  };

  const putEnvelope = async (
    workspaceId: string,
    key: string,
    env: EncryptedMsCalendarEnvelope
  ): Promise<void> => {
    if (shouldUseFirestore()) {
      const db = (options.firestoreDbGetter || getFirebaseAdminFirestore)();
      await db
        .collection('workspaces')
        .doc(workspaceId)
        .collection('microsoft_calendar_tokens')
        .doc(key)
        .set(env);
      return;
    }
    memoryStore.set(key, env);
    const fpath = durableFileFor(key);
    if (fpath) {
      await fs.mkdir(path.dirname(fpath), { recursive: true, mode: 0o700 });
      const tmp = `${fpath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(env), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, fpath);
    }
  };

  const getEnvelope = async (
    workspaceId: string,
    key: string
  ): Promise<EncryptedMsCalendarEnvelope | null> => {
    if (shouldUseFirestore()) {
      const db = (options.firestoreDbGetter || getFirebaseAdminFirestore)();
      const snap = await db
        .collection('workspaces')
        .doc(workspaceId)
        .collection('microsoft_calendar_tokens')
        .doc(key)
        .get();
      if (!snap.exists) return null;
      return snap.data() as EncryptedMsCalendarEnvelope;
    }
    if (memoryStore.has(key)) {
      return memoryStore.get(key)!;
    }
    const fpath = durableFileFor(key);
    if (fpath) {
      try {
        const raw = await fs.readFile(fpath, 'utf8');
        const parsed = JSON.parse(raw) as EncryptedMsCalendarEnvelope;
        memoryStore.set(key, parsed);
        return parsed;
      } catch {
        return null;
      }
    }
    return null;
  };

  const deleteEnvelope = async (workspaceId: string, key: string): Promise<void> => {
    memoryStore.delete(key);
    if (shouldUseFirestore()) {
      const db = (options.firestoreDbGetter || getFirebaseAdminFirestore)();
      await db
        .collection('workspaces')
        .doc(workspaceId)
        .collection('microsoft_calendar_tokens')
        .doc(key)
        .delete()
        .catch(() => undefined);
      return;
    }
    const fpath = durableFileFor(key);
    if (fpath) {
      await fs.unlink(fpath).catch(() => undefined);
    }
  };

  const decryptStored = (env: EncryptedMsCalendarEnvelope): StoredMicrosoftCalendarToken | null => {
    try {
      const plaintext = decryptGoogleRefreshToken({
        iv: env.iv,
        authTag: env.authTag,
        ciphertext: env.ciphertext,
        keyVersion: env.keyVersion,
      });
      const decoded = JSON.parse(plaintext) as {
        refreshToken?: string;
        accessToken?: string | null;
        accessTokenExpiresAtIso?: string | null;
      };
      if (!decoded.refreshToken && !decoded.accessToken) return null;
      return {
        workspaceId: env.workspaceId,
        uid: env.uid,
        email: env.email,
        refreshToken: decoded.refreshToken || '',
        accessToken: decoded.accessToken ?? null,
        accessTokenExpiresAtIso: decoded.accessTokenExpiresAtIso ?? null,
        selectedCalendarId: env.selectedCalendarId || 'primary',
        selectedCalendarSummary: env.selectedCalendarSummary || 'Primary Calendar',
        grantedScopes: env.grantedScopes || [...MICROSOFT_CALENDAR_OAUTH_SCOPES],
        status: env.status || 'connected',
        lastError: env.lastError ?? null,
        keyVersion: env.keyVersion,
        updatedAtIso: env.updatedAtIso,
      };
    } catch {
      return null;
    }
  };

  return {
    async saveToken(params) {
      const key = docIdFor(params.workspaceId, params.uid);
      const encrypted = encryptGoogleRefreshToken(
        JSON.stringify({
          refreshToken: params.refreshToken || '',
          accessToken: params.accessToken ?? null,
          accessTokenExpiresAtIso: params.accessTokenExpiresAtIso ?? null,
        })
      );
      const env: EncryptedMsCalendarEnvelope = {
        v: 2,
        alg: 'aes-256-gcm',
        provider: 'microsoft-calendar',
        keyVersion: encrypted.keyVersion,
        workspaceId: params.workspaceId,
        uid: params.uid,
        email: params.email,
        selectedCalendarId: params.selectedCalendarId || 'primary',
        selectedCalendarSummary: params.selectedCalendarSummary || 'Primary Calendar',
        grantedScopes: params.grantedScopes || [...MICROSOFT_CALENDAR_OAUTH_SCOPES],
        status: params.status || 'connected',
        lastError: params.lastError ?? null,
        iv: encrypted.iv,
        authTag: encrypted.authTag,
        ciphertext: encrypted.ciphertext,
        updatedAtIso: new Date().toISOString(),
      };
      await putEnvelope(params.workspaceId, key, env);
      return decryptStored(env)!;
    },

    async getToken({ workspaceId, uid }) {
      const key = docIdFor(workspaceId, uid);
      const env = await getEnvelope(workspaceId, key);
      if (!env) return null;
      return decryptStored(env);
    },

    async updateMetadata(params) {
      const existing = await this.getToken({ workspaceId: params.workspaceId, uid: params.uid });
      if (!existing) return null;
      return this.saveToken({
        workspaceId: existing.workspaceId,
        uid: existing.uid,
        email: existing.email,
        refreshToken: params.refreshToken ?? existing.refreshToken,
        accessToken: params.accessToken !== undefined ? params.accessToken : existing.accessToken,
        accessTokenExpiresAtIso:
          params.accessTokenExpiresAtIso !== undefined
            ? params.accessTokenExpiresAtIso
            : existing.accessTokenExpiresAtIso,
        selectedCalendarId: params.selectedCalendarId ?? existing.selectedCalendarId,
        selectedCalendarSummary: params.selectedCalendarSummary ?? existing.selectedCalendarSummary,
        grantedScopes: existing.grantedScopes,
        status: params.status ?? existing.status,
        lastError: params.lastError !== undefined ? params.lastError : existing.lastError,
      });
    },

    async deleteToken({ workspaceId, uid }) {
      const key = docIdFor(workspaceId, uid);
      await deleteEnvelope(workspaceId, key);
    },
  };
}

export function toPublicMicrosoftCalendarStatus(
  stored: StoredMicrosoftCalendarToken | null
): MicrosoftCalendarConnectionStatus {
  if (!stored) {
    return {
      connected: false,
      status: 'disconnected',
      email: null,
      selectedCalendarId: null,
      selectedCalendarSummary: null,
      grantedScopes: [],
      updatedAtIso: null,
      lastError: null,
    };
  }
  return {
    connected: stored.status === 'connected',
    status: stored.status,
    email: stored.email,
    selectedCalendarId: stored.selectedCalendarId,
    selectedCalendarSummary: stored.selectedCalendarSummary,
    grantedScopes: stored.grantedScopes,
    updatedAtIso: stored.updatedAtIso,
    lastError: stored.lastError,
  };
}

export async function resolveValidMicrosoftCalendarAccessToken(params: {
  workspaceId: string;
  uid: string;
  tokenStore: MicrosoftCalendarTokenStore;
  fetchImpl?: typeof fetch;
  microsoftClientId: string;
  microsoftClientSecret: string;
  microsoftTenantId?: string;
}): Promise<{ accessToken: string; token: StoredMicrosoftCalendarToken }> {
  const stored = await params.tokenStore.getToken({
    workspaceId: params.workspaceId,
    uid: params.uid,
  });
  if (!stored) {
    throw new ByosCredentialStoreError(
      404,
      'MICROSOFT_CALENDAR_NOT_CONNECTED',
      'Microsoft Calendar is not connected yet.'
    );
  }
  if (stored.accessToken && stored.accessTokenExpiresAtIso) {
    const exp = Date.parse(stored.accessTokenExpiresAtIso);
    if (Number.isFinite(exp) && exp - Date.now() > 60_000) {
      return { accessToken: stored.accessToken, token: stored };
    }
  }
  if (!stored.refreshToken) {
    throw new ByosCredentialStoreError(
      401,
      'MICROSOFT_CALENDAR_RECONNECT_REQUIRED',
      'Microsoft Calendar authorization expired. Click Connect Microsoft Calendar again.'
    );
  }
  const fetchFn = params.fetchImpl || fetch;
  const tenantId = params.microsoftTenantId || 'common';
  const resp = await fetchFn(
    `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: params.microsoftClientId,
        client_secret: params.microsoftClientSecret,
        refresh_token: stored.refreshToken,
        grant_type: 'refresh_token',
        scope: MICROSOFT_CALENDAR_OAUTH_SCOPES.join(' '),
      }).toString(),
    }
  );
  const data = (await resp.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!resp.ok || !data.access_token) {
    const msg = sanitizeExternalText(
      data.error_description || data.error || 'Unable to refresh Microsoft Calendar token.',
      200
    );
    await params.tokenStore.updateMetadata({
      workspaceId: params.workspaceId,
      uid: params.uid,
      status: 'revoked',
      lastError: msg,
    });
    throw new ByosCredentialStoreError(401, 'MICROSOFT_CALENDAR_AUTH_REVOKED', msg);
  }
  const expiresIn = Number(data.expires_in) || 3500;
  const updated = await params.tokenStore.updateMetadata({
    workspaceId: params.workspaceId,
    uid: params.uid,
    status: 'connected',
    lastError: null,
    accessToken: data.access_token,
    accessTokenExpiresAtIso: new Date(Date.now() + expiresIn * 1000).toISOString(),
    ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
  });
  return { accessToken: data.access_token, token: updated || stored };
}

export async function listMicrosoftCalendars(params: {
  accessToken: string;
  fetchImpl?: typeof fetch;
}): Promise<MicrosoftCalendarListItem[]> {
  const fetchFn = params.fetchImpl || fetch;
  const resp = await fetchFn(
    'https://graph.microsoft.com/v1.0/me/calendars?$select=id,name,isDefaultCalendar,canEdit',
    { headers: { Authorization: `Bearer ${params.accessToken}` } }
  );
  if (!resp.ok) {
    throw new ByosCredentialStoreError(
      resp.status === 401 ? 401 : 502,
      'MICROSOFT_CALENDAR_LIST_FAILED',
      `Unable to load Microsoft calendars (${resp.status}).`
    );
  }
  const data = (await resp.json().catch(() => ({}))) as {
    value?: Array<{
      id?: string;
      name?: string;
      isDefaultCalendar?: boolean;
      canEdit?: boolean;
    }>;
  };
  return (data.value || [])
    .filter((item) => Boolean(item.id))
    .map((item) => ({
      id: String(item.id),
      name: sanitizeExternalText(item.name || 'Calendar', 200),
      isDefaultCalendar: Boolean(item.isDefaultCalendar),
      canEdit: item.canEdit !== false,
    }));
}
