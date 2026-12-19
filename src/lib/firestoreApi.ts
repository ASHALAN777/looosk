import express from 'express';
import { getFirebaseServerConfig } from './firebaseServerConfig.ts';
import { getFirebaseAdminAuth, hasFirebaseAdminCredentials } from './firebaseAdmin.ts';

export interface VerifiedCaller {
  uid: string;
  email: string;
  displayName?: string;
  emailVerified: boolean;
  admin?: boolean;
  role?: 'master_admin' | 'admin_staff' | 'company_admin' | 'company_staff';
  companyId?: string;
  status?: string;
}

export type FirestoreTokenVerifier = (idToken: string) => Promise<VerifiedCaller | null>;

export interface FirestoreTransportRequest {
  url: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  idToken: string;
  body?: unknown;
}

export interface FirestoreTransportResponse {
  ok: boolean;
  status: number;
  data: unknown;
}

export type FirestoreTransport = (
  req: FirestoreTransportRequest
) => Promise<FirestoreTransportResponse>;

export interface FirestoreRouterOptions {
  verifyToken?: FirestoreTokenVerifier;
  verifyTokenCritical?: FirestoreTokenVerifier;
  transport?: FirestoreTransport;
  projectId?: string;
  databaseId?: string;
  isWorkspaceSuspended?: (workspaceId: string) => Promise<boolean>;
  isWorkspacePassActive?: (workspaceId: string, idToken?: string) => Promise<boolean>;
}

const SUPPORTED_COLLECTIONS = new Set([
  'payments',
  'inviteCodes',
  'members',
]);

// Zero-Trust BYOS: workspace settings such as 'aiEnabled' are stored in BYOS partitions, never in Firestore.
export const FORBIDDEN_BYOS_CRM_COLLECTIONS = new Set([
  'companies',
  'contacts',
  'deals',
  'activities',
  'campaigns',
  'quotes',
  'automations',
  'bookingLinks',
  'inbound_lead_queue',
  'public_forms',
  'webhooks',
  'webhookLogs',
  'teamMembers',
  'auditLogs',
  'customRoles',
  'teamCoordination',
]);

const PAID_CRM_COLLECTIONS = new Set<string>([]);
const READ_ONLY_UNPAID_CRM_COLLECTIONS = new Set<string>([]);

const ADMIN_OVERSIGHT_COLLECTIONS = new Set([
  'payments',
]);

const SYSTEM_TEAM_ROLES = new Set(['company_admin', 'company_staff']);
const STORAGE_PROVIDERS = new Set(['none', 'google-drive', 'onedrive', 'dropbox', 'local-folder']);
const WORKSPACE_PLANS = new Set(['unactivated', 'starter', 'team', 'growth', 'enterprise', 'custom']);
const WORKSPACE_LICENSE_STATUSES = new Set([
  'unactivated',
  'active',
  'expired',
  'suspended',
  'refunded',
]);
const INVITE_STATUSES = new Set(['pending', 'accepted', 'revoked']);

export function isValidFirestoreId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length >= 1 &&
    id.length <= 128 &&
    /^[a-zA-Z0-9_-]+$/.test(id)
  );
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isStr(val: unknown, min: number, max: number): val is string {
  return typeof val === 'string' && val.length >= min && val.length <= max;
}

function isNumInRange(val: unknown, min: number, max: number): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= min && val <= max;
}

function checkAllowedAndRequiredKeys(
  data: Record<string, unknown>,
  required: string[],
  allowed: string[],
  mode: 'create' | 'update'
): string | null {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(data)) {
    if (!allowedSet.has(key)) {
      return `Unexpected field "${key}" is rejected by blueprint schema.`;
    }
  }
  if (mode === 'create') {
    for (const key of required) {
      if (!(key in data)) {
        return `Missing required field "${key}".`;
      }
    }
  }
  return null;
}

export function validateEntityPayload(
  collectionName: 'workspaces' | string,
  payload: unknown,
  callerUid: string,
  mode: 'create' | 'update',
  existingStatus?: string
): { valid: true } | { valid: false; status: number; error: string } {
  if (!isPlainObject(payload)) {
    return { valid: false, status: 400, error: 'Payload must be a JSON object.' };
  }

  const ownershipField =
    collectionName === 'inviteCodes' || collectionName === 'invite_directory'
      ? 'invitedByUid'
      : collectionName === 'members' || collectionName === 'user_memberships'
        ? 'uid'
        : 'ownerId';

  if (mode === 'create' && collectionName !== 'members' && payload[ownershipField] !== callerUid) {
    return {
      valid: false,
      status: 403,
      error: `${ownershipField} must match the authenticated caller UID.`,
    };
  }

  if (mode === 'update') {
    if (collectionName !== 'members' && ownershipField in payload && payload[ownershipField] !== callerUid) {
      return { valid: false, status: 403, error: `${ownershipField} is immutable.` };
    }
    if ('createdAt' in payload) {
      return { valid: false, status: 400, error: 'createdAt is immutable on updates.' };
    }
  }

  if (collectionName === 'workspaces') {
    const required = [
      'ownerId',
      'ownerEmail',
      'ownerName',
      'name',
    ];
    const allowed = [
      ...required,
      'ownerUid',
      'companyId',
      'storageProvider',
      'suspended',
      'plan',
      'licenseStatus',
      'baseSeats',
      'extraSeats',
      'licenseExpiresAt',
      'licenseGraceEndsAt',
      'activeEntitlementId',
      'activatedAt',
      'lastPaymentId',
      'dodoSubscriptionId',
      'activatedLicenseKey',
      'createdAt',
      'updatedAt',
    ];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if (mode === 'update' && ('ownerEmail' in payload || 'ownerUid' in payload)) {
      return { valid: false, status: 400, error: 'ownerEmail/ownerUid cannot be mutated via client workspace update.' };
    }
    if ('ownerEmail' in payload && !isStr(payload.ownerEmail, 3, 200)) {
      return { valid: false, status: 400, error: 'ownerEmail must be 3..200 characters.' };
    }
    if ('ownerName' in payload && !isStr(payload.ownerName, 1, 120)) {
      return { valid: false, status: 400, error: 'ownerName must be 1..120 characters.' };
    }
    if ('name' in payload && !isStr(payload.name, 1, 120)) {
      return { valid: false, status: 400, error: 'Workspace name must be 1..120 characters.' };
    }
    if ('companyId' in payload && !isValidFirestoreId(payload.companyId)) {
      return { valid: false, status: 400, error: 'companyId must be a valid identifier.' };
    }
    if ('storageProvider' in payload && !STORAGE_PROVIDERS.has(String(payload.storageProvider))) {
      return { valid: false, status: 400, error: 'Invalid storageProvider enum.' };
    }
    if ('suspended' in payload && typeof payload.suspended !== 'boolean') {
      return { valid: false, status: 400, error: 'suspended must be a boolean.' };
    }
    if (mode === 'update') {
      const protectedBillingFields = [
        'plan',
        'licenseStatus',
        'baseSeats',
        'extraSeats',
        'licenseExpiresAt',
        'licenseGraceEndsAt',
        'activeEntitlementId',
        'activatedAt',
        'lastPaymentId',
        'dodoSubscriptionId',
        'activatedLicenseKey',
      ];
      for (const field of protectedBillingFields) {
        if (field in payload) {
          return {
            valid: false,
            status: 403,
            error: `Billing field "${field}" cannot be modified from client REST endpoint.`,
          };
        }
      }
    }
    if ('plan' in payload && !WORKSPACE_PLANS.has(String(payload.plan))) {
      return { valid: false, status: 400, error: 'Invalid workspace plan.' };
    }
    if ('licenseStatus' in payload && !WORKSPACE_LICENSE_STATUSES.has(String(payload.licenseStatus))) {
      return { valid: false, status: 400, error: 'Invalid licenseStatus.' };
    }
    if ('baseSeats' in payload && !isNumInRange(payload.baseSeats, 0, 10000)) {
      return { valid: false, status: 400, error: 'baseSeats must be between 0 and 10000.' };
    }
    if ('extraSeats' in payload && !isNumInRange(payload.extraSeats, 0, 10000)) {
      return { valid: false, status: 400, error: 'extraSeats must be between 0 and 10000.' };
    }
    if (mode === 'create') {
      if (
        ('licenseStatus' in payload && payload.licenseStatus !== 'unactivated') ||
        ('plan' in payload && payload.plan !== 'unactivated') ||
        ('baseSeats' in payload && payload.baseSeats !== 0) ||
        ('extraSeats' in payload && payload.extraSeats !== 0) ||
        ('activatedAt' in payload && payload.activatedAt !== null) ||
        'lastPaymentId' in payload ||
        'dodoSubscriptionId' in payload ||
        'activatedLicenseKey' in payload
      ) {
        return {
          valid: false,
          status: 403,
          error: 'New workspaces must initialize in unactivated state with 0 seats.',
        };
      }
    }
    return { valid: true };
  }

  if (FORBIDDEN_BYOS_CRM_COLLECTIONS.has(collectionName)) {
    return {
      valid: false,
      status: 403,
      error: `Collection "${collectionName}" must be stored in your connected BYOS provider, never in Firestore.`,
    };
  }

  if (collectionName === 'inviteCodes') {
    const required = [
      'code',
      'email',
      'companyId',
      'systemRole',
      'status',
      'invitedByUid',
      'invitedByEmail',
      'expiresAt',
    ];
    const allowed = [...required, 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('code' in payload && !isStr(payload.code, 6, 32)) {
      return { valid: false, status: 400, error: 'Invite code must be 6..32 characters.' };
    }
    if ('email' in payload && !isStr(payload.email, 3, 200)) {
      return { valid: false, status: 400, error: 'Invite email must be 3..200 characters.' };
    }
    if ('companyId' in payload && !isValidFirestoreId(payload.companyId)) {
      return { valid: false, status: 400, error: 'companyId must be a valid identifier.' };
    }
    if ('systemRole' in payload && payload.systemRole !== 'company_staff') {
      return { valid: false, status: 400, error: 'systemRole must be company_staff.' };
    }
    if ('status' in payload && !INVITE_STATUSES.has(String(payload.status))) {
      return { valid: false, status: 400, error: 'Invalid invite status enum.' };
    }
    if ('invitedByEmail' in payload && !isStr(payload.invitedByEmail, 3, 200)) {
      return { valid: false, status: 400, error: 'invitedByEmail must be 3..200 characters.' };
    }
    return { valid: true };
  }

  if (collectionName === 'invite_directory') {
    const required = [
      'inviteDocId',
      'code',
      'workspaceId',
      'companyId',
      'email',
      'systemRole',
      'status',
      'invitedByUid',
      'invitedByEmail',
      'expiresAt',
    ];
    const allowed = [...required, 'acceptedByUid', 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('inviteDocId' in payload && !isValidFirestoreId(payload.inviteDocId)) {
      return { valid: false, status: 400, error: 'inviteDocId must be a valid identifier.' };
    }
    if ('code' in payload && (!isStr(payload.code, 6, 32) || !/^[A-Z0-9_-]+$/.test(payload.code))) {
      return { valid: false, status: 400, error: 'Invite code must match ^[A-Z0-9_-]{6,32}$.' };
    }
    if ('workspaceId' in payload && !isValidFirestoreId(payload.workspaceId)) {
      return { valid: false, status: 400, error: 'workspaceId must be a valid identifier.' };
    }
    if ('companyId' in payload && !isValidFirestoreId(payload.companyId)) {
      return { valid: false, status: 400, error: 'companyId must be a valid identifier.' };
    }
    if ('email' in payload && !isStr(payload.email, 3, 200)) {
      return { valid: false, status: 400, error: 'Invite email must be 3..200 characters.' };
    }
    if ('systemRole' in payload && payload.systemRole !== 'company_staff') {
      return { valid: false, status: 400, error: 'systemRole must be company_staff.' };
    }
    if ('status' in payload && !INVITE_STATUSES.has(String(payload.status))) {
      return { valid: false, status: 400, error: 'Invalid invite status enum.' };
    }
    if ('acceptedByUid' in payload && !isValidFirestoreId(payload.acceptedByUid)) {
      return { valid: false, status: 400, error: 'acceptedByUid must be a valid identifier.' };
    }
    return { valid: true };
  }

  if (collectionName === 'members') {
    const required = ['uid', 'email', 'displayName', 'workspaceId', 'companyId', 'role', 'status'];
    const allowed = [
      ...required,
      'inviteCode',
      'expiresAt',
      'revokedAt',
      'seatAccessState',
      'createdAt',
      'updatedAt',
    ];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('uid' in payload && !isValidFirestoreId(payload.uid)) {
      return { valid: false, status: 400, error: 'uid must be a valid identifier.' };
    }
    if ('email' in payload && !isStr(payload.email, 3, 200)) {
      return { valid: false, status: 400, error: 'email must be 3..200 characters.' };
    }
    if ('displayName' in payload && !isStr(payload.displayName, 1, 120)) {
      return { valid: false, status: 400, error: 'displayName must be 1..120 characters.' };
    }
    if ('workspaceId' in payload && !isValidFirestoreId(payload.workspaceId)) {
      return { valid: false, status: 400, error: 'workspaceId must be a valid identifier.' };
    }
    if ('companyId' in payload && !isValidFirestoreId(payload.companyId)) {
      return { valid: false, status: 400, error: 'companyId must be a valid identifier.' };
    }
    if ('role' in payload && !SYSTEM_TEAM_ROLES.has(String(payload.role))) {
      return { valid: false, status: 400, error: 'role must be company_admin or company_staff.' };
    }
    if (
      'status' in payload &&
      payload.status !== 'active' &&
      payload.status !== 'suspended' &&
      payload.status !== 'revoked'
    ) {
      return { valid: false, status: 400, error: 'status must be active, suspended, or revoked.' };
    }
    if (
      'seatAccessState' in payload &&
      payload.seatAccessState !== 'active' &&
      payload.seatAccessState !== 'seat_locked'
    ) {
      return { valid: false, status: 400, error: 'seatAccessState must be active or seat_locked.' };
    }
    if (
      'inviteCode' in payload &&
      (!isStr(payload.inviteCode, 6, 32) || !/^[A-Z0-9_-]+$/.test(payload.inviteCode))
    ) {
      return { valid: false, status: 400, error: 'inviteCode must match ^[A-Z0-9_-]{6,32}$.' };
    }
    return { valid: true };
  }

  if (collectionName === 'user_memberships') {
    const required = ['uid', 'workspaceId', 'companyId', 'workspaceName', 'role', 'status'];
    const allowed = [...required, 'inviteCode', 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('uid' in payload && !isValidFirestoreId(payload.uid)) {
      return { valid: false, status: 400, error: 'uid must be a valid identifier.' };
    }
    if ('workspaceId' in payload && !isValidFirestoreId(payload.workspaceId)) {
      return { valid: false, status: 400, error: 'workspaceId must be a valid identifier.' };
    }
    if ('companyId' in payload && !isValidFirestoreId(payload.companyId)) {
      return { valid: false, status: 400, error: 'companyId must be a valid identifier.' };
    }
    if ('workspaceName' in payload && !isStr(payload.workspaceName, 1, 120)) {
      return { valid: false, status: 400, error: 'workspaceName must be 1..120 characters.' };
    }
    if ('role' in payload && payload.role !== 'company_staff') {
      return {
        valid: false,
        status: 403,
        error: 'Forbidden: self-assigned membership pointer cannot escalate beyond company_staff.',
      };
    }
    if ('status' in payload && payload.status !== 'active' && payload.status !== 'suspended') {
      return { valid: false, status: 400, error: 'status must be active or suspended.' };
    }
    return { valid: true };
  }

  return { valid: false, status: 404, error: `Unsupported collection "${collectionName}".` };
}

export function toFirestoreValue(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) {
    return { nullValue: null };
  }
  if (typeof value === 'boolean') {
    return { booleanValue: value };
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (typeof value === 'string') {
    return { stringValue: value };
  }
  if (Array.isArray(value)) {
    return {
      arrayValue: {
        values: value.map((item) => toFirestoreValue(item)),
      },
    };
  }
  if (isPlainObject(value)) {
    const fields: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(value) };
}

export function toFirestoreDocumentFields(payload: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const nowIso = new Date().toISOString();
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'createdAt' || k === 'updatedAt') {
      fields[k] = { timestampValue: typeof v === 'string' && v ? v : nowIso };
    } else {
      fields[k] = toFirestoreValue(v);
    }
  }
  return fields;
}

export async function verifyFirebaseIdTokenViaIdentityToolkit(idToken: string): Promise<VerifiedCaller | null> {
  const { apiKey } = getFirebaseServerConfig();
  if (!idToken || !apiKey) return null;
  try {
    const resp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!resp.ok) return null;
    const json = (await resp.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        displayName?: string;
        emailVerified?: boolean;
        customAttributes?: string;
      }>;
    };
    const user = json.users?.[0];
    if (!user?.localId || !user.email) return null;
    let claims: Record<string, unknown> = {};
    if (typeof user.customAttributes === 'string' && user.customAttributes.trim()) {
      try {
        claims = JSON.parse(user.customAttributes) as Record<string, unknown>;
      } catch {
        claims = {};
      }
    }
    const claimRole =
      claims.role === 'master_admin' ||
      claims.role === 'admin_staff' ||
      claims.role === 'company_admin' ||
      claims.role === 'company_staff'
        ? claims.role
        : undefined;
    return {
      uid: user.localId,
      email: user.email,
      ...(typeof user.displayName === 'string' && user.displayName.trim()
        ? { displayName: user.displayName.trim() }
        : {}),
      emailVerified: Boolean(user.emailVerified),
      admin: claims.admin === true,
      role: claims.admin === true ? 'master_admin' : claimRole,
      companyId: typeof claims.companyId === 'string' ? claims.companyId : undefined,
      status: typeof claims.status === 'string' ? claims.status : undefined,
    };
  } catch {
    return null;
  }
}

export interface VerifyFirebaseTokenOptions {
  checkRevoked?: boolean;
  adminAuthOverride?: {
    verifyIdToken: (token: string, checkRevoked?: boolean) => Promise<Record<string, unknown>>;
  };
  allowIdentityToolkitFallbackWhenUnconfigured?: boolean;
}

const ADMIN_CREDENTIAL_ERROR_CODES = new Set([
  'app/no-app',
  'app/invalid-credential',
  'auth/insufficient-permission',
  'auth/internal-error',
]);

function mapDecodedClaimsToCaller(decoded: Record<string, unknown>): VerifiedCaller | null {
  const uid = typeof decoded.uid === 'string' && decoded.uid.trim() ? decoded.uid.trim() : '';
  const email = typeof decoded.email === 'string' && decoded.email.trim() ? decoded.email.trim() : '';
  if (!uid || !email) return null;
  const rawRole = decoded.role;
  const claimRole =
    rawRole === 'master_admin' ||
    rawRole === 'admin_staff' ||
    rawRole === 'company_admin' ||
    rawRole === 'company_staff'
      ? rawRole
      : undefined;
  return {
    uid,
    email,
    ...(typeof decoded.name === 'string' && decoded.name.trim()
      ? { displayName: decoded.name.trim() }
      : {}),
    emailVerified: Boolean(decoded.email_verified),
    admin: decoded.admin === true,
    role: decoded.admin === true ? 'master_admin' : claimRole,
    companyId: typeof decoded.companyId === 'string' ? decoded.companyId : undefined,
    status: typeof decoded.status === 'string' ? decoded.status : undefined,
  };
}

export async function verifyFirebaseIdTokenWithAdmin(
  idToken: string,
  options: VerifyFirebaseTokenOptions = {}
): Promise<VerifiedCaller | null> {
  if (!idToken || typeof idToken !== 'string') return null;
  const checkRevoked = Boolean(options.checkRevoked);
  const canTryAdmin = Boolean(options.adminAuthOverride) || hasFirebaseAdminCredentials();
  const allowFallback = options.allowIdentityToolkitFallbackWhenUnconfigured !== false;

  if (canTryAdmin) {
    try {
      const auth = options.adminAuthOverride ?? getFirebaseAdminAuth();
      const decoded = (await auth.verifyIdToken(idToken, checkRevoked)) as Record<string, unknown>;
      return mapDecodedClaimsToCaller(decoded);
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '') : '';
      // Token expiry, revocation, disabled user, or malformed token MUST fail closed.
      if (
        code === 'auth/id-token-revoked' ||
        code === 'auth/user-disabled' ||
        code === 'auth/id-token-expired' ||
        code === 'auth/argument-error' ||
        code === 'auth/invalid-id-token'
      ) {
        return null;
      }
      if (!ADMIN_CREDENTIAL_ERROR_CODES.has(code)) {
        return null;
      }
      // Fall through strictly on Admin credential initialization failures when fallback allowed
      if (!allowFallback || checkRevoked) {
        return null;
      }
    }
  }

  // Fallback ONLY for local environments lacking Admin SDK service account credentials
  if (allowFallback) {
    return verifyFirebaseIdTokenViaIdentityToolkit(idToken);
  }
  return null;
}

export async function verifyFirebaseIdTokenSmart(idToken: string): Promise<VerifiedCaller | null> {
  return verifyFirebaseIdTokenWithAdmin(idToken, { checkRevoked: false });
}

export async function verifyFirebaseIdTokenRevoked(idToken: string): Promise<VerifiedCaller | null> {
  return verifyFirebaseIdTokenWithAdmin(idToken, { checkRevoked: true });
}

async function defaultFirestoreTransport(
  req: FirestoreTransportRequest
): Promise<FirestoreTransportResponse> {
  const resp = await fetch(req.url, {
    method: req.method,
    headers: {
      Authorization: `Bearer ${req.idToken}`,
      'Content-Type': 'application/json',
    },
    body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
  });
  const text = await resp.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { ok: resp.ok, status: resp.status, data };
}

function isCallerMasterAdmin(caller: VerifiedCaller): boolean {
  return Boolean(caller.emailVerified && caller.admin === true);
}

function isCallerAdminStaff(caller: VerifiedCaller): boolean {
  return Boolean(caller.emailVerified && caller.role === 'admin_staff');
}

function isCallerPlatformOperator(caller: VerifiedCaller): boolean {
  return isCallerMasterAdmin(caller) || isCallerAdminStaff(caller);
}

function isCallerCompanyMember(caller: VerifiedCaller, workspaceId: string): boolean {
  if (isCallerAdminStaff(caller)) return false;
  if (workspaceId === caller.uid && caller.role !== 'company_staff') return true;
  if (workspaceId === caller.uid && !caller.companyId) return true;
  return Boolean(
    caller.companyId &&
      caller.companyId === workspaceId &&
      (caller.role === 'company_admin' || caller.role === 'company_staff')
  );
}

function isCallerCompanyAdmin(caller: VerifiedCaller, workspaceId: string): boolean {
  if (caller.role === 'company_staff' || caller.role === 'admin_staff') return false;
  if (workspaceId === caller.uid) return true;
  return Boolean(
    caller.companyId && caller.companyId === workspaceId && caller.role === 'company_admin'
  );
}

function extractStatusFromFirestoreDoc(data: unknown): string | undefined {
  if (!isPlainObject(data)) return undefined;
  const fields = data.fields;
  if (!isPlainObject(fields)) return undefined;
  const statusVal = fields.status;
  if (!isPlainObject(statusVal)) return undefined;
  return typeof statusVal.stringValue === 'string' ? statusVal.stringValue : undefined;
}

export function createFirestoreApiRouter(options: FirestoreRouterOptions = {}): express.Router {
  const router = express.Router();
  const firebaseConfig = getFirebaseServerConfig();
  const projectId = options.projectId || firebaseConfig.projectId || 'kestrel-unconfigured-project';
  const databaseId = options.databaseId || firebaseConfig.firestoreDatabaseId;
  const verifyToken = options.verifyToken || verifyFirebaseIdTokenSmart;
  const verifyTokenCritical = options.verifyTokenCritical || options.verifyToken || verifyFirebaseIdTokenRevoked;
  const transport = options.transport || defaultFirestoreTransport;
  const baseDocsUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;

  const requireVerifiedCaller = async (
    req: express.Request,
    res: express.Response,
    critical = false
  ): Promise<{ caller: VerifiedCaller; idToken: string } | null> => {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return null;
    }
    const idToken = match[1].trim();
    const caller = await (critical ? verifyTokenCritical(idToken) : verifyToken(idToken));
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return null;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Email verification is required for Firestore operations.' });
      return null;
    }
    if (caller.status && caller.status !== 'active' && !isCallerMasterAdmin(caller)) {
      res.status(403).json({ error: 'Account is suspended or inactive.' });
      return null;
    }
    return { caller, idToken };
  };

  const ensureWorkspaceActive = async (
    workspaceId: string,
    caller: VerifiedCaller,
    res: express.Response
  ): Promise<boolean> => {
    if (!options.isWorkspaceSuspended || isCallerPlatformOperator(caller)) {
      return true;
    }
    const suspended = await options.isWorkspaceSuspended(workspaceId);
    if (suspended) {
      res.status(403).json({ error: 'Forbidden: workspace is suspended by platform operations.' });
      return false;
    }
    return true;
  };

  const UNPAID_GENERAL_WORKSPACE_KEYS = new Set([
    'name',
    'storageProvider',
    'updatedAt',
  ]);

  const ensureWorkspacePassActiveForAccess = async (
    workspaceId: string,
    collection: string,
    caller: VerifiedCaller,
    idToken: string,
    res: express.Response,
    mode: 'read' | 'write'
  ): Promise<boolean> => {
    if (!PAID_CRM_COLLECTIONS.has(collection) || !options.isWorkspacePassActive) {
      return true;
    }
    if (isCallerMasterAdmin(caller)) {
      return true;
    }
    if (mode === 'read' && isCallerPlatformOperator(caller) && ADMIN_OVERSIGHT_COLLECTIONS.has(collection)) {
      return true;
    }
    if (mode === 'read' && READ_ONLY_UNPAID_CRM_COLLECTIONS.has(collection)) {
      return true;
    }
    const active = await options.isWorkspacePassActive(workspaceId, idToken);
    if (!active) {
      res.status(403).json({
        code: 'SUBSCRIPTION_REQUIRED',
        error:
          'Subscription required: purchase or renew a workspace pass in Pricing & Billing to access CRM records.',
      });
      return false;
    }
    return true;
  };

  // Master Admin & Admin Staff platform audit log oversight endpoint (reads master_audit_logs only)
  router.get('/admin/audit-logs', async (req, res) => {
    const auth = await requireVerifiedCaller(req, res, true);
    if (!auth) return;
    if (!isCallerPlatformOperator(auth.caller)) {
      res.status(403).json({
        error: 'Forbidden: cross-tenant audit oversight requires a verified platform operator role.',
      });
      return;
    }
    const result = await transport({
      url: `${baseDocsUrl}:runQuery`,
      method: 'POST',
      idToken: auth.idToken,
      body: {
        structuredQuery: {
          from: [{ collectionId: 'master_audit_logs' }],
          limit: 500,
        },
      },
    });
    res.status(result.status).json(result.data);
  });

  // Workspace root GET
  router.get('/workspaces/:workspaceId', async (req, res) => {
    const auth = await requireVerifiedCaller(req, res);
    if (!auth) return;
    const { workspaceId } = req.params;
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    if (!isCallerCompanyMember(auth.caller, workspaceId) && !isCallerPlatformOperator(auth.caller)) {
      res.status(403).json({ error: 'Forbidden: cross-tenant workspace access denied.' });
      return;
    }
    const result = await transport({
      url: `${baseDocsUrl}/workspaces/${encodeURIComponent(workspaceId)}`,
      method: 'GET',
      idToken: auth.idToken,
    });
    res.status(result.status).json(result.data);
  });

  // Workspace root CREATE / UPDATE / DELETE
  router.post('/workspaces/:workspaceId', async (req, res) => {
    const auth = await requireVerifiedCaller(req, res);
    if (!auth) return;
    const { workspaceId } = req.params;
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    if (workspaceId !== auth.caller.uid || auth.caller.role === 'company_staff') {
      res.status(403).json({ error: 'Forbidden: cannot create another user workspace.' });
      return;
    }
    const validation = validateEntityPayload('workspaces', req.body, auth.caller.uid, 'create');
    if (!validation.valid) {
      res.status(validation.status).json({ error: validation.error });
      return;
    }
    if (isPlainObject(req.body) && req.body.suspended === true) {
      res.status(403).json({ error: 'Forbidden: only master_admin may suspend workspaces.' });
      return;
    }
    const nowIso = new Date().toISOString();
    const result = await transport({
      url: `${baseDocsUrl}/workspaces?documentId=${encodeURIComponent(workspaceId)}`,
      method: 'POST',
      idToken: auth.idToken,
      body: {
        fields: toFirestoreDocumentFields({
          ...(req.body as Record<string, unknown>),
          createdAt: nowIso,
          updatedAt: nowIso,
        }),
      },
    });
    res.status(result.status === 200 ? 201 : result.status).json(result.data);
  });

  router.patch('/workspaces/:workspaceId', async (req, res) => {
    const auth = await requireVerifiedCaller(req, res);
    if (!auth) return;
    const { workspaceId } = req.params;
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    if (!isCallerCompanyMember(auth.caller, workspaceId) && !isCallerMasterAdmin(auth.caller)) {
      res.status(403).json({ error: 'Forbidden: cannot mutate another user workspace.' });
      return;
    }
    if (!(await ensureWorkspaceActive(workspaceId, auth.caller, res))) return;
    if (auth.caller.role === 'company_staff') {
      res.status(403).json({
        error: 'Forbidden: company_staff cannot modify primary workspace metadata or storage.',
      });
      return;
    }
    const validation = validateEntityPayload('workspaces', req.body, auth.caller.uid, 'update');
    if (!validation.valid) {
      res.status(validation.status).json({ error: validation.error });
      return;
    }
    const bodyObj = req.body as Record<string, unknown>;
    if ('suspended' in bodyObj && !isCallerMasterAdmin(auth.caller)) {
      res.status(403).json({ error: 'Forbidden: only master_admin may change workspace suspension.' });
      return;
    }
    if (options.isWorkspacePassActive && !isCallerMasterAdmin(auth.caller)) {
      const touchesPaidWorkspaceFields = Object.keys(bodyObj).some(
        (k) => !UNPAID_GENERAL_WORKSPACE_KEYS.has(k)
      );
      if (touchesPaidWorkspaceFields) {
        const active = await options.isWorkspacePassActive(workspaceId, auth.idToken);
        if (!active) {
          res.status(403).json({
            code: 'SUBSCRIPTION_REQUIRED',
            error:
              'Subscription required: purchase or renew a workspace pass in Pricing & Billing to modify paid workspace metadata.',
          });
          return;
        }
      }
    }
    const payload = { ...bodyObj, updatedAt: new Date().toISOString() };
    const maskParams = Object.keys(payload)
      .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
      .join('&');
    const result = await transport({
      url: `${baseDocsUrl}/workspaces/${encodeURIComponent(workspaceId)}?${maskParams}`,
      method: 'PATCH',
      idToken: auth.idToken,
      body: { fields: toFirestoreDocumentFields(payload) },
    });
    res.status(result.status).json(result.data);
  });

  router.delete('/workspaces/:workspaceId', async (req, res) => {
    const auth = await requireVerifiedCaller(req, res, true);
    if (!auth) return;
    const { workspaceId } = req.params;
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    if (!isCallerMasterAdmin(auth.caller)) {
      if (!isCallerCompanyAdmin(auth.caller, workspaceId)) {
        res.status(403).json({
          error: 'Forbidden: only the verified workspace owner may delete a workspace.',
        });
        return;
      }
      const wsGet = await transport({
        url: `${baseDocsUrl}/workspaces/${encodeURIComponent(workspaceId)}`,
        method: 'GET',
        idToken: auth.idToken,
      });
      if (!wsGet.ok || !isPlainObject(wsGet.data)) {
        res.status(wsGet.status === 404 ? 404 : 403).json({
          error: 'Forbidden: unable to verify workspace ownership.',
        });
        return;
      }
      const wsFields = isPlainObject((wsGet.data as Record<string, unknown>).fields)
        ? ((wsGet.data as Record<string, unknown>).fields as Record<string, unknown>)
        : {};
      const ownerIdVal = isPlainObject(wsFields.ownerId) ? wsFields.ownerId.stringValue : undefined;
      const ownerUidVal = isPlainObject(wsFields.ownerUid) ? wsFields.ownerUid.stringValue : undefined;
      const isVerifiedOwner =
        ownerIdVal === auth.caller.uid ||
        ownerUidVal === auth.caller.uid ||
        (!ownerIdVal && !ownerUidVal && workspaceId === auth.caller.uid);
      if (!isVerifiedOwner) {
        res.status(403).json({
          error: 'Forbidden: only the verified workspace owner or Master Admin may delete this workspace.',
        });
        return;
      }
    }
    if (!(await ensureWorkspaceActive(workspaceId, auth.caller, res))) return;
    const result = await transport({
      url: `${baseDocsUrl}/workspaces/${encodeURIComponent(workspaceId)}`,
      method: 'DELETE',
      idToken: auth.idToken,
    });
    res.status(result.status).json(result.data);
  });

  // Subcollection LIST
  router.get('/workspaces/:workspaceId/:collection', async (req, res) => {
    const auth = await requireVerifiedCaller(req, res);
    if (!auth) return;
    const { workspaceId, collection } = req.params;
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    if (FORBIDDEN_BYOS_CRM_COLLECTIONS.has(collection)) {
      res.status(403).json({
        code: 'BYOS_ONLY_COLLECTION',
        error: `Collection "${collection}" must be stored in your connected BYOS provider, never in Firestore.`,
      });
      return;
    }
    if (!SUPPORTED_COLLECTIONS.has(collection)) {
      res.status(404).json({ error: `Unknown collection "${collection}".` });
      return;
    }
    const isMember = isCallerCompanyMember(auth.caller, workspaceId);
    const isAllowedAdminRead =
      isCallerPlatformOperator(auth.caller) && ADMIN_OVERSIGHT_COLLECTIONS.has(collection);
    if (!isMember && !isAllowedAdminRead) {
      res.status(403).json({ error: 'Forbidden: cross-tenant collection access denied.' });
      return;
    }
    if (
      (collection === 'inviteCodes' ||
        collection === 'auditLogs' ||
        collection === 'payments' ||
        collection === 'webhooks' ||
        collection === 'webhookLogs') &&
      !isCallerCompanyAdmin(auth.caller, workspaceId) &&
      !isAllowedAdminRead
    ) {
      res.status(403).json({
        error: `Forbidden: only company_admin may view ${collection}.`,
      });
      return;
    }
    if (!(await ensureWorkspaceActive(workspaceId, auth.caller, res))) return;
    if (!(await ensureWorkspacePassActiveForAccess(workspaceId, collection, auth.caller, auth.idToken, res, 'read'))) {
      return;
    }
    const result = await transport({
      url: `${baseDocsUrl}/workspaces/${encodeURIComponent(workspaceId)}/${encodeURIComponent(collection)}`,
      method: 'GET',
      idToken: auth.idToken,
    });
    res.status(result.status).json(result.data);
  });

  // Subcollection GET single document
  router.get('/workspaces/:workspaceId/:collection/:docId', async (req, res) => {
    const auth = await requireVerifiedCaller(req, res);
    if (!auth) return;
    const { workspaceId, collection, docId } = req.params;
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(docId)) {
      res.status(400).json({ error: 'Invalid workspaceId or docId format.' });
      return;
    }
    if (FORBIDDEN_BYOS_CRM_COLLECTIONS.has(collection)) {
      res.status(403).json({
        code: 'BYOS_ONLY_COLLECTION',
        error: `Collection "${collection}" must be stored in your connected BYOS provider, never in Firestore.`,
      });
      return;
    }
    if (!SUPPORTED_COLLECTIONS.has(collection)) {
      res.status(404).json({ error: `Unknown collection "${collection}".` });
      return;
    }
    const isMember = isCallerCompanyMember(auth.caller, workspaceId);
    const isAllowedAdminRead =
      isCallerPlatformOperator(auth.caller) && ADMIN_OVERSIGHT_COLLECTIONS.has(collection);
    if (!isMember && !isAllowedAdminRead) {
      res.status(403).json({ error: 'Forbidden: cross-tenant document access denied.' });
      return;
    }
    if (
      (collection === 'inviteCodes' ||
        collection === 'auditLogs' ||
        collection === 'payments' ||
        collection === 'webhooks' ||
        collection === 'webhookLogs') &&
      !isCallerCompanyAdmin(auth.caller, workspaceId) &&
      !isAllowedAdminRead
    ) {
      res.status(403).json({
        error: `Forbidden: only company_admin may view ${collection}.`,
      });
      return;
    }
    if (!(await ensureWorkspaceActive(workspaceId, auth.caller, res))) return;
    if (!(await ensureWorkspacePassActiveForAccess(workspaceId, collection, auth.caller, auth.idToken, res, 'read'))) {
      return;
    }
    const result = await transport({
      url: `${baseDocsUrl}/workspaces/${encodeURIComponent(workspaceId)}/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`,
      method: 'GET',
      idToken: auth.idToken,
    });
    res.status(result.status).json(result.data);
  });

  // Subcollection CREATE
  router.post('/workspaces/:workspaceId/:collection/:docId', async (req, res) => {
    const auth = await requireVerifiedCaller(req, res);
    if (!auth) return;
    const { workspaceId, collection, docId } = req.params;
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(docId)) {
      res.status(400).json({ error: 'Invalid workspaceId or docId format.' });
      return;
    }
    if (FORBIDDEN_BYOS_CRM_COLLECTIONS.has(collection)) {
      res.status(403).json({
        code: 'BYOS_ONLY_COLLECTION',
        error: `Collection "${collection}" must be stored in your connected BYOS provider, never in Firestore.`,
      });
      return;
    }
    if (!SUPPORTED_COLLECTIONS.has(collection)) {
      res.status(404).json({ error: `Unknown collection "${collection}".` });
      return;
    }
    if (collection === 'payments') {
      res.status(403).json({ error: 'Payment records are server-written only.' });
      return;
    }
    if (!isCallerCompanyMember(auth.caller, workspaceId)) {
      res.status(403).json({ error: 'Forbidden: cross-tenant write denied.' });
      return;
    }
    if (
      (collection === 'teamMembers' ||
        collection === 'inviteCodes' ||
        collection === 'members' ||
        collection === 'webhooks' ||
        collection === 'webhookLogs') &&
      !isCallerCompanyAdmin(auth.caller, workspaceId)
    ) {
      res.status(403).json({
        error: `Forbidden: company_staff cannot manage ${collection}.`,
      });
      return;
    }
    if (!(await ensureWorkspaceActive(workspaceId, auth.caller, res))) return;
    if (!(await ensureWorkspacePassActiveForAccess(workspaceId, collection, auth.caller, auth.idToken, res, 'write'))) {
      return;
    }
    const validation = validateEntityPayload(collection, req.body, auth.caller.uid, 'create');
    if (!validation.valid) {
      res.status(validation.status).json({ error: validation.error });
      return;
    }
    const nowIso = new Date().toISOString();
    const rawBodyObj = req.body as Record<string, unknown>;
    const payload = {
      ...rawBodyObj,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const result = await transport({
      url: `${baseDocsUrl}/workspaces/${encodeURIComponent(workspaceId)}/${encodeURIComponent(collection)}?documentId=${encodeURIComponent(docId)}`,
      method: 'POST',
      idToken: auth.idToken,
      body: { fields: toFirestoreDocumentFields(payload) },
    });
    res.status(result.status === 200 ? 201 : result.status).json(result.data);
  });

  // Subcollection UPDATE (PATCH / PUT)
  const handleSubcollectionUpdate = async (req: express.Request, res: express.Response) => {
    const auth = await requireVerifiedCaller(req, res);
    if (!auth) return;
    const { workspaceId, collection, docId } = req.params;
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(docId)) {
      res.status(400).json({ error: 'Invalid workspaceId or docId format.' });
      return;
    }
    if (FORBIDDEN_BYOS_CRM_COLLECTIONS.has(collection)) {
      res.status(403).json({
        code: 'BYOS_ONLY_COLLECTION',
        error: `Collection "${collection}" must be stored in your connected BYOS provider, never in Firestore.`,
      });
      return;
    }
    if (!SUPPORTED_COLLECTIONS.has(collection)) {
      res.status(404).json({ error: `Unknown collection "${collection}".` });
      return;
    }
    if (collection === 'auditLogs' || collection === 'webhookLogs') {
      res.status(403).json({ error: `${collection} are append-only and immutable.` });
      return;
    }
    if (collection === 'payments') {
      res.status(403).json({ error: 'Payment records are read-only.' });
      return;
    }
    if (!isCallerCompanyMember(auth.caller, workspaceId)) {
      res.status(403).json({ error: 'Forbidden: cross-tenant write denied.' });
      return;
    }
    if (
      (collection === 'teamMembers' ||
        collection === 'inviteCodes' ||
        collection === 'members' ||
        collection === 'webhooks') &&
      !isCallerCompanyAdmin(auth.caller, workspaceId)
    ) {
      res.status(403).json({
        error: `Forbidden: company_staff cannot modify ${collection}.`,
      });
      return;
    }
    if (!(await ensureWorkspaceActive(workspaceId, auth.caller, res))) return;
    if (!(await ensureWorkspacePassActiveForAccess(workspaceId, collection, auth.caller, auth.idToken, res, 'write'))) {
      return;
    }

    let existingStatus: string | undefined;
    if (collection === 'deals' || collection === 'activities' || collection === 'quotes') {
      const existingResp = await transport({
        url: `${baseDocsUrl}/workspaces/${encodeURIComponent(workspaceId)}/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`,
        method: 'GET',
        idToken: auth.idToken,
      });
      if (existingResp.ok) {
        existingStatus = extractStatusFromFirestoreDoc(existingResp.data);
      }
    }

    const validation = validateEntityPayload(
      collection,
      req.body,
      auth.caller.uid,
      'update',
      existingStatus
    );
    if (!validation.valid) {
      res.status(validation.status).json({ error: validation.error });
      return;
    }
    const payload = { ...(req.body as Record<string, unknown>), updatedAt: new Date().toISOString() };
    const maskParams = Object.keys(payload)
      .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
      .join('&');
    const result = await transport({
      url: `${baseDocsUrl}/workspaces/${encodeURIComponent(workspaceId)}/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}?${maskParams}`,
      method: 'PATCH',
      idToken: auth.idToken,
      body: { fields: toFirestoreDocumentFields(payload) },
    });
    res.status(result.status).json(result.data);
  };

  router.patch('/workspaces/:workspaceId/:collection/:docId', handleSubcollectionUpdate);
  router.put('/workspaces/:workspaceId/:collection/:docId', handleSubcollectionUpdate);

  // Subcollection DELETE
  router.delete('/workspaces/:workspaceId/:collection/:docId', async (req, res) => {
    const isCriticalDelete = req.params.collection === 'members';
    const auth = await requireVerifiedCaller(req, res, isCriticalDelete);
    if (!auth) return;
    const { workspaceId, collection, docId } = req.params;
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(docId)) {
      res.status(400).json({ error: 'Invalid workspaceId or docId format.' });
      return;
    }
    if (FORBIDDEN_BYOS_CRM_COLLECTIONS.has(collection)) {
      res.status(403).json({
        code: 'BYOS_ONLY_COLLECTION',
        error: `Collection "${collection}" must be stored in your connected BYOS provider, never in Firestore.`,
      });
      return;
    }
    if (!SUPPORTED_COLLECTIONS.has(collection)) {
      res.status(404).json({ error: `Unknown collection "${collection}".` });
      return;
    }
    if (collection === 'auditLogs' || collection === 'webhookLogs') {
      res.status(403).json({ error: `${collection} are append-only and cannot be deleted.` });
      return;
    }
    if (collection === 'payments') {
      res.status(403).json({ error: 'Payment records cannot be deleted.' });
      return;
    }
    if (!isCallerCompanyMember(auth.caller, workspaceId)) {
      res.status(403).json({ error: 'Forbidden: cross-tenant delete denied.' });
      return;
    }
    if (
      (collection === 'teamMembers' ||
        collection === 'inviteCodes' ||
        collection === 'members' ||
        collection === 'webhooks') &&
      !isCallerCompanyAdmin(auth.caller, workspaceId)
    ) {
      res.status(403).json({
        error: `Forbidden: company_staff cannot remove ${collection}.`,
      });
      return;
    }
    if (!(await ensureWorkspaceActive(workspaceId, auth.caller, res))) return;
    if (!(await ensureWorkspacePassActiveForAccess(workspaceId, collection, auth.caller, auth.idToken, res, 'write'))) {
      return;
    }
    const result = await transport({
      url: `${baseDocsUrl}/workspaces/${encodeURIComponent(workspaceId)}/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`,
      method: 'DELETE',
      idToken: auth.idToken,
    });
    res.status(result.status).json(result.data);
  });

  return router;
}
