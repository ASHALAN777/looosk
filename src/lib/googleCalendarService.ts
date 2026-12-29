import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  Activity,
  BookingLink,
  Company,
  Contact,
  Deal,
  GoogleCalendarConnectionStatus,
  SchedulerBookingRecord,
  SchedulerMeetStatus,
  WorkspaceBackupSnapshot,
} from '../types/crm';
import { DEFAULT_PIPELINES } from '../types/crm.ts';
import { decryptGoogleRefreshToken, encryptGoogleRefreshToken, ByosCredentialStoreError } from './googleByosTokens.ts';
import type { PostgresExecutor } from './postgresPool.ts';
import { sanitizeExternalText } from './sanitization.ts';

export const GOOGLE_CALENDAR_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
] as const;

export interface GoogleCalendarListItem {
  id: string;
  summary: string;
  primary: boolean;
  timeZone?: string;
  accessRole?: string;
  conferenceSolutionTypes?: string[];
  supportsMeet: boolean;
}

export interface StoredGoogleCalendarToken {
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

interface EncryptedCalendarEnvelope {
  v: 2;
  alg: 'aes-256-gcm';
  provider: 'google-calendar';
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

export interface GoogleCalendarTokenStore {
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
  }) => Promise<StoredGoogleCalendarToken>;
  getToken: (params: {
    workspaceId: string;
    uid: string;
  }) => Promise<StoredGoogleCalendarToken | null>;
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
  }) => Promise<StoredGoogleCalendarToken | null>;
  deleteToken: (params: { workspaceId: string; uid: string }) => Promise<void>;
  deleteWorkspaceTokens: (workspaceId: string) => Promise<void>;
}

export interface CalendarSlotCandidate {
  startIso: string;
  endIso: string;
  label: string;
  hostDate: string;
}

export interface CreateCalendarEventResult {
  googleEventId: string;
  googleEventHtmlLink: string | null;
  meetUri: string | null;
  meetStatus: SchedulerMeetStatus;
  conferenceRequestId: string | null;
}

export interface NativeBookingLinkRecord {
  id: string;
  workspaceId: string;
  workspaceName?: string;
  publicToken: string;
  slug: string;
  title: string;
  description: string;
  durationMinutes: number;
  locationOrUrl: string;
  timezone: string;
  availableDays: string[];
  startHour: number;
  endHour: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  minNoticeMinutes: number;
  bookingWindowDays: number;
  enableMeet: boolean;
  createLeadDeal: boolean;
  hostUid: string;
  hostName: string;
  hostEmail: string;
  calendarId: string;
  active: boolean;
  bookingsCount: number;
  customFieldIds: string[];
  customFieldsSnapshot?: Array<{
    id: string;
    label: string;
    type: string;
    options: string[];
  }>;
  createdAtIso: string;
  updatedAtIso: string;
}

export interface PendingBookingCrmSpoolEntry {
  id: string;
  workspaceId: string;
  bookingId: string;
  payloadSha256: string;
  createLeadDeal: boolean;
  attempts: number;
  lastError?: string | null;
  createdAtIso: string;
  updatedAtIso: string;
}

export class GoogleCalendarError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'GoogleCalendarError';
    this.status = status;
    this.code = code;
  }
}

function isTestRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID)
  );
}

function sanitizeDocSegment(raw: string): string {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128) || 'unknown';
}

function resolveCalendarEncryptionSecret(explicitSecret?: string): string {
  const configured = (
    explicitSecret ||
    process.env.BYOS_TOKEN_ENCRYPTION_KEY ||
    process.env.APP_SECRET ||
    process.env.MASTER_SESSION_SECRET ||
    ''
  ).trim();
  if (configured) return configured;
  if (isTestRuntime()) {
    return 'veylo-test-only-calendar-encryption-key-v1';
  }
  throw new ByosCredentialStoreError(
    503,
    'CALENDAR_CREDENTIAL_KEY_MISSING',
    'Server BYOS_TOKEN_ENCRYPTION_KEY or APP_SECRET must be configured to store Google Calendar credentials.'
  );
}

function buildCalendarStorageKey(params: {
  workspaceId: string;
  uid: string;
  hmacSecret: string;
}): string {
  const digest = crypto
    .createHmac('sha256', params.hmacSecret)
    .update(`${params.workspaceId}::google-calendar::${params.uid}`)
    .digest('hex')
    .slice(0, 40);
  return `gcal_${digest}`;
}

export function createGoogleCalendarTokenStore(options: {
  encryptionSecret?: string;
  previousSecrets?: string[];
  keyVersion?: number;
  durableStoreDir?: string;
  /** Deprecated: calendar OAuth tokens are persisted in PostgreSQL (or encrypted disk/memory). */
  useFirestore?: boolean;
  postgresExecutor?: PostgresExecutor | null;
  getPostgresExecutor?: () => PostgresExecutor | null;
  ensureMigrations?: () => Promise<void>;
  firestoreDbGetter?: () => unknown;
} = {}): GoogleCalendarTokenStore {
  const previousSecrets =
    options.previousSecrets ??
    (process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV ? [process.env.BYOS_TOKEN_ENCRYPTION_KEY_PREV] : []);

  const memoryStore = new Map<string, EncryptedCalendarEnvelope>();

  const resolvePg = async (): Promise<PostgresExecutor | null> => {
    const pg =
      typeof options.getPostgresExecutor === 'function'
        ? options.getPostgresExecutor()
        : (options.postgresExecutor ?? null);
    if (!pg) return null;
    if (options.ensureMigrations) {
      await options.ensureMigrations();
    }
    return pg;
  };

  const resolveFallbackMode = (): 'directory' | 'memory' => {
    const explicitDir = (options.durableStoreDir || process.env.BYOS_CREDENTIAL_STORE_DIR || '').trim();
    if (explicitDir) return 'directory';
    if (isTestRuntime()) return 'memory';
    return 'directory';
  };

  const getDir = (): string =>
    path.resolve(
      options.durableStoreDir ||
        process.env.BYOS_CREDENTIAL_STORE_DIR ||
        path.join(process.cwd(), '.veylo-data', 'calendar-credentials')
    );

  const putEnvelope = async (storageKey: string, env: EncryptedCalendarEnvelope): Promise<void> => {
    const pg = await resolvePg().catch(() => null);
    if (pg) {
      await pg.query(
        `INSERT INTO calendar_oauth_tokens (workspace_id, storage_key, provider, envelope_json, updated_at)
         VALUES ($1, $2, 'google-calendar', $3::jsonb, $4::timestamptz)
         ON CONFLICT (workspace_id, storage_key) DO UPDATE SET
           envelope_json = EXCLUDED.envelope_json,
           updated_at = EXCLUDED.updated_at`,
        [env.workspaceId, storageKey, JSON.stringify(env), env.updatedAtIso]
      );
      return;
    }
    const mode = resolveFallbackMode();
    if (mode === 'memory') {
      memoryStore.set(`${env.workspaceId}:${storageKey}`, env);
      return;
    }
    const dir = getDir();
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${sanitizeDocSegment(env.workspaceId)}__${storageKey}.enc.json`);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(env), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, file);
  };

  const getEnvelope = async (
    workspaceId: string,
    storageKey: string
  ): Promise<EncryptedCalendarEnvelope | null> => {
    const pg = await resolvePg().catch(() => null);
    if (pg) {
      const res = await pg.query<{ envelope_json: unknown }>(
        `SELECT envelope_json FROM calendar_oauth_tokens
         WHERE workspace_id = $1 AND storage_key = $2 AND provider = 'google-calendar'
         LIMIT 1`,
        [workspaceId, storageKey]
      );
      if (res.rows.length === 0) return null;
      const raw = res.rows[0].envelope_json;
      const data =
        typeof raw === 'string'
          ? (JSON.parse(raw) as Partial<EncryptedCalendarEnvelope>)
          : (raw as Partial<EncryptedCalendarEnvelope> | null);
      if (!data?.ciphertext || !data?.iv || !data?.authTag) return null;
      return data as EncryptedCalendarEnvelope;
    }
    const mode = resolveFallbackMode();
    if (mode === 'memory') {
      return memoryStore.get(`${workspaceId}:${storageKey}`) ?? null;
    }
    try {
      const file = path.join(
        getDir(),
        `${sanitizeDocSegment(workspaceId)}__${storageKey}.enc.json`
      );
      const raw = await fs.readFile(file, 'utf8');
      const parsed = JSON.parse(raw) as EncryptedCalendarEnvelope;
      return parsed?.provider === 'google-calendar' ? parsed : null;
    } catch {
      return null;
    }
  };

  const deleteEnvelope = async (workspaceId: string, storageKey: string): Promise<void> => {
    const pg = await resolvePg().catch(() => null);
    if (pg) {
      await pg.query(
        `DELETE FROM calendar_oauth_tokens
         WHERE workspace_id = $1 AND storage_key = $2 AND provider = 'google-calendar'`,
        [workspaceId, storageKey]
      );
      return;
    }
    const mode = resolveFallbackMode();
    if (mode === 'memory') {
      memoryStore.delete(`${workspaceId}:${storageKey}`);
      return;
    }
    const file = path.join(
      getDir(),
      `${sanitizeDocSegment(workspaceId)}__${storageKey}.enc.json`
    );
    await fs.unlink(file).catch(() => undefined);
  };

  const encryptRecord = (params: {
    workspaceId: string;
    uid: string;
    email: string | null;
    refreshToken: string;
    accessToken?: string | null;
    accessTokenExpiresAtIso?: string | null;
    selectedCalendarId: string;
    selectedCalendarSummary: string;
    grantedScopes: string[];
    status: 'connected' | 'revoked' | 'error';
    lastError: string | null;
  }): { storageKey: string; envelope: EncryptedCalendarEnvelope; token: StoredGoogleCalendarToken } => {
    const secret = resolveCalendarEncryptionSecret(options.encryptionSecret);
    const payload = JSON.stringify({
      refreshToken: params.refreshToken,
      accessToken: params.accessToken ?? null,
      accessTokenExpiresAtIso: params.accessTokenExpiresAtIso ?? null,
    });
    const encrypted = encryptGoogleRefreshToken(payload, secret, options.keyVersion);
    const storageKey = buildCalendarStorageKey({
      workspaceId: params.workspaceId,
      uid: params.uid,
      hmacSecret: secret,
    });
    const nowIso = new Date().toISOString();
    const envelope: EncryptedCalendarEnvelope = {
      v: 2,
      alg: 'aes-256-gcm',
      provider: 'google-calendar',
      keyVersion: encrypted.keyVersion,
      workspaceId: params.workspaceId,
      uid: params.uid,
      email: params.email,
      selectedCalendarId: params.selectedCalendarId,
      selectedCalendarSummary: params.selectedCalendarSummary,
      grantedScopes: params.grantedScopes,
      status: params.status,
      lastError: params.lastError,
      iv: encrypted.iv,
      authTag: encrypted.authTag,
      ciphertext: encrypted.ciphertext,
      updatedAtIso: nowIso,
    };
    const token: StoredGoogleCalendarToken = {
      workspaceId: params.workspaceId,
      uid: params.uid,
      email: params.email,
      refreshToken: params.refreshToken,
      accessToken: params.accessToken ?? null,
      accessTokenExpiresAtIso: params.accessTokenExpiresAtIso ?? null,
      selectedCalendarId: params.selectedCalendarId,
      selectedCalendarSummary: params.selectedCalendarSummary,
      grantedScopes: params.grantedScopes,
      status: params.status,
      lastError: params.lastError,
      keyVersion: encrypted.keyVersion,
      updatedAtIso: nowIso,
    };
    return { storageKey, envelope, token };
  };

  const decryptEnvelope = async (
    env: EncryptedCalendarEnvelope,
    storageKey: string
  ): Promise<StoredGoogleCalendarToken | null> => {
    try {
      const secret = resolveCalendarEncryptionSecret(options.encryptionSecret);
      const rawJson = decryptGoogleRefreshToken(
        {
          iv: env.iv,
          authTag: env.authTag,
          ciphertext: env.ciphertext,
          keyVersion: env.keyVersion,
        },
        secret,
        previousSecrets
      );
      const parsed = JSON.parse(rawJson) as {
        refreshToken?: string;
        accessToken?: string | null;
        accessTokenExpiresAtIso?: string | null;
      };
      if (!parsed.refreshToken) return null;

      const targetVersion =
        typeof options.keyVersion === 'number'
          ? options.keyVersion
          : Number(process.env.BYOS_TOKEN_KEY_VERSION || '1') || 1;
      if (env.keyVersion !== targetVersion) {
        const rotated = encryptRecord({
          workspaceId: env.workspaceId,
          uid: env.uid,
          email: env.email,
          refreshToken: parsed.refreshToken,
          accessToken: parsed.accessToken ?? null,
          accessTokenExpiresAtIso: parsed.accessTokenExpiresAtIso ?? null,
          selectedCalendarId: env.selectedCalendarId || 'primary',
          selectedCalendarSummary: env.selectedCalendarSummary || 'Primary Calendar',
          grantedScopes: Array.isArray(env.grantedScopes) ? env.grantedScopes : [],
          status: env.status || 'connected',
          lastError: env.lastError ?? null,
        });
        await putEnvelope(storageKey, rotated.envelope);
      }

      return {
        workspaceId: env.workspaceId,
        uid: env.uid,
        email: env.email,
        refreshToken: parsed.refreshToken,
        accessToken: parsed.accessToken ?? null,
        accessTokenExpiresAtIso: parsed.accessTokenExpiresAtIso ?? null,
        selectedCalendarId: env.selectedCalendarId || 'primary',
        selectedCalendarSummary: env.selectedCalendarSummary || 'Primary Calendar',
        grantedScopes: Array.isArray(env.grantedScopes) ? env.grantedScopes : [],
        status: env.status || 'connected',
        lastError: env.lastError ?? null,
        keyVersion: targetVersion,
        updatedAtIso: env.updatedAtIso,
      };
    } catch {
      return null;
    }
  };

  return {
    async saveToken(params) {
      const cleanRefresh = params.refreshToken.trim();
      if (!cleanRefresh) {
        throw new GoogleCalendarError(
          400,
          'MISSING_REFRESH_TOKEN',
          'Google did not return a refresh token. Please remove existing app access in Google Account permissions and reconnect.'
        );
      }
      const { storageKey, envelope, token } = encryptRecord({
        workspaceId: params.workspaceId,
        uid: params.uid,
        email: params.email ? sanitizeExternalText(params.email, 200) : null,
        refreshToken: cleanRefresh,
        accessToken: params.accessToken ?? null,
        accessTokenExpiresAtIso: params.accessTokenExpiresAtIso ?? null,
        selectedCalendarId: sanitizeExternalText(params.selectedCalendarId || 'primary', 256) || 'primary',
        selectedCalendarSummary: sanitizeExternalText(params.selectedCalendarSummary || 'Primary Calendar', 200) || 'Primary Calendar',
        grantedScopes: Array.isArray(params.grantedScopes) ? params.grantedScopes : [...GOOGLE_CALENDAR_OAUTH_SCOPES],
        status: params.status || 'connected',
        lastError: params.lastError ?? null,
      });
      await putEnvelope(storageKey, envelope);
      return token;
    },

    async getToken({ workspaceId, uid }) {
      const secret = resolveCalendarEncryptionSecret(options.encryptionSecret);
      const storageKey = buildCalendarStorageKey({ workspaceId, uid, hmacSecret: secret });
      const env = await getEnvelope(workspaceId, storageKey);
      if (!env) return null;
      return decryptEnvelope(env, storageKey);
    },

    async updateMetadata(params) {
      const existing = await this.getToken({ workspaceId: params.workspaceId, uid: params.uid });
      if (!existing) return null;
      return this.saveToken({
        workspaceId: params.workspaceId,
        uid: params.uid,
        email: existing.email,
        refreshToken: params.refreshToken ?? existing.refreshToken,
        accessToken:
          params.accessToken !== undefined ? params.accessToken : existing.accessToken,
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
      const secret = resolveCalendarEncryptionSecret(options.encryptionSecret);
      const storageKey = buildCalendarStorageKey({ workspaceId, uid, hmacSecret: secret });
      await deleteEnvelope(workspaceId, storageKey);
    },

    async deleteWorkspaceTokens(workspaceId: string) {
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        await pg.query(
          `DELETE FROM calendar_oauth_tokens WHERE workspace_id = $1 AND provider = 'google-calendar'`,
          [workspaceId]
        );
        return;
      }
      const mode = resolveFallbackMode();
      if (mode === 'memory') {
        for (const key of memoryStore.keys()) {
          if (key.startsWith(`${workspaceId}:`)) memoryStore.delete(key);
        }
        return;
      }
      const dir = getDir();
      const files = await fs.readdir(dir).catch(() => []);
      const prefix = `${sanitizeDocSegment(workspaceId)}__gcal_`;
      for (const f of files) {
        if (f.startsWith(prefix)) {
          await fs.unlink(path.join(dir, f)).catch(() => undefined);
        }
      }
    },
  };
}

export function toPublicCalendarStatus(
  token: StoredGoogleCalendarToken | null
): GoogleCalendarConnectionStatus {
  if (!token) {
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
    connected: token.status === 'connected',
    status: token.status,
    email: token.email,
    selectedCalendarId: token.selectedCalendarId,
    selectedCalendarSummary: token.selectedCalendarSummary,
    grantedScopes: token.grantedScopes,
    updatedAtIso: token.updatedAtIso,
    lastError: token.lastError,
  };
}

// ---------------------------------------------------------------------------
// Google OAuth Token Refresh, CalendarList & Revocation
// ---------------------------------------------------------------------------

export async function resolveValidGoogleCalendarAccessToken(params: {
  workspaceId: string;
  uid: string;
  tokenStore: GoogleCalendarTokenStore;
  fetchImpl?: typeof fetch;
  googleClientId: string;
  googleClientSecret: string;
  forceRefresh?: boolean;
}): Promise<{ accessToken: string; token: StoredGoogleCalendarToken }> {
  const fetchFn = params.fetchImpl || fetch;
  const stored = await params.tokenStore.getToken({
    workspaceId: params.workspaceId,
    uid: params.uid,
  });
  if (!stored) {
    throw new GoogleCalendarError(
      401,
      'GOOGLE_CALENDAR_NOT_CONNECTED',
      'Google Calendar is not connected for this host yet.'
    );
  }
  if (stored.status === 'revoked') {
    throw new GoogleCalendarError(
      401,
      'GOOGLE_CALENDAR_REVOKED',
      stored.lastError || 'Google Calendar access was revoked. Please reconnect Google Calendar.'
    );
  }

  const expMs = stored.accessTokenExpiresAtIso ? Date.parse(stored.accessTokenExpiresAtIso) : 0;
  if (!params.forceRefresh && stored.accessToken && expMs > Date.now() + 90_000) {
    return { accessToken: stored.accessToken, token: stored };
  }

  if (!params.googleClientId || !params.googleClientSecret) {
    throw new GoogleCalendarError(
      503,
      'GOOGLE_OAUTH_NOT_CONFIGURED',
      'Google OAuth credentials are not configured on the server.'
    );
  }

  const resp = await fetchFn('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: params.googleClientId,
      client_secret: params.googleClientSecret,
      refresh_token: stored.refreshToken,
      grant_type: 'refresh_token',
    }).toString(),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!resp.ok || !data.access_token) {
    const isRevoked = data.error === 'invalid_grant' || resp.status === 400 || resp.status === 401;
    const message = sanitizeExternalText(
      data.error_description || data.error || `Google Calendar token refresh failed (${resp.status}).`,
      240
    );
    await params.tokenStore.updateMetadata({
      workspaceId: params.workspaceId,
      uid: params.uid,
      status: isRevoked ? 'revoked' : 'error',
      lastError: message,
      accessToken: null,
      accessTokenExpiresAtIso: null,
    });
    throw new GoogleCalendarError(
      isRevoked ? 401 : 502,
      isRevoked ? 'GOOGLE_CALENDAR_REVOKED' : 'GOOGLE_CALENDAR_REFRESH_FAILED',
      isRevoked
        ? 'Google Calendar permission expired or was revoked. Reconnect Google Calendar in Scheduler.'
        : message
    );
  }

  const nextExpIso = new Date(Date.now() + (Number(data.expires_in) || 3500) * 1000).toISOString();
  const updated = await params.tokenStore.updateMetadata({
    workspaceId: params.workspaceId,
    uid: params.uid,
    status: 'connected',
    lastError: null,
    accessToken: data.access_token,
    accessTokenExpiresAtIso: nextExpIso,
    ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
  });
  return {
    accessToken: data.access_token,
    token: updated || stored,
  };
}

export async function listGoogleCalendars(params: {
  accessToken: string;
  fetchImpl?: typeof fetch;
}): Promise<GoogleCalendarListItem[]> {
  const fetchFn = params.fetchImpl || fetch;
  const resp = await fetchFn(
    'https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=writer',
    { headers: { Authorization: `Bearer ${params.accessToken}` } }
  );
  if (!resp.ok) {
    throw new GoogleCalendarError(
      resp.status === 401 ? 401 : 502,
      'GOOGLE_CALENDAR_LIST_FAILED',
      `Unable to load Google calendars (${resp.status}).`
    );
  }
  const data = (await resp.json().catch(() => ({}))) as {
    items?: Array<{
      id?: string;
      summary?: string;
      primary?: boolean;
      timeZone?: string;
      accessRole?: string;
      conferenceProperties?: {
        allowedConferenceSolutionTypes?: string[];
      };
    }>;
  };
  return (data.items || [])
    .filter((item) => Boolean(item.id))
    .map((item) => {
      const allowedSolutions = item.conferenceProperties?.allowedConferenceSolutionTypes;
      const supportsMeet = Array.isArray(allowedSolutions)
        ? allowedSolutions.includes('hangoutsMeet')
        : true;
      return {
        id: String(item.id),
        summary: sanitizeExternalText(
          item.summary || (item.primary ? 'Primary Calendar' : String(item.id)),
          200
        ),
        primary: Boolean(item.primary),
        timeZone: item.timeZone ? sanitizeExternalText(item.timeZone, 80) : undefined,
        accessRole: item.accessRole ? sanitizeExternalText(item.accessRole, 40) : undefined,
        conferenceSolutionTypes: Array.isArray(allowedSolutions)
          ? allowedSolutions.map((s) => sanitizeExternalText(String(s), 64)).filter(Boolean)
          : undefined,
        supportsMeet,
      };
    });
}

export async function revokeGoogleCalendarTokenBestEffort(
  token: StoredGoogleCalendarToken,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const toRevoke = token.refreshToken || token.accessToken;
  if (!toRevoke) return;
  try {
    await fetchImpl(
      `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(toRevoke)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );
  } catch {
    // Best-effort revocation; local credential still gets removed
  }
}

// ---------------------------------------------------------------------------
// DST-Safe Timezone Helper & Live FreeBusy Availability Engine
// ---------------------------------------------------------------------------

export function isValidIanaTimezone(tz: string): boolean {
  if (!tz || tz.length > 80) return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function getTimeZoneOffsetMs(utcInstantMs: number, timeZone: string): number {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(new Date(utcInstantMs));
  const lookup = (type: string): number =>
    Number(parts.find((p) => p.type === type)?.value || '0');
  const yr = lookup('year');
  const mo = lookup('month');
  const dy = lookup('day');
  const hr = lookup('hour') === 24 ? 0 : lookup('hour');
  const mn = lookup('minute');
  const sc = lookup('second');
  const asUtcMs = Date.UTC(yr, mo - 1, dy, hr, mn, sc);
  return asUtcMs - Math.floor(utcInstantMs / 1000) * 1000;
}

/**
 * Converts wall-clock date/time in an IANA timezone cleanly to UTC epoch ms,
 * resolving DST shifts accurately in 2 refinement passes.
 */
export function zonedWallClockToUtcMs(
  dateIso: string,
  hour: number,
  minute: number,
  timeZone: string
): number | null {
  const m = dateIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const targetUtcApprox = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offset1 = getTimeZoneOffsetMs(targetUtcApprox, timeZone);
  const candidate1 = targetUtcApprox - offset1;
  const offset2 = getTimeZoneOffsetMs(candidate1, timeZone);
  const finalUtc = targetUtcApprox - offset2;

  // Verify nonexistent wall-clock times skipped during DST spring-forward
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const check = dtf.formatToParts(new Date(finalUtc));
  const chkH = Number(check.find((p) => p.type === 'hour')?.value || '-1') % 24;
  const chkM = Number(check.find((p) => p.type === 'minute')?.value || '-1');
  if (chkH !== hour || chkM !== minute) {
    return null;
  }
  return finalUtc;
}

function getWeekdayShortInTimezone(utcMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
  }).format(new Date(utcMs));
}

function formatSlotLabelInTimezone(
  startMs: number,
  endMs: number,
  timeZone: string
): string {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  return `${fmt.format(new Date(startMs))} – ${fmt.format(new Date(endMs))}`;
}

export async function queryGoogleFreeBusy(params: {
  accessToken: string;
  calendarId: string;
  timeMinIso: string;
  timeMaxIso: string;
  fetchImpl?: typeof fetch;
}): Promise<Array<{ startMs: number; endMs: number }>> {
  const fetchFn = params.fetchImpl || fetch;
  const resp = await fetchFn('https://www.googleapis.com/calendar/v3/freeBusy', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      timeMin: params.timeMinIso,
      timeMax: params.timeMaxIso,
      items: [{ id: params.calendarId || 'primary' }],
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new GoogleCalendarError(
      resp.status === 401 ? 401 : 502,
      'GOOGLE_FREEBUSY_FAILED',
      sanitizeExternalText(
        `Google Calendar FreeBusy lookup failed (${resp.status}): ${errText}`,
        240
      )
    );
  }
  const data = (await resp.json().catch(() => ({}))) as {
    calendars?: Record<
      string,
      {
        busy?: Array<{ start?: string; end?: string }>;
        errors?: Array<{ domain?: string; reason?: string }>;
      }
    >;
  };
  const calData =
    data.calendars?.[params.calendarId] ||
    Object.values(data.calendars || {})[0];
  if (calData?.errors && calData.errors.length > 0 && (!calData.busy || calData.busy.length === 0)) {
    throw new GoogleCalendarError(
      502,
      'GOOGLE_CALENDAR_UNREACHABLE',
      `Selected calendar "${params.calendarId}" reported error: ${calData.errors[0].reason || 'notFound'}.`
    );
  }
  return (calData?.busy || [])
    .map((b) => ({
      startMs: b.start ? Date.parse(b.start) : NaN,
      endMs: b.end ? Date.parse(b.end) : NaN,
    }))
    .filter((b) => Number.isFinite(b.startMs) && Number.isFinite(b.endMs) && b.endMs > b.startMs);
}

export async function computeAvailableCalendarSlots(params: {
  link: Pick<
    NativeBookingLinkRecord,
    | 'timezone'
    | 'availableDays'
    | 'startHour'
    | 'endHour'
    | 'durationMinutes'
    | 'bufferBeforeMinutes'
    | 'bufferAfterMinutes'
    | 'minNoticeMinutes'
    | 'bookingWindowDays'
    | 'calendarId'
  >;
  dateIso: string;
  guestTimezone?: string;
  accessToken: string;
  existingBookings: Array<Pick<SchedulerBookingRecord, 'id' | 'startIso' | 'endIso' | 'status'>>;
  ignoreBookingId?: string;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{
  hostTimezone: string;
  guestTimezone: string;
  slots: CalendarSlotCandidate[];
  busyIntervalsCount: number;
}> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(params.dateIso)) {
    throw new GoogleCalendarError(400, 'INVALID_DATE', 'Date must use YYYY-MM-DD format.');
  }
  const hostTimezone = isValidIanaTimezone(params.link.timezone) ? params.link.timezone : 'UTC';
  const guestTimezone =
    params.guestTimezone && isValidIanaTimezone(params.guestTimezone)
      ? params.guestTimezone
      : hostTimezone;

  const nowMs = params.nowMs ?? Date.now();
  const minNoticeMs = Math.max(0, Number(params.link.minNoticeMinutes) || 0) * 60_000;
  const maxWindowMs = Math.max(1, Math.min(365, Number(params.link.bookingWindowDays) || 30)) * 86_400_000;
  const durationMs = Math.max(5, Math.min(480, Number(params.link.durationMinutes) || 30)) * 60_000;
  const stepMs = durationMs <= 15 * 60_000 ? 15 * 60_000 : 30 * 60_000;
  const bufferBeforeMs = Math.max(0, Number(params.link.bufferBeforeMinutes) || 0) * 60_000;
  const bufferAfterMs = Math.max(0, Number(params.link.bufferAfterMinutes) || 0) * 60_000;

  const dayAnchorStartMs = zonedWallClockToUtcMs(params.dateIso, params.link.startHour, 0, hostTimezone);
  const dayAnchorEndMs = zonedWallClockToUtcMs(
    params.dateIso,
    Math.min(23, params.link.endHour),
    params.link.endHour >= 24 ? 59 : 0,
    hostTimezone
  );
  if (dayAnchorStartMs === null || dayAnchorEndMs === null || dayAnchorEndMs <= dayAnchorStartMs) {
    return { hostTimezone, guestTimezone, slots: [], busyIntervalsCount: 0 };
  }

  const weekdayShort = getWeekdayShortInTimezone(dayAnchorStartMs, hostTimezone);
  const allowedDays =
    params.link.availableDays.length > 0
      ? params.link.availableDays
      : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
  if (!allowedDays.includes(weekdayShort)) {
    return { hostTimezone, guestTimezone, slots: [], busyIntervalsCount: 0 };
  }

  const queryMinIso = new Date(dayAnchorStartMs - bufferBeforeMs - 3_600_000).toISOString();
  const queryMaxIso = new Date(dayAnchorEndMs + bufferAfterMs + 3_600_000).toISOString();

  const googleBusy = await queryGoogleFreeBusy({
    accessToken: params.accessToken,
    calendarId: params.link.calendarId || 'primary',
    timeMinIso: queryMinIso,
    timeMaxIso: queryMaxIso,
    fetchImpl: params.fetchImpl,
  });

  const activeBookingBusy = params.existingBookings
    .filter((b) => b.status !== 'cancelled' && b.id !== params.ignoreBookingId)
    .map((b) => ({
      startMs: Date.parse(b.startIso),
      endMs: Date.parse(b.endIso),
    }))
    .filter((b) => Number.isFinite(b.startMs) && Number.isFinite(b.endMs));

  const allBusy = [...googleBusy, ...activeBookingBusy];

  const slots: CalendarSlotCandidate[] = [];
  for (let cursorMs = dayAnchorStartMs; cursorMs + durationMs <= dayAnchorEndMs; cursorMs += stepMs) {
    const slotEndMs = cursorMs + durationMs;
    if (cursorMs < nowMs + minNoticeMs) continue;
    if (cursorMs > nowMs + maxWindowMs) continue;

    const paddedStart = cursorMs - bufferBeforeMs;
    const paddedEnd = slotEndMs + bufferAfterMs;
    const overlaps = allBusy.some(
      (busy) => paddedStart < busy.endMs && paddedEnd > busy.startMs
    );
    if (overlaps) continue;

    slots.push({
      startIso: new Date(cursorMs).toISOString(),
      endIso: new Date(slotEndMs).toISOString(),
      label: formatSlotLabelInTimezone(cursorMs, slotEndMs, guestTimezone),
      hostDate: params.dateIso,
    });
  }

  return {
    hostTimezone,
    guestTimezone,
    slots,
    busyIntervalsCount: allBusy.length,
  };
}

// ---------------------------------------------------------------------------
// Google Calendar Event & Google Meet Conference Management
// ---------------------------------------------------------------------------

function extractMeetUriFromGoogleEvent(event: {
  hangoutLink?: string;
  conferenceData?: {
    entryPoints?: Array<{ entryPointType?: string; uri?: string }>;
    createRequest?: { status?: { statusCode?: string } };
  };
}): { meetUri: string | null; meetStatus: SchedulerMeetStatus } {
  const videoEntry = event.conferenceData?.entryPoints?.find(
    (ep) => ep.entryPointType === 'video' && typeof ep.uri === 'string' && ep.uri.startsWith('https://')
  );
  const directUri =
    videoEntry?.uri ||
    (typeof event.hangoutLink === 'string' && event.hangoutLink.startsWith('https://')
      ? event.hangoutLink
      : null);
  if (directUri) {
    return { meetUri: directUri, meetStatus: 'verified' };
  }
  const code = event.conferenceData?.createRequest?.status?.statusCode;
  if (code === 'pending') {
    return { meetUri: null, meetStatus: 'pending' };
  }
  if (code === 'failure') {
    return { meetUri: null, meetStatus: 'failed' };
  }
  return { meetUri: null, meetStatus: 'failed' };
}

export async function createGoogleCalendarEventWithMeet(params: {
  accessToken: string;
  calendarId: string;
  summary: string;
  description: string;
  startIso: string;
  endIso: string;
  timeZone: string;
  attendees: Array<{ email: string; displayName?: string }>;
  enableMeet: boolean;
  conferenceRequestId?: string;
  sendUpdates?: 'all' | 'externalOnly' | 'none';
  fetchImpl?: typeof fetch;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}): Promise<CreateCalendarEventResult> {
  const fetchFn = params.fetchImpl || fetch;
  const calId = encodeURIComponent(params.calendarId || 'primary');
  const sendUpdates = params.sendUpdates || 'all';
  const conferenceRequestId = params.enableMeet
    ? params.conferenceRequestId || `veylo_meet_${crypto.randomUUID()}`
    : null;

  const body: Record<string, unknown> = {
    summary: sanitizeExternalText(params.summary, 200),
    description: sanitizeExternalText(params.description, 4000),
    start: { dateTime: params.startIso, timeZone: params.timeZone },
    end: { dateTime: params.endIso, timeZone: params.timeZone },
    attendees: params.attendees
      .filter((a) => Boolean(a.email))
      .map((a) => ({
        email: a.email.trim(),
        ...(a.displayName ? { displayName: sanitizeExternalText(a.displayName, 120) } : {}),
      })),
  };

  if (params.enableMeet && conferenceRequestId) {
    body.conferenceData = {
      createRequest: {
        requestId: conferenceRequestId,
        conferenceSolutionKey: { type: 'hangoutsMeet' },
      },
    };
  }

  const query = new URLSearchParams({
    sendUpdates,
    ...(params.enableMeet ? { conferenceDataVersion: '1' } : {}),
  });

  const resp = await fetchFn(
    `https://www.googleapis.com/calendar/v3/calendars/${calId}/events?${query.toString()}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }
  );

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new GoogleCalendarError(
      resp.status === 401 ? 401 : 502,
      'GOOGLE_EVENT_INSERT_FAILED',
      sanitizeExternalText(
        `Google Calendar event creation failed (${resp.status}): ${errText}`,
        240
      )
    );
  }

  let eventData = (await resp.json().catch(() => ({}))) as {
    id?: string;
    htmlLink?: string;
    hangoutLink?: string;
    conferenceData?: {
      entryPoints?: Array<{ entryPointType?: string; uri?: string }>;
      createRequest?: { status?: { statusCode?: string } };
    };
  };

  if (!eventData.id) {
    throw new GoogleCalendarError(
      502,
      'GOOGLE_EVENT_INVALID_RESPONSE',
      'Google Calendar did not return an event ID.'
    );
  }

  const googleEventId = eventData.id;

  if (!params.enableMeet) {
    return {
      googleEventId,
      googleEventHtmlLink: eventData.htmlLink || null,
      meetUri: null,
      meetStatus: 'disabled',
      conferenceRequestId: null,
    };
  }

  let meet = extractMeetUriFromGoogleEvent(eventData);
  const maxPolls = params.maxPollAttempts ?? 3;
  const pollMs = params.pollIntervalMs ?? 250;

  for (let attempt = 0; attempt < maxPolls && meet.meetStatus === 'pending' && !meet.meetUri; attempt += 1) {
    if (pollMs > 0) {
      await new Promise((r) => setTimeout(r, pollMs * (attempt + 1)));
    }
    const pollResp = await fetchFn(
      `https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${encodeURIComponent(googleEventId)}`,
      { headers: { Authorization: `Bearer ${params.accessToken}` } }
    ).catch(() => null);
    if (pollResp && pollResp.ok) {
      eventData = (await pollResp.json().catch(() => eventData)) as typeof eventData;
      meet = extractMeetUriFromGoogleEvent(eventData);
    }
  }

  return {
    googleEventId,
    googleEventHtmlLink: eventData.htmlLink || null,
    meetUri: meet.meetUri,
    meetStatus: meet.meetStatus,
    conferenceRequestId,
  };
}

export async function patchGoogleCalendarEventTime(params: {
  accessToken: string;
  calendarId: string;
  googleEventId: string;
  startIso: string;
  endIso: string;
  timeZone: string;
  summary?: string;
  description?: string;
  sendUpdates?: 'all' | 'externalOnly' | 'none';
  fetchImpl?: typeof fetch;
}): Promise<{ googleEventHtmlLink: string | null; meetUri: string | null }> {
  const fetchFn = params.fetchImpl || fetch;
  const calId = encodeURIComponent(params.calendarId || 'primary');
  const query = new URLSearchParams({
    sendUpdates: params.sendUpdates || 'all',
    conferenceDataVersion: '1',
  });

  const resp = await fetchFn(
    `https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${encodeURIComponent(params.googleEventId)}?${query.toString()}`,
    {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        start: { dateTime: params.startIso, timeZone: params.timeZone },
        end: { dateTime: params.endIso, timeZone: params.timeZone },
        ...(params.summary ? { summary: sanitizeExternalText(params.summary, 200) } : {}),
        ...(params.description ? { description: sanitizeExternalText(params.description, 4000) } : {}),
      }),
    }
  );
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new GoogleCalendarError(
      resp.status === 401 ? 401 : resp.status === 404 ? 404 : 502,
      'GOOGLE_EVENT_PATCH_FAILED',
      sanitizeExternalText(
        `Google Calendar event reschedule failed (${resp.status}): ${errText}`,
        240
      )
    );
  }
  const eventData = (await resp.json().catch(() => ({}))) as {
    htmlLink?: string;
    hangoutLink?: string;
    conferenceData?: { entryPoints?: Array<{ entryPointType?: string; uri?: string }> };
  };
  const meet = extractMeetUriFromGoogleEvent(eventData);
  return {
    googleEventHtmlLink: eventData.htmlLink || null,
    meetUri: meet.meetUri,
  };
}

export async function cancelGoogleCalendarEvent(params: {
  accessToken: string;
  calendarId: string;
  googleEventId: string;
  sendUpdates?: 'all' | 'externalOnly' | 'none';
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const fetchFn = params.fetchImpl || fetch;
  const calId = encodeURIComponent(params.calendarId || 'primary');
  const query = new URLSearchParams({ sendUpdates: params.sendUpdates || 'all' });
  const resp = await fetchFn(
    `https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${encodeURIComponent(params.googleEventId)}?${query.toString()}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${params.accessToken}` },
    }
  );
  // 404 / 410 means already deleted on Google Calendar — treat as safely cancelled
  if (!resp.ok && resp.status !== 404 && resp.status !== 410) {
    const errText = await resp.text().catch(() => '');
    throw new GoogleCalendarError(
      resp.status === 401 ? 401 : 502,
      'GOOGLE_EVENT_DELETE_FAILED',
      sanitizeExternalText(
        `Google Calendar event cancellation failed (${resp.status}): ${errText}`,
        240
      )
    );
  }
}

// ---------------------------------------------------------------------------
// Customer BYOS Snapshot Mutation for Bookings (Contact + Activity + Optional Deal)
// ---------------------------------------------------------------------------

export function applySchedulerBookingToCrmSnapshot(params: {
  snapshot: WorkspaceBackupSnapshot;
  booking: SchedulerBookingRecord;
  createLeadDeal: boolean;
  action: 'confirm' | 'reschedule' | 'cancel' | 'sync';
}): {
  nextSnapshot: WorkspaceBackupSnapshot;
  contactId: string;
  activityId: string;
  dealId: string | null;
} {
  const nextSnapshot: WorkspaceBackupSnapshot = {
    ...params.snapshot,
    companies: [...(params.snapshot.companies || [])],
    contacts: [...(params.snapshot.contacts || [])],
    deals: [...(params.snapshot.deals || [])],
    activities: [...(params.snapshot.activities || [])],
    bookingLinks: [...(params.snapshot.bookingLinks || [])],
  };

  const nowIso = new Date().toISOString();
  const todayStr = nowIso.slice(0, 10);
  const booking = params.booking;
  const fullName = sanitizeExternalText(booking.guestName || booking.guestEmail, 140);
  const nameParts = fullName.split(/\s+/).filter(Boolean);
  const firstName = sanitizeExternalText(nameParts[0] || 'Guest', 80);
  const lastName = sanitizeExternalText(nameParts.slice(1).join(' ') || 'Contact', 80);
  const normalizedEmail = booking.guestEmail.trim().toLowerCase();

  // 1. Optional Company match/create if guest supplied companyName
  let companyId = '';
  const cleanCompanyName = sanitizeExternalText(booking.guestCompany || '', 160);
  if (cleanCompanyName) {
    const existingCompany = nextSnapshot.companies.find(
      (c) => !c.deletedAt && c.name.trim().toLowerCase() === cleanCompanyName.toLowerCase()
    );
    if (existingCompany) {
      companyId = existingCompany.id;
    } else {
      companyId = `comp_sched_${crypto.randomBytes(5).toString('hex')}`;
      const newCompany: Company = {
        id: companyId,
        ownerId: booking.hostUid,
        ownerName: booking.hostName,
        name: cleanCompanyName,
        domain: '',
        industry: 'General',
        size: '1-10',
        annualRevenue: 0,
        phone: sanitizeExternalText(booking.guestPhone || '', 40),
        city: '',
        country: '',
        accountType: 'Prospect',
        notes: `Created automatically from Google Calendar booking "${booking.bookingLinkTitle}".`,
        customValues: {},
        createdAt: new Date(nowIso),
        updatedAt: new Date(nowIso),
      };
      nextSnapshot.companies.unshift(newCompany);
    }
  }

  // 2. Match Contact by normalized email (or existing linkedContactId) without clobbering unrelated fields
  let existingContact =
    (booking.linkedContactId
      ? nextSnapshot.contacts.find((c) => c.id === booking.linkedContactId && !c.deletedAt)
      : undefined) ||
    nextSnapshot.contacts.find(
      (c) => !c.deletedAt && c.email.trim().toLowerCase() === normalizedEmail
    );

  let contactId: string;
  if (existingContact) {
    contactId = existingContact.id;
    const nextTags = Array.from(
      new Set([...(existingContact.tags || []), 'Booked Meeting'])
    ).slice(0, 10);
    const updatedContact = {
      ...existingContact,
      phone: existingContact.phone || sanitizeExternalText(booking.guestPhone || '', 40),
      companyId: existingContact.companyId || companyId,
      companyName: existingContact.companyName || cleanCompanyName,
      tags: nextTags,
      lastContactedAt: todayStr,
      customValues: {
        ...(booking.guestCustomValues || {}),
        ...(existingContact.customValues || {}),
      },
      updatedAt: nowIso,
    };
    nextSnapshot.contacts = nextSnapshot.contacts.map((c) =>
      c.id === contactId ? updatedContact : c
    );
  } else {
    contactId = booking.linkedContactId || `cont_sched_${crypto.randomBytes(5).toString('hex')}`;
    const newContact: Contact = {
      id: contactId,
      ownerId: booking.hostUid,
      ownerName: booking.hostName,
      firstName,
      lastName,
      email: booking.guestEmail.trim().toLowerCase(),
      phone: sanitizeExternalText(booking.guestPhone || '', 40),
      jobTitle: '',
      companyId,
      companyName: cleanCompanyName,
      lifecycleStage: 'SQL',
      leadStatus: 'Connected',
      leadScore: 75,
      source: 'Inbound Form',
      tags: ['Booked Meeting'],
      notes: sanitizeExternalText(
        booking.guestNotes || `Booked via "${booking.bookingLinkTitle}".`,
        1800
      ),
      lastContactedAt: todayStr,
      customValues: booking.guestCustomValues || {},
      createdAt: new Date(nowIso),
      updatedAt: new Date(nowIso),
    };
    nextSnapshot.contacts.unshift(newContact);
  }

  // 3. Optional Lead Deal creation toggle (only if createLeadDeal === true or already linked)
  let dealId: string | null = booking.linkedDealId || null;
  if (dealId) {
    const existingDeal = nextSnapshot.deals.find((d) => d.id === dealId && !d.deletedAt);
    if (existingDeal && params.action === 'cancel') {
      nextSnapshot.deals = nextSnapshot.deals.map((d) =>
        d.id === dealId
          ? {
              ...d,
              notes: `${d.notes ? `${d.notes}\n` : ''}[Booking Cancelled ${todayStr}] ${booking.cancellationReason || ''}`.trim(),
              updatedAt: nowIso,
            }
          : d
      );
    }
  } else if (params.createLeadDeal && params.action !== 'cancel') {
    dealId = `deal_sched_${crypto.randomBytes(5).toString('hex')}`;
    const primaryPipeline = nextSnapshot.workspace?.pipelines?.[0] || DEFAULT_PIPELINES[0];
    const openStage =
      primaryPipeline.stages.find((s) => s.kind === 'open') || primaryPipeline.stages[0];
    const closeDate = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
    const newDeal: Deal = {
      id: dealId,
      ownerId: booking.hostUid,
      ownerName: booking.hostName,
      pipelineId: primaryPipeline.id,
      title: sanitizeExternalText(
        `${cleanCompanyName || fullName} — ${booking.bookingLinkTitle}`,
        160
      ),
      companyId,
      companyName: cleanCompanyName,
      contactId,
      contactName: fullName,
      value: 0,
      stage: openStage?.stage || 'Discovery',
      probability: openStage?.defaultProbability ?? 20,
      status: 'Open',
      priority: 'High',
      expectedCloseDate: closeDate,
      source: 'Inbound Form',
      lostReason: '',
      notes: sanitizeExternalText(
        `Google Calendar booking scheduled for ${booking.startIso}${booking.meetUri ? ` · Meet: ${booking.meetUri}` : ''}. ${booking.guestNotes || ''}`,
        1800
      ),
      customValues: {},
      createdAt: new Date(nowIso),
      updatedAt: new Date(nowIso),
    };
    nextSnapshot.deals.unshift(newDeal);
  }

  // 4. Meeting Activity (create idempotently or update on reschedule/cancel)
  const activityId =
    booking.linkedActivityId || `act_sched_${booking.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const meetingDate = booking.startIso.slice(0, 10);
  const meetingTimeHhMm = new Intl.DateTimeFormat('en-GB', {
    timeZone: isValidIanaTimezone(booking.timezone) ? booking.timezone : 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(booking.startIso));

  const statusLabel =
    booking.status === 'cancelled'
      ? 'Cancelled'
      : booking.status === 'rescheduled'
        ? 'Rescheduled'
        : 'Confirmed';

  const activitySubject = sanitizeExternalText(
    `${booking.bookingLinkTitle} with ${fullName} (${statusLabel})`,
    180
  );
  const activityBody = sanitizeExternalText(
    [
      `Status: ${statusLabel}`,
      `Host: ${booking.hostName} (${booking.hostEmail})`,
      `When: ${booking.startIso} – ${booking.endIso} (${booking.timezone})`,
      booking.meetUri ? `Google Meet: ${booking.meetUri}` : 'Google Meet: Pending / N/A',
      booking.googleEventHtmlLink ? `Calendar Event: ${booking.googleEventHtmlLink}` : '',
      booking.cancellationReason ? `Cancellation reason: ${booking.cancellationReason}` : '',
      booking.guestNotes ? `Guest notes: ${booking.guestNotes}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    2800
  );

  const existingAct = nextSnapshot.activities.find((a) => a.id === activityId);
  if (existingAct) {
    nextSnapshot.activities = nextSnapshot.activities.map((a) =>
      a.id === activityId
        ? {
            ...a,
            subject: activitySubject,
            body: activityBody,
            status: booking.status === 'cancelled' ? 'Completed' : 'Open',
            dueDate: meetingDate,
            meetingTime: meetingTimeHhMm,
            meetingLink: booking.meetUri || booking.googleEventHtmlLink || '',
            outcome: booking.status === 'cancelled' ? 'Cancelled' : '',
            contactId,
            contactName: fullName,
            companyId,
            companyName: cleanCompanyName,
            dealId: dealId || a.dealId || '',
            updatedAt: nowIso,
          }
        : a
    );
  } else {
    const newAct: Activity = {
      id: activityId,
      ownerId: booking.hostUid,
      ownerName: booking.hostName,
      type: 'Meeting',
      subject: activitySubject,
      body: activityBody,
      status: booking.status === 'cancelled' ? 'Completed' : 'Open',
      priority: 'High',
      dueDate: meetingDate,
      meetingTime: meetingTimeHhMm,
      meetingLink: booking.meetUri || booking.googleEventHtmlLink || '',
      clientRequestId: `booking_${booking.id}`,
      outcome: booking.status === 'cancelled' ? 'Cancelled' : '',
      contactId,
      contactName: fullName,
      companyId,
      companyName: cleanCompanyName,
      dealId: dealId || '',
      dealTitle: dealId
        ? `${cleanCompanyName || fullName} — ${booking.bookingLinkTitle}`
        : '',
      createdAt: new Date(nowIso),
      updatedAt: new Date(nowIso),
    };
    nextSnapshot.activities.unshift(newAct);
  }

  // 5. Increment bookingsCount cleanly on first confirm
  if (params.action === 'confirm' && Array.isArray(nextSnapshot.bookingLinks)) {
    nextSnapshot.bookingLinks = nextSnapshot.bookingLinks.map((bl) =>
      bl.id === booking.bookingLinkId
        ? { ...bl, bookingsCount: (Number(bl.bookingsCount) || 0) + 1, updatedAt: nowIso }
        : bl
    );
  }

  return {
    nextSnapshot,
    contactId,
    activityId,
    dealId,
  };
}

// ---------------------------------------------------------------------------
// Durable Server Booking Links, Bookings & Encrypted Recovery Spool Store
// ---------------------------------------------------------------------------

interface CalendarPersistenceState {
  linksById: Record<string, NativeBookingLinkRecord>;
  tokenToLinkId: Record<string, string>;
  bookingsById: Record<string, SchedulerBookingRecord>;
  manageHashToBookingId: Record<string, string>;
  idempotencyCache: Record<string, string>;
  pendingSpool: Record<string, PendingBookingCrmSpoolEntry>;
}

export interface GoogleCalendarBookingStore {
  upsertBookingLink: (link: NativeBookingLinkRecord) => Promise<NativeBookingLinkRecord>;
  listWorkspaceLinks: (workspaceId: string) => Promise<NativeBookingLinkRecord[]>;
  getBookingLinkById: (workspaceId: string, linkId: string) => Promise<NativeBookingLinkRecord | null>;
  getBookingLinkByPublicToken: (publicToken: string) => Promise<NativeBookingLinkRecord | null>;
  deleteBookingLink: (workspaceId: string, linkId: string) => Promise<boolean>;

  saveBooking: (booking: SchedulerBookingRecord, idempotencyKey?: string) => Promise<SchedulerBookingRecord>;
  getBookingById: (workspaceId: string, bookingId: string) => Promise<SchedulerBookingRecord | null>;
  getBookingByManageToken: (manageToken: string) => Promise<SchedulerBookingRecord | null>;
  findBookingByIdempotencyKey: (workspaceId: string, key: string) => Promise<SchedulerBookingRecord | null>;
  listWorkspaceBookings: (workspaceId: string) => Promise<SchedulerBookingRecord[]>;

  enqueuePendingSpool: (entry: PendingBookingCrmSpoolEntry) => Promise<void>;
  ackPendingSpool: (workspaceId: string, bookingId: string) => Promise<void>;
  listPendingSpool: (workspaceId: string) => Promise<PendingBookingCrmSpoolEntry[]>;

  withSlotLock: <T>(slotLockKey: string, fn: () => Promise<T>) => Promise<T>;
  purgeWorkspace: (workspaceId: string) => Promise<void>;
}

export function hashManageToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken.trim()).digest('hex');
}

export function createGoogleCalendarBookingStore(options: {
  storeFilePath?: string;
  encryptionSecret?: string;
  /** Deprecated: scheduler links, bookings & spool are stored in PostgreSQL (or encrypted disk/memory). */
  useFirestore?: boolean;
  postgresExecutor?: PostgresExecutor | null;
  getPostgresExecutor?: () => PostgresExecutor | null;
  ensureMigrations?: () => Promise<void>;
  firestoreDbGetter?: () => unknown;
} = {}): GoogleCalendarBookingStore {
  let memoryState: CalendarPersistenceState = {
    linksById: {},
    tokenToLinkId: {},
    bookingsById: {},
    manageHashToBookingId: {},
    idempotencyCache: {},
    pendingSpool: {},
  };

  const slotLocks = new Map<string, Promise<unknown>>();
  let diskHydrated = false;

  const resolvePg = async (): Promise<PostgresExecutor | null> => {
    const pg =
      typeof options.getPostgresExecutor === 'function'
        ? options.getPostgresExecutor()
        : (options.postgresExecutor ?? null);
    if (!pg) return null;
    if (options.ensureMigrations) {
      await options.ensureMigrations();
    }
    return pg;
  };

  const parseJson = <T>(raw: unknown): T | null => {
    if (!raw) return null;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    }
    return typeof raw === 'object' ? (raw as T) : null;
  };

  const resolveSpoolFile = (): string | null => {
    if (options.storeFilePath) return path.resolve(options.storeFilePath);
    if (isTestRuntime() && !process.env.VEYLO_SPOOL_DIR) return null;
    const baseDir =
      process.env.VEYLO_SPOOL_DIR?.trim() ||
      path.join(process.cwd(), '.veylo-data', 'scheduler');
    return path.join(path.resolve(baseDir), 'calendar_bookings.enc.json');
  };

  const hydrateFromDisk = async (): Promise<void> => {
    if (diskHydrated) return;
    diskHydrated = true;
    const filePath = resolveSpoolFile();
    if (!filePath) return;
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as { iv: string; authTag: string; ciphertext: string; keyVersion?: number };
      if (!parsed?.ciphertext) return;
      const secret = resolveCalendarEncryptionSecret(options.encryptionSecret);
      const decrypted = decryptGoogleRefreshToken(parsed, secret);
      const loaded = JSON.parse(decrypted) as Partial<CalendarPersistenceState>;
      memoryState = {
        linksById: loaded.linksById || {},
        tokenToLinkId: loaded.tokenToLinkId || {},
        bookingsById: loaded.bookingsById || {},
        manageHashToBookingId: loaded.manageHashToBookingId || {},
        idempotencyCache: loaded.idempotencyCache || {},
        pendingSpool: loaded.pendingSpool || {},
      };
    } catch {
      // Fresh or uninitialized file
    }
  };

  const persistToDisk = async (): Promise<void> => {
    const filePath = resolveSpoolFile();
    if (!filePath) return;
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const secret = resolveCalendarEncryptionSecret(options.encryptionSecret);
    const enc = encryptGoogleRefreshToken(JSON.stringify(memoryState), secret, 1);
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(enc), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, filePath);
  };

  return {
    async withSlotLock<T>(slotLockKey: string, fn: () => Promise<T>): Promise<T> {
      const prev = slotLocks.get(slotLockKey) || Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((res) => {
        release = res;
      });
      slotLocks.set(slotLockKey, prev.then(() => gate, () => gate));
      await prev.catch(() => undefined);
      try {
        return await fn();
      } finally {
        release();
        if (slotLocks.get(slotLockKey) === gate) {
          slotLocks.delete(slotLockKey);
        }
      }
    },

    async upsertBookingLink(link) {
      await hydrateFromDisk();
      const prev = memoryState.linksById[link.id];
      if (prev && prev.publicToken !== link.publicToken) {
        delete memoryState.tokenToLinkId[prev.publicToken];
      }
      memoryState.linksById[link.id] = link;
      memoryState.tokenToLinkId[link.publicToken] = link.id;
      await persistToDisk();

      const pg = await resolvePg().catch(() => null);
      if (pg) {
        await pg.query(
          `INSERT INTO scheduler_links (id, workspace_id, public_token, active, updated_at, payload_json)
           VALUES ($1, $2, $3, $4, $5::timestamptz, $6::jsonb)
           ON CONFLICT (id) DO UPDATE SET
             workspace_id = EXCLUDED.workspace_id,
             public_token = EXCLUDED.public_token,
             active = EXCLUDED.active,
             updated_at = EXCLUDED.updated_at,
             payload_json = EXCLUDED.payload_json`,
          [
            link.id,
            link.workspaceId,
            link.publicToken,
            Boolean(link.active),
            link.updatedAtIso || new Date().toISOString(),
            JSON.stringify(link),
          ]
        );
      }
      return link;
    },

    async listWorkspaceLinks(workspaceId) {
      await hydrateFromDisk();
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        const res = await pg.query<{ payload_json: unknown }>(
          'SELECT payload_json FROM scheduler_links WHERE workspace_id = $1 ORDER BY updated_at DESC LIMIT 200',
          [workspaceId]
        );
        const rows = res.rows
          .map((r) => parseJson<NativeBookingLinkRecord>(r.payload_json))
          .filter((r): r is NativeBookingLinkRecord => Boolean(r));
        for (const row of rows) {
          memoryState.linksById[row.id] = row;
          memoryState.tokenToLinkId[row.publicToken] = row.id;
        }
        return rows.sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso));
      }
      return Object.values(memoryState.linksById)
        .filter((l) => l.workspaceId === workspaceId)
        .sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso));
    },

    async getBookingLinkById(workspaceId, linkId) {
      await hydrateFromDisk();
      const cached = memoryState.linksById[linkId];
      if (cached && cached.workspaceId === workspaceId) return cached;
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        const res = await pg.query<{ payload_json: unknown }>(
          'SELECT payload_json FROM scheduler_links WHERE id = $1 AND workspace_id = $2 LIMIT 1',
          [linkId, workspaceId]
        );
        if (res.rows.length > 0) {
          const row = parseJson<NativeBookingLinkRecord>(res.rows[0].payload_json);
          if (row && row.workspaceId === workspaceId) {
            memoryState.linksById[row.id] = row;
            memoryState.tokenToLinkId[row.publicToken] = row.id;
            return row;
          }
        }
      }
      return null;
    },

    async getBookingLinkByPublicToken(publicToken) {
      await hydrateFromDisk();
      const cleanToken = sanitizeDocSegment(publicToken);
      const cachedId = memoryState.tokenToLinkId[publicToken] || memoryState.tokenToLinkId[cleanToken];
      if (cachedId && memoryState.linksById[cachedId]) {
        return memoryState.linksById[cachedId];
      }
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        const res = await pg.query<{ payload_json: unknown }>(
          'SELECT payload_json FROM scheduler_links WHERE public_token = $1 OR public_token = $2 LIMIT 1',
          [publicToken, cleanToken]
        );
        if (res.rows.length > 0) {
          const row = parseJson<NativeBookingLinkRecord>(res.rows[0].payload_json);
          if (row) {
            memoryState.linksById[row.id] = row;
            memoryState.tokenToLinkId[row.publicToken] = row.id;
            return row;
          }
        }
      }
      return null;
    },

    async deleteBookingLink(workspaceId, linkId) {
      await hydrateFromDisk();
      const existing = await this.getBookingLinkById(workspaceId, linkId);
      if (!existing) return false;
      delete memoryState.linksById[linkId];
      delete memoryState.tokenToLinkId[existing.publicToken];
      await persistToDisk();
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        await pg.query(
          'DELETE FROM scheduler_links WHERE id = $1 AND workspace_id = $2',
          [linkId, workspaceId]
        );
      }
      return true;
    },

    async saveBooking(booking, idempotencyKey) {
      await hydrateFromDisk();
      memoryState.bookingsById[booking.id] = booking;
      if (booking.manageTokenHash) {
        memoryState.manageHashToBookingId[booking.manageTokenHash] = booking.id;
      }
      const idemComposite = idempotencyKey ? `${booking.workspaceId}:${idempotencyKey}` : null;
      if (idemComposite) {
        memoryState.idempotencyCache[idemComposite] = booking.id;
      }
      await persistToDisk();

      const pg = await resolvePg().catch(() => null);
      if (pg) {
        await pg.query(
          `INSERT INTO scheduler_bookings
             (id, workspace_id, booking_link_id, manage_token_hash, idempotency_composite, start_iso, updated_at, payload_json)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::jsonb)
           ON CONFLICT (id) DO UPDATE SET
             manage_token_hash = COALESCE(EXCLUDED.manage_token_hash, scheduler_bookings.manage_token_hash),
             idempotency_composite = COALESCE(EXCLUDED.idempotency_composite, scheduler_bookings.idempotency_composite),
             start_iso = EXCLUDED.start_iso,
             updated_at = EXCLUDED.updated_at,
             payload_json = EXCLUDED.payload_json`,
          [
            booking.id,
            booking.workspaceId,
            booking.bookingLinkId || '',
            booking.manageTokenHash || null,
            idemComposite,
            booking.startIso,
            booking.updatedAtIso || new Date().toISOString(),
            JSON.stringify(booking),
          ]
        );
      }
      return booking;
    },

    async getBookingById(workspaceId, bookingId) {
      await hydrateFromDisk();
      const cached = memoryState.bookingsById[bookingId];
      if (cached && cached.workspaceId === workspaceId) return cached;
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        const res = await pg.query<{ payload_json: unknown }>(
          'SELECT payload_json FROM scheduler_bookings WHERE id = $1 AND workspace_id = $2 LIMIT 1',
          [bookingId, workspaceId]
        );
        if (res.rows.length > 0) {
          const row = parseJson<SchedulerBookingRecord>(res.rows[0].payload_json);
          if (row && row.workspaceId === workspaceId) {
            memoryState.bookingsById[row.id] = row;
            return row;
          }
        }
      }
      return null;
    },

    async getBookingByManageToken(manageToken) {
      await hydrateFromDisk();
      const tokenHash = hashManageToken(manageToken);
      const cachedId = memoryState.manageHashToBookingId[tokenHash];
      if (cachedId && memoryState.bookingsById[cachedId]) {
        return memoryState.bookingsById[cachedId];
      }
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        const res = await pg.query<{ payload_json: unknown }>(
          'SELECT payload_json FROM scheduler_bookings WHERE manage_token_hash = $1 LIMIT 1',
          [tokenHash]
        );
        if (res.rows.length > 0) {
          const row = parseJson<SchedulerBookingRecord>(res.rows[0].payload_json);
          if (row) {
            memoryState.bookingsById[row.id] = row;
            memoryState.manageHashToBookingId[tokenHash] = row.id;
            return row;
          }
        }
      }
      return null;
    },

    async findBookingByIdempotencyKey(workspaceId, key) {
      await hydrateFromDisk();
      const idemComposite = `${workspaceId}:${key}`;
      const cachedId = memoryState.idempotencyCache[idemComposite];
      if (cachedId && memoryState.bookingsById[cachedId]) {
        return memoryState.bookingsById[cachedId];
      }
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        const res = await pg.query<{ payload_json: unknown }>(
          'SELECT payload_json FROM scheduler_bookings WHERE idempotency_composite = $1 AND workspace_id = $2 LIMIT 1',
          [idemComposite, workspaceId]
        );
        if (res.rows.length > 0) {
          const row = parseJson<SchedulerBookingRecord>(res.rows[0].payload_json);
          if (row) {
            memoryState.bookingsById[row.id] = row;
            memoryState.idempotencyCache[idemComposite] = row.id;
            return row;
          }
        }
      }
      return null;
    },

    async listWorkspaceBookings(workspaceId) {
      await hydrateFromDisk();
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        const res = await pg.query<{ payload_json: unknown }>(
          'SELECT payload_json FROM scheduler_bookings WHERE workspace_id = $1 ORDER BY start_iso ASC LIMIT 400',
          [workspaceId]
        );
        const rows = res.rows
          .map((r) => parseJson<SchedulerBookingRecord>(r.payload_json))
          .filter((r): r is SchedulerBookingRecord => Boolean(r));
        for (const row of rows) {
          memoryState.bookingsById[row.id] = row;
        }
        return rows.sort((a, b) => a.startIso.localeCompare(b.startIso));
      }
      return Object.values(memoryState.bookingsById)
        .filter((b) => b.workspaceId === workspaceId)
        .sort((a, b) => a.startIso.localeCompare(b.startIso));
    },

    async enqueuePendingSpool(entry) {
      await hydrateFromDisk();
      memoryState.pendingSpool[`${entry.workspaceId}:${entry.bookingId}`] = entry;
      await persistToDisk();
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        await pg.query(
          `INSERT INTO scheduler_sync_spool (workspace_id, booking_id, payload_json, updated_at)
           VALUES ($1, $2, $3::jsonb, $4::timestamptz)
           ON CONFLICT (workspace_id, booking_id) DO UPDATE SET
             payload_json = EXCLUDED.payload_json,
             updated_at = EXCLUDED.updated_at`,
          [
            entry.workspaceId,
            entry.bookingId,
            JSON.stringify(entry),
            entry.updatedAtIso || new Date().toISOString(),
          ]
        );
      }
    },

    async ackPendingSpool(workspaceId, bookingId) {
      await hydrateFromDisk();
      delete memoryState.pendingSpool[`${workspaceId}:${bookingId}`];
      await persistToDisk();
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        await pg.query(
          'DELETE FROM scheduler_sync_spool WHERE workspace_id = $1 AND booking_id = $2',
          [workspaceId, bookingId]
        );
      }
    },

    async listPendingSpool(workspaceId) {
      await hydrateFromDisk();
      const pg = await resolvePg().catch(() => null);
      if (pg) {
        const res = await pg.query<{ payload_json: unknown }>(
          'SELECT payload_json FROM scheduler_sync_spool WHERE workspace_id = $1 LIMIT 200',
          [workspaceId]
        );
        return res.rows
          .map((r) => parseJson<PendingBookingCrmSpoolEntry>(r.payload_json))
          .filter((r): r is PendingBookingCrmSpoolEntry => Boolean(r));
      }
      return Object.values(memoryState.pendingSpool).filter(
        (e) => e.workspaceId === workspaceId
      );
    },

    async purgeWorkspace(workspaceId) {
      await hydrateFromDisk();
      for (const [id, link] of Object.entries(memoryState.linksById)) {
        if (link.workspaceId === workspaceId) {
          delete memoryState.tokenToLinkId[link.publicToken];
          delete memoryState.linksById[id];
        }
      }
      for (const [id, b] of Object.entries(memoryState.bookingsById)) {
        if (b.workspaceId === workspaceId) {
          if (b.manageTokenHash) delete memoryState.manageHashToBookingId[b.manageTokenHash];
          delete memoryState.bookingsById[id];
        }
      }
      for (const k of Object.keys(memoryState.idempotencyCache)) {
        if (k.startsWith(`${workspaceId}:`)) delete memoryState.idempotencyCache[k];
      }
      for (const k of Object.keys(memoryState.pendingSpool)) {
        if (k.startsWith(`${workspaceId}:`)) delete memoryState.pendingSpool[k];
      }
      await persistToDisk();

      const pg = await resolvePg().catch(() => null);
      if (pg) {
        await pg.query('DELETE FROM scheduler_links WHERE workspace_id = $1', [workspaceId]);
        await pg.query('DELETE FROM scheduler_bookings WHERE workspace_id = $1', [workspaceId]);
        await pg.query('DELETE FROM scheduler_sync_spool WHERE workspace_id = $1', [workspaceId]);
      }
    },
  };
}
