import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  User,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  updateProfile,
} from 'firebase/auth';
import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  waitForPendingWrites,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  BillingTierId,
  ExtraSeatBillingCycle,
  WorkspaceBillingSummary,
  coerceDateOrNull,
  computeWorkspaceBillingSummary,
  getPlanDisplayName,
  normalizeLegacyOrTierPlan,
} from '../lib/billingPlans';
import { IndustryBlueprint } from '../lib/blueprints';
import { setClientAuthContext } from '../lib/authHeaders';
import { clearByokApiKey } from '../lib/byokKeyMemory';
import { canOperateMasterConsole, isMasterAdminSession } from '../lib/adminConfig';
import {
  OperationType,
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  isFirebaseConfigured,
  microsoftProvider,
} from '../lib/firebase';
import {
  bindGoogleAuthToFirebaseUser,
  clearInMemoryGoogleToken,
} from '../lib/googleWorkspaceAuth';
import {
  clearCachedWorkspace,
  loadCachedWorkspace,
  markWorkspaceSynced,
} from '../lib/indexedDbStore';
import { getDemoVaultInitialLinks } from '../lib/demoVault';
import {
  UserAccessContext,
  canAccessAssignedRecord,
  canDeleteWorkspace,
  canManageBilling,
  canManageStorageConnections,
  canManageTeam,
  canViewAuditLogs,
  extractAccessContextFromTokenResult,
  filterRecordsForStaffVisibility,
} from '../lib/rbac';
import { sanitizeAuditMetadata, sanitizeExternalText } from '../lib/sanitization';
import {
  SEEDED_CRM_SUBCOLLECTIONS,
  isDemoVaultFileLink,
  isSeededRecord,
} from '../lib/seededCleanup';
import {
  AutoSyncController,
  StorageConnectOptions,
  StorageProvider,
  attachUnsavedChangesGuard,
  createAutoSyncController,
  createStorageProvider,
} from '../lib/storageProviders';
import {
  buildPublicFormDocPayload,
  detectBookingProvider,
  detectStaleDeals,
  sanitizeLeadFormConfig,
  validateExternalBookingUrl,
} from '../lib/formConfig';
import {
  ACCOUNT_TYPES,
  ACTIVITY_TYPES,
  AccountType,
  Activity,
  AuditLogAction,
  AuditLogEntry,
  AuditLogEntityType,
  AutomationRule,
  BookingLink,
  BookingProvider,
  CAMPAIGN_KINDS,
  CAMPAIGN_STATUSES,
  COMPANY_SIZES,
  CURRENCIES,
  Campaign,
  Company,
  Contact,
  CrmFileLink,
  CurrencyCode,
  CustomFieldDefinition,
  DEFAULT_CUSTOM_FIELDS,
  DEFAULT_DASHBOARD_LAYOUT,
  DEFAULT_PIPELINES,
  DEFAULT_PIPELINE_STAGES,
  DEFAULT_SERVICE_CATALOG,
  DashboardWidgetId,
  Deal,
  DealStage,
  EmailProviderId,
  FIELD_LIMITS,
  InboundLeadQueueItem,
  InterfaceMode,
  LEAD_SOURCES,
  LEAD_STATUSES,
  LIFECYCLE_STAGES,
  LifecycleStage,
  OutboundWebhookConfig,
  PRIORITIES,
  PaymentRecord,
  PipelineDefinition,
  PipelineStageConfig,
  PlatformOperatorRole,
  QUOTE_STATUSES,
  Quote,
  QuoteLineItem,
  QuoteStatus,
  SavedCustomView,
  ServiceCatalogItem,
  StaffInvite,
  StaleDealItem,
  StorageProviderId,
  SyncStatus,
  TEAM_ROLES,
  TeamMember,
  WEBHOOK_EVENT_TYPES,
  WebhookDeliveryLog,
  WebhookEventType,
  Workspace,
  WorkspaceBackupSnapshot,
  WorkspaceMember,
} from '../types/crm';
import {
  clampString,
  computeQuoteTotal,
  generateRecordId,
  getStageProbability,
  getStageStatus,
  offsetDaysISO,
  todayISO,
} from '../utils/formatters';
import {
  getBaselineRateToBase,
  isValidIsoCurrencyCode,
  normalizeCurrencyCode,
  roundCurrencyAmount,
  roundFxRate,
} from '../utils/currency';
import { isExpiredTrashRecord, isRecordTrashed } from '../utils/trash';
import { buildInitialSeedData } from '../lib/seedData';

export { computeQuoteTotal };

function validateClientWebhookUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Webhook URL cannot be empty.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Webhook URL is not a valid URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Webhook URL must use HTTPS (https://).');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL cannot include embedded credentials.');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    !host.includes('.') ||
    /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host)
  ) {
    throw new Error('Webhook URL must target a public HTTPS domain.');
  }
  return parsed.toString().slice(0, 500);
}

function formatAuthError(err: unknown, providerLabel?: string): string {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code) : '';
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Incorrect email or password. Please double-check and try again.';
    case 'auth/email-already-in-use':
      return 'An account already exists with this email. Try signing in or resetting your password.';
    case 'auth/weak-password':
      return 'Password must be at least 6 characters (8+ with uppercase, lowercase, and a number recommended).';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/too-many-requests':
      return 'Too many attempts detected. Please wait a few minutes before trying again.';
    case 'auth/popup-closed-by-user':
      return `${providerLabel || 'Sign-in'} popup was closed before completing.`;
    case 'auth/popup-blocked':
      return 'Sign-in popup was blocked by the browser. Please allow popups for this site.';
    case 'auth/cancelled-popup-request':
      return 'Another sign-in popup is already open. Complete or close it and try again.';
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists with this email using a different sign-in provider. Sign in with your original method first.';
    case 'auth/operation-not-allowed':
    case 'auth/configuration-not-found':
      return providerLabel
        ? `${providerLabel} sign-in is not yet enabled in Firebase Console (Authentication → Sign-in method).`
        : 'Email/Password sign-in is not yet enabled in Firebase Console (Authentication → Sign-in method).';
    case 'auth/network-request-failed':
      return 'Network error contacting authentication service. Check your connection and retry.';
    default:
      return err instanceof Error ? err.message : 'Authentication request failed.';
  }
}

function isTransientOfflineError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code) : '';
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    code === 'unavailable' ||
    /client is offline|unavailable|network-request-failed|timed out/i.test(msg)
  );
}

function toDate(val: unknown): Date {
  if (val instanceof Timestamp) return val.toDate();
  if (
    val &&
    typeof val === 'object' &&
    'toDate' in val &&
    typeof (val as { toDate: () => Date }).toDate === 'function'
  ) {
    return (val as { toDate: () => Date }).toDate();
  }
  return new Date();
}

function sanitizeCustomValues(
  input: Record<string, string> | undefined | null
): Record<string, string> {
  if (!input || typeof input !== 'object') return {};
  const entries = Object.entries(input).slice(0, 25);
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    const cleanKey = clampString(sanitizeExternalText(String(k), 64), 64);
    if (!cleanKey) continue;
    out[cleanKey] = clampString(sanitizeExternalText(String(v ?? ''), 300), 300);
  }
  return out;
}

function sanitizeStages(
  stages: PipelineStageConfig[] | undefined | null
): PipelineStageConfig[] {
  if (!Array.isArray(stages) || stages.length === 0) return DEFAULT_PIPELINE_STAGES;
  return stages.slice(0, 15).map((s, idx) => ({
    id: clampString(s.id || `stg_${idx + 1}`, 64) || `stg_${idx + 1}`,
    stage: clampString(s.stage || `Stage ${idx + 1}`, 80) || `Stage ${idx + 1}`,
    defaultProbability: Math.max(
      0,
      Math.min(100, Math.round(Number(s.defaultProbability) || 0))
    ),
    kind: s.kind === 'won' || s.kind === 'lost' ? s.kind : 'open',
  }));
}

function sanitizePipelines(
  pipelines: PipelineDefinition[] | undefined | null,
  fallbackPrimaryStages?: PipelineStageConfig[]
): PipelineDefinition[] {
  if (!Array.isArray(pipelines) || pipelines.length === 0) {
    if (fallbackPrimaryStages && fallbackPrimaryStages.length > 0) {
      return [
        { id: 'pipe_sales', name: 'New Sales', stages: sanitizeStages(fallbackPrimaryStages) },
        DEFAULT_PIPELINES[1],
      ];
    }
    return DEFAULT_PIPELINES;
  }
  return pipelines.slice(0, 8).map((p, idx) => ({
    id: clampString(p.id || `pipe_${idx + 1}`, 64) || `pipe_${idx + 1}`,
    name: clampString(p.name || `Pipeline ${idx + 1}`, 80) || `Pipeline ${idx + 1}`,
    stages: sanitizeStages(p.stages),
  }));
}

function sanitizeCustomFields(
  fields: CustomFieldDefinition[] | undefined | null
): CustomFieldDefinition[] {
  if (!Array.isArray(fields)) return DEFAULT_CUSTOM_FIELDS;
  return fields.slice(0, 25).map((f, idx) => ({
    id: clampString(f.id || `cf_${idx + 1}`, 64) || `cf_${idx + 1}`,
    entity: f.entity === 'company' || f.entity === 'deal' ? f.entity : 'contact',
    label: clampString(f.label || `Field ${idx + 1}`, 80) || `Field ${idx + 1}`,
    type:
      f.type === 'number' ||
      f.type === 'currency' ||
      f.type === 'date' ||
      f.type === 'select' ||
      f.type === 'email' ||
      f.type === 'phone'
        ? f.type
        : 'text',
    options: Array.isArray(f.options)
      ? f.options.map((o) => clampString(String(o), 60)).filter(Boolean).slice(0, 20)
      : [],
  }));
}

function sanitizeServiceCatalog(
  items: ServiceCatalogItem[] | undefined | null
): ServiceCatalogItem[] {
  if (!Array.isArray(items)) return DEFAULT_SERVICE_CATALOG;
  return items.slice(0, 50).map((item, idx) => ({
    id: clampString(item.id || `cat_${idx + 1}`, 64) || `cat_${idx + 1}`,
    description: clampString(item.description || `Service ${idx + 1}`, 180) || `Service ${idx + 1}`,
    unitPrice: Math.max(0, Math.min(1000000000, Number(item.unitPrice) || 0)),
    defaultTaxRate: Math.max(0, Math.min(100, Number(item.defaultTaxRate) || 0)),
    sku: clampString(item.sku || '', 60),
  }));
}

function sanitizeSavedViews(
  views: SavedCustomView[] | undefined | null
): SavedCustomView[] {
  if (!Array.isArray(views)) return [];
  return views.slice(0, 30).map((view, idx) => ({
    id: clampString(view.id || `view_${idx + 1}`, 64) || `view_${idx + 1}`,
    entity: view.entity === 'companies' || view.entity === 'deals' ? view.entity : 'contacts',
    name: clampString(view.name || `View ${idx + 1}`, 80) || `View ${idx + 1}`,
    searchQuery: clampString(view.searchQuery || '', 120),
    stageFilter: clampString(view.stageFilter || 'ALL', 80) || 'ALL',
    tagFilter: view.tagFilter ? clampString(view.tagFilter, 40) : '',
    sortBy: view.sortBy ? clampString(view.sortBy, 40) : '',
    sortDir: view.sortDir === 'desc' ? 'desc' : 'asc',
    pinned: Boolean(view.pinned),
  }));
}

function sanitizeFileLinks(
  links: CrmFileLink[] | undefined | null
): CrmFileLink[] {
  if (!Array.isArray(links)) return [];
  return links.slice(0, 100).map((link, idx) => ({
    id: clampString(link.id || `file_${idx + 1}`, 64) || `file_${idx + 1}`,
    name: clampString(link.name || 'Untitled file', 180) || 'Untitled file',
    mimeType: clampString(link.mimeType || 'application/octet-stream', 120) || 'application/octet-stream',
    sizeBytes: Math.max(0, Math.min(1000000000, Math.round(Number(link.sizeBytes) || 0))),
    provider:
      link.provider === 'onedrive' ||
      link.provider === 'dropbox' ||
      link.provider === 'local-folder' ||
      link.provider === 'demo-vault'
        ? link.provider
        : 'google-drive',
    externalId: clampString(link.externalId || '', 240),
    uploadedAt: clampString(link.uploadedAt || new Date().toISOString(), 40) || new Date().toISOString(),
    linkedEntityType:
      link.linkedEntityType === 'contact' ||
      link.linkedEntityType === 'company' ||
      link.linkedEntityType === 'deal'
        ? link.linkedEntityType
        : 'workspace',
    linkedEntityId: clampString(link.linkedEntityId || '', 128),
    linkedEntityName: clampString(link.linkedEntityName || '', 160),
  }));
}

function sanitizeDeletedAt(val: unknown): string | null {
  return typeof val === 'string' && val.trim() ? clampString(val.trim(), 40) : null;
}

const DEMO_DASHBOARD_LAYOUT_KEY = 'kestrel_demo_dashboard_layout';

function sanitizeDashboardLayout(
  layout: DashboardWidgetId[] | undefined | null
): DashboardWidgetId[] {
  const allowed: DashboardWidgetId[] = [
    'kpis',
    'funnel',
    'actions',
    'lifecycle',
    'sources',
    'recentDeals',
    'recentActivity',
  ];
  if (!Array.isArray(layout)) return DEFAULT_DASHBOARD_LAYOUT;
  const filtered = layout.filter((id): id is DashboardWidgetId => allowed.includes(id));
  return filtered.length > 0 ? Array.from(new Set(filtered)) : DEFAULT_DASHBOARD_LAYOUT;
}

function loadDemoDashboardLayout(): DashboardWidgetId[] {
  if (typeof window === 'undefined') return DEFAULT_DASHBOARD_LAYOUT;
  try {
    const raw = window.sessionStorage.getItem(DEMO_DASHBOARD_LAYOUT_KEY);
    if (!raw) return DEFAULT_DASHBOARD_LAYOUT;
    return sanitizeDashboardLayout(JSON.parse(raw));
  } catch {
    return DEFAULT_DASHBOARD_LAYOUT;
  }
}

function sanitizeQuoteItems(
  items: QuoteLineItem[] | undefined | null,
  currencyCode: CurrencyCode = 'USD'
): QuoteLineItem[] {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 25).map((item, idx) => ({
    id: clampString(item.id || `qi_${idx + 1}`, 64) || `qi_${idx + 1}`,
    description: clampString(item.description || 'Line item', 180) || 'Line item',
    quantity: Math.max(1, Math.min(100000, Math.round(Number(item.quantity) || 1))),
    unitPrice: roundCurrencyAmount(
      Math.max(0, Math.min(100000000, Number(item.unitPrice) || 0)),
      currencyCode
    ),
  }));
}

function sanitizeExchangeRateSnapshot(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const rate = Number(obj.rateToBase);
  if (!Number.isFinite(rate) || rate <= 0 || rate > 100_000_000) return undefined;
  const baseCurrency = normalizeCurrencyCode(obj.baseCurrency, 'USD');
  const capturedAt =
    typeof obj.capturedAt === 'string' && obj.capturedAt.trim().length >= 4
      ? clampString(obj.capturedAt.trim(), 40)
      : new Date().toISOString();
  return {
    rateToBase: roundFxRate(rate),
    baseCurrency,
    capturedAt,
  };
}

export const PENDING_INVITE_STORAGE_KEY = 'kestrel_pending_invite_code';
export const PENDING_PLATFORM_INVITE_STORAGE_KEY = 'kestrel_pending_platform_invite_code';

export function normalizeInviteCode(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toUpperCase();
  return /^[A-Z0-9_-]{6,32}$/.test(trimmed) ? trimmed : '';
}

function readInitialPendingInviteCode(): string {
  if (typeof window === 'undefined') return '';
  try {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = normalizeInviteCode(params.get('invite'));
    if (fromUrl) {
      window.sessionStorage.setItem(PENDING_INVITE_STORAGE_KEY, fromUrl);
      return fromUrl;
    }
    return normalizeInviteCode(window.sessionStorage.getItem(PENDING_INVITE_STORAGE_KEY));
  } catch {
    return '';
  }
}

function readInitialPendingPlatformInviteCode(): string {
  if (typeof window === 'undefined') return '';
  try {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = normalizeInviteCode(params.get('platformInvite'));
    if (fromUrl) {
      window.sessionStorage.setItem(PENDING_PLATFORM_INVITE_STORAGE_KEY, fromUrl);
      return fromUrl;
    }
    return normalizeInviteCode(window.sessionStorage.getItem(PENDING_PLATFORM_INVITE_STORAGE_KEY));
  } catch {
    return '';
  }
}

function clearStoredPendingInviteCode(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(PENDING_INVITE_STORAGE_KEY);
    const url = new URL(window.location.href);
    if (url.searchParams.has('invite')) {
      url.searchParams.delete('invite');
      const nextSearch = url.searchParams.toString();
      window.history.replaceState(
        null,
        '',
        `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`
      );
    }
  } catch {
    // ignore storage/history errors
  }
}

function clearStoredPendingPlatformInviteCode(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(PENDING_PLATFORM_INVITE_STORAGE_KEY);
    const url = new URL(window.location.href);
    if (url.searchParams.has('platformInvite')) {
      url.searchParams.delete('platformInvite');
      const nextSearch = url.searchParams.toString();
      window.history.replaceState(
        null,
        '',
        `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`
      );
    }
  } catch {
    // ignore storage/history errors
  }
}

export interface CrmActions {
  signInWithGoogle: () => Promise<boolean>;
  signInWithMicrosoft: () => Promise<boolean>;
  signInWithEmail: (email: string, password: string) => Promise<{ needsVerification: boolean }>;
  signUpWithEmail: (
    fullName: string,
    email: string,
    password: string,
    inviteCode?: string
  ) => Promise<{ needsVerification: boolean }>;
  setPendingInviteCode: (code: string) => void;
  setPendingPlatformInviteCode: (code: string) => void;
  redeemInviteCode: (code: string) => Promise<boolean>;
  clearInviteFeedback: () => void;
  sendPasswordReset: (email: string) => Promise<void>;
  resendVerificationEmail: () => Promise<void>;
  refreshAuthUser: () => Promise<boolean>;
  signOut: () => Promise<void>;
  updateWorkspace: (
    patch: Partial<
      Pick<
        Workspace,
        | 'name'
        | 'industry'
        | 'currency'
        | 'baseCurrency'
        | 'monthlyGoal'
        | 'interfaceMode'
        | 'customStages'
        | 'pipelines'
        | 'customFields'
        | 'serviceCatalog'
        | 'savedViews'
        | 'fileLinks'
        | 'dashboardLayout'
        | 'defaultCountryCode'
        | 'onboardingCompleted'
        | 'onboardingSetupCompleted'
        | 'teamSizeBand'
        | 'storageProvider'
        | 'staffVisibilityMode'
      >
    >
  ) => Promise<void>;
  setInterfaceMode: (mode: InterfaceMode) => Promise<void>;
  updateCustomStages: (stages: PipelineStageConfig[], pipelineId?: string) => Promise<void>;
  updatePipelines: (pipelines: PipelineDefinition[]) => Promise<void>;
  updateCustomFields: (fields: CustomFieldDefinition[]) => Promise<void>;
  updateServiceCatalog: (items: ServiceCatalogItem[]) => Promise<void>;
  updateSavedViews: (views: SavedCustomView[]) => Promise<void>;
  updateFileLinks: (links: CrmFileLink[]) => Promise<void>;
  updateDashboardLayout: (layout: DashboardWidgetId[]) => Promise<void>;
  applyIndustryBlueprint: (blueprint: IndustryBlueprint) => Promise<void>;
  createCompany: (
    input: Omit<Company, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  updateCompany: (
    id: string,
    patch: Partial<Omit<Company, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>
  ) => Promise<void>;
  deleteCompany: (id: string) => Promise<void>;
  createContact: (
    input: Omit<Contact, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  updateContact: (
    id: string,
    patch: Partial<Omit<Contact, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>
  ) => Promise<void>;
  deleteContact: (id: string) => Promise<void>;
  mergeDuplicateContacts: (primaryId: string, duplicateId: string) => Promise<void>;
  importContactsBulk: (
    rows: Array<Omit<Contact, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>
  ) => Promise<number>;
  importCompaniesBulk: (
    rows: Array<Omit<Company, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>
  ) => Promise<number>;
  loadMoreCollection: (target: 'companies' | 'contacts' | 'deals' | 'activities' | 'quotes' | 'auditLogs') => void;
  createDeal: (
    input: Omit<Deal, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  updateDeal: (
    id: string,
    patch: Partial<Omit<Deal, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>
  ) => Promise<void>;
  moveDealStage: (id: string, stage: DealStage, lostReason?: string) => Promise<void>;
  cloneDeal: (deal: Deal) => Promise<string>;
  sendDealToOnboarding: (deal: Deal) => Promise<string>;
  deleteDeal: (id: string) => Promise<void>;
  createActivity: (
    input: Omit<Activity, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  completeActivity: (id: string, outcome: string) => Promise<void>;
  updateActivity: (
    id: string,
    patch: Partial<Omit<Activity, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>
  ) => Promise<void>;
  deleteActivity: (id: string) => Promise<void>;
  restoreRecord: (
    entityType: 'contact' | 'company' | 'deal' | 'activity' | 'quote',
    id: string
  ) => Promise<void>;
  permanentlyDeleteRecord: (
    entityType: 'contact' | 'company' | 'deal' | 'activity' | 'quote',
    id: string
  ) => Promise<void>;
  emptyTrash: () => Promise<void>;
  bulkUpdateContacts: (
    ids: string[],
    patch: { lifecycleStage?: LifecycleStage; ownerName?: string; addTag?: string }
  ) => Promise<void>;
  bulkUpdateCompanies: (
    ids: string[],
    patch: { accountType?: AccountType; ownerName?: string }
  ) => Promise<void>;
  bulkUpdateDeals: (
    ids: string[],
    patch: { stage?: DealStage; ownerName?: string }
  ) => Promise<void>;
  bulkMoveToTrash: (
    entityType: 'contact' | 'company' | 'deal',
    ids: string[]
  ) => Promise<void>;
  createCampaign: (
    input: Omit<Campaign, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  updateCampaign: (
    id: string,
    patch: Partial<Omit<Campaign, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>
  ) => Promise<void>;
  deleteCampaign: (id: string) => Promise<void>;
  sendTemplateToContact: (
    campaign: Campaign,
    contact: Contact,
    renderedSubject: string,
    renderedBody: string
  ) => Promise<void>;
  submitLeadForm: (
    campaign: Campaign,
    form: {
      firstName: string;
      lastName: string;
      email: string;
      companyName: string;
      phone: string;
      notes: string;
      customValues?: Record<string, string>;
    }
  ) => Promise<{ contactId: string; dealId: string }>;
  createQuote: (
    input: Omit<Quote, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  updateQuote: (
    id: string,
    patch: Partial<Omit<Quote, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>
  ) => Promise<void>;
  updateQuoteStatus: (id: string, status: QuoteStatus) => Promise<void>;
  convertQuoteToInvoice: (id: string) => Promise<void>;
  deleteQuote: (id: string) => Promise<void>;
  createAutomation: (
    input: Omit<AutomationRule, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  toggleAutomation: (id: string) => Promise<void>;
  runAutomationTest: (id: string) => Promise<void>;
  deleteAutomation: (id: string) => Promise<void>;
  saveOutboundWebhook: (input: {
    id?: string;
    name: string;
    url: string;
    enabled: boolean;
    events: WebhookEventType[];
    signingSecret?: string;
  }) => Promise<string>;
  deleteOutboundWebhook: (id: string) => Promise<void>;
  testOutboundWebhook: (id: string) => Promise<WebhookDeliveryLog>;
  runStaleDealSweep: () => Promise<number>;
  createBookingLink: (
    input: Omit<BookingLink, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  updateBookingLink: (
    id: string,
    patch: Partial<Omit<BookingLink, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>>
  ) => Promise<void>;
  deleteBookingLink: (id: string) => Promise<void>;
  bookMeetingSlot: (
    link: BookingLink,
    booking: {
      firstName: string;
      lastName: string;
      email: string;
      companyName: string;
      phone: string;
      date: string;
      slotTime: string;
      notes: string;
      customValues?: Record<string, string>;
    }
  ) => Promise<{ contactId: string; dealId: string }>;
  createTeamMember: (
    input: Omit<TeamMember, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  updateTeamMember: (
    id: string,
    patch: Partial<Omit<TeamMember, 'id' | 'ownerId' | 'createdAt' | 'updatedAt'>>
  ) => Promise<void>;
  deleteTeamMember: (id: string) => Promise<void>;
  createStaffInvite: (email: string) => Promise<StaffInvite>;
  revokeStaffInvite: (id: string) => Promise<void>;
  recordAuditLog: (params: {
    action: AuditLogAction;
    entityType: AuditLogEntityType;
    entityId: string;
    entityName: string;
    metadata?: Record<string, string | number | boolean>;
  }) => Promise<void>;
  exportWorkspaceBackup: () => WorkspaceBackupSnapshot;
  restoreWorkspaceBackup: (rawSnapshot: unknown) => Promise<{
    companies: number;
    contacts: number;
    deals: number;
    activities: number;
    quotes: number;
  }>;
  setStorageProvider: (id: StorageProviderId) => void;
  connectStorageProvider: (id: StorageProviderId, options?: StorageConnectOptions) => Promise<void>;
  disconnectStorageProvider: (id: StorageProviderId) => Promise<void>;
  setEmailProvider: (id: EmailProviderId) => void;
  startDodoCheckout: (params: {
    tier?: BillingTierId;
    addonType?: 'plan' | 'extra_seats';
    extraSeats?: number;
    extraSeatPackCount?: 0 | 1 | 5 | 10;
    billingCycle?: ExtraSeatBillingCycle;
  }) => Promise<void>;
  requestSelfServeRefund: () => Promise<{
    refundId: string | null;
    paymentId: string;
  }>;
  refreshWorkspaceBilling: () => Promise<void>;
  transferOwnership: (newOwnerUid: string) => Promise<void>;
  deleteWorkspace: () => Promise<void>;
}

const LOCAL_STORAGE_KEY = 'kestrel_crm_local_v1';

function createEmptyWorkspaceState(): {
  workspace: Workspace;
  companies: Company[];
  contacts: Contact[];
  deals: Deal[];
  activities: Activity[];
  campaigns: Campaign[];
  quotes: Quote[];
  automations: AutomationRule[];
  bookingLinks: BookingLink[];
  teamMembers: TeamMember[];
} {
  const now = new Date();
  return {
    workspace: {
      id: 'local',
      ownerId: 'local',
      ownerEmail: 'owner@kestrel-crm.local',
      ownerName: 'Workspace Owner',
      name: 'My Workspace',
      industry: 'B2B & Local Services',
      currency: 'USD',
      baseCurrency: 'USD',
      monthlyGoal: 35000,
      interfaceMode: 'complete',
      customStages: DEFAULT_PIPELINE_STAGES,
      pipelines: DEFAULT_PIPELINES,
      customFields: DEFAULT_CUSTOM_FIELDS,
      serviceCatalog: DEFAULT_SERVICE_CATALOG,
      savedViews: [],
      fileLinks: [],
      dashboardLayout: DEFAULT_DASHBOARD_LAYOUT,
      seeded: false,
      companyId: 'local',
      defaultCountryCode: '+1',
      onboardingCompleted: false,
      onboardingSetupCompleted: false,
      storageProvider: 'google-drive',
      staffVisibilityMode: 'all',
      plan: 'unactivated',
      licenseStatus: 'unactivated',
      baseSeats: 0,
      extraSeats: 0,
      licenseExpiresAt: null,
      activatedAt: null,
      createdAt: now,
      updatedAt: now,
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

function createDefaultLocalState(): ReturnType<typeof createEmptyWorkspaceState> {
  const now = new Date();
  const seed = buildInitialSeedData('Workspace Owner', 'owner@kestrel-crm.local');
  return {
    workspace: {
      id: 'local',
      ownerId: 'local',
      ownerEmail: 'owner@kestrel-crm.local',
      ownerName: 'Workspace Owner',
      name: 'Veylo Business CRM',
      industry: 'B2B & Local Services',
      currency: 'USD',
      baseCurrency: 'USD',
      monthlyGoal: 35000,
      interfaceMode: 'complete',
      customStages: DEFAULT_PIPELINE_STAGES,
      pipelines: DEFAULT_PIPELINES,
      customFields: DEFAULT_CUSTOM_FIELDS,
      serviceCatalog: DEFAULT_SERVICE_CATALOG,
      savedViews: [],
      fileLinks: [],
      dashboardLayout: loadDemoDashboardLayout(),
      seeded: true,
      companyId: 'local',
      defaultCountryCode: '+1',
      onboardingCompleted: true,
      onboardingSetupCompleted: true,
      storageProvider: 'google-drive',
      staffVisibilityMode: 'all',
      createdAt: now,
      updatedAt: now,
    },
    companies: seed.companies.map((c) => ({
      ...c,
      customValues: {},
      ownerId: 'local',
      ownerName: 'Workspace Owner',
      createdAt: now,
      updatedAt: now,
    })),
    contacts: seed.contacts.map((c) => ({
      ...c,
      customValues: {},
      ownerId: 'local',
      ownerName: 'Workspace Owner',
      createdAt: now,
      updatedAt: now,
    })),
    deals: seed.deals.map((d) => ({
      ...d,
      customValues: {},
      ownerId: 'local',
      ownerName: 'Workspace Owner',
      createdAt: now,
      updatedAt: now,
    })),
    activities: seed.activities.map((a) => ({
      ...a,
      ownerId: 'local',
      ownerName: 'Workspace Owner',
      createdAt: now,
      updatedAt: now,
    })),
    campaigns: seed.campaigns.map((camp) => ({
      ...camp,
      ownerId: 'local',
      ownerName: 'Workspace Owner',
      createdAt: now,
      updatedAt: now,
    })),
    quotes: seed.quotes.map((q) => ({
      ...q,
      ownerId: 'local',
      ownerName: 'Workspace Owner',
      createdAt: now,
      updatedAt: now,
    })),
    automations: seed.automations.map((au) => ({
      ...au,
      ownerId: 'local',
      createdAt: now,
      updatedAt: now,
    })),
    bookingLinks: seed.bookingLinks.map((bl) => ({
      ...bl,
      ownerId: 'local',
      createdAt: now,
      updatedAt: now,
    })),
    teamMembers: seed.teamMembers.map((tm) => ({
      ...tm,
      ownerId: 'local',
      createdAt: now,
      updatedAt: now,
    })),
  };
}

function createDefaultDemoState() {
  const base = createDefaultLocalState();
  return {
    ...base,
    workspace: {
      ...base.workspace,
      fileLinks: getDemoVaultInitialLinks(),
    },
  };
}

function saveLocalState(state: ReturnType<typeof createDefaultLocalState>) {
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

function getSnapshotFingerprint(snapshot: WorkspaceBackupSnapshot): string {
  return JSON.stringify({
    schemaVersion: snapshot.schemaVersion,
    workspace: snapshot.workspace,
    companies: snapshot.companies,
    contacts: snapshot.contacts,
    deals: snapshot.deals,
    activities: snapshot.activities,
    campaigns: snapshot.campaigns,
    quotes: snapshot.quotes,
    automations: snapshot.automations,
    bookingLinks: snapshot.bookingLinks,
    teamMembers: snapshot.teamMembers,
  });
}

export function useCrmData(options?: { isDemoMode?: boolean }) {
  const isDemoMode = Boolean(options?.isDemoMode);
  const [initialLocal] = useState(() =>
    isDemoMode ? createDefaultDemoState() : createEmptyWorkspaceState()
  );
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loadingData, setLoadingData] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [hydrating, setHydrating] = useState(false);
  const [tokenClaims, setTokenClaims] = useState<Record<string, unknown> | null>(null);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string | null>(null);
  const [readyWorkspaceId, setReadyWorkspaceId] = useState<string | null>(null);
  const [wsRetryNonce, setWsRetryNonce] = useState(0);
  const [membershipRole, setMembershipRole] = useState<'company_admin' | 'company_staff' | null>(null);
  const [platformOperatorRole, setPlatformOperatorRole] = useState<PlatformOperatorRole | null>(null);
  const [pendingInviteCode, setPendingInviteCodeState] = useState<string>(() =>
    readInitialPendingInviteCode()
  );
  const [pendingPlatformInviteCode, setPendingPlatformInviteCodeState] = useState<string>(() =>
    readInitialPendingPlatformInviteCode()
  );
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [inviteNotice, setInviteNotice] = useState<string | null>(null);

  // Enforce email verification before cloud Firestore sync (matching firestore.rules isVerified())
  const user = authUser && authUser.emailVerified ? authUser : null;

  const [workspace, setWorkspace] = useState<Workspace | null>(initialLocal.workspace);
  const [companies, setCompanies] = useState<Company[]>(initialLocal.companies);
  const [contacts, setContacts] = useState<Contact[]>(initialLocal.contacts);
  const [deals, setDeals] = useState<Deal[]>(initialLocal.deals);
  const [activities, setActivities] = useState<Activity[]>(initialLocal.activities);
  const [campaigns, setCampaigns] = useState<Campaign[]>(initialLocal.campaigns);
  const [quotes, setQuotes] = useState<Quote[]>(initialLocal.quotes);
  const [automations, setAutomations] = useState<AutomationRule[]>(initialLocal.automations);
  const [bookingLinks, setBookingLinks] = useState<BookingLink[]>(initialLocal.bookingLinks);
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>(initialLocal.teamMembers);
  const [workspaceMembers, setWorkspaceMembers] = useState<WorkspaceMember[]>([]);
  const [inviteCodes, setInviteCodes] = useState<StaffInvite[]>([]);
  const [activeStaffCount, setActiveStaffCount] = useState(0);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [webhooks, setWebhooks] = useState<OutboundWebhookConfig[]>([]);
  const [webhookLogs, setWebhookLogs] = useState<WebhookDeliveryLog[]>([]);
  const [pendingQueueItems, setPendingQueueItems] = useState<InboundLeadQueueItem[]>([]);
  const [activeStorageProvider, setActiveStorageProvider] = useState<StorageProviderId>(
    () => initialLocal.workspace.storageProvider || 'google-drive'
  );
  const [activeEmailProvider, setActiveEmailProvider] = useState<EmailProviderId>('gmail');
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle');
  const [hasByosUnsyncedChanges, setHasByosUnsyncedChanges] = useState(false);
  const [hasFirestoreUnsyncedChanges, setHasFirestoreUnsyncedChanges] = useState(false);
  const [syncTarget, setSyncTarget] = useState<'byos' | 'firestore'>('byos');
  const [pageLimits, setPageLimits] = useState({
    companies: 200,
    contacts: 200,
    deals: 200,
    activities: 200,
    quotes: 150,
    auditLogs: 100,
  });

  const pendingLocalStateRef = useRef<ReturnType<typeof createDefaultLocalState> | null>(null);
  const storageProviderRef = useRef<StorageProvider | null>(null);
  const autoSyncRef = useRef<AutoSyncController | null>(null);
  const hadConnectedByosRef = useRef(false);
  const baselineSnapshotRef = useRef<{ workspaceKey: string; fingerprint: string } | null>(null);
  const autoPurgedKeyRef = useRef<string | null>(null);
  const processingQueueIdsRef = useRef<Set<string>>(new Set());

  const hasUnsyncedChanges = hasByosUnsyncedChanges || hasFirestoreUnsyncedChanges;

  const effectiveClaims = useMemo<Record<string, unknown> | null>(() => {
    if (!tokenClaims && !membershipRole && !activeWorkspaceId) return null;
    return {
      ...(tokenClaims || {}),
      ...(!tokenClaims?.role && membershipRole ? { role: membershipRole } : {}),
      ...(!tokenClaims?.companyId && activeWorkspaceId ? { companyId: activeWorkspaceId } : {}),
    };
  }, [tokenClaims, membershipRole, activeWorkspaceId]);

  const accessContext = useMemo<UserAccessContext>(
    () =>
      extractAccessContextFromTokenResult(
        authUser,
        effectiveClaims ? { claims: effectiveClaims } : null,
        workspace
      ),
    [authUser, effectiveClaims, workspace]
  );

  const setPendingInviteCode = useCallback<CrmActions['setPendingInviteCode']>((rawCode) => {
    const cleaned = normalizeInviteCode(rawCode);
    setPendingInviteCodeState(cleaned);
    setInviteError(null);
    if (typeof window !== 'undefined') {
      try {
        if (cleaned) {
          window.sessionStorage.setItem(PENDING_INVITE_STORAGE_KEY, cleaned);
        } else {
          window.sessionStorage.removeItem(PENDING_INVITE_STORAGE_KEY);
        }
      } catch {
        // ignore storage errors
      }
    }
  }, []);

  const setPendingPlatformInviteCode = useCallback<CrmActions['setPendingPlatformInviteCode']>((rawCode) => {
    const cleaned = normalizeInviteCode(rawCode);
    setPendingPlatformInviteCodeState(cleaned);
    setInviteError(null);
    if (typeof window !== 'undefined') {
      try {
        if (cleaned) {
          window.sessionStorage.setItem(PENDING_PLATFORM_INVITE_STORAGE_KEY, cleaned);
        } else {
          window.sessionStorage.removeItem(PENDING_PLATFORM_INVITE_STORAGE_KEY);
        }
      } catch {
        // ignore storage errors
      }
    }
  }, []);

  const clearInviteFeedback = useCallback<CrmActions['clearInviteFeedback']>(() => {
    setInviteError(null);
    setInviteNotice(null);
  }, []);

  useEffect(() => {
    bindGoogleAuthToFirebaseUser();
  }, []);

  useEffect(() => {
    if (isDemoMode || !user || !user.emailVerified) {
      setClientAuthContext({ workspaceId: null, getToken: null });
      return;
    }
    setClientAuthContext({
      workspaceId: activeWorkspaceId || user.uid,
      getToken: () => user.getIdToken(),
    });
  }, [isDemoMode, user, activeWorkspaceId]);

  useEffect(() => {
    if (isDemoMode || user || !workspace) {
      pendingLocalStateRef.current = null;
      return;
    }
    pendingLocalStateRef.current = {
      workspace,
      companies,
      contacts,
      deals,
      activities,
      campaigns,
      quotes,
      automations,
      bookingLinks,
      teamMembers,
    };
    const timer = window.setTimeout(() => {
      if (!isDemoMode && pendingLocalStateRef.current) {
        saveLocalState(pendingLocalStateRef.current);
        pendingLocalStateRef.current = null;
      }
    }, 350);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    isDemoMode,
    user,
    workspace,
    companies,
    contacts,
    deals,
    activities,
    campaigns,
    quotes,
    automations,
    bookingLinks,
    teamMembers,
  ]);

  useEffect(() => {
    const flushPendingLocal = () => {
      if (isDemoMode) {
        pendingLocalStateRef.current = null;
        return;
      }
      if (pendingLocalStateRef.current) {
        saveLocalState(pendingLocalStateRef.current);
        pendingLocalStateRef.current = null;
      }
      void autoSyncRef.current?.flushNow();
    };
    window.addEventListener('pagehide', flushPendingLocal);
    return () => {
      window.removeEventListener('pagehide', flushPendingLocal);
      flushPendingLocal();
    };
  }, [isDemoMode]);

  useEffect(() => {
    if (!isFirebaseConfigured || !auth) {
      setAuthUser(null);
      setAuthReady(true);
      setTokenClaims(null);
      setActiveWorkspaceId(null);
      setReadyWorkspaceId(null);
      setMembershipRole(null);
      setPlatformOperatorRole(null);
      const local = isDemoMode ? createDefaultDemoState() : createEmptyWorkspaceState();
      setWorkspace(local.workspace);
      setCompanies(local.companies);
      setContacts(local.contacts);
      setDeals(local.deals);
      setActivities(local.activities);
      setCampaigns(local.campaigns);
      setQuotes(local.quotes);
      setAutomations(local.automations);
      setBookingLinks(local.bookingLinks);
      setTeamMembers(local.teamMembers);
      setWorkspaceMembers([]);
      setInviteCodes([]);
      setActiveStaffCount(0);
      setAuditLogs([]);
      setPayments([]);
      setLoadingData(false);
      setHydrating(false);
      return;
    }
    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      setAuthUser(firebaseUser);
      setAuthReady(true);
      if (!firebaseUser) {
        clearByokApiKey();
      }
      if (!isDemoMode && firebaseUser && firebaseUser.emailVerified) {
        setHydrating(true);
        setLoadingData(true);
        setActiveWorkspaceId(null);
        setReadyWorkspaceId(null);
        setMembershipRole(null);
        try {
          const tokenResult = await firebaseUser.getIdTokenResult();
          setTokenClaims((tokenResult?.claims as Record<string, unknown>) || null);
        } catch {
          setTokenClaims(null);
        }
      } else {
        setTokenClaims(null);
        setActiveWorkspaceId(null);
        setReadyWorkspaceId(null);
        setMembershipRole(null);
        setPlatformOperatorRole(null);
        const local = isDemoMode ? createDefaultDemoState() : createEmptyWorkspaceState();
        setWorkspace(local.workspace);
        setCompanies(local.companies);
        setContacts(local.contacts);
        setDeals(local.deals);
        setActivities(local.activities);
        setCampaigns(local.campaigns);
        setQuotes(local.quotes);
        setAutomations(local.automations);
        setBookingLinks(local.bookingLinks);
        setTeamMembers(local.teamMembers);
        setWorkspaceMembers([]);
        setInviteCodes([]);
        setActiveStaffCount(0);
        setAuditLogs([]);
        setPayments([]);
        setLoadingData(false);
        setHydrating(false);
      }
    });
    return () => unsub();
  }, [isDemoMode]);

  useEffect(() => {
    if (!isDemoMode || user) return;
    const fresh = createDefaultDemoState();
    setWorkspace(fresh.workspace);
    setCompanies(fresh.companies);
    setContacts(fresh.contacts);
    setDeals(fresh.deals);
    setActivities(fresh.activities);
    setCampaigns(fresh.campaigns);
    setQuotes(fresh.quotes);
    setAutomations(fresh.automations);
    setBookingLinks(fresh.bookingLinks);
    setTeamMembers(fresh.teamMembers);
  }, [isDemoMode, user]);

  const redeemInviteCodeWithUser = useCallback(
    async (
      currentUser: User,
      rawCode: string
    ): Promise<{ ok: boolean; workspaceId?: string; error?: string }> => {
      const code = normalizeInviteCode(rawCode);
      if (!code) {
        return { ok: false, error: 'Enter a valid invite code (e.g. KST-XXXX).' };
      }
      if (!currentUser.emailVerified) {
        return { ok: false, error: 'Verify your email address before redeeming an invite code.' };
      }

      const callerEmailLower = clampString(
        (currentUser.email || '').trim().toLowerCase(),
        FIELD_LIMITS.email
      );
      if (!callerEmailLower) {
        return { ok: false, error: 'Signed-in account is missing an email address.' };
      }
      const callerName =
        clampString(
          currentUser.displayName || callerEmailLower.split('@')[0] || 'Team Member',
          FIELD_LIMITS.ownerName
        ) || 'Team Member';

      let inviteSnap;
      try {
        inviteSnap = await getDoc(doc(db, 'invite_directory', code));
      } catch {
        return {
          ok: false,
          error:
            'Invite code could not be accessed. Make sure you are signed in with the exact email address that was invited.',
        };
      }

      if (!inviteSnap.exists()) {
        return { ok: false, error: 'Invite code not found or has already been removed.' };
      }

      const inviteData = inviteSnap.data();
      const targetWsId = String(inviteData.workspaceId || '').trim();
      const inviteDocId = String(inviteData.inviteDocId || '').trim();
      const inviteCompanyId = String(inviteData.companyId || targetWsId).trim();
      const invitedEmail = String(inviteData.email || '').trim().toLowerCase();

      if (!targetWsId || !inviteDocId || invitedEmail !== callerEmailLower) {
        return {
          ok: false,
          error: 'This invite code is reserved for a different email address.',
        };
      }

      if (inviteData.status === 'accepted') {
        if (inviteData.acceptedByUid === currentUser.uid) {
          clearStoredPendingInviteCode();
          setPendingInviteCodeState('');
          setMembershipRole('company_staff');
          setActiveWorkspaceId(targetWsId);
          setInviteError(null);
          return { ok: true, workspaceId: targetWsId };
        }
        return { ok: false, error: 'This invite code has already been redeemed.' };
      }

      if (inviteData.status !== 'pending') {
        return { ok: false, error: 'This invite code has been revoked.' };
      }

      if (toDate(inviteData.expiresAt).getTime() <= Date.now()) {
        return {
          ok: false,
          error: 'This invite code has expired. Ask your Company Admin for a fresh invite.',
        };
      }

      let existingMembershipSnap;
      try {
        existingMembershipSnap = await getDoc(doc(db, 'user_memberships', currentUser.uid));
      } catch {
        existingMembershipSnap = null;
      }

      if (
        existingMembershipSnap?.exists() &&
        existingMembershipSnap.data()?.workspaceId === targetWsId &&
        existingMembershipSnap.data()?.status === 'active'
      ) {
        clearStoredPendingInviteCode();
        setPendingInviteCodeState('');
        setMembershipRole('company_staff');
        setActiveWorkspaceId(targetWsId);
        setInviteError(null);
        return { ok: true, workspaceId: targetWsId };
      }

      // Primary atomic path: transactional server enforcement (activeStaffCount < totalAllowedStaff)
      try {
        const idToken = await currentUser.getIdToken();
        const redeemRes = await fetch('/api/invites/redeem', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            code,
            workspaceId: targetWsId,
            displayName: callerName,
          }),
        });
        if (redeemRes.ok) {
          clearStoredPendingInviteCode();
          setPendingInviteCodeState('');
          setMembershipRole('company_staff');
          setActiveWorkspaceId(targetWsId);
          setInviteError(null);
          const wsLabel =
            clampString(
              `${String(inviteData.invitedByEmail || 'Team').split('@')[0]} Workspace`,
              FIELD_LIMITS.workspaceName
            ) || 'Team Workspace';
          setInviteNotice(`Joined ${wsLabel} as Company Staff.`);
          return { ok: true, workspaceId: targetWsId };
        }
        const redeemBody = (await redeemRes.json().catch(() => ({}))) as { error?: string };
        // Fail closed on 400/403/404/409/410 (e.g. 403 Seat Limit Reached, suspended, expired)
        if (redeemRes.status !== 503) {
          return {
            ok: false,
            error: redeemBody.error || 'Unable to join workspace with this invite code.',
          };
        }
      } catch {
        // Only fall back when backend IAM is unavailable / unreachable
      }

      const wsLabel =
        clampString(
          `${String(inviteData.invitedByEmail || 'Team').split('@')[0]} Workspace`,
          FIELD_LIMITS.workspaceName
        ) || 'Team Workspace';

      try {
        const batch = writeBatch(db);
        batch.update(doc(db, 'invite_directory', code), {
          status: 'accepted',
          acceptedByUid: currentUser.uid,
          updatedAt: serverTimestamp(),
        });
        batch.update(doc(db, 'workspaces', targetWsId, 'inviteCodes', inviteDocId), {
          status: 'accepted',
          updatedAt: serverTimestamp(),
        });
        batch.set(doc(db, 'workspaces', targetWsId, 'members', currentUser.uid), {
          uid: currentUser.uid,
          email: callerEmailLower,
          displayName: callerName,
          workspaceId: targetWsId,
          companyId: inviteCompanyId,
          role: 'company_staff',
          status: 'active',
          inviteCode: code,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        if (!existingMembershipSnap?.exists()) {
          batch.set(doc(db, 'user_memberships', currentUser.uid), {
            uid: currentUser.uid,
            workspaceId: targetWsId,
            companyId: inviteCompanyId,
            workspaceName: wsLabel,
            role: 'company_staff',
            status: 'active',
            inviteCode: code,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
      } catch (err) {
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'Failed to join team workspace with invite code.',
        };
      }

      clearStoredPendingInviteCode();
      setPendingInviteCodeState('');
      setMembershipRole('company_staff');
      setActiveWorkspaceId(targetWsId);
      setInviteError(null);
      setInviteNotice(`Joined ${wsLabel} as Company Staff.`);
      return { ok: true, workspaceId: targetWsId };
    },
    []
  );

  const redeemPlatformAdminInviteWithUser = useCallback(
    async (
      currentUser: User,
      rawCode: string
    ): Promise<{ ok: boolean; error?: string }> => {
      const code = normalizeInviteCode(rawCode);
      if (!code) {
        return { ok: false, error: 'Enter a valid operations invite code (e.g. KSTA-XXXX).' };
      }
      if (!currentUser.emailVerified) {
        return { ok: false, error: 'Verify your email address before accepting this invitation.' };
      }

      const callerEmailLower = clampString(
        (currentUser.email || '').trim().toLowerCase(),
        FIELD_LIMITS.email
      );
      if (!callerEmailLower) {
        return { ok: false, error: 'Signed-in account is missing an email address.' };
      }
      const callerName =
        clampString(
          currentUser.displayName || callerEmailLower.split('@')[0] || 'Admin Staff',
          FIELD_LIMITS.ownerName
        ) || 'Admin Staff';

      let inviteSnap;
      try {
        inviteSnap = await getDoc(doc(db, 'platform_admin_invites', code));
      } catch {
        return {
          ok: false,
          error:
            'Operations invitation could not be accessed. Make sure you are signed in with the exact invited email address.',
        };
      }

      if (!inviteSnap.exists()) {
        return { ok: false, error: 'Operations invitation not found or has been removed.' };
      }

      const inviteData = inviteSnap.data();
      const invitedEmail = String(inviteData.email || '').trim().toLowerCase();
      if (invitedEmail !== callerEmailLower) {
        return {
          ok: false,
          error: 'This operations invitation is reserved for a different email address.',
        };
      }

      if (inviteData.status === 'accepted') {
        if (inviteData.acceptedByUid === currentUser.uid) {
          clearStoredPendingPlatformInviteCode();
          setPendingPlatformInviteCodeState('');
          setPlatformOperatorRole('admin_staff');
          setInviteError(null);
          return { ok: true };
        }
        return { ok: false, error: 'This operations invitation has already been used.' };
      }

      if (inviteData.status !== 'pending') {
        return { ok: false, error: 'This operations invitation has been revoked.' };
      }

      if (toDate(inviteData.expiresAt).getTime() <= Date.now()) {
        return {
          ok: false,
          error: 'This operations invitation has expired. Request a fresh invitation.',
        };
      }

      let existingAdminSnap;
      try {
        existingAdminSnap = await getDoc(doc(db, 'platform_admins', currentUser.uid));
      } catch {
        existingAdminSnap = null;
      }

      if (
        existingAdminSnap?.exists() &&
        existingAdminSnap.data()?.role === 'admin_staff' &&
        existingAdminSnap.data()?.status === 'active'
      ) {
        clearStoredPendingPlatformInviteCode();
        setPendingPlatformInviteCodeState('');
        setPlatformOperatorRole('admin_staff');
        setInviteError(null);
        return { ok: true };
      }

      try {
        const batch = writeBatch(db);
        batch.update(doc(db, 'platform_admin_invites', code), {
          status: 'accepted',
          acceptedByUid: currentUser.uid,
          updatedAt: serverTimestamp(),
        });
        batch.set(doc(db, 'platform_admins', currentUser.uid), {
          uid: currentUser.uid,
          email: callerEmailLower,
          displayName: callerName,
          role: 'admin_staff',
          status: 'active',
          inviteCode: code,
          invitedByUid: String(inviteData.invitedByUid || ''),
          invitedByEmail: String(inviteData.invitedByEmail || '').toLowerCase(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        await batch.commit();
      } catch (err) {
        return {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : 'Failed to accept operations staff invitation.',
        };
      }

      clearStoredPendingPlatformInviteCode();
      setPendingPlatformInviteCodeState('');
      setPlatformOperatorRole('admin_staff');
      setInviteError(null);
      setInviteNotice('Operations staff invitation accepted. You now have access to the Operations Console.');
      return { ok: true };
    },
    []
  );

  // Resolve platform operator status (note: master admin 2FA session lives strictly on masteradmin subdomain)
  useEffect(() => {
    if (!authReady || !user) return;
    let cancelled = false;

    async function resolveOperatorStatus() {
      if (!user) return;
      const platformCode =
        pendingPlatformInviteCode || readInitialPendingPlatformInviteCode();
      if (platformCode) {
        const redeemed = await redeemPlatformAdminInviteWithUser(user, platformCode);
        if (cancelled) return;
        if (redeemed.ok) {
          return;
        }
        clearStoredPendingPlatformInviteCode();
        setPendingPlatformInviteCodeState('');
        if (redeemed.error) {
          setInviteError(redeemed.error);
        }
      }

      if (isMasterAdminSession(user, tokenClaims ? { claims: tokenClaims } : null)) {
        if (!cancelled) {
          setPlatformOperatorRole('master_admin');
        }
        return;
      }

      try {
        const adminSnap = await getDoc(doc(db, 'platform_admins', user.uid));
        if (cancelled) return;
        if (
          adminSnap.exists() &&
          adminSnap.data()?.role === 'admin_staff' &&
          adminSnap.data()?.status === 'active'
        ) {
          setPlatformOperatorRole('admin_staff');
          return;
        }
      } catch {
        // Regular non-operator user
      }

      if (!cancelled) {
        setPlatformOperatorRole(null);
      }
    }

    void resolveOperatorStatus();
    return () => {
      cancelled = true;
    };
  }, [
    authReady,
    user,
    tokenClaims,
    pendingPlatformInviteCode,
    redeemPlatformAdminInviteWithUser,
  ]);

  // Resolve target multi-tenant workspace ID before seeding or attaching Firestore listeners
  useEffect(() => {
    if (!authReady || !user) return;
    let cancelled = false;

    async function resolveWorkspaceBinding() {
      if (!user) return;
      setHydrating(true);
      setReadyWorkspaceId(null);

      const urlOrSessionCode =
        pendingInviteCode || readInitialPendingInviteCode();

      if (urlOrSessionCode) {
        const redeemed = await redeemInviteCodeWithUser(user, urlOrSessionCode);
        if (cancelled) return;
        if (redeemed.ok && redeemed.workspaceId) {
          return;
        }
        clearStoredPendingInviteCode();
        setPendingInviteCodeState('');
        if (redeemed.error) {
          setInviteError(redeemed.error);
        }
      }

      // Check existing joined team membership before falling back to personal workspace
      try {
        const membershipSnap = await getDoc(doc(db, 'user_memberships', user.uid));
        if (cancelled) return;
        if (membershipSnap.exists()) {
          const mData = membershipSnap.data();
          const wsId = String(mData.workspaceId || '').trim();
          if (wsId && mData.status === 'active') {
            const isMemberAdmin =
              mData.role === 'company_admin' || mData.systemRole === 'company_admin';
            setMembershipRole(isMemberAdmin ? 'company_admin' : 'company_staff');
            setActiveWorkspaceId(wsId);
            return;
          }
        }
      } catch {
        // Fall through to claims/personal workspace if no membership doc is readable
      }

      if (cancelled) return;
      const claimWs =
        typeof tokenClaims?.companyId === 'string' && tokenClaims.companyId.trim()
          ? tokenClaims.companyId.trim()
          : '';
      if (claimWs && tokenClaims?.role === 'company_staff') {
        setMembershipRole('company_staff');
        setActiveWorkspaceId(claimWs);
        return;
      }

      setMembershipRole('company_admin');
      setActiveWorkspaceId(user.uid);
    }

    void resolveWorkspaceBinding();
    return () => {
      cancelled = true;
    };
  }, [authReady, user, tokenClaims, pendingInviteCode, redeemInviteCodeWithUser]);

  // Bootstrap personal workspace (only when bound to own uid) and record session login audit log
  useEffect(() => {
    if (!authReady || !user || !activeWorkspaceId) return;
    let cancelled = false;
    let removeOnlineListener: (() => void) | null = null;
    const targetWsId = activeWorkspaceId;

    async function ensureWorkspaceAndSeed() {
      if (!user) return;
      const wsPath = `workspaces/${targetWsId}`;
      const wsRef = doc(db, 'workspaces', targetWsId);
      const ownerName = clampString(
        user.displayName || user.email?.split('@')[0] || 'Workspace Owner',
        FIELD_LIMITS.ownerName
      );
      const ownerEmail = clampString(user.email || 'owner@example.com', FIELD_LIMITS.email);

      let existingSnap;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          existingSnap = await getDoc(wsRef);
          break;
        } catch (err) {
          if (isTransientOfflineError(err)) {
            if (attempt < 2) {
              await new Promise((resolve) => window.setTimeout(resolve, 1500));
              if (cancelled) return;
              continue;
            }
            if (!cancelled) {
              setLoadingData(false);
              setHydrating(false);
              setSyncStatus('offline-queued');
              const onOnline = () => {
                window.removeEventListener('online', onOnline);
                if (!cancelled) setWsRetryNonce((n) => n + 1);
              };
              window.addEventListener('online', onOnline);
              removeOnlineListener = () => window.removeEventListener('online', onOnline);
            }
            return;
          }
          if (!cancelled) {
            setLoadingData(false);
            setHydrating(false);
          }
          handleFirestoreError(err, OperationType.GET, wsPath);
          return;
        }
      }
      if (!existingSnap) return;

      if (!existingSnap.exists()) {
        // Staff members must NEVER auto-create a workspace under another owner's ID
        if (targetWsId !== user.uid) {
          if (!cancelled) {
            setLoadingData(false);
            setHydrating(false);
          }
          return;
        }
        if (!cancelled) setSeeding(true);
        const wsPayload = {
          ownerId: user.uid,
          ownerEmail,
          ownerName,
          name: clampString(
            `${ownerName.split(' ')[0]}'s Workspace`,
            FIELD_LIMITS.workspaceName
          ),
          industry: 'B2B & Local Services',
          currency: 'USD' as CurrencyCode,
          baseCurrency: 'USD' as CurrencyCode,
          monthlyGoal: 35000,
          interfaceMode: 'complete' as InterfaceMode,
          customStages: DEFAULT_PIPELINE_STAGES,
          pipelines: DEFAULT_PIPELINES,
          customFields: DEFAULT_CUSTOM_FIELDS,
          serviceCatalog: DEFAULT_SERVICE_CATALOG,
          savedViews: [],
          fileLinks: [],
          dashboardLayout: DEFAULT_DASHBOARD_LAYOUT,
          seeded: false,
          companyId: user.uid,
          defaultCountryCode: '+1',
          onboardingCompleted: false,
          onboardingSetupCompleted: false,
          storageProvider: 'google-drive',
          staffVisibilityMode: 'all',
          plan: 'unactivated',
          licenseStatus: 'unactivated',
          baseSeats: 0,
          extraSeats: 0,
          licenseExpiresAt: null,
          activatedAt: null,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };

        try {
          await setDoc(wsRef, wsPayload);
        } catch (err) {
          if (!cancelled) {
            setSeeding(false);
            setLoadingData(false);
            setHydrating(false);
          }
          handleFirestoreError(err, OperationType.CREATE, wsPath);
          return;
        }

        // Real authenticated dashboards start 100% empty (zero sample CRM records & zero mock staff members)
        type SeedOp = { ref: ReturnType<typeof doc>; data: Record<string, unknown> };
        const seedOps: SeedOp[] = [];

        const authProviderId = user.providerData?.[0]?.providerId || 'password';
        seedOps.push({
          ref: doc(db, 'workspaces', targetWsId, 'auditLogs', generateRecordId('log')),
          data: {
            ownerId: user.uid,
            actorEmail: ownerEmail,
            actorName: ownerName,
            action: 'USER_SIGNED_UP',
            entityType: 'account',
            entityId: user.uid,
            entityName: clampString(`${ownerName} (${ownerEmail})`, 200),
            metadata: {
              provider: authProviderId,
              verified: true,
            },
            createdAt: serverTimestamp(),
          },
        });
        seedOps.push({
          ref: doc(db, 'workspaces', targetWsId, 'auditLogs', generateRecordId('log')),
          data: {
            ownerId: user.uid,
            actorEmail: ownerEmail,
            actorName: ownerName,
            action: 'WORKSPACE_CREATED',
            entityType: 'workspace',
            entityId: targetWsId,
            entityName: wsPayload.name,
            metadata: {
              industry: wsPayload.industry,
              currency: wsPayload.currency,
            },
            createdAt: serverTimestamp(),
          },
        });

        try {
          for (let i = 0; i < seedOps.length; i += 400) {
            const batch = writeBatch(db);
            for (const op of seedOps.slice(i, i + 400)) {
              batch.set(op.ref, op.data);
            }
            await batch.commit();
          }
          try {
            window.sessionStorage.setItem(`kestrel_login_logged_${user.uid}`, '1');
            window.sessionStorage.removeItem(`kestrel_pending_signup_${user.uid}`);
          } catch {
            // ignore storage errors
          }
          if (!cancelled) setReadyWorkspaceId(targetWsId);
        } catch (err) {
          if (!cancelled) {
            setLoadingData(false);
            setHydrating(false);
          }
          handleFirestoreError(err, OperationType.WRITE, `${wsPath}/seedBatch`);
        } finally {
          if (!cancelled) setSeeding(false);
        }
      } else {
        if (!cancelled) setReadyWorkspaceId(targetWsId);
        let alreadyLoggedThisSession = false;
        let pendingSignup = false;
        try {
          alreadyLoggedThisSession =
            window.sessionStorage.getItem(`kestrel_login_logged_${user.uid}`) === '1';
          pendingSignup =
            window.sessionStorage.getItem(`kestrel_pending_signup_${user.uid}`) === '1';
        } catch {
          alreadyLoggedThisSession = false;
        }
        if (!alreadyLoggedThisSession) {
          try {
            window.sessionStorage.setItem(`kestrel_login_logged_${user.uid}`, '1');
            window.sessionStorage.removeItem(`kestrel_pending_signup_${user.uid}`);
          } catch {
            // ignore storage errors
          }
          const logId = generateRecordId('log');
          const authProviderId = user.providerData?.[0]?.providerId || 'password';
          const logPath = `workspaces/${targetWsId}/auditLogs/${logId}`;
          try {
            await setDoc(doc(db, 'workspaces', targetWsId, 'auditLogs', logId), {
              ownerId: user.uid,
              actorEmail: ownerEmail,
              actorName: ownerName,
              action: pendingSignup ? 'USER_SIGNED_UP' : 'USER_LOGGED_IN',
              entityType: 'account',
              entityId: user.uid,
              entityName: clampString(`${ownerName} (${ownerEmail})`, 200),
              metadata: {
                provider: authProviderId,
                workspaceName: clampString(
                  String(existingSnap.data()?.name || 'Veylo CRM'),
                  120
                ),
              },
              createdAt: serverTimestamp(),
            });
          } catch (err) {
            handleFirestoreError(err, OperationType.CREATE, logPath);
          }
        }
      }
    }

    ensureWorkspaceAndSeed();
    return () => {
      cancelled = true;
      if (removeOnlineListener) removeOnlineListener();
    };
  }, [authReady, user, activeWorkspaceId, wsRetryNonce]);

  // Real-time Firestore listeners once authenticated and bound to activeWorkspaceId
  useEffect(() => {
    if (!authReady || !user || !activeWorkspaceId || readyWorkspaceId !== activeWorkspaceId) return;
    setLoadingData(true);
    const wsId = activeWorkspaceId;

    const wsPath = `workspaces/${wsId}`;
    const unsubWs = onSnapshot(
      doc(db, 'workspaces', wsId),
      (snap) => {
        if (snap.exists()) {
          const data = snap.data();
          const stages = sanitizeStages(data.customStages);
          const pipelines = sanitizePipelines(data.pipelines, stages);
          const normalizedWorkspaceCurrency = normalizeCurrencyCode(
            data.baseCurrency ?? data.currency,
            'USD'
          );
          setWorkspace({
            id: snap.id,
            ownerId: data.ownerId,
            ownerEmail: data.ownerEmail,
            ownerName: data.ownerName,
            name: data.name,
            industry: data.industry,
            currency: normalizedWorkspaceCurrency,
            baseCurrency: normalizedWorkspaceCurrency,
            monthlyGoal: data.monthlyGoal,
            interfaceMode: data.interfaceMode === 'simple' ? 'simple' : 'complete',
            customStages: pipelines[0]?.stages || stages,
            pipelines,
            customFields: data.customFields
              ? sanitizeCustomFields(data.customFields)
              : DEFAULT_CUSTOM_FIELDS,
            serviceCatalog: sanitizeServiceCatalog(data.serviceCatalog),
            savedViews: sanitizeSavedViews(data.savedViews),
            fileLinks: sanitizeFileLinks(data.fileLinks),
            dashboardLayout: sanitizeDashboardLayout(data.dashboardLayout),
            seeded: Boolean(data.seeded),
            companyId:
              typeof data.companyId === 'string' && data.companyId ? data.companyId : snap.id,
            defaultCountryCode:
              typeof data.defaultCountryCode === 'string' && data.defaultCountryCode
                ? data.defaultCountryCode
                : '+1',
            onboardingCompleted:
              data.onboardingCompleted === undefined ? true : Boolean(data.onboardingCompleted),
            onboardingSetupCompleted:
              data.onboardingSetupCompleted === undefined
                ? true
                : Boolean(data.onboardingSetupCompleted),
            teamSizeBand:
              data.teamSizeBand === 'just-me' ||
              data.teamSizeBand === '2-5' ||
              data.teamSizeBand === '6-15' ||
              data.teamSizeBand === '15+'
                ? data.teamSizeBand
                : undefined,
            storageProvider: (data.storageProvider as StorageProviderId) || 'google-drive',
            staffVisibilityMode: data.staffVisibilityMode === 'assigned' ? 'assigned' : 'all',
            suspended: Boolean(data.suspended),
            plan: normalizeLegacyOrTierPlan(data.plan),
            licenseStatus:
              data.licenseStatus === 'active' ||
              data.licenseStatus === 'expired' ||
              data.licenseStatus === 'suspended' ||
              data.licenseStatus === 'refunded'
                ? data.licenseStatus
                : 'unactivated',
            baseSeats: Math.max(0, Number(data.baseSeats) || 0),
            extraSeats: Math.max(0, Number(data.extraSeats) || 0),
            licenseExpiresAt: coerceDateOrNull(data.licenseExpiresAt),
            activatedAt: coerceDateOrNull(data.activatedAt),
            lastPaymentId: typeof data.lastPaymentId === 'string' ? data.lastPaymentId : undefined,
            dodoSubscriptionId:
              typeof data.dodoSubscriptionId === 'string' ? data.dodoSubscriptionId : undefined,
            activatedLicenseKey:
              typeof data.activatedLicenseKey === 'string' ? data.activatedLicenseKey : undefined,
            createdAt: toDate(data.createdAt),
            updatedAt: toDate(data.updatedAt),
          });
          if (data.storageProvider) {
            setActiveStorageProvider(data.storageProvider as StorageProviderId);
          }
        }
        setLoadingData(false);
        setHydrating(false);
      },
      (err) => {
        setLoadingData(false);
        setHydrating(false);
        handleFirestoreError(err, OperationType.GET, wsPath);
      }
    );

    const membersPath = `workspaces/${wsId}/members`;
    const unsubMembers = onSnapshot(
      query(collection(db, 'workspaces', wsId, 'members'), limit(250)),
      (snap) => {
        let count = 0;
        const memberRows: WorkspaceMember[] = [];
        for (const memberDoc of snap.docs) {
          const m = memberDoc.data();
          const role = m.role === 'company_admin' ? 'company_admin' : 'company_staff';
          const status =
            m.status === 'suspended' || m.status === 'revoked' ? m.status : 'active';
          if (status === 'active' && role === 'company_staff') {
            count += 1;
          }
          if (memberDoc.id === user.uid && status === 'active') {
            setMembershipRole(role);
          }
          memberRows.push({
            id: memberDoc.id,
            uid: String(m.uid || memberDoc.id),
            email: String(m.email || ''),
            displayName: String(m.displayName || m.name || m.email || memberDoc.id),
            workspaceId: String(m.workspaceId || wsId),
            companyId: String(m.companyId || wsId),
            role,
            status,
            seatAccessState:
              m.seatAccessState === 'seat_locked' ? 'seat_locked' : 'active',
            createdAt: toDate(m.createdAt),
            updatedAt: toDate(m.updatedAt),
          });
        }
        setWorkspaceMembers(memberRows);
        setActiveStaffCount(count);
      },
      () => {
        // Non-fatal if member roster cannot be read during unactivated setup
      }
    );

    return () => {
      unsubWs();
      unsubMembers();
    };
  }, [authReady, user, activeWorkspaceId, readyWorkspaceId]);

  const workspaceHasPaidAccess = useMemo(() => {
    if (isDemoMode || !user) return true;
    if (!workspace || workspace.id !== activeWorkspaceId) return false;
    if (workspace.suspended === true) return false;
    if (canOperateMasterConsole(platformOperatorRole)) return true;
    return computeWorkspaceBillingSummary(workspace, activeStaffCount, 0).isPlanActive;
  }, [isDemoMode, user, workspace, activeWorkspaceId, platformOperatorRole, activeStaffCount]);

  // Attach paid CRM subcollection listeners ONLY when workspace pass is active; purge memory/IDB when locked
  useEffect(() => {
    if (isDemoMode || !authReady || !user || !activeWorkspaceId || readyWorkspaceId !== activeWorkspaceId) {
      return;
    }
    if (!workspaceHasPaidAccess) {
      setCompanies([]);
      setContacts([]);
      setDeals([]);
      setActivities([]);
      setCampaigns([]);
      setQuotes([]);
      setAutomations([]);
      setBookingLinks([]);
      setTeamMembers([]);
      setWebhooks([]);
      setWebhookLogs([]);
      setPendingQueueItems([]);
      void clearCachedWorkspace(activeWorkspaceId);
      return;
    }

    const wsId = activeWorkspaceId;

    const companiesPath = `workspaces/${wsId}/companies`;
    const unsubCompanies = onSnapshot(
      query(
        collection(db, 'workspaces', wsId, 'companies'),
        limit(pageLimits.companies)
      ),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              ownerName: data.ownerName,
              name: data.name,
              domain: data.domain,
              industry: data.industry,
              size: data.size,
              annualRevenue: Number(data.annualRevenue) || 0,
              phone: data.phone,
              city: data.city,
              country: data.country,
              accountType: data.accountType,
              notes: data.notes,
              customValues: sanitizeCustomValues(data.customValues),
              deletedAt: sanitizeDeletedAt(data.deletedAt),
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } as Company;
          })
          .sort((a, b) => a.name.localeCompare(b.name));
        setCompanies(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, companiesPath)
    );

    const contactsPath = `workspaces/${wsId}/contacts`;
    const unsubContacts = onSnapshot(
      query(
        collection(db, 'workspaces', wsId, 'contacts'),
        limit(pageLimits.contacts)
      ),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              ownerName: data.ownerName,
              firstName: data.firstName,
              lastName: data.lastName,
              email: data.email,
              phone: data.phone,
              jobTitle: data.jobTitle,
              companyId: data.companyId,
              companyName: data.companyName,
              lifecycleStage: data.lifecycleStage,
              leadStatus: data.leadStatus,
              leadScore: Number(data.leadScore) || 0,
              source: data.source,
              tags: Array.isArray(data.tags) ? data.tags : [],
              notes: data.notes,
              lastContactedAt: data.lastContactedAt,
              customValues: sanitizeCustomValues(data.customValues),
              deletedAt: sanitizeDeletedAt(data.deletedAt),
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } as Contact;
          })
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        setContacts(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, contactsPath)
    );

    const dealsPath = `workspaces/${wsId}/deals`;
    const unsubDeals = onSnapshot(
      query(
        collection(db, 'workspaces', wsId, 'deals'),
        limit(pageLimits.deals)
      ),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            const dealCurrency = isValidIsoCurrencyCode(data.currencyCode)
              ? normalizeCurrencyCode(data.currencyCode)
              : undefined;
            return {
              id: d.id,
              ownerId: data.ownerId,
              ownerName: data.ownerName,
              pipelineId: data.pipelineId || 'pipe_sales',
              title: data.title,
              companyId: data.companyId,
              companyName: data.companyName,
              contactId: data.contactId,
              contactName: data.contactName,
              value: Number(data.value) || 0,
              ...(dealCurrency ? { currencyCode: dealCurrency } : {}),
              ...(sanitizeExchangeRateSnapshot(data.exchangeRateSnapshot)
                ? { exchangeRateSnapshot: sanitizeExchangeRateSnapshot(data.exchangeRateSnapshot) }
                : {}),
              stage: data.stage,
              probability: Number(data.probability) || 0,
              status: data.status,
              priority: data.priority,
              expectedCloseDate: data.expectedCloseDate,
              source: data.source,
              lostReason: data.lostReason,
              notes: data.notes,
              customValues: sanitizeCustomValues(data.customValues),
              deletedAt: sanitizeDeletedAt(data.deletedAt),
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } as Deal;
          })
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        setDeals(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, dealsPath)
    );

    const activitiesPath = `workspaces/${wsId}/activities`;
    const unsubActivities = onSnapshot(
      query(
        collection(db, 'workspaces', wsId, 'activities'),
        limit(pageLimits.activities)
      ),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              ownerName: data.ownerName,
              type: data.type,
              subject: data.subject,
              body: data.body,
              status: data.status,
              priority: data.priority,
              dueDate: data.dueDate,
              outcome: data.outcome,
              contactId: data.contactId,
              contactName: data.contactName,
              companyId: data.companyId,
              companyName: data.companyName,
              dealId: data.dealId,
              dealTitle: data.dealTitle,
              deletedAt: sanitizeDeletedAt(data.deletedAt),
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } as Activity;
          })
          .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
        setActivities(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, activitiesPath)
    );

    const campaignsPath = `workspaces/${wsId}/campaigns`;
    const unsubCampaigns = onSnapshot(
      query(collection(db, 'workspaces', wsId, 'campaigns'), limit(150)),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              ownerName: data.ownerName,
              kind: data.kind,
              name: data.name,
              subject: data.subject,
              body: data.body,
              status: data.status,
              sentCount: Number(data.sentCount) || 0,
              replyCount: Number(data.replyCount) || 0,
              conversionCount: Number(data.conversionCount) || 0,
              mappedCustomFieldIds: Array.isArray(data.mappedCustomFieldIds)
                ? data.mappedCustomFieldIds
                : [],
              ...(data.formConfig && typeof data.formConfig === 'object'
                ? { formConfig: sanitizeLeadFormConfig(data.formConfig, { name: data.name, subject: data.subject, body: data.body }) }
                : {}),
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } as Campaign;
          })
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        setCampaigns(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, campaignsPath)
    );

    const quotesPath = `workspaces/${wsId}/quotes`;
    const unsubQuotes = onSnapshot(
      query(
        collection(db, 'workspaces', wsId, 'quotes'),
        limit(pageLimits.quotes)
      ),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            const quoteCurrency = isValidIsoCurrencyCode(data.currencyCode)
              ? normalizeCurrencyCode(data.currencyCode)
              : undefined;
            const quoteFx = sanitizeExchangeRateSnapshot(data.exchangeRateSnapshot);
            return {
              id: d.id,
              ownerId: data.ownerId,
              ownerName: data.ownerName,
              number: data.number,
              kind: data.kind,
              title: data.title,
              dealId: data.dealId,
              dealTitle: data.dealTitle,
              companyId: data.companyId,
              companyName: data.companyName,
              contactId: data.contactId,
              contactName: data.contactName,
              status: data.status,
              issueDate: data.issueDate,
              dueDate: data.dueDate,
              taxRate: Number(data.taxRate) || 0,
              discount: Number(data.discount) || 0,
              items: sanitizeQuoteItems(data.items, quoteCurrency || 'USD'),
              total: Number(data.total) || 0,
              ...(quoteCurrency ? { currencyCode: quoteCurrency } : {}),
              ...(quoteFx ? { exchangeRateSnapshot: quoteFx } : {}),
              notes: data.notes,
              deletedAt: sanitizeDeletedAt(data.deletedAt),
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } as Quote;
          })
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        setQuotes(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, quotesPath)
    );

    const automationsPath = `workspaces/${wsId}/automations`;
    const unsubAutomations = onSnapshot(
      query(collection(db, 'workspaces', wsId, 'automations'), limit(100)),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            const lastRunAt =
              typeof data.lastRunAt === 'string'
                ? data.lastRunAt
                : data.lastRunAt
                  ? toDate(data.lastRunAt).toISOString()
                  : undefined;
            return {
              id: d.id,
              ownerId: data.ownerId,
              name: data.name,
              enabled: Boolean(data.enabled),
              trigger: data.trigger,
              triggerValue: data.triggerValue,
              actionType: data.actionType,
              actionParam: data.actionParam,
              runCount: Number(data.runCount) || 0,
              ...(lastRunAt ? { lastRunAt } : {}),
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } as AutomationRule;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        setAutomations(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, automationsPath)
    );

    const bookingsPath = `workspaces/${wsId}/bookingLinks`;
    const unsubBookings = onSnapshot(
      query(collection(db, 'workspaces', wsId, 'bookingLinks'), limit(100)),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            const extUrl = typeof data.externalUrl === 'string' ? data.externalUrl : '';
            const provider =
              data.provider === 'calcom' ||
              data.provider === 'google_calendar' ||
              data.provider === 'calendly' ||
              data.provider === 'custom'
                ? (data.provider as BookingProvider)
                : extUrl
                  ? detectBookingProvider(extUrl)
                  : 'calcom';
            return {
              id: d.id,
              ownerId: data.ownerId,
              slug: data.slug,
              title: data.title,
              durationMinutes: Number(data.durationMinutes) || 15,
              locationOrUrl: data.locationOrUrl,
              provider,
              externalUrl: extUrl,
              ownerName: typeof data.ownerName === 'string' ? data.ownerName : '',
              availableDays: Array.isArray(data.availableDays) ? data.availableDays : [],
              startHour: Number(data.startHour) || 9,
              endHour: Number(data.endHour) || 17,
              active: Boolean(data.active),
              bookingsCount: Number(data.bookingsCount) || 0,
              customFieldIds: Array.isArray(data.customFieldIds) ? data.customFieldIds : [],
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } as BookingLink;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        setBookingLinks(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, bookingsPath)
    );

    const teamPath = `workspaces/${wsId}/teamMembers`;
    const unsubTeam = onSnapshot(
      query(collection(db, 'workspaces', wsId, 'teamMembers'), limit(100)),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              name: data.name,
              email: data.email,
              role: data.role,
              monthlyQuota: Number(data.monthlyQuota) || 0,
              active: Boolean(data.active),
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } as TeamMember;
          })
          .sort((a, b) => b.monthlyQuota - a.monthlyQuota);
        setTeamMembers(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, teamPath)
    );

    return () => {
      unsubCompanies();
      unsubContacts();
      unsubDeals();
      unsubActivities();
      unsubCampaigns();
      unsubQuotes();
      unsubAutomations();
      unsubBookings();
      unsubTeam();
    };
  }, [authReady, user, activeWorkspaceId, readyWorkspaceId, workspaceHasPaidAccess, pageLimits, isDemoMode]);

  // Automatic cleanup check: wipe any legacy seeded/mock records or demo-vault links from real cloud accounts
  useEffect(() => {
    if (
      isDemoMode ||
      !authReady ||
      !user ||
      !activeWorkspaceId ||
      readyWorkspaceId !== activeWorkspaceId ||
      !workspace ||
      workspace.id !== activeWorkspaceId ||
      !canManageTeam(accessContext)
    ) {
      return;
    }
    const wsId = workspace.id;
    if (autoPurgedKeyRef.current === wsId) return;

    const hasSeededFlag = workspace.seeded === true;
    const hasDemoLinks = (workspace.fileLinks || []).some((l) => isDemoVaultFileLink(l));
    const hasSeededSubdocs =
      companies.some((r) => isSeededRecord('companies', r.id, r)) ||
      contacts.some((r) => isSeededRecord('contacts', r.id, r)) ||
      deals.some((r) => isSeededRecord('deals', r.id, r)) ||
      activities.some((r) => isSeededRecord('activities', r.id, r)) ||
      campaigns.some((r) => isSeededRecord('campaigns', r.id, r)) ||
      quotes.some((r) => isSeededRecord('quotes', r.id, r)) ||
      automations.some((r) => isSeededRecord('automations', r.id, r)) ||
      bookingLinks.some((r) => isSeededRecord('bookingLinks', r.id, r)) ||
      teamMembers.some((r) => isSeededRecord('teamMembers', r.id, r));

    if (!hasSeededFlag && !hasDemoLinks && !hasSeededSubdocs) {
      autoPurgedKeyRef.current = wsId;
      return;
    }

    autoPurgedKeyRef.current = wsId;
    let cancelled = false;

    async function runAutoPurge() {
      if (!user) return;
      try {
        const token = await user.getIdToken();
        const resp = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}/purge-seeded`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({}),
        });
        if (resp.ok || cancelled) return;
      } catch {
        // Fallback below if server lacks Admin SDK credentials
      }

      if (cancelled || !workspaceHasPaidAccess) return;
      try {
        for (const subcol of SEEDED_CRM_SUBCOLLECTIONS) {
          const snap = await getDocs(collection(db, 'workspaces', wsId, subcol));
          const toDelete = snap.docs.filter((d) => isSeededRecord(subcol, d.id, d.data()));
          for (let i = 0; i < toDelete.length; i += 400) {
            const batch = writeBatch(db);
            for (const d of toDelete.slice(i, i + 400)) {
              batch.delete(d.ref);
            }
            await batch.commit();
          }
        }
        const cleanedLinks = (workspace?.fileLinks || []).filter((l) => !isDemoVaultFileLink(l));
        await updateDoc(doc(db, 'workspaces', wsId), {
          seeded: false,
          ...(hasDemoLinks ? { fileLinks: cleanedLinks } : {}),
          updatedAt: serverTimestamp(),
        });
      } catch {
        // Best effort client fallback when permitted by pass rules
      }
    }

    void runAutoPurge();
    return () => {
      cancelled = true;
    };
  }, [
    isDemoMode,
    authReady,
    user,
    activeWorkspaceId,
    readyWorkspaceId,
    workspace,
    accessContext,
    workspaceHasPaidAccess,
    companies,
    contacts,
    deals,
    activities,
    campaigns,
    quotes,
    automations,
    bookingLinks,
    teamMembers,
  ]);

  // Subscribe to company inviteCodes ONLY for Company Admins (firestore.rules locks inviteCodes to company_admin)
  useEffect(() => {
    if (
      !authReady ||
      !user ||
      !activeWorkspaceId ||
      !workspace ||
      workspace.id !== activeWorkspaceId ||
      !canManageTeam(accessContext)
    ) {
      if (user && accessContext.isCompanyStaff) {
        setInviteCodes([]);
      }
      return;
    }
    const wsId = activeWorkspaceId;
    const invitesPath = `workspaces/${wsId}/inviteCodes`;
    const unsubInvites = onSnapshot(
      query(collection(db, 'workspaces', wsId, 'inviteCodes'), limit(100)),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              code: String(data.code || ''),
              email: String(data.email || ''),
              companyId: String(data.companyId || wsId),
              systemRole: 'company_staff' as const,
              status:
                data.status === 'accepted' || data.status === 'revoked' ? data.status : 'pending',
              invitedByUid: String(data.invitedByUid || wsId),
              invitedByEmail: String(data.invitedByEmail || ''),
              expiresAt: toDate(data.expiresAt),
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } as StaffInvite;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        setInviteCodes(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, invitesPath)
    );
    return () => unsubInvites();
  }, [authReady, user, activeWorkspaceId, workspace, accessContext]);

  // Subscribe to tamper-proof auditLogs ONLY for Company Admins & Platform Operators
  useEffect(() => {
    if (
      !authReady ||
      !user ||
      !activeWorkspaceId ||
      readyWorkspaceId !== activeWorkspaceId ||
      !workspace ||
      workspace.id !== activeWorkspaceId ||
      !canViewAuditLogs(accessContext)
    ) {
      if (user && accessContext.isCompanyStaff) {
        setAuditLogs([]);
      }
      return;
    }
    const wsId = activeWorkspaceId;
    const auditLogsPath = `workspaces/${wsId}/auditLogs`;
    const unsubAuditLogs = onSnapshot(
      query(collection(db, 'workspaces', wsId, 'auditLogs'), limit(pageLimits.auditLogs)),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              ownerId: data.ownerId,
              actorEmail: data.actorEmail || '',
              actorName: data.actorName || '',
              action: data.action,
              entityType: data.entityType,
              entityId: data.entityId || '',
              entityName: data.entityName || '',
              metadata:
                data.metadata && typeof data.metadata === 'object'
                  ? sanitizeAuditMetadata(data.metadata as Record<string, unknown>)
                  : {},
              createdAt: toDate(data.createdAt),
            } as AuditLogEntry;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        setAuditLogs(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, auditLogsPath)
    );
    return () => unsubAuditLogs();
  }, [authReady, user, activeWorkspaceId, readyWorkspaceId, workspace, accessContext, pageLimits.auditLogs]);

  // Subscribe to billing payments ledger ONLY for Company Admins & Platform Operators
  useEffect(() => {
    if (
      !authReady ||
      !user ||
      !activeWorkspaceId ||
      readyWorkspaceId !== activeWorkspaceId ||
      !workspace ||
      workspace.id !== activeWorkspaceId ||
      !canManageBilling(accessContext)
    ) {
      if (user && accessContext.isCompanyStaff) {
        setPayments([]);
      }
      return;
    }
    const wsId = activeWorkspaceId;
    const paymentsPath = `workspaces/${wsId}/payments`;
    const unsubPayments = onSnapshot(
      query(collection(db, 'workspaces', wsId, 'payments'), limit(100)),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            const tier = typeof data.tier === 'string' ? data.tier : 'starter';
            const kind: PaymentRecord['kind'] =
              data.kind === 'extra_seats' || data.addonType === 'extra_seats'
                ? 'extra_seats'
                : data.kind === 'refund' || data.type === 'refund' || data.status === 'refunded'
                  ? 'refund'
                  : data.kind === 'license' || data.type === 'license_redemption'
                    ? 'license'
                    : 'plan';
            const amountCents =
              typeof data.amountCents === 'number'
                ? data.amountCents
                : typeof data.amount === 'number'
                  ? Math.round(data.amount)
                  : 0;
            const status: PaymentRecord['status'] =
              data.status === 'refunded'
                ? 'refunded'
                : data.status === 'failed' || data.status === 'cancelled'
                  ? 'failed'
                  : 'succeeded';
            return {
              id: d.id,
              companyId: typeof data.companyId === 'string' ? data.companyId : wsId,
              workspaceId: typeof data.workspaceId === 'string' ? data.workspaceId : wsId,
              paymentId:
                typeof data.paymentId === 'string'
                  ? data.paymentId
                  : typeof data.providerPaymentId === 'string'
                    ? data.providerPaymentId
                    : d.id,
              kind,
              tier,
              planName:
                typeof data.planName === 'string'
                  ? data.planName
                  : typeof data.description === 'string'
                    ? data.description
                    : getPlanDisplayName(normalizeLegacyOrTierPlan(tier)),
              amountCents,
              currency: typeof data.currency === 'string' ? data.currency : 'USD',
              extraSeatsGranted: Math.max(
                0,
                Number(data.extraSeatsGranted ?? data.seatsGranted ?? data.extraSeatsAdded) || 0
              ),
              status,
              createdAt: toDate(data.createdAt),
            } satisfies PaymentRecord;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        setPayments(list);
      },
      () => {
        // Non-fatal if payments collection is empty or temporarily unavailable
      }
    );
    return () => unsubPayments();
  }, [authReady, user, activeWorkspaceId, readyWorkspaceId, workspace, accessContext]);

  // Subscribe to Outbound Webhooks & Delivery Logs strictly for Company Admins (with active pass)
  useEffect(() => {
    if (
      isDemoMode ||
      !authReady ||
      !user ||
      !activeWorkspaceId ||
      readyWorkspaceId !== activeWorkspaceId ||
      !workspace ||
      workspace.id !== activeWorkspaceId ||
      !workspaceHasPaidAccess ||
      !canManageTeam(accessContext)
    ) {
      if (user && accessContext.isCompanyStaff) {
        setWebhooks([]);
        setWebhookLogs([]);
      }
      return;
    }
    const wsId = activeWorkspaceId;
    const unsubWebhooks = onSnapshot(
      query(collection(db, 'workspaces', wsId, 'webhooks'), limit(25)),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            const rawEvents = Array.isArray(data.events) ? data.events : [];
            const validEvents = rawEvents.filter((ev): ev is WebhookEventType =>
              (WEBHOOK_EVENT_TYPES as readonly string[]).includes(String(ev))
            );
            return {
              id: d.id,
              ownerId: String(data.ownerId || ''),
              name: String(data.name || 'Webhook'),
              url: String(data.url || ''),
              enabled: Boolean(data.enabled),
              events: validEvents,
              signingSecret: typeof data.signingSecret === 'string' ? data.signingSecret : undefined,
              lastStatus: typeof data.lastStatus === 'number' ? data.lastStatus : null,
              lastTriggeredAt: data.lastTriggeredAt ? coerceDateOrNull(data.lastTriggeredAt) : null,
              createdAt: toDate(data.createdAt),
              updatedAt: toDate(data.updatedAt),
            } satisfies OutboundWebhookConfig;
          })
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        setWebhooks(list);
      },
      () => {
        // Non-fatal if webhooks collection is empty
      }
    );

    const unsubWebhookLogs = onSnapshot(
      query(collection(db, 'workspaces', wsId, 'webhookLogs'), limit(30)),
      (snap) => {
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              webhookId: String(data.webhookId || ''),
              webhookName: String(data.webhookName || 'Webhook'),
              event: String(data.event || 'webhook.test') as WebhookDeliveryLog['event'],
              url: String(data.url || ''),
              statusCode: Number(data.statusCode) || 0,
              ok: Boolean(data.ok),
              latencyMs: Number(data.latencyMs) || 0,
              responsePreview: String(data.responsePreview || ''),
              createdAt: toDate(data.createdAt),
            } satisfies WebhookDeliveryLog;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        setWebhookLogs(list);
      },
      () => {
        // Non-fatal if delivery logs collection is empty
      }
    );

    return () => {
      unsubWebhooks();
      unsubWebhookLogs();
    };
  }, [isDemoMode, authReady, user, activeWorkspaceId, readyWorkspaceId, workspace, workspaceHasPaidAccess, accessContext]);

  // Subscribe to pending inbound public form queue submissions
  useEffect(() => {
    if (
      isDemoMode ||
      !authReady ||
      !user ||
      !activeWorkspaceId ||
      readyWorkspaceId !== activeWorkspaceId ||
      !workspaceHasPaidAccess
    ) {
      setPendingQueueItems([]);
      return;
    }
    const wsId = activeWorkspaceId;
    const unsubQueue = onSnapshot(
      query(
        collection(db, 'workspaces', wsId, 'inbound_lead_queue'),
        where('status', '==', 'pending'),
        limit(25)
      ),
      (snap) => {
        const items: InboundLeadQueueItem[] = snap.docs.map((d) => {
          const data = d.data();
          return {
            id: d.id,
            workspaceId: String(data.workspaceId || wsId),
            formId: String(data.formId || ''),
            formName: typeof data.formName === 'string' ? data.formName : '',
            fullName: String(data.fullName || 'Inbound Lead'),
            email: String(data.email || ''),
            phone: typeof data.phone === 'string' ? data.phone : '',
            companyName: typeof data.companyName === 'string' ? data.companyName : '',
            message: typeof data.message === 'string' ? data.message : '',
            fields: sanitizeCustomValues(data.fields as Record<string, string> | undefined),
            status: 'pending',
            createdAt: toDate(data.createdAt),
          };
        });
        setPendingQueueItems(items);
      },
      () => {
        // Non-fatal if inbound queue is empty
      }
    );
    return () => unsubQueue();
  }, [isDemoMode, authReady, user, activeWorkspaceId, readyWorkspaceId, workspaceHasPaidAccess]);

  const ownerName = clampString(
    user?.displayName || user?.email?.split('@')[0] || 'Workspace Owner',
    FIELD_LIMITS.ownerName
  );

  const pipelines = workspace?.pipelines || DEFAULT_PIPELINES;
  const stages = pipelines[0]?.stages || workspace?.customStages || DEFAULT_PIPELINE_STAGES;

  const getPipelineStages = useCallback(
    (pipelineId?: string): PipelineStageConfig[] => {
      if (!pipelineId) return stages;
      return pipelines.find((p) => p.id === pipelineId)?.stages || stages;
    },
    [pipelines, stages]
  );

  const recordAuditLog = useCallback<CrmActions['recordAuditLog']>(
    async ({ action, entityType, entityId, entityName, metadata = {} }) => {
      const id = generateRecordId('log');
      const actorEmail = clampString(user?.email || 'local@workspace.crm', 200) || 'local@workspace.crm';
      const actorName = clampString(ownerName, 120) || 'Workspace User';
      const cleanEntityName = clampString(entityName, 200) || 'Unnamed entity';
      const cleanEntityId = clampString(entityId, 128);
      const sanitizedMetadata = sanitizeAuditMetadata(metadata);

      const payload = {
        ownerId: user?.uid || 'local',
        actorEmail,
        actorName,
        action,
        entityType,
        entityId: cleanEntityId,
        entityName: cleanEntityName,
        metadata: sanitizedMetadata,
      };

      if (!user) {
        setAuditLogs((prev) => [
          {
            id,
            ...payload,
            createdAt: new Date(),
          },
          ...prev,
        ].slice(0, 100));
        return;
      }

      const wsId = activeWorkspaceId || user.uid;
      const logPath = `workspaces/${wsId}/auditLogs/${id}`;
      try {
        await setDoc(doc(db, 'workspaces', wsId, 'auditLogs', id), {
          ...payload,
          createdAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, logPath);
      }
    },
    [user, activeWorkspaceId, ownerName]
  );

  const redeemInviteCode = useCallback<CrmActions['redeemInviteCode']>(
    async (rawCode) => {
      const cleaned = normalizeInviteCode(rawCode);
      if (!cleaned) {
        setInviteError('Enter a valid invite code (e.g. KST-XXXX).');
        return false;
      }
      if (cleaned.startsWith('KSTA-')) {
        if (!user) {
          setPendingPlatformInviteCode(cleaned);
          return false;
        }
        const res = await redeemPlatformAdminInviteWithUser(user, cleaned);
        if (!res.ok && res.error) {
          setInviteError(res.error);
        }
        return res.ok;
      }
      if (!user) {
        setPendingInviteCode(cleaned);
        return false;
      }
      const res = await redeemInviteCodeWithUser(user, cleaned);
      if (!res.ok && res.error) {
        setInviteError(res.error);
      }
      return res.ok;
    },
    [
      user,
      setPendingInviteCode,
      setPendingPlatformInviteCode,
      redeemInviteCodeWithUser,
      redeemPlatformAdminInviteWithUser,
    ]
  );

  const assertFirebaseConfigured = () => {
    if (!isFirebaseConfigured || !auth) {
      throw new Error(
        'Firebase client configuration (VITE_FIREBASE_*) is not set in .env yet. Configure your environment or use Live Demo Mode.'
      );
    }
  };

  const signInWithGoogle = useCallback(async () => {
    setAuthError(null);
    try {
      assertFirebaseConfigured();
      await signInWithPopup(auth, googleProvider);
      return true;
    } catch (err) {
      const msg = formatAuthError(err, 'Google');
      setAuthError(msg);
      throw new Error(msg);
    }
  }, []);

  const signInWithMicrosoft = useCallback(async () => {
    setAuthError(null);
    try {
      assertFirebaseConfigured();
      await signInWithPopup(auth, microsoftProvider);
      return true;
    } catch (err) {
      const msg = formatAuthError(err, 'Microsoft');
      setAuthError(msg);
      throw new Error(msg);
    }
  }, []);

  const signInWithEmail = useCallback<CrmActions['signInWithEmail']>(async (email, password) => {
    setAuthError(null);
    try {
      assertFirebaseConfigured();
      const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
      return { needsVerification: !cred.user.emailVerified };
    } catch (err) {
      const msg = formatAuthError(err);
      setAuthError(msg);
      throw new Error(msg);
    }
  }, []);

  const signUpWithEmail = useCallback<CrmActions['signUpWithEmail']>(
    async (fullName, email, password, inviteCode) => {
      setAuthError(null);
      assertFirebaseConfigured();
      if (inviteCode && inviteCode.trim()) {
        const normalizedInvite = normalizeInviteCode(inviteCode);
        if (!normalizedInvite) {
          throw new Error('Invite code format is invalid. Expected format like KST-ABCD1234.');
        }
        if (normalizedInvite.startsWith('KSTA-')) {
          setPendingPlatformInviteCode(normalizedInvite);
        } else {
          setPendingInviteCode(normalizedInvite);
        }
      }
      try {
        const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
        try {
          window.sessionStorage.setItem(`kestrel_pending_signup_${cred.user.uid}`, '1');
        } catch {
          // ignore storage errors
        }
        const cleanName = clampString(fullName.trim(), FIELD_LIMITS.ownerName);
        if (cleanName) {
          await updateProfile(cred.user, { displayName: cleanName });
        }
        if (!cred.user.emailVerified) {
          await sendEmailVerification(cred.user);
        }
        await cred.user.reload();
        setAuthUser(auth.currentUser);
        return { needsVerification: !cred.user.emailVerified };
      } catch (err) {
        const msg = formatAuthError(err);
        setAuthError(msg);
        throw new Error(msg);
      }
    },
    [setPendingInviteCode, setPendingPlatformInviteCode]
  );

  const sendPasswordReset = useCallback<CrmActions['sendPasswordReset']>(async (email) => {
    setAuthError(null);
    try {
      assertFirebaseConfigured();
      await sendPasswordResetEmail(auth, email.trim());
    } catch (err) {
      const msg = formatAuthError(err);
      setAuthError(msg);
      throw new Error(msg);
    }
  }, []);

  const resendVerificationEmail = useCallback<CrmActions['resendVerificationEmail']>(async () => {
    if (!isFirebaseConfigured || !auth?.currentUser) throw new Error('No signed-in account found.');
    try {
      await sendEmailVerification(auth.currentUser);
    } catch (err) {
      throw new Error(formatAuthError(err));
    }
  }, []);

  const refreshAuthUser = useCallback<CrmActions['refreshAuthUser']>(async () => {
    if (!isFirebaseConfigured || !auth?.currentUser) return false;
    await auth.currentUser.reload();
    await auth.currentUser.getIdToken(true);
    const refreshed = auth.currentUser;
    setAuthUser(refreshed);
    return Boolean(refreshed?.emailVerified);
  }, []);

  const signOut = useCallback(async () => {
    setAuthError(null);
    setInviteError(null);
    setInviteNotice(null);
    setActiveWorkspaceId(null);
    setMembershipRole(null);
    setPlatformOperatorRole(null);
    autoSyncRef.current?.destroy();
    clearInMemoryGoogleToken();
    clearByokApiKey();
    await fetch('/api/master/session', { method: 'DELETE' }).catch(() => undefined);
    const currentUid = isFirebaseConfigured && auth ? auth.currentUser?.uid : undefined;
    if (currentUid) {
      try {
        window.sessionStorage.removeItem(`kestrel_login_logged_${currentUid}`);
        window.sessionStorage.removeItem(`kestrel_pending_signup_${currentUid}`);
      } catch {
        // ignore storage errors
      }
    }
    if (isFirebaseConfigured && auth) {
      await firebaseSignOut(auth);
    }
  }, []);

  const pendingInvitesCount = useMemo(() => {
    const nowMs = Date.now();
    return inviteCodes.filter(
      (inv) => inv.status === 'pending' && inv.expiresAt.getTime() > nowMs
    ).length;
  }, [inviteCodes]);

  const billingSummary: WorkspaceBillingSummary = useMemo(
    () => computeWorkspaceBillingSummary(workspace, activeStaffCount, pendingInvitesCount),
    [workspace, activeStaffCount, pendingInvitesCount]
  );

  const isPassActiveRef = useRef(true);
  isPassActiveRef.current = isDemoMode || !user || billingSummary.isPlanActive;

  const assertActivePaidPlan = useCallback(
    (actionLabel = 'perform CRM actions') => {
      if (!isDemoMode && user && !isPassActiveRef.current) {
        throw new Error(
          `Your workspace pass is unpaid or expired. Purchase a pass in Pricing & Billing to ${actionLabel}.`
        );
      }
    },
    [isDemoMode, user]
  );

  const updateWorkspace = useCallback<CrmActions['updateWorkspace']>(
    async (patch) => {
      if (!workspace) return;
      const wsId = activeWorkspaceId || user?.uid;
      if (accessContext.isCompanyStaff) {
        const hasRestrictedPatch = Object.keys(patch).some(
          (k) =>
            k !== 'interfaceMode' &&
            k !== 'onboardingCompleted' &&
            k !== 'savedViews' &&
            k !== 'fileLinks'
        );
        if (hasRestrictedPatch) {
          throw new Error('Only Company Admins can modify workspace, storage, or visibility settings.');
        }
        const staffPatch: Partial<
          Pick<Workspace, 'interfaceMode' | 'onboardingCompleted' | 'savedViews' | 'fileLinks'>
        > = {};
        if (patch.interfaceMode !== undefined) staffPatch.interfaceMode = patch.interfaceMode;
        if (patch.onboardingCompleted !== undefined) {
          staffPatch.onboardingCompleted = patch.onboardingCompleted;
        }
        if (patch.savedViews !== undefined) {
          staffPatch.savedViews = sanitizeSavedViews(patch.savedViews);
        }
        if (patch.fileLinks !== undefined) {
          assertActivePaidPlan('update files');
          staffPatch.fileLinks = sanitizeFileLinks(patch.fileLinks);
        }
        if (!user || !wsId) {
          setWorkspace({ ...workspace, ...staffPatch, updatedAt: new Date() });
          return;
        }
        const path = `workspaces/${wsId}`;
        try {
          await updateDoc(doc(db, 'workspaces', wsId), {
            ...staffPatch,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, path);
        }
        return;
      }

      if (
        patch.fileLinks !== undefined ||
        patch.customStages !== undefined ||
        patch.pipelines !== undefined ||
        patch.customFields !== undefined ||
        patch.serviceCatalog !== undefined ||
        patch.savedViews !== undefined ||
        patch.dashboardLayout !== undefined ||
        patch.staffVisibilityMode !== undefined
      ) {
        assertActivePaidPlan('update workspace configuration or files');
      }

      const updatePayload: Record<string, unknown> = {};
      if (patch.name !== undefined) {
        updatePayload.name =
          clampString(patch.name, FIELD_LIMITS.workspaceName) || workspace.name;
      }
      if (patch.industry !== undefined) {
        updatePayload.industry =
          clampString(patch.industry, FIELD_LIMITS.industry) || workspace.industry;
      }
      const nextWorkspaceCurrency =
        patch.baseCurrency !== undefined || patch.currency !== undefined
          ? normalizeCurrencyCode(
              patch.baseCurrency ?? patch.currency,
              workspace.baseCurrency || workspace.currency || 'USD'
            )
          : undefined;
      if (nextWorkspaceCurrency !== undefined) {
        updatePayload.currency = nextWorkspaceCurrency;
        updatePayload.baseCurrency = nextWorkspaceCurrency;
      }
      if (patch.monthlyGoal !== undefined) {
        const goalCurrency =
          nextWorkspaceCurrency || workspace.baseCurrency || workspace.currency || 'USD';
        updatePayload.monthlyGoal = roundCurrencyAmount(
          Math.max(0, Math.min(1000000000, Number(patch.monthlyGoal) || 0)),
          goalCurrency
        );
      }
      if (patch.interfaceMode !== undefined) {
        updatePayload.interfaceMode =
          patch.interfaceMode === 'simple' ? 'simple' : 'complete';
      }
      if (patch.pipelines !== undefined) {
        const nextPipelines = sanitizePipelines(
          patch.pipelines,
          patch.customStages ?? workspace.customStages
        );
        updatePayload.pipelines = nextPipelines;
        updatePayload.customStages =
          patch.customStages !== undefined
            ? sanitizeStages(patch.customStages)
            : nextPipelines[0]?.stages || workspace.customStages;
      } else if (patch.customStages !== undefined) {
        updatePayload.customStages = sanitizeStages(patch.customStages);
      }
      if (patch.customFields !== undefined) {
        updatePayload.customFields = sanitizeCustomFields(patch.customFields);
      }
      if (patch.serviceCatalog !== undefined) {
        updatePayload.serviceCatalog = sanitizeServiceCatalog(patch.serviceCatalog);
      }
      if (patch.savedViews !== undefined) {
        updatePayload.savedViews = sanitizeSavedViews(patch.savedViews);
      }
      if (patch.fileLinks !== undefined) {
        updatePayload.fileLinks = sanitizeFileLinks(patch.fileLinks);
      }
      if (patch.dashboardLayout !== undefined) {
        updatePayload.dashboardLayout = sanitizeDashboardLayout(patch.dashboardLayout);
      }
      if (patch.defaultCountryCode !== undefined) {
        updatePayload.defaultCountryCode =
          clampString(patch.defaultCountryCode, 8) || '+1';
      }
      if (patch.onboardingCompleted !== undefined) {
        updatePayload.onboardingCompleted = Boolean(patch.onboardingCompleted);
      }
      if (patch.onboardingSetupCompleted !== undefined) {
        updatePayload.onboardingSetupCompleted = Boolean(patch.onboardingSetupCompleted);
      }
      if (
        patch.teamSizeBand === 'just-me' ||
        patch.teamSizeBand === '2-5' ||
        patch.teamSizeBand === '6-15' ||
        patch.teamSizeBand === '15+'
      ) {
        updatePayload.teamSizeBand = patch.teamSizeBand;
      }
      if (patch.storageProvider !== undefined) {
        updatePayload.storageProvider = patch.storageProvider;
      }
      if (patch.staffVisibilityMode !== undefined) {
        updatePayload.staffVisibilityMode =
          patch.staffVisibilityMode === 'assigned' ? 'assigned' : 'all';
      }

      if (Object.keys(updatePayload).length === 0) {
        return;
      }

      if (!user || !wsId) {
        if (updatePayload.dashboardLayout && typeof window !== 'undefined') {
          try {
            window.sessionStorage.setItem(
              DEMO_DASHBOARD_LAYOUT_KEY,
              JSON.stringify(updatePayload.dashboardLayout)
            );
          } catch {
            // Ignore session storage errors
          }
        }
        setWorkspace({
          ...workspace,
          ...(updatePayload as Partial<Workspace>),
          updatedAt: new Date(),
        });
        return;
      }
      const path = `workspaces/${wsId}`;
      const effectiveName =
        typeof updatePayload.name === 'string' ? updatePayload.name : workspace.name;
      const effectiveStorageProvider =
        typeof updatePayload.storageProvider === 'string'
          ? updatePayload.storageProvider
          : workspace.storageProvider ?? activeStorageProvider;
      try {
        await updateDoc(doc(db, 'workspaces', wsId), {
          ...updatePayload,
          updatedAt: serverTimestamp(),
        });
        if (patch.storageProvider !== undefined && patch.storageProvider !== workspace.storageProvider) {
          void recordAuditLog({
            action: 'BYOS_UPDATED',
            entityType: 'settings',
            entityId: effectiveStorageProvider,
            entityName: `Storage provider set to ${effectiveStorageProvider}`,
            metadata: { storageProvider: effectiveStorageProvider },
          });
        } else if (
          patch.name !== undefined ||
          patch.currency !== undefined ||
          patch.baseCurrency !== undefined ||
          patch.monthlyGoal !== undefined ||
          patch.staffVisibilityMode !== undefined ||
          patch.pipelines !== undefined ||
          patch.customStages !== undefined ||
          patch.customFields !== undefined
        ) {
          void recordAuditLog({
            action: 'SETTINGS_UPDATED',
            entityType: 'settings',
            entityId: wsId,
            entityName: effectiveName,
            metadata: { changedKeys: Object.keys(patch).join(', ') },
          });
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, workspace, activeStorageProvider, accessContext, assertActivePaidPlan, recordAuditLog]
  );

  const setInterfaceMode = useCallback<CrmActions['setInterfaceMode']>(
    async (mode) => {
      await updateWorkspace({ interfaceMode: mode });
    },
    [updateWorkspace]
  );

  const updateCustomStages = useCallback<CrmActions['updateCustomStages']>(
    async (nextStages, pipelineId = 'pipe_sales') => {
      const sanitized = sanitizeStages(nextStages);
      const nextPipelines = pipelines.map((p) =>
        p.id === pipelineId ? { ...p, stages: sanitized } : p
      );
      await updateWorkspace({
        pipelines: nextPipelines,
        customStages: nextPipelines[0]?.stages || sanitized,
      });
    },
    [pipelines, updateWorkspace]
  );

  const updatePipelines = useCallback<CrmActions['updatePipelines']>(
    async (nextPipelines) => {
      const sanitized = sanitizePipelines(nextPipelines);
      await updateWorkspace({
        pipelines: sanitized,
        customStages: sanitized[0]?.stages || DEFAULT_PIPELINE_STAGES,
      });
    },
    [updateWorkspace]
  );

  const updateCustomFields = useCallback<CrmActions['updateCustomFields']>(
    async (nextFields) => {
      await updateWorkspace({ customFields: nextFields });
    },
    [updateWorkspace]
  );

  const updateServiceCatalog = useCallback<CrmActions['updateServiceCatalog']>(
    async (items) => {
      await updateWorkspace({ serviceCatalog: sanitizeServiceCatalog(items) });
    },
    [updateWorkspace]
  );

  const updateSavedViews = useCallback<CrmActions['updateSavedViews']>(
    async (views) => {
      await updateWorkspace({ savedViews: sanitizeSavedViews(views) });
    },
    [updateWorkspace]
  );

  const updateFileLinks = useCallback<CrmActions['updateFileLinks']>(
    async (links) => {
      await updateWorkspace({ fileLinks: sanitizeFileLinks(links) });
    },
    [updateWorkspace]
  );

  const updateDashboardLayout = useCallback<CrmActions['updateDashboardLayout']>(
    async (nextLayout) => {
      await updateWorkspace({ dashboardLayout: nextLayout });
    },
    [updateWorkspace]
  );

  const createCompany = useCallback<CrmActions['createCompany']>(
    async (input) => {
      assertActivePaidPlan('create companies');
      const id = generateRecordId('cmp');
      const payload = {
        ownerId: user?.uid || 'local',
        ownerName,
        name: clampString(input.name, FIELD_LIMITS.companyName) || 'Untitled Company',
        domain: clampString(input.domain, FIELD_LIMITS.domain),
        industry: clampString(input.industry, FIELD_LIMITS.industry) || 'General',
        size: input.size,
        annualRevenue: Math.max(0, Math.min(10000000000, Number(input.annualRevenue) || 0)),
        phone: clampString(input.phone, FIELD_LIMITS.phone),
        city: clampString(input.city, FIELD_LIMITS.cityCountry),
        country: clampString(input.country, FIELD_LIMITS.cityCountry),
        accountType: input.accountType,
        notes: clampString(input.notes, FIELD_LIMITS.notes),
        customValues: sanitizeCustomValues(input.customValues),
      };
      if (!user) {
        const now = new Date();
        setCompanies((prev) =>
          [...prev, { id, ...payload, createdAt: now, updatedAt: now }].sort((a, b) =>
            a.name.localeCompare(b.name)
          )
        );
        return id;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/companies/${id}`;
      try {
        await setDoc(doc(db, 'workspaces', wsId, 'companies', id), {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return id;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
      }
    },
    [user, activeWorkspaceId, ownerName]
  );

  const updateCompany = useCallback<CrmActions['updateCompany']>(
    async (id, patch) => {
      assertActivePaidPlan('update companies');
      const existing = companies.find((c) => c.id === id);
      if (!existing) return;
      const updatedFields = {
        name: clampString(patch.name ?? existing.name, FIELD_LIMITS.companyName) || existing.name,
        domain: clampString(patch.domain ?? existing.domain, FIELD_LIMITS.domain),
        industry:
          clampString(patch.industry ?? existing.industry, FIELD_LIMITS.industry) ||
          existing.industry,
        size: patch.size ?? existing.size,
        annualRevenue: Math.max(
          0,
          Math.min(10000000000, Number(patch.annualRevenue ?? existing.annualRevenue) || 0)
        ),
        phone: clampString(patch.phone ?? existing.phone, FIELD_LIMITS.phone),
        city: clampString(patch.city ?? existing.city, FIELD_LIMITS.cityCountry),
        country: clampString(patch.country ?? existing.country, FIELD_LIMITS.cityCountry),
        accountType: patch.accountType ?? existing.accountType,
        notes: clampString(patch.notes ?? existing.notes, FIELD_LIMITS.notes),
        customValues: sanitizeCustomValues(patch.customValues ?? existing.customValues),
      };
      if (!user) {
        setCompanies((prev) =>
          prev.map((c) => (c.id === id ? { ...c, ...updatedFields, updatedAt: new Date() } : c))
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/companies/${id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'companies', id), {
          ...updatedFields,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, companies]
  );

  const deleteCompany = useCallback<CrmActions['deleteCompany']>(
    async (id) => {
      assertActivePaidPlan('delete companies');
      const target = companies.find((c) => c.id === id);
      if (!target || target.deletedAt) return;
      const companyName = target.name || id;
      const deletedAt = new Date().toISOString();

      if (!user) {
        setCompanies((prev) =>
          prev.map((c) => (c.id === id ? { ...c, deletedAt, updatedAt: new Date() } : c))
        );
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const path = `workspaces/${wsId}/companies/${id}`;
        try {
          await updateDoc(doc(db, 'workspaces', wsId, 'companies', id), {
            deletedAt,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, path);
        }
      }

      await recordAuditLog({
        action: 'COMPANY_DELETED',
        entityType: 'company',
        entityId: id,
        entityName: companyName,
        metadata: {
          industry: target.industry || '',
          accountType: target.accountType || '',
          softDeleted: true,
        },
      });
    },
    [user, activeWorkspaceId, companies, recordAuditLog]
  );

  const createActivity = useCallback<CrmActions['createActivity']>(
    async (input) => {
      assertActivePaidPlan('create activities');
      const id = generateRecordId('act');
      const payload = {
        ownerId: user?.uid || 'local',
        ownerName,
        type: input.type,
        subject: clampString(input.subject, FIELD_LIMITS.subject) || 'Follow-up activity',
        body: clampString(input.body, FIELD_LIMITS.activityBody),
        status: input.status,
        priority: input.priority,
        dueDate: clampString(input.dueDate || todayISO(), 20),
        outcome: clampString(input.outcome, FIELD_LIMITS.outcome),
        contactId: clampString(input.contactId, 128),
        contactName: clampString(input.contactName, FIELD_LIMITS.companyName),
        companyId: clampString(input.companyId, 128),
        companyName: clampString(input.companyName, FIELD_LIMITS.companyName),
        dealId: clampString(input.dealId, 128),
        dealTitle: clampString(input.dealTitle, FIELD_LIMITS.title),
      };
      if (!user) {
        const now = new Date();
        setActivities((prev) =>
          [{ id, ...payload, createdAt: now, updatedAt: now }, ...prev].sort((a, b) =>
            a.dueDate.localeCompare(b.dueDate)
          )
        );
        return id;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/activities/${id}`;
      try {
        await setDoc(doc(db, 'workspaces', wsId, 'activities', id), {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return id;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
      }
    },
    [user, activeWorkspaceId, ownerName]
  );

  const updateContact = useCallback<CrmActions['updateContact']>(
    async (id, patch) => {
      assertActivePaidPlan('update contacts');
      const existing = contacts.find((c) => c.id === id);
      if (!existing) return;
      const tags = (patch.tags ?? existing.tags)
        .map((t) => clampString(t, FIELD_LIMITS.tag))
        .filter(Boolean)
        .slice(0, FIELD_LIMITS.maxTags);
      const updatedFields = {
        firstName:
          clampString(patch.firstName ?? existing.firstName, FIELD_LIMITS.firstName) ||
          existing.firstName,
        lastName:
          clampString(patch.lastName ?? existing.lastName, FIELD_LIMITS.lastName) ||
          existing.lastName,
        email: (() => {
          const next = clampString(patch.email ?? existing.email, FIELD_LIMITS.email);
          return next.length >= 3 ? next : existing.email;
        })(),
        phone: clampString(patch.phone ?? existing.phone, FIELD_LIMITS.phone),
        jobTitle: clampString(patch.jobTitle ?? existing.jobTitle, FIELD_LIMITS.jobTitle),
        companyId: clampString(patch.companyId ?? existing.companyId, 128),
        companyName: clampString(
          patch.companyName ?? existing.companyName,
          FIELD_LIMITS.companyName
        ),
        lifecycleStage: patch.lifecycleStage ?? existing.lifecycleStage,
        leadStatus: patch.leadStatus ?? existing.leadStatus,
        leadScore: Math.max(
          0,
          Math.min(100, Math.round(Number(patch.leadScore ?? existing.leadScore) || 0))
        ),
        source: patch.source ?? existing.source,
        tags,
        notes: clampString(patch.notes ?? existing.notes, FIELD_LIMITS.notes),
        lastContactedAt: clampString(patch.lastContactedAt ?? existing.lastContactedAt, 40),
        customValues: sanitizeCustomValues(patch.customValues ?? existing.customValues),
      };
      if (!user) {
        setContacts((prev) =>
          prev.map((c) => (c.id === id ? { ...c, ...updatedFields, updatedAt: new Date() } : c))
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/contacts/${id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'contacts', id), {
          ...updatedFields,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, contacts]
  );

  const incrementAutomationRun = useCallback(
    async (rule: AutomationRule) => {
      const nextCount = rule.runCount + 1;
      const lastRunAt = new Date().toISOString();
      if (!user) {
        setAutomations((prev) =>
          prev.map((r) =>
            r.id === rule.id
              ? { ...r, runCount: nextCount, lastRunAt, updatedAt: new Date() }
              : r
          )
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/automations/${rule.id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'automations', rule.id), {
          enabled: rule.enabled,
          runCount: nextCount,
          lastRunAt,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId]
  );

  const dispatchOutboundWebhooks = useCallback(
    async (event: WebhookEventType, payload: Record<string, unknown>) => {
      const matching = webhooks.filter((w) => w.enabled && w.events.includes(event));
      if (matching.length === 0) return;

      if (!user) {
        const now = new Date();
        const previewLogs: WebhookDeliveryLog[] = matching.map((wh) => ({
          id: generateRecordId('whlog'),
          webhookId: wh.id,
          webhookName: wh.name,
          event,
          url: wh.url,
          statusCode: 200,
          ok: true,
          latencyMs: 38,
          responsePreview: 'Demo Mode preview — sign in with a verified account for live HTTPS delivery.',
          createdAt: now,
        }));
        setWebhookLogs((prev) => [...previewLogs, ...prev].slice(0, 30));
        setWebhooks((prev) =>
          prev.map((wh) =>
            wh.enabled && wh.events.includes(event)
              ? { ...wh, lastStatus: 200, lastTriggeredAt: now }
              : wh
          )
        );
        return;
      }

      if (!canManageTeam(accessContext) || !workspaceHasPaidAccess) {
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      let idToken = '';
      try {
        idToken = await user.getIdToken();
      } catch {
        return;
      }

      for (const wh of matching) {
        try {
          const resp = await fetch('/api/webhooks/outbound/dispatch', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              workspaceId: wsId,
              webhookId: wh.id,
              webhookName: wh.name,
              url: wh.url,
              event,
              ...(wh.signingSecret ? { signingSecret: wh.signingSecret } : {}),
              payload,
            }),
          });
          const data = (await resp.json().catch(() => ({}))) as {
            ok?: boolean;
            error?: string;
            delivery?: {
              ok: boolean;
              statusCode: number;
              latencyMs: number;
              responsePreview: string;
            };
          };
          const statusCode = data.delivery?.statusCode ?? (resp.ok ? 200 : resp.status);
          const ok = Boolean(data.delivery?.ok ?? resp.ok);
          const latencyMs = Math.max(0, Math.round(data.delivery?.latencyMs ?? 0));
          const responsePreview = clampString(
            data.delivery?.responsePreview || data.error || `HTTP ${statusCode}`,
            400
          );

          const logId = generateRecordId('whlog');
          await setDoc(doc(db, 'workspaces', wsId, 'webhookLogs', logId), {
            webhookId: wh.id,
            webhookName: clampString(wh.name, 120) || 'Webhook',
            event,
            url: clampString(wh.url, 500),
            statusCode: Math.max(0, Math.min(999, statusCode)),
            ok,
            latencyMs: Math.max(0, Math.min(120000, latencyMs)),
            responsePreview,
            createdAt: serverTimestamp(),
          }).catch(() => undefined);

          await updateDoc(doc(db, 'workspaces', wsId, 'webhooks', wh.id), {
            lastStatus: Math.max(0, Math.min(999, statusCode)),
            lastTriggeredAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          }).catch(() => undefined);
        } catch {
          // Outbound webhook failures never block primary CRM saves
        }
      }
    },
    [webhooks, user, activeWorkspaceId, accessContext, workspaceHasPaidAccess]
  );

  const createQuote = useCallback<CrmActions['createQuote']>(
    async (input) => {
      assertActivePaidPlan('create quotes or invoices');
      const id = generateRecordId('qt');
      const baseCurrency = normalizeCurrencyCode(
        workspace?.baseCurrency ?? workspace?.currency,
        'USD'
      );
      const quoteCurrency = isValidIsoCurrencyCode(input.currencyCode)
        ? normalizeCurrencyCode(input.currencyCode, baseCurrency)
        : baseCurrency;
      const items = sanitizeQuoteItems(input.items, quoteCurrency);
      const taxRate = Math.max(0, Math.min(100, Number(input.taxRate) || 0));
      const discount = roundCurrencyAmount(
        Math.max(0, Math.min(1000000000, Number(input.discount) || 0)),
        quoteCurrency
      );
      const total = computeQuoteTotal(items, taxRate, discount, quoteCurrency);
      const explicitFx = sanitizeExchangeRateSnapshot(input.exchangeRateSnapshot);
      const fxSnapshot =
        quoteCurrency !== baseCurrency
          ? explicitFx || {
              rateToBase: getBaselineRateToBase(quoteCurrency, baseCurrency),
              baseCurrency,
              capturedAt: new Date().toISOString(),
            }
          : undefined;
      const payload = {
        ownerId: user?.uid || 'local',
        ownerName,
        number: clampString(input.number || `QT-${Math.floor(1000 + Math.random() * 8999)}`, 40),
        kind: input.kind,
        title: clampString(input.title, FIELD_LIMITS.title) || 'Untitled Proposal',
        dealId: clampString(input.dealId, 128),
        dealTitle: clampString(input.dealTitle, FIELD_LIMITS.title),
        companyId: clampString(input.companyId, 128),
        companyName: clampString(input.companyName, FIELD_LIMITS.companyName),
        contactId: clampString(input.contactId, 128),
        contactName: clampString(input.contactName, FIELD_LIMITS.companyName),
        status: input.status,
        issueDate: clampString(input.issueDate || todayISO(), 20),
        dueDate: clampString(input.dueDate || offsetDaysISO(14), 20),
        taxRate,
        discount,
        items,
        total,
        currencyCode: quoteCurrency,
        ...(fxSnapshot ? { exchangeRateSnapshot: fxSnapshot } : {}),
        notes: clampString(input.notes, FIELD_LIMITS.notes),
      };
      if (!user) {
        const now = new Date();
        setQuotes((prev) => [{ id, ...payload, createdAt: now, updatedAt: now }, ...prev]);
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const path = `workspaces/${wsId}/quotes/${id}`;
        try {
          await setDoc(doc(db, 'workspaces', wsId, 'quotes', id), {
            ...payload,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, path);
        }
      }
      void dispatchOutboundWebhooks('quote.created', {
        quoteId: id,
        number: payload.number,
        kind: payload.kind,
        title: payload.title,
        total: payload.total,
        currencyCode: payload.currencyCode,
        dealId: payload.dealId,
        contactName: payload.contactName,
        companyName: payload.companyName,
      });
      return id;
    },
    [user, activeWorkspaceId, ownerName, workspace?.baseCurrency, workspace?.currency, assertActivePaidPlan, dispatchOutboundWebhooks]
  );

  const runMatchingAutomations = useCallback(
    async (
      trigger: AutomationRule['trigger'],
      triggerMatchValue: string,
      ctx: {
        contactId?: string;
        contactName?: string;
        companyId?: string;
        companyName?: string;
        dealId?: string;
        dealTitle?: string;
        dealValue?: number;
        currencyCode?: CurrencyCode;
        exchangeRateSnapshot?: Deal['exchangeRateSnapshot'];
      }
    ) => {
      const matching = automations.filter(
        (rule) =>
          rule.enabled &&
          rule.trigger === trigger &&
          (rule.triggerValue === 'Any' ||
            !rule.triggerValue ||
            rule.triggerValue.toLowerCase() === triggerMatchValue.toLowerCase())
      );

      for (const rule of matching) {
        if (rule.actionType === 'create_task') {
          await createActivity({
            type: 'Task',
            subject: rule.actionParam || `Automated follow-up (${rule.name})`,
            body: `Triggered automatically by workflow "${rule.name}".`,
            status: 'Open',
            priority: 'High',
            dueDate: offsetDaysISO(1),
            outcome: '',
            contactId: ctx.contactId || '',
            contactName: ctx.contactName || '',
            companyId: ctx.companyId || '',
            companyName: ctx.companyName || '',
            dealId: ctx.dealId || '',
            dealTitle: ctx.dealTitle || '',
          });
        } else if (rule.actionType === 'bump_lead_score' && ctx.contactId) {
          const targetContact = contacts.find((c) => c.id === ctx.contactId);
          const delta = Math.max(1, Math.min(50, Number(rule.actionParam) || 15));
          if (targetContact) {
            await updateContact(targetContact.id, {
              leadScore: Math.min(100, targetContact.leadScore + delta),
            });
          }
        } else if (rule.actionType === 'create_invoice' && ctx.dealId) {
          const dealCurr = ctx.currencyCode;
          const unitPrice = roundCurrencyAmount(ctx.dealValue || 1000, dealCurr || 'USD');
          await createQuote({
            number: `INV-${Math.floor(2000 + Math.random() * 7999)}`,
            kind: 'Invoice',
            title: `${ctx.dealTitle || 'Deal'} Invoice`,
            dealId: ctx.dealId,
            dealTitle: ctx.dealTitle || '',
            companyId: ctx.companyId || '',
            companyName: ctx.companyName || '',
            contactId: ctx.contactId || '',
            contactName: ctx.contactName || '',
            status: 'Draft',
            issueDate: todayISO(),
            dueDate: offsetDaysISO(14),
            taxRate: 0,
            discount: 0,
            items: [
              {
                id: 'qi_auto',
                description: ctx.dealTitle || 'Contracted services',
                quantity: 1,
                unitPrice,
              },
            ],
            total: unitPrice,
            ...(dealCurr ? { currencyCode: dealCurr } : {}),
            ...(ctx.exchangeRateSnapshot ? { exchangeRateSnapshot: ctx.exchangeRateSnapshot } : {}),
            notes: `Auto-generated by workflow "${rule.name}".`,
          });
        } else if (rule.actionType === 'send_template' && ctx.contactId) {
          await createActivity({
            type: 'Email',
            subject: rule.actionParam || 'Automated workflow message',
            body: `Workflow "${rule.name}" logged automated outreach touchpoint.`,
            status: 'Completed',
            priority: 'Medium',
            dueDate: todayISO(),
            outcome: 'Workflow Sent',
            contactId: ctx.contactId,
            contactName: ctx.contactName || '',
            companyId: ctx.companyId || '',
            companyName: ctx.companyName || '',
            dealId: ctx.dealId || '',
            dealTitle: ctx.dealTitle || '',
          });
        } else if (rule.actionType === 'mark_deal_won' && ctx.dealId) {
          const targetDeal = deals.find((d) => d.id === ctx.dealId && !d.deletedAt);
          if (targetDeal && targetDeal.status === 'Open') {
            const targetStages = getPipelineStages(targetDeal.pipelineId);
            const wonStage =
              targetStages.find((s) => s.kind === 'won') ||
              { stage: 'Closed Won', defaultProbability: 100 };
            if (!user) {
              setDeals((prev) =>
                prev.map((d) =>
                  d.id === targetDeal.id
                    ? {
                        ...d,
                        stage: wonStage.stage,
                        probability: 100,
                        status: 'Won',
                        updatedAt: new Date(),
                      }
                    : d
                )
              );
            } else {
              const wsId = activeWorkspaceId || user.uid;
              await updateDoc(doc(db, 'workspaces', wsId, 'deals', targetDeal.id), {
                stage: wonStage.stage,
                probability: 100,
                status: 'Won',
                lostReason: targetDeal.lostReason || '',
                updatedAt: serverTimestamp(),
              }).catch(() => undefined);
            }
            void dispatchOutboundWebhooks('deal.won', {
              dealId: targetDeal.id,
              title: targetDeal.title,
              value: targetDeal.value,
              currencyCode: targetDeal.currencyCode || 'USD',
              stage: wonStage.stage,
              contactId: targetDeal.contactId,
              contactName: targetDeal.contactName,
              companyId: targetDeal.companyId,
              companyName: targetDeal.companyName,
            });
            // Fire matching deal_won rules (without risking quote_accepted loops)
            const wonRules = automations.filter(
              (r) => r.enabled && r.trigger === 'deal_won' && r.actionType !== 'mark_deal_won'
            );
            for (const wr of wonRules) {
              if (wr.actionType === 'create_task') {
                await createActivity({
                  type: 'Task',
                  subject: wr.actionParam || `Onboarding kickoff for ${targetDeal.title}`,
                  body: `Triggered automatically by workflow "${wr.name}".`,
                  status: 'Open',
                  priority: 'High',
                  dueDate: offsetDaysISO(1),
                  outcome: '',
                  contactId: targetDeal.contactId,
                  contactName: targetDeal.contactName,
                  companyId: targetDeal.companyId,
                  companyName: targetDeal.companyName,
                  dealId: targetDeal.id,
                  dealTitle: targetDeal.title,
                });
              }
              await incrementAutomationRun(wr);
            }
          }
        }

        await incrementAutomationRun(rule);
      }
    },
    [
      automations,
      contacts,
      deals,
      user,
      activeWorkspaceId,
      getPipelineStages,
      createActivity,
      updateContact,
      createQuote,
      incrementAutomationRun,
      dispatchOutboundWebhooks,
    ]
  );

  const createContact = useCallback<CrmActions['createContact']>(
    async (input) => {
      assertActivePaidPlan('create contacts');
      const id = generateRecordId('cnt');
      const tags = (input.tags || [])
        .map((t) => clampString(t, FIELD_LIMITS.tag))
        .filter(Boolean)
        .slice(0, FIELD_LIMITS.maxTags);
      const payload = {
        ownerId: user?.uid || 'local',
        ownerName,
        firstName: clampString(input.firstName, FIELD_LIMITS.firstName) || 'Unknown',
        lastName: clampString(input.lastName, FIELD_LIMITS.lastName) || 'Contact',
        email: (() => {
          const next = clampString(input.email, FIELD_LIMITS.email);
          return next.length >= 3 ? next : 'contact@example.com';
        })(),
        phone: clampString(input.phone, FIELD_LIMITS.phone),
        jobTitle: clampString(input.jobTitle, FIELD_LIMITS.jobTitle),
        companyId: clampString(input.companyId, 128),
        companyName: clampString(input.companyName, FIELD_LIMITS.companyName),
        lifecycleStage: input.lifecycleStage,
        leadStatus: input.leadStatus,
        leadScore: Math.max(0, Math.min(100, Math.round(Number(input.leadScore) || 0))),
        source: input.source,
        tags,
        notes: clampString(input.notes, FIELD_LIMITS.notes),
        lastContactedAt: clampString(input.lastContactedAt || todayISO(), 40),
        customValues: sanitizeCustomValues(input.customValues),
      };
      if (!user) {
        const now = new Date();
        setContacts((prev) => [{ id, ...payload, createdAt: now, updatedAt: now }, ...prev]);
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const path = `workspaces/${wsId}/contacts/${id}`;
        try {
          await setDoc(doc(db, 'workspaces', wsId, 'contacts', id), {
            ...payload,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, path);
        }
      }
      await runMatchingAutomations('contact_created', 'Any', {
        contactId: id,
        contactName: `${payload.firstName} ${payload.lastName}`,
        companyId: payload.companyId,
        companyName: payload.companyName,
      });
      void dispatchOutboundWebhooks('contact.created', {
        contactId: id,
        fullName: `${payload.firstName} ${payload.lastName}`,
        email: payload.email,
        phone: payload.phone,
        companyName: payload.companyName,
        source: payload.source,
      });
      return id;
    },
    [user, activeWorkspaceId, ownerName, runMatchingAutomations, dispatchOutboundWebhooks, assertActivePaidPlan]
  );

  const deleteContact = useCallback<CrmActions['deleteContact']>(
    async (id) => {
      assertActivePaidPlan('delete contacts');
      const target = contacts.find((c) => c.id === id);
      if (!target || target.deletedAt) return;
      const fullName = `${target.firstName} ${target.lastName}`.trim() || id;
      const deletedAt = new Date().toISOString();

      if (!user) {
        setContacts((prev) =>
          prev.map((c) => (c.id === id ? { ...c, deletedAt, updatedAt: new Date() } : c))
        );
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const path = `workspaces/${wsId}/contacts/${id}`;
        try {
          await updateDoc(doc(db, 'workspaces', wsId, 'contacts', id), {
            deletedAt,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, path);
        }
      }

      await recordAuditLog({
        action: 'CONTACT_DELETED',
        entityType: 'contact',
        entityId: id,
        entityName: fullName,
        metadata: {
          email: target.email || '',
          companyName: target.companyName || '',
          lifecycleStage: target.lifecycleStage || '',
          softDeleted: true,
        },
      });
    },
    [user, activeWorkspaceId, contacts, recordAuditLog]
  );

  const importContactsBulk = useCallback<CrmActions['importContactsBulk']>(
    async (rows) => {
      assertActivePaidPlan('import contacts');
      if (rows.length === 0) return 0;
      const sliced = rows.slice(0, 500);
      let importedCount = 0;
      if (!user) {
        const now = new Date();
        const created: Contact[] = sliced.map((row) => ({
          id: generateRecordId('cnt'),
          ownerId: 'local',
          ownerName,
          firstName: clampString(row.firstName, FIELD_LIMITS.firstName) || 'Imported',
          lastName: clampString(row.lastName, FIELD_LIMITS.lastName) || 'Lead',
          email: clampString(row.email, FIELD_LIMITS.email) || 'lead@example.com',
          phone: clampString(row.phone, FIELD_LIMITS.phone),
          jobTitle: clampString(row.jobTitle, FIELD_LIMITS.jobTitle),
          companyId: clampString(row.companyId, 128),
          companyName: clampString(row.companyName, FIELD_LIMITS.companyName),
          lifecycleStage: row.lifecycleStage,
          leadStatus: row.leadStatus,
          leadScore: Math.max(0, Math.min(100, Math.round(Number(row.leadScore) || 35))),
          source: row.source,
          tags: (row.tags || [])
            .map((t) => clampString(t, FIELD_LIMITS.tag))
            .filter(Boolean)
            .slice(0, FIELD_LIMITS.maxTags),
          notes: clampString(row.notes, FIELD_LIMITS.notes),
          lastContactedAt: todayISO(),
          customValues: sanitizeCustomValues(row.customValues),
          createdAt: now,
          updatedAt: now,
        }));
        setContacts((prev) => [...created, ...prev]);
        importedCount = sliced.length;
      } else {
        const wsId = activeWorkspaceId || user.uid;
        try {
          for (let i = 0; i < sliced.length; i += 400) {
            const batch = writeBatch(db);
            for (const row of sliced.slice(i, i + 400)) {
              const id = generateRecordId('cnt');
              const tags = (row.tags || [])
                .map((t) => clampString(t, FIELD_LIMITS.tag))
                .filter(Boolean)
                .slice(0, FIELD_LIMITS.maxTags);
              batch.set(doc(db, 'workspaces', wsId, 'contacts', id), {
                ownerId: user.uid,
                ownerName,
                firstName: clampString(row.firstName, FIELD_LIMITS.firstName) || 'Imported',
                lastName: clampString(row.lastName, FIELD_LIMITS.lastName) || 'Lead',
                email: clampString(row.email, FIELD_LIMITS.email) || 'lead@example.com',
                phone: clampString(row.phone, FIELD_LIMITS.phone),
                jobTitle: clampString(row.jobTitle, FIELD_LIMITS.jobTitle),
                companyId: clampString(row.companyId, 128),
                companyName: clampString(row.companyName, FIELD_LIMITS.companyName),
                lifecycleStage: row.lifecycleStage,
                leadStatus: row.leadStatus,
                leadScore: Math.max(0, Math.min(100, Math.round(Number(row.leadScore) || 35))),
                source: row.source,
                tags,
                notes: clampString(row.notes, FIELD_LIMITS.notes),
                lastContactedAt: todayISO(),
                customValues: sanitizeCustomValues(row.customValues),
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            }
            await batch.commit();
          }
          importedCount = sliced.length;
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, `workspaces/${wsId}/contacts/import`);
        }
      }

      if (importedCount > 0) {
        await recordAuditLog({
          action: 'BULK_CONTACTS_IMPORTED',
          entityType: 'contact',
          entityId: 'bulk',
          entityName: `${importedCount} Contacts Bulk Import`,
          metadata: {
            count: importedCount,
            source: 'CSV Import',
          },
        });
      }

      return importedCount;
    },
    [user, activeWorkspaceId, ownerName, recordAuditLog]
  );

  const importCompaniesBulk = useCallback<CrmActions['importCompaniesBulk']>(
    async (rows) => {
      assertActivePaidPlan('import companies');
      if (rows.length === 0) return 0;
      const sliced = rows.slice(0, 500);
      let importedCount = 0;

      if (!user) {
        const now = new Date();
        const created: Company[] = sliced.map((row) => ({
          id: generateRecordId('cmp'),
          ownerId: 'local',
          ownerName,
          name: clampString(row.name, FIELD_LIMITS.companyName) || 'Untitled Company',
          domain: clampString(row.domain, FIELD_LIMITS.domain),
          industry: clampString(row.industry, FIELD_LIMITS.industry) || 'General',
          size: row.size,
          annualRevenue: Math.max(0, Math.min(10000000000, Number(row.annualRevenue) || 0)),
          phone: clampString(row.phone, FIELD_LIMITS.phone),
          city: clampString(row.city, FIELD_LIMITS.cityCountry),
          country: clampString(row.country, FIELD_LIMITS.cityCountry),
          accountType: row.accountType,
          notes: clampString(row.notes, FIELD_LIMITS.notes),
          customValues: sanitizeCustomValues(row.customValues),
          createdAt: now,
          updatedAt: now,
        }));
        setCompanies((prev) => [...created, ...prev].sort((a, b) => a.name.localeCompare(b.name)));
        importedCount = sliced.length;
      } else {
        const wsId = activeWorkspaceId || user.uid;
        try {
          for (let i = 0; i < sliced.length; i += 400) {
            const batch = writeBatch(db);
            for (const row of sliced.slice(i, i + 400)) {
              const id = generateRecordId('cmp');
              batch.set(doc(db, 'workspaces', wsId, 'companies', id), {
                ownerId: user.uid,
                ownerName,
                name: clampString(row.name, FIELD_LIMITS.companyName) || 'Untitled Company',
                domain: clampString(row.domain, FIELD_LIMITS.domain),
                industry: clampString(row.industry, FIELD_LIMITS.industry) || 'General',
                size: row.size,
                annualRevenue: Math.max(0, Math.min(10000000000, Number(row.annualRevenue) || 0)),
                phone: clampString(row.phone, FIELD_LIMITS.phone),
                city: clampString(row.city, FIELD_LIMITS.cityCountry),
                country: clampString(row.country, FIELD_LIMITS.cityCountry),
                accountType: row.accountType,
                notes: clampString(row.notes, FIELD_LIMITS.notes),
                customValues: sanitizeCustomValues(row.customValues),
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            }
            await batch.commit();
          }
          importedCount = sliced.length;
        } catch (err) {
          handleFirestoreError(err, OperationType.WRITE, `workspaces/${wsId}/companies/import`);
        }
      }

      if (importedCount > 0) {
        await recordAuditLog({
          action: 'BULK_COMPANIES_IMPORTED',
          entityType: 'company',
          entityId: 'bulk',
          entityName: `${importedCount} Companies Bulk Import`,
          metadata: {
            count: importedCount,
            source: 'CSV Import',
          },
        });
      }

      return importedCount;
    },
    [user, activeWorkspaceId, ownerName, recordAuditLog]
  );

  const loadMoreCollection = useCallback<CrmActions['loadMoreCollection']>((target) => {
    setPageLimits((prev) => ({
      ...prev,
      [target]: prev[target] + 200,
    }));
  }, []);

  const createDeal = useCallback<CrmActions['createDeal']>(
    async (input) => {
      assertActivePaidPlan('create deals');
      const id = generateRecordId('deal');
      const targetPipelineId = clampString(input.pipelineId || pipelines[0]?.id || 'pipe_sales', 128);
      const targetStages = getPipelineStages(targetPipelineId);
      const status = getStageStatus(input.stage, targetStages);
      const probability = input.probability ?? getStageProbability(input.stage, targetStages);
      const baseCurrency = normalizeCurrencyCode(
        workspace?.baseCurrency ?? workspace?.currency,
        'USD'
      );
      const dealCurrency = isValidIsoCurrencyCode(input.currencyCode)
        ? normalizeCurrencyCode(input.currencyCode, baseCurrency)
        : baseCurrency;
      const explicitFx = sanitizeExchangeRateSnapshot(input.exchangeRateSnapshot);
      const fxSnapshot =
        dealCurrency !== baseCurrency
          ? explicitFx || {
              rateToBase: getBaselineRateToBase(dealCurrency, baseCurrency),
              baseCurrency,
              capturedAt: new Date().toISOString(),
            }
          : undefined;
      const payload = {
        ownerId: user?.uid || 'local',
        ownerName,
        pipelineId: targetPipelineId,
        title: clampString(input.title, FIELD_LIMITS.title) || 'Untitled Deal',
        companyId: clampString(input.companyId, 128),
        companyName: clampString(input.companyName, FIELD_LIMITS.companyName),
        contactId: clampString(input.contactId, 128),
        contactName: clampString(input.contactName, FIELD_LIMITS.companyName),
        value: roundCurrencyAmount(
          Math.max(0, Math.min(1000000000, Number(input.value) || 0)),
          dealCurrency
        ),
        currencyCode: dealCurrency,
        ...(fxSnapshot ? { exchangeRateSnapshot: fxSnapshot } : {}),
        stage: clampString(input.stage, 80) || targetStages[0]?.stage || 'Discovery',
        probability: Math.max(0, Math.min(100, Math.round(Number(probability)))),
        status,
        priority: input.priority,
        expectedCloseDate: clampString(input.expectedCloseDate || todayISO(), 20),
        source: input.source,
        lostReason: clampString(input.lostReason, FIELD_LIMITS.lostReason),
        notes: clampString(input.notes, FIELD_LIMITS.notes),
        customValues: sanitizeCustomValues(input.customValues),
      };
      if (!user) {
        const now = new Date();
        setDeals((prev) => [{ id, ...payload, createdAt: now, updatedAt: now }, ...prev]);
        return id;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/deals/${id}`;
      try {
        await setDoc(doc(db, 'workspaces', wsId, 'deals', id), {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return id;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
      }
    },
    [
      user,
      activeWorkspaceId,
      ownerName,
      pipelines,
      getPipelineStages,
      workspace?.baseCurrency,
      workspace?.currency,
      assertActivePaidPlan,
    ]
  );

  const updateDeal = useCallback<CrmActions['updateDeal']>(
    async (id, patch) => {
      assertActivePaidPlan('update deals');
      const existing = deals.find((d) => d.id === id);
      if (
        !existing ||
        existing.status !== 'Open' ||
        !canAccessAssignedRecord(accessContext, existing.ownerId, workspace?.staffVisibilityMode)
      ) {
        return;
      }
      const nextPipelineId = clampString(patch.pipelineId ?? existing.pipelineId, 128) || 'pipe_sales';
      const targetStages = getPipelineStages(nextPipelineId);
      const nextStage = clampString(patch.stage ?? existing.stage, 80) || existing.stage;
      const nextStatus = getStageStatus(nextStage, targetStages);
      const nextProb =
        patch.probability !== undefined
          ? patch.probability
          : patch.stage !== undefined
            ? getStageProbability(nextStage, targetStages)
            : existing.probability;
      const baseCurrency = normalizeCurrencyCode(
        workspace?.baseCurrency ?? workspace?.currency,
        'USD'
      );
      const existingCurrency = isValidIsoCurrencyCode(existing.currencyCode)
        ? normalizeCurrencyCode(existing.currencyCode, baseCurrency)
        : baseCurrency;
      const nextCurrency =
        patch.currencyCode !== undefined
          ? normalizeCurrencyCode(patch.currencyCode, baseCurrency)
          : existingCurrency;
      const existingFx = sanitizeExchangeRateSnapshot(existing.exchangeRateSnapshot);
      const patchFx =
        patch.exchangeRateSnapshot !== undefined
          ? sanitizeExchangeRateSnapshot(patch.exchangeRateSnapshot)
          : undefined;
      let nextFx: Deal['exchangeRateSnapshot'] | null | undefined;
      if (nextCurrency === baseCurrency) {
        // Clear snapshot when switching back to current base currency unless preserving untouched legacy currency
        if (patch.currencyCode !== undefined || patch.exchangeRateSnapshot !== undefined) {
          nextFx = null;
        } else {
          nextFx = existingFx;
        }
      } else if (patch.exchangeRateSnapshot !== undefined && patchFx) {
        nextFx = patchFx;
      } else if (patch.currencyCode === undefined || nextCurrency === existingCurrency) {
        nextFx = existingFx || {
          rateToBase: getBaselineRateToBase(nextCurrency, baseCurrency),
          baseCurrency,
          capturedAt: new Date().toISOString(),
        };
      } else {
        nextFx = {
          rateToBase: getBaselineRateToBase(nextCurrency, baseCurrency),
          baseCurrency,
          capturedAt: new Date().toISOString(),
        };
      }
      const updatedFields: Record<string, unknown> = {
        pipelineId: nextPipelineId,
        title: clampString(patch.title ?? existing.title, FIELD_LIMITS.title) || existing.title,
        companyId: clampString(patch.companyId ?? existing.companyId, 128),
        companyName: clampString(patch.companyName ?? existing.companyName, FIELD_LIMITS.companyName),
        contactId: clampString(patch.contactId ?? existing.contactId, 128),
        contactName: clampString(patch.contactName ?? existing.contactName, FIELD_LIMITS.companyName),
        value: roundCurrencyAmount(
          Math.max(0, Math.min(1000000000, Number(patch.value ?? existing.value) || 0)),
          nextCurrency
        ),
        currencyCode: nextCurrency,
        stage: nextStage,
        probability: Math.max(0, Math.min(100, Math.round(Number(nextProb)))),
        status: nextStatus,
        priority: patch.priority ?? existing.priority,
        expectedCloseDate: (() => {
          const next = clampString(patch.expectedCloseDate ?? existing.expectedCloseDate, 20);
          return next.length >= 4 ? next : existing.expectedCloseDate || todayISO();
        })(),
        source: patch.source ?? existing.source,
        lostReason: clampString(patch.lostReason ?? existing.lostReason, FIELD_LIMITS.lostReason),
        notes: clampString(patch.notes ?? existing.notes, FIELD_LIMITS.notes),
        customValues: sanitizeCustomValues(patch.customValues ?? existing.customValues),
      };
      if (nextFx !== undefined) {
        updatedFields.exchangeRateSnapshot = nextFx;
      }
      if (!user) {
        setDeals((prev) =>
          prev.map((d) =>
            d.id === id
              ? {
                  ...d,
                  ...(updatedFields as Partial<Deal>),
                  exchangeRateSnapshot: nextFx || undefined,
                  updatedAt: new Date(),
                }
              : d
          )
        );
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const path = `workspaces/${wsId}/deals/${id}`;
        try {
          await updateDoc(doc(db, 'workspaces', wsId, 'deals', id), {
            ...updatedFields,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, path);
        }
      }

      if (patch.stage !== undefined && nextStage !== existing.stage) {
        await runMatchingAutomations('deal_stage_changed', nextStage, {
          dealId: existing.id,
          dealTitle: String(updatedFields.title || existing.title),
          dealValue: Number(updatedFields.value ?? existing.value),
          currencyCode: nextCurrency,
          exchangeRateSnapshot: nextFx || undefined,
          contactId: String(updatedFields.contactId ?? existing.contactId),
          contactName: String(updatedFields.contactName ?? existing.contactName),
          companyId: String(updatedFields.companyId ?? existing.companyId),
          companyName: String(updatedFields.companyName ?? existing.companyName),
        });
        void dispatchOutboundWebhooks('deal.stage_changed', {
          dealId: existing.id,
          title: String(updatedFields.title || existing.title),
          fromStage: existing.stage,
          toStage: nextStage,
          status: nextStatus,
          value: Number(updatedFields.value ?? existing.value),
          currencyCode: nextCurrency,
        });
        if (nextStatus === 'Won') {
          await runMatchingAutomations('deal_won', 'Any', {
            dealId: existing.id,
            dealTitle: String(updatedFields.title || existing.title),
            dealValue: Number(updatedFields.value ?? existing.value),
            currencyCode: nextCurrency,
            exchangeRateSnapshot: nextFx || undefined,
            contactId: String(updatedFields.contactId ?? existing.contactId),
            contactName: String(updatedFields.contactName ?? existing.contactName),
            companyId: String(updatedFields.companyId ?? existing.companyId),
            companyName: String(updatedFields.companyName ?? existing.companyName),
          });
          void dispatchOutboundWebhooks('deal.won', {
            dealId: existing.id,
            title: String(updatedFields.title || existing.title),
            stage: nextStage,
            value: Number(updatedFields.value ?? existing.value),
            currencyCode: nextCurrency,
            contactName: String(updatedFields.contactName ?? existing.contactName),
            companyName: String(updatedFields.companyName ?? existing.companyName),
          });
        }
      }
    },
    [
      user,
      activeWorkspaceId,
      deals,
      getPipelineStages,
      accessContext,
      workspace?.staffVisibilityMode,
      workspace?.baseCurrency,
      workspace?.currency,
      assertActivePaidPlan,
      runMatchingAutomations,
      dispatchOutboundWebhooks,
    ]
  );

  const moveDealStage = useCallback<CrmActions['moveDealStage']>(
    async (id, stage, lostReason = '') => {
      assertActivePaidPlan('move pipeline deals');
      const existing = deals.find((d) => d.id === id);
      if (
        !existing ||
        existing.status !== 'Open' ||
        !canAccessAssignedRecord(accessContext, existing.ownerId, workspace?.staffVisibilityMode)
      ) {
        return;
      }
      const targetStages = getPipelineStages(existing.pipelineId);
      const safeStage = clampString(stage, 80) || existing.stage;
      const status = getStageStatus(safeStage, targetStages);
      const probability = getStageProbability(safeStage, targetStages);
      const nextReason = clampString(lostReason || existing.lostReason, FIELD_LIMITS.lostReason);
      if (!user) {
        setDeals((prev) =>
          prev.map((d) =>
            d.id === id
              ? {
                  ...d,
                  stage: safeStage,
                  probability,
                  status,
                  lostReason: nextReason,
                  updatedAt: new Date(),
                }
              : d
          )
        );
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const path = `workspaces/${wsId}/deals/${id}`;
        try {
          await updateDoc(doc(db, 'workspaces', wsId, 'deals', id), {
            stage: safeStage,
            probability,
            status,
            lostReason: nextReason,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, path);
        }
      }

      const ctxPayload = {
        dealId: existing.id,
        dealTitle: existing.title,
        dealValue: existing.value,
        currencyCode: existing.currencyCode,
        exchangeRateSnapshot: existing.exchangeRateSnapshot,
        contactId: existing.contactId,
        contactName: existing.contactName,
        companyId: existing.companyId,
        companyName: existing.companyName,
      };
      await runMatchingAutomations('deal_stage_changed', safeStage, ctxPayload);
      void dispatchOutboundWebhooks('deal.stage_changed', {
        dealId: existing.id,
        title: existing.title,
        fromStage: existing.stage,
        toStage: safeStage,
        status,
        value: existing.value,
        currencyCode: existing.currencyCode || 'USD',
      });
      if (status === 'Won') {
        await runMatchingAutomations('deal_won', 'Any', ctxPayload);
        void dispatchOutboundWebhooks('deal.won', {
          dealId: existing.id,
          title: existing.title,
          stage: safeStage,
          value: existing.value,
          currencyCode: existing.currencyCode || 'USD',
          contactName: existing.contactName,
          companyName: existing.companyName,
        });
      }
    },
    [
      user,
      activeWorkspaceId,
      deals,
      getPipelineStages,
      runMatchingAutomations,
      dispatchOutboundWebhooks,
      accessContext,
      workspace?.staffVisibilityMode,
      assertActivePaidPlan,
    ]
  );

  const cloneDeal = useCallback<CrmActions['cloneDeal']>(
    async (deal) => {
      const targetStages = getPipelineStages(deal.pipelineId);
      const firstOpenStage = targetStages.find((s) => s.kind === 'open') || targetStages[0];
      return createDeal({
        pipelineId: deal.pipelineId || 'pipe_sales',
        title: `${deal.title} (Renewal / Follow-up)`,
        companyId: deal.companyId,
        companyName: deal.companyName,
        contactId: deal.contactId,
        contactName: deal.contactName,
        value: deal.value,
        ...(deal.currencyCode ? { currencyCode: deal.currencyCode } : {}),
        ...(deal.exchangeRateSnapshot ? { exchangeRateSnapshot: deal.exchangeRateSnapshot } : {}),
        stage: firstOpenStage?.stage || 'Discovery',
        probability: firstOpenStage?.defaultProbability ?? 15,
        status: 'Open',
        priority: deal.priority,
        expectedCloseDate: todayISO(),
        source: deal.source,
        lostReason: '',
        notes: deal.notes,
        customValues: deal.customValues || {},
      });
    },
    [createDeal, getPipelineStages]
  );

  const deleteDeal = useCallback<CrmActions['deleteDeal']>(
    async (id) => {
      assertActivePaidPlan('delete deals');
      const target = deals.find((d) => d.id === id);
      if (!target || target.deletedAt) return;
      if (!canAccessAssignedRecord(accessContext, target.ownerId, workspace?.staffVisibilityMode)) {
        return;
      }
      const dealTitle = target.title || id;
      const deletedAt = new Date().toISOString();

      if (!user) {
        setDeals((prev) =>
          prev.map((d) => (d.id === id ? { ...d, deletedAt, updatedAt: new Date() } : d))
        );
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const path = `workspaces/${wsId}/deals/${id}`;
        try {
          await updateDoc(doc(db, 'workspaces', wsId, 'deals', id), {
            deletedAt,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, path);
        }
      }

      await recordAuditLog({
        action: 'DEAL_DELETED',
        entityType: 'deal',
        entityId: id,
        entityName: dealTitle,
        metadata: {
          value: target.value || 0,
          stage: target.stage || '',
          companyName: target.companyName || '',
          contactName: target.contactName || '',
          softDeleted: true,
        },
      });
    },
    [user, activeWorkspaceId, deals, recordAuditLog, accessContext, workspace?.staffVisibilityMode]
  );

  const completeActivity = useCallback<CrmActions['completeActivity']>(
    async (id, outcome) => {
      assertActivePaidPlan('complete activities');
      const existing = activities.find((a) => a.id === id);
      if (
        !existing ||
        existing.status !== 'Open' ||
        !canAccessAssignedRecord(accessContext, existing.ownerId, workspace?.staffVisibilityMode)
      ) {
        return;
      }
      const safeOutcome = clampString(outcome || 'Completed', FIELD_LIMITS.outcome);
      if (!user) {
        setActivities((prev) =>
          prev.map((a) =>
            a.id === id
              ? { ...a, status: 'Completed', outcome: safeOutcome, updatedAt: new Date() }
              : a
          )
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/activities/${id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'activities', id), {
          status: 'Completed',
          outcome: safeOutcome,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, activities, accessContext, workspace?.staffVisibilityMode]
  );

  const updateActivity = useCallback<CrmActions['updateActivity']>(
    async (id, patch) => {
      assertActivePaidPlan('update activities');
      const existing = activities.find((a) => a.id === id);
      if (
        !existing ||
        existing.status !== 'Open' ||
        !canAccessAssignedRecord(accessContext, existing.ownerId, workspace?.staffVisibilityMode)
      ) {
        return;
      }
      const updatedFields = {
        type: patch.type ?? existing.type,
        subject:
          clampString(patch.subject ?? existing.subject, FIELD_LIMITS.subject) ||
          existing.subject,
        body: clampString(patch.body ?? existing.body, FIELD_LIMITS.activityBody),
        status: patch.status ?? existing.status,
        priority: patch.priority ?? existing.priority,
        dueDate: (() => {
          const next = clampString(patch.dueDate ?? existing.dueDate, 20);
          return next.length >= 4 ? next : existing.dueDate || todayISO();
        })(),
        outcome: clampString(patch.outcome ?? existing.outcome, FIELD_LIMITS.outcome),
        contactId: clampString(patch.contactId ?? existing.contactId, 128),
        contactName: clampString(
          patch.contactName ?? existing.contactName,
          FIELD_LIMITS.companyName
        ),
        companyId: clampString(patch.companyId ?? existing.companyId, 128),
        companyName: clampString(
          patch.companyName ?? existing.companyName,
          FIELD_LIMITS.companyName
        ),
        dealId: clampString(patch.dealId ?? existing.dealId, 128),
        dealTitle: clampString(patch.dealTitle ?? existing.dealTitle, FIELD_LIMITS.title),
      };
      if (!user) {
        setActivities((prev) =>
          prev.map((a) => (a.id === id ? { ...a, ...updatedFields, updatedAt: new Date() } : a))
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/activities/${id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'activities', id), {
          ...updatedFields,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, activities, accessContext, workspace?.staffVisibilityMode]
  );

  const deleteActivity = useCallback<CrmActions['deleteActivity']>(
    async (id) => {
      assertActivePaidPlan('delete activities');
      const existing = activities.find((a) => a.id === id);
      if (!existing || existing.deletedAt) return;
      if (!canAccessAssignedRecord(accessContext, existing.ownerId, workspace?.staffVisibilityMode)) {
        return;
      }
      const deletedAt = new Date().toISOString();
      if (!user) {
        setActivities((prev) =>
          prev.map((a) => (a.id === id ? { ...a, deletedAt, updatedAt: new Date() } : a))
        );
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const path = `workspaces/${wsId}/activities/${id}`;
        try {
          await updateDoc(doc(db, 'workspaces', wsId, 'activities', id), {
            deletedAt,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, path);
        }
      }
      await recordAuditLog({
        action: 'ACTIVITY_DELETED',
        entityType: 'activity',
        entityId: id,
        entityName: existing.subject || id,
        metadata: {
          type: existing.type || '',
          softDeleted: true,
        },
      });
    },
    [user, activeWorkspaceId, activities, accessContext, workspace?.staffVisibilityMode, recordAuditLog]
  );

  const syncPublicFormForCampaign = useCallback(
    async (wsId: string, campaign: Campaign) => {
      const ref = doc(db, 'public_forms', `${wsId}_${campaign.id}`);
      if (campaign.kind !== 'Lead Form') {
        await deleteDoc(ref).catch(() => undefined);
        return;
      }
      const docPayload = buildPublicFormDocPayload(wsId, campaign);
      try {
        const existingSnap = await getDoc(ref).catch(() => null);
        if (existingSnap && existingSnap.exists()) {
          await setDoc(ref, {
            ...docPayload,
            createdAt: existingSnap.data().createdAt || serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          await setDoc(ref, {
            ...docPayload,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      } catch {
        // Best-effort sync so private campaign saves never fail if public_forms is temporarily unavailable
      }
    },
    []
  );

  const createCampaign = useCallback<CrmActions['createCampaign']>(
    async (input) => {
      assertActivePaidPlan('create campaigns');
      const id = generateRecordId('camp');
      const cleanFormConfig =
        input.kind === 'Lead Form'
          ? sanitizeLeadFormConfig(input.formConfig, {
              name: input.name,
              subject: input.subject,
              body: input.body,
            })
          : undefined;
      const payload = {
        ownerId: user?.uid || 'local',
        ownerName,
        kind: input.kind,
        name: clampString(input.name, FIELD_LIMITS.title) || 'Untitled Campaign',
        subject: clampString(input.subject, FIELD_LIMITS.campaignSubject),
        body: clampString(input.body, FIELD_LIMITS.campaignBody),
        status: input.status,
        sentCount: Math.max(0, Math.round(Number(input.sentCount) || 0)),
        replyCount: Math.max(0, Math.round(Number(input.replyCount) || 0)),
        conversionCount: Math.max(0, Math.round(Number(input.conversionCount) || 0)),
        mappedCustomFieldIds: Array.isArray(input.mappedCustomFieldIds)
          ? input.mappedCustomFieldIds.slice(0, 10)
          : [],
        ...(cleanFormConfig ? { formConfig: cleanFormConfig } : {}),
      };
      if (!user) {
        const now = new Date();
        setCampaigns((prev) => [{ id, ...payload, createdAt: now, updatedAt: now }, ...prev]);
        return id;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/campaigns/${id}`;
      try {
        await setDoc(doc(db, 'workspaces', wsId, 'campaigns', id), {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        if (input.kind === 'Lead Form') {
          await syncPublicFormForCampaign(wsId, {
            id,
            ...payload,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
        }
        return id;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
      }
    },
    [user, activeWorkspaceId, ownerName, assertActivePaidPlan, syncPublicFormForCampaign]
  );

  const updateCampaign = useCallback<CrmActions['updateCampaign']>(
    async (id, patch) => {
      assertActivePaidPlan('update campaigns');
      const existing = campaigns.find((c) => c.id === id);
      if (!existing) return;
      const nextKind = patch.kind ?? existing.kind;
      const nextName = clampString(patch.name ?? existing.name, FIELD_LIMITS.title) || existing.name;
      const nextSubject = clampString(patch.subject ?? existing.subject, FIELD_LIMITS.campaignSubject);
      const nextBody = clampString(patch.body ?? existing.body, FIELD_LIMITS.campaignBody);
      const nextFormConfig =
        nextKind === 'Lead Form'
          ? sanitizeLeadFormConfig(patch.formConfig ?? existing.formConfig, {
              name: nextName,
              subject: nextSubject,
              body: nextBody,
            })
          : undefined;
      const updatedFields: Record<string, unknown> = {
        kind: nextKind,
        name: nextName,
        subject: nextSubject,
        body: nextBody,
        status: patch.status ?? existing.status,
        sentCount: Math.max(0, Math.round(Number(patch.sentCount ?? existing.sentCount) || 0)),
        replyCount: Math.max(0, Math.round(Number(patch.replyCount ?? existing.replyCount) || 0)),
        conversionCount: Math.max(
          0,
          Math.round(Number(patch.conversionCount ?? existing.conversionCount) || 0)
        ),
        mappedCustomFieldIds: Array.isArray(
          patch.mappedCustomFieldIds ?? existing.mappedCustomFieldIds
        )
          ? (patch.mappedCustomFieldIds ?? existing.mappedCustomFieldIds).slice(0, 10)
          : [],
      };
      if (nextFormConfig) {
        updatedFields.formConfig = nextFormConfig;
      }
      if (!user) {
        setCampaigns((prev) =>
          prev.map((c) =>
            c.id === id
              ? {
                  ...c,
                  ...(updatedFields as Partial<Campaign>),
                  ...(nextFormConfig ? { formConfig: nextFormConfig } : {}),
                  updatedAt: new Date(),
                }
              : c
          )
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/campaigns/${id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'campaigns', id), {
          ...updatedFields,
          updatedAt: serverTimestamp(),
        });
        await syncPublicFormForCampaign(wsId, {
          ...existing,
          ...(updatedFields as Partial<Campaign>),
          id,
          ...(nextFormConfig ? { formConfig: nextFormConfig } : {}),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, campaigns, assertActivePaidPlan, syncPublicFormForCampaign]
  );

  const deleteCampaign = useCallback<CrmActions['deleteCampaign']>(
    async (id) => {
      assertActivePaidPlan('delete campaigns');
      if (!user) {
        setCampaigns((prev) => prev.filter((c) => c.id !== id));
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/campaigns/${id}`;
      try {
        await deleteDoc(doc(db, 'workspaces', wsId, 'campaigns', id));
        await deleteDoc(doc(db, 'public_forms', `${wsId}_${id}`)).catch(() => undefined);
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, path);
      }
    },
    [user, activeWorkspaceId, assertActivePaidPlan]
  );

  const sendTemplateToContact = useCallback<CrmActions['sendTemplateToContact']>(
    async (campaign, contact, renderedSubject, renderedBody) => {
      const activityType =
        campaign.kind === 'WhatsApp Template'
          ? 'WhatsApp'
          : campaign.kind === 'SMS Template'
            ? 'SMS'
            : 'Email';
      await createActivity({
        type: activityType,
        subject: renderedSubject || campaign.subject || campaign.name,
        body: renderedBody,
        status: 'Completed',
        priority: 'Medium',
        dueDate: todayISO(),
        outcome: `Sent ${activityType} via "${campaign.name}"`,
        contactId: contact.id,
        contactName: `${contact.firstName} ${contact.lastName}`,
        companyId: contact.companyId,
        companyName: contact.companyName,
        dealId: '',
        dealTitle: '',
      });
      await updateContact(contact.id, {
        lastContactedAt: todayISO(),
        leadStatus: contact.leadStatus === 'New' ? 'Attempted' : contact.leadStatus,
      });
      await updateCampaign(campaign.id, {
        sentCount: campaign.sentCount + 1,
      });
    },
    [createActivity, updateContact, updateCampaign]
  );

  const submitLeadForm = useCallback<CrmActions['submitLeadForm']>(
    async (campaign, form) => {
      const cleanFirstName = sanitizeExternalText(form.firstName, FIELD_LIMITS.firstName) || 'Lead';
      const cleanLastName = sanitizeExternalText(form.lastName, FIELD_LIMITS.lastName) || 'Contact';
      const cleanEmail = sanitizeExternalText(form.email, FIELD_LIMITS.email);
      const cleanCompanyName = sanitizeExternalText(form.companyName, FIELD_LIMITS.companyName);
      const cleanPhone = sanitizeExternalText(form.phone, FIELD_LIMITS.phone);
      const cleanNotes = sanitizeExternalText(form.notes, FIELD_LIMITS.notes);
      const cleanCustomValues = sanitizeCustomValues(form.customValues);

      let companyId = '';
      if (cleanCompanyName) {
        const existingCompany = companies.find(
          (c) => c.name.toLowerCase() === cleanCompanyName.toLowerCase()
        );
        if (existingCompany) {
          companyId = existingCompany.id;
        } else {
          companyId = await createCompany({
            name: cleanCompanyName,
            domain: '',
            industry: 'General',
            size: '1-10',
            annualRevenue: 0,
            phone: cleanPhone,
            city: '',
            country: '',
            accountType: 'Prospect',
            notes: `Created automatically from inbound lead form "${campaign.name}".`,
            customValues: {},
          });
        }
      }

      const contactId = await createContact({
        firstName: cleanFirstName,
        lastName: cleanLastName,
        email: cleanEmail,
        phone: cleanPhone,
        jobTitle: '',
        companyId,
        companyName: cleanCompanyName,
        lifecycleStage: 'Lead',
        leadStatus: 'New',
        leadScore: 45,
        source: 'Inbound Form',
        tags: ['Web Form'],
        notes: cleanNotes,
        lastContactedAt: todayISO(),
        customValues: cleanCustomValues,
      });

      const primaryPipeline = pipelines[0] || DEFAULT_PIPELINES[0];
      const firstOpenStage =
        primaryPipeline.stages.find((s) => s.kind === 'open') || primaryPipeline.stages[0];
      const dealTitle = `${cleanCompanyName || `${cleanFirstName} ${cleanLastName}`.trim()} — ${campaign.name}`;

      const dealId = await createDeal({
        pipelineId: primaryPipeline.id,
        title: clampString(dealTitle, FIELD_LIMITS.title),
        companyId,
        companyName: cleanCompanyName,
        contactId,
        contactName: `${cleanFirstName} ${cleanLastName}`.trim(),
        value: 2500,
        stage: firstOpenStage?.stage || 'Discovery',
        probability: firstOpenStage?.defaultProbability ?? 15,
        status: 'Open',
        priority: 'High',
        expectedCloseDate: offsetDaysISO(14),
        source: 'Inbound Form',
        lostReason: '',
        notes: cleanNotes || `Captured via "${campaign.name}".`,
        customValues: cleanCustomValues,
      });

      await createActivity({
        type: 'Task',
        subject: `Follow up with inbound lead: ${cleanFirstName} ${cleanLastName}`,
        body: cleanNotes || `Submitted via "${campaign.name}".`,
        status: 'Open',
        priority: 'High',
        dueDate: todayISO(),
        outcome: '',
        contactId,
        contactName: `${cleanFirstName} ${cleanLastName}`,
        companyId,
        companyName: cleanCompanyName,
        dealId,
        dealTitle: clampString(dealTitle, FIELD_LIMITS.title),
      });

      await updateCampaign(campaign.id, {
        sentCount: campaign.sentCount + 1,
        conversionCount: campaign.conversionCount + 1,
      });

      await runMatchingAutomations('lead_form_submitted', 'Any', {
        contactId,
        contactName: `${cleanFirstName} ${cleanLastName}`,
        companyId,
        companyName: cleanCompanyName,
        dealId,
        dealTitle: clampString(dealTitle, FIELD_LIMITS.title),
      });

      return { contactId, dealId };
    },
    [
      companies,
      pipelines,
      createCompany,
      createContact,
      createDeal,
      createActivity,
      updateCampaign,
      runMatchingAutomations,
    ]
  );

  // Sync queued public form leads into CRM Contacts + Open Inbound Deals + Follow-Up Tasks
  useEffect(() => {
    if (
      isDemoMode ||
      !user ||
      !activeWorkspaceId ||
      loadingData ||
      seeding ||
      hydrating ||
      pendingQueueItems.length === 0
    ) {
      return;
    }

    const wsId = activeWorkspaceId;
    const processPending = async () => {
      for (const item of pendingQueueItems) {
        if (processingQueueIdsRef.current.has(item.id)) continue;
        processingQueueIdsRef.current.add(item.id);
        try {
          const nameParts = (item.fullName || 'Inbound Lead').trim().split(/\s+/);
          const firstName = clampString(nameParts[0] || 'Inbound', FIELD_LIMITS.firstName);
          const lastName = clampString(nameParts.slice(1).join(' ') || 'Lead', FIELD_LIMITS.lastName);
          const matchedCampaign = campaigns.find((c) => c.id === item.formId);

          let companyId = '';
          if (item.companyName) {
            const existingCompany = companies.find(
              (c) => c.name.toLowerCase() === item.companyName.toLowerCase()
            );
            if (existingCompany) {
              companyId = existingCompany.id;
            } else {
              companyId = await createCompany({
                name: item.companyName,
                domain: '',
                industry: 'General',
                size: '1-10',
                annualRevenue: 0,
                phone: item.phone || '',
                city: '',
                country: '',
                accountType: 'Prospect',
                notes: `Created automatically from public form "${item.formName || item.formId}".`,
                customValues: {},
              });
            }
          }

          const normalizedCustomFields = sanitizeCustomValues(
            Object.fromEntries(
              Object.entries(item.fields || {}).map(([k, v]) => [k, String(v)])
            )
          );

          const contactId = await createContact({
            firstName,
            lastName,
            email: item.email,
            phone: item.phone || '',
            jobTitle: '',
            companyId,
            companyName: item.companyName || '',
            lifecycleStage: 'Lead',
            leadStatus: 'New',
            leadScore: 55,
            source: 'Inbound Form',
            tags: ['Web Form', ...(item.formName ? [clampString(item.formName, 40)] : [])].slice(0, 10),
            notes: item.message || '',
            lastContactedAt: todayISO(),
            customValues: normalizedCustomFields,
          });

          const primaryPipeline = pipelines[0] || DEFAULT_PIPELINES[0];
          const firstOpenStage =
            primaryPipeline.stages.find((s) => s.kind === 'open') || primaryPipeline.stages[0];
          const dealTitle = clampString(
            `${item.companyName || item.fullName} — ${item.formName || matchedCampaign?.name || 'Website Inquiry'}`,
            FIELD_LIMITS.title
          );

          const dealId = await createDeal({
            pipelineId: primaryPipeline.id,
            title: dealTitle,
            companyId,
            companyName: item.companyName || '',
            contactId,
            contactName: `${firstName} ${lastName}`.trim(),
            value: 2500,
            stage: firstOpenStage?.stage || 'Discovery',
            probability: firstOpenStage?.defaultProbability ?? 15,
            status: 'Open',
            priority: 'High',
            expectedCloseDate: offsetDaysISO(14),
            source: 'Inbound Form',
            lostReason: '',
            notes: item.message || `Submitted via public web form.`,
            customValues: normalizedCustomFields,
          });

          await createActivity({
            type: 'Task',
            subject: `Follow up on web lead: ${item.fullName}`,
            body: item.message || `Submitted via public form "${item.formName || item.formId}".`,
            status: 'Open',
            priority: 'High',
            dueDate: todayISO(),
            outcome: '',
            contactId,
            contactName: `${firstName} ${lastName}`.trim(),
            companyId,
            companyName: item.companyName || '',
            dealId,
            dealTitle,
          });

          if (matchedCampaign) {
            await updateCampaign(matchedCampaign.id, {
              sentCount: matchedCampaign.sentCount + 1,
              conversionCount: matchedCampaign.conversionCount + 1,
            });
          }

          await runMatchingAutomations('lead_form_submitted', 'Any', {
            contactId,
            contactName: `${firstName} ${lastName}`.trim(),
            companyId,
            companyName: item.companyName || '',
            dealId,
            dealTitle,
          });

          await updateDoc(doc(db, 'workspaces', wsId, 'inbound_lead_queue', item.id), {
            status: 'processed',
            updatedAt: serverTimestamp(),
          });
        } catch {
          processingQueueIdsRef.current.delete(item.id);
        }
      }
    };

    void processPending();
  }, [
    isDemoMode,
    user,
    activeWorkspaceId,
    loadingData,
    seeding,
    hydrating,
    pendingQueueItems,
    campaigns,
    companies,
    pipelines,
    createCompany,
    createContact,
    createDeal,
    createActivity,
    updateCampaign,
    runMatchingAutomations,
  ]);

  const updateQuote = useCallback<CrmActions['updateQuote']>(
    async (id, patch) => {
      assertActivePaidPlan('update quotes or invoices');
      const existing = quotes.find((q) => q.id === id);
      if (!existing || existing.status === 'Paid') return;
      const baseCurrency = normalizeCurrencyCode(
        workspace?.baseCurrency ?? workspace?.currency,
        'USD'
      );
      const existingCurrency = isValidIsoCurrencyCode(existing.currencyCode)
        ? normalizeCurrencyCode(existing.currencyCode, baseCurrency)
        : baseCurrency;
      const nextCurrency =
        patch.currencyCode !== undefined
          ? normalizeCurrencyCode(patch.currencyCode, baseCurrency)
          : existingCurrency;
      const items = sanitizeQuoteItems(patch.items ?? existing.items, nextCurrency);
      const taxRate = Math.max(0, Math.min(100, Number(patch.taxRate ?? existing.taxRate) || 0));
      const discount = roundCurrencyAmount(
        Math.max(0, Math.min(1000000000, Number(patch.discount ?? existing.discount) || 0)),
        nextCurrency
      );
      const total = computeQuoteTotal(items, taxRate, discount, nextCurrency);
      const existingFx = sanitizeExchangeRateSnapshot(existing.exchangeRateSnapshot);
      const patchFx =
        patch.exchangeRateSnapshot !== undefined
          ? sanitizeExchangeRateSnapshot(patch.exchangeRateSnapshot)
          : undefined;
      let nextFx: Quote['exchangeRateSnapshot'] | null | undefined;
      if (nextCurrency === baseCurrency) {
        if (patch.currencyCode !== undefined || patch.exchangeRateSnapshot !== undefined) {
          nextFx = null;
        } else {
          nextFx = existingFx;
        }
      } else if (patch.exchangeRateSnapshot !== undefined && patchFx) {
        nextFx = patchFx;
      } else if (patch.currencyCode === undefined || nextCurrency === existingCurrency) {
        nextFx = existingFx || {
          rateToBase: getBaselineRateToBase(nextCurrency, baseCurrency),
          baseCurrency,
          capturedAt: new Date().toISOString(),
        };
      } else {
        nextFx = {
          rateToBase: getBaselineRateToBase(nextCurrency, baseCurrency),
          baseCurrency,
          capturedAt: new Date().toISOString(),
        };
      }
      const updatedFields: Record<string, unknown> = {
        number: clampString(patch.number ?? existing.number, 40) || existing.number,
        kind: patch.kind ?? existing.kind,
        title: clampString(patch.title ?? existing.title, FIELD_LIMITS.title) || existing.title,
        dealId: clampString(patch.dealId ?? existing.dealId, 128),
        dealTitle: clampString(patch.dealTitle ?? existing.dealTitle, FIELD_LIMITS.title),
        companyId: clampString(patch.companyId ?? existing.companyId, 128),
        companyName: clampString(
          patch.companyName ?? existing.companyName,
          FIELD_LIMITS.companyName
        ),
        contactId: clampString(patch.contactId ?? existing.contactId, 128),
        contactName: clampString(
          patch.contactName ?? existing.contactName,
          FIELD_LIMITS.companyName
        ),
        status: patch.status ?? existing.status,
        issueDate: clampString(patch.issueDate ?? existing.issueDate, 20),
        dueDate: clampString(patch.dueDate ?? existing.dueDate, 20),
        taxRate,
        discount,
        items,
        total,
        currencyCode: nextCurrency,
        notes: clampString(patch.notes ?? existing.notes, FIELD_LIMITS.notes),
      };
      if (nextFx !== undefined) {
        updatedFields.exchangeRateSnapshot = nextFx;
      }
      if (!user) {
        setQuotes((prev) =>
          prev.map((q) =>
            q.id === id
              ? {
                  ...q,
                  ...(updatedFields as Partial<Quote>),
                  exchangeRateSnapshot: nextFx || undefined,
                  updatedAt: new Date(),
                }
              : q
          )
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/quotes/${id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'quotes', id), {
          ...updatedFields,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, quotes, workspace?.baseCurrency, workspace?.currency, assertActivePaidPlan]
  );

  const updateQuoteStatus = useCallback<CrmActions['updateQuoteStatus']>(
    async (id, status) => {
      assertActivePaidPlan('update quote status');
      const existing = quotes.find((q) => q.id === id);
      if (!existing || existing.status === 'Paid') return;
      if (!user) {
        setQuotes((prev) =>
          prev.map((q) => (q.id === id ? { ...q, status, updatedAt: new Date() } : q))
        );
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const path = `workspaces/${wsId}/quotes/${id}`;
        try {
          await updateDoc(doc(db, 'workspaces', wsId, 'quotes', id), {
            kind: existing.kind,
            number: existing.number,
            status,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, path);
        }
      }

      const quoteCtx = {
        dealId: existing.dealId,
        dealTitle: existing.dealTitle,
        dealValue: existing.total,
        currencyCode: existing.currencyCode,
        exchangeRateSnapshot: existing.exchangeRateSnapshot,
        contactId: existing.contactId,
        contactName: existing.contactName,
        companyId: existing.companyId,
        companyName: existing.companyName,
      };
      if (status === 'Accepted' && existing.status !== 'Accepted') {
        await runMatchingAutomations('quote_accepted', 'Any', quoteCtx);
      }
      if (status === 'Paid') {
        await runMatchingAutomations('quote_paid', 'Any', quoteCtx);
      }
    },
    [user, activeWorkspaceId, quotes, runMatchingAutomations, assertActivePaidPlan]
  );

  const convertQuoteToInvoice = useCallback<CrmActions['convertQuoteToInvoice']>(
    async (id) => {
      assertActivePaidPlan('convert quotes to invoices');
      const existing = quotes.find((q) => q.id === id);
      if (!existing || existing.status === 'Paid') return;
      const nextNum = existing.number.startsWith('QT-')
        ? existing.number.replace('QT-', 'INV-')
        : `INV-${Math.floor(2000 + Math.random() * 7999)}`;
      if (!user) {
        setQuotes((prev) =>
          prev.map((q) =>
            q.id === id
              ? { ...q, kind: 'Invoice', number: nextNum, status: 'Sent', updatedAt: new Date() }
              : q
          )
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/quotes/${id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'quotes', id), {
          kind: 'Invoice',
          number: nextNum,
          status: 'Sent',
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, quotes]
  );

  const deleteQuote = useCallback<CrmActions['deleteQuote']>(
    async (id) => {
      assertActivePaidPlan('delete quotes');
      const existing = quotes.find((q) => q.id === id);
      if (!existing || existing.deletedAt) return;
      const deletedAt = new Date().toISOString();
      if (!user) {
        setQuotes((prev) =>
          prev.map((q) => (q.id === id ? { ...q, deletedAt, updatedAt: new Date() } : q))
        );
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const path = `workspaces/${wsId}/quotes/${id}`;
        try {
          await updateDoc(doc(db, 'workspaces', wsId, 'quotes', id), {
            deletedAt,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, path);
        }
      }
      await recordAuditLog({
        action: 'QUOTE_DELETED',
        entityType: 'quote',
        entityId: id,
        entityName: existing.title || existing.number || id,
        metadata: {
          kind: existing.kind,
          total: existing.total || 0,
          softDeleted: true,
        },
      });
    },
    [user, activeWorkspaceId, quotes, recordAuditLog]
  );

  const restoreRecord = useCallback<CrmActions['restoreRecord']>(
    async (entityType, id) => {
      assertActivePaidPlan('restore trashed records');
      const colMap = {
        contact: 'contacts',
        company: 'companies',
        deal: 'deals',
        activity: 'activities',
        quote: 'quotes',
      } as const;
      let entityName = id;
      if (entityType === 'contact') {
        const item = contacts.find((c) => c.id === id);
        if (!item) return;
        entityName = `${item.firstName} ${item.lastName}`.trim() || id;
      } else if (entityType === 'company') {
        const item = companies.find((c) => c.id === id);
        if (!item) return;
        entityName = item.name || id;
      } else if (entityType === 'deal') {
        const item = deals.find((d) => d.id === id);
        if (!item) return;
        if (!canAccessAssignedRecord(accessContext, item.ownerId, workspace?.staffVisibilityMode)) return;
        entityName = item.title || id;
      } else if (entityType === 'activity') {
        const item = activities.find((a) => a.id === id);
        if (!item) return;
        if (!canAccessAssignedRecord(accessContext, item.ownerId, workspace?.staffVisibilityMode)) return;
        entityName = item.subject || id;
      } else if (entityType === 'quote') {
        const item = quotes.find((q) => q.id === id);
        if (!item) return;
        entityName = item.title || item.number || id;
      }

      if (!user) {
        const now = new Date();
        if (entityType === 'contact') {
          setContacts((prev) => prev.map((c) => (c.id === id ? { ...c, deletedAt: null, updatedAt: now } : c)));
        } else if (entityType === 'company') {
          setCompanies((prev) => prev.map((c) => (c.id === id ? { ...c, deletedAt: null, updatedAt: now } : c)));
        } else if (entityType === 'deal') {
          setDeals((prev) => prev.map((d) => (d.id === id ? { ...d, deletedAt: null, updatedAt: now } : d)));
        } else if (entityType === 'activity') {
          setActivities((prev) => prev.map((a) => (a.id === id ? { ...a, deletedAt: null, updatedAt: now } : a)));
        } else if (entityType === 'quote') {
          setQuotes((prev) => prev.map((q) => (q.id === id ? { ...q, deletedAt: null, updatedAt: now } : q)));
        }
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const colName = colMap[entityType];
        const path = `workspaces/${wsId}/${colName}/${id}`;
        try {
          await updateDoc(doc(db, 'workspaces', wsId, colName, id), {
            deletedAt: null,
            updatedAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, path);
        }
      }

      await recordAuditLog({
        action: 'RECORD_RESTORED',
        entityType,
        entityId: id,
        entityName,
      });
    },
    [
      user,
      activeWorkspaceId,
      contacts,
      companies,
      deals,
      activities,
      quotes,
      accessContext,
      workspace?.staffVisibilityMode,
      recordAuditLog,
    ]
  );

  const permanentlyDeleteRecord = useCallback<CrmActions['permanentlyDeleteRecord']>(
    async (entityType, id) => {
      assertActivePaidPlan('purge trashed records');
      const colMap = {
        contact: 'contacts',
        company: 'companies',
        deal: 'deals',
        activity: 'activities',
        quote: 'quotes',
      } as const;
      let entityName = id;
      if (entityType === 'contact') {
        entityName = contacts.find((c) => c.id === id)
          ? `${contacts.find((c) => c.id === id)!.firstName} ${contacts.find((c) => c.id === id)!.lastName}`.trim()
          : id;
      } else if (entityType === 'company') {
        entityName = companies.find((c) => c.id === id)?.name || id;
      } else if (entityType === 'deal') {
        const item = deals.find((d) => d.id === id);
        if (item && !canAccessAssignedRecord(accessContext, item.ownerId, workspace?.staffVisibilityMode)) return;
        entityName = item?.title || id;
      } else if (entityType === 'activity') {
        const item = activities.find((a) => a.id === id);
        if (item && !canAccessAssignedRecord(accessContext, item.ownerId, workspace?.staffVisibilityMode)) return;
        entityName = item?.subject || id;
      } else if (entityType === 'quote') {
        entityName = quotes.find((q) => q.id === id)?.title || id;
      }

      if (!user) {
        if (entityType === 'contact') setContacts((prev) => prev.filter((c) => c.id !== id));
        else if (entityType === 'company') setCompanies((prev) => prev.filter((c) => c.id !== id));
        else if (entityType === 'deal') setDeals((prev) => prev.filter((d) => d.id !== id));
        else if (entityType === 'activity') setActivities((prev) => prev.filter((a) => a.id !== id));
        else if (entityType === 'quote') setQuotes((prev) => prev.filter((q) => q.id !== id));
      } else {
        const wsId = activeWorkspaceId || user.uid;
        const colName = colMap[entityType];
        const path = `workspaces/${wsId}/${colName}/${id}`;
        try {
          await deleteDoc(doc(db, 'workspaces', wsId, colName, id));
        } catch (err) {
          handleFirestoreError(err, OperationType.DELETE, path);
        }
      }

      await recordAuditLog({
        action: 'RECORD_PURGED',
        entityType,
        entityId: id,
        entityName,
      });
    },
    [
      user,
      activeWorkspaceId,
      contacts,
      companies,
      deals,
      activities,
      quotes,
      accessContext,
      workspace?.staffVisibilityMode,
      recordAuditLog,
    ]
  );

  const emptyTrash = useCallback<CrmActions['emptyTrash']>(async () => {
    assertActivePaidPlan('empty the Recycle Bin');
    const trashedCompanyIds = companies.filter(isRecordTrashed).map((c) => c.id);
    const trashedContactIds = contacts.filter(isRecordTrashed).map((c) => c.id);
    const trashedDealIds = deals
      .filter(
        (d) =>
          isRecordTrashed(d) &&
          canAccessAssignedRecord(accessContext, d.ownerId, workspace?.staffVisibilityMode)
      )
      .map((d) => d.id);
    const trashedActivityIds = activities
      .filter(
        (a) =>
          isRecordTrashed(a) &&
          canAccessAssignedRecord(accessContext, a.ownerId, workspace?.staffVisibilityMode)
      )
      .map((a) => a.id);
    const trashedQuoteIds = quotes.filter(isRecordTrashed).map((q) => q.id);

    const totalCount =
      trashedCompanyIds.length +
      trashedContactIds.length +
      trashedDealIds.length +
      trashedActivityIds.length +
      trashedQuoteIds.length;
    if (totalCount === 0) return;

    if (!user) {
      const cmpSet = new Set(trashedCompanyIds);
      const cntSet = new Set(trashedContactIds);
      const dealSet = new Set(trashedDealIds);
      const actSet = new Set(trashedActivityIds);
      const qtSet = new Set(trashedQuoteIds);
      setCompanies((prev) => prev.filter((c) => !cmpSet.has(c.id)));
      setContacts((prev) => prev.filter((c) => !cntSet.has(c.id)));
      setDeals((prev) => prev.filter((d) => !dealSet.has(d.id)));
      setActivities((prev) => prev.filter((a) => !actSet.has(a.id)));
      setQuotes((prev) => prev.filter((q) => !qtSet.has(q.id)));
    } else {
      const wsId = activeWorkspaceId || user.uid;
      const refs = [
        ...trashedCompanyIds.map((id) => doc(db, 'workspaces', wsId, 'companies', id)),
        ...trashedContactIds.map((id) => doc(db, 'workspaces', wsId, 'contacts', id)),
        ...trashedDealIds.map((id) => doc(db, 'workspaces', wsId, 'deals', id)),
        ...trashedActivityIds.map((id) => doc(db, 'workspaces', wsId, 'activities', id)),
        ...trashedQuoteIds.map((id) => doc(db, 'workspaces', wsId, 'quotes', id)),
      ];
      for (let i = 0; i < refs.length; i += 400) {
        const batch = writeBatch(db);
        for (const ref of refs.slice(i, i + 400)) {
          batch.delete(ref);
        }
        try {
          await batch.commit();
        } catch (err) {
          handleFirestoreError(err, OperationType.DELETE, `workspaces/${wsId}/emptyTrash`);
        }
      }
    }

    await recordAuditLog({
      action: 'RECORD_PURGED',
      entityType: 'workspace',
      entityId: 'trash',
      entityName: `Emptied Recycle Bin (${totalCount} items)`,
      metadata: { count: totalCount },
    });
  }, [
    user,
    activeWorkspaceId,
    companies,
    contacts,
    deals,
    activities,
    quotes,
    accessContext,
    workspace?.staffVisibilityMode,
    recordAuditLog,
  ]);

  const bulkUpdateContacts = useCallback<CrmActions['bulkUpdateContacts']>(
    async (ids, patch) => {
      assertActivePaidPlan('bulk-update contacts');
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const cleanOwner = patch.ownerName ? clampString(patch.ownerName, FIELD_LIMITS.ownerName) : undefined;
      const cleanTag = patch.addTag ? clampString(patch.addTag, FIELD_LIMITS.tag) : undefined;
      const targets = contacts.filter((c) => idSet.has(c.id) && !c.deletedAt);
      if (targets.length === 0) return;

      if (!user) {
        const now = new Date();
        setContacts((prev) =>
          prev.map((c) => {
            if (!idSet.has(c.id) || c.deletedAt) return c;
            const nextTags = cleanTag
              ? Array.from(new Set([...c.tags, cleanTag])).slice(0, FIELD_LIMITS.maxTags)
              : c.tags;
            return {
              ...c,
              ...(patch.lifecycleStage ? { lifecycleStage: patch.lifecycleStage } : {}),
              ...(cleanOwner ? { ownerName: cleanOwner } : {}),
              ...(cleanTag ? { tags: nextTags } : {}),
              updatedAt: now,
            };
          })
        );
        return;
      }

      const wsId = activeWorkspaceId || user.uid;
      for (let i = 0; i < targets.length; i += 400) {
        const batch = writeBatch(db);
        for (const c of targets.slice(i, i + 400)) {
          const updateData: Record<string, unknown> = { updatedAt: serverTimestamp() };
          if (patch.lifecycleStage) updateData.lifecycleStage = patch.lifecycleStage;
          if (cleanOwner) updateData.ownerName = cleanOwner;
          if (cleanTag) {
            updateData.tags = Array.from(new Set([...c.tags, cleanTag])).slice(0, FIELD_LIMITS.maxTags);
          }
          batch.update(doc(db, 'workspaces', wsId, 'contacts', c.id), updateData);
        }
        try {
          await batch.commit();
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, `workspaces/${wsId}/contacts/bulk`);
        }
      }
    },
    [user, activeWorkspaceId, contacts]
  );

  const bulkUpdateCompanies = useCallback<CrmActions['bulkUpdateCompanies']>(
    async (ids, patch) => {
      assertActivePaidPlan('bulk-update companies');
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const cleanOwner = patch.ownerName ? clampString(patch.ownerName, FIELD_LIMITS.ownerName) : undefined;
      const targets = companies.filter((c) => idSet.has(c.id) && !c.deletedAt);
      if (targets.length === 0) return;

      if (!user) {
        const now = new Date();
        setCompanies((prev) =>
          prev.map((c) =>
            idSet.has(c.id) && !c.deletedAt
              ? {
                  ...c,
                  ...(patch.accountType ? { accountType: patch.accountType } : {}),
                  ...(cleanOwner ? { ownerName: cleanOwner } : {}),
                  updatedAt: now,
                }
              : c
          )
        );
        return;
      }

      const wsId = activeWorkspaceId || user.uid;
      for (let i = 0; i < targets.length; i += 400) {
        const batch = writeBatch(db);
        for (const c of targets.slice(i, i + 400)) {
          const updateData: Record<string, unknown> = { updatedAt: serverTimestamp() };
          if (patch.accountType) updateData.accountType = patch.accountType;
          if (cleanOwner) updateData.ownerName = cleanOwner;
          batch.update(doc(db, 'workspaces', wsId, 'companies', c.id), updateData);
        }
        try {
          await batch.commit();
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, `workspaces/${wsId}/companies/bulk`);
        }
      }
    },
    [user, activeWorkspaceId, companies]
  );

  const bulkUpdateDeals = useCallback<CrmActions['bulkUpdateDeals']>(
    async (ids, patch) => {
      assertActivePaidPlan('bulk-update deals');
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const cleanOwner = patch.ownerName ? clampString(patch.ownerName, FIELD_LIMITS.ownerName) : undefined;
      const cleanStage = patch.stage ? clampString(patch.stage, 80) : undefined;
      // Closed Won/Lost deals remain immutable for stage/owner edits per Firestore security rules
      const targets = deals.filter(
        (d) =>
          idSet.has(d.id) &&
          !d.deletedAt &&
          d.status === 'Open' &&
          canAccessAssignedRecord(accessContext, d.ownerId, workspace?.staffVisibilityMode)
      );
      if (targets.length === 0) return;

      if (!user) {
        const now = new Date();
        setDeals((prev) =>
          prev.map((d) => {
            if (
              !idSet.has(d.id) ||
              d.deletedAt ||
              d.status !== 'Open' ||
              !canAccessAssignedRecord(accessContext, d.ownerId, workspace?.staffVisibilityMode)
            ) {
              return d;
            }
            const nextStages = getPipelineStages(d.pipelineId);
            const stageUpdate = cleanStage
              ? {
                  stage: cleanStage,
                  probability: getStageProbability(cleanStage, nextStages),
                  status: getStageStatus(cleanStage, nextStages),
                }
              : {};
            return {
              ...d,
              ...stageUpdate,
              ...(cleanOwner ? { ownerName: cleanOwner } : {}),
              updatedAt: now,
            };
          })
        );
        return;
      }

      const wsId = activeWorkspaceId || user.uid;
      for (let i = 0; i < targets.length; i += 400) {
        const batch = writeBatch(db);
        for (const d of targets.slice(i, i + 400)) {
          const updateData: Record<string, unknown> = { updatedAt: serverTimestamp() };
          if (cleanStage) {
            const nextStages = getPipelineStages(d.pipelineId);
            updateData.stage = cleanStage;
            updateData.probability = getStageProbability(cleanStage, nextStages);
            updateData.status = getStageStatus(cleanStage, nextStages);
          }
          if (cleanOwner) updateData.ownerName = cleanOwner;
          batch.update(doc(db, 'workspaces', wsId, 'deals', d.id), updateData);
        }
        try {
          await batch.commit();
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, `workspaces/${wsId}/deals/bulk`);
        }
      }
    },
    [user, activeWorkspaceId, deals, accessContext, workspace?.staffVisibilityMode, getPipelineStages]
  );

  const bulkMoveToTrash = useCallback<CrmActions['bulkMoveToTrash']>(
    async (entityType, ids) => {
      assertActivePaidPlan('move records to Recycle Bin');
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const deletedAt = new Date().toISOString();
      const colName =
        entityType === 'contact' ? 'contacts' : entityType === 'company' ? 'companies' : 'deals';

      const targetIds =
        entityType === 'contact'
          ? contacts.filter((c) => idSet.has(c.id) && !c.deletedAt).map((c) => c.id)
          : entityType === 'company'
            ? companies.filter((c) => idSet.has(c.id) && !c.deletedAt).map((c) => c.id)
            : deals
                .filter(
                  (d) =>
                    idSet.has(d.id) &&
                    !d.deletedAt &&
                    canAccessAssignedRecord(accessContext, d.ownerId, workspace?.staffVisibilityMode)
                )
                .map((d) => d.id);

      if (targetIds.length === 0) return;
      const targetSet = new Set(targetIds);

      if (!user) {
        const now = new Date();
        if (entityType === 'contact') {
          setContacts((prev) =>
            prev.map((c) => (targetSet.has(c.id) ? { ...c, deletedAt, updatedAt: now } : c))
          );
        } else if (entityType === 'company') {
          setCompanies((prev) =>
            prev.map((c) => (targetSet.has(c.id) ? { ...c, deletedAt, updatedAt: now } : c))
          );
        } else {
          setDeals((prev) =>
            prev.map((d) => (targetSet.has(d.id) ? { ...d, deletedAt, updatedAt: now } : d))
          );
        }
      } else {
        const wsId = activeWorkspaceId || user.uid;
        for (let i = 0; i < targetIds.length; i += 400) {
          const batch = writeBatch(db);
          for (const id of targetIds.slice(i, i + 400)) {
            batch.update(doc(db, 'workspaces', wsId, colName, id), {
              deletedAt,
              updatedAt: serverTimestamp(),
            });
          }
          try {
            await batch.commit();
          } catch (err) {
            handleFirestoreError(err, OperationType.UPDATE, `workspaces/${wsId}/${colName}/bulkTrash`);
          }
        }
      }

      await recordAuditLog({
        action:
          entityType === 'contact'
            ? 'CONTACT_DELETED'
            : entityType === 'company'
              ? 'COMPANY_DELETED'
              : 'DEAL_DELETED',
        entityType,
        entityId: 'bulk',
        entityName: `Moved ${targetIds.length} ${colName} to Recycle Bin`,
        metadata: { count: targetIds.length, softDeleted: true },
      });
    },
    [
      user,
      activeWorkspaceId,
      contacts,
      companies,
      deals,
      accessContext,
      workspace?.staffVisibilityMode,
      recordAuditLog,
    ]
  );

  // Auto-purge trashed records older than 30 days once per workspace load
  useEffect(() => {
    if (!workspace || loadingData || seeding || hydrating) return;
    const key = activeWorkspaceId || workspace.id || 'local';
    if (autoPurgedKeyRef.current === key) return;

    const expiredCompanies = companies.filter((c) => isExpiredTrashRecord(c.deletedAt)).map((c) => c.id);
    const expiredContacts = contacts.filter((c) => isExpiredTrashRecord(c.deletedAt)).map((c) => c.id);
    const expiredDeals = deals
      .filter(
        (d) =>
          isExpiredTrashRecord(d.deletedAt) &&
          canAccessAssignedRecord(accessContext, d.ownerId, workspace?.staffVisibilityMode)
      )
      .map((d) => d.id);
    const expiredActivities = activities
      .filter(
        (a) =>
          isExpiredTrashRecord(a.deletedAt) &&
          canAccessAssignedRecord(accessContext, a.ownerId, workspace?.staffVisibilityMode)
      )
      .map((a) => a.id);
    const expiredQuotes = quotes.filter((q) => isExpiredTrashRecord(q.deletedAt)).map((q) => q.id);

    autoPurgedKeyRef.current = key;
    const totalExpired =
      expiredCompanies.length +
      expiredContacts.length +
      expiredDeals.length +
      expiredActivities.length +
      expiredQuotes.length;
    if (totalExpired === 0) return;

    if (!user) {
      const cmpSet = new Set(expiredCompanies);
      const cntSet = new Set(expiredContacts);
      const dealSet = new Set(expiredDeals);
      const actSet = new Set(expiredActivities);
      const qtSet = new Set(expiredQuotes);
      setCompanies((prev) => prev.filter((c) => !cmpSet.has(c.id)));
      setContacts((prev) => prev.filter((c) => !cntSet.has(c.id)));
      setDeals((prev) => prev.filter((d) => !dealSet.has(d.id)));
      setActivities((prev) => prev.filter((a) => !actSet.has(a.id)));
      setQuotes((prev) => prev.filter((q) => !qtSet.has(q.id)));
      return;
    }

    const wsId = activeWorkspaceId || user.uid;
    const refs = [
      ...expiredCompanies.map((id) => doc(db, 'workspaces', wsId, 'companies', id)),
      ...expiredContacts.map((id) => doc(db, 'workspaces', wsId, 'contacts', id)),
      ...expiredDeals.map((id) => doc(db, 'workspaces', wsId, 'deals', id)),
      ...expiredActivities.map((id) => doc(db, 'workspaces', wsId, 'activities', id)),
      ...expiredQuotes.map((id) => doc(db, 'workspaces', wsId, 'quotes', id)),
    ];
    void (async () => {
      for (let i = 0; i < refs.length; i += 400) {
        const batch = writeBatch(db);
        for (const ref of refs.slice(i, i + 400)) {
          batch.delete(ref);
        }
        try {
          await batch.commit();
        } catch {
          // Non-fatal auto-purge retry on next session
        }
      }
    })();
  }, [
    workspace,
    loadingData,
    seeding,
    hydrating,
    activeWorkspaceId,
    user,
    companies,
    contacts,
    deals,
    activities,
    quotes,
    accessContext,
  ]);

  const createAutomation = useCallback<CrmActions['createAutomation']>(
    async (input) => {
      assertActivePaidPlan('create workflows');
      const id = generateRecordId('auto');
      const payload = {
        ownerId: user?.uid || 'local',
        name: clampString(input.name, 160) || 'Workflow Rule',
        enabled: Boolean(input.enabled),
        trigger: input.trigger,
        triggerValue: clampString(input.triggerValue || 'Any', 120) || 'Any',
        actionType: input.actionType,
        actionParam: clampString(input.actionParam, 240),
        runCount: 0,
      };
      if (!user) {
        const now = new Date();
        setAutomations((prev) => [{ id, ...payload, createdAt: now, updatedAt: now }, ...prev]);
        return id;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/automations/${id}`;
      try {
        await setDoc(doc(db, 'workspaces', wsId, 'automations', id), {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return id;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
      }
    },
    [user, activeWorkspaceId]
  );

  const toggleAutomation = useCallback<CrmActions['toggleAutomation']>(
    async (id) => {
      assertActivePaidPlan('toggle workflows');
      const existing = automations.find((a) => a.id === id);
      if (!existing) return;
      const nextEnabled = !existing.enabled;
      if (!user) {
        setAutomations((prev) =>
          prev.map((a) => (a.id === id ? { ...a, enabled: nextEnabled, updatedAt: new Date() } : a))
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/automations/${id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'automations', id), {
          enabled: nextEnabled,
          runCount: existing.runCount,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, automations]
  );

  const runAutomationTest = useCallback<CrmActions['runAutomationTest']>(
    async (id) => {
      assertActivePaidPlan('test workflows');
      const rule = automations.find((a) => a.id === id);
      if (!rule) return;
      const sampleContact = contacts[0];
      const sampleDeal = deals.find((d) => d.status === 'Open') || deals[0];
      if (rule.actionType === 'create_task') {
        await createActivity({
          type: 'Task',
          subject: rule.actionParam || `Test run: ${rule.name}`,
          body: `Manually triggered test run of "${rule.name}".`,
          status: 'Open',
          priority: 'Medium',
          dueDate: offsetDaysISO(2),
          outcome: '',
          contactId: sampleContact?.id || '',
          contactName: sampleContact ? `${sampleContact.firstName} ${sampleContact.lastName}` : '',
          companyId: sampleContact?.companyId || '',
          companyName: sampleContact?.companyName || '',
          dealId: sampleDeal?.id || '',
          dealTitle: sampleDeal?.title || '',
        });
      } else if (rule.actionType === 'bump_lead_score' && sampleContact) {
        const delta = Math.max(1, Math.min(50, Number(rule.actionParam) || 15));
        await updateContact(sampleContact.id, {
          leadScore: Math.min(100, sampleContact.leadScore + delta),
        });
      }
      await incrementAutomationRun(rule);
    },
    [automations, contacts, deals, createActivity, updateContact, incrementAutomationRun]
  );

  const deleteAutomation = useCallback<CrmActions['deleteAutomation']>(
    async (id) => {
      assertActivePaidPlan('delete workflows');
      if (!user) {
        setAutomations((prev) => prev.filter((a) => a.id !== id));
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/automations/${id}`;
      try {
        await deleteDoc(doc(db, 'workspaces', wsId, 'automations', id));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, path);
      }
    },
    [user, activeWorkspaceId, assertActivePaidPlan]
  );

  const saveOutboundWebhook = useCallback<CrmActions['saveOutboundWebhook']>(
    async (input) => {
      assertActivePaidPlan('configure outbound webhooks');
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can configure outbound webhooks.');
      }
      const safeUrl = validateClientWebhookUrl(input.url);
      const cleanName = clampString(input.name, 120) || 'Outbound Webhook';
      const cleanEvents = Array.from(new Set(input.events)).filter((e): e is WebhookEventType =>
        (WEBHOOK_EVENT_TYPES as readonly string[]).includes(e)
      );
      const cleanSecret =
        typeof input.signingSecret === 'string'
          ? clampString(input.signingSecret.trim(), 160)
          : '';
      const id = input.id || generateRecordId('whk');
      const existing = webhooks.find((w) => w.id === id);

      if (!user) {
        const now = new Date();
        const nextRow: OutboundWebhookConfig = {
          id,
          ownerId: 'local',
          name: cleanName,
          url: safeUrl,
          enabled: Boolean(input.enabled),
          events: cleanEvents,
          ...(cleanSecret ? { signingSecret: cleanSecret } : {}),
          lastStatus: existing?.lastStatus ?? null,
          lastTriggeredAt: existing?.lastTriggeredAt ?? null,
          createdAt: existing?.createdAt || now,
          updatedAt: now,
        };
        setWebhooks((prev) =>
          existing
            ? prev.map((w) => (w.id === id ? nextRow : w))
            : [nextRow, ...prev]
        );
        return id;
      }

      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/webhooks/${id}`;
      try {
        await setDoc(doc(db, 'workspaces', wsId, 'webhooks', id), {
          ownerId: existing?.ownerId || user.uid,
          name: cleanName,
          url: safeUrl,
          enabled: Boolean(input.enabled),
          events: cleanEvents,
          ...(cleanSecret ? { signingSecret: cleanSecret } : {}),
          lastStatus: existing?.lastStatus ?? null,
          lastTriggeredAt: existing?.lastTriggeredAt
            ? Timestamp.fromDate(existing.lastTriggeredAt)
            : null,
          createdAt: existing?.createdAt ? Timestamp.fromDate(existing.createdAt) : serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return id;
      } catch (err) {
        handleFirestoreError(err, existing ? OperationType.UPDATE : OperationType.CREATE, path);
        return id;
      }
    },
    [assertActivePaidPlan, accessContext, webhooks, user, activeWorkspaceId]
  );

  const deleteOutboundWebhook = useCallback<CrmActions['deleteOutboundWebhook']>(
    async (id) => {
      assertActivePaidPlan('delete outbound webhooks');
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can remove outbound webhooks.');
      }
      if (!user) {
        setWebhooks((prev) => prev.filter((w) => w.id !== id));
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/webhooks/${id}`;
      try {
        await deleteDoc(doc(db, 'workspaces', wsId, 'webhooks', id));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, path);
      }
    },
    [assertActivePaidPlan, accessContext, user, activeWorkspaceId]
  );

  const testOutboundWebhook = useCallback<CrmActions['testOutboundWebhook']>(
    async (id) => {
      assertActivePaidPlan('test outbound webhooks');
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can trigger outbound webhook tests.');
      }
      const wh = webhooks.find((w) => w.id === id);
      if (!wh) {
        throw new Error('Webhook endpoint not found.');
      }
      validateClientWebhookUrl(wh.url);

      if (!user) {
        const now = new Date();
        const logEntry: WebhookDeliveryLog = {
          id: generateRecordId('whlog'),
          webhookId: wh.id,
          webhookName: wh.name,
          event: 'webhook.test',
          url: wh.url,
          statusCode: 200,
          ok: true,
          latencyMs: 42,
          responsePreview:
            'Demo Mode preview — sign in with a verified account for live server-to-server HTTP delivery.',
          createdAt: now,
        };
        setWebhookLogs((prev) => [logEntry, ...prev].slice(0, 30));
        setWebhooks((prev) =>
          prev.map((w) => (w.id === id ? { ...w, lastStatus: 200, lastTriggeredAt: now } : w))
        );
        return logEntry;
      }

      const wsId = activeWorkspaceId || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch('/api/webhooks/outbound/test', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          workspaceId: wsId,
          webhookId: wh.id,
          webhookName: wh.name,
          url: wh.url,
          event: 'webhook.test',
          ...(wh.signingSecret ? { signingSecret: wh.signingSecret } : {}),
          payload: {
            test: true,
            workspaceId: wsId,
            workspaceName: workspace?.name || 'Veylo CRM',
          },
        }),
      });
      const body = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        delivery?: {
          ok: boolean;
          statusCode: number;
          latencyMs: number;
          responsePreview: string;
        };
      };
      if (!resp.ok && !body.delivery) {
        throw new Error(body.error || 'Unable to send test webhook.');
      }
      const statusCode = Math.max(0, Math.min(999, body.delivery?.statusCode ?? resp.status));
      const ok = Boolean(body.delivery?.ok ?? resp.ok);
      const latencyMs = Math.max(0, Math.min(120000, Math.round(body.delivery?.latencyMs ?? 0)));
      const responsePreview = clampString(
        body.delivery?.responsePreview || body.error || `HTTP ${statusCode}`,
        400
      );
      const logId = generateRecordId('whlog');
      await setDoc(doc(db, 'workspaces', wsId, 'webhookLogs', logId), {
        webhookId: wh.id,
        webhookName: clampString(wh.name, 120) || 'Webhook',
        event: 'webhook.test',
        url: clampString(wh.url, 500),
        statusCode,
        ok,
        latencyMs,
        responsePreview,
        createdAt: serverTimestamp(),
      });
      await updateDoc(doc(db, 'workspaces', wsId, 'webhooks', wh.id), {
        lastStatus: statusCode,
        lastTriggeredAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }).catch(() => undefined);

      return {
        id: logId,
        webhookId: wh.id,
        webhookName: wh.name,
        event: 'webhook.test',
        url: wh.url,
        statusCode,
        ok,
        latencyMs,
        responsePreview,
        createdAt: new Date(),
      };
    },
    [assertActivePaidPlan, accessContext, webhooks, user, activeWorkspaceId, workspace?.name]
  );

  const staleDeals = useMemo<StaleDealItem[]>(
    () => detectStaleDeals(deals, activities, 5),
    [deals, activities]
  );

  const runStaleDealSweep = useCallback<CrmActions['runStaleDealSweep']>(async () => {
    assertActivePaidPlan('run stale-deal follow-up sweep');
    const targets = detectStaleDeals(deals, activities, 5);
    if (targets.length === 0) return 0;

    let created = 0;
    for (const item of targets) {
      await createActivity({
        type: 'Task',
        subject: `Follow up on stale deal: ${item.deal.title}`,
        body: `Inactive for ${item.daysInactive} days in stage "${item.deal.stage}". Created via Smart Stale-Deal Sweep.`,
        status: 'Open',
        priority: 'High',
        dueDate: todayISO(),
        outcome: '',
        contactId: item.deal.contactId,
        contactName: item.deal.contactName,
        companyId: item.deal.companyId,
        companyName: item.deal.companyName,
        dealId: item.deal.id,
        dealTitle: item.deal.title,
      });
      created += 1;
    }
    return created;
  }, [assertActivePaidPlan, deals, activities, createActivity]);

  const createBookingLink = useCallback<CrmActions['createBookingLink']>(
    async (input) => {
      assertActivePaidPlan('create booking links');
      const rawExternalUrl = typeof input.externalUrl === 'string' ? input.externalUrl.trim() : '';
      let normalizedExternalUrl = '';
      let detectedProvider: BookingProvider = input.provider || 'calcom';
      if (rawExternalUrl) {
        const urlCheck = validateExternalBookingUrl(rawExternalUrl);
        if (!urlCheck.valid) {
          throw new Error(urlCheck.reason || 'Invalid scheduling URL.');
        }
        normalizedExternalUrl = urlCheck.normalizedUrl;
        detectedProvider = urlCheck.provider;
      }
      const id = generateRecordId('book');
      const payload = {
        ownerId: user?.uid || 'local',
        slug: clampString(input.slug, 80) || `meet-${Date.now().toString(36)}`,
        title: clampString(input.title, 160) || '15-Min Intro Call',
        durationMinutes: Math.max(5, Math.min(480, Number(input.durationMinutes) || 15)),
        locationOrUrl: clampString(input.locationOrUrl || normalizedExternalUrl || 'Google Meet', 200),
        provider: detectedProvider,
        externalUrl: clampString(normalizedExternalUrl, 500),
        ownerName: clampString(input.ownerName || ownerName, FIELD_LIMITS.ownerName),
        availableDays: (input.availableDays || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']).slice(0, 7),
        startHour: Math.max(0, Math.min(23, Number(input.startHour) || 9)),
        endHour: Math.max(1, Math.min(24, Number(input.endHour) || 17)),
        active: Boolean(input.active),
        bookingsCount: 0,
        customFieldIds: (input.customFieldIds || []).slice(0, 10),
      };
      if (!user) {
        const now = new Date();
        setBookingLinks((prev) => [{ id, ...payload, createdAt: now, updatedAt: now }, ...prev]);
        return id;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/bookingLinks/${id}`;
      try {
        await setDoc(doc(db, 'workspaces', wsId, 'bookingLinks', id), {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return id;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
      }
    },
    [user, activeWorkspaceId, ownerName, assertActivePaidPlan]
  );

  const updateBookingLink = useCallback<CrmActions['updateBookingLink']>(
    async (id, patch) => {
      assertActivePaidPlan('update booking links');
      const existing = bookingLinks.find((b) => b.id === id);
      if (!existing) return;

      let nextExternalUrl = existing.externalUrl || '';
      let nextProvider: BookingProvider = patch.provider ?? existing.provider ?? 'calcom';
      if (patch.externalUrl !== undefined) {
        const trimmed = patch.externalUrl.trim();
        if (trimmed) {
          const urlCheck = validateExternalBookingUrl(trimmed);
          if (!urlCheck.valid) {
            throw new Error(urlCheck.reason || 'Invalid scheduling URL.');
          }
          nextExternalUrl = urlCheck.normalizedUrl;
          if (!patch.provider) {
            nextProvider = urlCheck.provider;
          }
        } else {
          nextExternalUrl = '';
        }
      }

      const updatedFields = {
        slug: clampString(patch.slug ?? existing.slug, 80) || existing.slug,
        title: clampString(patch.title ?? existing.title, 160) || existing.title,
        durationMinutes: Math.max(
          5,
          Math.min(480, Number(patch.durationMinutes ?? existing.durationMinutes) || 15)
        ),
        locationOrUrl: clampString(patch.locationOrUrl ?? existing.locationOrUrl, 200),
        provider: nextProvider,
        externalUrl: clampString(nextExternalUrl, 500),
        ownerName: clampString(patch.ownerName ?? existing.ownerName ?? ownerName, FIELD_LIMITS.ownerName),
        availableDays: (patch.availableDays ?? existing.availableDays).slice(0, 7),
        startHour: Math.max(0, Math.min(23, Number(patch.startHour ?? existing.startHour) || 9)),
        endHour: Math.max(1, Math.min(24, Number(patch.endHour ?? existing.endHour) || 17)),
        active: patch.active ?? existing.active,
        bookingsCount: Math.max(0, Number(patch.bookingsCount ?? existing.bookingsCount) || 0),
        customFieldIds: (patch.customFieldIds ?? existing.customFieldIds).slice(0, 10),
      };
      if (!user) {
        setBookingLinks((prev) =>
          prev.map((b) => (b.id === id ? { ...b, ...updatedFields, updatedAt: new Date() } : b))
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/bookingLinks/${id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'bookingLinks', id), {
          ...updatedFields,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, bookingLinks, ownerName, assertActivePaidPlan]
  );

  const deleteBookingLink = useCallback<CrmActions['deleteBookingLink']>(
    async (id) => {
      assertActivePaidPlan('delete booking links');
      if (!user) {
        setBookingLinks((prev) => prev.filter((b) => b.id !== id));
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/bookingLinks/${id}`;
      try {
        await deleteDoc(doc(db, 'workspaces', wsId, 'bookingLinks', id));
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, path);
      }
    },
    [user, activeWorkspaceId]
  );

  const bookMeetingSlot = useCallback<CrmActions['bookMeetingSlot']>(
    async (link, booking) => {
      let companyId = '';
      if (booking.companyName.trim()) {
        const match = companies.find(
          (c) => c.name.toLowerCase() === booking.companyName.trim().toLowerCase()
        );
        if (match) {
          companyId = match.id;
        } else {
          companyId = await createCompany({
            name: booking.companyName.trim(),
            domain: '',
            industry: 'General',
            size: '1-10',
            annualRevenue: 0,
            phone: booking.phone,
            city: '',
            country: '',
            accountType: 'Prospect',
            notes: `Created via booking link "${link.title}".`,
            customValues: {},
          });
        }
      }

      const existingContact = contacts.find(
        (c) => c.email.toLowerCase() === booking.email.trim().toLowerCase()
      );
      const contactId = existingContact
        ? existingContact.id
        : await createContact({
            firstName: booking.firstName.trim(),
            lastName: booking.lastName.trim(),
            email: booking.email.trim(),
            phone: booking.phone.trim(),
            jobTitle: '',
            companyId,
            companyName: booking.companyName.trim(),
            lifecycleStage: 'SQL',
            leadStatus: 'Connected',
            leadScore: 70,
            source: 'Inbound Form',
            tags: ['Booked Meeting'],
            notes: booking.notes.trim(),
            lastContactedAt: todayISO(),
            customValues: sanitizeCustomValues(booking.customValues),
          });

      const primaryPipeline = pipelines[0] || DEFAULT_PIPELINES[0];
      const firstOpenStage =
        primaryPipeline.stages.find((s) => s.kind === 'open') || primaryPipeline.stages[0];

      const dealId = await createDeal({
        pipelineId: primaryPipeline.id,
        title: `${booking.companyName.trim() || `${booking.firstName} ${booking.lastName}`} — ${link.title}`,
        companyId,
        companyName: booking.companyName.trim(),
        contactId,
        contactName: `${booking.firstName.trim()} ${booking.lastName.trim()}`,
        value: 3500,
        stage: firstOpenStage?.stage || 'Discovery',
        probability: firstOpenStage?.defaultProbability ?? 20,
        status: 'Open',
        priority: 'High',
        expectedCloseDate: offsetDaysISO(14),
        source: 'Inbound Form',
        lostReason: '',
        notes: booking.notes.trim() || `Booked ${booking.date} at ${booking.slotTime}.`,
        customValues: {},
      });

      await createActivity({
        type: 'Meeting',
        subject: `${link.title} (${booking.slotTime})`,
        body: `Scheduled via booking link (${link.locationOrUrl}). ${booking.notes}`,
        status: 'Open',
        priority: 'High',
        dueDate: booking.date || todayISO(),
        outcome: '',
        contactId,
        contactName: `${booking.firstName.trim()} ${booking.lastName.trim()}`,
        companyId,
        companyName: booking.companyName.trim(),
        dealId,
        dealTitle: `${booking.companyName.trim() || booking.firstName} — ${link.title}`,
      });

      await updateBookingLink(link.id, {
        bookingsCount: link.bookingsCount + 1,
      });

      return { contactId, dealId };
    },
    [companies, contacts, pipelines, createCompany, createContact, createDeal, createActivity, updateBookingLink]
  );

  const applyIndustryBlueprint = useCallback<CrmActions['applyIndustryBlueprint']>(
    async (blueprint) => {
      await updateWorkspace({
        industry: blueprint.industryLabel,
        pipelines: blueprint.pipelines,
        customStages: blueprint.pipelines[0]?.stages || DEFAULT_PIPELINE_STAGES,
        customFields: blueprint.customFields,
      });

      for (const tpl of blueprint.starterCampaigns) {
        const exists = campaigns.some(
          (c) => c.name.toLowerCase() === tpl.name.toLowerCase()
        );
        if (!exists) {
          await createCampaign({
            kind: tpl.kind,
            name: tpl.name,
            subject: tpl.subject,
            body: tpl.body,
            status: 'Active',
            sentCount: 0,
            replyCount: 0,
            conversionCount: 0,
            mappedCustomFieldIds: [],
          });
        }
      }
    },
    [updateWorkspace, campaigns, createCampaign]
  );

  const createTeamMember = useCallback<CrmActions['createTeamMember']>(
    async (input) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can add team members.');
      }
      const id = generateRecordId('tm');
      const payload = {
        ownerId: user?.uid || 'local',
        name: clampString(input.name, FIELD_LIMITS.ownerName) || 'Team Member',
        email: clampString(input.email, FIELD_LIMITS.email) || 'member@example.com',
        role: input.role,
        monthlyQuota: Math.max(0, Math.min(100000000, Number(input.monthlyQuota) || 0)),
        active: Boolean(input.active),
      };
      if (!user) {
        const now = new Date();
        setTeamMembers((prev) =>
          [...prev, { id, ...payload, createdAt: now, updatedAt: now }].sort(
            (a, b) => b.monthlyQuota - a.monthlyQuota
          )
        );
        return id;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/teamMembers/${id}`;
      try {
        await setDoc(doc(db, 'workspaces', wsId, 'teamMembers', id), {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return id;
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
      }
    },
    [user, activeWorkspaceId, accessContext]
  );

  const updateTeamMember = useCallback<CrmActions['updateTeamMember']>(
    async (id, patch) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can update team members.');
      }
      const existing = teamMembers.find((m) => m.id === id);
      if (!existing) return;
      const updatedFields = {
        name: clampString(patch.name ?? existing.name, FIELD_LIMITS.ownerName) || existing.name,
        email: clampString(patch.email ?? existing.email, FIELD_LIMITS.email) || existing.email,
        role: patch.role ?? existing.role,
        monthlyQuota: Math.max(
          0,
          Math.min(100000000, Number(patch.monthlyQuota ?? existing.monthlyQuota) || 0)
        ),
        active: patch.active ?? existing.active,
      };
      if (!user) {
        setTeamMembers((prev) =>
          prev.map((m) => (m.id === id ? { ...m, ...updatedFields, updatedAt: new Date() } : m))
        );
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/teamMembers/${id}`;
      try {
        await updateDoc(doc(db, 'workspaces', wsId, 'teamMembers', id), {
          ...updatedFields,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, teamMembers, accessContext]
  );

  const deleteTeamMember = useCallback<CrmActions['deleteTeamMember']>(
    async (id) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can remove team members.');
      }
      const target = teamMembers.find((m) => m.id === id);
      if (target?.role === 'Owner') {
        throw new Error('The workspace owner cannot be removed.');
      }
      if (!user) {
        setTeamMembers((prev) => prev.filter((m) => m.id !== id));
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      const path = `workspaces/${wsId}/teamMembers/${id}`;
      try {
        await deleteDoc(doc(db, 'workspaces', wsId, 'teamMembers', id));
        if (target?.email) {
          const cleanEmail = target.email.trim().toLowerCase();
          try {
            const membersSnap = await getDocs(
              query(collection(db, 'workspaces', wsId, 'members'), limit(250))
            );
            for (const memberDoc of membersSnap.docs) {
              const m = memberDoc.data();
              const docEmail = typeof m.email === 'string' ? m.email.trim().toLowerCase() : '';
              if (docEmail === cleanEmail && m.role === 'company_staff') {
                await updateDoc(doc(db, 'workspaces', wsId, 'members', memberDoc.id), {
                  status: 'revoked',
                  active: false,
                  seatAccessState: 'revoked',
                  revokedAt: serverTimestamp(),
                  updatedAt: serverTimestamp(),
                });
                await updateDoc(doc(db, 'user_memberships', memberDoc.id), {
                  status: 'suspended',
                  updatedAt: serverTimestamp(),
                }).catch(() => {
                  // Non-fatal if user_memberships rule only allows self/admin updates
                });
              }
            }
          } catch {
            // Non-fatal fallback if roster query is unavailable
          }
        }
        void recordAuditLog({
          action: 'TEAM_MEMBER_REMOVED',
          entityType: 'team',
          entityId: id,
          entityName: target?.name || target?.email || id,
          metadata: {
            removedEmail: target?.email || '',
            role: target?.role || 'company_staff',
          },
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, path);
      }
    },
    [user, activeWorkspaceId, accessContext, teamMembers, recordAuditLog]
  );

  const createStaffInvite = useCallback<CrmActions['createStaffInvite']>(
    async (rawEmail) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can generate staff invites.');
      }
      if (!user) {
        throw new Error('Sign in and activate a paid plan to invite staff members.');
      }
      const cleanEmail = clampString(
        sanitizeExternalText(rawEmail, FIELD_LIMITS.email).toLowerCase(),
        FIELD_LIMITS.email
      );
      if (!cleanEmail || !cleanEmail.includes('@')) {
        throw new Error('Enter a valid staff email address.');
      }
      const targetWsId = activeWorkspaceId || workspace?.id || user.uid;

      // Primary atomic path: backend Firestore transaction enforcing (activeStaff + pendingInvites) < totalAllowedStaff
      try {
        const idToken = await user.getIdToken();
        const apiResp = await fetch('/api/invites/create', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            workspaceId: targetWsId,
            email: cleanEmail,
          }),
        });
        const apiData = (await apiResp.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          invite?: {
            id: string;
            code: string;
            email: string;
            companyId: string;
            systemRole: 'company_staff';
            status: 'pending';
            invitedByUid: string;
            invitedByEmail: string;
            expiresAt: string;
            createdAt: string;
            updatedAt: string;
          };
        };
        if (apiResp.ok && apiData.invite) {
          void recordAuditLog({
            action: 'TEAM_MEMBER_INVITED',
            entityType: 'team',
            entityId: apiData.invite.id,
            entityName: cleanEmail,
            metadata: { systemRole: 'company_staff' },
          });
          return {
            ...apiData.invite,
            expiresAt: new Date(apiData.invite.expiresAt),
            createdAt: new Date(apiData.invite.createdAt),
            updatedAt: new Date(apiData.invite.updatedAt),
          };
        }
        // Fail closed on seat limits / permission / validation errors
        if (apiResp.status !== 503) {
          throw new Error(apiData.error || 'Unable to generate staff invite.');
        }
      } catch (err) {
        if (
          err instanceof Error &&
          !err.message.includes('Failed to fetch') &&
          !err.message.includes('NetworkError')
        ) {
          throw err;
        }
      }

      // Fallback client transaction when server Admin SDK IAM is not provisioned
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const bytes = new Uint8Array(8);
      if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
        window.crypto.getRandomValues(bytes);
      } else {
        for (let i = 0; i < bytes.length; i++) {
          bytes[i] = Math.floor(Math.random() * 256);
        }
      }
      const codeSuffix = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
      const code = `KST-${codeSuffix}`;
      const id = generateRecordId('inv');
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      const companyId = workspace?.companyId || targetWsId;
      const invitedByUid = user.uid;
      const invitedByEmail = clampString(
        user.email || workspace?.ownerEmail || 'owner@kestrel-crm.local',
        FIELD_LIMITS.email
      );
      const inviteRecord: StaffInvite = {
        id,
        code,
        email: cleanEmail,
        companyId,
        systemRole: 'company_staff',
        status: 'pending',
        invitedByUid,
        invitedByEmail,
        expiresAt,
        createdAt: now,
        updatedAt: now,
      };
      const path = `workspaces/${targetWsId}/inviteCodes/${id}`;
      try {
        const pendingInvitesNow = inviteCodes.filter(
          (inv) => inv.status === 'pending' && inv.expiresAt.getTime() > Date.now()
        ).length;
        await runTransaction(db, async (tx) => {
          const wsSnap = await tx.get(doc(db, 'workspaces', targetWsId));
          if (!wsSnap.exists()) {
            throw new Error('Workspace not found.');
          }
          const wsData = wsSnap.data();
          const summary = computeWorkspaceBillingSummary(
            {
              plan: wsData.plan,
              licenseStatus: wsData.licenseStatus,
              baseSeats: wsData.baseSeats,
              extraSeats: wsData.extraSeats,
              licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt),
              suspended: wsData.suspended,
            },
            activeStaffCount,
            pendingInvitesNow
          );
          if (!summary.isPlanActive) {
            throw new Error('Activate or renew your workspace plan before inviting staff.');
          }
          if (activeStaffCount + pendingInvitesNow >= summary.totalAllowedStaff) {
            throw new Error(
              `Seat Limit Reached (${activeStaffCount} active + ${pendingInvitesNow} pending / ${summary.totalAllowedStaff} staff invites allowed). Upgrade your plan or add extra staff seats.`
            );
          }
          tx.set(doc(db, 'workspaces', targetWsId, 'inviteCodes', id), {
            code,
            email: cleanEmail,
            companyId,
            systemRole: 'company_staff',
            status: 'pending',
            invitedByUid,
            invitedByEmail,
            expiresAt: Timestamp.fromDate(expiresAt),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(db, 'invite_directory', code), {
            inviteDocId: id,
            code,
            workspaceId: targetWsId,
            companyId,
            email: cleanEmail,
            systemRole: 'company_staff',
            status: 'pending',
            invitedByUid,
            invitedByEmail,
            expiresAt: Timestamp.fromDate(expiresAt),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        });
        return inviteRecord;
      } catch (err) {
        if (err instanceof Error && err.message.includes('Seat Limit Reached')) {
          throw err;
        }
        handleFirestoreError(err, OperationType.CREATE, path);
        return inviteRecord;
      }
    },
    [user, activeWorkspaceId, accessContext, workspace, inviteCodes, activeStaffCount]
  );

  const revokeStaffInvite = useCallback<CrmActions['revokeStaffInvite']>(
    async (id) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can revoke staff invites.');
      }
      if (!user) {
        setInviteCodes((prev) =>
          prev.map((inv) => (inv.id === id ? { ...inv, status: 'revoked', updatedAt: new Date() } : inv))
        );
        return;
      }
      const targetWsId = activeWorkspaceId || workspace?.id || user.uid;
      const targetInvite = inviteCodes.find((inv) => inv.id === id);
      const path = `workspaces/${targetWsId}/inviteCodes/${id}`;
      try {
        const batch = writeBatch(db);
        batch.update(doc(db, 'workspaces', targetWsId, 'inviteCodes', id), {
          status: 'revoked',
          updatedAt: serverTimestamp(),
        });
        if (targetInvite?.code && normalizeInviteCode(targetInvite.code)) {
          batch.update(doc(db, 'invite_directory', normalizeInviteCode(targetInvite.code)), {
            status: 'revoked',
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
        void recordAuditLog({
          action: 'TEAM_MEMBER_REVOKED',
          entityType: 'team',
          entityId: id,
          entityName: targetInvite?.email || id,
          metadata: { inviteCode: targetInvite?.code || '' },
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
    },
    [user, activeWorkspaceId, workspace, inviteCodes, accessContext, recordAuditLog]
  );

  const mergeDuplicateContacts = useCallback<CrmActions['mergeDuplicateContacts']>(
    async (primaryId, duplicateId) => {
      if (primaryId === duplicateId) return;
      const primary = contacts.find((c) => c.id === primaryId);
      const duplicate = contacts.find((c) => c.id === duplicateId);
      if (!primary || !duplicate) return;

      const primaryFullName = `${primary.firstName} ${primary.lastName}`.trim();
      const mergedTags = Array.from(new Set([...primary.tags, ...duplicate.tags])).slice(
        0,
        FIELD_LIMITS.maxTags
      );
      const mergedNotes = [
        primary.notes,
        duplicate.notes ? `[Merged from ${duplicate.firstName} ${duplicate.lastName}]: ${duplicate.notes}` : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      await updateContact(primary.id, {
        phone: primary.phone || duplicate.phone,
        jobTitle: primary.jobTitle || duplicate.jobTitle,
        companyId: primary.companyId || duplicate.companyId,
        companyName: primary.companyName || duplicate.companyName,
        leadScore: Math.max(primary.leadScore, duplicate.leadScore),
        tags: mergedTags,
        notes: mergedNotes,
        customValues: { ...duplicate.customValues, ...primary.customValues },
      });

      for (const d of deals) {
        if (d.contactId === duplicate.id && d.status === 'Open') {
          await updateDeal(d.id, {
            contactId: primary.id,
            contactName: primaryFullName,
          });
        }
      }

      for (const act of activities) {
        if (act.contactId === duplicate.id && act.status === 'Open') {
          await updateActivity(act.id, {
            contactId: primary.id,
            contactName: primaryFullName,
          });
        }
      }

      for (const q of quotes) {
        if (q.contactId === duplicate.id && q.status !== 'Paid') {
          await updateQuote(q.id, {
            contactId: primary.id,
            contactName: primaryFullName,
          });
        }
      }

      await deleteContact(duplicate.id);

      await recordAuditLog({
        action: 'CONTACTS_MERGED',
        entityType: 'contact',
        entityId: primary.id,
        entityName: `${primaryFullName} (merged ${duplicate.firstName} ${duplicate.lastName})`,
        metadata: {
          primaryId: primary.id,
          duplicateId: duplicate.id,
          primaryEmail: primary.email,
          duplicateEmail: duplicate.email,
        },
      });
    },
    [
      contacts,
      deals,
      activities,
      quotes,
      updateContact,
      updateDeal,
      updateActivity,
      updateQuote,
      deleteContact,
      recordAuditLog,
    ]
  );

  const sendDealToOnboarding = useCallback<CrmActions['sendDealToOnboarding']>(
    async (deal) => {
      const onboardingPipeline =
        pipelines.find((p) => p.id !== deal.pipelineId) ||
        pipelines.find((p) => p.id === 'pipe_onboarding') ||
        pipelines[0];
      const targetStages = onboardingPipeline?.stages || DEFAULT_PIPELINE_STAGES;
      const firstOpenStage = targetStages.find((s) => s.kind === 'open') || targetStages[0];

      const newDealId = await createDeal({
        pipelineId: onboardingPipeline?.id || 'pipe_onboarding',
        title: `${deal.companyName || deal.title} Onboarding`,
        companyId: deal.companyId,
        companyName: deal.companyName,
        contactId: deal.contactId,
        contactName: deal.contactName,
        value: deal.value,
        ...(deal.currencyCode ? { currencyCode: deal.currencyCode } : {}),
        ...(deal.exchangeRateSnapshot ? { exchangeRateSnapshot: deal.exchangeRateSnapshot } : {}),
        stage: firstOpenStage?.stage || 'Kickoff Scheduled',
        probability: firstOpenStage?.defaultProbability ?? 40,
        status: 'Open',
        priority: deal.priority,
        expectedCloseDate: offsetDaysISO(14),
        source: deal.source,
        lostReason: '',
        notes: `Handed off from won sales deal "${deal.title}". ${deal.notes}`.trim(),
        customValues: deal.customValues || {},
      });

      await createActivity({
        type: 'Task',
        subject: `Run onboarding kickoff for ${deal.companyName || deal.contactName || deal.title}`,
        body: `1. Send welcome kit & portal access\n2. Confirm project timeline\n3. Schedule kickoff call`,
        status: 'Open',
        priority: 'High',
        dueDate: offsetDaysISO(1),
        outcome: '',
        contactId: deal.contactId,
        contactName: deal.contactName,
        companyId: deal.companyId,
        companyName: deal.companyName,
        dealId: newDealId,
        dealTitle: `${deal.companyName || deal.title} Onboarding`,
      });

      return newDealId;
    },
    [pipelines, createDeal, createActivity]
  );

  const buildSnapshotPure = useCallback((): WorkspaceBackupSnapshot => {
    const stripMeta = <T extends { ownerId?: string; ownerName?: string; createdAt?: Date; updatedAt?: Date }>(
      item: T
    ) => {
      const { ownerId: _oi, ownerName: _on, createdAt: _c, updatedAt: _u, ...rest } = item;
      return rest;
    };

    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      workspace: {
        name: workspace?.name || 'Veylo CRM',
        industry: workspace?.industry || 'B2B & Local Services',
        currency: workspace?.baseCurrency || workspace?.currency || 'USD',
        baseCurrency: workspace?.baseCurrency || workspace?.currency || 'USD',
        monthlyGoal: workspace?.monthlyGoal ?? 35000,
        interfaceMode: workspace?.interfaceMode || 'complete',
        customStages: workspace?.customStages || DEFAULT_PIPELINE_STAGES,
        pipelines: workspace?.pipelines || DEFAULT_PIPELINES,
        customFields: workspace?.customFields || DEFAULT_CUSTOM_FIELDS,
        serviceCatalog: workspace?.serviceCatalog || DEFAULT_SERVICE_CATALOG,
        savedViews: workspace?.savedViews || [],
        fileLinks: workspace?.fileLinks || [],
        dashboardLayout: workspace?.dashboardLayout || DEFAULT_DASHBOARD_LAYOUT,
      },
      companies: companies.map((c) => stripMeta(c)) as WorkspaceBackupSnapshot['companies'],
      contacts: contacts.map((c) => stripMeta(c)) as WorkspaceBackupSnapshot['contacts'],
      deals: deals.map((d) => stripMeta(d)) as WorkspaceBackupSnapshot['deals'],
      activities: activities.map((a) => stripMeta(a)) as WorkspaceBackupSnapshot['activities'],
      campaigns: campaigns.map((c) => stripMeta(c)) as WorkspaceBackupSnapshot['campaigns'],
      quotes: quotes.map((q) => stripMeta(q)) as WorkspaceBackupSnapshot['quotes'],
      automations: automations.map((a) => stripMeta(a)) as WorkspaceBackupSnapshot['automations'],
      bookingLinks: bookingLinks.map((b) => stripMeta(b)) as WorkspaceBackupSnapshot['bookingLinks'],
      teamMembers: teamMembers.map((m) => stripMeta(m)) as WorkspaceBackupSnapshot['teamMembers'],
    };
  }, [
    workspace,
    companies,
    contacts,
    deals,
    activities,
    campaigns,
    quotes,
    automations,
    bookingLinks,
    teamMembers,
  ]);

  const exportWorkspaceBackup = useCallback<CrmActions['exportWorkspaceBackup']>(() => {
    assertActivePaidPlan('export backups');
    const snapshot = buildSnapshotPure();

    // Asynchronously log backup export
    void recordAuditLog({
      action: 'BACKUP_EXPORTED',
      entityType: 'backup',
      entityId: 'backup_json',
      entityName: `${workspace?.name || 'Workspace'} Full JSON Backup`,
      metadata: {
        dealsCount: deals.length,
        contactsCount: contacts.length,
        companiesCount: companies.length,
        quotesCount: quotes.length,
      },
    });

    return snapshot;
  }, [
    assertActivePaidPlan,
    buildSnapshotPure,
    workspace,
    deals.length,
    contacts.length,
    companies.length,
    quotes.length,
    recordAuditLog,
  ]);

  const restoreWorkspaceBackup = useCallback<CrmActions['restoreWorkspaceBackup']>(
    async (rawSnapshot) => {
      assertActivePaidPlan('restore backups');
      if (!rawSnapshot || typeof rawSnapshot !== 'object') {
        throw new Error('Invalid backup file: expected a JSON workspace object.');
      }
      const snap = rawSnapshot as Partial<WorkspaceBackupSnapshot>;
      if (snap.schemaVersion !== 1 || !snap.workspace || typeof snap.workspace !== 'object') {
        throw new Error('Unsupported backup format (expected schemaVersion: 1).');
      }

      const safeId = (val: unknown, prefix: string) => {
        const s = typeof val === 'string' ? val.trim() : '';
        return /^[a-zA-Z0-9_-]{1,128}$/.test(s) ? s : generateRecordId(prefix);
      };
      const pickEnum = <T extends string>(val: unknown, allowed: readonly T[], fallback: T): T =>
        typeof val === 'string' && (allowed as readonly string[]).includes(val)
          ? (val as T)
          : fallback;

      const wsPipelines = sanitizePipelines(snap.workspace.pipelines, snap.workspace.customStages);
      const restoredWsCurrency = normalizeCurrencyCode(
        snap.workspace.baseCurrency ?? snap.workspace.currency,
        'USD'
      );
      const nextWsPatch = {
        name: clampString(snap.workspace.name || 'Restored Workspace', FIELD_LIMITS.workspaceName) || 'Restored Workspace',
        industry: clampString(snap.workspace.industry || 'General', FIELD_LIMITS.industry) || 'General',
        currency: restoredWsCurrency,
        baseCurrency: restoredWsCurrency,
        monthlyGoal: roundCurrencyAmount(
          Math.max(0, Math.min(1000000000, Number(snap.workspace.monthlyGoal) || 35000)),
          restoredWsCurrency
        ),
        interfaceMode: snap.workspace.interfaceMode === 'simple' ? ('simple' as const) : ('complete' as const),
        pipelines: wsPipelines,
        customStages: wsPipelines[0]?.stages || DEFAULT_PIPELINE_STAGES,
        customFields: sanitizeCustomFields(snap.workspace.customFields),
        serviceCatalog: sanitizeServiceCatalog(snap.workspace.serviceCatalog),
        savedViews: sanitizeSavedViews(snap.workspace.savedViews),
        fileLinks: sanitizeFileLinks(snap.workspace.fileLinks),
        dashboardLayout: sanitizeDashboardLayout(snap.workspace.dashboardLayout),
      };

      const uid = user?.uid || 'local';
      const now = new Date();

      const nextCompanies: Company[] = (Array.isArray(snap.companies) ? snap.companies : [])
        .slice(0, 500)
        .map((c) => ({
          id: safeId(c.id, 'cmp'),
          ownerId: uid,
          ownerName,
          name: clampString(c.name || 'Untitled Company', FIELD_LIMITS.companyName) || 'Untitled Company',
          domain: clampString(c.domain || '', FIELD_LIMITS.domain),
          industry: clampString(c.industry || 'General', FIELD_LIMITS.industry) || 'General',
          size: pickEnum(c.size, COMPANY_SIZES, '1-10'),
          annualRevenue: Math.max(0, Math.min(10000000000, Number(c.annualRevenue) || 0)),
          phone: clampString(c.phone || '', FIELD_LIMITS.phone),
          city: clampString(c.city || '', FIELD_LIMITS.cityCountry),
          country: clampString(c.country || '', FIELD_LIMITS.cityCountry),
          accountType: pickEnum(c.accountType, ACCOUNT_TYPES, 'Prospect'),
          notes: clampString(c.notes || '', FIELD_LIMITS.notes),
          customValues: sanitizeCustomValues(c.customValues),
          deletedAt: sanitizeDeletedAt(c.deletedAt),
          createdAt: now,
          updatedAt: now,
        }));

      const nextContacts: Contact[] = (Array.isArray(snap.contacts) ? snap.contacts : [])
        .slice(0, 1000)
        .map((c) => ({
          id: safeId(c.id, 'cnt'),
          ownerId: uid,
          ownerName,
          firstName: clampString(c.firstName || 'Unknown', FIELD_LIMITS.firstName) || 'Unknown',
          lastName: clampString(c.lastName || 'Contact', FIELD_LIMITS.lastName) || 'Contact',
          email: clampString(c.email || 'contact@example.com', FIELD_LIMITS.email) || 'contact@example.com',
          phone: clampString(c.phone || '', FIELD_LIMITS.phone),
          jobTitle: clampString(c.jobTitle || '', FIELD_LIMITS.jobTitle),
          companyId: clampString(c.companyId || '', 128),
          companyName: clampString(c.companyName || '', FIELD_LIMITS.companyName),
          lifecycleStage: pickEnum(c.lifecycleStage, LIFECYCLE_STAGES, 'Lead'),
          leadStatus: pickEnum(c.leadStatus, LEAD_STATUSES, 'New'),
          leadScore: Math.max(0, Math.min(100, Math.round(Number(c.leadScore) || 0))),
          source: pickEnum(c.source, LEAD_SOURCES, 'Inbound Form'),
          tags: Array.isArray(c.tags)
            ? c.tags.map((t) => clampString(String(t), FIELD_LIMITS.tag)).filter(Boolean).slice(0, FIELD_LIMITS.maxTags)
            : [],
          notes: clampString(c.notes || '', FIELD_LIMITS.notes),
          lastContactedAt: clampString(c.lastContactedAt || todayISO(), 40),
          customValues: sanitizeCustomValues(c.customValues),
          deletedAt: sanitizeDeletedAt(c.deletedAt),
          createdAt: now,
          updatedAt: now,
        }));

      const nextDeals: Deal[] = (Array.isArray(snap.deals) ? snap.deals : [])
        .slice(0, 1000)
        .map((d) => {
          const dCurr = isValidIsoCurrencyCode(d.currencyCode)
            ? normalizeCurrencyCode(d.currencyCode, restoredWsCurrency)
            : restoredWsCurrency;
          const dFx = sanitizeExchangeRateSnapshot(d.exchangeRateSnapshot);
          return {
            id: safeId(d.id, 'deal'),
            ownerId: uid,
            ownerName,
            pipelineId: clampString(d.pipelineId || wsPipelines[0]?.id || 'pipe_sales', 128) || 'pipe_sales',
            title: clampString(d.title || 'Untitled Deal', FIELD_LIMITS.title) || 'Untitled Deal',
            companyId: clampString(d.companyId || '', 128),
            companyName: clampString(d.companyName || '', FIELD_LIMITS.companyName),
            contactId: clampString(d.contactId || '', 128),
            contactName: clampString(d.contactName || '', FIELD_LIMITS.companyName),
            value: roundCurrencyAmount(
              Math.max(0, Math.min(1000000000, Number(d.value) || 0)),
              dCurr
            ),
            currencyCode: dCurr,
            ...(dFx ? { exchangeRateSnapshot: dFx } : {}),
            stage: clampString(d.stage || 'Discovery', 80) || 'Discovery',
            probability: Math.max(0, Math.min(100, Math.round(Number(d.probability) || 0))),
            status: d.status === 'Won' || d.status === 'Lost' ? d.status : 'Open',
            priority: pickEnum(d.priority, PRIORITIES, 'Medium'),
            expectedCloseDate: clampString(d.expectedCloseDate || todayISO(), 20) || todayISO(),
            source: pickEnum(d.source, LEAD_SOURCES, 'Inbound Form'),
            lostReason: clampString(d.lostReason || '', FIELD_LIMITS.lostReason),
            notes: clampString(d.notes || '', FIELD_LIMITS.notes),
            customValues: sanitizeCustomValues(d.customValues),
            deletedAt: sanitizeDeletedAt(d.deletedAt),
            createdAt: now,
            updatedAt: now,
          };
        });

      const nextActivities: Activity[] = (Array.isArray(snap.activities) ? snap.activities : [])
        .slice(0, 1000)
        .map((a) => ({
          id: safeId(a.id, 'act'),
          ownerId: uid,
          ownerName,
          type: pickEnum(a.type, ACTIVITY_TYPES, 'Note'),
          subject: clampString(a.subject || 'Activity', FIELD_LIMITS.subject) || 'Activity',
          body: clampString(a.body || '', FIELD_LIMITS.activityBody),
          status: a.status === 'Completed' ? 'Completed' : 'Open',
          priority: pickEnum(a.priority, PRIORITIES, 'Medium'),
          dueDate: clampString(a.dueDate || todayISO(), 20) || todayISO(),
          outcome: clampString(a.outcome || '', FIELD_LIMITS.outcome),
          contactId: clampString(a.contactId || '', 128),
          contactName: clampString(a.contactName || '', FIELD_LIMITS.companyName),
          companyId: clampString(a.companyId || '', 128),
          companyName: clampString(a.companyName || '', FIELD_LIMITS.companyName),
          dealId: clampString(a.dealId || '', 128),
          dealTitle: clampString(a.dealTitle || '', FIELD_LIMITS.title),
          deletedAt: sanitizeDeletedAt(a.deletedAt),
          createdAt: now,
          updatedAt: now,
        }));

      const nextCampaigns: Campaign[] = (Array.isArray(snap.campaigns) ? snap.campaigns : [])
        .slice(0, 200)
        .map((c) => ({
          id: safeId(c.id, 'cmpn'),
          ownerId: uid,
          ownerName,
          kind: pickEnum(c.kind, CAMPAIGN_KINDS, 'Email Template'),
          name: clampString(c.name || 'Template', FIELD_LIMITS.companyName) || 'Template',
          subject: clampString(c.subject || '', FIELD_LIMITS.campaignSubject),
          body: clampString(c.body || '', FIELD_LIMITS.campaignBody),
          status: pickEnum(c.status, CAMPAIGN_STATUSES, 'Draft'),
          sentCount: Math.max(0, Math.min(10000000, Math.round(Number(c.sentCount) || 0))),
          replyCount: Math.max(0, Math.min(10000000, Math.round(Number(c.replyCount) || 0))),
          conversionCount: Math.max(0, Math.min(10000000, Math.round(Number(c.conversionCount) || 0))),
          mappedCustomFieldIds: Array.isArray(c.mappedCustomFieldIds)
            ? c.mappedCustomFieldIds.map((id) => clampString(String(id), 64)).filter(Boolean).slice(0, 10)
            : [],
          createdAt: now,
          updatedAt: now,
        }));

      const nextQuotes: Quote[] = (Array.isArray(snap.quotes) ? snap.quotes : [])
        .slice(0, 500)
        .map((q) => {
          const qCurr = isValidIsoCurrencyCode(q.currencyCode)
            ? normalizeCurrencyCode(q.currencyCode, restoredWsCurrency)
            : restoredWsCurrency;
          const qFx = sanitizeExchangeRateSnapshot(q.exchangeRateSnapshot);
          const items = sanitizeQuoteItems(q.items, qCurr);
          const taxRate = Math.max(0, Math.min(100, Number(q.taxRate) || 0));
          const discount = roundCurrencyAmount(
            Math.max(0, Math.min(1000000000, Number(q.discount) || 0)),
            qCurr
          );
          return {
            id: safeId(q.id, 'qt'),
            ownerId: uid,
            ownerName,
            number: clampString(q.number || 'QT-1001', 40) || 'QT-1001',
            kind: q.kind === 'Invoice' ? 'Invoice' : 'Quote',
            title: clampString(q.title || 'Proposal', FIELD_LIMITS.title) || 'Proposal',
            dealId: clampString(q.dealId || '', 128),
            dealTitle: clampString(q.dealTitle || '', FIELD_LIMITS.title),
            companyId: clampString(q.companyId || '', 128),
            companyName: clampString(q.companyName || '', FIELD_LIMITS.companyName),
            contactId: clampString(q.contactId || '', 128),
            contactName: clampString(q.contactName || '', FIELD_LIMITS.companyName),
            status: pickEnum(q.status, QUOTE_STATUSES, 'Draft'),
            issueDate: clampString(q.issueDate || todayISO(), 20) || todayISO(),
            dueDate: clampString(q.dueDate || offsetDaysISO(14), 20) || offsetDaysISO(14),
            taxRate,
            discount,
            items,
            total: computeQuoteTotal(items, taxRate, discount, qCurr),
            currencyCode: qCurr,
            ...(qFx ? { exchangeRateSnapshot: qFx } : {}),
            notes: clampString(q.notes || '', FIELD_LIMITS.notes),
            deletedAt: sanitizeDeletedAt(q.deletedAt),
            createdAt: now,
            updatedAt: now,
          };
        });

      const nextAutomations: AutomationRule[] = (Array.isArray(snap.automations) ? snap.automations : [])
        .slice(0, 200)
        .map((a) => ({
          id: safeId(a.id, 'auto'),
          ownerId: uid,
          name: clampString(a.name || 'Automation', FIELD_LIMITS.companyName) || 'Automation',
          enabled: Boolean(a.enabled),
          trigger:
            a.trigger === 'lead_form_submitted' ||
            a.trigger === 'quote_paid' ||
            a.trigger === 'contact_created'
              ? a.trigger
              : 'deal_stage_changed',
          triggerValue: clampString(a.triggerValue || 'Any', 120),
          actionType:
            a.actionType === 'send_template' ||
            a.actionType === 'bump_lead_score' ||
            a.actionType === 'create_invoice'
              ? a.actionType
              : 'create_task',
          actionParam: clampString(a.actionParam || '', FIELD_LIMITS.lostReason),
          runCount: Math.max(0, Math.min(10000000, Math.round(Number(a.runCount) || 0))),
          createdAt: now,
          updatedAt: now,
        }));

      const nextBookings: BookingLink[] = (Array.isArray(snap.bookingLinks) ? snap.bookingLinks : [])
        .slice(0, 100)
        .map((b) => ({
          id: safeId(b.id, 'bk'),
          ownerId: uid,
          slug: clampString(b.slug || 'intro-call', 80) || 'intro-call',
          title: clampString(b.title || 'Intro Call', FIELD_LIMITS.title) || 'Intro Call',
          durationMinutes: Math.max(5, Math.min(480, Math.round(Number(b.durationMinutes) || 30))),
          locationOrUrl: clampString(b.locationOrUrl || '', 200),
          availableDays: Array.isArray(b.availableDays)
            ? b.availableDays.map((d) => clampString(String(d), 10)).filter(Boolean).slice(0, 7)
            : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
          startHour: Math.max(0, Math.min(23, Math.round(Number(b.startHour) ?? 9))),
          endHour: Math.max(1, Math.min(24, Math.round(Number(b.endHour) ?? 17))),
          active: Boolean(b.active),
          bookingsCount: Math.max(0, Math.min(10000000, Math.round(Number(b.bookingsCount) || 0))),
          customFieldIds: Array.isArray(b.customFieldIds)
            ? b.customFieldIds.map((id) => clampString(String(id), 64)).filter(Boolean).slice(0, 10)
            : [],
          createdAt: now,
          updatedAt: now,
        }));

      const nextTeamMembers: TeamMember[] = (Array.isArray(snap.teamMembers) ? snap.teamMembers : [])
        .slice(0, 100)
        .map((m) => ({
          id: safeId(m.id, 'tm'),
          ownerId: uid,
          name: clampString(m.name || 'Team Member', FIELD_LIMITS.ownerName) || 'Team Member',
          email: clampString(m.email || 'member@example.com', FIELD_LIMITS.email) || 'member@example.com',
          role: pickEnum(m.role, TEAM_ROLES, 'Sales Rep'),
          monthlyQuota: Math.max(0, Math.min(100000000, Number(m.monthlyQuota) || 0)),
          active: Boolean(m.active),
          createdAt: now,
          updatedAt: now,
        }));

      if (!user) {
        if (workspace) {
          setWorkspace({ ...workspace, ...nextWsPatch, updatedAt: now });
        }
        setCompanies(nextCompanies);
        setContacts(nextContacts);
        setDeals(nextDeals);
        setActivities(nextActivities);
        setCampaigns(nextCampaigns);
        setQuotes(nextQuotes);
        setAutomations(nextAutomations);
        setBookingLinks(nextBookings);
        setTeamMembers(nextTeamMembers);
      } else {
        await updateWorkspace(nextWsPatch);

        // Delete existing docs first so restores execute cleanly as pure creates
        const wsId = activeWorkspaceId || user.uid;
        const deleteRefs = [
          ...companies.map((c) => doc(db, 'workspaces', wsId, 'companies', c.id)),
          ...contacts.map((c) => doc(db, 'workspaces', wsId, 'contacts', c.id)),
          ...deals.map((d) => doc(db, 'workspaces', wsId, 'deals', d.id)),
          ...activities.map((a) => doc(db, 'workspaces', wsId, 'activities', a.id)),
          ...campaigns.map((c) => doc(db, 'workspaces', wsId, 'campaigns', c.id)),
          ...quotes.map((q) => doc(db, 'workspaces', wsId, 'quotes', q.id)),
          ...automations.map((a) => doc(db, 'workspaces', wsId, 'automations', a.id)),
          ...bookingLinks.map((b) => doc(db, 'workspaces', wsId, 'bookingLinks', b.id)),
          ...teamMembers.map((m) => doc(db, 'workspaces', wsId, 'teamMembers', m.id)),
        ];

        for (let i = 0; i < deleteRefs.length; i += 400) {
          const delBatch = writeBatch(db);
          for (const ref of deleteRefs.slice(i, i + 400)) {
            delBatch.delete(ref);
          }
          try {
            await delBatch.commit();
          } catch (err) {
            handleFirestoreError(err, OperationType.DELETE, `workspaces/${wsId}/restore-clear`);
          }
        }

        type WriteOp = { ref: ReturnType<typeof doc>; data: Record<string, unknown> };
        const writeOps: WriteOp[] = [];
        const enqueue = <T extends { id: string; createdAt: Date; updatedAt: Date }>(
          colName: string,
          items: T[]
        ) => {
          for (const item of items) {
            const { id, createdAt: _c, updatedAt: _u, ...rest } = item;
            writeOps.push({
              ref: doc(db, 'workspaces', wsId, colName, id),
              data: {
                ...rest,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              },
            });
          }
        };

        enqueue('companies', nextCompanies);
        enqueue('contacts', nextContacts);
        enqueue('deals', nextDeals);
        enqueue('activities', nextActivities);
        enqueue('campaigns', nextCampaigns);
        enqueue('quotes', nextQuotes);
        enqueue('automations', nextAutomations);
        enqueue('bookingLinks', nextBookings);
        enqueue('teamMembers', nextTeamMembers);

        for (let i = 0; i < writeOps.length; i += 400) {
          const batch = writeBatch(db);
          for (const op of writeOps.slice(i, i + 400)) {
            batch.set(op.ref, op.data);
          }
          try {
            await batch.commit();
          } catch (err) {
            handleFirestoreError(err, OperationType.WRITE, `workspaces/${wsId}/restore`);
          }
        }
      }

      const result = {
        companies: nextCompanies.length,
        contacts: nextContacts.length,
        deals: nextDeals.length,
        activities: nextActivities.length,
        quotes: nextQuotes.length,
      };

      await recordAuditLog({
        action: 'BACKUP_RESTORED',
        entityType: 'backup',
        entityId: 'backup_json',
        entityName: `${snap.workspace?.name || 'Workspace'} Full JSON Restore`,
        metadata: {
          restoredDeals: result.deals,
          restoredContacts: result.contacts,
          restoredCompanies: result.companies,
          restoredQuotes: result.quotes,
        },
      });

      return result;
    },
    [
      user,
      activeWorkspaceId,
      ownerName,
      workspace,
      companies,
      contacts,
      deals,
      activities,
      campaigns,
      quotes,
      automations,
      bookingLinks,
      teamMembers,
      updateWorkspace,
      recordAuditLog,
    ]
  );

  const workspaceKey = activeWorkspaceId || user?.uid || 'local';

  const flushFirestorePendingWrites = useCallback(async () => {
    if (!user) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setHasFirestoreUnsyncedChanges(true);
      setSyncStatus('offline-queued');
      return;
    }

    const byosManaged =
      Boolean(storageProviderRef.current?.isConnected()) ||
      activeStorageProvider === 'local-folder' ||
      hadConnectedByosRef.current;

    if (!byosManaged) {
      setSyncStatus('syncing');
    }

    try {
      await waitForPendingWrites(db);
      setHasFirestoreUnsyncedChanges(false);

      if (!byosManaged) {
        const cached = await loadCachedWorkspace(workspaceKey);
        if (cached && (cached.dirty || cached.localRevision > cached.syncedRevision)) {
          await markWorkspaceSynced({
            workspaceKey,
            syncedRevision: cached.localRevision,
            activeProviderId: activeStorageProvider,
          });
        }
        setHasByosUnsyncedChanges(false);
        setSyncTarget('firestore');
        setSyncStatus('saved');
      }
    } catch {
      setHasFirestoreUnsyncedChanges(true);
      setSyncStatus(
        typeof navigator !== 'undefined' && !navigator.onLine ? 'offline-queued' : 'error'
      );
    }
  }, [user, activeStorageProvider, workspaceKey]);

  // Initialize active BYOS StorageProvider + 5s debounced IndexedDB AutoSyncController (disabled in Demo Mode)
  useEffect(() => {
    autoSyncRef.current?.destroy();
    if (isDemoMode) {
      autoSyncRef.current = null;
      setHasByosUnsyncedChanges(false);
      setSyncTarget('byos');
      setSyncStatus('idle');
      return;
    }
    const existingSameProvider =
      storageProviderRef.current?.id === activeStorageProvider
        ? storageProviderRef.current
        : null;
    const provider = existingSameProvider ?? createStorageProvider(activeStorageProvider);
    storageProviderRef.current = provider;
    if (provider.isConnected()) {
      hadConnectedByosRef.current = true;
      setSyncTarget('byos');
    } else if (activeStorageProvider === 'local-folder') {
      setSyncTarget('byos');
    }
    setSyncStatus(provider.getSyncStatus());

    const controller = createAutoSyncController({
      workspaceKey,
      provider,
      debounceMs: 5000,
      onStatusChange: (nextStatus) => {
        if (nextStatus === 'saved') {
          setSyncTarget('byos');
        }
        setSyncStatus(nextStatus);
      },
      onUnsyncedChange: (dirty) => {
        setHasByosUnsyncedChanges(dirty);
      },
    });
    autoSyncRef.current = controller;
    setHasByosUnsyncedChanges(controller.hasUnsyncedChanges());

    return () => {
      controller.destroy();
    };
  }, [workspaceKey, activeStorageProvider, isDemoMode]);

  // Queue local IndexedDB edits + debounced 5s BYOS/Firestore sync only after baseline load
  useEffect(() => {
    if (isDemoMode || !workspace || loadingData || seeding || hydrating) {
      baselineSnapshotRef.current = null;
      return;
    }
    if (user && !isPassActiveRef.current) {
      return;
    }
    const snapshot = buildSnapshotPure();
    const fingerprint = getSnapshotFingerprint(snapshot);
    const prev = baselineSnapshotRef.current;
    if (!prev || prev.workspaceKey !== workspaceKey) {
      baselineSnapshotRef.current = { workspaceKey, fingerprint };
      return;
    }
    if (prev.fingerprint === fingerprint) {
      return;
    }
    baselineSnapshotRef.current = { workspaceKey, fingerprint };
    if (user) {
      setHasFirestoreUnsyncedChanges(true);
    }
    void autoSyncRef.current?.scheduleSave(snapshot).then(() => {
      if (user) {
        void flushFirestorePendingWrites();
      }
    });
  }, [
    isDemoMode,
    workspace,
    workspaceKey,
    buildSnapshotPure,
    loadingData,
    seeding,
    hydrating,
    user,
    flushFirestorePendingWrites,
  ]);

  // Attach native browser close-tab guard ONLY while unsynced IndexedDB/cloud changes exist (disabled in Demo Mode)
  useEffect(() => {
    if (isDemoMode) return;
    return attachUnsavedChangesGuard({
      hasUnsyncedChanges,
      onBeforeUnloadFlush: () => {
        void autoSyncRef.current?.flushNow();
        if (user) {
          void flushFirestorePendingWrites();
        }
      },
    });
  }, [isDemoMode, hasUnsyncedChanges, user, flushFirestorePendingWrites]);

  // Flush queued Firestore pending writes immediately on reconnect or tab focus
  useEffect(() => {
    if (!user) return;
    const handleOnlineOrVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      if (hasFirestoreUnsyncedChanges || hasByosUnsyncedChanges) {
        void flushFirestorePendingWrites();
      }
    };
    window.addEventListener('online', handleOnlineOrVisible);
    document.addEventListener('visibilitychange', handleOnlineOrVisible);
    return () => {
      window.removeEventListener('online', handleOnlineOrVisible);
      document.removeEventListener('visibilitychange', handleOnlineOrVisible);
    };
  }, [user, hasFirestoreUnsyncedChanges, hasByosUnsyncedChanges, flushFirestorePendingWrites]);

  const setStorageProvider = useCallback<CrmActions['setStorageProvider']>(
    (id) => {
      if (!canManageStorageConnections(accessContext)) {
        throw new Error('Only Company Admins can switch the primary storage provider.');
      }
      setActiveStorageProvider(id);
      if (workspace) {
        void updateWorkspace({ storageProvider: id });
      }
    },
    [accessContext, workspace, updateWorkspace]
  );

  const connectStorageProvider = useCallback<CrmActions['connectStorageProvider']>(
    async (id, options) => {
      assertActivePaidPlan('connect or sync BYOS cloud storage');
      if (!canManageStorageConnections(accessContext)) {
        throw new Error('Only Company Admins can connect primary storage providers.');
      }
      const provider =
        storageProviderRef.current?.id === id
          ? storageProviderRef.current
          : createStorageProvider(id);
      await provider.connect(options);
      storageProviderRef.current = provider;
      hadConnectedByosRef.current = true;
      setSyncTarget('byos');
      setActiveStorageProvider(id);
      setSyncStatus(provider.getSyncStatus());
      if (workspace) {
        await updateWorkspace({ storageProvider: id });
      }

      try {
        const cached = await loadCachedWorkspace(workspaceKey);
        const remote = await provider.loadWorkspace();
        if (remote.snapshot && (!cached || !cached.dirty)) {
          await restoreWorkspaceBackup(remote.snapshot);
          setHasByosUnsyncedChanges(false);
          setSyncStatus('saved');
        } else if (cached?.dirty || hasByosUnsyncedChanges) {
          if (autoSyncRef.current && id === activeStorageProvider) {
            await autoSyncRef.current.flushNow();
          } else {
            const saved = await provider.saveWorkspace(buildSnapshotPure());
            await markWorkspaceSynced({
              workspaceKey,
              syncedRevision: cached?.localRevision || 1,
              activeProviderId: id,
              remoteFileId: saved.remoteFileId,
              remoteUpdatedAt: saved.remoteUpdatedAt,
            });
            setHasByosUnsyncedChanges(false);
            setSyncStatus('saved');
          }
        } else {
          await provider.saveWorkspace(buildSnapshotPure());
          setHasByosUnsyncedChanges(false);
          setSyncStatus('saved');
        }
      } catch {
        // Keep connection active even if initial remote sync awaits next 5s tick
      }
    },
    [
      accessContext,
      workspace,
      updateWorkspace,
      workspaceKey,
      restoreWorkspaceBackup,
      buildSnapshotPure,
      hasByosUnsyncedChanges,
      activeStorageProvider,
    ]
  );

  const disconnectStorageProvider = useCallback<CrmActions['disconnectStorageProvider']>(
    async (id) => {
      if (!canManageStorageConnections(accessContext)) {
        throw new Error('Only Company Admins can disconnect primary storage providers.');
      }
      const provider =
        storageProviderRef.current?.id === id
          ? storageProviderRef.current
          : createStorageProvider(id);
      await provider.disconnect();
      hadConnectedByosRef.current = false;
      if (user) {
        setSyncTarget('firestore');
      }
      setSyncStatus(provider.getSyncStatus());
    },
    [accessContext, user]
  );

  const setEmailProvider = useCallback<CrmActions['setEmailProvider']>((id) => {
    setActiveEmailProvider(id);
  }, []);

  const deleteWorkspace = useCallback<CrmActions['deleteWorkspace']>(async () => {
    if (!canDeleteWorkspace(accessContext)) {
      throw new Error('Only Company Admins can delete the workspace.');
    }
    autoSyncRef.current?.destroy();
    hadConnectedByosRef.current = false;
    setHasByosUnsyncedChanges(false);
    setHasFirestoreUnsyncedChanges(false);
    await clearCachedWorkspace(workspaceKey);
    clearInMemoryGoogleToken();

    if (!user) {
      try {
        window.localStorage.removeItem(LOCAL_STORAGE_KEY);
      } catch {
        // ignore storage errors
      }
      const fresh = createEmptyWorkspaceState();
      setWorkspace(fresh.workspace);
      setCompanies(fresh.companies);
      setContacts(fresh.contacts);
      setDeals(fresh.deals);
      setActivities(fresh.activities);
      setCampaigns(fresh.campaigns);
      setQuotes(fresh.quotes);
      setAutomations(fresh.automations);
      setBookingLinks(fresh.bookingLinks);
      setTeamMembers(fresh.teamMembers);
      setAuditLogs([]);
      setPayments([]);
      setWebhooks([]);
      setWebhookLogs([]);
      return;
    }

    const wsId = activeWorkspaceId || user.uid;
    const subcollections = [
      'companies',
      'contacts',
      'deals',
      'activities',
      'campaigns',
      'quotes',
      'automations',
      'bookingLinks',
      'webhooks',
      'inbound_lead_queue',
      'teamMembers',
      'inviteCodes',
      'auditLogs',
    ];
    for (const colName of subcollections) {
      const snap = await getDocs(collection(db, 'workspaces', wsId, colName));
      const docs = snap.docs;
      for (let i = 0; i < docs.length; i += 400) {
        const batch = writeBatch(db);
        for (const d of docs.slice(i, i + 400)) {
          batch.delete(d.ref);
        }
        await batch.commit();
      }
    }
    await deleteDoc(doc(db, 'workspaces', wsId));
    await firebaseSignOut(auth);
  }, [accessContext, workspaceKey, activeWorkspaceId, user]);

  const refreshWorkspaceBilling = useCallback<CrmActions['refreshWorkspaceBilling']>(async () => {
    if (!user) return;
    const wsId = activeWorkspaceId || workspace?.id || user.uid;
    try {
      const snap = await getDocFromServer(doc(db, 'workspaces', wsId));
      if (!snap.exists()) return;
      const data = snap.data();
      setWorkspace((prev) =>
        prev
          ? {
              ...prev,
              suspended: Boolean(data.suspended),
              plan: normalizeLegacyOrTierPlan(data.plan),
              licenseStatus:
                data.licenseStatus === 'active' ||
                data.licenseStatus === 'expired' ||
                data.licenseStatus === 'suspended' ||
                data.licenseStatus === 'refunded'
                  ? data.licenseStatus
                  : 'unactivated',
              baseSeats: Math.max(0, Number(data.baseSeats) || 0),
              extraSeats: Math.max(0, Number(data.extraSeats) || 0),
              licenseExpiresAt: coerceDateOrNull(data.licenseExpiresAt),
              activatedAt: coerceDateOrNull(data.activatedAt),
              lastPaymentId: typeof data.lastPaymentId === 'string' ? data.lastPaymentId : undefined,
              dodoSubscriptionId:
                typeof data.dodoSubscriptionId === 'string' ? data.dodoSubscriptionId : undefined,
              activatedLicenseKey:
                typeof data.activatedLicenseKey === 'string' ? data.activatedLicenseKey : undefined,
            }
          : prev
      );
    } catch {
      // Fallback safely to live onSnapshot listener
    }
  }, [user, activeWorkspaceId, workspace?.id]);

  const startDodoCheckout = useCallback<CrmActions['startDodoCheckout']>(
    async ({ tier, addonType = 'plan', extraSeats, extraSeatPackCount, billingCycle }) => {
      if (!user) {
        throw new Error('Sign in with a verified account to purchase a plan.');
      }
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can purchase plans or extra staff seats.');
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const idempotencyKey =
        typeof window !== 'undefined' && typeof window.crypto?.randomUUID === 'function'
          ? window.crypto.randomUUID()
          : `chk_${wsId}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const resp = await fetch('/api/billing/dodo/checkout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          workspaceId: wsId,
          tier,
          addonType,
          ...(extraSeats !== undefined ? { extraSeats } : {}),
          ...(extraSeatPackCount !== undefined ? { extraSeatPackCount } : {}),
          ...(billingCycle ? { billingCycle } : {}),
        }),
      });
      const body = (await resp.json().catch(() => ({}))) as {
        checkoutUrl?: string;
        error?: string;
      };
      if (!resp.ok || !body.checkoutUrl) {
        throw new Error(
          body.error || 'Online checkout is being activated. Please contact support.'
        );
      }
      window.location.assign(body.checkoutUrl);
    },
    [user, accessContext, activeWorkspaceId, workspace?.id]
  );

  const requestSelfServeRefund = useCallback<CrmActions['requestSelfServeRefund']>(async () => {
    if (!user) {
      throw new Error('Sign in with a verified Company Admin account to request a refund.');
    }
    if (!canManageTeam(accessContext)) {
      throw new Error('Only Company Admins can request a refund.');
    }
    const wsId = activeWorkspaceId || workspace?.id || user.uid;
    const idToken = await user.getIdToken();
    const resp = await fetch('/api/billing/dodo/refund', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ workspaceId: wsId }),
    });
    const body = (await resp.json().catch(() => ({}))) as {
      ok?: boolean;
      refundId?: string | null;
      paymentId?: string;
      error?: string;
    };
    if (!resp.ok || !body.ok) {
      throw new Error(body.error || 'Unable to process instant refund right now.');
    }
    await refreshWorkspaceBilling();
    return {
      refundId: body.refundId ?? null,
      paymentId: body.paymentId || '',
    };
  }, [user, accessContext, activeWorkspaceId, workspace?.id, refreshWorkspaceBilling]);

  const transferOwnership = useCallback<CrmActions['transferOwnership']>(
    async (newOwnerUid) => {
      if (!user) {
        throw new Error('Sign in with a verified Company Admin account to transfer ownership.');
      }
      if (!canManageTeam(accessContext)) {
        throw new Error('Only the current Company Admin can transfer workspace ownership.');
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}/transfer-ownership`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ newOwnerUid }),
      });
      const body = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        newOwnerUid?: string;
        error?: string;
      };
      if (!resp.ok || !body.ok) {
        throw new Error(body.error || 'Unable to transfer workspace ownership right now.');
      }
      setMembershipRole('company_staff');
      await user.getIdToken(true).catch(() => undefined);
      await refreshWorkspaceBilling();
    },
    [user, accessContext, activeWorkspaceId, workspace?.id, refreshWorkspaceBilling]
  );

  const actions: CrmActions = useMemo(
    () => ({
      signInWithGoogle,
      signInWithMicrosoft,
      signInWithEmail,
      signUpWithEmail,
      setPendingInviteCode,
      setPendingPlatformInviteCode,
      redeemInviteCode,
      clearInviteFeedback,
      sendPasswordReset,
      resendVerificationEmail,
      refreshAuthUser,
      signOut,
      updateWorkspace,
      setInterfaceMode,
      updateCustomStages,
      updatePipelines,
      updateCustomFields,
      updateServiceCatalog,
      updateSavedViews,
      updateFileLinks,
      updateDashboardLayout,
      applyIndustryBlueprint,
      createCompany,
      updateCompany,
      deleteCompany,
      createContact,
      updateContact,
      deleteContact,
      mergeDuplicateContacts,
      importContactsBulk,
      importCompaniesBulk,
      loadMoreCollection,
      createDeal,
      updateDeal,
      moveDealStage,
      cloneDeal,
      sendDealToOnboarding,
      deleteDeal,
      createActivity,
      completeActivity,
      updateActivity,
      deleteActivity,
      restoreRecord,
      permanentlyDeleteRecord,
      emptyTrash,
      bulkUpdateContacts,
      bulkUpdateCompanies,
      bulkUpdateDeals,
      bulkMoveToTrash,
      createCampaign,
      updateCampaign,
      deleteCampaign,
      sendTemplateToContact,
      submitLeadForm,
      createQuote,
      updateQuote,
      updateQuoteStatus,
      convertQuoteToInvoice,
      deleteQuote,
      createAutomation,
      toggleAutomation,
      runAutomationTest,
      deleteAutomation,
      saveOutboundWebhook,
      deleteOutboundWebhook,
      testOutboundWebhook,
      runStaleDealSweep,
      createBookingLink,
      updateBookingLink,
      deleteBookingLink,
      bookMeetingSlot,
      createTeamMember,
      updateTeamMember,
      deleteTeamMember,
      createStaffInvite,
      revokeStaffInvite,
      recordAuditLog,
      exportWorkspaceBackup,
      restoreWorkspaceBackup,
      setStorageProvider,
      connectStorageProvider,
      disconnectStorageProvider,
      setEmailProvider,
      startDodoCheckout,
      requestSelfServeRefund,
      refreshWorkspaceBilling,
      transferOwnership,
      deleteWorkspace,
    }),
    [
      signInWithGoogle,
      signInWithMicrosoft,
      signInWithEmail,
      signUpWithEmail,
      setPendingInviteCode,
      setPendingPlatformInviteCode,
      redeemInviteCode,
      clearInviteFeedback,
      sendPasswordReset,
      resendVerificationEmail,
      refreshAuthUser,
      signOut,
      updateWorkspace,
      setInterfaceMode,
      updateCustomStages,
      updatePipelines,
      updateCustomFields,
      updateServiceCatalog,
      updateSavedViews,
      updateFileLinks,
      updateDashboardLayout,
      applyIndustryBlueprint,
      createCompany,
      updateCompany,
      deleteCompany,
      createContact,
      updateContact,
      deleteContact,
      mergeDuplicateContacts,
      importContactsBulk,
      importCompaniesBulk,
      loadMoreCollection,
      createDeal,
      updateDeal,
      moveDealStage,
      cloneDeal,
      sendDealToOnboarding,
      deleteDeal,
      createActivity,
      completeActivity,
      updateActivity,
      deleteActivity,
      restoreRecord,
      permanentlyDeleteRecord,
      emptyTrash,
      bulkUpdateContacts,
      bulkUpdateCompanies,
      bulkUpdateDeals,
      bulkMoveToTrash,
      createCampaign,
      updateCampaign,
      deleteCampaign,
      sendTemplateToContact,
      submitLeadForm,
      createQuote,
      updateQuote,
      updateQuoteStatus,
      convertQuoteToInvoice,
      deleteQuote,
      createAutomation,
      toggleAutomation,
      runAutomationTest,
      deleteAutomation,
      saveOutboundWebhook,
      deleteOutboundWebhook,
      testOutboundWebhook,
      runStaleDealSweep,
      createBookingLink,
      updateBookingLink,
      deleteBookingLink,
      bookMeetingSlot,
      createTeamMember,
      updateTeamMember,
      deleteTeamMember,
      createStaffInvite,
      revokeStaffInvite,
      recordAuditLog,
      exportWorkspaceBackup,
      restoreWorkspaceBackup,
      setStorageProvider,
      connectStorageProvider,
      disconnectStorageProvider,
      setEmailProvider,
      startDodoCheckout,
      requestSelfServeRefund,
      refreshWorkspaceBilling,
      transferOwnership,
      deleteWorkspace,
    ]
  );

  const activeCompanies = useMemo(
    () => companies.filter((c) => !isRecordTrashed(c)),
    [companies]
  );

  const activeContacts = useMemo(
    () => contacts.filter((c) => !isRecordTrashed(c)),
    [contacts]
  );

  const visibleDeals = useMemo(
    () =>
      filterRecordsForStaffVisibility(
        deals.filter((d) => !isRecordTrashed(d)),
        accessContext,
        workspace?.staffVisibilityMode
      ),
    [deals, accessContext, workspace?.staffVisibilityMode]
  );

  const visibleActivities = useMemo(
    () =>
      filterRecordsForStaffVisibility(
        activities.filter((a) => !isRecordTrashed(a)),
        accessContext,
        workspace?.staffVisibilityMode
      ),
    [activities, accessContext, workspace?.staffVisibilityMode]
  );

  const activeQuotes = useMemo(
    () => quotes.filter((q) => !isRecordTrashed(q)),
    [quotes]
  );

  const trashedRecords = useMemo(
    () => ({
      companies: companies.filter(isRecordTrashed),
      contacts: contacts.filter(isRecordTrashed),
      deals: filterRecordsForStaffVisibility(
        deals.filter(isRecordTrashed),
        accessContext,
        workspace?.staffVisibilityMode
      ),
      activities: filterRecordsForStaffVisibility(
        activities.filter(isRecordTrashed),
        accessContext,
        workspace?.staffVisibilityMode
      ),
      quotes: quotes.filter(isRecordTrashed),
    }),
    [companies, contacts, deals, activities, quotes, accessContext, workspace?.staffVisibilityMode]
  );

  return {
    user: authUser,
    isCloudSynced: Boolean(user),
    needsEmailVerification: Boolean(authUser && !authUser.emailVerified),
    authReady,
    authError,
    loadingData: loadingData || seeding || hydrating,
    workspace,
    activeWorkspaceId,
    pendingInviteCode,
    pendingPlatformInviteCode,
    platformOperatorRole,
    inviteError,
    inviteNotice,
    companies: activeCompanies,
    contacts: activeContacts,
    deals: visibleDeals,
    activities: visibleActivities,
    campaigns,
    quotes: activeQuotes,
    trashedRecords,
    automations,
    webhooks,
    webhookLogs,
    staleDeals,
    bookingLinks,
    teamMembers,
    workspaceMembers,
    inviteCodes,
    activeStaffCount,
    pendingInvitesCount,
    billingSummary,
    auditLogs,
    payments,
    pageLimits,
    accessContext,
    activeStorageProvider,
    activeEmailProvider,
    syncStatus,
    syncTarget,
    hasUnsyncedChanges,
    actions,
  };
}
