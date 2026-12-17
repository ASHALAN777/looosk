import express from 'express';
import { getFirebaseServerConfig } from './firebaseServerConfig.ts';
import { sanitizeAuditMetadata } from './sanitization.ts';
import { isValidIsoCurrencyCode } from '../utils/currency.ts';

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
  transport?: FirestoreTransport;
  projectId?: string;
  databaseId?: string;
  isWorkspaceSuspended?: (workspaceId: string) => Promise<boolean>;
  isWorkspacePassActive?: (workspaceId: string, idToken?: string) => Promise<boolean>;
}

const SUPPORTED_COLLECTIONS = new Set([
  'auditLogs',
  'payments',
  'companies',
  'contacts',
  'deals',
  'activities',
  'campaigns',
  'quotes',
  'automations',
  'bookingLinks',
  'inbound_lead_queue',
  'webhooks',
  'webhookLogs',
  'teamMembers',
  'inviteCodes',
  'members',
]);

const PAID_CRM_COLLECTIONS = new Set([
  'companies',
  'contacts',
  'deals',
  'activities',
  'campaigns',
  'quotes',
  'automations',
  'bookingLinks',
  'inbound_lead_queue',
  'webhooks',
  'webhookLogs',
]);

const READ_ONLY_UNPAID_CRM_COLLECTIONS = new Set([
  'companies',
  'contacts',
  'deals',
  'activities',
  'campaigns',
  'quotes',
  'automations',
  'bookingLinks',
  'inbound_lead_queue',
]);

const ADMIN_OVERSIGHT_COLLECTIONS = new Set([
  'auditLogs',
  'payments',
  'companies',
  'contacts',
  'deals',
  'activities',
  'quotes',
]);

const INTERFACE_MODES = new Set(['simple', 'complete']);
const COMPANY_SIZES = new Set(['1-10', '11-50', '51-200', '201-500', '500+']);
const ACCOUNT_TYPES = new Set(['Prospect', 'Customer', 'Partner', 'Former']);
const LIFECYCLE_STAGES = new Set(['Subscriber', 'Lead', 'MQL', 'SQL', 'Opportunity', 'Customer']);
const LEAD_STATUSES = new Set(['New', 'Attempted', 'Connected', 'Qualified', 'Unqualified']);
const LEAD_SOURCES = new Set([
  'Inbound Form',
  'Referral',
  'Outbound',
  'Organic Search',
  'Social',
  'Partner',
  'Event',
]);
const DEAL_STATUSES = new Set(['Open', 'Won', 'Lost']);
const PRIORITIES = new Set(['Low', 'Medium', 'High']);
const ACTIVITY_TYPES = new Set(['Task', 'Call', 'Email', 'Meeting', 'Note', 'SMS', 'WhatsApp']);
const ACTIVITY_STATUSES = new Set(['Open', 'Completed']);
const QUOTE_KINDS = new Set(['Quote', 'Invoice']);
const QUOTE_STATUSES = new Set(['Draft', 'Sent', 'Accepted', 'Paid', 'Overdue']);
const CAMPAIGN_KINDS = new Set([
  'Email Template',
  'Sequence',
  'Lead Form',
  'WhatsApp Template',
  'SMS Template',
]);
const CAMPAIGN_STATUSES = new Set(['Draft', 'Active', 'Paused']);
const AUTOMATION_TRIGGERS = new Set([
  'deal_stage_changed',
  'lead_form_submitted',
  'quote_paid',
  'quote_accepted',
  'deal_won',
  'contact_created',
]);
const AUTOMATION_ACTIONS = new Set([
  'create_task',
  'send_template',
  'bump_lead_score',
  'create_invoice',
  'mark_deal_won',
]);
const BOOKING_PROVIDERS = new Set(['calcom', 'google_calendar', 'calendly', 'custom']);
const TEAM_ROLES = new Set(['Owner', 'Manager', 'Sales Rep']);
const SYSTEM_TEAM_ROLES = new Set(['company_admin', 'company_staff']);
const STORAGE_PROVIDERS = new Set(['none', 'google-drive', 'onedrive', 'dropbox', 'local-folder']);
const STAFF_VISIBILITY_MODES = new Set(['all', 'assigned']);
const WORKSPACE_PLANS = new Set(['unactivated', 'starter', 'team', 'growth', 'enterprise', 'custom']);
const WORKSPACE_LICENSE_STATUSES = new Set([
  'unactivated',
  'active',
  'expired',
  'suspended',
  'refunded',
]);
const TEAM_SIZE_BANDS = new Set(['just-me', '2-5', '6-15', '15+']);
const INVITE_STATUSES = new Set(['pending', 'accepted', 'revoked']);
const AUDIT_ACTIONS = new Set([
  'USER_SIGNED_UP',
  'USER_LOGGED_IN',
  'WORKSPACE_CREATED',
  'DEAL_DELETED',
  'CONTACT_DELETED',
  'COMPANY_DELETED',
  'ACTIVITY_DELETED',
  'QUOTE_DELETED',
  'RECORD_RESTORED',
  'RECORD_PURGED',
  'CONTACTS_EXPORTED',
  'BACKUP_EXPORTED',
  'BACKUP_RESTORED',
  'BULK_CONTACTS_IMPORTED',
  'BULK_COMPANIES_IMPORTED',
  'CONTACTS_MERGED',
  'PLAN_REFUNDED',
  'TEAM_MEMBER_INVITED',
  'TEAM_MEMBER_REVOKED',
  'TEAM_MEMBER_REMOVED',
  'PASS_ACTIVATED',
  'PASS_OVERRIDDEN',
  'PASS_EXPIRED',
  'BYOS_UPDATED',
  'BYOK_UPDATED',
  'SETTINGS_UPDATED',
  'MASTER_PLAN_GRANTED',
  'MASTER_PLAN_EXTENDED',
  'MASTER_PLAN_SUSPENDED',
  'MASTER_ACCOUNT_SUSPENDED',
  'MASTER_ACCOUNT_REACTIVATED',
  'OWNERSHIP_TRANSFERRED',
]);
const AUDIT_ENTITIES = new Set([
  'account',
  'deal',
  'contact',
  'company',
  'activity',
  'quote',
  'workspace',
  'backup',
  'team',
  'billing',
  'settings',
]);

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

function validateExchangeRateSnapshotField(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (!isPlainObject(val)) {
    return 'exchangeRateSnapshot must be an object or null.';
  }
  const keys = Object.keys(val);
  const allowed = new Set(['rateToBase', 'baseCurrency', 'capturedAt']);
  if (keys.some((k) => !allowed.has(k))) {
    return 'exchangeRateSnapshot contains unexpected fields.';
  }
  if (!isNumInRange(val.rateToBase, 0.0000001, 100_000_000)) {
    return 'exchangeRateSnapshot.rateToBase must be a positive finite number.';
  }
  if (!isValidIsoCurrencyCode(val.baseCurrency)) {
    return 'exchangeRateSnapshot.baseCurrency must be an active ISO 4217 currency code.';
  }
  if (!isStr(val.capturedAt, 4, 40)) {
    return 'exchangeRateSnapshot.capturedAt must be 4..40 characters.';
  }
  return null;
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
      'industry',
      'currency',
      'monthlyGoal',
      'interfaceMode',
      'customStages',
      'pipelines',
      'customFields',
      'dashboardLayout',
      'seeded',
    ];
    const allowed = [
      ...required,
      'baseCurrency',
      'serviceCatalog',
      'savedViews',
      'fileLinks',
      'ownerUid',
      'companyId',
      'defaultCountryCode',
      'onboardingCompleted',
      'onboardingSetupCompleted',
      'teamSizeBand',
      'storageProvider',
      'storageConnected',
      'staffVisibilityMode',
      'aiEnabled',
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
    if ('industry' in payload && !isStr(payload.industry, 1, 80)) {
      return { valid: false, status: 400, error: 'industry must be 1..80 characters.' };
    }
    if ('currency' in payload && !isValidIsoCurrencyCode(payload.currency)) {
      return { valid: false, status: 400, error: 'Invalid ISO 4217 currency code.' };
    }
    if ('baseCurrency' in payload && !isValidIsoCurrencyCode(payload.baseCurrency)) {
      return { valid: false, status: 400, error: 'Invalid ISO 4217 baseCurrency code.' };
    }
    if ('monthlyGoal' in payload && !isNumInRange(payload.monthlyGoal, 0, 1_000_000_000)) {
      return { valid: false, status: 400, error: 'monthlyGoal must be between 0 and 1,000,000,000.' };
    }
    if ('interfaceMode' in payload && !INTERFACE_MODES.has(String(payload.interfaceMode))) {
      return { valid: false, status: 400, error: 'interfaceMode must be simple or complete.' };
    }
    if (
      'customStages' in payload &&
      (!Array.isArray(payload.customStages) || payload.customStages.length > 15)
    ) {
      return { valid: false, status: 400, error: 'customStages must be an array (max 15).' };
    }
    if ('pipelines' in payload && (!Array.isArray(payload.pipelines) || payload.pipelines.length > 8)) {
      return { valid: false, status: 400, error: 'pipelines must be an array (max 8).' };
    }
    if (
      'customFields' in payload &&
      (!Array.isArray(payload.customFields) ||
        payload.customFields.length > 25 ||
        payload.customFields.some(
          (f) =>
            !isPlainObject(f) ||
            !isStr(f.label, 1, 80) ||
            !new Set(['contact', 'company', 'deal']).has(String(f.entity)) ||
            !new Set(['text', 'number', 'currency', 'date', 'select', 'email', 'phone']).has(
              String(f.type)
            )
        ))
    ) {
      return { valid: false, status: 400, error: 'customFields must be a valid array (max 25).' };
    }
    if (
      'serviceCatalog' in payload &&
      (!Array.isArray(payload.serviceCatalog) ||
        payload.serviceCatalog.length > 50 ||
        payload.serviceCatalog.some(
          (item) =>
            !isPlainObject(item) ||
            !isStr(item.description, 1, 160) ||
            !isNumInRange(item.unitPrice, 0, 1_000_000_000)
        ))
    ) {
      return { valid: false, status: 400, error: 'serviceCatalog must be a valid array (max 50).' };
    }
    if (
      'savedViews' in payload &&
      (!Array.isArray(payload.savedViews) ||
        payload.savedViews.length > 30 ||
        payload.savedViews.some(
          (v) =>
            !isPlainObject(v) ||
            !isStr(v.name, 1, 60) ||
            !new Set(['contacts', 'companies', 'deals']).has(String(v.entity))
        ))
    ) {
      return { valid: false, status: 400, error: 'savedViews must be a valid array (max 30).' };
    }
    if (
      'fileLinks' in payload &&
      (!Array.isArray(payload.fileLinks) ||
        payload.fileLinks.length > 100 ||
        payload.fileLinks.some(
          (fl) =>
            !isPlainObject(fl) ||
            !isStr(fl.name, 1, 240) ||
            !new Set(['google-drive', 'onedrive', 'dropbox', 'local-folder', 'demo-vault']).has(
              String(fl.provider)
            )
        ))
    ) {
      return { valid: false, status: 400, error: 'fileLinks must be a valid array (max 100).' };
    }
    if (
      'dashboardLayout' in payload &&
      (!Array.isArray(payload.dashboardLayout) || payload.dashboardLayout.length > 10)
    ) {
      return { valid: false, status: 400, error: 'dashboardLayout must be an array (max 10).' };
    }
    if ('seeded' in payload && typeof payload.seeded !== 'boolean') {
      return { valid: false, status: 400, error: 'seeded must be a boolean.' };
    }
    if ('companyId' in payload && !isValidFirestoreId(payload.companyId)) {
      return { valid: false, status: 400, error: 'companyId must be a valid identifier.' };
    }
    if ('defaultCountryCode' in payload && !isStr(payload.defaultCountryCode, 1, 8)) {
      return { valid: false, status: 400, error: 'defaultCountryCode must be 1..8 characters.' };
    }
    if ('onboardingCompleted' in payload && typeof payload.onboardingCompleted !== 'boolean') {
      return { valid: false, status: 400, error: 'onboardingCompleted must be a boolean.' };
    }
    if (
      'onboardingSetupCompleted' in payload &&
      typeof payload.onboardingSetupCompleted !== 'boolean'
    ) {
      return { valid: false, status: 400, error: 'onboardingSetupCompleted must be a boolean.' };
    }
    if ('teamSizeBand' in payload && !TEAM_SIZE_BANDS.has(String(payload.teamSizeBand))) {
      return { valid: false, status: 400, error: 'Invalid teamSizeBand enum.' };
    }
    if ('storageProvider' in payload && !STORAGE_PROVIDERS.has(String(payload.storageProvider))) {
      return { valid: false, status: 400, error: 'Invalid storageProvider enum.' };
    }
    if ('storageConnected' in payload && typeof payload.storageConnected !== 'boolean') {
      return { valid: false, status: 400, error: 'storageConnected must be a boolean.' };
    }
    if (
      'staffVisibilityMode' in payload &&
      !STAFF_VISIBILITY_MODES.has(String(payload.staffVisibilityMode))
    ) {
      return { valid: false, status: 400, error: 'Invalid staffVisibilityMode enum.' };
    }
    if ('aiEnabled' in payload && typeof payload.aiEnabled !== 'boolean') {
      return { valid: false, status: 400, error: 'aiEnabled must be a boolean.' };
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

  if (collectionName === 'auditLogs') {
    if (mode === 'update') {
      return { valid: false, status: 403, error: 'Audit logs are append-only and immutable.' };
    }
    const required = [
      'ownerId',
      'actorEmail',
      'actorName',
      'action',
      'entityType',
      'entityId',
      'entityName',
      'metadata',
    ];
    const allowed = [...required, 'createdAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if (!isStr(payload.actorEmail, 3, 200)) {
      return { valid: false, status: 400, error: 'actorEmail must be 3..200 characters.' };
    }
    if (!isStr(payload.actorName, 1, 120)) {
      return { valid: false, status: 400, error: 'actorName must be 1..120 characters.' };
    }
    if (!AUDIT_ACTIONS.has(String(payload.action))) {
      return { valid: false, status: 400, error: 'Invalid audit log action.' };
    }
    if (!AUDIT_ENTITIES.has(String(payload.entityType))) {
      return { valid: false, status: 400, error: 'Invalid audit log entityType.' };
    }
    if (!isStr(payload.entityId, 0, 128) || !isStr(payload.entityName, 0, 200)) {
      return { valid: false, status: 400, error: 'entityId / entityName exceeds maxLength.' };
    }
    if (!isPlainObject(payload.metadata) || Object.keys(payload.metadata).length > 20) {
      return { valid: false, status: 400, error: 'metadata must be an object with at most 20 keys.' };
    }
    return { valid: true };
  }

  if (collectionName === 'companies') {
    const required = [
      'ownerId',
      'ownerName',
      'name',
      'domain',
      'industry',
      'size',
      'annualRevenue',
      'phone',
      'city',
      'country',
      'accountType',
      'notes',
      'customValues',
    ];
    const allowed = [...required, 'deletedAt', 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('ownerName' in payload && !isStr(payload.ownerName, 1, 120)) {
      return { valid: false, status: 400, error: 'ownerName must be 1..120 characters.' };
    }
    if ('name' in payload && !isStr(payload.name, 1, 160)) {
      return { valid: false, status: 400, error: 'Company name must be 1..160 characters.' };
    }
    if ('domain' in payload && !isStr(payload.domain, 0, 160)) {
      return { valid: false, status: 400, error: 'domain exceeds 160 characters.' };
    }
    if ('industry' in payload && !isStr(payload.industry, 1, 80)) {
      return { valid: false, status: 400, error: 'industry must be 1..80 characters.' };
    }
    if ('size' in payload && !COMPANY_SIZES.has(String(payload.size))) {
      return { valid: false, status: 400, error: 'Invalid company size enum.' };
    }
    if ('annualRevenue' in payload && !isNumInRange(payload.annualRevenue, 0, 10_000_000_000)) {
      return { valid: false, status: 400, error: 'annualRevenue out of range (0..10B).' };
    }
    if ('phone' in payload && !isStr(payload.phone, 0, 40)) {
      return { valid: false, status: 400, error: 'phone exceeds 40 characters.' };
    }
    if ('city' in payload && !isStr(payload.city, 0, 80)) {
      return { valid: false, status: 400, error: 'city exceeds 80 characters.' };
    }
    if ('country' in payload && !isStr(payload.country, 0, 80)) {
      return { valid: false, status: 400, error: 'country exceeds 80 characters.' };
    }
    if ('accountType' in payload && !ACCOUNT_TYPES.has(String(payload.accountType))) {
      return { valid: false, status: 400, error: 'Invalid accountType enum.' };
    }
    if ('notes' in payload && !isStr(payload.notes, 0, 2000)) {
      return { valid: false, status: 400, error: 'notes exceeds 2000 characters.' };
    }
    if (
      'customValues' in payload &&
      (!isPlainObject(payload.customValues) || Object.keys(payload.customValues).length > 25)
    ) {
      return { valid: false, status: 400, error: 'customValues map must have <= 25 entries.' };
    }
    if ('deletedAt' in payload && payload.deletedAt !== null && !isStr(payload.deletedAt, 0, 40)) {
      return { valid: false, status: 400, error: 'deletedAt must be null or <= 40 characters.' };
    }
    return { valid: true };
  }

  if (collectionName === 'contacts') {
    const required = [
      'ownerId',
      'ownerName',
      'firstName',
      'lastName',
      'email',
      'phone',
      'jobTitle',
      'companyId',
      'companyName',
      'lifecycleStage',
      'leadStatus',
      'leadScore',
      'source',
      'tags',
      'notes',
      'lastContactedAt',
      'customValues',
    ];
    const allowed = [...required, 'deletedAt', 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('ownerName' in payload && !isStr(payload.ownerName, 1, 120)) {
      return { valid: false, status: 400, error: 'ownerName must be 1..120 characters.' };
    }
    if ('firstName' in payload && !isStr(payload.firstName, 1, 80)) {
      return { valid: false, status: 400, error: 'firstName must be 1..80 characters.' };
    }
    if ('lastName' in payload && !isStr(payload.lastName, 1, 80)) {
      return { valid: false, status: 400, error: 'lastName must be 1..80 characters.' };
    }
    if ('email' in payload && !isStr(payload.email, 3, 200)) {
      return { valid: false, status: 400, error: 'email must be 3..200 characters.' };
    }
    if ('phone' in payload && !isStr(payload.phone, 0, 40)) {
      return { valid: false, status: 400, error: 'phone exceeds 40 characters.' };
    }
    if ('jobTitle' in payload && !isStr(payload.jobTitle, 0, 120)) {
      return { valid: false, status: 400, error: 'jobTitle exceeds 120 characters.' };
    }
    if ('companyId' in payload && !isStr(payload.companyId, 0, 128)) {
      return { valid: false, status: 400, error: 'companyId exceeds 128 characters.' };
    }
    if ('companyName' in payload && !isStr(payload.companyName, 0, 160)) {
      return { valid: false, status: 400, error: 'companyName exceeds 160 characters.' };
    }
    if ('lifecycleStage' in payload && !LIFECYCLE_STAGES.has(String(payload.lifecycleStage))) {
      return { valid: false, status: 400, error: 'Invalid lifecycleStage enum.' };
    }
    if ('leadStatus' in payload && !LEAD_STATUSES.has(String(payload.leadStatus))) {
      return { valid: false, status: 400, error: 'Invalid leadStatus enum.' };
    }
    if ('leadScore' in payload && !isNumInRange(payload.leadScore, 0, 100)) {
      return { valid: false, status: 400, error: 'leadScore must be between 0 and 100.' };
    }
    if ('source' in payload && !LEAD_SOURCES.has(String(payload.source))) {
      return { valid: false, status: 400, error: 'Invalid source enum.' };
    }
    if ('tags' in payload) {
      if (!Array.isArray(payload.tags) || payload.tags.length > 10) {
        return { valid: false, status: 400, error: 'tags must be an array (max 10).' };
      }
      if (payload.tags.some((t) => !isStr(t, 1, 40))) {
        return { valid: false, status: 400, error: 'Each tag must be 1..40 characters.' };
      }
    }
    if ('notes' in payload && !isStr(payload.notes, 0, 2000)) {
      return { valid: false, status: 400, error: 'notes exceeds 2000 characters.' };
    }
    if ('lastContactedAt' in payload && !isStr(payload.lastContactedAt, 0, 40)) {
      return { valid: false, status: 400, error: 'lastContactedAt exceeds 40 characters.' };
    }
    if (
      'customValues' in payload &&
      (!isPlainObject(payload.customValues) || Object.keys(payload.customValues).length > 25)
    ) {
      return { valid: false, status: 400, error: 'customValues map must have <= 25 entries.' };
    }
    if ('deletedAt' in payload && payload.deletedAt !== null && !isStr(payload.deletedAt, 0, 40)) {
      return { valid: false, status: 400, error: 'deletedAt must be null or <= 40 characters.' };
    }
    return { valid: true };
  }

  if (collectionName === 'deals') {
    const isTrashOnlyUpdate =
      mode === 'update' &&
      'deletedAt' in payload &&
      Object.keys(payload).every((k) => k === 'deletedAt' || k === 'updatedAt');
    if (mode === 'update' && existingStatus && existingStatus !== 'Open' && !isTrashOnlyUpdate) {
      return {
        valid: false,
        status: 403,
        error: `Closed deal (${existingStatus}) cannot be modified per firestore.rules.`,
      };
    }
    const required = [
      'ownerId',
      'ownerName',
      'pipelineId',
      'title',
      'companyId',
      'companyName',
      'contactId',
      'contactName',
      'value',
      'stage',
      'probability',
      'status',
      'priority',
      'expectedCloseDate',
      'source',
      'lostReason',
      'notes',
      'customValues',
    ];
    const allowed = [
      ...required,
      'currencyCode',
      'exchangeRateSnapshot',
      'deletedAt',
      'createdAt',
      'updatedAt',
    ];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('ownerName' in payload && !isStr(payload.ownerName, 1, 120)) {
      return { valid: false, status: 400, error: 'ownerName must be 1..120 characters.' };
    }
    if ('title' in payload && !isStr(payload.title, 1, 160)) {
      return { valid: false, status: 400, error: 'Deal title must be 1..160 characters.' };
    }
    if ('pipelineId' in payload && !isStr(payload.pipelineId, 1, 128)) {
      return { valid: false, status: 400, error: 'pipelineId must be 1..128 characters.' };
    }
    if ('value' in payload && !isNumInRange(payload.value, 0, 1_000_000_000)) {
      return { valid: false, status: 400, error: 'Deal value must be between 0 and 1,000,000,000.' };
    }
    if (
      'currencyCode' in payload &&
      payload.currencyCode !== null &&
      !isValidIsoCurrencyCode(payload.currencyCode)
    ) {
      return { valid: false, status: 400, error: 'Invalid Deal currencyCode (ISO 4217 required).' };
    }
    if ('exchangeRateSnapshot' in payload) {
      const fxErr = validateExchangeRateSnapshotField(payload.exchangeRateSnapshot);
      if (fxErr) return { valid: false, status: 400, error: fxErr };
    }
    if ('stage' in payload && !isStr(payload.stage, 1, 80)) {
      return { valid: false, status: 400, error: 'stage must be 1..80 characters.' };
    }
    if ('probability' in payload && !isNumInRange(payload.probability, 0, 100)) {
      return { valid: false, status: 400, error: 'probability must be between 0 and 100.' };
    }
    if ('status' in payload && !DEAL_STATUSES.has(String(payload.status))) {
      return { valid: false, status: 400, error: 'Invalid deal status enum.' };
    }
    if ('priority' in payload && !PRIORITIES.has(String(payload.priority))) {
      return { valid: false, status: 400, error: 'Invalid deal priority enum.' };
    }
    if ('expectedCloseDate' in payload && !isStr(payload.expectedCloseDate, 4, 20)) {
      return { valid: false, status: 400, error: 'expectedCloseDate must be 4..20 characters.' };
    }
    if ('source' in payload && !LEAD_SOURCES.has(String(payload.source))) {
      return { valid: false, status: 400, error: 'Invalid deal source enum.' };
    }
    if ('lostReason' in payload && !isStr(payload.lostReason, 0, 240)) {
      return { valid: false, status: 400, error: 'lostReason exceeds 240 characters.' };
    }
    if ('notes' in payload && !isStr(payload.notes, 0, 2000)) {
      return { valid: false, status: 400, error: 'notes exceeds 2000 characters.' };
    }
    if (
      'customValues' in payload &&
      (!isPlainObject(payload.customValues) || Object.keys(payload.customValues).length > 25)
    ) {
      return { valid: false, status: 400, error: 'customValues map must have <= 25 entries.' };
    }
    if ('deletedAt' in payload && payload.deletedAt !== null && !isStr(payload.deletedAt, 0, 40)) {
      return { valid: false, status: 400, error: 'deletedAt must be null or <= 40 characters.' };
    }
    return { valid: true };
  }

  if (collectionName === 'activities') {
    const isTrashOnlyUpdate =
      mode === 'update' &&
      'deletedAt' in payload &&
      Object.keys(payload).every((k) => k === 'deletedAt' || k === 'updatedAt');
    if (mode === 'update' && existingStatus && existingStatus !== 'Open' && !isTrashOnlyUpdate) {
      return {
        valid: false,
        status: 403,
        error: 'Completed activities cannot be modified per firestore.rules.',
      };
    }
    const required = [
      'ownerId',
      'ownerName',
      'type',
      'subject',
      'body',
      'status',
      'priority',
      'dueDate',
      'outcome',
      'contactId',
      'contactName',
      'companyId',
      'companyName',
      'dealId',
      'dealTitle',
    ];
    const allowed = [...required, 'deletedAt', 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('type' in payload && !ACTIVITY_TYPES.has(String(payload.type))) {
      return { valid: false, status: 400, error: 'Invalid activity type enum.' };
    }
    if ('subject' in payload && !isStr(payload.subject, 1, 180)) {
      return { valid: false, status: 400, error: 'subject must be 1..180 characters.' };
    }
    if ('body' in payload && !isStr(payload.body, 0, 3000)) {
      return { valid: false, status: 400, error: 'body exceeds 3000 characters.' };
    }
    if ('status' in payload && !ACTIVITY_STATUSES.has(String(payload.status))) {
      return { valid: false, status: 400, error: 'Invalid activity status enum.' };
    }
    if ('priority' in payload && !PRIORITIES.has(String(payload.priority))) {
      return { valid: false, status: 400, error: 'Invalid priority enum.' };
    }
    if ('dueDate' in payload && !isStr(payload.dueDate, 4, 20)) {
      return { valid: false, status: 400, error: 'dueDate must be 4..20 characters.' };
    }
    if ('outcome' in payload && !isStr(payload.outcome, 0, 160)) {
      return { valid: false, status: 400, error: 'outcome exceeds 160 characters.' };
    }
    if ('deletedAt' in payload && payload.deletedAt !== null && !isStr(payload.deletedAt, 0, 40)) {
      return { valid: false, status: 400, error: 'deletedAt must be null or <= 40 characters.' };
    }
    return { valid: true };
  }

  if (collectionName === 'quotes') {
    const isTrashOnlyUpdate =
      mode === 'update' &&
      'deletedAt' in payload &&
      Object.keys(payload).every((k) => k === 'deletedAt' || k === 'updatedAt');
    if (mode === 'update' && existingStatus === 'Paid' && !isTrashOnlyUpdate) {
      return {
        valid: false,
        status: 403,
        error: 'Paid invoices/quotes are locked and cannot be modified.',
      };
    }
    const required = [
      'ownerId',
      'ownerName',
      'number',
      'kind',
      'title',
      'dealId',
      'dealTitle',
      'companyId',
      'companyName',
      'contactId',
      'contactName',
      'status',
      'issueDate',
      'dueDate',
      'taxRate',
      'discount',
      'items',
      'total',
      'notes',
    ];
    const allowed = [
      ...required,
      'currencyCode',
      'exchangeRateSnapshot',
      'deletedAt',
      'createdAt',
      'updatedAt',
    ];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('number' in payload && !isStr(payload.number, 1, 40)) {
      return { valid: false, status: 400, error: 'Quote number must be 1..40 characters.' };
    }
    if ('kind' in payload && !QUOTE_KINDS.has(String(payload.kind))) {
      return { valid: false, status: 400, error: 'Invalid quote kind enum.' };
    }
    if ('title' in payload && !isStr(payload.title, 1, 160)) {
      return { valid: false, status: 400, error: 'Quote title must be 1..160 characters.' };
    }
    if ('status' in payload && !QUOTE_STATUSES.has(String(payload.status))) {
      return { valid: false, status: 400, error: 'Invalid quote status enum.' };
    }
    if ('taxRate' in payload && !isNumInRange(payload.taxRate, 0, 100)) {
      return { valid: false, status: 400, error: 'taxRate must be between 0 and 100.' };
    }
    if ('discount' in payload && !isNumInRange(payload.discount, 0, 1_000_000_000)) {
      return { valid: false, status: 400, error: 'discount must be between 0 and 1,000,000,000.' };
    }
    if ('total' in payload && !isNumInRange(payload.total, 0, 1_000_000_000)) {
      return { valid: false, status: 400, error: 'total must be between 0 and 1,000,000,000.' };
    }
    if (
      'currencyCode' in payload &&
      payload.currencyCode !== null &&
      !isValidIsoCurrencyCode(payload.currencyCode)
    ) {
      return { valid: false, status: 400, error: 'Invalid Quote currencyCode (ISO 4217 required).' };
    }
    if ('exchangeRateSnapshot' in payload) {
      const fxErr = validateExchangeRateSnapshotField(payload.exchangeRateSnapshot);
      if (fxErr) return { valid: false, status: 400, error: fxErr };
    }
    if ('items' in payload && (!Array.isArray(payload.items) || payload.items.length > 25)) {
      return { valid: false, status: 400, error: 'items must be an array (max 25).' };
    }
    if ('deletedAt' in payload && payload.deletedAt !== null && !isStr(payload.deletedAt, 0, 40)) {
      return { valid: false, status: 400, error: 'deletedAt must be null or <= 40 characters.' };
    }
    return { valid: true };
  }

  if (collectionName === 'campaigns') {
    const required = [
      'ownerId',
      'ownerName',
      'kind',
      'name',
      'subject',
      'body',
      'status',
      'sentCount',
      'replyCount',
      'conversionCount',
      'mappedCustomFieldIds',
    ];
    const allowed = [...required, 'formConfig', 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('kind' in payload && !CAMPAIGN_KINDS.has(String(payload.kind))) {
      return { valid: false, status: 400, error: 'Invalid campaign kind enum.' };
    }
    if ('status' in payload && !CAMPAIGN_STATUSES.has(String(payload.status))) {
      return { valid: false, status: 400, error: 'Invalid campaign status enum.' };
    }
    return { valid: true };
  }

  if (collectionName === 'automations') {
    const required = [
      'ownerId',
      'name',
      'enabled',
      'trigger',
      'triggerValue',
      'actionType',
      'actionParam',
      'runCount',
    ];
    const allowed = [...required, 'lastRunAt', 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('trigger' in payload && !AUTOMATION_TRIGGERS.has(String(payload.trigger))) {
      return { valid: false, status: 400, error: 'Invalid automation trigger enum.' };
    }
    if ('actionType' in payload && !AUTOMATION_ACTIONS.has(String(payload.actionType))) {
      return { valid: false, status: 400, error: 'Invalid automation actionType enum.' };
    }
    return { valid: true };
  }

  if (collectionName === 'bookingLinks') {
    const required = [
      'ownerId',
      'slug',
      'title',
      'durationMinutes',
      'locationOrUrl',
      'availableDays',
      'startHour',
      'endHour',
      'active',
      'bookingsCount',
      'customFieldIds',
    ];
    const allowed = [...required, 'provider', 'externalUrl', 'ownerName', 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('durationMinutes' in payload && !isNumInRange(payload.durationMinutes, 5, 480)) {
      return { valid: false, status: 400, error: 'durationMinutes must be between 5 and 480.' };
    }
    if ('provider' in payload && !BOOKING_PROVIDERS.has(String(payload.provider))) {
      return { valid: false, status: 400, error: 'Invalid booking provider enum.' };
    }
    return { valid: true };
  }

  if (collectionName === 'webhooks') {
    const required = ['ownerId', 'name', 'url', 'enabled', 'events'];
    const allowed = [...required, 'signingSecret', 'lastStatus', 'lastTriggeredAt', 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('url' in payload && (!isStr(payload.url, 8, 500) || !String(payload.url).startsWith('https://'))) {
      return { valid: false, status: 400, error: 'Webhook URL must use HTTPS (https://).' };
    }
    return { valid: true };
  }

  if (collectionName === 'webhookLogs') {
    const required = [
      'webhookId',
      'webhookName',
      'event',
      'url',
      'statusCode',
      'ok',
      'latencyMs',
      'responsePreview',
    ];
    const allowed = [...required, 'createdAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    return { valid: true };
  }

  if (collectionName === 'inbound_lead_queue') {
    const required = ['workspaceId', 'formId', 'fullName', 'email', 'status'];
    const allowed = [
      ...required,
      'formName',
      'phone',
      'companyName',
      'message',
      'fields',
      'createdAt',
      'updatedAt',
    ];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    return { valid: true };
  }

  if (collectionName === 'teamMembers') {
    const required = ['ownerId', 'name', 'email', 'role', 'monthlyQuota', 'active'];
    const allowed = [...required, 'systemRole', 'companyId', 'createdAt', 'updatedAt'];
    const keyErr = checkAllowedAndRequiredKeys(payload, required, allowed, mode);
    if (keyErr) return { valid: false, status: 400, error: keyErr };
    if ('role' in payload && !TEAM_ROLES.has(String(payload.role))) {
      return { valid: false, status: 400, error: 'Invalid team member role enum.' };
    }
    if ('systemRole' in payload && !SYSTEM_TEAM_ROLES.has(String(payload.systemRole))) {
      return { valid: false, status: 400, error: 'Invalid systemRole enum (must be company_admin or company_staff).' };
    }
    if ('companyId' in payload && !isValidFirestoreId(payload.companyId)) {
      return { valid: false, status: 400, error: 'companyId must be a valid identifier.' };
    }
    if ('monthlyQuota' in payload && !isNumInRange(payload.monthlyQuota, 0, 100_000_000)) {
      return { valid: false, status: 400, error: 'monthlyQuota out of bounds.' };
    }
    return { valid: true };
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
  const verifyToken = options.verifyToken || verifyFirebaseIdTokenViaIdentityToolkit;
  const transport = options.transport || defaultFirestoreTransport;
  const baseDocsUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;

  const requireVerifiedCaller = async (
    req: express.Request,
    res: express.Response
  ): Promise<{ caller: VerifiedCaller; idToken: string } | null> => {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return null;
    }
    const idToken = match[1].trim();
    const caller = await verifyToken(idToken);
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
    'industry',
    'currency',
    'baseCurrency',
    'monthlyGoal',
    'interfaceMode',
    'onboardingCompleted',
    'defaultCountryCode',
    'seeded',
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

  // Master Admin & Admin Staff collection-group audit log oversight endpoint
  router.get('/admin/audit-logs', async (req, res) => {
    const auth = await requireVerifiedCaller(req, res);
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
          from: [{ collectionId: 'auditLogs', allDescendants: true }],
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
    if (auth.caller.role === 'company_staff') {
      const staffAllowedWsKeys = new Set([
        'interfaceMode',
        'onboardingCompleted',
        'savedViews',
        'fileLinks',
        'updatedAt',
      ]);
      const restrictedKeys = Object.keys(bodyObj).filter((k) => !staffAllowedWsKeys.has(k));
      if (restrictedKeys.length > 0) {
        res.status(403).json({
          error: 'Forbidden: company_staff cannot modify primary workspace settings or storage.',
        });
        return;
      }
    }
    if (options.isWorkspacePassActive && !isCallerMasterAdmin(auth.caller)) {
      const isInitialOnboarding =
        bodyObj.onboardingSetupCompleted === true &&
        Object.keys(bodyObj).every((k) =>
          ['name', 'storageProvider', 'storageConnected', 'onboardingSetupCompleted', 'seeded', 'updatedAt'].includes(k)
        );
      const isClearingSeededFileLinksOnly =
        Array.isArray(bodyObj.fileLinks) &&
        bodyObj.fileLinks.length === 0 &&
        Object.keys(bodyObj).every((k) => ['fileLinks', 'seeded', 'updatedAt'].includes(k));
      const touchesPaidWorkspaceFields = Object.keys(bodyObj).some(
        (k) => !UNPAID_GENERAL_WORKSPACE_KEYS.has(k)
      );
      if (touchesPaidWorkspaceFields && !isInitialOnboarding && !isClearingSeededFileLinksOnly) {
        const active = await options.isWorkspacePassActive(workspaceId, auth.idToken);
        if (!active) {
          res.status(403).json({
            code: 'SUBSCRIPTION_REQUIRED',
            error:
              'Subscription required: purchase or renew a workspace pass in Pricing & Billing to modify workspace storage, stages, custom fields, or files.',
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
    const auth = await requireVerifiedCaller(req, res);
    if (!auth) return;
    const { workspaceId } = req.params;
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    if (!isCallerCompanyAdmin(auth.caller, workspaceId) && !isCallerMasterAdmin(auth.caller)) {
      res.status(403).json({
        error: 'Forbidden: only company_admin may delete a workspace.',
      });
      return;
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
      ...(collection === 'auditLogs'
        ? {
            metadata: sanitizeAuditMetadata(
              rawBodyObj.metadata as Record<string, unknown> | undefined
            ),
          }
        : {}),
      createdAt: nowIso,
      ...(collection === 'auditLogs' || collection === 'webhookLogs' ? {} : { updatedAt: nowIso }),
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
    const auth = await requireVerifiedCaller(req, res);
    if (!auth) return;
    const { workspaceId, collection, docId } = req.params;
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(docId)) {
      res.status(400).json({ error: 'Invalid workspaceId or docId format.' });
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
