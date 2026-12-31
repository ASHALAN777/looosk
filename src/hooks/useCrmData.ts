import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildLeadSubmissionMarker,
  hasLeadSubmissionMarker,
  verifyByosReadBackForLead,
} from '../lib/publicLeadCommit';
import {
  User,
  createUserWithEmailAndPassword,
  getRedirectResult,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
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
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  BillingTierId,
  EntitlementBillingCategory,
  ExtraSeatBillingCycle,
  RawEntitlementInput,
  WorkspaceBillingSummary,
  coerceDateOrNull,
  computeWorkspaceBillingSummary,
  getPlanDisplayName,
  normalizeLegacyOrTierPlan,
} from '../lib/billingPlans';
import { requestDodoCheckoutSession } from '../lib/clientCheckout';
import { sendStaffInviteEmailRequest } from '../lib/emailSendersClient';
import { recordDepartureCrmVerified as recordDepartureCrmVerifiedApi } from '../lib/aiJobClient';
import {
  LEGACY_KESTREL_STORAGE_KEYS,
  readStorageWithLegacyFallback,
  removeStorageKeys,
  VEYLO_STORAGE_KEYS,
  writeStorageKey,
} from '../lib/browserStorage';
import { IndustryBlueprint } from '../lib/blueprints';
import { getAuthRequestHeaders, setClientAuthContext } from '../lib/authHeaders';
import {
  fetchWithRetryAfter,
  parseRetryAfterMs,
} from '../lib/httpRetry';
import { computeChangedFields } from '../lib/syncConflictEngine';
import {
  canCallerDeleteAttachment,
  mergeFileLinksConcurrent,
} from '../lib/byosAttachmentPolicy';
import type {
  DepartureEntityKind,
  DeparturePersistedSnapshot,
} from '../lib/teamDepartureBatch';
import {
  canReopenDeal,
  isClosedDealStatus,
  resolveReopenStage,
  sanitizeMeetingUrl,
} from '../lib/dealLockSecurity';
import {
  ByosConnectionState,
  deleteCrmFileRemote,
  discardOrphanAttachmentRecovery,
  fetchCrmFileBlob,
  relinkCrmAttachmentRemote,
  resolveByosConnectionState,
  retryOrphanAttachmentRecovery,
  setWorkspaceByosStage,
  syncRemoteByosFiles,
  uploadCrmAttachment,
} from '../lib/byosFiles';
import { setSmtpRuntimeConfig } from '../lib/emailProviders';
import { canOperateMasterConsole, isMasterAdminSession } from '../lib/adminConfig';
import {
  OperationType,
  auth,
  db,
  googleProvider,
  handleFirestoreError,
  isFirebaseConfigured,
} from '../lib/firebase';
import {
  bindGoogleAuthToFirebaseUser,
  clearInMemoryGoogleToken,
  getValidGoogleToken,
  refreshGoogleDriveAccessToken,
} from '../lib/googleWorkspaceAuth';
import {
  CacheCorruptionError,
  LocalStorageQuotaError,
  LocalStorageUnavailableError,
  buildPartitionKey,
  clearCachedWorkspace,
  clearPreviewBlobCache,
  clearStorageQuotaWarning,
  clearVaultMemoryCache,
  clearWorkspaceConflicts,
  clearWorkspaceIndexedDbData,
  clearWorkspaceSyncOperations,
  deleteConflictCopy,
  enqueueIdempotentSyncOperation,
  getPendingSyncOperations,
  listAttachmentOrphanRecoveries,
  listConflictCopies,
  listCrmHistoryFromStore,
  loadMigrationState,
  markWorkspaceSynced,
  onStorageQuotaChange,
} from '../lib/indexedDbStore';
import {
  CrmHistoryEvent,
  deterministicHistoryId,
  normalizeRealDateIso,
} from '../lib/crmHistory';
import { getDemoVaultInitialLinks } from '../lib/demoVault';
import {
  UserAccessContext,
  canAccessAssignedRecord,
  canDeleteSharedRecord,
  canDeleteWorkspace,
  canEditSharedRecord,
  canManageBilling,
  canManageStorageConnections,
  canManageTeam,
  canViewAuditLogs,
  extractAccessContextFromTokenResult,
  filterRecordsForStaffVisibility,
} from '../lib/rbac';
import {
  CustomRolePermissionError,
  type EffectiveCustomRolePermissions,
  canPerformCustomRoleAction,
} from '../lib/customRoleEnforcement';
import { sanitizeAuditMetadata, sanitizeExternalText } from '../lib/sanitization';
import {
  isDemoVaultFileLink,
  isSeededRecord,
} from '../lib/seededCleanup';
import {
  ByosTransportError,
  FolderDiscoveryResult,
  getDefaultTeamSettings,
  sha256Hex,
} from '../lib/byosPartitionEngine';
import {
  PartitionedStorageProvider,
  createPartitionedStorageProvider,
} from '../lib/byosProviderTransports';
import {
  AutoSyncController,
  ResumableMigrationResult,
  StorageAuthExpiredError,
  StorageConnectOptions,
  StorageLoadResult,
  StorageProvider,
  attachUnsavedChangesGuard,
  clearAllLocalFolderHandles,
  createAutoSyncController,
  hydrateLocalFolderHandleConnection,
  requestLocalFolderPermission,
  resolveRemotePullWithConflictCopy,
  runResumableByosMigration,
} from '../lib/storageProviders';
import {
  deriveRecordPayloadFromSnapshot,
  mapEntityTypeToSyncModule,
  recordRevisionKey,
  stripDatesToJsonPayload,
} from '../lib/pgCrmMapper';
import {
  buildDeterministicIdempotencyKey,
  createLogicalActionId,
  WorkspaceSyncController,
  type DirectCommitInput,
} from '../lib/syncClient';
import {
  buildPublicFormDocPayload,
  detectBookingProvider,
  sanitizeLeadFormConfig,
  validateExternalBookingUrl,
} from '../lib/formConfig';
import { applyDeterministicLeadScores, calculateLeadScore } from '../lib/leadScoring';
import {
  ACCOUNT_TYPES,
  ACTIVITY_TYPES,
  ALLOWED_CUSTOM_ROLE_PERMISSIONS,
  AccountType,
  Activity,
  AttachmentOrphanRecoveryRecord,
  AuditLogAction,
  AuditLogEntry,
  AuditLogEntityType,
  AuthoritativeSeatBreakdown,
  AutomationRule,
  BookingLink,
  BookingProvider,
  ByosMigrationState,
  CAMPAIGN_KINDS,
  CAMPAIGN_STATUSES,
  COMPANY_SIZES,
  CURRENCIES,
  Campaign,
  Company,
  CompanyCustomRole,
  ConflictCopyRecord,
  Contact,
  CrmFileLink,
  CrmFileLinkedEntityType,
  CurrencyCode,
  CustomFieldDefinition,
  CustomRolePermissionKey,
  DEFAULT_CUSTOM_FIELDS,
  DEFAULT_DASHBOARD_LAYOUT,
  DEFAULT_PIPELINES,
  DEFAULT_PIPELINE_STAGES,
  DEFAULT_SERVICE_CATALOG,
  DashboardWidgetId,
  Deal,
  DealStage,
  DrivePullResult,
  EmailProviderId,
  FIELD_LIMITS,
  HandoverSagaStage,
  InterfaceMode,
  LEAD_SOURCES,
  LEAD_STATUSES,
  LIFECYCLE_STAGES,
  LeadAssignmentRecord,
  LifecycleStage,
  MemberRevenueAttestation,
  OutboundWebhookConfig,
  OwnershipTransferCoordination,
  PRIORITIES,
  PaymentRecord,
  PendingLegacyMigrationState,
  PipelineDefinition,
  PipelineStageConfig,
  PlatformOperatorRole,
  QUOTE_STATUSES,
  Quote,
  QuoteLineItem,
  QuoteStatus,
  SavedCustomView,
  ScopedShareCoordination,
  ServiceCatalogItem,
  StaffInvite,
  StorageProviderId,
  StorageQuotaStatus,
  SyncQueueOperation,
  SyncStatus,
  TEAM_ROLES,
  TeamActivityItem,
  TeamMember,
  TeamMemberDirectoryEntry,
  TeamNotificationItem,
  TeamSettingsDoc,
  Workspace,
  WorkspaceBackupSnapshot,
  WorkspaceMember,
  WorkspaceSyncUiState,
  normalizeCustomRolePermissions,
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
    case 'auth/invalid-api-key':
      return 'The configured Firebase API key was rejected. Verify VITE_FIREBASE_API_KEY in your environment settings.';
    case 'auth/unauthorized-domain': {
      const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
      return `Domain "${host}" is not authorized for Firebase sign-in. Add it in Firebase Console → Authentication → Settings → Authorized domains.`;
    }
    case 'auth/user-disabled':
      return 'This account has been disabled. Contact your workspace or platform administrator.';
    case 'auth/requires-recent-login':
      return 'Please sign in again to complete this security-sensitive action.';
    case 'auth/operation-not-allowed':
    case 'auth/configuration-not-found':
      return providerLabel
        ? `${providerLabel} sign-in is not yet enabled in Firebase Console (Authentication → Sign-in method).`
        : 'Email/Password sign-in is not yet enabled in Firebase Console (Authentication → Sign-in method).';
    case 'auth/operation-not-supported-in-this-environment':
      return 'Browser storage or popup restrictions prevented this sign-in method. Allow cookies/popups or use Email & Password.';
    case 'auth/network-request-failed':
      return 'Network error contacting authentication service. Check your connection and retry.';
    case 'auth/internal-error':
      return 'Firebase Authentication encountered an internal error. Verify your Firebase project settings and retry.';
    default: {
      if (err instanceof Error) {
        if (err.message.startsWith('{') && err.message.includes('"operationType"')) {
          try {
            const parsed = JSON.parse(err.message) as {
              error?: string;
              operationType?: string;
              path?: string | null;
            };
            if (parsed.error) {
              return `Workspace setup failed (${parsed.operationType || 'write'}${parsed.path ? ` on ${parsed.path}` : ''}): ${parsed.error}`;
            }
          } catch {
            // fall through to raw message
          }
        }
        return err.message;
      }
      return 'Authentication request failed.';
    }
  }
}

export function isTransientOfflineError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code) : '';
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    code === 'unavailable' ||
    code === 'resource-exhausted' ||
    code === 'deadline-exceeded' ||
    code === 'aborted' ||
    /client is offline|unavailable|resource-exhausted|resource exhausted|quota exceeded|deadline-exceeded|deadline exceeded|network-request-failed|timed out/i.test(
      msg
    )
  );
}

const ONBOARDING_CACHE_PREFIX = VEYLO_STORAGE_KEYS.onboardingCachePrefix;
const LEGACY_ONBOARDING_CACHE_PREFIX = LEGACY_KESTREL_STORAGE_KEYS.onboardingCachePrefix;

export interface CachedOnboardingState {
  workspaceId: string;
  onboardingCompleted: boolean;
  onboardingSetupCompleted: boolean;
}

export function readCachedOnboardingState(
  uid: string | undefined | null,
  workspaceId: string | undefined | null
): CachedOnboardingState | null {
  if (!uid || !workspaceId || typeof window === 'undefined') return null;
  try {
    const raw = readStorageWithLegacyFallback(
      'local',
      `${ONBOARDING_CACHE_PREFIX}${uid}`,
      `${LEGACY_ONBOARDING_CACHE_PREFIX}${uid}`
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedOnboardingState>;
    if (parsed.workspaceId !== workspaceId) return null;
    return {
      workspaceId,
      onboardingCompleted: Boolean(parsed.onboardingCompleted),
      onboardingSetupCompleted: Boolean(parsed.onboardingSetupCompleted),
    };
  } catch {
    return null;
  }
}

export function writeCachedOnboardingState(
  uid: string | undefined | null,
  workspaceId: string | undefined | null,
  partial: { onboardingCompleted?: boolean; onboardingSetupCompleted?: boolean }
): void {
  if (!uid || !workspaceId || typeof window === 'undefined') return;
  try {
    const prev = readCachedOnboardingState(uid, workspaceId);
    const next: CachedOnboardingState = {
      workspaceId,
      onboardingCompleted:
        Boolean(prev?.onboardingCompleted) || Boolean(partial.onboardingCompleted),
      onboardingSetupCompleted:
        Boolean(prev?.onboardingSetupCompleted) || Boolean(partial.onboardingSetupCompleted),
    };
    writeStorageKey('local', `${ONBOARDING_CACHE_PREFIX}${uid}`, JSON.stringify(next));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function clearCachedOnboardingState(uid: string | undefined | null): void {
  if (!uid || typeof window === 'undefined') return;
  removeStorageKeys(
    'local',
    `${ONBOARDING_CACHE_PREFIX}${uid}`,
    `${LEGACY_ONBOARDING_CACHE_PREFIX}${uid}`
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

export function sanitizeCustomFields(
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
  return links.slice(0, 500).map((link, idx) => ({
    id: clampString(link.id || `file_${idx + 1}`, 80) || `file_${idx + 1}`,
    name: clampString(link.name || 'Untitled file', 200) || 'Untitled file',
    mimeType: clampString(link.mimeType || 'application/octet-stream', 140) || 'application/octet-stream',
    sizeBytes: Math.max(0, Math.min(1000000000, Math.round(Number(link.sizeBytes) || 0))),
    provider:
      link.provider === 'local-folder' ||
      link.provider === 'demo-vault'
        ? link.provider
        : 'google-drive',
    externalId: clampString(link.externalId || '', 512),
    ...(typeof link.relativePath === 'string' && link.relativePath.trim()
      ? { relativePath: clampString(link.relativePath.trim(), 512) }
      : {}),
    ...(typeof link.uploadedByUid === 'string' && link.uploadedByUid.trim()
      ? { uploadedByUid: clampString(link.uploadedByUid.trim(), 128) }
      : {}),
    ...(typeof link.uploadedByName === 'string' && link.uploadedByName.trim()
      ? { uploadedByName: clampString(link.uploadedByName.trim(), 160) }
      : {}),
    ...(typeof link.ownerId === 'string' && link.ownerId.trim()
      ? { ownerId: clampString(link.ownerId.trim(), 128) }
      : {}),
    ...(typeof link.ownerName === 'string' && link.ownerName.trim()
      ? { ownerName: clampString(link.ownerName.trim(), 160) }
      : {}),
    ...(link.sourceCategory ? { sourceCategory: link.sourceCategory } : {}),
    ...(typeof link.uploadOperationId === 'string' && link.uploadOperationId.trim()
      ? { uploadOperationId: clampString(link.uploadOperationId.trim(), 128) }
      : {}),
    ...(Array.isArray(link.linkedReferences) && link.linkedReferences.length > 0
      ? { linkedReferences: link.linkedReferences }
      : {}),
    uploadedAt: clampString(link.uploadedAt || new Date().toISOString(), 40) || new Date().toISOString(),
    linkedEntityType:
      link.linkedEntityType === 'contact' ||
      link.linkedEntityType === 'company' ||
      link.linkedEntityType === 'deal' ||
      link.linkedEntityType === 'quote' ||
      link.linkedEntityType === 'invoice'
        ? link.linkedEntityType
        : 'workspace',
    linkedEntityId: clampString(link.linkedEntityId || '', 128),
    linkedEntityName: clampString(link.linkedEntityName || '', 200),
  }));
}

function sanitizeDeletedAt(val: unknown): string | null {
  return typeof val === 'string' && val.trim() ? clampString(val.trim(), 40) : null;
}

const DEMO_DASHBOARD_LAYOUT_KEY = VEYLO_STORAGE_KEYS.demoDashboardLayout;
const LEGACY_DEMO_DASHBOARD_LAYOUT_KEY = LEGACY_KESTREL_STORAGE_KEYS.demoDashboardLayout;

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
    const raw = readStorageWithLegacyFallback(
      'session',
      DEMO_DASHBOARD_LAYOUT_KEY,
      LEGACY_DEMO_DASHBOARD_LAYOUT_KEY
    );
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

export const PENDING_INVITE_STORAGE_KEY = VEYLO_STORAGE_KEYS.pendingInviteCode;
export const LEGACY_PENDING_INVITE_STORAGE_KEY = LEGACY_KESTREL_STORAGE_KEYS.pendingInviteCode;
export const PENDING_PLATFORM_INVITE_STORAGE_KEY = VEYLO_STORAGE_KEYS.pendingPlatformInviteCode;
export const LEGACY_PENDING_PLATFORM_INVITE_STORAGE_KEY =
  LEGACY_KESTREL_STORAGE_KEYS.pendingPlatformInviteCode;
export const OAUTH_REDIRECT_PENDING_KEY = VEYLO_STORAGE_KEYS.oauthRedirectPending;
export const LEGACY_OAUTH_REDIRECT_PENDING_KEY = LEGACY_KESTREL_STORAGE_KEYS.oauthRedirectPending;

export function hasPendingOAuthRedirect(): boolean {
  return (
    readStorageWithLegacyFallback(
      'session',
      OAUTH_REDIRECT_PENDING_KEY,
      LEGACY_OAUTH_REDIRECT_PENDING_KEY
    ) === '1'
  );
}

function setPendingOAuthRedirect(pending: boolean): void {
  if (pending) {
    writeStorageKey('session', OAUTH_REDIRECT_PENDING_KEY, '1');
  } else {
    removeStorageKeys('session', OAUTH_REDIRECT_PENDING_KEY, LEGACY_OAUTH_REDIRECT_PENDING_KEY);
  }
}

function isPopupFallbackError(err: unknown): boolean {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: string }).code) : '';
  return (
    code === 'auth/popup-blocked' ||
    code === 'auth/operation-not-supported-in-this-environment'
  );
}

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
      writeStorageKey('session', PENDING_INVITE_STORAGE_KEY, fromUrl);
      return fromUrl;
    }
    return normalizeInviteCode(
      readStorageWithLegacyFallback(
        'session',
        PENDING_INVITE_STORAGE_KEY,
        LEGACY_PENDING_INVITE_STORAGE_KEY
      )
    );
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
      writeStorageKey('session', PENDING_PLATFORM_INVITE_STORAGE_KEY, fromUrl);
      return fromUrl;
    }
    return normalizeInviteCode(
      readStorageWithLegacyFallback(
        'session',
        PENDING_PLATFORM_INVITE_STORAGE_KEY,
        LEGACY_PENDING_PLATFORM_INVITE_STORAGE_KEY
      )
    );
  } catch {
    return '';
  }
}

function clearStoredPendingInviteCode(): void {
  if (typeof window === 'undefined') return;
  try {
    removeStorageKeys('session', PENDING_INVITE_STORAGE_KEY, LEGACY_PENDING_INVITE_STORAGE_KEY);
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
    removeStorageKeys(
      'session',
      PENDING_PLATFORM_INVITE_STORAGE_KEY,
      LEGACY_PENDING_PLATFORM_INVITE_STORAGE_KEY
    );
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
  signInWithGoogle: () => Promise<{ ok: boolean; redirected?: boolean }>;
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
  signOut: (options?: { forceDiscardLocal?: boolean }) => Promise<void>;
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
        | 'storageConnected'
        | 'staffVisibilityMode'
        | 'aiEnabled'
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
    patch: Partial<Omit<Company, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>,
    options?: {
      baseRevision?: number;
      baseSnapshot?: Record<string, unknown>;
      idempotencyKey?: string;
    }
  ) => Promise<void>;
  deleteCompany: (id: string) => Promise<void>;
  createContact: (
    input: Omit<Contact, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  updateContact: (
    id: string,
    patch: Partial<Omit<Contact, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>,
    options?: {
      baseRevision?: number;
      baseSnapshot?: Record<string, unknown>;
      idempotencyKey?: string;
    }
  ) => Promise<void>;
  recalculateContactLeadScore: (contactId: string) => Promise<void>;
  deleteContact: (id: string) => Promise<void>;
  mergeDuplicateContacts: (primaryId: string, duplicateId: string) => Promise<void>;
  importContactsBulk: (
    rows: Array<Omit<Contact, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>
  ) => Promise<number>;
  importCompaniesBulk: (
    rows: Array<Omit<Company, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>
  ) => Promise<number>;
  importContactsCsvBatch?: (params: {
    importId: string;
    batchIndex: number;
    autoCreateCompanies: boolean;
    skipExistingDuplicates: boolean;
    rows: Array<{
      rowNumber: number;
      idempotencyKey: string;
      firstName: string;
      lastName: string;
      email: string;
      phone: string;
      jobTitle: string;
      companyName: string;
      lifecycleStage: Contact['lifecycleStage'];
      leadStatus: string;
      leadScore?: number;
      source: string;
      tags?: string[];
      notes: string;
      lastContactedAt?: string;
      customValues?: Record<string, string>;
    }>;
  }) => Promise<{
    ok: boolean;
    importId: string;
    batchIndex: number;
    counts: {
      total: number;
      imported: number;
      duplicateSkipped: number;
      validationRejected: number;
      permissionDenied: number;
      conflict: number;
      databaseFailure: number;
      pendingRetry: number;
      companiesCreated: number;
      companiesReused: number;
    };
    companyPermissionDenied: boolean;
    companyMapping: Record<string, string>;
    results: Array<{
      rowNumber: number;
      idempotencyKey: string;
      outcome:
        | 'imported'
        | 'duplicate_skipped'
        | 'validation_rejected'
        | 'permission_denied'
        | 'conflict'
        | 'database_failure'
        | 'pending_retry';
      recordId?: string;
      companyId?: string;
      companyName?: string;
      idempotentReplay?: boolean;
      error?: string;
      code?: string;
    }>;
    timings?: Record<string, number>;
    queryCount?: number;
  }>;
  loadMoreCollection: (target: 'companies' | 'contacts' | 'deals' | 'activities' | 'quotes' | 'auditLogs') => void;
  createDeal: (
    input: Omit<Deal, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>
  ) => Promise<string>;
  updateDeal: (
    id: string,
    patch: Partial<Omit<Deal, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'>>,
    options?: {
      baseRevision?: number;
      baseSnapshot?: Record<string, unknown>;
      idempotencyKey?: string;
    }
  ) => Promise<void>;
  moveDealStage: (id: string, stage: DealStage, lostReason?: string) => Promise<void>;
  reopenDeal: (id: string) => Promise<void>;
  cloneDeal: (deal: Deal) => Promise<string>;
  sendDealToOnboarding: (deal: Deal) => Promise<string>;
  deleteDeal: (id: string) => Promise<void>;
  createActivity: (
    input: Omit<Activity, 'id' | 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'> & {
      assigneeOwnerId?: string;
      assigneeOwnerName?: string;
    }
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
  sendStaffInviteEmail: (params: {
    inviteId: string;
    senderId?: string;
    recipientEmail?: string;
    resend?: boolean;
  }) => Promise<{ ok: boolean; invite?: Partial<StaffInvite>; error?: string }>;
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
  retryByosSync: () => Promise<void>;
  flushByosSync: () => Promise<boolean>;
  setEmailProvider: (id: EmailProviderId) => void;
  startDodoCheckout: (params: {
    tier?: BillingTierId;
    addonType?: 'plan' | 'extra_seats';
    extraSeats?: number;
    extraSeatPackCount?: 0 | 1 | 5 | 10;
    billingCycle?: ExtraSeatBillingCycle;
    billingCategory?: EntitlementBillingCategory;
    overrideCurrentPass?: boolean;
    targetEntitlementId?: string;
  }) => Promise<void>;
  requestSelfServeRefund: (params?: {
    paymentId?: string;
    entitlementId?: string;
  }) => Promise<{
    refundId: string | null;
    paymentId: string;
    entitlementId?: string | null;
    licenseStatus?: string;
    planName?: string;
    restoredPlanName?: string | null;
    queuedCount?: number;
    queueRecalculated?: boolean;
  }>;
  overrideScheduledPass: (entitlementId: string) => Promise<{
    ok: true;
    activatedEntitlementId: string;
    overriddenEntitlementId: string | null;
    planId: string;
    planName: string;
    baseSeats: number;
    extraSeats: number;
    licenseExpiresAt: string | null;
    graceEndsAt: string | null;
  }>;
  syncEntitlements: () => Promise<void>;
  refreshWorkspaceBilling: () => Promise<void>;
  transferOwnership: (newOwnerUid: string) => Promise<void>;
  restoreConflictCopy: (id: string) => Promise<void>;
  dismissConflictCopy: (id: string) => Promise<void>;
  dismissStorageQuotaWarning: () => void;
  dismissLocalCacheError: () => void;
  deleteWorkspace: (options?: { deleteAuthAccount?: boolean; scope?: 'self' | 'workspace' }) => Promise<void>;
  runLegacyMigration: () => Promise<void>;
  dismissLegacyMigration: () => void;
  ensureBillingLoaded: (force?: boolean) => Promise<void>;
  ensureInviteCodesLoaded: (force?: boolean) => Promise<void>;
  ensureWorkspaceMembersLoaded: (force?: boolean) => Promise<void>;
  ensureTeamHubLoaded: (
    scope?: 'overview' | 'members' | 'roles' | 'collaboration' | 'performance' | 'permissions',
    force?: boolean
  ) => Promise<void>;
  refreshTeamHub: () => Promise<void>;
  updateTeamMemberAccess: (
    memberUid: string,
    patch: { status?: 'active' | 'suspended' | 'revoked'; customRoleId?: string | null }
  ) => Promise<void>;
  createCustomRole: (input: {
    id?: string;
    name: string;
    description?: string;
    permissions: CustomRolePermissionKey[];
  }) => Promise<CompanyCustomRole>;
  deleteCustomRole: (roleId: string) => Promise<void>;
  createTeamShare: (input: {
    entityType: 'contact' | 'deal' | 'company';
    entityId: string;
    entityLabel: string;
    scope: 'single' | 'selected' | 'all';
    permission?: 'view' | 'edit';
    recipientUids?: string[];
    shareFields?: string[];
    recordPayload: Record<string, unknown>;
  }) => Promise<ScopedShareCoordination[]>;
  actOnTeamShare: (
    shareId: string,
    action: 'accept' | 'reject' | 'revoke' | 'preview' | 'update_permission',
    permissionOverride?: 'view' | 'edit'
  ) => Promise<{ share: ScopedShareCoordination; payload?: Record<string, unknown> }>;
  assignTeamLead: (input: {
    leadId: string;
    leadName: string;
    leadEmail: string;
    source?: string;
    mode: 'manual' | 'manager_selected' | 'round_robin';
    assigneeUid?: string;
  }) => Promise<LeadAssignmentRecord>;
  toggleTeamRoundRobin: (enabled: boolean) => Promise<void>;
  initiateOwnershipTransfer: (input: {
    entityType: 'contact' | 'deal' | 'company';
    entityId: string;
    entityLabel: string;
    newOwnerUid: string;
    operationId?: string;
    recordPayload: Record<string, unknown>;
  }) => Promise<OwnershipTransferCoordination>;
  pullAndVerifyTransfer: (transferId: string) => Promise<{
    transfer: OwnershipTransferCoordination;
    computedSha256: string;
    payload: Record<string, unknown>;
  }>;
  commitOwnershipTransfer: (
    transferId: string,
    destinationChecksumSha256: string,
    simulateFailureReason?: string,
    options?: {
      operationId?: string;
      readBackVerified?: boolean;
      recordPayload?: Record<string, unknown>;
    }
  ) => Promise<OwnershipTransferCoordination>;
  cancelOwnershipTransfer: (transferId: string) => Promise<OwnershipTransferCoordination>;
  updateTeamSettings: (patch: Partial<TeamSettingsDoc>) => Promise<void>;
  markTeamNotificationsRead: (id?: string) => void;
  recordTeamActivity: (entry: {
    action: string;
    summary: string;
    entityType?: string;
    entityId?: string;
  }) => void;
  recordCrmHistoryEvent: (
    event: Omit<CrmHistoryEvent, 'id' | 'eventKey'> & { eventKey?: string }
  ) => Promise<CrmHistoryEvent>;
  uploadAttachment: (params: {
    file: File;
    linkedEntityType?: CrmFileLinkedEntityType;
    linkedEntityId?: string;
    linkedEntityName?: string;
    sourceCategory?: CrmFileLink['sourceCategory'];
    uploadOperationId?: string;
    onProgress?: (percent: number) => void;
  }) => Promise<CrmFileLink>;
  relinkAttachment: (params: {
    attachmentId: string;
    linkedEntityType: CrmFileLinkedEntityType;
    linkedEntityId?: string;
    linkedEntityName?: string;
  }) => Promise<void>;
  deleteAttachment: (link: CrmFileLink) => Promise<void>;
  retryAttachmentRecovery: (record: AttachmentOrphanRecoveryRecord) => Promise<CrmFileLink>;
  discardAttachmentRecovery: (record: AttachmentOrphanRecoveryRecord) => Promise<void>;
  refreshAttachments: () => Promise<CrmFileLink[]>;
  reconnectLocalFolder: () => Promise<boolean>;
  fetchAttachmentBlob: (link: CrmFileLink, opts?: { skipCache?: boolean }) => Promise<Blob>;
  reassignRecordForDeparture: (params: {
    kind: DepartureEntityKind;
    id: string;
    departingUid: string;
    nextOwnerUid: string;
    nextOwnerName: string;
  }) => Promise<void>;
  persistAndVerifyDepartureSnapshot: () => Promise<DeparturePersistedSnapshot | null>;
  verifyDepartureAttachmentBinary: (fileLink: CrmFileLink) => Promise<boolean>;
  recordDepartureCrmVerified: (params: {
    departingUid: string;
    replacementUid: string;
    operationId: string;
    manifestHash: string;
  }) => Promise<{
    ok: boolean;
    deduplicated?: boolean;
    handoverStage?: HandoverSagaStage | null;
  }>;
  emergencySuspendMember: (params: {
    memberUid: string;
    operationId: string;
    reason: string;
    replacementUid?: string | null;
  }) => Promise<{
    ok: true;
    member?: TeamMemberDirectoryEntry;
    deduplicated?: boolean;
    auditRecorded?: boolean;
    operationId?: string;
    handoverStage?: HandoverSagaStage | null;
  }>;
  completeDepartureHandover: (params: {
    memberUid: string;
    operationId: string;
    crmIntegrityPassed: true;
    aiHandoverStatus: 'transferred' | 'not_applicable';
    replacementUid?: string | null;
  }) => Promise<{
    ok: true;
    member?: TeamMemberDirectoryEntry;
    deduplicated?: boolean;
    auditRecorded?: boolean;
    operationId?: string;
    handoverStage?: HandoverSagaStage | null;
  }>;
  resolveSyncConflict: (params: {
    conflictId: string;
    strategy: 'keep_local' | 'keep_remote' | 'custom_merge' | 'restore_deleted';
    mergedData?: Record<string, unknown>;
  }) => Promise<boolean>;
  triggerArchiveNow: () => Promise<{ ok: boolean; message?: string }>;
  pullFromGoogleDrive: (options?: {
    applyMode?: 'preview' | 'apply' | 'fill_missing';
    includeLegacyStage1?: boolean;
  }) => Promise<DrivePullResult>;
  refreshSyncState: () => Promise<void>;
  getRecordRevision?: (module: string, recordId: string) => number | undefined;
  authorizeReportExport: () => Promise<boolean>;
}

const LOCAL_STORAGE_KEY = VEYLO_STORAGE_KEYS.crmLocalState;
const LEGACY_LOCAL_STORAGE_KEY = LEGACY_KESTREL_STORAGE_KEYS.crmLocalState;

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
  outboundWebhooks: OutboundWebhookConfig[];
} {
  const now = new Date();
  return {
    workspace: {
      id: 'local',
      ownerId: 'local',
      ownerEmail: 'owner@veylo-crm.local',
      ownerName: 'Workspace Owner',
      name: 'My Workspace',
      industry: 'B2B & Local Services',
      currency: 'USD',
      baseCurrency: 'USD',
      monthlyGoal: 0,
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
      storageProvider: 'none',
      storageConnected: false,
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
    outboundWebhooks: [],
  };
}

function createDefaultLocalState(): ReturnType<typeof createEmptyWorkspaceState> {
  const now = new Date();
  const seed = buildInitialSeedData('Workspace Owner', 'owner@veylo-crm.local');
  return {
    workspace: {
      id: 'local',
      ownerId: 'local',
      ownerEmail: 'owner@veylo-crm.local',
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
      storageProvider: 'none',
      storageConnected: false,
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
    automations: [],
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
    outboundWebhooks: [],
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
    deals: base.deals.map((d) => {
      if (d.id === 'deal_loom_initial') {
        return { ...d, ownerId: 'rep_elena', ownerName: 'Elena Vance' };
      }
      if (d.id === 'deal_bluebell_intake') {
        return { ...d, ownerId: 'rep_marcus', ownerName: 'Marcus Chen' };
      }
      if (d.id === 'deal_clearwater_retainer') {
        return {
          ...d,
          sharedWithUids: ['rep_elena'],
          collaborators: [
            {
              uid: 'rep_elena',
              email: 'elena@veylo-crm.local',
              displayName: 'Elena Vance',
              grantedAt: new Date(Date.now() - 86_400_000).toISOString(),
            },
          ],
        };
      }
      return d;
    }),
  };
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
    outboundWebhooks: snapshot.outboundWebhooks,
    auditLogs: snapshot.auditLogs,
    crmHistory: snapshot.crmHistory,
    teamSettings: snapshot.teamSettings,
    teamNotifications: snapshot.teamNotifications,
    teamActivity: snapshot.teamActivity,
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
  const workspaceKey = buildPartitionKey(activeWorkspaceId || user?.uid || 'local', user?.uid);
  const [localCacheError, setLocalCacheError] = useState<string | null>(null);
  const [migrationState, setMigrationState] = useState<ByosMigrationState | null>(null);
  const [crmHistoryEvents, setCrmHistoryEvents] = useState<CrmHistoryEvent[]>([]);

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
  const [outboundWebhooks, setOutboundWebhooks] = useState<OutboundWebhookConfig[]>(
    initialLocal.outboundWebhooks
  );
  const [workspaceMembers, setWorkspaceMembers] = useState<WorkspaceMember[]>([]);
  const [inviteCodes, setInviteCodes] = useState<StaffInvite[]>([]);
  const [activeStaffCount, setActiveStaffCount] = useState(0);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [entitlements, setEntitlements] = useState<RawEntitlementInput[]>([]);
  const [teamSettings, setTeamSettings] = useState<TeamSettingsDoc>(() => getDefaultTeamSettings());
  const [teamNotifications, setTeamNotifications] = useState<TeamNotificationItem[]>(() =>
    isDemoMode
      ? [
          {
            id: 'tn_demo_1',
            kind: 'share',
            title: 'Scoped Deal Share Received',
            message: 'Elena Rostova shared "Northstar Logistics — Annual Fleet Renewal" for preview.',
            read: false,
            createdAt: new Date(Date.now() - 3600_000).toISOString(),
            entityId: 'share_demo_1',
          },
          {
            id: 'tn_demo_2',
            kind: 'transfer',
            title: 'Ownership Transfer Awaiting Verification',
            message: 'Contact "Marcus Vance" staged with SHA-256 verification checksum.',
            read: false,
            createdAt: new Date(Date.now() - 7200_000).toISOString(),
            entityId: 'xfer_demo_1',
          },
        ]
      : []
  );
  const [teamActivity, setTeamActivity] = useState<TeamActivityItem[]>(() =>
    isDemoMode
      ? [
          {
            id: 'ta_demo_1',
            actorUid: 'local',
            actorName: 'Workspace Owner',
            actorEmail: 'owner@veylo-crm.local',
            action: 'ROLE_UPDATED',
            summary: 'Configured Senior Account Executive custom role within company ceiling.',
            createdAt: new Date(Date.now() - 86_400_000).toISOString(),
          },
          {
            id: 'ta_demo_2',
            actorUid: 'local',
            actorName: 'Workspace Owner',
            actorEmail: 'owner@veylo-crm.local',
            action: 'LEAD_ASSIGNED',
            summary: 'Assigned inbound lead Priya Nair to Marcus Chen.',
            createdAt: new Date(Date.now() - 43_200_000).toISOString(),
          },
        ]
      : []
  );
  const [teamSeats, setTeamSeats] = useState<AuthoritativeSeatBreakdown | null>(null);
  const [teamDirectoryMembers, setTeamDirectoryMembers] = useState<TeamMemberDirectoryEntry[]>(() =>
    isDemoMode
      ? [
          {
            uid: 'local',
            email: 'owner@veylo-crm.local',
            displayName: 'Workspace Owner',
            workspaceId: 'local',
            companyId: 'local',
            systemRole: 'company_admin',
            customRoleId: null,
            customRoleName: null,
            status: 'active',
            joinedAt: new Date(Date.now() - 30 * 86_400_000).toISOString(),
            updatedAt: new Date().toISOString(),
          },
          {
            uid: 'rep_elena',
            email: 'elena@veylo-crm.local',
            displayName: 'Elena Vance',
            workspaceId: 'local',
            companyId: 'local',
            systemRole: 'company_staff',
            customRoleId: 'crole_demo_ae',
            customRoleName: 'Senior Account Executive',
            status: 'active',
            joinedAt: new Date(Date.now() - 20 * 86_400_000).toISOString(),
            updatedAt: new Date().toISOString(),
          },
          {
            uid: 'rep_marcus',
            email: 'marcus@veylo-crm.local',
            displayName: 'Marcus Chen',
            workspaceId: 'local',
            companyId: 'local',
            systemRole: 'company_staff',
            customRoleId: 'crole_demo_sdr',
            customRoleName: 'Lead Qualifier (SDR)',
            status: 'active',
            joinedAt: new Date(Date.now() - 12 * 86_400_000).toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ]
      : []
  );
  const [teamCustomRoles, setTeamCustomRoles] = useState<CompanyCustomRole[]>(() =>
    isDemoMode
      ? [
          {
            id: 'crole_demo_ae',
            companyId: 'local',
            name: 'Senior Account Executive',
            description: 'Can manage pipeline deals, share records, and view team performance.',
            permissions: [
              'manage_deals',
              'share_records',
              'transfer_records',
              'view_team_performance',
            ],
            createdByUid: 'local',
            createdAt: new Date(Date.now() - 86_400_000).toISOString(),
            updatedAt: new Date(Date.now() - 86_400_000).toISOString(),
          },
          {
            id: 'crole_demo_sdr',
            companyId: 'local',
            name: 'Lead Qualifier (SDR)',
            description: 'Can add leads, assign inbound leads, and share warm intros.',
            permissions: ['create_leads', 'share_records', 'assign_leads'],
            createdByUid: 'local',
            createdAt: new Date(Date.now() - 86_400_000).toISOString(),
            updatedAt: new Date(Date.now() - 86_400_000).toISOString(),
          },
        ]
      : []
  );
  const [serverEffectivePermissions, setServerEffectivePermissions] =
    useState<EffectiveCustomRolePermissions | null>(null);
  const [teamShares, setTeamShares] = useState<ScopedShareCoordination[]>(() =>
    isDemoMode
      ? [
          {
            id: 'share_demo_1',
            workspaceId: 'local',
            companyId: 'local',
            entityType: 'deal',
            entityId: 'deal_vanguard_rollout',
            entityLabel: 'Vanguard 3-Hub Operations Suite',
            senderUid: 'rep_elena',
            senderEmail: 'elena@veylo-crm.local',
            recipientUid: 'local',
            recipientEmail: 'owner@veylo-crm.local',
            scope: 'selected',
            shareFields: ['title', 'value', 'stage', 'expectedCloseDate'],
            previewSummary: 'Stage: Negotiation · Value: $24,500 · Selected fields only',
            payloadSha256: '4a9f0c2d91f4a3c8b2e194801122aabbccddeeff001122334455667788990011',
            status: 'pending',
            expiresAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
            createdAt: new Date(Date.now() - 3600_000).toISOString(),
            updatedAt: new Date(Date.now() - 3600_000).toISOString(),
          },
          {
            id: 'share_demo_2',
            workspaceId: 'local',
            companyId: 'local',
            entityType: 'deal',
            entityId: 'deal_clearwater_retainer',
            entityLabel: 'Clearwater Partner Portal Setup',
            senderUid: 'local',
            senderEmail: 'owner@veylo-crm.local',
            recipientUid: 'rep_elena',
            recipientEmail: 'elena@veylo-crm.local',
            scope: 'selected',
            shareFields: ['title', 'companyName', 'value', 'stage'],
            previewSummary: 'Stage: Qualified · Value: $11,200 · Co-access collaboration',
            payloadSha256: '8b2c0d1f91f4a3c8b2e194801122aabbccddeeff0011223344556677889900aa',
            status: 'accepted',
            expiresAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
            createdAt: new Date(Date.now() - 86_400_000).toISOString(),
            updatedAt: new Date(Date.now() - 43_200_000).toISOString(),
          },
        ]
      : []
  );
  const [leadAssignments, setLeadAssignments] = useState<LeadAssignmentRecord[]>(() =>
    isDemoMode
      ? [
          {
            id: 'asgn_demo_1',
            workspaceId: 'local',
            companyId: 'local',
            leadId: 'cnt_1',
            leadName: 'Priya Nair',
            leadEmail: 'priya@apexindustrial.io',
            source: 'Inbound Form',
            mode: 'manager_selected',
            assignedToUid: 'rep_marcus',
            assignedToEmail: 'marcus@veylo-crm.local',
            assignedByUid: 'local',
            status: 'assigned',
            createdAt: new Date(Date.now() - 43_200_000).toISOString(),
            updatedAt: new Date(Date.now() - 43_200_000).toISOString(),
          },
        ]
      : []
  );
  const [ownershipTransfers, setOwnershipTransfers] = useState<OwnershipTransferCoordination[]>(() =>
    isDemoMode
      ? [
          {
            id: 'xfer_demo_1',
            workspaceId: 'local',
            companyId: 'local',
            entityType: 'contact',
            entityId: 'cnt_daniel_ortiz',
            entityLabel: 'Daniel Ortiz (Bluebell Dental Studio)',
            originalOwnerUid: 'rep_elena',
            previousOwnerUid: 'rep_elena',
            newOwnerUid: 'local',
            newOwnerEmail: 'owner@veylo-crm.local',
            initiatedByUid: 'rep_elena',
            status: 'awaiting_destination_ack',
            stagedSha256: 'c2f109a4b8871133557799bbddff0022446688aaccdd00112233445566778899',
            expiresAt: new Date(Date.now() + 72 * 3600_000).toISOString(),
            createdAt: new Date(Date.now() - 7200_000).toISOString(),
            updatedAt: new Date(Date.now() - 7200_000).toISOString(),
          },
        ]
      : []
  );
  const [teamPerformanceAttestations, setTeamPerformanceAttestations] = useState<
    MemberRevenueAttestation[]
  >([]);
  const [pendingLegacyMigration, setPendingLegacyMigration] =
    useState<PendingLegacyMigrationState | null>(null);
  const [activeStorageProvider, setActiveStorageProvider] = useState<StorageProviderId>(
    () => initialLocal.workspace.storageProvider || 'none'
  );
  const [activeEmailProvider, setActiveEmailProvider] = useState<EmailProviderId>('gmail');
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('idle');
  const [hasByosUnsyncedChanges, setHasByosUnsyncedChanges] = useState(false);
  const syncTarget = 'byos' as const;
  const [byosSyncPaused, setByosSyncPaused] = useState(false);
  const [byosSyncPausedReason, setByosSyncPausedReason] = useState<string | null>(null);
  const [retryingByosSync, setRetryingByosSync] = useState(false);
  const [pullingFromDrive, setPullingFromDrive] = useState(false);
  const [conflictCopies, setConflictCopies] = useState<ConflictCopyRecord[]>([]);
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [storageQuotaWarning, setStorageQuotaWarning] = useState<StorageQuotaStatus>({
    exceeded: false,
  });
  const [attachmentOrphans, setAttachmentOrphans] = useState<AttachmentOrphanRecoveryRecord[]>([]);
  const [serverBrokerStatus, setServerBrokerStatus] = useState<{
    connected: boolean | null;
    provider: StorageProviderId | null;
  }>({ connected: null, provider: null });
  const [byosConnectionState, setByosConnectionState] = useState<ByosConnectionState>(() => ({
    mode: isDemoMode ? 'demo' : 'disconnected',
    provider: isDemoMode ? 'demo-vault' : initialLocal.workspace.storageProvider || 'none',
    label: isDemoMode ? 'Sample Demo Vault (In-Memory)' : 'PostgreSQL (Primary Database)',
    isSingleDevice: isDemoMode,
    canUpload: isDemoMode,
  }));
  const [pageLimits, setPageLimits] = useState({
    companies: 200,
    contacts: 200,
    deals: 200,
    activities: 200,
    quotes: 150,
    auditLogs: 100,
  });

  const [oauthRedirectCompleted, setOauthRedirectCompleted] = useState(false);

  const workspaceRef = useRef<Workspace | null>(workspace);
  workspaceRef.current = workspace;
  const pendingLegacySnapshotRef = useRef<{
    snapshot: WorkspaceBackupSnapshot;
    fileName: string;
  } | null>(null);
  const storageProviderRef = useRef<PartitionedStorageProvider | null>(null);
  const autoSyncRef = useRef<AutoSyncController | null>(null);
  const syncControllerRef = useRef<WorkspaceSyncController | null>(null);
  const remoteAppliedFingerprintsRef = useRef<Set<string>>(new Set());
  const hadConnectedByosRef = useRef(false);
  const byosSyncPausedRef = useRef(false);
  const pullingFromDriveRef = useRef(false);
  const activeStorageProviderRef = useRef<StorageProviderId>(activeStorageProvider);
  activeStorageProviderRef.current = activeStorageProvider;
  const activeWorkspaceIdRef = useRef<string | null>(activeWorkspaceId);
  activeWorkspaceIdRef.current = activeWorkspaceId;
  const baselineSnapshotRef = useRef<{ workspaceKey: string; fingerprint: string } | null>(null);
  const hydratedWorkspaceKeyRef = useRef<string | null>(null);
  const seededAutoPurgedKeyRef = useRef<string | null>(null);
  const trashAutoPurgedKeyRef = useRef<string | null>(null);
  const processingQueueIdsRef = useRef<Set<string>>(new Set());
  const bootstrapInFlightRef = useRef<{ uid: string; promise: Promise<string | null> } | null>(null);
  const bootstrappedUidRef = useRef<string | null>(null);
  const operatorRoleCacheRef = useRef<Map<string, PlatformOperatorRole | null>>(new Map());
  const upsertedProfileKeyRef = useRef<string | null>(null);
  const workspaceMetaLoadedWsRef = useRef<string | null>(null);
  const entitlementsLoadedWsRef = useRef<string | null>(null);
  const entitlementsInFlightRef = useRef<{ wsId: string; promise: Promise<void> } | null>(null);
  const paymentsLoadedWsRef = useRef<string | null>(null);
  const paymentsInFlightRef = useRef<{ wsId: string; promise: Promise<void> } | null>(null);
  const inviteCodesLoadedWsRef = useRef<string | null>(null);
  const inviteCodesInFlightRef = useRef<{ wsId: string; promise: Promise<void> } | null>(null);
  const membersLoadedWsRef = useRef<string | null>(null);
  const membersInFlightRef = useRef<{ wsId: string; promise: Promise<void> } | null>(null);
  const loadedTeamScopesRef = useRef<Map<string, Set<string>>>(new Map());
  const teamScopeInFlightRef = useRef<Map<string, Promise<void>>>(new Map());
  const clearSessionReadCaches = useCallback(() => {
    upsertedProfileKeyRef.current = null;
    workspaceMetaLoadedWsRef.current = null;
    entitlementsLoadedWsRef.current = null;
    entitlementsInFlightRef.current = null;
    paymentsLoadedWsRef.current = null;
    paymentsInFlightRef.current = null;
    inviteCodesLoadedWsRef.current = null;
    inviteCodesInFlightRef.current = null;
    membersLoadedWsRef.current = null;
    membersInFlightRef.current = null;
    loadedTeamScopesRef.current.clear();
    teamScopeInFlightRef.current.clear();
  }, []);
  const [syncUiState, setSyncUiState] = useState<WorkspaceSyncUiState>(() => ({
    detailedState: 'restoring',
    storageEngine: 'postgres-direct',
    pendingOutboxCount: 0,
    lastAcceptedSeqNo: 0,
    lastVerifiedSeqWatermark: 0,
    lastVerifiedBackupAt: null,
    lastVerifiedProvider: null,
    archiveDueAt: null,
    msUntilArchival: null,
    archivalStatus: 'idle',
    archivalError: null,
    postgresAvailable: true,
    sseConnected: false,
    openConflicts: [],
    restoreError: null,
    pendingMemoryDraftsCount: 0,
  }));

  const hasUnsyncedChanges =
    hasByosUnsyncedChanges || pendingSyncCount > 0 || syncUiState.pendingOutboxCount > 0;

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

  const effectivePermissions = useMemo<EffectiveCustomRolePermissions>(() => {
    if (isDemoMode || canManageTeam(accessContext)) {
      return {
        isCompanyAdmin: true,
        hasCustomRole: false,
        customRoleId: null,
        customRoleName: null,
        permissions: [...ALLOWED_CUSTOM_ROLE_PERMISSIONS],
      };
    }
    if (serverEffectivePermissions) {
      return serverEffectivePermissions;
    }
    const callerUid = authUser?.uid || '';
    const selfMember = teamDirectoryMembers.find((m) => m.uid === callerUid);
    const customRoleId = selfMember?.customRoleId ?? null;
    const roleObj = customRoleId
      ? teamCustomRoles.find((r) => r.id === customRoleId)
      : undefined;
    return {
      isCompanyAdmin: false,
      hasCustomRole: Boolean(roleObj),
      customRoleId: roleObj?.id ?? null,
      customRoleName: roleObj?.name ?? selfMember?.customRoleName ?? null,
      permissions: roleObj ? [...roleObj.permissions] : [],
    };
  }, [
    isDemoMode,
    accessContext,
    serverEffectivePermissions,
    authUser?.uid,
    teamDirectoryMembers,
    teamCustomRoles,
  ]);

  const canPerformPermission = useCallback(
    (permission: CustomRolePermissionKey) =>
      canPerformCustomRoleAction(effectivePermissions, permission),
    [effectivePermissions]
  );

  const setPendingInviteCode = useCallback<CrmActions['setPendingInviteCode']>((rawCode) => {
    const cleaned = normalizeInviteCode(rawCode);
    setPendingInviteCodeState(cleaned);
    setInviteError(null);
    if (cleaned) {
      writeStorageKey('session', PENDING_INVITE_STORAGE_KEY, cleaned);
    } else {
      removeStorageKeys('session', PENDING_INVITE_STORAGE_KEY, LEGACY_PENDING_INVITE_STORAGE_KEY);
    }
  }, []);

  const setPendingPlatformInviteCode = useCallback<CrmActions['setPendingPlatformInviteCode']>((rawCode) => {
    const cleaned = normalizeInviteCode(rawCode);
    setPendingPlatformInviteCodeState(cleaned);
    setInviteError(null);
    if (cleaned) {
      writeStorageKey('session', PENDING_PLATFORM_INVITE_STORAGE_KEY, cleaned);
    } else {
      removeStorageKeys(
        'session',
        PENDING_PLATFORM_INVITE_STORAGE_KEY,
        LEGACY_PENDING_PLATFORM_INVITE_STORAGE_KEY
      );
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
    if (!isFirebaseConfigured || !auth) {
      setAuthUser(null);
      setAuthReady(true);
      setTokenClaims(null);
      setActiveWorkspaceId(null);
      setReadyWorkspaceId(null);
      setMembershipRole(null);
      setPlatformOperatorRole(null);
      bootstrappedUidRef.current = null;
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
      setOutboundWebhooks(local.outboundWebhooks);
      setWorkspaceMembers([]);
      setInviteCodes([]);
      setServerEffectivePermissions(null);
      setActiveStaffCount(0);
      setAuditLogs([]);
      setPayments([]);
      setEntitlements([]);
      setLoadingData(false);
      setHydrating(false);
      return;
    }

    let cancelled = false;
    const redirectPendingOnMount = hasPendingOAuthRedirect();

    if (redirectPendingOnMount) {
      void getRedirectResult(auth)
        .then((res) => {
          setPendingOAuthRedirect(false);
          if (cancelled) return;
          if (res?.user) {
            setOauthRedirectCompleted(true);
            setAuthUser(res.user);
            setAuthReady(true);
          }
        })
        .catch((err) => {
          setPendingOAuthRedirect(false);
          if (cancelled) return;
          setAuthError(formatAuthError(err));
        });
    } else {
      void getRedirectResult(auth)
        .then((res) => {
          if (!cancelled && res?.user) {
            setOauthRedirectCompleted(true);
          }
        })
        .catch(() => undefined);
    }

    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      if (cancelled) return;
      setAuthUser(firebaseUser);
      setAuthReady(true);
      if (!firebaseUser) {
        bootstrappedUidRef.current = null;
      }
      if ((!isDemoMode || hasPendingOAuthRedirect()) && firebaseUser && firebaseUser.emailVerified) {
        setHydrating(true);
        setLoadingData(true);
        if (bootstrappedUidRef.current !== firebaseUser.uid) {
          setActiveWorkspaceId(null);
          setReadyWorkspaceId(null);
          setMembershipRole(null);
          setCompanies([]);
          setContacts([]);
          setDeals([]);
          setActivities([]);
          setCampaigns([]);
          setQuotes([]);
          setAutomations([]);
          setBookingLinks([]);
          setTeamMembers([]);
          setOutboundWebhooks([]);
          setCrmHistoryEvents([]);
        }
        try {
          const tokenResult = await firebaseUser.getIdTokenResult();
          if (!cancelled) {
            setTokenClaims((tokenResult?.claims as Record<string, unknown>) || null);
          }
        } catch {
          if (!cancelled) {
            setTokenClaims(null);
          }
        }
      } else {
        clearSessionReadCaches();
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
        setOutboundWebhooks(local.outboundWebhooks);
        setWorkspaceMembers([]);
        setInviteCodes([]);
        setServerEffectivePermissions(null);
        setActiveStaffCount(0);
        setAuditLogs([]);
        setPayments([]);
        setEntitlements([]);
        setLoadingData(false);
        setHydrating(false);
      }
    });
    return () => {
      cancelled = true;
      unsub();
    };
  }, [isDemoMode, clearSessionReadCaches]);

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
    setOutboundWebhooks(fresh.outboundWebhooks);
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
          const redeemOkBody = (await redeemRes.json().catch(() => ({}))) as {
            workspaceName?: string;
          };
          clearStoredPendingInviteCode();
          setPendingInviteCodeState('');
          setMembershipRole('company_staff');
          setActiveWorkspaceId(targetWsId);
          setInviteError(null);
          const authoritativeName =
            (typeof redeemOkBody.workspaceName === 'string' && redeemOkBody.workspaceName.trim()) ||
            (typeof inviteData.workspaceName === 'string' && inviteData.workspaceName.trim()) ||
            'Team Workspace';
          const wsLabel = clampString(authoritativeName, FIELD_LIMITS.workspaceName) || 'Team Workspace';
          setInviteNotice(`Joined ${wsLabel} as Company Staff.`);
          return { ok: true, workspaceId: targetWsId };
        }
        const redeemBody = (await redeemRes.json().catch(() => ({}))) as {
          error?: string;
          lastCheckpoint?: string;
        };
        // Fail closed on ALL server errors — never self-activate Staff membership in Firestore
        // before the server verifies the Staff Google Drive folder under Veylo CRM root.
        return {
          ok: false,
          error:
            redeemBody.error ||
            'Unable to finish workspace folder setup right now. Your invitation is preserved — please retry.',
        };
      } catch {
        return {
          ok: false,
          error:
            'Workspace server is temporarily unreachable. Your invitation is preserved — please retry once connected.',
        };
      }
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

  // Resolve platform operator status (cached per session per uid to avoid redundant reads on reloads)
  useEffect(() => {
    if (!authReady || !user) return;
    let cancelled = false;

    async function resolveOperatorStatus() {
      if (!user) return;
      const platformCode =
        pendingPlatformInviteCode || readInitialPendingPlatformInviteCode();
      if (platformCode) {
        operatorRoleCacheRef.current.delete(user.uid);
        const redeemed = await redeemPlatformAdminInviteWithUser(user, platformCode);
        if (cancelled) return;
        if (redeemed.ok) {
          operatorRoleCacheRef.current.set(user.uid, 'admin_staff');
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
          operatorRoleCacheRef.current.set(user.uid, 'master_admin');
          setPlatformOperatorRole('master_admin');
        }
        return;
      }

      if (operatorRoleCacheRef.current.has(user.uid)) {
        if (!cancelled) {
          setPlatformOperatorRole(operatorRoleCacheRef.current.get(user.uid) ?? null);
        }
        return;
      }

      try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
          const cachedOp = window.sessionStorage.getItem(`veylo_op_role_${user.uid}`);
          if (cachedOp === 'admin_staff' || cachedOp === 'none') {
            const parsedRole = cachedOp === 'admin_staff' ? 'admin_staff' : null;
            operatorRoleCacheRef.current.set(user.uid, parsedRole);
            if (!cancelled) setPlatformOperatorRole(parsedRole);
            return;
          }
        }
      } catch {
        // ignore sessionStorage failures
      }

      try {
        const adminSnap = await getDoc(doc(db, 'platform_admins', user.uid));
        if (cancelled) return;
        if (
          adminSnap.exists() &&
          adminSnap.data()?.role === 'admin_staff' &&
          adminSnap.data()?.status === 'active'
        ) {
          operatorRoleCacheRef.current.set(user.uid, 'admin_staff');
          try {
            window.sessionStorage?.setItem(`veylo_op_role_${user.uid}`, 'admin_staff');
          } catch {
            // ignore
          }
          setPlatformOperatorRole('admin_staff');
          return;
        }
      } catch {
        // Regular non-operator user
      }

      operatorRoleCacheRef.current.set(user.uid, null);
      try {
        window.sessionStorage?.setItem(`veylo_op_role_${user.uid}`, 'none');
      } catch {
        // ignore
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

  const upsertUserProfileDoc = useCallback(
    async (currentUser: User, defaultWorkspaceId?: string): Promise<void> => {
      if (!isFirebaseConfigured || !db) return;
      const userPath = `users/${currentUser.uid}`;
      const userRef = doc(db, 'users', currentUser.uid);
      const cleanEmail = clampString(
        (currentUser.email || 'owner@example.com').trim().toLowerCase(),
        FIELD_LIMITS.email
      );
      const cleanName =
        clampString(
          currentUser.displayName || cleanEmail.split('@')[0] || 'Workspace User',
          FIELD_LIMITS.ownerName
        ) || 'Workspace User';
      const providerId =
        clampString(currentUser.providerData?.[0]?.providerId || 'password', 64) || 'password';
      const photoUrl =
        typeof currentUser.photoURL === 'string' && currentUser.photoURL.trim()
          ? clampString(currentUser.photoURL.trim(), 500)
          : undefined;

      const profileKey = `${currentUser.uid}|${defaultWorkspaceId || ''}|${cleanEmail}|${cleanName}|${providerId}|${photoUrl || ''}|${Boolean(currentUser.emailVerified)}`;
      if (upsertedProfileKeyRef.current === profileKey) {
        return;
      }
      try {
        if (typeof window !== 'undefined' && window.sessionStorage) {
          const cachedKey = window.sessionStorage.getItem(`veylo_user_profile_synced_${currentUser.uid}`);
          if (cachedKey === profileKey) {
            upsertedProfileKeyRef.current = profileKey;
            return;
          }
        }
      } catch {
        // ignore
      }

      let existingUserSnap;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          existingUserSnap = await getDoc(userRef);
          break;
        } catch (err) {
          if (isTransientOfflineError(err) && attempt === 0) {
            await new Promise((resolve) => window.setTimeout(resolve, 600));
            continue;
          }
          if (isTransientOfflineError(err)) return;
          handleFirestoreError(err, OperationType.GET, userPath);
          return;
        }
      }

      if (!existingUserSnap) return;

      const existingData = existingUserSnap.exists() ? existingUserSnap.data() : null;
      const resolvedDefaultWs =
        defaultWorkspaceId ||
        (existingData && typeof existingData.defaultWorkspaceId === 'string'
          ? String(existingData.defaultWorkspaceId)
          : currentUser.uid);

      const resolvedProfileKey = `${currentUser.uid}|${resolvedDefaultWs}|${cleanEmail}|${cleanName}|${providerId}|${photoUrl || ''}|${Boolean(currentUser.emailVerified)}`;

      try {
        if (!existingUserSnap.exists()) {
          await setDoc(userRef, {
            uid: currentUser.uid,
            email: cleanEmail,
            displayName: cleanName,
            ...(photoUrl ? { photoURL: photoUrl } : {}),
            providerId,
            emailVerified: Boolean(currentUser.emailVerified),
            defaultWorkspaceId: resolvedDefaultWs,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            lastLoginAt: serverTimestamp(),
          });
        } else {
          const unchanged =
            existingData?.email === cleanEmail &&
            existingData?.displayName === cleanName &&
            (photoUrl ? existingData?.photoURL === photoUrl : !existingData?.photoURL) &&
            existingData?.providerId === providerId &&
            Boolean(existingData?.emailVerified) === Boolean(currentUser.emailVerified) &&
            existingData?.defaultWorkspaceId === resolvedDefaultWs;
          if (!unchanged) {
            await updateDoc(userRef, {
              email: cleanEmail,
              displayName: cleanName,
              ...(photoUrl ? { photoURL: photoUrl } : {}),
              providerId,
              emailVerified: Boolean(currentUser.emailVerified),
              defaultWorkspaceId: resolvedDefaultWs,
              updatedAt: serverTimestamp(),
              lastLoginAt: serverTimestamp(),
            });
          }
        }
        upsertedProfileKeyRef.current = resolvedProfileKey;
        try {
          window.sessionStorage?.setItem(
            `veylo_user_profile_synced_${currentUser.uid}`,
            resolvedProfileKey
          );
        } catch {
          // ignore
        }
      } catch (err) {
        if (isTransientOfflineError(err)) return;
        handleFirestoreError(
          err,
          existingUserSnap.exists() ? OperationType.UPDATE : OperationType.CREATE,
          userPath
        );
      }
    },
    []
  );

  const bootstrapAuthenticatedWorkspace = useCallback(
    async (
      currentUser: User,
      overrideClaims?: Record<string, unknown> | null
    ): Promise<string | null> => {
      if (!isFirebaseConfigured || !db) return null;

      if (bootstrapInFlightRef.current?.uid === currentUser.uid) {
        return bootstrapInFlightRef.current.promise;
      }

      const run = async (): Promise<string | null> => {
        if (!currentUser.emailVerified) {
          await upsertUserProfileDoc(currentUser);
          return null;
        }

        setHydrating(true);
        setLoadingData(true);

        let claims = overrideClaims ?? tokenClaims;
        if (!claims) {
          try {
            const tokenResult = await currentUser.getIdTokenResult();
            claims = (tokenResult?.claims as Record<string, unknown>) || null;
            setTokenClaims(claims);
          } catch {
            claims = null;
          }
        }

        let targetWsId: string = currentUser.uid;
        let resolvedRole: 'company_admin' | 'company_staff' = 'company_admin';
        let boundFromInviteOrMembership = false;

        const urlOrSessionCode =
          pendingInviteCode || readInitialPendingInviteCode();

        if (urlOrSessionCode) {
          const redeemed = await redeemInviteCodeWithUser(currentUser, urlOrSessionCode);
          if (redeemed.ok && redeemed.workspaceId) {
            targetWsId = redeemed.workspaceId;
            resolvedRole = 'company_staff';
            boundFromInviteOrMembership = true;
          } else {
            clearStoredPendingInviteCode();
            setPendingInviteCodeState('');
            if (redeemed.error) {
              setInviteError(redeemed.error);
            }
          }
        }

        if (!boundFromInviteOrMembership) {
          try {
            const membershipSnap = await getDoc(doc(db, 'user_memberships', currentUser.uid));
            if (membershipSnap.exists()) {
              const mData = membershipSnap.data();
              const wsId = String(mData.workspaceId || '').trim();
              if (wsId && mData.status === 'active') {
                const isMemberAdmin =
                  mData.role === 'company_admin' || mData.systemRole === 'company_admin';
                targetWsId = wsId;
                resolvedRole = isMemberAdmin ? 'company_admin' : 'company_staff';
                boundFromInviteOrMembership = true;
              }
            }
          } catch {
            // Fall through to claims/personal workspace if no membership doc is readable
          }
        }

        if (!boundFromInviteOrMembership) {
          const claimWs =
            typeof claims?.companyId === 'string' && claims.companyId.trim()
              ? claims.companyId.trim()
              : '';
          if (claimWs && claims?.role === 'company_staff') {
            targetWsId = claimWs;
            resolvedRole = 'company_staff';
          }
        }

        setMembershipRole(resolvedRole);
        setActiveWorkspaceId(targetWsId);

        await upsertUserProfileDoc(currentUser, targetWsId);

        const wsPath = `workspaces/${targetWsId}`;
        const wsRef = doc(db, 'workspaces', targetWsId);
        const ownerName =
          clampString(
            currentUser.displayName || currentUser.email?.split('@')[0] || 'Workspace Owner',
            FIELD_LIMITS.ownerName
          ) || 'Workspace Owner';
        const ownerEmail = clampString(
          (currentUser.email || 'owner@example.com').trim().toLowerCase(),
          FIELD_LIMITS.email
        );

        let existingSnap: Awaited<ReturnType<typeof getDoc>> | undefined;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            existingSnap = await getDoc(wsRef);
            break;
          } catch (err) {
            if (isTransientOfflineError(err)) {
              if (attempt < 2) {
                await new Promise((resolve) => window.setTimeout(resolve, 1500));
                continue;
              }
              setLoadingData(false);
              setHydrating(false);
              setSyncStatus('offline-queued');
              return null;
            }
            setLoadingData(false);
            setHydrating(false);
            handleFirestoreError(err, OperationType.GET, wsPath);
            return null;
          }
        }

        if (!existingSnap) return null;

        if (!existingSnap.exists()) {
          // Staff members must NEVER auto-create a workspace under another owner's ID
          if (targetWsId !== currentUser.uid) {
            setLoadingData(false);
            setHydrating(false);
            return null;
          }

          setSeeding(true);
          const wsPayload = {
            ownerId: currentUser.uid,
            ownerEmail,
            ownerName,
            name: clampString(
              `${ownerName.split(' ')[0]}'s Workspace`,
              FIELD_LIMITS.workspaceName
            ),
            industry: 'B2B & Local Services',
            currency: 'USD' as CurrencyCode,
            baseCurrency: 'USD' as CurrencyCode,
            monthlyGoal: 0,
            interfaceMode: 'complete' as InterfaceMode,
            customStages: DEFAULT_PIPELINE_STAGES,
            pipelines: DEFAULT_PIPELINES,
            customFields: DEFAULT_CUSTOM_FIELDS,
            serviceCatalog: DEFAULT_SERVICE_CATALOG,
            savedViews: [],
            fileLinks: [],
            dashboardLayout: DEFAULT_DASHBOARD_LAYOUT,
            seeded: false,
            companyId: currentUser.uid,
            defaultCountryCode: '+1',
            onboardingCompleted: false,
            onboardingSetupCompleted: false,
            storageProvider: 'none',
            storageConnected: false,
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
            const idToken = await currentUser.getIdToken();
            const bootstrapRes = await fetch('/api/workspaces/bootstrap', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${idToken}`,
              },
              body: JSON.stringify({
                name: wsPayload.name,
              }),
            });
            if (bootstrapRes.status === 503) {
              await setDoc(wsRef, {
                ownerId: currentUser.uid,
                ownerUid: currentUser.uid,
                ownerEmail,
                ownerName,
                name: wsPayload.name,
                companyId: currentUser.uid,
                storageProvider: 'none',
                plan: 'unactivated',
                licenseStatus: 'unactivated',
                baseSeats: 0,
                extraSeats: 0,
                licenseExpiresAt: null,
                activatedAt: null,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            } else if (!bootstrapRes.ok) {
              const errBody = (await bootstrapRes.json().catch(() => ({}))) as { error?: string };
              throw new Error(errBody.error || `Workspace bootstrap failed (${bootstrapRes.status}).`);
            }
            existingSnap = await getDoc(wsRef);
            if (!existingSnap.exists()) {
              throw new Error('Workspace document was not found after bootstrap.');
            }
          } catch (err) {
            setSeeding(false);
            setLoadingData(false);
            setHydrating(false);
            handleFirestoreError(err, OperationType.CREATE, wsPath);
            return null;
          }

          // Real authenticated dashboards start 100% empty (zero sample CRM records & zero mock staff members)
          type SeedOp = { ref: ReturnType<typeof doc>; data: Record<string, unknown> };
          const seedOps: SeedOp[] = [];

          seedOps.push({
            ref: doc(db, 'workspaces', targetWsId, 'members', currentUser.uid),
            data: {
              uid: currentUser.uid,
              email: ownerEmail,
              displayName: ownerName,
              workspaceId: targetWsId,
              companyId: targetWsId,
              role: 'company_admin',
              status: 'active',
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            },
          });

          const authProviderId = currentUser.providerData?.[0]?.providerId || 'password';
          const createdNow = new Date();
          setAuditLogs((prev) =>
            [
              {
                id: generateRecordId('log'),
                ownerId: currentUser.uid,
                actorEmail: ownerEmail,
                actorName: ownerName,
                action: 'WORKSPACE_CREATED' as const,
                entityType: 'workspace' as const,
                entityId: targetWsId,
                entityName: wsPayload.name,
                metadata: {
                  industry: wsPayload.industry,
                  currency: wsPayload.currency,
                },
                createdAt: createdNow,
              },
              {
                id: generateRecordId('log'),
                ownerId: currentUser.uid,
                actorEmail: ownerEmail,
                actorName: ownerName,
                action: 'USER_SIGNED_UP' as const,
                entityType: 'account' as const,
                entityId: currentUser.uid,
                entityName: clampString(`${ownerName} (${ownerEmail})`, 200),
                metadata: {
                  provider: authProviderId,
                  verified: true,
                },
                createdAt: createdNow,
              },
              ...prev,
            ].slice(0, 100)
          );

          try {
            for (let i = 0; i < seedOps.length; i += 400) {
              const batch = writeBatch(db);
              for (const op of seedOps.slice(i, i + 400)) {
                batch.set(op.ref, op.data);
              }
              await batch.commit();
            }
            writeStorageKey(
              'session',
              `${VEYLO_STORAGE_KEYS.loginLoggedPrefix}${currentUser.uid}`,
              '1'
            );
            try {
              window.localStorage?.setItem(
                `veylo_owner_member_ok_${targetWsId}_${currentUser.uid}`,
                '1'
              );
            } catch {
              // ignore
            }
            removeStorageKeys(
              'session',
              `${VEYLO_STORAGE_KEYS.pendingSignupPrefix}${currentUser.uid}`,
              `${LEGACY_KESTREL_STORAGE_KEYS.pendingSignupPrefix}${currentUser.uid}`
            );
            bootstrappedUidRef.current = currentUser.uid;
            setReadyWorkspaceId(targetWsId);
          } catch (err) {
            setLoadingData(false);
            setHydrating(false);
            handleFirestoreError(err, OperationType.WRITE, `${wsPath}/seedBatch`);
            return null;
          } finally {
            setSeeding(false);
          }
        } else {
          if (targetWsId === currentUser.uid) {
            const ownerMemberMarkerKey = `veylo_owner_member_ok_${targetWsId}_${currentUser.uid}`;
            let alreadyVerifiedOwnerMember = false;
            try {
              alreadyVerifiedOwnerMember =
                window.localStorage?.getItem(ownerMemberMarkerKey) === '1';
            } catch {
              alreadyVerifiedOwnerMember = false;
            }
            if (!alreadyVerifiedOwnerMember) {
              try {
                const ownerMemberRef = doc(db, 'workspaces', targetWsId, 'members', currentUser.uid);
                const ownerMemberSnap = await getDoc(ownerMemberRef);
                if (!ownerMemberSnap.exists()) {
                  await setDoc(ownerMemberRef, {
                    uid: currentUser.uid,
                    email: ownerEmail,
                    displayName: ownerName,
                    workspaceId: targetWsId,
                    companyId: targetWsId,
                    role: 'company_admin',
                    status: 'active',
                    createdAt: serverTimestamp(),
                    updatedAt: serverTimestamp(),
                  });
                }
                try {
                  window.localStorage?.setItem(ownerMemberMarkerKey, '1');
                } catch {
                  // ignore
                }
              } catch {
                // Non-fatal if member record already exists under strict admin checks
              }
            }
          }

          bootstrappedUidRef.current = currentUser.uid;
          setReadyWorkspaceId(targetWsId);

          const alreadyLoggedThisSession =
            readStorageWithLegacyFallback(
              'session',
              `${VEYLO_STORAGE_KEYS.loginLoggedPrefix}${currentUser.uid}`,
              `${LEGACY_KESTREL_STORAGE_KEYS.loginLoggedPrefix}${currentUser.uid}`
            ) === '1';
          const pendingSignup =
            readStorageWithLegacyFallback(
              'session',
              `${VEYLO_STORAGE_KEYS.pendingSignupPrefix}${currentUser.uid}`,
              `${LEGACY_KESTREL_STORAGE_KEYS.pendingSignupPrefix}${currentUser.uid}`
            ) === '1';
          if (!alreadyLoggedThisSession) {
            writeStorageKey(
              'session',
              `${VEYLO_STORAGE_KEYS.loginLoggedPrefix}${currentUser.uid}`,
              '1'
            );
            removeStorageKeys(
              'session',
              `${VEYLO_STORAGE_KEYS.pendingSignupPrefix}${currentUser.uid}`,
              `${LEGACY_KESTREL_STORAGE_KEYS.pendingSignupPrefix}${currentUser.uid}`
            );
            const logId = generateRecordId('log');
            const authProviderId = currentUser.providerData?.[0]?.providerId || 'password';
            setAuditLogs((prev) =>
              [
                {
                  id: logId,
                  ownerId: currentUser.uid,
                  actorEmail: ownerEmail,
                  actorName: ownerName,
                  action: pendingSignup ? ('USER_SIGNED_UP' as const) : ('USER_LOGGED_IN' as const),
                  entityType: 'account' as const,
                  entityId: currentUser.uid,
                  entityName: clampString(`${ownerName} (${ownerEmail})`, 200),
                  metadata: {
                    provider: authProviderId,
                    workspaceName: clampString(
                      String((existingSnap?.data() as { name?: unknown } | undefined)?.name || 'Veylo CRM'),
                      120
                    ),
                  },
                  createdAt: new Date(),
                },
                ...prev,
              ].slice(0, 100)
            );
          }
        }

        if (existingSnap.exists()) {
          applyWorkspaceMetaDoc(targetWsId, existingSnap.data() as Record<string, unknown>, currentUser.uid);
          workspaceMetaLoadedWsRef.current = targetWsId;
          setLoadingData(false);
          setHydrating(false);
        }

        return targetWsId;
      };

      const promise = run().finally(() => {
        if (bootstrapInFlightRef.current?.promise === promise) {
          bootstrapInFlightRef.current = null;
        }
      });
      bootstrapInFlightRef.current = { uid: currentUser.uid, promise };
      return promise;
    },
    [pendingInviteCode, redeemInviteCodeWithUser, tokenClaims, upsertUserProfileDoc]
  );

  // Trigger single-flight workspace bootstrap whenever a verified user signs in or restores session
  useEffect(() => {
    if (!authReady || !user) return;
    if (isDemoMode && !oauthRedirectCompleted && !hasPendingOAuthRedirect()) return;
    if (
      bootstrappedUidRef.current === user.uid &&
      readyWorkspaceId &&
      activeWorkspaceId === readyWorkspaceId &&
      !pendingInviteCode
    ) {
      return;
    }

    let cancelled = false;
    let removeOnlineListener: (() => void) | null = null;

    void bootstrapAuthenticatedWorkspace(user, tokenClaims)
      .then((wsId) => {
        if (cancelled) return;
        if (wsId === null && syncStatus === 'offline-queued') {
          const onOnline = () => {
            window.removeEventListener('online', onOnline);
            if (!cancelled) setWsRetryNonce((n) => n + 1);
          };
          window.addEventListener('online', onOnline);
          removeOnlineListener = () => window.removeEventListener('online', onOnline);
        }
      })
      .catch(() => {
        // Error already propagated or surfaced via state/ErrorBoundary
      });

    return () => {
      cancelled = true;
      if (removeOnlineListener) removeOnlineListener();
    };
  }, [
    authReady,
    user,
    isDemoMode,
    oauthRedirectCompleted,
    tokenClaims,
    pendingInviteCode,
    readyWorkspaceId,
    activeWorkspaceId,
    wsRetryNonce,
    syncStatus,
    bootstrapAuthenticatedWorkspace,
  ]);

  // Apply strictly permitted SaaS/Billing/Storage metadata from Firestore workspace document.
  // All CRM business settings & configurations live exclusively in PostgreSQL.
  const applyWorkspaceMetaDoc = useCallback(
    (wsId: string, data: Record<string, unknown>, currentUid?: string) => {
      const rawStorageProvider = data.storageProvider as StorageProviderId | undefined;
      const isExplicitStorageConnected = Boolean(
        data.storageConnected === true &&
        rawStorageProvider &&
        rawStorageProvider !== 'none'
      );
      const resolvedStorageProvider: StorageProviderId =
        rawStorageProvider === 'google-drive' ||
        rawStorageProvider === 'local-folder' ||
        rawStorageProvider === 'none'
          ? isExplicitStorageConnected
            ? rawStorageProvider
            : rawStorageProvider === 'google-drive' && data.storageConnected === undefined
              ? 'none'
              : rawStorageProvider
          : 'none';
      const cachedOnboarding = currentUid ? readCachedOnboardingState(currentUid, wsId) : null;
      const effectiveOnboardingCompleted =
        data.onboardingCompleted !== undefined
          ? Boolean(data.onboardingCompleted) || Boolean(cachedOnboarding?.onboardingCompleted)
          : cachedOnboarding?.onboardingCompleted ?? true;
      const effectiveOnboardingSetupCompleted =
        data.onboardingSetupCompleted !== undefined
          ? Boolean(data.onboardingSetupCompleted) || Boolean(cachedOnboarding?.onboardingSetupCompleted)
          : cachedOnboarding?.onboardingSetupCompleted ?? true;
      if (currentUid && (effectiveOnboardingCompleted || effectiveOnboardingSetupCompleted)) {
        writeCachedOnboardingState(currentUid, wsId, {
          onboardingCompleted: effectiveOnboardingCompleted,
          onboardingSetupCompleted: effectiveOnboardingSetupCompleted,
        });
      }
      setWorkspace((prev) => {
        const base =
          prev && prev.id === wsId
            ? prev
            : {
                ...createEmptyWorkspaceState().workspace,
                id: wsId,
              };
        return {
          ...base,
          id: wsId,
          ownerId: typeof data.ownerId === 'string' ? data.ownerId : base.ownerId,
          ownerEmail: typeof data.ownerEmail === 'string' ? data.ownerEmail : base.ownerEmail,
          ownerName: typeof data.ownerName === 'string' ? data.ownerName : base.ownerName,
          name: typeof data.name === 'string' && data.name ? data.name : base.name,
          companyId:
            typeof data.companyId === 'string' && data.companyId ? data.companyId : wsId,
          onboardingCompleted: effectiveOnboardingCompleted,
          onboardingSetupCompleted: effectiveOnboardingSetupCompleted,
          storageProvider: resolvedStorageProvider,
          storageConnected: isExplicitStorageConnected,
          aiEnabled: Boolean(data.aiEnabled),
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
          licenseGraceEndsAt: coerceDateOrNull(data.licenseGraceEndsAt),
          activeEntitlementId:
            typeof data.activeEntitlementId === 'string' && data.activeEntitlementId
              ? data.activeEntitlementId
              : null,
          activatedAt: coerceDateOrNull(data.activatedAt),
          lastPaymentId: typeof data.lastPaymentId === 'string' ? data.lastPaymentId : undefined,
          dodoSubscriptionId:
            typeof data.dodoSubscriptionId === 'string' ? data.dodoSubscriptionId : undefined,
          activatedLicenseKey:
            typeof data.activatedLicenseKey === 'string' ? data.activatedLicenseKey : undefined,
          createdAt: toDate(data.createdAt),
          updatedAt: toDate(data.updatedAt),
        };
      });
      setActiveStorageProvider(resolvedStorageProvider);
    },
    []
  );

  // Fallback one-shot fetch ONLY if workspace metadata wasn't already hydrated during bootstrap
  useEffect(() => {
    if (!authReady || !user || !activeWorkspaceId || readyWorkspaceId !== activeWorkspaceId) return;
    if (workspaceMetaLoadedWsRef.current === activeWorkspaceId && workspace?.id === activeWorkspaceId) {
      setLoadingData(false);
      setHydrating(false);
      return;
    }
    let cancelled = false;
    setLoadingData(true);
    const wsId = activeWorkspaceId;
    const wsPath = `workspaces/${wsId}`;
    void getDoc(doc(db, 'workspaces', wsId))
      .then((snap) => {
        if (cancelled) return;
        if (snap.exists()) {
          applyWorkspaceMetaDoc(snap.id, snap.data() as Record<string, unknown>, user.uid);
          workspaceMetaLoadedWsRef.current = wsId;
        }
        setLoadingData(false);
        setHydrating(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadingData(false);
        setHydrating(false);
        if (isTransientOfflineError(err)) {
          setSyncStatus('offline-queued');
          return;
        }
        handleFirestoreError(err, OperationType.GET, wsPath);
      });
    return () => {
      cancelled = true;
    };
  }, [authReady, user, activeWorkspaceId, readyWorkspaceId, workspace?.id, applyWorkspaceMetaDoc]);

  const fetchWorkspaceMembersOnce = useCallback(
    async (wsId: string, force = false) => {
      if (!force && membersLoadedWsRef.current === wsId) return;
      if (!force && membersInFlightRef.current?.wsId === wsId) {
        return membersInFlightRef.current.promise;
      }
      const promise = (async () => {
        try {
          const snap = await getDocs(
            query(collection(db, 'workspaces', wsId, 'members'), limit(250))
          );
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
            if (user?.uid && memberDoc.id === user.uid && status === 'active') {
              setMembershipRole(role);
            }
            const stageVal =
              m.handoverStage === 'access_suspended' ||
              m.handoverStage === 'crm_verified' ||
              m.handoverStage === 'ai_transferred' ||
              m.handoverStage === 'completed'
                ? (m.handoverStage as HandoverSagaStage)
                : null;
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
              handoverPending: m.handoverPending === true,
              handoverOperationId:
                typeof m.handoverOperationId === 'string' ? m.handoverOperationId : null,
              handoverStage: stageVal,
              handoverCrmVerified:
                stageVal === 'crm_verified' ||
                stageVal === 'ai_transferred' ||
                stageVal === 'completed',
              handoverReason: typeof m.handoverReason === 'string' ? m.handoverReason : null,
              handoverSuspendedAt: m.handoverSuspendedAt
                ? toDate(m.handoverSuspendedAt).toISOString()
                : null,
              handoverSuspendedByUid:
                typeof m.handoverSuspendedByUid === 'string' ? m.handoverSuspendedByUid : null,
              handoverReplacementUid:
                typeof m.handoverReplacementUid === 'string' ? m.handoverReplacementUid : null,
              handoverCompletedAt: m.handoverCompletedAt
                ? toDate(m.handoverCompletedAt).toISOString()
                : null,
              handoverCompletedByUid:
                typeof m.handoverCompletedByUid === 'string' ? m.handoverCompletedByUid : null,
              createdAt: toDate(m.createdAt),
              updatedAt: toDate(m.updatedAt),
            });
          }
          membersLoadedWsRef.current = wsId;
          setWorkspaceMembers(memberRows);
          setActiveStaffCount(count);
        } catch {
          // Non-fatal if member roster cannot be read during unactivated setup
        } finally {
          if (membersInFlightRef.current?.wsId === wsId) {
            membersInFlightRef.current = null;
          }
        }
      })();
      membersInFlightRef.current = { wsId, promise };
      return promise;
    },
    [user?.uid]
  );

  const fetchEntitlementsOnce = useCallback(async (wsId: string, force = false) => {
    if (!force && entitlementsLoadedWsRef.current === wsId) return;
    if (!force && entitlementsInFlightRef.current?.wsId === wsId) {
      return entitlementsInFlightRef.current.promise;
    }
    const promise = (async () => {
      try {
        const snap = await getDocs(
          query(collection(db, 'workspaces', wsId, 'entitlements'), limit(200))
        );
        const rows: RawEntitlementInput[] = snap.docs.map((d) => {
          const data = d.data();
          return {
            id: d.id,
            entitlementId: typeof data.entitlementId === 'string' ? data.entitlementId : d.id,
            paymentId: typeof data.paymentId === 'string' ? data.paymentId : '',
            kind: data.kind,
            planKey: data.planKey,
            planName: typeof data.planName === 'string' ? data.planName : undefined,
            billingCategory: data.billingCategory,
            billingCycle: data.billingCycle,
            seats: data.seats,
            baseSeats: data.baseSeats,
            extraSeats: data.extraSeats,
            durationDays: data.durationDays,
            startsAt: coerceDateOrNull(data.startsAt),
            expiresAt: coerceDateOrNull(data.expiresAt),
            graceEndsAt: coerceDateOrNull(data.graceEndsAt),
            status: data.status,
            linkedPassEntitlementId:
              typeof data.linkedPassEntitlementId === 'string'
                ? data.linkedPassEntitlementId
                : null,
            overriddenAt: coerceDateOrNull(data.overriddenAt),
            overriddenByEntitlementId:
              typeof data.overriddenByEntitlementId === 'string'
                ? data.overriddenByEntitlementId
                : null,
            refundSuperseded: data.refundSuperseded === true,
            refundSupersededAt: coerceDateOrNull(data.refundSupersededAt),
            refundedAt: coerceDateOrNull(data.refundedAt),
            refundId: typeof data.refundId === 'string' ? data.refundId : null,
            amountCents: data.amountCents,
            grantedByEmail: typeof data.grantedByEmail === 'string' ? data.grantedByEmail : null,
            reason: typeof data.reason === 'string' ? data.reason : null,
            createdAt: coerceDateOrNull(data.createdAt),
          };
        });
        entitlementsLoadedWsRef.current = wsId;
        setEntitlements(rows);
      } catch {
        setEntitlements([]);
      } finally {
        if (entitlementsInFlightRef.current?.wsId === wsId) {
          entitlementsInFlightRef.current = null;
        }
      }
    })();
    entitlementsInFlightRef.current = { wsId, promise };
    return promise;
  }, []);

  const userUid = user?.uid ?? null;

  const workspaceHasPaidAccess = useMemo(() => {
    if (isDemoMode || !user) return true;
    if (!workspace || workspace.id !== activeWorkspaceId) return false;
    if (workspace.suspended === true) return false;
    if (canOperateMasterConsole(platformOperatorRole)) return true;
    return computeWorkspaceBillingSummary(
      workspace,
      activeStaffCount,
      0,
      new Date(),
      undefined,
      entitlements
    ).isPlanActive;
  }, [
    isDemoMode,
    user,
    workspace,
    activeWorkspaceId,
    platformOperatorRole,
    activeStaffCount,
    entitlements,
  ]);

  const crmHydrationReady =
    !isDemoMode && authReady && Boolean(userUid) && Boolean(activeWorkspaceId) && readyWorkspaceId === activeWorkspaceId;

  // Stage 1 PostgreSQL-First Hydration:
  // Active CRM collections are hydrated strictly from PostgreSQL via
  // WorkspaceSyncController.initializeAndRestore() -> GET /api/workspaces/:workspaceId/sync/restore.
  // Legacy IndexedDB is retained strictly for read-only Stage 0 migration metadata inspection.
  useEffect(() => {
    if (!crmHydrationReady || !activeWorkspaceId) return;
    const partitionKey = workspaceKey;
    if (hydratedWorkspaceKeyRef.current === partitionKey) return;
    hydratedWorkspaceKeyRef.current = partitionKey;
    let cancelled = false;
    setLocalCacheError(null);

    void loadMigrationState(partitionKey)
      .then((persistedMigration) => {
        if (cancelled) return;
        if (persistedMigration) {
          setMigrationState(persistedMigration);
        }
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [crmHydrationReady, activeWorkspaceId, workspaceKey]);

  // Automatic cleanup check: wipe any legacy seeded/mock flags or demo-vault links from real cloud accounts via server route + local cleanup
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
    if (seededAutoPurgedKeyRef.current === wsId) return;

    const hasSeededFlag = workspace.seeded === true;
    const hasDemoLinks = (workspace.fileLinks || []).some((l) => isDemoVaultFileLink(l));
    const hasSeededLocal =
      companies.some((r) => isSeededRecord('companies', r.id, r)) ||
      contacts.some((r) => isSeededRecord('contacts', r.id, r)) ||
      deals.some((r) => isSeededRecord('deals', r.id, r)) ||
      activities.some((r) => isSeededRecord('activities', r.id, r)) ||
      campaigns.some((r) => isSeededRecord('campaigns', r.id, r)) ||
      quotes.some((r) => isSeededRecord('quotes', r.id, r)) ||
      bookingLinks.some((r) => isSeededRecord('bookingLinks', r.id, r)) ||
      teamMembers.some((r) => isSeededRecord('teamMembers', r.id, r));

    if (!hasSeededFlag && !hasDemoLinks && !hasSeededLocal) {
      seededAutoPurgedKeyRef.current = wsId;
      return;
    }

    seededAutoPurgedKeyRef.current = wsId;
    let cancelled = false;

    async function runAutoPurge() {
      if (!user) return;
      if (hasSeededLocal) {
        setCompanies((prev) => prev.filter((r) => !isSeededRecord('companies', r.id, r)));
        setContacts((prev) => prev.filter((r) => !isSeededRecord('contacts', r.id, r)));
        setDeals((prev) => prev.filter((r) => !isSeededRecord('deals', r.id, r)));
        setActivities((prev) => prev.filter((r) => !isSeededRecord('activities', r.id, r)));
        setCampaigns((prev) => prev.filter((r) => !isSeededRecord('campaigns', r.id, r)));
        setQuotes((prev) => prev.filter((r) => !isSeededRecord('quotes', r.id, r)));
        setBookingLinks((prev) => prev.filter((r) => !isSeededRecord('bookingLinks', r.id, r)));
        setTeamMembers((prev) => prev.filter((r) => !isSeededRecord('teamMembers', r.id, r)));
      }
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

      if (cancelled) return;
      const cleanedLinks = (workspace?.fileLinks || []).filter((l) => !isDemoVaultFileLink(l));
      if (hasDemoLinks) {
        setWorkspace((prev) => (prev ? { ...prev, fileLinks: cleanedLinks } : prev));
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
    companies,
    contacts,
    deals,
    activities,
    campaigns,
    quotes,
    bookingLinks,
    teamMembers,
  ]);

  const canManageTeamBool = canManageTeam(accessContext);
  const canViewAuditLogsBool = canViewAuditLogs(accessContext);
  const canManageBillingBool = canManageBilling(accessContext);
  const isCompanyStaffBool = accessContext.isCompanyStaff;
  const loadedWorkspaceId = workspace?.id ?? null;

  const fetchInviteCodesOnce = useCallback(async (wsId: string, force = false) => {
    if (!force && inviteCodesLoadedWsRef.current === wsId) return;
    if (!force && inviteCodesInFlightRef.current?.wsId === wsId) {
      return inviteCodesInFlightRef.current.promise;
    }
    const invitesPath = `workspaces/${wsId}/inviteCodes`;
    const promise = (async () => {
      try {
        const snap = await getDocs(query(collection(db, 'workspaces', wsId, 'inviteCodes'), limit(100)));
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
              emailDeliveryStatus:
                data.emailDeliveryStatus === 'pending' ||
                data.emailDeliveryStatus === 'sent' ||
                data.emailDeliveryStatus === 'failed'
                  ? data.emailDeliveryStatus
                  : 'not_sent',
              emailDeliverySenderId:
                typeof data.emailDeliverySenderId === 'string' ? data.emailDeliverySenderId : null,
              emailDeliverySenderEmail:
                typeof data.emailDeliverySenderEmail === 'string' ? data.emailDeliverySenderEmail : null,
              emailDeliveryRecipientEmail:
                typeof data.emailDeliveryRecipientEmail === 'string'
                  ? data.emailDeliveryRecipientEmail
                  : null,
              emailDeliveryAttemptedAt: data.emailDeliveryAttemptedAt
                ? toDate(data.emailDeliveryAttemptedAt)
                : null,
              emailDeliverySentAt: data.emailDeliverySentAt ? toDate(data.emailDeliverySentAt) : null,
              emailDeliveryError:
                typeof data.emailDeliveryError === 'string' ? data.emailDeliveryError : null,
              emailDeliveryMessageId:
                typeof data.emailDeliveryMessageId === 'string' ? data.emailDeliveryMessageId : null,
            } as StaffInvite;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        inviteCodesLoadedWsRef.current = wsId;
        setInviteCodes(list);
      } catch (err) {
        handleFirestoreError(err, OperationType.LIST, invitesPath);
      } finally {
        if (inviteCodesInFlightRef.current?.wsId === wsId) {
          inviteCodesInFlightRef.current = null;
        }
      }
    })();
    inviteCodesInFlightRef.current = { wsId, promise };
    return promise;
  }, []);

  // Audit logs are stored exclusively in local state + PostgreSQL (never Firestore)
  useEffect(() => {
    if (userUid && isCompanyStaffBool && !canViewAuditLogsBool) {
      setAuditLogs([]);
    }
  }, [userUid, isCompanyStaffBool, canViewAuditLogsBool]);

  const fetchPaymentsOnce = useCallback(async (wsId: string, force = false) => {
    if (!force && paymentsLoadedWsRef.current === wsId) return;
    if (!force && paymentsInFlightRef.current?.wsId === wsId) {
      return paymentsInFlightRef.current.promise;
    }
    const promise = (async () => {
      try {
        const snap = await getDocs(query(collection(db, 'workspaces', wsId, 'payments'), limit(100)));
        const list = snap.docs
          .map((d) => {
            const data = d.data();
            const tier = typeof data.tier === 'string' ? data.tier : 'starter';
            const kind: PaymentRecord['kind'] =
              data.kind === 'override'
                ? 'override'
                : data.kind === 'admin_grant'
                  ? 'admin_grant'
                  : data.kind === 'extra_seats' || data.addonType === 'extra_seats'
                    ? 'extra_seats'
                    : data.kind === 'refund' || data.type === 'refund'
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
              data.status === 'overridden'
                ? 'overridden'
                : data.status === 'granted'
                  ? 'granted'
                  : data.status === 'refunded'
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
              entitlementId:
                typeof data.entitlementId === 'string' ? data.entitlementId : undefined,
              kind,
              tier,
              planName:
                typeof data.planName === 'string'
                  ? data.planName
                  : typeof data.description === 'string'
                    ? data.description
                    : getPlanDisplayName(normalizeLegacyOrTierPlan(tier)),
              billingCategory:
                data.billingCategory === 'monthly' || data.billingCategory === 'multi_year'
                  ? data.billingCategory
                  : undefined,
              amountCents,
              currency: typeof data.currency === 'string' ? data.currency : 'USD',
              extraSeatsGranted: Math.max(
                0,
                Number(data.extraSeatsGranted ?? data.seatsGranted ?? data.extraSeatsAdded) || 0
              ),
              daysGranted:
                typeof data.daysGranted === 'number' && Number.isFinite(data.daysGranted)
                  ? data.daysGranted
                  : undefined,
              grantedByEmail:
                typeof data.grantedByEmail === 'string' ? data.grantedByEmail : undefined,
              overriddenByEntitlementId:
                typeof data.overriddenByEntitlementId === 'string'
                  ? data.overriddenByEntitlementId
                  : undefined,
              reason: typeof data.reason === 'string' ? data.reason : undefined,
              status,
              refundedAt: coerceDateOrNull(data.refundedAt),
              createdAt: toDate(data.createdAt),
            } satisfies PaymentRecord;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        paymentsLoadedWsRef.current = wsId;
        setPayments(list);
      } catch {
        // Non-fatal if payments collection is empty or temporarily unavailable
      } finally {
        if (paymentsInFlightRef.current?.wsId === wsId) {
          paymentsInFlightRef.current = null;
        }
      }
    })();
    paymentsInFlightRef.current = { wsId, promise };
    return promise;
  }, []);

  const ensureWorkspaceMembersLoaded = useCallback<CrmActions['ensureWorkspaceMembersLoaded']>(
    async (force = false) => {
      if (isDemoMode || !user || !activeWorkspaceId) return;
      await fetchWorkspaceMembersOnce(activeWorkspaceId, force);
    },
    [isDemoMode, user, activeWorkspaceId, fetchWorkspaceMembersOnce]
  );

  const ensureInviteCodesLoaded = useCallback<CrmActions['ensureInviteCodesLoaded']>(
    async (force = false) => {
      if (isDemoMode || !user || !activeWorkspaceId) return;
      if (!canManageTeam(accessContextRef.current)) return;
      await fetchInviteCodesOnce(activeWorkspaceId, force);
    },
    [isDemoMode, user, activeWorkspaceId, fetchInviteCodesOnce]
  );

  const ensureBillingLoaded = useCallback<CrmActions['ensureBillingLoaded']>(
    async (force = false) => {
      if (isDemoMode || !user || !activeWorkspaceId) return;
      const tasks: Promise<void>[] = [
        fetchEntitlementsOnce(activeWorkspaceId, force),
        fetchWorkspaceMembersOnce(activeWorkspaceId, force),
      ];
      if (canManageBilling(accessContextRef.current)) {
        tasks.push(fetchPaymentsOnce(activeWorkspaceId, force));
      }
      if (canManageTeam(accessContextRef.current)) {
        tasks.push(fetchInviteCodesOnce(activeWorkspaceId, force));
      }
      await Promise.all(tasks);
    },
    [
      isDemoMode,
      user,
      activeWorkspaceId,
      fetchEntitlementsOnce,
      fetchWorkspaceMembersOnce,
      fetchPaymentsOnce,
      fetchInviteCodesOnce,
    ]
  );

  useEffect(() => {
    if (userUid && isCompanyStaffBool) {
      setPayments([]);
      if (!canPerformPermission('invite_team_members')) {
        setInviteCodes([]);
      }
    }
  }, [userUid, isCompanyStaffBool, canPerformPermission]);

  // Inbound public form leads are staged in the server's EncryptedTtlSpool and drained below (never Firestore)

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

  const latestCrmStateRef = useRef({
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
    outboundWebhooks,
    auditLogs,
    crmHistoryEvents,
    teamSettings,
    teamNotifications,
    teamActivity,
  });
  latestCrmStateRef.current = {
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
    outboundWebhooks,
    auditLogs,
    crmHistoryEvents,
    teamSettings,
    teamNotifications,
    teamActivity,
  };

  const buildSnapshotFromState = useCallback(
    (overrides?: Partial<typeof latestCrmStateRef.current>): WorkspaceBackupSnapshot => {
      const s = { ...latestCrmStateRef.current, ...overrides };
      const serializeRecord = <
        T extends { ownerId?: string; ownerName?: string; createdAt?: Date | string; updatedAt?: Date | string }
      >(
        item: T
      ) => ({
        ...item,
        ownerId: item.ownerId,
        ownerName: item.ownerName,
        createdAt: item.createdAt instanceof Date ? item.createdAt.toISOString() : item.createdAt,
        updatedAt: item.updatedAt instanceof Date ? item.updatedAt.toISOString() : item.updatedAt,
      });

      return {
        schemaVersion: 2,
        exportedAt: new Date().toISOString(),
        workspace: {
          id: s.workspace?.id,
          name: s.workspace?.name || 'Veylo CRM',
          industry: s.workspace?.industry || 'B2B & Local Services',
          currency: s.workspace?.baseCurrency || s.workspace?.currency || 'USD',
          baseCurrency: s.workspace?.baseCurrency || s.workspace?.currency || 'USD',
          monthlyGoal: s.workspace?.monthlyGoal ?? 0,
          interfaceMode: s.workspace?.interfaceMode || 'complete',
          aiEnabled: Boolean(s.workspace?.aiEnabled),
          customStages: s.workspace?.customStages || DEFAULT_PIPELINE_STAGES,
          pipelines: s.workspace?.pipelines || DEFAULT_PIPELINES,
          customFields: s.workspace?.customFields || DEFAULT_CUSTOM_FIELDS,
          serviceCatalog: s.workspace?.serviceCatalog || DEFAULT_SERVICE_CATALOG,
          savedViews: s.workspace?.savedViews || [],
          fileLinks: s.workspace?.fileLinks || [],
          dashboardLayout: s.workspace?.dashboardLayout || DEFAULT_DASHBOARD_LAYOUT,
          defaultCountryCode: s.workspace?.defaultCountryCode,
          staffVisibilityMode: s.workspace?.staffVisibilityMode,
          storageProvider: s.workspace?.storageProvider,
          storageConnected: s.workspace?.storageConnected,
        },
        companies: s.companies.map((c) => serializeRecord(c)) as WorkspaceBackupSnapshot['companies'],
        contacts: s.contacts.map((c) => serializeRecord(c)) as WorkspaceBackupSnapshot['contacts'],
        deals: s.deals.map((d) => serializeRecord(d)) as WorkspaceBackupSnapshot['deals'],
        activities: s.activities.map((a) => serializeRecord(a)) as WorkspaceBackupSnapshot['activities'],
        campaigns: s.campaigns.map((c) => serializeRecord(c)) as WorkspaceBackupSnapshot['campaigns'],
        quotes: s.quotes.map((q) => serializeRecord(q)) as WorkspaceBackupSnapshot['quotes'],
        automations: s.automations.map((a) =>
          serializeRecord(a)
        ) as WorkspaceBackupSnapshot['automations'],
        bookingLinks: s.bookingLinks.map((b) => serializeRecord(b)) as WorkspaceBackupSnapshot['bookingLinks'],
        teamMembers: s.teamMembers.map((m) => serializeRecord(m)) as WorkspaceBackupSnapshot['teamMembers'],
        outboundWebhooks: s.outboundWebhooks.map((w) =>
          serializeRecord(w)
        ) as WorkspaceBackupSnapshot['outboundWebhooks'],
        auditLogs: s.auditLogs,
        crmHistory: s.crmHistoryEvents,
        teamSettings: s.teamSettings,
        teamNotifications: s.teamNotifications,
        teamActivity: s.teamActivity,
      };
    },
    []
  );

  const enqueueByosOperation = useCallback(
    async (params: {
      entityType: SyncQueueOperation['entityType'];
      operation: SyncQueueOperation['operation'];
      recordId: string;
      payload?: Record<string, unknown>;
      baseSnapshot?: Record<string, unknown>;
      baseRevision?: number;
      idempotencyKey?: string;
      changedFields?: string[];
      snapshotOverride?: WorkspaceBackupSnapshot;
      rollback?: () => void;
      nonFatalSecondary?: boolean;
    }) => {
      if (isDemoMode || !user) return;
      const isSecondaryAuditLog =
        params.entityType === 'auditLog' || Boolean(params.nonFatalSecondary);
      const snap = params.snapshotOverride || buildSnapshotFromState();
      try {
        const controller = syncControllerRef.current;
        if (!controller) {
          if (isSecondaryAuditLog) {
            params.rollback?.();
            return;
          }
          setSyncStatus('error');
          throw new Error(
            'PostgreSQL synchronization is not initialized yet. Save was blocked and not confirmed.'
          );
        }

        const mappedModule = mapEntityTypeToSyncModule(params.entityType);
        const snapshotRecord = mappedModule
          ? deriveRecordPayloadFromSnapshot(snap, mappedModule, params.recordId)
          : null;
        const cleanPatch = stripDatesToJsonPayload(params.payload);
        const effectivePayload: Record<string, unknown> = snapshotRecord
          ? { ...snapshotRecord, ...cleanPatch, id: snapshotRecord.id ?? params.recordId }
          : { ...cleanPatch, id: cleanPatch.id ?? params.recordId };
        const cleanBaseSnapshot = params.baseSnapshot
          ? stripDatesToJsonPayload(params.baseSnapshot)
          : undefined;
        const changedFields =
          params.changedFields && params.changedFields.length > 0
            ? params.changedFields
            : (params.operation === 'update' || params.operation === 'restore')
              ? cleanBaseSnapshot
                ? computeChangedFields(cleanBaseSnapshot, effectivePayload)
                : params.payload
                  ? Object.keys(params.payload).filter(Boolean)
                  : undefined
              : undefined;

        const result = await controller.commitDirectOperation({
          entityType: params.entityType,
          operation: params.operation,
          recordId: params.recordId,
          payload: effectivePayload,
          ...(changedFields ? { changedFields } : {}),
          ...(cleanBaseSnapshot ? { baseSnapshot: cleanBaseSnapshot } : {}),
          ...(typeof params.baseRevision === 'number' && Number.isFinite(params.baseRevision)
            ? { baseRevision: params.baseRevision }
            : {}),
          ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
        });

        // Ignore stale async completion if user switched workspaces while save was in flight
        if (controller.isDestroyed() || syncControllerRef.current !== controller) {
          return;
        }

        const controllerSnap = controller.getState();
        setPendingSyncCount(controllerSnap.pendingMemoryDraftsCount);
        setHasByosUnsyncedChanges(controllerSnap.pendingMemoryDraftsCount > 0);

        if (result.status === 'skipped') {
          return;
        }

        if (!result.confirmed) {
          if (isSecondaryAuditLog) {
            params.rollback?.();
            return;
          }
          const byosConnected =
            Boolean(workspaceRef.current?.storageConnected) && activeStorageProvider !== 'none';
          if (result.status === 'conflict') {
            // PostgreSQL conflicts are surfaced via syncUiState.openConflicts (sync-conflicts-banner),
            // never as a false remote BYOS/Google Drive storage conflict when storage is disconnected.
            if (byosConnected) {
              setSyncStatus('conflict');
            }
          } else if (typeof navigator !== 'undefined' && !navigator.onLine) {
            setSyncStatus('offline-queued');
          } else {
            setSyncStatus('error');
          }
          throw new Error(
            result.error ||
              'Save could not be confirmed by PostgreSQL. Your unsaved draft is preserved in memory until you retry.'
          );
        }

        if (!isSecondaryAuditLog || controllerSnap.pendingMemoryDraftsCount === 0) {
          setSyncStatus('saved');
          setLocalCacheError(null);
        }
        baselineSnapshotRef.current = {
          workspaceKey,
          fingerprint: getSnapshotFingerprint(snap),
        };
      } catch (err) {
        params.rollback?.();
        if (err instanceof LocalStorageQuotaError || err instanceof LocalStorageUnavailableError) {
          setLocalCacheError(err.message);
        }
        if (isSecondaryAuditLog) {
          return;
        }
        throw err;
      }
    },
    [isDemoMode, user, workspaceKey, activeStorageProvider, buildSnapshotFromState]
  );

  const commitDirectBatchOperations = useCallback(
    async (inputs: DirectCommitInput[], options?: { chunkSize?: number }) => {
      if (isDemoMode || !user || inputs.length === 0) {
        return {
          ok: true,
          allConfirmed: true,
          confirmedCount: inputs.length,
          acceptedCount: inputs.length,
          duplicateCount: 0,
          conflictCount: 0,
          rejectedCount: 0,
          transientFailureCount: 0,
          confirmedKeys: new Set<string>(
            inputs.map((i) => recordRevisionKey(mapEntityTypeToSyncModule(i.entityType) || i.entityType, i.recordId))
          ),
          results: [],
        };
      }
      const controller = syncControllerRef.current;
      if (!controller) {
        setSyncStatus('error');
        throw new Error(
          'PostgreSQL synchronization is not initialized yet. Batch save was blocked and not confirmed.'
        );
      }
      const res = await controller.commitDirectBatch(inputs, options);
      if (controller.isDestroyed() || syncControllerRef.current !== controller) {
        return res;
      }
      const controllerSnap = controller.getState();
      setPendingSyncCount(controllerSnap.pendingMemoryDraftsCount);
      setHasByosUnsyncedChanges(controllerSnap.pendingMemoryDraftsCount > 0);
      const byosConnected =
        Boolean(workspaceRef.current?.storageConnected) && activeStorageProvider !== 'none';
      if (res.allConfirmed) {
        setSyncStatus('saved');
        setLocalCacheError(null);
      } else if (res.conflictCount > 0) {
        if (byosConnected) {
          setSyncStatus('conflict');
        }
      } else if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setSyncStatus('offline-queued');
      } else {
        setSyncStatus('error');
      }
      return res;
    },
    [isDemoMode, user, activeStorageProvider, buildSnapshotFromState]
  );

  const runOfflineSafeFirestoreWrite = useCallback(
    async (params: {
      entityType: SyncQueueOperation['entityType'];
      operation: SyncQueueOperation['operation'];
      recordId: string;
      path: string;
      opType: OperationType;
      execute: () => Promise<void>;
      onLocalFallback?: () => void;
    }) => {
      try {
        await params.execute();
      } catch (err) {
        if (isTransientOfflineError(err)) {
          params.onLocalFallback?.();
          return;
        }
        handleFirestoreError(err, params.opType, params.path);
      }
    },
    []
  );

  const recordAuditLog = useCallback<CrmActions['recordAuditLog']>(
    async ({ action, entityType, entityId, entityName, metadata = {} }) => {
      if (user && !isDemoMode && !canViewAuditLogs(accessContext)) {
        // Non-admin Staff cannot directly write privileged auditLogs (HTTP 403).
        // Authoritative Staff auditability comes from the PostgreSQL sync_operations ledger
        // recorded for the primary CRM operation; skipping here prevents 403 retries and status poisoning.
        return;
      }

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

      const prevAuditLogs = latestCrmStateRef.current.auditLogs;
      const nextAuditLogs = [
        {
          id,
          ...payload,
          createdAt: new Date(),
        },
        ...prevAuditLogs,
      ].slice(0, Math.max(100, pageLimits.auditLogs));
      latestCrmStateRef.current = { ...latestCrmStateRef.current, auditLogs: nextAuditLogs };
      setAuditLogs(nextAuditLogs);

      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'auditLog',
          operation: 'create',
          recordId: id,
          payload,
          nonFatalSecondary: true,
          snapshotOverride: buildSnapshotFromState({ auditLogs: nextAuditLogs }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, auditLogs: prevAuditLogs };
            setAuditLogs(prevAuditLogs);
          },
        }).catch(() => undefined);
      }
    },
    [
      user,
      isDemoMode,
      accessContext,
      ownerName,
      pageLimits.auditLogs,
      enqueueByosOperation,
      buildSnapshotFromState,
    ]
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
      const cred = await signInWithPopup(auth, googleProvider);
      const tokenResult = await cred.user.getIdTokenResult();
      const claims = (tokenResult?.claims as Record<string, unknown>) || null;
      setTokenClaims(claims);
      setAuthUser(cred.user);
      setAuthReady(true);
      await bootstrapAuthenticatedWorkspace(cred.user, claims);
      return { ok: true };
    } catch (err) {
      if (isPopupFallbackError(err)) {
        try {
          setPendingOAuthRedirect(true);
          await signInWithRedirect(auth, googleProvider);
          return { ok: false, redirected: true };
        } catch (redirectErr) {
          setPendingOAuthRedirect(false);
          const msg = formatAuthError(redirectErr, 'Google');
          setAuthError(msg);
          throw new Error(msg);
        }
      }
      const msg = formatAuthError(err, 'Google');
      setAuthError(msg);
      throw new Error(msg);
    }
  }, [bootstrapAuthenticatedWorkspace]);

  const signInWithEmail = useCallback<CrmActions['signInWithEmail']>(
    async (email, password) => {
      setAuthError(null);
      try {
        assertFirebaseConfigured();
        const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
        const tokenResult = await cred.user.getIdTokenResult();
        const claims = (tokenResult?.claims as Record<string, unknown>) || null;
        setTokenClaims(claims);
        setAuthUser(cred.user);
        setAuthReady(true);
        await bootstrapAuthenticatedWorkspace(cred.user, claims);
        return { needsVerification: !cred.user.emailVerified };
      } catch (err) {
        const msg = formatAuthError(err);
        setAuthError(msg);
        throw new Error(msg);
      }
    },
    [bootstrapAuthenticatedWorkspace]
  );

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
        writeStorageKey(
          'session',
          `${VEYLO_STORAGE_KEYS.pendingSignupPrefix}${cred.user.uid}`,
          '1'
        );
        const cleanName = clampString(fullName.trim(), FIELD_LIMITS.ownerName);
        if (cleanName) {
          await updateProfile(cred.user, { displayName: cleanName });
        }
        if (!cred.user.emailVerified) {
          await sendEmailVerification(cred.user);
        }
        await cred.user.reload();
        const current = auth.currentUser || cred.user;
        const tokenResult = await current.getIdTokenResult();
        const claims = (tokenResult?.claims as Record<string, unknown>) || null;
        setTokenClaims(claims);
        setAuthUser(current);
        setAuthReady(true);
        await bootstrapAuthenticatedWorkspace(current, claims);
        return { needsVerification: !current.emailVerified };
      } catch (err) {
        const msg = formatAuthError(err);
        setAuthError(msg);
        throw new Error(msg);
      }
    },
    [bootstrapAuthenticatedWorkspace, setPendingInviteCode, setPendingPlatformInviteCode]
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
    const tokenResult = await auth.currentUser.getIdTokenResult(true);
    const claims = (tokenResult?.claims as Record<string, unknown>) || null;
    const refreshed = auth.currentUser;
    setTokenClaims(claims);
    setAuthUser(refreshed);
    setAuthReady(true);
    if (refreshed?.emailVerified) {
      await bootstrapAuthenticatedWorkspace(refreshed, claims);
    }
    return Boolean(refreshed?.emailVerified);
  }, [bootstrapAuthenticatedWorkspace]);

  const signOut = useCallback<CrmActions['signOut']>(
    async (options) => {
      const discardLocal = Boolean(options?.forceDiscardLocal);
      if (!isDemoMode && user && hasUnsyncedChanges && discardLocal) {
        await clearWorkspaceIndexedDbData(workspaceKey).catch(() => undefined);
        setHasByosUnsyncedChanges(false);
        setPendingSyncCount(0);
      }
      setAuthError(null);
      setInviteError(null);
      setInviteNotice(null);
      setPendingOAuthRedirect(false);
      setOauthRedirectCompleted(false);
      bootstrappedUidRef.current = null;
      bootstrapInFlightRef.current = null;
      hydratedWorkspaceKeyRef.current = null;
      clearSessionReadCaches();
      setActiveWorkspaceId(null);
      setReadyWorkspaceId(null);
      setMembershipRole(null);
      setPlatformOperatorRole(null);
      autoSyncRef.current?.destroy();
      clearInMemoryGoogleToken();
      setSmtpRuntimeConfig(null);
      clearAllLocalFolderHandles();
      clearVaultMemoryCache();
      void clearPreviewBlobCache();
      setAttachmentOrphans([]);
      setServerBrokerStatus({ connected: null, provider: null });
      await fetch('/api/master/session', { method: 'DELETE' }).catch(() => undefined);
      const currentUid = isFirebaseConfigured && auth ? auth.currentUser?.uid : undefined;
      if (currentUid) {
        removeStorageKeys(
          'session',
          `${VEYLO_STORAGE_KEYS.loginLoggedPrefix}${currentUid}`,
          `${LEGACY_KESTREL_STORAGE_KEYS.loginLoggedPrefix}${currentUid}`
        );
        removeStorageKeys(
          'session',
          `${VEYLO_STORAGE_KEYS.pendingSignupPrefix}${currentUid}`,
          `${LEGACY_KESTREL_STORAGE_KEYS.pendingSignupPrefix}${currentUid}`
        );
        try {
          window.sessionStorage?.removeItem(`veylo_user_profile_synced_${currentUid}`);
          window.sessionStorage?.removeItem(`veylo_op_role_${currentUid}`);
        } catch {
          // ignore
        }
      }
      if (isFirebaseConfigured && auth) {
        await firebaseSignOut(auth);
      }
    },
    [isDemoMode, user, hasUnsyncedChanges, workspaceKey, clearSessionReadCaches]
  );

  const pendingInvitesCount = useMemo(() => {
    const nowMs = Date.now();
    return inviteCodes.filter(
      (inv) => inv.status === 'pending' && inv.expiresAt.getTime() > nowMs
    ).length;
  }, [inviteCodes]);

  const billingSummary: WorkspaceBillingSummary = useMemo(
    () =>
      computeWorkspaceBillingSummary(
        workspace,
        activeStaffCount,
        pendingInvitesCount,
        new Date(),
        undefined,
        entitlements
      ),
    [workspace, activeStaffCount, pendingInvitesCount, entitlements]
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
        const canManagePipeline =
          effectivePermissions.hasCustomRole &&
          effectivePermissions.permissions.includes('manage_sales_pipeline');
        const hasRestrictedPatch = Object.keys(patch).some((k) => {
          if (
            k === 'interfaceMode' ||
            k === 'onboardingCompleted' ||
            k === 'savedViews' ||
            k === 'fileLinks'
          ) {
            return false;
          }
          if ((k === 'pipelines' || k === 'customStages') && canManagePipeline) {
            return false;
          }
          return true;
        });
        if (hasRestrictedPatch) {
          throw new Error('Only Company Admins can modify workspace, storage, or visibility settings.');
        }
        const staffPatch: Partial<
          Pick<
            Workspace,
            'interfaceMode' | 'onboardingCompleted' | 'savedViews' | 'fileLinks' | 'pipelines' | 'customStages'
          >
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
        if (canManagePipeline) {
          if (patch.pipelines !== undefined) {
            assertActivePaidPlan('update sales pipeline');
            const nextPipelines = sanitizePipelines(
              patch.pipelines,
              patch.customStages ?? workspace.customStages
            );
            staffPatch.pipelines = nextPipelines;
            staffPatch.customStages =
              patch.customStages !== undefined
                ? sanitizeStages(patch.customStages)
                : nextPipelines[0]?.stages || workspace.customStages;
          } else if (patch.customStages !== undefined) {
            assertActivePaidPlan('update sales pipeline');
            staffPatch.customStages = sanitizeStages(patch.customStages);
          }
        }
        if (staffPatch.onboardingCompleted !== undefined) {
          writeCachedOnboardingState(user?.uid, wsId, {
            onboardingCompleted: staffPatch.onboardingCompleted,
          });
          setWorkspace((prev) =>
            prev
              ? {
                  ...prev,
                  onboardingCompleted:
                    Boolean(prev.onboardingCompleted) || Boolean(staffPatch.onboardingCompleted),
                }
              : prev
          );
        }
        if (!user || !wsId) {
          setWorkspace({ ...workspace, ...staffPatch, updatedAt: new Date() });
          return;
        }
        setWorkspace((prev) =>
          prev ? { ...prev, ...staffPatch, updatedAt: new Date() } : prev
        );
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'workspace',
            operation: 'update',
            recordId: wsId,
            payload: staffPatch,
          });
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
      if (patch.storageConnected !== undefined) {
        updatePayload.storageConnected = Boolean(patch.storageConnected);
      }
      if (patch.staffVisibilityMode !== undefined) {
        updatePayload.staffVisibilityMode =
          patch.staffVisibilityMode === 'assigned' ? 'assigned' : 'all';
      }
      if (patch.aiEnabled !== undefined) {
        updatePayload.aiEnabled = Boolean(patch.aiEnabled);
        if (!patch.aiEnabled) {
        }
      }

      if (Object.keys(updatePayload).length === 0) {
        return;
      }

      if (
        updatePayload.onboardingCompleted !== undefined ||
        updatePayload.onboardingSetupCompleted !== undefined
      ) {
        writeCachedOnboardingState(user?.uid, wsId, {
          onboardingCompleted:
            typeof updatePayload.onboardingCompleted === 'boolean'
              ? updatePayload.onboardingCompleted
              : undefined,
          onboardingSetupCompleted:
            typeof updatePayload.onboardingSetupCompleted === 'boolean'
              ? updatePayload.onboardingSetupCompleted
              : undefined,
        });
        setWorkspace((prev) =>
          prev
            ? {
                ...prev,
                ...(updatePayload as Partial<Workspace>),
                updatedAt: new Date(),
              }
            : prev
        );
      }

      if (!user || !wsId) {
        if (updatePayload.dashboardLayout && typeof window !== 'undefined') {
          writeStorageKey(
            'session',
            DEMO_DASHBOARD_LAYOUT_KEY,
            JSON.stringify(updatePayload.dashboardLayout)
          );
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
      const prevWs = latestCrmStateRef.current.workspace;
      const nextWs: Workspace = prevWs
        ? {
            ...prevWs,
            ...(updatePayload as Partial<Workspace>),
            updatedAt: new Date(),
          }
        : workspace;
      latestCrmStateRef.current = { ...latestCrmStateRef.current, workspace: nextWs };
      setWorkspace(nextWs);

      // Customer business configurations & preferences are strictly persisted to IndexedDB + BYOS
      if (user && !isDemoMode) {
        const nextSnap = buildSnapshotFromState({ workspace: nextWs });
        await enqueueByosOperation({
          entityType: 'workspace',
          operation: 'update',
          recordId: wsId,
          payload: updatePayload,
          snapshotOverride: nextSnap,
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, workspace: prevWs };
            setWorkspace(prevWs);
          },
        });
      }

      // Only minimal SaaS metadata fields are permitted in Firestore under Zero-Trust BYOS.
      const firestoreAllowedPatch: Record<string, unknown> = {};
      if (typeof updatePayload.name === 'string' && updatePayload.name !== workspace.name) {
        firestoreAllowedPatch.name = updatePayload.name;
      }
      if (
        typeof updatePayload.storageProvider === 'string' &&
        updatePayload.storageProvider !== workspace.storageProvider
      ) {
        firestoreAllowedPatch.storageProvider = updatePayload.storageProvider;
      }

      if (Object.keys(firestoreAllowedPatch).length > 0) {
        await runOfflineSafeFirestoreWrite({
          entityType: 'workspace',
          operation: 'update',
          recordId: wsId,
          path,
          opType: OperationType.UPDATE,
          execute: () =>
            updateDoc(doc(db, 'workspaces', wsId), {
              ...firestoreAllowedPatch,
              updatedAt: serverTimestamp(),
            }),
        });
      }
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
        patch.customFields !== undefined ||
        patch.aiEnabled !== undefined
      ) {
        void recordAuditLog({
          action: 'SETTINGS_UPDATED',
          entityType: 'settings',
          entityId: wsId,
          entityName: effectiveName,
          metadata: { changedKeys: Object.keys(patch).join(', ') },
        });
      }
    },
    [user, isDemoMode, activeWorkspaceId, workspace, activeStorageProvider, accessContext, effectivePermissions, assertActivePaidPlan, recordAuditLog, runOfflineSafeFirestoreWrite, enqueueByosOperation, buildSnapshotFromState]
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
      if (!canPerformPermission('create_companies')) {
        throw new CustomRolePermissionError('create_companies');
      }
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
      const now = new Date();
      const prevCompanies = latestCrmStateRef.current.companies;
      const nextCompanies = [...prevCompanies, { id, ...payload, createdAt: now, updatedAt: now }].sort(
        (a, b) => a.name.localeCompare(b.name)
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCompanies };
      setCompanies(nextCompanies);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'company',
          operation: 'create',
          recordId: id,
          payload,
          snapshotOverride: buildSnapshotFromState({ companies: nextCompanies }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: prevCompanies };
            setCompanies(prevCompanies);
          },
        });
      }
      return id;
    },
    [user, isDemoMode, ownerName, canPerformPermission, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const updateCompany = useCallback<CrmActions['updateCompany']>(
    async (id, patch, options) => {
      assertActivePaidPlan('update companies');
      const prevCompanies = latestCrmStateRef.current.companies;
      const existing = prevCompanies.find((c) => c.id === id);
      if (!existing) return;
      if (!canEditSharedRecord(accessContext, existing, workspace?.staffVisibilityMode)) {
        throw new Error('You have view-only access to this company.');
      }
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
      const nextCompanies = prevCompanies.map((c) =>
        c.id === id ? { ...c, ...updatedFields, updatedAt: new Date() } : c
      );
      const prevContacts = latestCrmStateRef.current.contacts;
      const now = new Date();
      const linkedIds = prevContacts
        .filter((c) => !c.deletedAt && c.companyId === id)
        .map((c) => c.id);
      const nextContacts = linkedIds.length > 0
        ? applyDeterministicLeadScores({
            targetContactIds: linkedIds,
            contacts: prevContacts,
            companies: nextCompanies,
            deals: latestCrmStateRef.current.deals,
            activities: latestCrmStateRef.current.activities,
            now,
          })
        : prevContacts;
      const baseSnap = options?.baseSnapshot
        ? stripDatesToJsonPayload(options.baseSnapshot)
        : stripDatesToJsonPayload(existing as unknown as Record<string, unknown>);
      const cleanUpdatePayload = stripDatesToJsonPayload(updatedFields as Record<string, unknown>);
      const changedFields = computeChangedFields(baseSnap, {
        ...baseSnap,
        ...cleanUpdatePayload,
      });
      const meaningfulCompanyChanges = changedFields.filter((f) => f !== 'updatedAt');
      if (meaningfulCompanyChanges.length === 0) {
        return;
      }
      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        companies: nextCompanies,
        contacts: nextContacts,
      };
      setCompanies(nextCompanies);
      if (nextContacts !== prevContacts) setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'company',
          operation: 'update',
          recordId: id,
          payload: cleanUpdatePayload,
          baseSnapshot: baseSnap,
          ...(typeof options?.baseRevision === 'number'
            ? { baseRevision: options.baseRevision }
            : {}),
          ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
          changedFields,
          snapshotOverride: buildSnapshotFromState({
            companies: nextCompanies,
            ...(nextContacts !== prevContacts ? { contacts: nextContacts } : {}),
          }),
          rollback: () => {
            latestCrmStateRef.current = {
              ...latestCrmStateRef.current,
              companies: prevCompanies,
              contacts: prevContacts,
            };
            setCompanies(prevCompanies);
            if (nextContacts !== prevContacts) setContacts(prevContacts);
          },
        });
      }
    },
    [user, isDemoMode, accessContext, workspace?.staffVisibilityMode, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const deleteCompany = useCallback<CrmActions['deleteCompany']>(
    async (id) => {
      assertActivePaidPlan('delete companies');
      const prevCompanies = latestCrmStateRef.current.companies;
      const target = prevCompanies.find((c) => c.id === id);
      if (!target || target.deletedAt) return;
      if (!canDeleteSharedRecord(accessContext, target, workspace?.staffVisibilityMode)) {
        throw new Error('Only the owner or a Company Admin can delete this company.');
      }
      const companyName = target.name || id;
      const deletedAt = new Date().toISOString();

      const nextCompanies = prevCompanies.map((c) =>
        c.id === id ? { ...c, deletedAt, updatedAt: new Date() } : c
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCompanies };
      setCompanies(nextCompanies);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'company',
          operation: 'update',
          recordId: id,
          payload: { deletedAt, updatedAt: deletedAt },
          snapshotOverride: buildSnapshotFromState({ companies: nextCompanies }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: prevCompanies };
            setCompanies(prevCompanies);
          },
        });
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
    [user, isDemoMode, assertActivePaidPlan, recordAuditLog, enqueueByosOperation, buildSnapshotFromState]
  );

  const createActivity = useCallback<CrmActions['createActivity']>(
    async (input) => {
      assertActivePaidPlan('create activities');
      const prevActivities = latestCrmStateRef.current.activities;
      const reqId =
        typeof input.clientRequestId === 'string' && input.clientRequestId.trim()
          ? input.clientRequestId.trim().slice(0, 128)
          : undefined;
      if (reqId) {
        const dup = prevActivities.find((a) => a.clientRequestId === reqId && !a.deletedAt);
        if (dup) return dup.id;
      }
      const meetingLinkCheck = sanitizeMeetingUrl(input.meetingLink);
      if (!meetingLinkCheck.valid) {
        throw new Error(meetingLinkCheck.reason || 'Enter a valid meeting URL.');
      }
      const safeMeetingTime =
        typeof input.meetingTime === 'string' && /^\d{2}:\d{2}$/.test(input.meetingTime.trim())
          ? input.meetingTime.trim()
          : undefined;
      const callerUid = user?.uid || 'local';
      const canAssignOther = isDemoMode || canManageTeam(accessContext);
      const requestedOwnerId =
        typeof input.assigneeOwnerId === 'string' && input.assigneeOwnerId.trim()
          ? clampString(input.assigneeOwnerId.trim(), 128)
          : '';
      const requestedOwnerName =
        typeof input.assigneeOwnerName === 'string' && input.assigneeOwnerName.trim()
          ? clampString(input.assigneeOwnerName.trim(), FIELD_LIMITS.companyName)
          : '';
      const effectiveOwnerId =
        requestedOwnerId && (canAssignOther || requestedOwnerId === callerUid)
          ? requestedOwnerId
          : callerUid;
      const effectiveOwnerName =
        requestedOwnerId && requestedOwnerId !== callerUid && canAssignOther && requestedOwnerName
          ? requestedOwnerName
          : effectiveOwnerId === callerUid && requestedOwnerName && canAssignOther
            ? requestedOwnerName
            : ownerName;
      const id = generateRecordId('act');
      const payload = {
        ownerId: effectiveOwnerId,
        ownerName: effectiveOwnerName,
        type: input.type,
        subject: clampString(input.subject, FIELD_LIMITS.subject) || 'Follow-up activity',
        body: clampString(input.body, FIELD_LIMITS.activityBody),
        status: input.status,
        priority: input.priority,
        dueDate: clampString(input.dueDate || todayISO(), 20),
        ...(safeMeetingTime ? { meetingTime: safeMeetingTime } : {}),
        ...(meetingLinkCheck.normalizedUrl ? { meetingLink: meetingLinkCheck.normalizedUrl } : {}),
        ...(reqId ? { clientRequestId: reqId } : {}),
        outcome: clampString(input.outcome, FIELD_LIMITS.outcome),
        contactId: clampString(input.contactId, 128),
        contactName: clampString(input.contactName, FIELD_LIMITS.companyName),
        companyId: clampString(input.companyId, 128),
        companyName: clampString(input.companyName, FIELD_LIMITS.companyName),
        dealId: clampString(input.dealId, 128),
        dealTitle: clampString(input.dealTitle, FIELD_LIMITS.title),
      };
      const now = new Date();
      const nextActivities = [{ id, ...payload, createdAt: now, updatedAt: now }, ...prevActivities].sort(
        (a, b) => a.dueDate.localeCompare(b.dueDate)
      );
      const prevContacts = latestCrmStateRef.current.contacts;
      const nextContacts = payload.contactId
        ? applyDeterministicLeadScores({
            targetContactIds: [payload.contactId],
            contacts: prevContacts,
            companies: latestCrmStateRef.current.companies,
            deals: latestCrmStateRef.current.deals,
            activities: nextActivities,
            now,
          })
        : prevContacts;
      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        activities: nextActivities,
        contacts: nextContacts,
      };
      setActivities(nextActivities);
      if (nextContacts !== prevContacts) setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'activity',
          operation: 'create',
          recordId: id,
          payload,
          snapshotOverride: buildSnapshotFromState({
            activities: nextActivities,
            ...(nextContacts !== prevContacts ? { contacts: nextContacts } : {}),
          }),
          rollback: () => {
            latestCrmStateRef.current = {
              ...latestCrmStateRef.current,
              activities: prevActivities,
              contacts: prevContacts,
            };
            setActivities(prevActivities);
            if (nextContacts !== prevContacts) setContacts(prevContacts);
          },
        });
      }
      return id;
    },
    [user, isDemoMode, ownerName, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const updateContact = useCallback<CrmActions['updateContact']>(
    async (id, patch, options) => {
      assertActivePaidPlan('update contacts');
      const prevContacts = latestCrmStateRef.current.contacts;
      const existing = prevContacts.find((c) => c.id === id);
      if (!existing) return;
      if (!canEditSharedRecord(accessContext, existing, workspace?.staffVisibilityMode)) {
        throw new Error('You have view-only access to this contact.');
      }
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
      const now = new Date();
      const mergedContact: Contact = { ...existing, ...updatedFields, updatedAt: now };
      const breakdown = calculateLeadScore({
        contact: mergedContact,
        companies: latestCrmStateRef.current.companies,
        deals: latestCrmStateRef.current.deals,
        activities: latestCrmStateRef.current.activities,
        now,
      });
      const scoredContact: Contact = {
        ...mergedContact,
        leadScore: breakdown.totalScore,
        leadScoreBreakdown: breakdown,
      };
      const baseSnap = options?.baseSnapshot
        ? stripDatesToJsonPayload(options.baseSnapshot)
        : stripDatesToJsonPayload(existing as unknown as Record<string, unknown>);
      const updatePayload = stripDatesToJsonPayload({
        ...updatedFields,
        leadScore: breakdown.totalScore,
        leadScoreBreakdown: breakdown,
      } as Record<string, unknown>);
      // Diff against the merged full record so untouched keys like id/ownerId/ownerName
      // are never falsely reported in changedFields.
      const changedFields = computeChangedFields(baseSnap, {
        ...baseSnap,
        ...updatePayload,
      });
      // Ignore pure derived-timestamp churn (updatedAt / leadScoreBreakdown.evaluatedAtIso)
      // so unchanged saves and repeated same-day lastContactedAt touches do not trigger redundant writes.
      const meaningfulContactChanges = changedFields.filter(
        (f) => f !== 'updatedAt' && f !== 'leadScoreBreakdown'
      );
      if (meaningfulContactChanges.length === 0) {
        return;
      }
      const nextContacts = prevContacts.map((c) => (c.id === id ? scoredContact : c));
      latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
      setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'contact',
          operation: 'update',
          recordId: id,
          payload: updatePayload,
          baseSnapshot: baseSnap,
          ...(typeof options?.baseRevision === 'number'
            ? { baseRevision: options.baseRevision }
            : {}),
          ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
          changedFields,
          snapshotOverride: buildSnapshotFromState({ contacts: nextContacts }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: prevContacts };
            setContacts(prevContacts);
          },
        });
      }
    },
    [user, isDemoMode, accessContext, workspace?.staffVisibilityMode, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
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
      const now = new Date();
      const prevQuotes = latestCrmStateRef.current.quotes;
      const nextQuotes = [{ id, ...payload, createdAt: now, updatedAt: now }, ...prevQuotes];
      latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: nextQuotes };
      setQuotes(nextQuotes);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'quote',
          operation: 'create',
          recordId: id,
          payload,
          snapshotOverride: buildSnapshotFromState({ quotes: nextQuotes }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: prevQuotes };
            setQuotes(prevQuotes);
          },
        });
      }
      return id;
    },
    [user, isDemoMode, ownerName, workspace?.baseCurrency, workspace?.currency, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const createContact = useCallback<CrmActions['createContact']>(
    async (input) => {
      assertActivePaidPlan('create contacts');
      const stageLower = (input.lifecycleStage || '').trim().toLowerCase();
      const requiredPerm: CustomRolePermissionKey =
        stageLower === '' || stageLower === 'lead' ? 'create_leads' : 'create_contacts';
      if (!canPerformPermission(requiredPerm)) {
        throw new CustomRolePermissionError(requiredPerm);
      }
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
      const now = new Date();
      const draftContact: Contact = { id, ...payload, createdAt: now, updatedAt: now };
      const breakdown = calculateLeadScore({
        contact: draftContact,
        companies: latestCrmStateRef.current.companies,
        deals: latestCrmStateRef.current.deals,
        activities: latestCrmStateRef.current.activities,
        now,
      });
      const createdContact: Contact = {
        ...draftContact,
        leadScore: breakdown.totalScore,
        leadScoreBreakdown: breakdown,
      };
      const prevContacts = latestCrmStateRef.current.contacts;
      const nextContacts = [createdContact, ...prevContacts];
      latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
      setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'contact',
          operation: 'create',
          recordId: id,
          payload: { ...payload, leadScore: breakdown.totalScore, leadScoreBreakdown: breakdown },
          snapshotOverride: buildSnapshotFromState({ contacts: nextContacts }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: prevContacts };
            setContacts(prevContacts);
          },
        });
      }
      return id;
    },
    [user, isDemoMode, ownerName, canPerformPermission, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const recalculateContactLeadScore = useCallback<CrmActions['recalculateContactLeadScore']>(
    async (contactId) => {
      assertActivePaidPlan('recalculate lead score');
      const prevContacts = latestCrmStateRef.current.contacts;
      const target = prevContacts.find((c) => c.id === contactId && !c.deletedAt);
      if (!target) return;
      const now = new Date();
      const nextContacts = applyDeterministicLeadScores({
        targetContactIds: [contactId],
        contacts: prevContacts,
        companies: latestCrmStateRef.current.companies,
        deals: latestCrmStateRef.current.deals,
        activities: latestCrmStateRef.current.activities,
        now,
      });
      const updated = nextContacts.find((c) => c.id === contactId);
      if (!updated) return;
      const stripEvalTs = (b: Contact['leadScoreBreakdown']) => {
        if (!b) return null;
        const { evaluatedAtIso: _ignored, ...rest } = b;
        return rest;
      };
      const scoreUnchanged =
        updated.leadScore === target.leadScore &&
        JSON.stringify(stripEvalTs(updated.leadScoreBreakdown)) ===
          JSON.stringify(stripEvalTs(target.leadScoreBreakdown));
      if (scoreUnchanged) {
        return;
      }
      latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
      setContacts(nextContacts);
      if (user && !isDemoMode) {
        const baseSnap = stripDatesToJsonPayload(target as unknown as Record<string, unknown>);
        const scorePayload = stripDatesToJsonPayload({
          leadScore: updated.leadScore,
          leadScoreBreakdown: updated.leadScoreBreakdown,
        } as Record<string, unknown>);
        const changedFields = computeChangedFields(baseSnap, {
          ...baseSnap,
          ...scorePayload,
        });
        await enqueueByosOperation({
          entityType: 'contact',
          operation: 'update',
          recordId: contactId,
          payload: scorePayload,
          baseSnapshot: baseSnap,
          changedFields,
          snapshotOverride: buildSnapshotFromState({ contacts: nextContacts }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: prevContacts };
            setContacts(prevContacts);
          },
        });
      }
    },
    [user, isDemoMode, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const deleteContact = useCallback<CrmActions['deleteContact']>(
    async (id) => {
      assertActivePaidPlan('delete contacts');
      const prevContacts = latestCrmStateRef.current.contacts;
      const target = prevContacts.find((c) => c.id === id);
      if (!target || target.deletedAt) return;
      if (!canDeleteSharedRecord(accessContext, target, workspace?.staffVisibilityMode)) {
        throw new Error('Only the owner or a Company Admin can delete this contact.');
      }
      const fullName = `${target.firstName} ${target.lastName}`.trim() || id;
      const deletedAt = new Date().toISOString();

      const nextContacts = prevContacts.map((c) =>
        c.id === id ? { ...c, deletedAt, updatedAt: new Date() } : c
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
      setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'contact',
          operation: 'update',
          recordId: id,
          payload: { deletedAt, updatedAt: deletedAt },
          snapshotOverride: buildSnapshotFromState({ contacts: nextContacts }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: prevContacts };
            setContacts(prevContacts);
          },
        });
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
    [user, isDemoMode, assertActivePaidPlan, recordAuditLog, enqueueByosOperation, buildSnapshotFromState]
  );

  const importContactsBulk = useCallback<CrmActions['importContactsBulk']>(
    async (rows) => {
      assertActivePaidPlan('import contacts');
      if (rows.length === 0) return 0;
      const hasLeadRows = rows.some((r) => {
        const s = (r.lifecycleStage || '').trim().toLowerCase();
        return s === '' || s === 'lead';
      });
      const hasContactRows = rows.some((r) => {
        const s = (r.lifecycleStage || '').trim().toLowerCase();
        return s !== '' && s !== 'lead';
      });
      if (hasLeadRows && !canPerformPermission('create_leads')) {
        throw new CustomRolePermissionError('create_leads');
      }
      if (hasContactRows && !canPerformPermission('create_contacts')) {
        throw new CustomRolePermissionError('create_contacts');
      }
      const sliced = rows.slice(0, 1000);
      const now = new Date();
      const prepared = sliced.map((row) => {
        const id = generateRecordId('cnt');
        const tags = (row.tags || [])
          .map((t) => clampString(t, FIELD_LIMITS.tag))
          .filter(Boolean)
          .slice(0, FIELD_LIMITS.maxTags);
        const fields = {
          ownerId: user?.uid || 'local',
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
        };
        return { id, fields };
      });
      const created: Contact[] = prepared.map(({ id, fields }) => {
        const draft: Contact = { id, ...fields, createdAt: now, updatedAt: now };
        const breakdown = calculateLeadScore({
          contact: draft,
          companies: latestCrmStateRef.current.companies,
          deals: latestCrmStateRef.current.deals,
          activities: latestCrmStateRef.current.activities,
          now,
        });
        return {
          ...draft,
          leadScore: breakdown.totalScore,
          leadScoreBreakdown: breakdown,
        };
      });
      const prevContacts = latestCrmStateRef.current.contacts;
      let confirmedCreated: Contact[] = created;
      if (user && !isDemoMode) {
        const importActionId = createLogicalActionId('imp_ct');
        const batchInputs: DirectCommitInput[] = created.map((rec, idx) => ({
          entityType: 'contact',
          operation: 'create',
          recordId: rec.id,
          payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
          idempotencyKey: buildDeterministicIdempotencyKey([
            'import_contact',
            workspaceKey,
            importActionId,
            rec.email.toLowerCase(),
            rec.firstName.toLowerCase(),
            rec.lastName.toLowerCase(),
            String(idx),
          ]),
        }));
        const batchRes = await commitDirectBatchOperations(batchInputs);
        confirmedCreated = created.filter((rec) =>
          batchRes.confirmedKeys.has(recordRevisionKey('contacts', rec.id))
        );
        if (confirmedCreated.length > 0) {
          const nextContacts = [...confirmedCreated, ...prevContacts];
          latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
          setContacts(nextContacts);
        }
        if (!batchRes.allConfirmed) {
          throw new Error(
            batchRes.error ||
              `Imported ${confirmedCreated.length} of ${created.length} contacts. ${
                created.length - confirmedCreated.length
              } record(s) were not confirmed by PostgreSQL.`
          );
        }
      } else {
        const nextContacts = [...created, ...prevContacts];
        latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
        setContacts(nextContacts);
      }
      const importedCount = confirmedCreated.length;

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
    [
      user,
      isDemoMode,
      workspaceKey,
      ownerName,
      canPerformPermission,
      assertActivePaidPlan,
      recordAuditLog,
      commitDirectBatchOperations,
    ]
  );

  const importContactsCsvBatch = useCallback<NonNullable<CrmActions['importContactsCsvBatch']>>(
    async (params) => {
      assertActivePaidPlan('import contacts');
      if (params.rows.length === 0) {
        return {
          ok: true,
          importId: params.importId,
          batchIndex: params.batchIndex,
          counts: {
            total: 0,
            imported: 0,
            duplicateSkipped: 0,
            validationRejected: 0,
            permissionDenied: 0,
            conflict: 0,
            databaseFailure: 0,
            pendingRetry: 0,
            companiesCreated: 0,
            companiesReused: 0,
          },
          companyPermissionDenied: false,
          companyMapping: {},
          results: [],
        };
      }

      // Online PostgreSQL-first bulk endpoint
      if (user && !isDemoMode && activeStorageProvider !== 'local-folder') {
        const wsId = activeWorkspaceId || workspaceKey;
        const idToken = await user.getIdToken();
        const resp = await fetchWithRetryAfter(
          `/api/workspaces/${encodeURIComponent(wsId)}/sync/imports/contacts`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify(params),
          },
          { maxRetries: 2, baseDelayMs: 600, maxDelayMs: 8000 }
        );
        const body = await resp.json().catch(() => null);
        if (!resp.ok || !body) {
          const msg =
            (body && typeof body.error === 'string' && body.error) ||
            `Import batch failed (HTTP ${resp.status}).`;
          const err = new Error(msg) as Error & { status?: number; retryable?: boolean };
          err.status = resp.status;
          err.retryable = resp.status === 429 || resp.status >= 500 || resp.status === 408;
          throw err;
        }

        // Guard against stale async completion if user switched workspaces during import
        if (activeWorkspaceIdRef.current && activeWorkspaceIdRef.current !== wsId) {
          return body;
        }

        // Merge server-confirmed companies & contacts immediately into local React state
        const rawCompanies: Array<{ recordId: string; currentRevision: number; data: Record<string, unknown> }> =
          Array.isArray(body.createdCompanies) ? body.createdCompanies : [];
        const rawContacts: Array<{ recordId: string; currentRevision: number; data: Record<string, unknown> }> =
          Array.isArray(body.importedContacts) ? body.importedContacts : [];

        // CRITICAL: register server-assigned revisions so subsequent edits send the real baseRevision
        // instead of 0 (which would cause false same_field conflicts on CSV-imported records).
        if (
          syncControllerRef.current &&
          syncControllerRef.current.getWorkspaceId() === wsId &&
          (rawCompanies.length > 0 || rawContacts.length > 0)
        ) {
          syncControllerRef.current.registerConfirmedRecords([
            ...rawCompanies.map((r) => ({
              module: 'companies',
              recordId: r.recordId,
              currentRevision: r.currentRevision,
              data: r.data,
            })),
            ...rawContacts.map((r) => ({
              module: 'contacts',
              recordId: r.recordId,
              currentRevision: r.currentRevision,
              data: r.data,
            })),
          ]);
        }

        if (rawCompanies.length > 0) {
          const existingIds = new Set(latestCrmStateRef.current.companies.map((c) => c.id));
          const addedCompanies: Company[] = rawCompanies
            .filter((r) => r?.recordId && !existingIds.has(r.recordId))
            .map((r) => {
              const d = r.data || {};
              return {
                ...(d as unknown as Company),
                id: r.recordId,
                createdAt: d.createdAt ? new Date(String(d.createdAt)) : new Date(),
                updatedAt: d.updatedAt ? new Date(String(d.updatedAt)) : new Date(),
              };
            });
          if (addedCompanies.length > 0) {
            const nextCompanies = [...addedCompanies, ...latestCrmStateRef.current.companies].sort(
              (a, b) => a.name.localeCompare(b.name)
            );
            latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCompanies };
            setCompanies(nextCompanies);
          }
        }

        if (rawContacts.length > 0) {
          const existingIds = new Set(latestCrmStateRef.current.contacts.map((c) => c.id));
          const addedContacts: Contact[] = rawContacts
            .filter((r) => r?.recordId && !existingIds.has(r.recordId))
            .map((r) => {
              const d = r.data || {};
              return {
                ...(d as unknown as Contact),
                id: r.recordId,
                createdAt: d.createdAt ? new Date(String(d.createdAt)) : new Date(),
                updatedAt: d.updatedAt ? new Date(String(d.updatedAt)) : new Date(),
              };
            });
          if (addedContacts.length > 0) {
            const nextContacts = [...addedContacts, ...latestCrmStateRef.current.contacts];
            latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
            setContacts(nextContacts);
          }
        }

        return body;
      }

      // Demo / single-device local-folder bulk path (no sequential per-company calls)
      const now = new Date();
      const normalizeCo = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
      const companyIdByNorm = new Map<string, string>();
      for (const c of latestCrmStateRef.current.companies) {
        companyIdByNorm.set(normalizeCo(c.name), c.id);
      }
      const newCompanies: Company[] = [];
      if (params.autoCreateCompanies) {
        for (const r of params.rows) {
          const cleanName = r.companyName.trim().replace(/\s+/g, ' ');
          const norm = normalizeCo(cleanName);
          if (!norm || companyIdByNorm.has(norm)) continue;
          const id = generateRecordId('cmp');
          companyIdByNorm.set(norm, id);
          newCompanies.push({
            id,
            ownerId: user?.uid || 'local',
            ownerName,
            name: cleanName,
            domain: '',
            industry: 'General',
            size: '1-10',
            annualRevenue: 0,
            phone: r.phone || '',
            city: '',
            country: '',
            accountType: 'Prospect',
            notes: 'Auto-created from CSV contact import.',
            customValues: {},
            createdAt: now,
            updatedAt: now,
          });
        }
        if (newCompanies.length > 0) {
          const nextCo = [...newCompanies, ...latestCrmStateRef.current.companies].sort((a, b) =>
            a.name.localeCompare(b.name)
          );
          latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCo };
          setCompanies(nextCo);
        }
      }

      const existingEmails = new Set(
        latestCrmStateRef.current.contacts
          .map((c) => c.email.trim().toLowerCase())
          .filter((e) => e && e !== 'lead@example.com')
      );
      const addedContacts: Contact[] = [];
      const rowResults: Array<{
        rowNumber: number;
        idempotencyKey: string;
        outcome: 'imported' | 'duplicate_skipped';
        recordId?: string;
        companyId?: string;
        companyName?: string;
      }> = [];
      let duplicateSkipped = 0;

      for (const r of params.rows) {
        const emailNorm = r.email.trim().toLowerCase();
        if (params.skipExistingDuplicates && emailNorm && emailNorm !== 'lead@example.com' && existingEmails.has(emailNorm)) {
          duplicateSkipped += 1;
          rowResults.push({
            rowNumber: r.rowNumber,
            idempotencyKey: r.idempotencyKey,
            outcome: 'duplicate_skipped',
          });
          continue;
        }
        if (emailNorm && emailNorm !== 'lead@example.com') existingEmails.add(emailNorm);
        const cleanCo = r.companyName.trim().replace(/\s+/g, ' ');
        const coId = cleanCo ? companyIdByNorm.get(normalizeCo(cleanCo)) || '' : '';
        const id = generateRecordId('cnt');
        addedContacts.push({
          id,
          ownerId: user?.uid || 'local',
          ownerName,
          firstName: r.firstName || 'Imported',
          lastName: r.lastName || 'Lead',
          email: emailNorm || 'lead@example.com',
          phone: r.phone || '',
          jobTitle: r.jobTitle || '',
          companyId: coId,
          companyName: cleanCo,
          lifecycleStage: r.lifecycleStage,
          leadStatus: (r.leadStatus as Contact['leadStatus']) || 'New',
          leadScore: typeof r.leadScore === 'number' ? Math.round(r.leadScore) : 35,
          source: (r.source as Contact['source']) || 'Inbound Form',
          tags: r.tags || ['CSV Import'],
          notes: r.notes || '',
          lastContactedAt: r.lastContactedAt || todayISO(),
          customValues: r.customValues || {},
          createdAt: now,
          updatedAt: now,
        });
        rowResults.push({
          rowNumber: r.rowNumber,
          idempotencyKey: r.idempotencyKey,
          outcome: 'imported',
          recordId: id,
          companyId: coId || undefined,
          companyName: cleanCo || undefined,
        });
      }

      if (addedContacts.length > 0) {
        const nextContacts = [...addedContacts, ...latestCrmStateRef.current.contacts];
        latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
        setContacts(nextContacts);
      }
      const companyMapping: Record<string, string> = {};
      for (const [k, v] of companyIdByNorm.entries()) companyMapping[k] = v;

      return {
        ok: true,
        importId: params.importId,
        batchIndex: params.batchIndex,
        counts: {
          total: params.rows.length,
          imported: addedContacts.length,
          duplicateSkipped,
          validationRejected: 0,
          permissionDenied: 0,
          conflict: 0,
          databaseFailure: 0,
          pendingRetry: 0,
          companiesCreated: newCompanies.length,
          companiesReused: Math.max(0, companyIdByNorm.size - newCompanies.length),
        },
        companyPermissionDenied: false,
        companyMapping,
        results: rowResults,
      };
    },
    [
      assertActivePaidPlan,
      user,
      isDemoMode,
      activeStorageProvider,
      activeWorkspaceId,
      workspaceKey,
      ownerName,
    ]
  );

  const importCompaniesBulk = useCallback<CrmActions['importCompaniesBulk']>(
    async (rows) => {
      assertActivePaidPlan('import companies');
      if (!canPerformPermission('create_companies')) {
        throw new CustomRolePermissionError('create_companies');
      }
      if (rows.length === 0) return 0;
      const sliced = rows.slice(0, 1000);
      const now = new Date();
      const prepared = sliced.map((row) => {
        const id = generateRecordId('cmp');
        const fields = {
          ownerId: user?.uid || 'local',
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
        };
        return { id, fields };
      });
      const created: Company[] = prepared.map(({ id, fields }) => ({
        id,
        ...fields,
        createdAt: now,
        updatedAt: now,
      }));
      const prevCompanies = latestCrmStateRef.current.companies;
      let confirmedCreated: Company[] = created;
      if (user && !isDemoMode) {
        const importActionId = createLogicalActionId('imp_co');
        const batchInputs: DirectCommitInput[] = created.map((rec, idx) => ({
          entityType: 'company',
          operation: 'create',
          recordId: rec.id,
          payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
          idempotencyKey: buildDeterministicIdempotencyKey([
            'import_company',
            workspaceKey,
            importActionId,
            rec.name.toLowerCase(),
            (rec.domain || '').toLowerCase(),
            String(idx),
          ]),
        }));
        const batchRes = await commitDirectBatchOperations(batchInputs);
        confirmedCreated = created.filter((rec) =>
          batchRes.confirmedKeys.has(recordRevisionKey('companies', rec.id))
        );
        if (confirmedCreated.length > 0) {
          const nextCompanies = [...confirmedCreated, ...prevCompanies].sort((a, b) =>
            a.name.localeCompare(b.name)
          );
          latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCompanies };
          setCompanies(nextCompanies);
        }
        if (!batchRes.allConfirmed) {
          throw new Error(
            batchRes.error ||
              `Imported ${confirmedCreated.length} of ${created.length} companies. ${
                created.length - confirmedCreated.length
              } record(s) were not confirmed by PostgreSQL.`
          );
        }
      } else {
        const nextCompanies = [...created, ...prevCompanies].sort((a, b) =>
          a.name.localeCompare(b.name)
        );
        latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCompanies };
        setCompanies(nextCompanies);
      }
      const importedCount = confirmedCreated.length;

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
    [
      user,
      isDemoMode,
      workspaceKey,
      ownerName,
      canPerformPermission,
      assertActivePaidPlan,
      recordAuditLog,
      commitDirectBatchOperations,
    ]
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
      if (!canPerformPermission('manage_deals')) {
        throw new CustomRolePermissionError('manage_deals');
      }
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
      const now = new Date();
      const prevDeals = latestCrmStateRef.current.deals;
      const nextDeals = [{ id, ...payload, createdAt: now, updatedAt: now }, ...prevDeals];
      const prevContacts = latestCrmStateRef.current.contacts;
      const nextContacts = payload.contactId
        ? applyDeterministicLeadScores({
            targetContactIds: [payload.contactId],
            contacts: prevContacts,
            companies: latestCrmStateRef.current.companies,
            deals: nextDeals,
            activities: latestCrmStateRef.current.activities,
            now,
          })
        : prevContacts;
      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        deals: nextDeals,
        contacts: nextContacts,
      };
      setDeals(nextDeals);
      if (nextContacts !== prevContacts) setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'deal',
          operation: 'create',
          recordId: id,
          payload,
          snapshotOverride: buildSnapshotFromState({
            deals: nextDeals,
            ...(nextContacts !== prevContacts ? { contacts: nextContacts } : {}),
          }),
          rollback: () => {
            latestCrmStateRef.current = {
              ...latestCrmStateRef.current,
              deals: prevDeals,
              contacts: prevContacts,
            };
            setDeals(prevDeals);
            if (nextContacts !== prevContacts) setContacts(prevContacts);
          },
        });
      }
      return id;
    },
    [
      user,
      isDemoMode,
      ownerName,
      pipelines,
      getPipelineStages,
      workspace?.baseCurrency,
      workspace?.currency,
      canPerformPermission,
      assertActivePaidPlan,
      enqueueByosOperation,
      buildSnapshotFromState,
    ]
  );

  const updateDeal = useCallback<CrmActions['updateDeal']>(
    async (id, patch, options) => {
      assertActivePaidPlan('update deals');
      if (!canPerformPermission('manage_deals')) {
        throw new CustomRolePermissionError('manage_deals');
      }
      const prevDeals = latestCrmStateRef.current.deals;
      const existing = prevDeals.find((d) => d.id === id);
      if (
        !existing ||
        existing.status !== 'Open' ||
        !canAccessAssignedRecord(accessContext, existing.ownerId, workspace?.staffVisibilityMode, existing.sharedWithUids)
      ) {
        return;
      }
      if (!canEditSharedRecord(accessContext, existing, workspace?.staffVisibilityMode)) {
        throw new Error('You have view-only access to this deal.');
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
        if (patch.currencyCode !== undefined || patch.exchangeRateSnapshot !== undefined) {
          nextFx = null;
        } else {
          nextFx = existingFx;
        }
      } else if (patch.exchangeRateSnapshot !== undefined && patchFx) {
        nextFx = patchFx;
      } else if (patch.currencyCode === undefined || nextCurrency === existingCurrency) {
        nextFx = existingFx;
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
      const nowIso = new Date().toISOString();
      const closingNow = isClosedDealStatus(nextStatus);
      const existingHistory = Array.isArray(existing.outcomeHistory) ? existing.outcomeHistory : [];
      const nextHistory = closingNow
        ? [
            ...existingHistory,
            {
              id: `evt_closed_${id.slice(-8)}_${Date.now()}`,
              action: 'closed' as const,
              outcome: nextStatus,
              stage: nextStage,
              previousOpenStage: existing.stage,
              actorUid: user?.uid || 'local',
              actorName: ownerName,
              timestamp: nowIso,
              ...(updatedFields.lostReason ? { note: String(updatedFields.lostReason) } : {}),
            },
          ]
        : existingHistory;
      updatedFields.lastOpenStage = closingNow ? existing.stage : nextStage;
      if (closingNow) {
        updatedFields.closedAt = nowIso;
        updatedFields.closedByUid = user?.uid || 'local';
        updatedFields.closedByName = ownerName;
        updatedFields.outcomeHistory = nextHistory;
      }
      const nextDeals = prevDeals.map((d) =>
        d.id === id
          ? {
              ...d,
              ...(updatedFields as Partial<Deal>),
              exchangeRateSnapshot: nextFx || undefined,
              outcomeHistory: nextHistory,
              updatedAt: new Date(),
            }
          : d
      );
      const prevContacts = latestCrmStateRef.current.contacts;
      const affectedIds = [existing.contactId, String(updatedFields.contactId || '')].filter(Boolean);
      const nextContacts =
        affectedIds.length > 0
          ? applyDeterministicLeadScores({
              targetContactIds: affectedIds,
              contacts: prevContacts,
              companies: latestCrmStateRef.current.companies,
              deals: nextDeals,
              activities: latestCrmStateRef.current.activities,
            })
          : prevContacts;
      const baseSnap = options?.baseSnapshot
        ? stripDatesToJsonPayload(options.baseSnapshot)
        : stripDatesToJsonPayload(existing as unknown as Record<string, unknown>);
      const cleanUpdatePayload = stripDatesToJsonPayload(updatedFields);
      const changedFields = computeChangedFields(baseSnap, {
        ...baseSnap,
        ...cleanUpdatePayload,
      });
      const meaningfulDealChanges = changedFields.filter((f) => f !== 'updatedAt');
      if (!closingNow && meaningfulDealChanges.length === 0) {
        return;
      }
      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        deals: nextDeals,
        contacts: nextContacts,
      };
      setDeals(nextDeals);
      if (nextContacts !== prevContacts) setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'deal',
          operation: 'update',
          recordId: id,
          payload: cleanUpdatePayload,
          baseSnapshot: baseSnap,
          ...(typeof options?.baseRevision === 'number'
            ? { baseRevision: options.baseRevision }
            : {}),
          ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
          changedFields,
          snapshotOverride: buildSnapshotFromState({
            deals: nextDeals,
            ...(nextContacts !== prevContacts ? { contacts: nextContacts } : {}),
          }),
          rollback: () => {
            latestCrmStateRef.current = {
              ...latestCrmStateRef.current,
              deals: prevDeals,
              contacts: prevContacts,
            };
            setDeals(prevDeals);
            if (nextContacts !== prevContacts) setContacts(prevContacts);
          },
        });
      }
    },
    [
      user,
      isDemoMode,
      getPipelineStages,
      accessContext,
      workspace?.staffVisibilityMode,
      workspace?.baseCurrency,
      workspace?.currency,
      assertActivePaidPlan,
      enqueueByosOperation,
      buildSnapshotFromState,
    ]
  );

  const moveDealStage = useCallback<CrmActions['moveDealStage']>(
    async (id, stage, lostReason = '') => {
      assertActivePaidPlan('move pipeline deals');
      if (!canPerformPermission('manage_deals')) {
        throw new CustomRolePermissionError('manage_deals');
      }
      const prevDeals = latestCrmStateRef.current.deals;
      const existing = prevDeals.find((d) => d.id === id);
      if (
        !existing ||
        existing.status !== 'Open' ||
        !canAccessAssignedRecord(accessContext, existing.ownerId, workspace?.staffVisibilityMode, existing.sharedWithUids)
      ) {
        return;
      }
      if (!canEditSharedRecord(accessContext, existing, workspace?.staffVisibilityMode)) {
        throw new Error('You have view-only access to this deal.');
      }
      const targetStages = getPipelineStages(existing.pipelineId);
      const safeStage = clampString(stage, 80) || existing.stage;
      const status = getStageStatus(safeStage, targetStages);
      const probability = getStageProbability(safeStage, targetStages);
      const nextReason = clampString(lostReason || existing.lostReason, FIELD_LIMITS.lostReason);
      const nowIso = new Date().toISOString();
      const closingNow = isClosedDealStatus(status);
      const existingHistory = Array.isArray(existing.outcomeHistory) ? existing.outcomeHistory : [];
      const nextHistory = closingNow
        ? [
            ...existingHistory,
            {
              id: `evt_closed_${id.slice(-8)}_${Date.now()}`,
              action: 'closed' as const,
              outcome: status,
              stage: safeStage,
              previousOpenStage: existing.stage,
              actorUid: user?.uid || 'local',
              actorName: ownerName,
              timestamp: nowIso,
              ...(nextReason ? { note: nextReason } : {}),
            },
          ]
        : existingHistory;
      const dealPatch: Partial<Deal> = {
        stage: safeStage,
        probability,
        status,
        lostReason: nextReason,
        lastOpenStage: closingNow ? existing.stage : safeStage,
        ...(closingNow
          ? {
              closedAt: nowIso,
              closedByUid: user?.uid || 'local',
              closedByName: ownerName,
              outcomeHistory: nextHistory,
            }
          : {}),
      };
      const nextDeals = prevDeals.map((d) =>
        d.id === id
          ? {
              ...d,
              ...dealPatch,
              updatedAt: new Date(),
            }
          : d
      );
      const prevContacts = latestCrmStateRef.current.contacts;
      const nextContacts = existing.contactId
        ? applyDeterministicLeadScores({
            targetContactIds: [existing.contactId],
            contacts: prevContacts,
            companies: latestCrmStateRef.current.companies,
            deals: nextDeals,
            activities: latestCrmStateRef.current.activities,
          })
        : prevContacts;
      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        deals: nextDeals,
        contacts: nextContacts,
      };
      setDeals(nextDeals);
      if (nextContacts !== prevContacts) setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'deal',
          operation: 'update',
          recordId: id,
          payload: dealPatch,
          snapshotOverride: buildSnapshotFromState({
            deals: nextDeals,
            ...(nextContacts !== prevContacts ? { contacts: nextContacts } : {}),
          }),
          rollback: () => {
            latestCrmStateRef.current = {
              ...latestCrmStateRef.current,
              deals: prevDeals,
              contacts: prevContacts,
            };
            setDeals(prevDeals);
            if (nextContacts !== prevContacts) setContacts(prevContacts);
          },
        });
      }
    },
    [
      user,
      isDemoMode,
      ownerName,
      getPipelineStages,
      accessContext,
      canPerformPermission,
      workspace?.staffVisibilityMode,
      assertActivePaidPlan,
      enqueueByosOperation,
      buildSnapshotFromState,
    ]
  );

  const reopenDeal = useCallback<CrmActions['reopenDeal']>(
    async (id) => {
      assertActivePaidPlan('reopen deals');
      if (!canPerformPermission('manage_deals')) {
        throw new CustomRolePermissionError('manage_deals');
      }
      const prevDeals = latestCrmStateRef.current.deals;
      const existing = prevDeals.find((d) => d.id === id);
      if (!existing) {
        throw new Error('Deal not found.');
      }
      if (existing.status === 'Open') {
        return;
      }
      const actorUid = user?.uid || 'local';
      const canReopen = canReopenDeal(
        {
          uid: actorUid,
          isCompanyAdmin: isDemoMode || accessContext.isCompanyAdmin,
        },
        existing
      );
      if (!canReopen) {
        throw new Error('Only the deal owner or a Company Admin can reopen this deal.');
      }
      const restored = resolveReopenStage(existing, workspace?.pipelines);
      if (!restored) {
        throw new Error('No open pipeline stage is available to restore this deal.');
      }
      const nowIso = new Date().toISOString();
      const pendingReopenEventId = `reopen_${id.slice(-8)}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const existingHistory = Array.isArray(existing.outcomeHistory) ? existing.outcomeHistory : [];
      const reopenEvent = {
        id: `evt_reopened_${id.slice(-8)}_${Date.now()}`,
        action: 'reopened' as const,
        outcome: 'Open' as const,
        stage: restored.stage,
        previousOpenStage: existing.lastOpenStage || restored.stage,
        actorUid,
        actorName: ownerName,
        timestamp: nowIso,
        clientEventId: pendingReopenEventId,
      };
      const nextDeals = prevDeals.map((d) =>
        d.id === id
          ? {
              ...d,
              stage: restored.stage,
              probability: restored.probability,
              status: 'Open' as const,
              lostReason: '',
              lastOpenStage: restored.stage,
              reopenedAt: nowIso,
              reopenedByUid: actorUid,
              reopenedByName: ownerName,
              outcomeHistory: [...existingHistory, reopenEvent],
              pendingReopenEventId,
              updatedAt: new Date(),
            }
          : d
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, deals: nextDeals };
      setDeals(nextDeals);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'deal',
          operation: 'update',
          recordId: id,
          payload: {
            stage: restored.stage,
            probability: restored.probability,
            status: 'Open',
            lostReason: '',
            pendingReopenEventId,
          },
          snapshotOverride: buildSnapshotFromState({ deals: nextDeals }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, deals: prevDeals };
            setDeals(prevDeals);
          },
        });
      }
      await createActivity({
        type: 'Note',
        subject: `Deal reopened from ${existing.status === 'Won' ? 'Closed Won' : 'Closed Lost'}`,
        body: `${ownerName} reopened "${existing.title}" and restored it to ${restored.stage}.`,
        status: 'Completed',
        priority: 'Medium',
        dueDate: todayISO(),
        outcome: `Restored to ${restored.stage}`,
        contactId: existing.contactId,
        contactName: existing.contactName,
        companyId: existing.companyId,
        companyName: existing.companyName,
        dealId: existing.id,
        dealTitle: existing.title,
      });
    },
    [
      user,
      isDemoMode,
      ownerName,
      accessContext.isCompanyAdmin,
      workspace?.pipelines,
      assertActivePaidPlan,
      enqueueByosOperation,
      buildSnapshotFromState,
      createActivity,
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
      if (!canPerformPermission('manage_deals')) {
        throw new CustomRolePermissionError('manage_deals');
      }
      const prevDeals = latestCrmStateRef.current.deals;
      const target = prevDeals.find((d) => d.id === id);
      if (!target || target.deletedAt) return;
      if (isClosedDealStatus(target.status)) {
        throw new Error('Closed deals are locked and cannot be deleted. Reopen the deal first.');
      }
      if (!canAccessAssignedRecord(accessContext, target.ownerId, workspace?.staffVisibilityMode, target.sharedWithUids)) {
        return;
      }
      if (!canDeleteSharedRecord(accessContext, target, workspace?.staffVisibilityMode)) {
        throw new Error('Only the owner or a Company Admin can delete this deal.');
      }
      const dealTitle = target.title || id;
      const deletedAt = new Date().toISOString();

      const nextDeals = prevDeals.map((d) =>
        d.id === id ? { ...d, deletedAt, updatedAt: new Date() } : d
      );
      const prevContacts = latestCrmStateRef.current.contacts;
      const nextContacts = target.contactId
        ? applyDeterministicLeadScores({
            targetContactIds: [target.contactId],
            contacts: prevContacts,
            companies: latestCrmStateRef.current.companies,
            deals: nextDeals,
            activities: latestCrmStateRef.current.activities,
          })
        : prevContacts;
      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        deals: nextDeals,
        contacts: nextContacts,
      };
      setDeals(nextDeals);
      if (nextContacts !== prevContacts) setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'deal',
          operation: 'update',
          recordId: id,
          payload: { deletedAt, updatedAt: deletedAt },
          snapshotOverride: buildSnapshotFromState({
            deals: nextDeals,
            ...(nextContacts !== prevContacts ? { contacts: nextContacts } : {}),
          }),
          rollback: () => {
            latestCrmStateRef.current = {
              ...latestCrmStateRef.current,
              deals: prevDeals,
              contacts: prevContacts,
            };
            setDeals(prevDeals);
            if (nextContacts !== prevContacts) setContacts(prevContacts);
          },
        });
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
    [user, isDemoMode, assertActivePaidPlan, recordAuditLog, accessContext, workspace?.staffVisibilityMode, enqueueByosOperation, buildSnapshotFromState]
  );

  const completeActivity = useCallback<CrmActions['completeActivity']>(
    async (id, outcome) => {
      assertActivePaidPlan('complete activities');
      const prevActivities = latestCrmStateRef.current.activities;
      const existing = prevActivities.find((a) => a.id === id);
      if (
        !existing ||
        existing.status !== 'Open' ||
        !canAccessAssignedRecord(accessContext, existing.ownerId, workspace?.staffVisibilityMode)
      ) {
        return;
      }
      const safeOutcome = clampString(outcome || 'Completed', FIELD_LIMITS.outcome);
      const nextActivities = prevActivities.map((a) =>
        a.id === id
          ? { ...a, status: 'Completed' as const, outcome: safeOutcome, updatedAt: new Date() }
          : a
      );
      const prevContacts = latestCrmStateRef.current.contacts;
      const nextContacts = existing.contactId
        ? applyDeterministicLeadScores({
            targetContactIds: [existing.contactId],
            contacts: prevContacts,
            companies: latestCrmStateRef.current.companies,
            deals: latestCrmStateRef.current.deals,
            activities: nextActivities,
          })
        : prevContacts;
      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        activities: nextActivities,
        contacts: nextContacts,
      };
      setActivities(nextActivities);
      if (nextContacts !== prevContacts) setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'activity',
          operation: 'update',
          recordId: id,
          payload: { status: 'Completed', outcome: safeOutcome },
          snapshotOverride: buildSnapshotFromState({
            activities: nextActivities,
            ...(nextContacts !== prevContacts ? { contacts: nextContacts } : {}),
          }),
          rollback: () => {
            latestCrmStateRef.current = {
              ...latestCrmStateRef.current,
              activities: prevActivities,
              contacts: prevContacts,
            };
            setActivities(prevActivities);
            if (nextContacts !== prevContacts) setContacts(prevContacts);
          },
        });
      }
    },
    [user, isDemoMode, accessContext, workspace?.staffVisibilityMode, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const updateActivity = useCallback<CrmActions['updateActivity']>(
    async (id, patch) => {
      assertActivePaidPlan('update activities');
      const prevActivities = latestCrmStateRef.current.activities;
      const existing = prevActivities.find((a) => a.id === id);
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
      const nextActivities = prevActivities.map((a) =>
        a.id === id ? { ...a, ...updatedFields, updatedAt: new Date() } : a
      );
      const prevContacts = latestCrmStateRef.current.contacts;
      const affectedIds = [existing.contactId, updatedFields.contactId].filter(Boolean);
      const nextContacts =
        affectedIds.length > 0
          ? applyDeterministicLeadScores({
              targetContactIds: affectedIds,
              contacts: prevContacts,
              companies: latestCrmStateRef.current.companies,
              deals: latestCrmStateRef.current.deals,
              activities: nextActivities,
            })
          : prevContacts;
      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        activities: nextActivities,
        contacts: nextContacts,
      };
      setActivities(nextActivities);
      if (nextContacts !== prevContacts) setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'activity',
          operation: 'update',
          recordId: id,
          payload: updatedFields,
          snapshotOverride: buildSnapshotFromState({
            activities: nextActivities,
            ...(nextContacts !== prevContacts ? { contacts: nextContacts } : {}),
          }),
          rollback: () => {
            latestCrmStateRef.current = {
              ...latestCrmStateRef.current,
              activities: prevActivities,
              contacts: prevContacts,
            };
            setActivities(prevActivities);
            if (nextContacts !== prevContacts) setContacts(prevContacts);
          },
        });
      }
    },
    [user, isDemoMode, accessContext, workspace?.staffVisibilityMode, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const deleteActivity = useCallback<CrmActions['deleteActivity']>(
    async (id) => {
      assertActivePaidPlan('delete activities');
      const prevActivities = latestCrmStateRef.current.activities;
      const existing = prevActivities.find((a) => a.id === id);
      if (!existing || existing.deletedAt) return;
      if (!canAccessAssignedRecord(accessContext, existing.ownerId, workspace?.staffVisibilityMode)) {
        return;
      }
      const deletedAt = new Date().toISOString();
      const nextActivities = prevActivities.map((a) =>
        a.id === id ? { ...a, deletedAt, updatedAt: new Date() } : a
      );
      const prevContacts = latestCrmStateRef.current.contacts;
      const nextContacts = existing.contactId
        ? applyDeterministicLeadScores({
            targetContactIds: [existing.contactId],
            contacts: prevContacts,
            companies: latestCrmStateRef.current.companies,
            deals: latestCrmStateRef.current.deals,
            activities: nextActivities,
          })
        : prevContacts;
      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        activities: nextActivities,
        contacts: nextContacts,
      };
      setActivities(nextActivities);
      if (nextContacts !== prevContacts) setContacts(nextContacts);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'activity',
          operation: 'update',
          recordId: id,
          payload: { deletedAt, updatedAt: deletedAt },
          snapshotOverride: buildSnapshotFromState({
            activities: nextActivities,
            ...(nextContacts !== prevContacts ? { contacts: nextContacts } : {}),
          }),
          rollback: () => {
            latestCrmStateRef.current = {
              ...latestCrmStateRef.current,
              activities: prevActivities,
              contacts: prevContacts,
            };
            setActivities(prevActivities);
            if (nextContacts !== prevContacts) setContacts(prevContacts);
          },
        });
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
    [user, isDemoMode, accessContext, workspace?.staffVisibilityMode, assertActivePaidPlan, recordAuditLog, enqueueByosOperation, buildSnapshotFromState]
  );

  const syncPublicFormForCampaign = useCallback(
    async (wsId: string, campaign: Campaign) => {
      if (!user || isDemoMode) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        return;
      }
      try {
        const token = await user.getIdToken();
        const url = `/api/public/forms/${encodeURIComponent(wsId)}/${encodeURIComponent(campaign.id)}`;
        if (campaign.kind !== 'Lead Form') {
          await fetch(url, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          }).catch(() => undefined);
          return;
        }
        const docPayload = buildPublicFormDocPayload(wsId, campaign);
        await fetch(url, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(docPayload),
        }).catch(() => undefined);
      } catch {
        // Best-effort sync so private campaign saves never fail
      }
    },
    [user, isDemoMode]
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
      const now = new Date();
      const createdCampaign: Campaign = { id, ...payload, createdAt: now, updatedAt: now };
      const previousCampaigns = latestCrmStateRef.current.campaigns;
      const nextCampaigns = [createdCampaign, ...previousCampaigns];
      latestCrmStateRef.current = { ...latestCrmStateRef.current, campaigns: nextCampaigns };
      setCampaigns(nextCampaigns);
      if (user && !isDemoMode) {
        const wsId = activeWorkspaceId || user.uid;
        await enqueueByosOperation({
          entityType: 'campaign',
          operation: 'create',
          recordId: id,
          payload,
          snapshotOverride: buildSnapshotFromState({ campaigns: nextCampaigns }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, campaigns: previousCampaigns };
            setCampaigns(previousCampaigns);
          },
        });
        if (input.kind === 'Lead Form') {
          void syncPublicFormForCampaign(wsId, createdCampaign);
        }
      }
      return id;
    },
    [user, isDemoMode, activeWorkspaceId, ownerName, assertActivePaidPlan, syncPublicFormForCampaign, enqueueByosOperation, buildSnapshotFromState]
  );

  const updateCampaign = useCallback<CrmActions['updateCampaign']>(
    async (id, patch) => {
      assertActivePaidPlan('update campaigns');
      const previousCampaigns = latestCrmStateRef.current.campaigns;
      const existing = previousCampaigns.find((c: Campaign) => c.id === id);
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
      const nextCampaign: Campaign = {
        ...existing,
        ...(updatedFields as Partial<Campaign>),
        ...(nextFormConfig ? { formConfig: nextFormConfig } : {}),
        updatedAt: new Date(),
      };
      const nextCampaigns = previousCampaigns.map((c: Campaign) => (c.id === id ? nextCampaign : c));
      latestCrmStateRef.current = { ...latestCrmStateRef.current, campaigns: nextCampaigns };
      setCampaigns(nextCampaigns);
      if (user && !isDemoMode) {
        const wsId = activeWorkspaceId || user.uid;
        await enqueueByosOperation({
          entityType: 'campaign',
          operation: 'update',
          recordId: id,
          payload: updatedFields,
          snapshotOverride: buildSnapshotFromState({ campaigns: nextCampaigns }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, campaigns: previousCampaigns };
            setCampaigns(previousCampaigns);
          },
        });
        void syncPublicFormForCampaign(wsId, nextCampaign);
      }
    },
    [user, isDemoMode, activeWorkspaceId, assertActivePaidPlan, syncPublicFormForCampaign, enqueueByosOperation, buildSnapshotFromState]
  );

  const deleteCampaign = useCallback<CrmActions['deleteCampaign']>(
    async (id) => {
      assertActivePaidPlan('delete campaigns');
      const previousCampaigns = latestCrmStateRef.current.campaigns;
      const nextCampaigns = previousCampaigns.filter((c: Campaign) => c.id !== id);
      latestCrmStateRef.current = { ...latestCrmStateRef.current, campaigns: nextCampaigns };
      setCampaigns(nextCampaigns);
      if (user && !isDemoMode) {
        const wsId = activeWorkspaceId || user.uid;
        await enqueueByosOperation({
          entityType: 'campaign',
          operation: 'delete',
          recordId: id,
          snapshotOverride: buildSnapshotFromState({ campaigns: nextCampaigns }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, campaigns: previousCampaigns };
            setCampaigns(previousCampaigns);
          },
        });
        try {
          const token = await user.getIdToken();
          await fetch(
            `/api/public/forms/${encodeURIComponent(wsId)}/${encodeURIComponent(id)}`,
            {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${token}` },
            }
          ).catch(() => undefined);
        } catch {
          // ignore
        }
      }
    },
    [user, isDemoMode, activeWorkspaceId, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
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

      const normalizedEmail = cleanEmail.toLowerCase();
      const existingContact = normalizedEmail
        ? contacts.find((c) => (c.email || '').trim().toLowerCase() === normalizedEmail)
        : undefined;

      const formTag = campaign.name.trim() ? campaign.name.trim().slice(0, 40) : '';
      let contactId = '';
      if (existingContact) {
        contactId = existingContact.id;
        const mergedTags = Array.from(
          new Set([...(existingContact.tags || []), 'Web Form', ...(formTag ? [formTag] : [])])
        );
        const mergedNotes = cleanNotes
          ? existingContact.notes
            ? `${existingContact.notes}\n\n[Form: ${campaign.name}] ${cleanNotes}`
            : `[Form: ${campaign.name}] ${cleanNotes}`
          : existingContact.notes;
        await updateContact(existingContact.id, {
          firstName: existingContact.firstName || cleanFirstName,
          lastName: existingContact.lastName || cleanLastName,
          phone: existingContact.phone || cleanPhone,
          companyId: existingContact.companyId || companyId,
          companyName: existingContact.companyName || cleanCompanyName,
          tags: mergedTags,
          notes: mergedNotes,
          lastContactedAt: todayISO(),
          customValues: { ...(existingContact.customValues || {}), ...cleanCustomValues },
        });
      } else {
        contactId = await createContact({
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
          tags: ['Web Form', ...(formTag ? [formTag] : [])],
          notes: cleanNotes,
          lastContactedAt: todayISO(),
          customValues: cleanCustomValues,
        });
      }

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

      return { contactId, dealId };
    },
    [
      companies,
      contacts,
      pipelines,
      createCompany,
      createContact,
      updateContact,
      createDeal,
      createActivity,
      updateCampaign,
    ]
  );

  // Latest-state refs using getters so EncryptedTtlSpool drainer never restarts its 30s poll loop on CRM edits
  const spoolDrainerContextRef = useRef({
    get campaigns() { return campaigns; },
    get companies() { return companies; },
    get contacts() { return contacts; },
    get quotes() { return quotes; },
    get deals() { return deals; },
    get activities() { return activities; },
    get pipelines() { return pipelines; },
    get createCompany() { return createCompany; },
    get createContact() { return createContact; },
    get createDeal() { return createDeal; },
    get createActivity() { return createActivity; },
    get updateCampaign() { return updateCampaign; },
    get updateContact() { return updateContact; },
    get updateQuote() { return updateQuote; },
    get updateDeal() { return updateDeal; },
  });

  // Drain encrypted bounded-TTL inbound public form leads from /api/public/leads/:workspaceId/drain -> BYOS -> SHA-256 ACK.
  // Stage 1: Automatic polling is disabled whenever Drive/BYOS storage is disconnected so normal CRM traffic never waits on or polls legacy Drive queues.
  const drainBackoffUntilRef = useRef<number>(0);
  useEffect(() => {
    if (
      isDemoMode ||
      !authReady ||
      !user ||
      !activeWorkspaceId ||
      readyWorkspaceId !== activeWorkspaceId ||
      !workspaceHasPaidAccess ||
      loadingData ||
      seeding ||
      hydrating
    ) {
      return;
    }
    const wsId = activeWorkspaceId;
    let cancelled = false;
    let draining = false;
    let lastResumeCheckAt = 0;
    const abortController = new AbortController();

    const drainOnce = async () => {
      if (draining || cancelled) return;
      if (Date.now() < drainBackoffUntilRef.current) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      // Stage 1 guard: do not poll legacy BYOS lead/quote drain endpoints unless a BYOS provider is actively connected and auto-sync is enabled.
      const activeProvider = storageProviderRef.current;
      const autoSync = autoSyncRef.current;
      if (!activeProvider || !activeProvider.isConnected() || !autoSync) {
        return;
      }
      draining = true;
      try {
        const token = await user.getIdToken();
        if (cancelled) return;
        const resp = await fetchWithRetryAfter(
          `/api/public/leads/${encodeURIComponent(wsId)}/drain`,
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: abortController.signal,
          },
          { maxRetries: 1, baseDelayMs: 1_000, maxDelayMs: 15_000 }
        );
        if (resp.status === 429) {
          const retryMs = parseRetryAfterMs(resp.headers.get('Retry-After'), Date.now(), 60_000) ?? 30_000;
          drainBackoffUntilRef.current = Date.now() + retryMs;
          return;
        }
        if (!resp.ok || cancelled) return;
        const body = (await resp.json().catch(() => ({}))) as {
          ok?: boolean;
          leads?: Array<{
            id: string;
            payload: {
              workspaceId?: string;
              formId?: string;
              formName?: string;
              fullName?: string;
              email?: string;
              phone?: string;
              companyName?: string;
              message?: string;
              fields?: Record<string, string | boolean>;
            };
            meta?: { payloadSha256?: string };
          }>;
        };
        const items = Array.isArray(body.leads) ? body.leads : [];
        for (const entry of items) {
          if (cancelled || processingQueueIdsRef.current.has(entry.id)) continue;
          processingQueueIdsRef.current.add(entry.id);
          try {
            const computedSha = await sha256Hex(JSON.stringify(entry.payload));
            if (entry.meta?.payloadSha256 && computedSha !== entry.meta.payloadSha256) {
              await fetch(
                `/api/public/leads/${encodeURIComponent(wsId)}/${encodeURIComponent(entry.id)}/nack`,
                {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify({ errorReason: 'SHA-256 payload mismatch during client verification.' }),
                }
              ).catch(() => undefined);
              continue;
            }

            const ctx = spoolDrainerContextRef.current;
            const activeProvider = storageProviderRef.current;
            const autoSync = autoSyncRef.current;
            if (!activeProvider || !activeProvider.isConnected() || !autoSync) {
              throw new Error(
                'Pending BYOS Sync: primary BYOS storage is not connected. Retaining inbound lead safely in encrypted spool.'
              );
            }

            const marker = buildLeadSubmissionMarker(entry.id);
            const existingMarkers = hasLeadSubmissionMarker(
              {
                contacts: ctx.contacts,
                deals: ctx.deals,
                activities: ctx.activities,
              },
              entry.id
            );

            const item = entry.payload;
            const fullName = String(item.fullName || 'Inbound Lead').trim();
            const nameParts = fullName.split(/\s+/);
            const firstName = clampString(nameParts[0] || 'Inbound', FIELD_LIMITS.firstName);
            const lastName = clampString(nameParts.slice(1).join(' ') || 'Lead', FIELD_LIMITS.lastName);
            const matchedCampaign = ctx.campaigns.find((c) => c.id === item.formId);

            let companyId = '';
            const cleanCompanyName = String(item.companyName || '').trim();
            if (cleanCompanyName) {
              const existingCompany = ctx.companies.find(
                (c) => c.name.toLowerCase() === cleanCompanyName.toLowerCase()
              );
              if (existingCompany) {
                companyId = existingCompany.id;
              } else {
                companyId = await ctx.createCompany({
                  name: cleanCompanyName,
                  domain: '',
                  industry: 'General',
                  size: '1-10',
                  annualRevenue: 0,
                  phone: String(item.phone || ''),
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

            const cleanEmail = String(item.email || '').trim().toLowerCase();
            let contactId = existingMarkers.existingContactId || '';
            if (!contactId) {
              const existingContact = cleanEmail
                ? ctx.contacts.find((c) => c.email.trim().toLowerCase() === cleanEmail)
                : null;

              if (existingContact) {
                contactId = existingContact.id;
                const alreadyMarked = (existingContact.notes || '').includes(marker);
                if (!alreadyMarked) {
                  await ctx.updateContact(existingContact.id, {
                    lastContactedAt: todayISO(),
                    phone: existingContact.phone || String(item.phone || ''),
                    companyId: existingContact.companyId || companyId,
                    companyName: existingContact.companyName || cleanCompanyName,
                    notes: existingContact.notes
                      ? `${existingContact.notes}\n\n[Inbound Form] ${marker}: ${String(item.message || '')}`
                      : `[Inbound Form] ${marker}: ${String(item.message || '')}`,
                  });
                }
              } else {
                contactId = await ctx.createContact({
                  firstName,
                  lastName,
                  email: String(item.email || ''),
                  phone: String(item.phone || ''),
                  jobTitle: '',
                  companyId,
                  companyName: cleanCompanyName,
                  lifecycleStage: 'Lead',
                  leadStatus: 'New',
                  leadScore: 55,
                  source: 'Inbound Form',
                  tags: ['Web Form', ...(item.formName ? [clampString(item.formName, 40)] : [])].slice(0, 10),
                  notes: `${String(item.message || '')}\n${marker}`.trim(),
                  lastContactedAt: todayISO(),
                  customValues: normalizedCustomFields,
                });
              }
            }

            const primaryPipeline = ctx.pipelines[0] || DEFAULT_PIPELINES[0];
            const firstOpenStage =
              primaryPipeline.stages.find((s) => s.kind === 'open') || primaryPipeline.stages[0];
            const dealTitle = clampString(
              `${cleanCompanyName || fullName} — ${item.formName || matchedCampaign?.name || 'Website Inquiry'}`,
              FIELD_LIMITS.title
            );

            let dealId = existingMarkers.existingDealId || '';
            if (!dealId) {
              dealId = await ctx.createDeal({
                pipelineId: primaryPipeline.id,
                title: dealTitle,
                companyId,
                companyName: cleanCompanyName,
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
                notes: `${String(item.message || 'Submitted via public web form.')}\n${marker}`,
                customValues: normalizedCustomFields,
              });
            }

            let activityId = existingMarkers.existingActivityId || '';
            if (!activityId) {
              activityId = await ctx.createActivity({
                type: 'Task',
                subject: `Follow up on web lead: ${fullName}`,
                body: `${String(item.message || `Submitted via public form "${item.formName || item.formId}".`)}\n${marker}`,
                status: 'Open',
                priority: 'High',
                dueDate: todayISO(),
                outcome: '',
                contactId,
                contactName: `${firstName} ${lastName}`.trim(),
                companyId,
                companyName: cleanCompanyName,
                dealId,
                dealTitle,
              });
            }

            if (matchedCampaign && !existingMarkers.existingContactId) {
              await ctx.updateCampaign(matchedCampaign.id, {
                sentCount: matchedCampaign.sentCount + 1,
                conversionCount: matchedCampaign.conversionCount + 1,
              });
            }

            // Flush to customer BYOS and perform fresh read-back verification BEFORE acknowledging.
            await autoSync.flushNow();
            const readBack = await activeProvider.loadWorkspace();
            const verification = verifyByosReadBackForLead(readBack?.snapshot, {
              submissionId: entry.id,
              contactId,
              normalizedEmail: cleanEmail,
              dealId,
              activityId,
            });
            if (!verification.verified) {
              throw new Error(
                verification.reason || 'BYOS read-back verification failed; lead retained in spool.'
              );
            }

            const ackResp = await fetch(
              `/api/public/leads/${encodeURIComponent(wsId)}/${encodeURIComponent(entry.id)}/ack`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({ verifiedSha256: computedSha }),
              }
            );
            if (!ackResp.ok) {
              throw new Error(`Lead ACK failed (HTTP ${ackResp.status}); will reconcile on next sync.`);
            }
          } catch (err) {
            processingQueueIdsRef.current.delete(entry.id);
            await fetch(
              `/api/public/leads/${encodeURIComponent(wsId)}/${encodeURIComponent(entry.id)}/nack`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                  errorReason: err instanceof Error ? err.message : 'Client drain processing failed.',
                }),
              }
            ).catch(() => undefined);
          }
        }

        // Reconcile pending public quote approvals / rejections with local BYOS
        try {
          if (cancelled || Date.now() < drainBackoffUntilRef.current) return;
          const quoteResp = await fetchWithRetryAfter(
            `/api/workspaces/${encodeURIComponent(wsId)}/quotes/pending-sync/drain`,
            {
              headers: {
                Authorization: `Bearer ${token}`,
              },
              signal: abortController.signal,
            },
            { maxRetries: 1, baseDelayMs: 1_000, maxDelayMs: 15_000 }
          );
          if (quoteResp.status === 429) {
            const retryMs = parseRetryAfterMs(quoteResp.headers.get('Retry-After'), Date.now(), 60_000) ?? 30_000;
            drainBackoffUntilRef.current = Date.now() + retryMs;
            return;
          }
          if (quoteResp.ok) {
            const quoteBody = (await quoteResp.json().catch(() => ({}))) as {
              ok?: boolean;
              pending?: Array<{
                quoteId: string;
                status: 'accepted' | 'rejected';
                auditTrail: any[];
              }>;
            };
            const pendingQuotes = Array.isArray(quoteBody.pending) ? quoteBody.pending : [];
            for (const pq of pendingQuotes) {
              const quote = spoolDrainerContextRef.current.quotes.find((q) => q.id === pq.quoteId);
              if (quote) {
                await spoolDrainerContextRef.current.updateQuote(quote.id, {
                  status: pq.status === 'accepted' ? 'Accepted' : 'Declined',
                  approvalAudit: pq.auditTrail,
                });
                if (quote.dealId) {
                  const deal = spoolDrainerContextRef.current.deals.find((d) => d.id === quote.dealId);
                  if (deal) {
                    if (pq.status === 'accepted') {
                      await spoolDrainerContextRef.current.updateDeal(deal.id, {
                        status: 'Won',
                        probability: 100,
                      });
                    } else {
                      await spoolDrainerContextRef.current.updateDeal(deal.id, {
                        status: 'Lost',
                        lostReason: 'Quote declined by customer',
                      });
                    }
                  }
                }
              }
              await fetch(
                `/api/workspaces/${encodeURIComponent(wsId)}/quotes/${encodeURIComponent(pq.quoteId)}/pending-sync/ack`,
                {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${token}`,
                  },
                }
              ).catch(() => undefined);
            }
          }
        } catch {
          // Non-fatal quote reconciliation failure
        }
      } catch {
        // Non-fatal transient error during spool poll
      } finally {
        draining = false;
      }
    };

    void drainOnce();
    let timer: number | null = null;
    const scheduleNextPoll = () => {
      if (cancelled) return;
      // Add +/- 5s jitter around 30s interval so 1,000 tabs don't poll in lockstep
      const delayMs = 25_000 + Math.floor(Math.random() * 10_000);
      timer = window.setTimeout(() => {
        timer = null;
        if (!cancelled && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
          void drainOnce();
        }
        scheduleNextPoll();
      }, delayMs);
    };
    scheduleNextPoll();
    const onResume = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastResumeCheckAt < 30_000) return;
      lastResumeCheckAt = now;
      void drainOnce();
    };
    window.addEventListener('online', onResume);
    document.addEventListener('visibilitychange', onResume);
    return () => {
      cancelled = true;
      abortController.abort();
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener('online', onResume);
      document.removeEventListener('visibilitychange', onResume);
    };
  }, [
    isDemoMode,
    authReady,
    user,
    activeWorkspaceId,
    readyWorkspaceId,
    workspaceHasPaidAccess,
    loadingData,
    seeding,
    hydrating,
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
      const now = new Date();
      const prevQuotes = latestCrmStateRef.current.quotes;
      const nextQuotes = prevQuotes.map((q) =>
        q.id === id
          ? {
              ...q,
              ...(updatedFields as Partial<Quote>),
              exchangeRateSnapshot: nextFx || undefined,
              updatedAt: now,
            }
          : q
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: nextQuotes };
      setQuotes(nextQuotes);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'quote',
          operation: 'update',
          recordId: id,
          payload: updatedFields,
          snapshotOverride: buildSnapshotFromState({ quotes: nextQuotes }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: prevQuotes };
            setQuotes(prevQuotes);
          },
        });
      }
    },
    [user, isDemoMode, workspace?.baseCurrency, workspace?.currency, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const updateQuoteStatus = useCallback<CrmActions['updateQuoteStatus']>(
    async (id, status) => {
      assertActivePaidPlan('update quote status');
      const prevQuotes = latestCrmStateRef.current.quotes;
      const existing = prevQuotes.find((q) => q.id === id);
      if (!existing || existing.status === 'Paid') return;
      const nextQuotes = prevQuotes.map((q) =>
        q.id === id ? { ...q, status, updatedAt: new Date() } : q
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: nextQuotes };
      setQuotes(nextQuotes);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'quote',
          operation: 'update',
          recordId: id,
          payload: { kind: existing.kind, number: existing.number, status },
          snapshotOverride: buildSnapshotFromState({ quotes: nextQuotes }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: prevQuotes };
            setQuotes(prevQuotes);
          },
        });
      }
    },
    [user, isDemoMode, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const convertQuoteToInvoice = useCallback<CrmActions['convertQuoteToInvoice']>(
    async (id) => {
      assertActivePaidPlan('convert quotes to invoices');
      const prevQuotes = latestCrmStateRef.current.quotes;
      const existing = prevQuotes.find((q) => q.id === id);
      if (!existing || existing.status === 'Paid') return;
      const nextNum = existing.number.startsWith('QT-')
        ? existing.number.replace('QT-', 'INV-')
        : `INV-${Math.floor(2000 + Math.random() * 7999)}`;
      const nextQuotes = prevQuotes.map((q) =>
        q.id === id
          ? { ...q, kind: 'Invoice' as const, number: nextNum, status: 'Sent' as const, updatedAt: new Date() }
          : q
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: nextQuotes };
      setQuotes(nextQuotes);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'quote',
          operation: 'update',
          recordId: id,
          payload: { kind: 'Invoice', number: nextNum, status: 'Sent' },
          snapshotOverride: buildSnapshotFromState({ quotes: nextQuotes }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: prevQuotes };
            setQuotes(prevQuotes);
          },
        });
      }
    },
    [user, isDemoMode, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const deleteQuote = useCallback<CrmActions['deleteQuote']>(
    async (id) => {
      assertActivePaidPlan('delete quotes');
      const prevQuotes = latestCrmStateRef.current.quotes;
      const existing = prevQuotes.find((q) => q.id === id);
      if (!existing || existing.deletedAt) return;
      const deletedAt = new Date().toISOString();
      const nextQuotes = prevQuotes.map((q) =>
        q.id === id ? { ...q, deletedAt, updatedAt: new Date() } : q
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: nextQuotes };
      setQuotes(nextQuotes);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'quote',
          operation: 'update',
          recordId: id,
          payload: { deletedAt, updatedAt: deletedAt },
          snapshotOverride: buildSnapshotFromState({ quotes: nextQuotes }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: prevQuotes };
            setQuotes(prevQuotes);
          },
        });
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
    [user, isDemoMode, assertActivePaidPlan, recordAuditLog, enqueueByosOperation, buildSnapshotFromState]
  );

  const restoreRecord = useCallback<CrmActions['restoreRecord']>(
    async (entityType, id) => {
      assertActivePaidPlan('restore trashed records');
      const cur = latestCrmStateRef.current;
      let entityName = id;
      if (entityType === 'contact') {
        const item = cur.contacts.find((c) => c.id === id);
        if (!item) return;
        entityName = `${item.firstName} ${item.lastName}`.trim() || id;
      } else if (entityType === 'company') {
        const item = cur.companies.find((c) => c.id === id);
        if (!item) return;
        entityName = item.name || id;
      } else if (entityType === 'deal') {
        const item = cur.deals.find((d) => d.id === id);
        if (!item) return;
        if (!canAccessAssignedRecord(accessContext, item.ownerId, workspace?.staffVisibilityMode, item.sharedWithUids)) return;
        entityName = item.title || id;
      } else if (entityType === 'activity') {
        const item = cur.activities.find((a) => a.id === id);
        if (!item) return;
        if (!canAccessAssignedRecord(accessContext, item.ownerId, workspace?.staffVisibilityMode)) return;
        entityName = item.subject || id;
      } else if (entityType === 'quote') {
        const item = cur.quotes.find((q) => q.id === id);
        if (!item) return;
        entityName = item.title || item.number || id;
      }

      const now = new Date();
      let snapshotOverride = buildSnapshotFromState();
      let rollback = () => {};

      if (entityType === 'contact') {
        const prev = cur.contacts;
        const next = prev.map((c) => (c.id === id ? { ...c, deletedAt: null, updatedAt: now } : c));
        latestCrmStateRef.current = { ...cur, contacts: next };
        setContacts(next);
        snapshotOverride = buildSnapshotFromState({ contacts: next });
        rollback = () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: prev };
          setContacts(prev);
        };
      } else if (entityType === 'company') {
        const prev = cur.companies;
        const next = prev.map((c) => (c.id === id ? { ...c, deletedAt: null, updatedAt: now } : c));
        latestCrmStateRef.current = { ...cur, companies: next };
        setCompanies(next);
        snapshotOverride = buildSnapshotFromState({ companies: next });
        rollback = () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: prev };
          setCompanies(prev);
        };
      } else if (entityType === 'deal') {
        const prev = cur.deals;
        const next = prev.map((d) => (d.id === id ? { ...d, deletedAt: null, updatedAt: now } : d));
        latestCrmStateRef.current = { ...cur, deals: next };
        setDeals(next);
        snapshotOverride = buildSnapshotFromState({ deals: next });
        rollback = () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, deals: prev };
          setDeals(prev);
        };
      } else if (entityType === 'activity') {
        const prev = cur.activities;
        const next = prev.map((a) => (a.id === id ? { ...a, deletedAt: null, updatedAt: now } : a));
        latestCrmStateRef.current = { ...cur, activities: next };
        setActivities(next);
        snapshotOverride = buildSnapshotFromState({ activities: next });
        rollback = () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, activities: prev };
          setActivities(prev);
        };
      } else if (entityType === 'quote') {
        const prev = cur.quotes;
        const next = prev.map((q) => (q.id === id ? { ...q, deletedAt: null, updatedAt: now } : q));
        latestCrmStateRef.current = { ...cur, quotes: next };
        setQuotes(next);
        snapshotOverride = buildSnapshotFromState({ quotes: next });
        rollback = () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: prev };
          setQuotes(prev);
        };
      }

      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType,
          operation: 'restore',
          recordId: id,
          payload: { deletedAt: null, updatedAt: now.toISOString() },
          snapshotOverride,
          rollback,
        });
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
      isDemoMode,
      accessContext,
      workspace?.staffVisibilityMode,
      assertActivePaidPlan,
      recordAuditLog,
      enqueueByosOperation,
      buildSnapshotFromState,
    ]
  );

  const permanentlyDeleteRecord = useCallback<CrmActions['permanentlyDeleteRecord']>(
    async (entityType, id) => {
      assertActivePaidPlan('purge trashed records');
      const cur = latestCrmStateRef.current;
      let entityName = id;
      if (entityType === 'contact') {
        entityName = cur.contacts.find((c) => c.id === id)
          ? `${cur.contacts.find((c) => c.id === id)!.firstName} ${cur.contacts.find((c) => c.id === id)!.lastName}`.trim()
          : id;
      } else if (entityType === 'company') {
        entityName = cur.companies.find((c) => c.id === id)?.name || id;
      } else if (entityType === 'deal') {
        const item = cur.deals.find((d) => d.id === id);
        if (item && !canAccessAssignedRecord(accessContext, item.ownerId, workspace?.staffVisibilityMode, item.sharedWithUids)) return;
        entityName = item?.title || id;
      } else if (entityType === 'activity') {
        const item = cur.activities.find((a) => a.id === id);
        if (item && !canAccessAssignedRecord(accessContext, item.ownerId, workspace?.staffVisibilityMode)) return;
        entityName = item?.subject || id;
      } else if (entityType === 'quote') {
        entityName = cur.quotes.find((q) => q.id === id)?.title || id;
      }

      let snapshotOverride = buildSnapshotFromState();
      let rollback = () => {};
      if (entityType === 'contact') {
        const prev = cur.contacts;
        const next = prev.filter((c) => c.id !== id);
        latestCrmStateRef.current = { ...cur, contacts: next };
        setContacts(next);
        snapshotOverride = buildSnapshotFromState({ contacts: next });
        rollback = () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: prev };
          setContacts(prev);
        };
      } else if (entityType === 'company') {
        const prev = cur.companies;
        const next = prev.filter((c) => c.id !== id);
        latestCrmStateRef.current = { ...cur, companies: next };
        setCompanies(next);
        snapshotOverride = buildSnapshotFromState({ companies: next });
        rollback = () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: prev };
          setCompanies(prev);
        };
      } else if (entityType === 'deal') {
        const prev = cur.deals;
        const next = prev.filter((d) => d.id !== id);
        latestCrmStateRef.current = { ...cur, deals: next };
        setDeals(next);
        snapshotOverride = buildSnapshotFromState({ deals: next });
        rollback = () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, deals: prev };
          setDeals(prev);
        };
      } else if (entityType === 'activity') {
        const prev = cur.activities;
        const next = prev.filter((a) => a.id !== id);
        latestCrmStateRef.current = { ...cur, activities: next };
        setActivities(next);
        snapshotOverride = buildSnapshotFromState({ activities: next });
        rollback = () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, activities: prev };
          setActivities(prev);
        };
      } else if (entityType === 'quote') {
        const prev = cur.quotes;
        const next = prev.filter((q) => q.id !== id);
        latestCrmStateRef.current = { ...cur, quotes: next };
        setQuotes(next);
        snapshotOverride = buildSnapshotFromState({ quotes: next });
        rollback = () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: prev };
          setQuotes(prev);
        };
      }

      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType,
          operation: 'delete',
          recordId: id,
          snapshotOverride,
          rollback,
        });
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
      isDemoMode,
      accessContext,
      workspace?.staffVisibilityMode,
      assertActivePaidPlan,
      recordAuditLog,
      enqueueByosOperation,
      buildSnapshotFromState,
    ]
  );

  const emptyTrash = useCallback<CrmActions['emptyTrash']>(async () => {
    assertActivePaidPlan('empty the Recycle Bin');
    const cur = latestCrmStateRef.current;
    const trashedCompanyIds = cur.companies
      .filter(
        (c) =>
          isRecordTrashed(c) &&
          canAccessAssignedRecord(accessContext, c.ownerId, workspace?.staffVisibilityMode, c.sharedWithUids)
      )
      .map((c) => c.id);
    const trashedContactIds = cur.contacts
      .filter(
        (c) =>
          isRecordTrashed(c) &&
          canAccessAssignedRecord(accessContext, c.ownerId, workspace?.staffVisibilityMode, c.sharedWithUids)
      )
      .map((c) => c.id);
    const trashedDealIds = cur.deals
      .filter(
        (d) =>
          isRecordTrashed(d) &&
          canAccessAssignedRecord(accessContext, d.ownerId, workspace?.staffVisibilityMode, d.sharedWithUids)
      )
      .map((d) => d.id);
    const trashedActivityIds = cur.activities
      .filter(
        (a) =>
          isRecordTrashed(a) &&
          canAccessAssignedRecord(accessContext, a.ownerId, workspace?.staffVisibilityMode)
      )
      .map((a) => a.id);
    const trashedQuoteIds = cur.quotes
      .filter(
        (q) =>
          isRecordTrashed(q) &&
          canAccessAssignedRecord(accessContext, q.ownerId, workspace?.staffVisibilityMode)
      )
      .map((q) => q.id);

    const totalCount =
      trashedCompanyIds.length +
      trashedContactIds.length +
      trashedDealIds.length +
      trashedActivityIds.length +
      trashedQuoteIds.length;
    if (totalCount === 0) return;

    const cmpSet = new Set(trashedCompanyIds);
    const cntSet = new Set(trashedContactIds);
    const dealSet = new Set(trashedDealIds);
    const actSet = new Set(trashedActivityIds);
    const qtSet = new Set(trashedQuoteIds);

    const prevCompanies = cur.companies;
    const prevContacts = cur.contacts;
    const prevDeals = cur.deals;
    const prevActivities = cur.activities;
    const prevQuotes = cur.quotes;

    let deletedTotal = totalCount;
    if (user && !isDemoMode) {
      const emptyActionId = createLogicalActionId('trash_empty');
      const deleteInputs: DirectCommitInput[] = [
        ...trashedCompanyIds.map((id) => ({
          entityType: 'company' as const,
          operation: 'delete' as const,
          recordId: id,
          payload: { id },
          idempotencyKey: buildDeterministicIdempotencyKey(['empty_trash', workspaceKey, emptyActionId, 'companies', id]),
        })),
        ...trashedContactIds.map((id) => ({
          entityType: 'contact' as const,
          operation: 'delete' as const,
          recordId: id,
          payload: { id },
          idempotencyKey: buildDeterministicIdempotencyKey(['empty_trash', workspaceKey, emptyActionId, 'contacts', id]),
        })),
        ...trashedDealIds.map((id) => ({
          entityType: 'deal' as const,
          operation: 'delete' as const,
          recordId: id,
          payload: { id },
          idempotencyKey: buildDeterministicIdempotencyKey(['empty_trash', workspaceKey, emptyActionId, 'deals', id]),
        })),
        ...trashedActivityIds.map((id) => ({
          entityType: 'activity' as const,
          operation: 'delete' as const,
          recordId: id,
          payload: { id },
          idempotencyKey: buildDeterministicIdempotencyKey(['empty_trash', workspaceKey, emptyActionId, 'activities', id]),
        })),
        ...trashedQuoteIds.map((id) => ({
          entityType: 'quote' as const,
          operation: 'delete' as const,
          recordId: id,
          payload: { id },
          idempotencyKey: buildDeterministicIdempotencyKey(['empty_trash', workspaceKey, emptyActionId, 'quotes', id]),
        })),
      ];

      let batchRes;
      try {
        batchRes = await commitDirectBatchOperations(deleteInputs);
      } catch (err) {
        // Restore original state defensively if commit throws before returning a batch result.
        latestCrmStateRef.current = {
          ...latestCrmStateRef.current,
          companies: prevCompanies,
          contacts: prevContacts,
          deals: prevDeals,
          activities: prevActivities,
          quotes: prevQuotes,
        };
        setCompanies(prevCompanies);
        setContacts(prevContacts);
        setDeals(prevDeals);
        setActivities(prevActivities);
        setQuotes(prevQuotes);
        throw err;
      }

      const confirmedCmpSet = new Set(trashedCompanyIds.filter((id) => batchRes.confirmedKeys.has(recordRevisionKey('companies', id))));
      const confirmedCntSet = new Set(trashedContactIds.filter((id) => batchRes.confirmedKeys.has(recordRevisionKey('contacts', id))));
      const confirmedDealSet = new Set(trashedDealIds.filter((id) => batchRes.confirmedKeys.has(recordRevisionKey('deals', id))));
      const confirmedActSet = new Set(trashedActivityIds.filter((id) => batchRes.confirmedKeys.has(recordRevisionKey('activities', id))));
      const confirmedQtSet = new Set(trashedQuoteIds.filter((id) => batchRes.confirmedKeys.has(recordRevisionKey('quotes', id))));
      deletedTotal =
        confirmedCmpSet.size +
        confirmedCntSet.size +
        confirmedDealSet.size +
        confirmedActSet.size +
        confirmedQtSet.size;
      const confirmedCompanies = prevCompanies.filter((c) => !confirmedCmpSet.has(c.id));
      const confirmedContacts = prevContacts.filter((c) => !confirmedCntSet.has(c.id));
      const confirmedDeals = prevDeals.filter((d) => !confirmedDealSet.has(d.id));
      const confirmedActivities = prevActivities.filter((a) => !confirmedActSet.has(a.id));
      const confirmedQuotes = prevQuotes.filter((q) => !confirmedQtSet.has(q.id));
      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        companies: confirmedCompanies,
        contacts: confirmedContacts,
        deals: confirmedDeals,
        activities: confirmedActivities,
        quotes: confirmedQuotes,
      };
      setCompanies(confirmedCompanies);
      setContacts(confirmedContacts);
      setDeals(confirmedDeals);
      setActivities(confirmedActivities);
      setQuotes(confirmedQuotes);
      if (!batchRes.allConfirmed) {
        throw new Error(
          batchRes.error ||
            `Permanently deleted ${deletedTotal} of ${totalCount} trashed records. Some deletions were not confirmed by PostgreSQL.`
        );
      }
    } else {
      const nextCompanies = prevCompanies.filter((c) => !cmpSet.has(c.id));
      const nextContacts = prevContacts.filter((c) => !cntSet.has(c.id));
      const nextDeals = prevDeals.filter((d) => !dealSet.has(d.id));
      const nextActivities = prevActivities.filter((a) => !actSet.has(a.id));
      const nextQuotes = prevQuotes.filter((q) => !qtSet.has(q.id));
      latestCrmStateRef.current = {
        ...cur,
        companies: nextCompanies,
        contacts: nextContacts,
        deals: nextDeals,
        activities: nextActivities,
        quotes: nextQuotes,
      };
      setCompanies(nextCompanies);
      setContacts(nextContacts);
      setDeals(nextDeals);
      setActivities(nextActivities);
      setQuotes(nextQuotes);
    }

    if (deletedTotal > 0) {
      await recordAuditLog({
        action: 'RECORD_PURGED',
        entityType: 'workspace',
        entityId: 'trash',
        entityName: `Emptied Recycle Bin (${deletedTotal} items)`,
        metadata: { count: deletedTotal },
      });
    }
  }, [
    user,
    isDemoMode,
    workspaceKey,
    accessContext,
    workspace?.staffVisibilityMode,
    assertActivePaidPlan,
    commitDirectBatchOperations,
    recordAuditLog,
  ]);

  const bulkUpdateContacts = useCallback<CrmActions['bulkUpdateContacts']>(
    async (ids, patch) => {
      assertActivePaidPlan('bulk-update contacts');
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const cleanOwner = patch.ownerName ? clampString(patch.ownerName, FIELD_LIMITS.ownerName) : undefined;
      const cleanTag = patch.addTag ? clampString(patch.addTag, FIELD_LIMITS.tag) : undefined;
      const prevContacts = latestCrmStateRef.current.contacts;
      const targets = prevContacts.filter(
        (c) =>
          idSet.has(c.id) &&
          !c.deletedAt &&
          canEditSharedRecord(accessContext, c, workspace?.staffVisibilityMode)
      );
      if (targets.length === 0) return;
      const editableIdSet = new Set(targets.map((t) => t.id));
      const now = new Date();

      const nextContacts = applyDeterministicLeadScores({
        targetContactIds: targets.map((t) => t.id),
        contacts: prevContacts.map((c) => {
          if (!editableIdSet.has(c.id) || c.deletedAt) return c;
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
        }),
        companies: latestCrmStateRef.current.companies,
        deals: latestCrmStateRef.current.deals,
        activities: latestCrmStateRef.current.activities,
        now,
      });
      if (user && !isDemoMode) {
        const changedFields = [
          ...(patch.lifecycleStage ? ['lifecycleStage'] : []),
          ...(cleanOwner ? ['ownerName'] : []),
          ...(cleanTag ? ['tags'] : []),
          'leadScore',
          'leadScoreBreakdown',
          'updatedAt',
        ];
        const actionId = createLogicalActionId('bulk_ct');
        const batchInputs: DirectCommitInput[] = nextContacts
          .filter((c) => editableIdSet.has(c.id))
          .map((rec) => ({
            entityType: 'contact',
            operation: 'update',
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            changedFields,
            idempotencyKey: buildDeterministicIdempotencyKey([
              'bulk_upd_contact',
              workspaceKey,
              actionId,
              rec.id,
            ]),
          }));
        const batchRes = await commitDirectBatchOperations(batchInputs);
        const appliedContacts = prevContacts.map((prevRec) => {
          if (!editableIdSet.has(prevRec.id)) return prevRec;
          if (!batchRes.confirmedKeys.has(recordRevisionKey('contacts', prevRec.id))) return prevRec;
          return nextContacts.find((n) => n.id === prevRec.id) ?? prevRec;
        });
        latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: appliedContacts };
        setContacts(appliedContacts);
        if (!batchRes.allConfirmed) {
          throw new Error(
            batchRes.error ||
              `Updated ${batchRes.confirmedCount} of ${batchInputs.length} contacts in PostgreSQL.`
          );
        }
      } else {
        latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
        setContacts(nextContacts);
      }
    },
    [
      user,
      isDemoMode,
      workspaceKey,
      accessContext,
      workspace?.staffVisibilityMode,
      assertActivePaidPlan,
      commitDirectBatchOperations,
    ]
  );

  const bulkUpdateCompanies = useCallback<CrmActions['bulkUpdateCompanies']>(
    async (ids, patch) => {
      assertActivePaidPlan('bulk-update companies');
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const cleanOwner = patch.ownerName ? clampString(patch.ownerName, FIELD_LIMITS.ownerName) : undefined;
      const prevCompanies = latestCrmStateRef.current.companies;
      const targets = prevCompanies.filter(
        (c) =>
          idSet.has(c.id) &&
          !c.deletedAt &&
          canAccessAssignedRecord(accessContext, c.ownerId, workspace?.staffVisibilityMode, c.sharedWithUids) &&
          canEditSharedRecord(accessContext, c, workspace?.staffVisibilityMode)
      );
      if (targets.length === 0) return;
      const targetIdSet = new Set(targets.map((t) => t.id));

      const now = new Date();
      const nextCompanies = prevCompanies.map((c) =>
        targetIdSet.has(c.id) && !c.deletedAt
          ? {
              ...c,
              ...(patch.accountType ? { accountType: patch.accountType } : {}),
              ...(cleanOwner ? { ownerName: cleanOwner } : {}),
              updatedAt: now,
            }
          : c
      );
      if (user && !isDemoMode) {
        const changedFields = [
          ...(patch.accountType ? ['accountType'] : []),
          ...(cleanOwner ? ['ownerName'] : []),
          'updatedAt',
        ];
        const actionId = createLogicalActionId('bulk_co');
        const batchInputs: DirectCommitInput[] = nextCompanies
          .filter((c) => targetIdSet.has(c.id))
          .map((rec) => ({
            entityType: 'company',
            operation: 'update',
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            changedFields,
            idempotencyKey: buildDeterministicIdempotencyKey([
              'bulk_upd_company',
              workspaceKey,
              actionId,
              rec.id,
            ]),
          }));
        const batchRes = await commitDirectBatchOperations(batchInputs);
        const appliedCompanies = prevCompanies.map((prevRec) => {
          if (!targetIdSet.has(prevRec.id)) return prevRec;
          if (!batchRes.confirmedKeys.has(recordRevisionKey('companies', prevRec.id))) return prevRec;
          return nextCompanies.find((n) => n.id === prevRec.id) ?? prevRec;
        });
        latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: appliedCompanies };
        setCompanies(appliedCompanies);
        if (!batchRes.allConfirmed) {
          throw new Error(
            batchRes.error ||
              `Updated ${batchRes.confirmedCount} of ${batchInputs.length} companies in PostgreSQL.`
          );
        }
      } else {
        latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCompanies };
        setCompanies(nextCompanies);
      }
    },
    [
      user,
      isDemoMode,
      workspaceKey,
      accessContext,
      workspace?.staffVisibilityMode,
      assertActivePaidPlan,
      commitDirectBatchOperations,
    ]
  );

  const bulkUpdateDeals = useCallback<CrmActions['bulkUpdateDeals']>(
    async (ids, patch) => {
      assertActivePaidPlan('bulk-update deals');
      if (!canPerformPermission('manage_deals')) {
        throw new CustomRolePermissionError('manage_deals');
      }
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const cleanOwner = patch.ownerName ? clampString(patch.ownerName, FIELD_LIMITS.ownerName) : undefined;
      const cleanStage = patch.stage ? clampString(patch.stage, 80) : undefined;
      const prevDeals = latestCrmStateRef.current.deals;
      const targets = prevDeals.filter(
        (d) =>
          idSet.has(d.id) &&
          !d.deletedAt &&
          d.status === 'Open' &&
          canAccessAssignedRecord(accessContext, d.ownerId, workspace?.staffVisibilityMode, d.sharedWithUids) &&
          canEditSharedRecord(accessContext, d, workspace?.staffVisibilityMode)
      );
      if (targets.length === 0) return;

      const now = new Date();
      const nextDeals = prevDeals.map((d) => {
        if (
          !idSet.has(d.id) ||
          d.deletedAt ||
          d.status !== 'Open' ||
          !canAccessAssignedRecord(accessContext, d.ownerId, workspace?.staffVisibilityMode, d.sharedWithUids) ||
          !canEditSharedRecord(accessContext, d, workspace?.staffVisibilityMode)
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
      });
      const prevContacts = latestCrmStateRef.current.contacts;
      const affectedContactIds = targets.map((t) => t.contactId).filter(Boolean);
      const nextContacts =
        affectedContactIds.length > 0
          ? applyDeterministicLeadScores({
              targetContactIds: affectedContactIds,
              contacts: prevContacts,
              companies: latestCrmStateRef.current.companies,
              deals: nextDeals,
              activities: latestCrmStateRef.current.activities,
              now,
            })
          : prevContacts;
      if (user && !isDemoMode) {
        const targetDealIdSet = new Set(targets.map((t) => t.id));
        const affectedContactIdSet = new Set(affectedContactIds);
        const dealChangedFields = [
          ...(cleanStage ? ['stage', 'probability', 'status'] : []),
          ...(cleanOwner ? ['ownerName'] : []),
          'updatedAt',
        ];
        const actionId = createLogicalActionId('bulk_dl');
        const batchInputs: DirectCommitInput[] = [
          ...nextDeals
            .filter((d) => targetDealIdSet.has(d.id))
            .map((rec) => ({
              entityType: 'deal' as const,
              operation: 'update' as const,
              recordId: rec.id,
              payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
              changedFields: dealChangedFields,
              idempotencyKey: buildDeterministicIdempotencyKey([
                'bulk_upd_deal',
                workspaceKey,
                actionId,
                rec.id,
              ]),
            })),
          ...nextContacts
            .filter((c) => affectedContactIdSet.has(c.id))
            .map((rec) => ({
              entityType: 'contact' as const,
              operation: 'update' as const,
              recordId: rec.id,
              payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
              changedFields: ['leadScore', 'leadScoreBreakdown', 'updatedAt'],
              idempotencyKey: buildDeterministicIdempotencyKey([
                'bulk_upd_deal_score',
                workspaceKey,
                actionId,
                rec.id,
              ]),
            })),
        ];
        const batchRes = await commitDirectBatchOperations(batchInputs);
        const appliedDeals = prevDeals.map((prevRec) => {
          if (!targetDealIdSet.has(prevRec.id)) return prevRec;
          if (!batchRes.confirmedKeys.has(recordRevisionKey('deals', prevRec.id))) return prevRec;
          return nextDeals.find((n) => n.id === prevRec.id) ?? prevRec;
        });
        const appliedContacts = prevContacts.map((prevRec) => {
          if (!affectedContactIdSet.has(prevRec.id)) return prevRec;
          if (!batchRes.confirmedKeys.has(recordRevisionKey('contacts', prevRec.id))) return prevRec;
          return nextContacts.find((n) => n.id === prevRec.id) ?? prevRec;
        });
        latestCrmStateRef.current = {
          ...latestCrmStateRef.current,
          deals: appliedDeals,
          contacts: appliedContacts,
        };
        setDeals(appliedDeals);
        if (nextContacts !== prevContacts) setContacts(appliedContacts);
        if (!batchRes.allConfirmed) {
          throw new Error(
            batchRes.error ||
              `Updated ${batchRes.confirmedCount} of ${batchInputs.length} deal/score records in PostgreSQL.`
          );
        }
      } else {
        latestCrmStateRef.current = {
          ...latestCrmStateRef.current,
          deals: nextDeals,
          contacts: nextContacts,
        };
        setDeals(nextDeals);
        if (nextContacts !== prevContacts) setContacts(nextContacts);
      }
    },
    [
      user,
      isDemoMode,
      workspaceKey,
      accessContext,
      workspace?.staffVisibilityMode,
      canPerformPermission,
      getPipelineStages,
      assertActivePaidPlan,
      commitDirectBatchOperations,
    ]
  );

  const bulkMoveToTrash = useCallback<CrmActions['bulkMoveToTrash']>(
    async (entityType, ids) => {
      assertActivePaidPlan('move records to Recycle Bin');
      if (entityType === 'deal' && !canPerformPermission('manage_deals')) {
        throw new CustomRolePermissionError('manage_deals');
      }
      if (ids.length === 0) return;
      const idSet = new Set(ids);
      const deletedAt = new Date().toISOString();
      const colName =
        entityType === 'contact' ? 'contacts' : entityType === 'company' ? 'companies' : 'deals';
      const cur = latestCrmStateRef.current;

      const targetIds =
        entityType === 'contact'
          ? cur.contacts
              .filter(
                (c) =>
                  idSet.has(c.id) &&
                  !c.deletedAt &&
                  canAccessAssignedRecord(accessContext, c.ownerId, workspace?.staffVisibilityMode, c.sharedWithUids) &&
                  canDeleteSharedRecord(accessContext, c, workspace?.staffVisibilityMode)
              )
              .map((c) => c.id)
          : entityType === 'company'
            ? cur.companies
                .filter(
                  (c) =>
                    idSet.has(c.id) &&
                    !c.deletedAt &&
                    canAccessAssignedRecord(accessContext, c.ownerId, workspace?.staffVisibilityMode, c.sharedWithUids) &&
                    canDeleteSharedRecord(accessContext, c, workspace?.staffVisibilityMode)
                )
                .map((c) => c.id)
            : cur.deals
                .filter(
                  (d) =>
                    idSet.has(d.id) &&
                    !d.deletedAt &&
                    !isClosedDealStatus(d.status) &&
                    canAccessAssignedRecord(accessContext, d.ownerId, workspace?.staffVisibilityMode, d.sharedWithUids) &&
                    canDeleteSharedRecord(accessContext, d, workspace?.staffVisibilityMode)
                )
                .map((d) => d.id);

      if (targetIds.length === 0) return;
      const targetSet = new Set(targetIds);
      const now = new Date();
      let trashedCount = targetIds.length;
      if (user && !isDemoMode) {
        const modName =
          entityType === 'contact' ? 'contacts' : entityType === 'company' ? 'companies' : 'deals';
        const actionId = createLogicalActionId('bulk_tr');
        const batchInputs: DirectCommitInput[] = targetIds.map((id) => {
          const sourceRec =
            entityType === 'contact'
              ? cur.contacts.find((c) => c.id === id)
              : entityType === 'company'
                ? cur.companies.find((c) => c.id === id)
                : cur.deals.find((d) => d.id === id);
          return {
            entityType,
            operation: 'update',
            recordId: id,
            payload: stripDatesToJsonPayload({
              ...(sourceRec as unknown as Record<string, unknown>),
              deletedAt,
              updatedAt: now.toISOString(),
            }),
            changedFields: ['deletedAt', 'updatedAt'],
            idempotencyKey: buildDeterministicIdempotencyKey([
              'bulk_trash',
              workspaceKey,
              actionId,
              modName,
              id,
              deletedAt,
            ]),
          };
        });
        const batchRes = await commitDirectBatchOperations(batchInputs);
        const confirmedIds = new Set(
          targetIds.filter((id) => batchRes.confirmedKeys.has(recordRevisionKey(modName, id)))
        );
        trashedCount = confirmedIds.size;
        if (entityType === 'contact') {
          const prev = cur.contacts;
          const next = prev.map((c) => (confirmedIds.has(c.id) ? { ...c, deletedAt, updatedAt: now } : c));
          latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: next };
          setContacts(next);
        } else if (entityType === 'company') {
          const prev = cur.companies;
          const next = prev.map((c) => (confirmedIds.has(c.id) ? { ...c, deletedAt, updatedAt: now } : c));
          latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: next };
          setCompanies(next);
        } else {
          const prev = cur.deals;
          const next = prev.map((d) => (confirmedIds.has(d.id) ? { ...d, deletedAt, updatedAt: now } : d));
          latestCrmStateRef.current = { ...latestCrmStateRef.current, deals: next };
          setDeals(next);
        }
        if (!batchRes.allConfirmed) {
          throw new Error(
            batchRes.error ||
              `Moved ${trashedCount} of ${targetIds.length} records to Recycle Bin in PostgreSQL.`
          );
        }
      } else if (entityType === 'contact') {
        const next = cur.contacts.map((c) => (targetSet.has(c.id) ? { ...c, deletedAt, updatedAt: now } : c));
        latestCrmStateRef.current = { ...cur, contacts: next };
        setContacts(next);
      } else if (entityType === 'company') {
        const next = cur.companies.map((c) => (targetSet.has(c.id) ? { ...c, deletedAt, updatedAt: now } : c));
        latestCrmStateRef.current = { ...cur, companies: next };
        setCompanies(next);
      } else {
        const next = cur.deals.map((d) => (targetSet.has(d.id) ? { ...d, deletedAt, updatedAt: now } : d));
        latestCrmStateRef.current = { ...cur, deals: next };
        setDeals(next);
      }

      if (trashedCount > 0) {
        await recordAuditLog({
          action:
            entityType === 'contact'
              ? 'CONTACT_DELETED'
              : entityType === 'company'
                ? 'COMPANY_DELETED'
                : 'DEAL_DELETED',
          entityType,
          entityId: 'bulk',
          entityName: `Moved ${trashedCount} ${colName} to Recycle Bin`,
          metadata: { count: trashedCount, softDeleted: true },
        });
      }
    },
    [
      user,
      isDemoMode,
      workspaceKey,
      accessContext,
      workspace?.staffVisibilityMode,
      canPerformPermission,
      assertActivePaidPlan,
      recordAuditLog,
      commitDirectBatchOperations,
    ]
  );

  // Auto-purge trashed records older than 30 days once per workspace load (local + BYOS)
  useEffect(() => {
    if (!workspace || loadingData || seeding || hydrating) return;
    const key = activeWorkspaceId || workspace.id || 'local';
    if (trashAutoPurgedKeyRef.current === key) return;

    const expiredCompanies = companies.filter((c) => isExpiredTrashRecord(c.deletedAt)).map((c) => c.id);
    const expiredContacts = contacts.filter((c) => isExpiredTrashRecord(c.deletedAt)).map((c) => c.id);
    const expiredDeals = deals
      .filter(
        (d) =>
          isExpiredTrashRecord(d.deletedAt) &&
          canAccessAssignedRecord(accessContext, d.ownerId, workspace?.staffVisibilityMode, d.sharedWithUids)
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

    trashAutoPurgedKeyRef.current = key;
    const totalExpired =
      expiredCompanies.length +
      expiredContacts.length +
      expiredDeals.length +
      expiredActivities.length +
      expiredQuotes.length;
    if (totalExpired === 0) return;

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
  }, [
    workspace,
    loadingData,
    seeding,
    hydrating,
    activeWorkspaceId,
    companies,
    contacts,
    deals,
    activities,
    quotes,
    accessContext,
  ]);

  const createBookingLink = useCallback<CrmActions['createBookingLink']>(
    async (input) => {
      assertActivePaidPlan('create booking links');
      const rawExternalUrl = typeof input.externalUrl === 'string' ? input.externalUrl.trim() : '';
      let normalizedExternalUrl = '';
      let detectedProvider: BookingProvider =
        input.provider === 'google_meet' ? 'google_meet' : 'google_calendar';
      if (rawExternalUrl) {
        const urlCheck = validateExternalBookingUrl(rawExternalUrl);
        if (!urlCheck.valid || !urlCheck.provider) {
          throw new Error(
            urlCheck.reason || 'Only Google Calendar and Google Meet links are supported.'
          );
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
      const now = new Date();
      const prevBookings = latestCrmStateRef.current.bookingLinks;
      const nextBookings = [{ id, ...payload, createdAt: now, updatedAt: now }, ...prevBookings];
      latestCrmStateRef.current = { ...latestCrmStateRef.current, bookingLinks: nextBookings };
      setBookingLinks(nextBookings);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'bookingLink',
          operation: 'create',
          recordId: id,
          payload,
          snapshotOverride: buildSnapshotFromState({ bookingLinks: nextBookings }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, bookingLinks: prevBookings };
            setBookingLinks(prevBookings);
          },
        });
      }
      return id;
    },
    [user, isDemoMode, ownerName, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const updateBookingLink = useCallback<CrmActions['updateBookingLink']>(
    async (id, patch) => {
      assertActivePaidPlan('update booking links');
      const prevBookings = latestCrmStateRef.current.bookingLinks;
      const existing = prevBookings.find((b) => b.id === id);
      if (!existing) return;

      let nextExternalUrl = existing.externalUrl || '';
      const fallbackExistingProvider: BookingProvider =
        existing.provider === 'google_meet' ? 'google_meet' : 'google_calendar';
      let nextProvider: BookingProvider = patch.provider ?? fallbackExistingProvider;
      if (patch.externalUrl !== undefined) {
        const trimmed = patch.externalUrl.trim();
        if (trimmed) {
          const urlCheck = validateExternalBookingUrl(trimmed);
          if (!urlCheck.valid || !urlCheck.provider) {
            throw new Error(
              urlCheck.reason || 'Only Google Calendar and Google Meet links are supported.'
            );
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
      const nextBookings = prevBookings.map((b) =>
        b.id === id ? { ...b, ...updatedFields, updatedAt: new Date() } : b
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, bookingLinks: nextBookings };
      setBookingLinks(nextBookings);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'bookingLink',
          operation: 'update',
          recordId: id,
          payload: updatedFields,
          snapshotOverride: buildSnapshotFromState({ bookingLinks: nextBookings }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, bookingLinks: prevBookings };
            setBookingLinks(prevBookings);
          },
        });
      }
    },
    [user, isDemoMode, ownerName, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
  );

  const deleteBookingLink = useCallback<CrmActions['deleteBookingLink']>(
    async (id) => {
      assertActivePaidPlan('delete booking links');
      const prevBookings = latestCrmStateRef.current.bookingLinks;
      const nextBookings = prevBookings.filter((b) => b.id !== id);
      latestCrmStateRef.current = { ...latestCrmStateRef.current, bookingLinks: nextBookings };
      setBookingLinks(nextBookings);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'bookingLink',
          operation: 'delete',
          recordId: id,
          snapshotOverride: buildSnapshotFromState({ bookingLinks: nextBookings }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, bookingLinks: prevBookings };
            setBookingLinks(prevBookings);
          },
        });
      }
    },
    [user, isDemoMode, assertActivePaidPlan, enqueueByosOperation, buildSnapshotFromState]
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
      const now = new Date();
      const prevMembers = latestCrmStateRef.current.teamMembers;
      const nextMembers = [...prevMembers, { id, ...payload, createdAt: now, updatedAt: now }].sort(
        (a, b) => b.monthlyQuota - a.monthlyQuota
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, teamMembers: nextMembers };
      setTeamMembers(nextMembers);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'teamMember',
          operation: 'create',
          recordId: id,
          payload,
          snapshotOverride: buildSnapshotFromState({ teamMembers: nextMembers }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, teamMembers: prevMembers };
            setTeamMembers(prevMembers);
          },
        });
      }
      return id;
    },
    [user, isDemoMode, accessContext, enqueueByosOperation, buildSnapshotFromState]
  );

  const updateTeamMember = useCallback<CrmActions['updateTeamMember']>(
    async (id, patch) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can update team members.');
      }
      const prevMembers = latestCrmStateRef.current.teamMembers;
      const existing = prevMembers.find((m) => m.id === id);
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
      const nextMembers = prevMembers.map((m) =>
        m.id === id ? { ...m, ...updatedFields, updatedAt: new Date() } : m
      );
      latestCrmStateRef.current = { ...latestCrmStateRef.current, teamMembers: nextMembers };
      setTeamMembers(nextMembers);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'teamMember',
          operation: 'update',
          recordId: id,
          payload: updatedFields,
          snapshotOverride: buildSnapshotFromState({ teamMembers: nextMembers }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, teamMembers: prevMembers };
            setTeamMembers(prevMembers);
          },
        });
      }
    },
    [user, isDemoMode, accessContext, enqueueByosOperation, buildSnapshotFromState]
  );

  const deleteTeamMember = useCallback<CrmActions['deleteTeamMember']>(
    async (id) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can remove team members.');
      }
      const prevMembers = latestCrmStateRef.current.teamMembers;
      const target = prevMembers.find((m) => m.id === id);
      if (target?.role === 'Owner') {
        throw new Error('The workspace owner cannot be removed.');
      }
      const nextMembers = prevMembers.filter((m) => m.id !== id);
      latestCrmStateRef.current = { ...latestCrmStateRef.current, teamMembers: nextMembers };
      setTeamMembers(nextMembers);
      if (!user || isDemoMode) {
        return;
      }
      const wsId = activeWorkspaceId || user.uid;
      await enqueueByosOperation({
        entityType: 'teamMember',
        operation: 'delete',
        recordId: id,
        snapshotOverride: buildSnapshotFromState({ teamMembers: nextMembers }),
        rollback: () => {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, teamMembers: prevMembers };
          setTeamMembers(prevMembers);
        },
      });
      if (target?.email) {
        const cleanEmail = target.email.trim().toLowerCase();
        try {
          let candidateUids = workspaceMembers
            .filter(
              (m) =>
                m.email.trim().toLowerCase() === cleanEmail && m.role === 'company_staff'
            )
            .map((m) => m.uid);
          if (candidateUids.length === 0) {
            const membersSnap = await getDocs(
              query(collection(db, 'workspaces', wsId, 'members'), limit(250))
            );
            candidateUids = membersSnap.docs
              .filter((memberDoc) => {
                const m = memberDoc.data();
                const docEmail = typeof m.email === 'string' ? m.email.trim().toLowerCase() : '';
                return docEmail === cleanEmail && m.role === 'company_staff';
              })
              .map((memberDoc) => memberDoc.id);
          }
          for (const memberUid of candidateUids) {
            await updateDoc(doc(db, 'workspaces', wsId, 'members', memberUid), {
              status: 'revoked',
              revokedAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
            await updateDoc(doc(db, 'user_memberships', memberUid), {
              status: 'suspended',
              updatedAt: serverTimestamp(),
            }).catch(() => {
              // Non-fatal if user_memberships rule only allows self/admin updates
            });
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
    },
    [user, isDemoMode, activeWorkspaceId, accessContext, teamMembers, workspaceMembers, enqueueByosOperation, recordAuditLog]
  );

  const recordTeamActivity = useCallback<CrmActions['recordTeamActivity']>(
    (entry) => {
      const item: TeamActivityItem = {
        id: generateRecordId('tact'),
        actorUid: user?.uid || 'local',
        actorName: ownerName,
        actorEmail: (user?.email || workspace?.ownerEmail || 'owner@veylo-crm.local').toLowerCase(),
        action: entry.action,
        summary: entry.summary,
        entityType: entry.entityType,
        entityId: entry.entityId,
        createdAt: new Date().toISOString(),
      };
      const prevItems = latestCrmStateRef.current.teamActivity;
      const nextItems = [item, ...prevItems].slice(0, 200);
      latestCrmStateRef.current = { ...latestCrmStateRef.current, teamActivity: nextItems };
      setTeamActivity(nextItems);
      if (user && !isDemoMode) {
        void enqueueByosOperation({
          entityType: 'teamActivity',
          operation: 'create',
          recordId: item.id,
          payload: item as unknown as Record<string, unknown>,
          snapshotOverride: buildSnapshotFromState({ teamActivity: nextItems }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, teamActivity: prevItems };
            setTeamActivity(prevItems);
          },
        }).catch((err) => {
          setLocalCacheError(
            err instanceof Error
              ? err.message
              : 'Failed to persist team activity to PostgreSQL.'
          );
        });
      }
    },
    [
      user,
      isDemoMode,
      ownerName,
      workspace?.ownerEmail,
      enqueueByosOperation,
      buildSnapshotFromState,
    ]
  );

  const recordCrmHistoryEvent = useCallback<CrmActions['recordCrmHistoryEvent']>(
    async (event) => {
      const normalizedTs = normalizeRealDateIso(event.timestampIso);
      const eventKey =
        event.eventKey ||
        `${event.entityKind}:${event.entityId}:${event.action}:${normalizedTs || 'undated'}`;
      const full: CrmHistoryEvent = {
        id: deterministicHistoryId(eventKey),
        eventKey,
        entityKind: event.entityKind,
        entityId: event.entityId,
        entityLabel: event.entityLabel,
        action: event.action,
        actorUid: event.actorUid || user?.uid || undefined,
        actorName: event.actorName || ownerName || undefined,
        timestampIso: normalizedTs,
        details: event.details,
        stage: event.stage,
        outcome: event.outcome,
        currencyCode: event.currencyCode,
        value: event.value,
      };
      const prevEvents = latestCrmStateRef.current.crmHistoryEvents;
      const alreadyExists = prevEvents.some((e) => e.eventKey === full.eventKey);
      const nextEvents = alreadyExists
        ? prevEvents
        : [full, ...prevEvents].slice(0, 2500);

      if (user && !isDemoMode) {
        if (activeStorageProvider === 'local-folder') {
          latestCrmStateRef.current = { ...latestCrmStateRef.current, crmHistoryEvents: nextEvents };
          setCrmHistoryEvents(nextEvents);
          await enqueueByosOperation({
            entityType: 'crmHistory',
            operation: 'create',
            recordId: full.eventKey,
            payload: full as unknown as Record<string, unknown>,
            snapshotOverride: buildSnapshotFromState({ crmHistoryEvents: nextEvents }),
          });
          return full;
        }
        const controller = syncControllerRef.current;
        if (!controller) {
          setSyncStatus('error');
          throw new Error(
            'PostgreSQL synchronization is not initialized yet. CRM history event could not be saved.'
          );
        }
        const res = await controller.commitDirectOperation({
          entityType: 'crmHistory',
          operation: 'create',
          recordId: full.eventKey,
          payload: full as unknown as Record<string, unknown>,
          idempotencyKey: buildDeterministicIdempotencyKey([
            'crm_history',
            workspaceKey,
            full.eventKey,
          ]),
        });
        const snap = controller.getState();
        setPendingSyncCount(snap.pendingMemoryDraftsCount);
        setHasByosUnsyncedChanges(snap.pendingMemoryDraftsCount > 0);
        if (!res.confirmed) {
          setSyncStatus('error');
          throw new Error(
            res.error || 'CRM history event could not be confirmed by PostgreSQL.'
          );
        }
        setSyncStatus('saved');
      }
      latestCrmStateRef.current = { ...latestCrmStateRef.current, crmHistoryEvents: nextEvents };
      setCrmHistoryEvents(nextEvents);
      return full;
    },
    [
      user,
      isDemoMode,
      workspaceKey,
      ownerName,
      activeStorageProvider,
      enqueueByosOperation,
      buildSnapshotFromState,
    ]
  );

  const createStaffInvite = useCallback<CrmActions['createStaffInvite']>(
    async (rawEmail) => {
      const isAdminCaller = canManageTeam(accessContext);
      if (!isAdminCaller && !canPerformPermission('invite_team_members')) {
        throw new CustomRolePermissionError('invite_team_members');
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

      if (!isAdminCaller) {
        const idToken = await user.getIdToken();
        const teamResp = await fetch(
          `/api/workspaces/${encodeURIComponent(targetWsId)}/team/invites`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({ email: cleanEmail }),
          }
        );
        const teamData = (await teamResp.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          invite?: {
            id: string;
            code: string;
            email: string;
            companyId: string;
            systemRole: 'company_staff';
            status: 'pending' | 'accepted' | 'revoked' | 'expired';
            invitedByUid: string;
            invitedByEmail: string;
            expiresAt: string;
            createdAt: string;
            updatedAt: string;
          };
        };
        if (!teamResp.ok || !teamData.invite) {
          throw new Error(teamData.error || 'Unable to generate staff invite.');
        }
        const createdInvite: StaffInvite = {
          id: teamData.invite.id,
          code: teamData.invite.code,
          email: teamData.invite.email,
          companyId: teamData.invite.companyId,
          systemRole: 'company_staff',
          status:
            teamData.invite.status === 'accepted' || teamData.invite.status === 'revoked'
              ? teamData.invite.status
              : 'pending',
          invitedByUid: teamData.invite.invitedByUid,
          invitedByEmail: teamData.invite.invitedByEmail,
          expiresAt: new Date(teamData.invite.expiresAt),
          createdAt: new Date(teamData.invite.createdAt),
          updatedAt: new Date(teamData.invite.updatedAt),
        };
        setInviteCodes((prev) => [
          createdInvite,
          ...prev.filter((inv) => inv.id !== createdInvite.id),
        ]);
        void recordTeamActivity({
          action: 'TEAM_MEMBER_INVITED',
          summary: `Invited ${cleanEmail} via delegated role`,
          entityType: 'team',
          entityId: createdInvite.id,
        });
        return createdInvite;
      }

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
          const createdInvite: StaffInvite = {
            ...apiData.invite,
            expiresAt: new Date(apiData.invite.expiresAt),
            createdAt: new Date(apiData.invite.createdAt),
            updatedAt: new Date(apiData.invite.updatedAt),
          };
          setInviteCodes((prev) => [
            createdInvite,
            ...prev.filter((inv) => inv.id !== createdInvite.id),
          ]);
          void recordAuditLog({
            action: 'TEAM_MEMBER_INVITED',
            entityType: 'team',
            entityId: apiData.invite.id,
            entityName: cleanEmail,
            metadata: { systemRole: 'company_staff' },
          });
          return createdInvite;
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
        user.email || workspace?.ownerEmail || 'owner@veylo-crm.local',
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
              licenseGraceEndsAt: coerceDateOrNull(wsData.licenseGraceEndsAt),
              activeEntitlementId: wsData.activeEntitlementId,
              suspended: wsData.suspended,
            },
            activeStaffCount,
            pendingInvitesNow,
            new Date(),
            undefined,
            entitlements
          );
          if (!summary.isPlanActive) {
            throw new Error('Activate or renew your workspace plan before inviting staff.');
          }
          if (activeStaffCount + pendingInvitesNow >= summary.totalAllowedStaff) {
            throw new Error(
              summary.excessSeatsCount > 0
                ? `Seat Limit Reached (${activeStaffCount} active staff exceeds ${summary.totalAllowedStaff} seats allowed on your active pass). Existing members remain active; upgrade or add extra seats to invite new staff.`
                : `Seat Limit Reached (${activeStaffCount} active + ${pendingInvitesNow} pending / ${summary.totalAllowedStaff} staff invites allowed). Upgrade your plan or add extra staff seats.`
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
        setInviteCodes((prev) => [
          inviteRecord,
          ...prev.filter((inv) => inv.id !== inviteRecord.id),
        ]);
        return inviteRecord;
      } catch (err) {
        if (err instanceof Error && err.message.includes('Seat Limit Reached')) {
          throw err;
        }
        handleFirestoreError(err, OperationType.CREATE, path);
        return inviteRecord;
      }
    },
    [user, activeWorkspaceId, accessContext, canPerformPermission, workspace, inviteCodes, activeStaffCount, entitlements, recordAuditLog, recordTeamActivity]
  );

  const sendStaffInviteEmail = useCallback<CrmActions['sendStaffInviteEmail']>(
    async ({ inviteId, senderId, recipientEmail, resend }) => {
      if (!canManageTeam(accessContext) && !canPerformPermission('invite_team_members')) {
        throw new CustomRolePermissionError('invite_team_members');
      }
      if (!user) {
        throw new Error('Sign in and activate a paid plan to send staff invitation emails.');
      }
      const targetWsId = activeWorkspaceId || workspace?.id || user.uid;
      const existing = inviteCodes.find((i) => i.id === inviteId);
      if (!existing) {
        throw new Error('Invitation not found.');
      }
      if (existing.status !== 'pending') {
        throw new Error(`Cannot send email because invitation is ${existing.status}.`);
      }
      const nextRecipient = (recipientEmail || existing.email).trim().toLowerCase();

      setInviteCodes((prev) =>
        prev.map((inv) =>
          inv.id === inviteId
            ? {
                ...inv,
                email: nextRecipient,
                emailDeliveryStatus: 'pending',
                emailDeliveryRecipientEmail: nextRecipient,
                emailDeliveryError: null,
              }
            : inv
        )
      );

      const res = await sendStaffInviteEmailRequest({
        inviteId,
        workspaceId: targetWsId,
        senderId,
        recipientEmail: nextRecipient,
        resend,
      });

      setInviteCodes((prev) =>
        prev.map((inv) =>
          inv.id === inviteId
            ? {
                ...inv,
                email: (res.invite?.email || nextRecipient).trim().toLowerCase(),
                status: 'pending',
                emailDeliveryStatus: res.ok ? 'sent' : 'failed',
                emailDeliverySenderId:
                  res.invite?.emailDeliverySenderId ?? senderId ?? inv.emailDeliverySenderId ?? null,
                emailDeliverySenderEmail:
                  res.invite?.emailDeliverySenderEmail ?? inv.emailDeliverySenderEmail ?? null,
                emailDeliveryRecipientEmail: nextRecipient,
                emailDeliveryAttemptedAt: new Date(),
                emailDeliverySentAt: res.ok ? new Date() : inv.emailDeliverySentAt ?? null,
                emailDeliveryError: res.ok ? null : res.error || 'Email delivery failed.',
                emailDeliveryMessageId: res.invite?.emailDeliveryMessageId ?? null,
              }
            : inv
        )
      );

      return { ok: res.ok, invite: res.invite, error: res.error };
    },
    [accessContext, canPerformPermission, user, activeWorkspaceId, workspace?.id, inviteCodes]
  );

  const revokeStaffInvite = useCallback<CrmActions['revokeStaffInvite']>(
    async (id) => {
      const isAdminCaller = canManageTeam(accessContext);
      if (!isAdminCaller && !canPerformPermission('invite_team_members')) {
        throw new CustomRolePermissionError('invite_team_members');
      }
      if (!user) {
        setInviteCodes((prev) =>
          prev.map((inv) => (inv.id === id ? { ...inv, status: 'revoked', updatedAt: new Date() } : inv))
        );
        return;
      }
      const targetWsId = activeWorkspaceId || workspace?.id || user.uid;
      const targetInvite = inviteCodes.find((inv) => inv.id === id);
      if (!isAdminCaller) {
        const idToken = await user.getIdToken();
        const teamResp = await fetch(
          `/api/workspaces/${encodeURIComponent(targetWsId)}/team/invites/${encodeURIComponent(id)}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${idToken}` },
          }
        );
        const teamData = (await teamResp.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
        };
        if (!teamResp.ok || !teamData.ok) {
          throw new Error(teamData.error || 'Unable to revoke invite.');
        }
        setInviteCodes((prev) =>
          prev.map((inv) =>
            inv.id === id ? { ...inv, status: 'revoked', updatedAt: new Date() } : inv
          )
        );
        void recordTeamActivity({
          action: 'TEAM_MEMBER_REVOKED',
          summary: `Revoked invite ${targetInvite?.email || id}`,
          entityType: 'team',
          entityId: id,
        });
        return;
      }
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
        setInviteCodes((prev) =>
          prev.map((inv) =>
            inv.id === id ? { ...inv, status: 'revoked', updatedAt: new Date() } : inv
          )
        );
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
    [user, activeWorkspaceId, workspace, inviteCodes, accessContext, canPerformPermission, recordAuditLog, recordTeamActivity]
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

  const buildSnapshotPure = useCallback(
    (): WorkspaceBackupSnapshot => buildSnapshotFromState(),
    [buildSnapshotFromState]
  );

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
      if (
        (snap.schemaVersion !== 1 && snap.schemaVersion !== 2) ||
        !snap.workspace ||
        typeof snap.workspace !== 'object'
      ) {
        throw new Error('Unsupported backup format (expected schemaVersion 1 or 2).');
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
          Math.max(0, Math.min(1000000000, Number(snap.workspace.monthlyGoal) || 0)),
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
        ...(snap.workspace.aiEnabled !== undefined
          ? { aiEnabled: Boolean(snap.workspace.aiEnabled) }
          : {}),
      };

      const uid = user?.uid || 'local';
      const now = new Date();
      const preserveDate = (val: unknown) => (val ? toDate(val) : now);

      const nextCompanies: Company[] = (Array.isArray(snap.companies) ? snap.companies : [])
        .map((c) => ({
          id: safeId(c.id, 'cmp'),
          ownerId: c.ownerId || uid,
          ownerName: c.ownerName || ownerName,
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
          createdAt: preserveDate(c.createdAt),
          updatedAt: preserveDate(c.updatedAt),
        }));

      const nextContacts: Contact[] = (Array.isArray(snap.contacts) ? snap.contacts : [])
        .map((c) => ({
          id: safeId(c.id, 'cnt'),
          ownerId: c.ownerId || uid,
          ownerName: c.ownerName || ownerName,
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
          createdAt: preserveDate(c.createdAt),
          updatedAt: preserveDate(c.updatedAt),
        }));

      const nextDeals: Deal[] = (Array.isArray(snap.deals) ? snap.deals : [])
        .map((d) => {
          const dCurr = isValidIsoCurrencyCode(d.currencyCode)
            ? normalizeCurrencyCode(d.currencyCode, restoredWsCurrency)
            : restoredWsCurrency;
          const dFx = sanitizeExchangeRateSnapshot(d.exchangeRateSnapshot);
          return {
            id: safeId(d.id, 'deal'),
            ownerId: d.ownerId || uid,
            ownerName: d.ownerName || ownerName,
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
            ...(typeof d.lastOpenStage === 'string' && d.lastOpenStage.trim()
              ? { lastOpenStage: clampString(d.lastOpenStage, 80) }
              : {}),
            ...(typeof d.closedAt === 'string' && d.closedAt ? { closedAt: d.closedAt } : {}),
            ...(typeof d.closedByUid === 'string' && d.closedByUid ? { closedByUid: d.closedByUid } : {}),
            ...(typeof d.closedByName === 'string' && d.closedByName ? { closedByName: d.closedByName } : {}),
            ...(typeof d.reopenedAt === 'string' && d.reopenedAt ? { reopenedAt: d.reopenedAt } : {}),
            ...(typeof d.reopenedByUid === 'string' && d.reopenedByUid ? { reopenedByUid: d.reopenedByUid } : {}),
            ...(typeof d.reopenedByName === 'string' && d.reopenedByName ? { reopenedByName: d.reopenedByName } : {}),
            ...(Array.isArray(d.outcomeHistory) ? { outcomeHistory: d.outcomeHistory } : {}),
            deletedAt: sanitizeDeletedAt(d.deletedAt),
            createdAt: preserveDate(d.createdAt),
            updatedAt: preserveDate(d.updatedAt),
          };
        });

      const nextActivities: Activity[] = (Array.isArray(snap.activities) ? snap.activities : [])
        .map((a) => ({
          id: safeId(a.id, 'act'),
          ownerId: a.ownerId || uid,
          ownerName: a.ownerName || ownerName,
          type: pickEnum(a.type, ACTIVITY_TYPES, 'Note'),
          subject: clampString(a.subject || 'Activity', FIELD_LIMITS.subject) || 'Activity',
          body: clampString(a.body || '', FIELD_LIMITS.activityBody),
          status: a.status === 'Completed' ? 'Completed' : 'Open',
          priority: pickEnum(a.priority, PRIORITIES, 'Medium'),
          dueDate: clampString(a.dueDate || todayISO(), 20) || todayISO(),
          ...(typeof a.meetingTime === 'string' && /^\d{2}:\d{2}$/.test(a.meetingTime.trim())
            ? { meetingTime: a.meetingTime.trim() }
            : {}),
          ...(typeof a.meetingLink === 'string' && a.meetingLink.trim() && sanitizeMeetingUrl(a.meetingLink).valid
            ? { meetingLink: sanitizeMeetingUrl(a.meetingLink).normalizedUrl }
            : {}),
          ...(typeof a.clientRequestId === 'string' && a.clientRequestId.trim()
            ? { clientRequestId: a.clientRequestId.trim().slice(0, 128) }
            : {}),
          outcome: clampString(a.outcome || '', FIELD_LIMITS.outcome),
          contactId: clampString(a.contactId || '', 128),
          contactName: clampString(a.contactName || '', FIELD_LIMITS.companyName),
          companyId: clampString(a.companyId || '', 128),
          companyName: clampString(a.companyName || '', FIELD_LIMITS.companyName),
          dealId: clampString(a.dealId || '', 128),
          dealTitle: clampString(a.dealTitle || '', FIELD_LIMITS.title),
          deletedAt: sanitizeDeletedAt(a.deletedAt),
          createdAt: preserveDate(a.createdAt),
          updatedAt: preserveDate(a.updatedAt),
        }));

      const nextCampaigns: Campaign[] = (Array.isArray(snap.campaigns) ? snap.campaigns : [])
        .map((c) => ({
          id: safeId(c.id, 'cmpn'),
          ownerId: c.ownerId || uid,
          ownerName: c.ownerName || ownerName,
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
          createdAt: preserveDate(c.createdAt),
          updatedAt: preserveDate(c.updatedAt),
        }));

      const nextQuotes: Quote[] = (Array.isArray(snap.quotes) ? snap.quotes : [])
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
            ownerId: q.ownerId || uid,
            ownerName: q.ownerName || ownerName,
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
            createdAt: preserveDate(q.createdAt),
            updatedAt: preserveDate(q.updatedAt),
          };
        });

      const nextBookings: BookingLink[] = (Array.isArray(snap.bookingLinks) ? snap.bookingLinks : [])
        .map((b) => ({
          id: safeId(b.id, 'bk'),
          ownerId: b.ownerId || uid,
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
          createdAt: preserveDate(b.createdAt),
          updatedAt: preserveDate(b.updatedAt),
        }));

      const nextTeamMembers: TeamMember[] = (Array.isArray(snap.teamMembers) ? snap.teamMembers : [])
        .map((m) => ({
          id: safeId(m.id, 'tm'),
          ownerId: m.ownerId || uid,
          name: clampString(m.name || 'Team Member', FIELD_LIMITS.ownerName) || 'Team Member',
          email: clampString(m.email || 'member@example.com', FIELD_LIMITS.email) || 'member@example.com',
          role: pickEnum(m.role, TEAM_ROLES, 'Sales Rep'),
          monthlyQuota: Math.max(0, Math.min(100000000, Number(m.monthlyQuota) || 0)),
          active: Boolean(m.active),
          createdAt: preserveDate(m.createdAt),
          updatedAt: preserveDate(m.updatedAt),
        }));

      // Deduplicate IDs safely before persisting to PostgreSQL
      const dedupeById = <T extends { id: string }>(arr: T[]): T[] => {
        const seen = new Map<string, T>();
        for (const item of arr) {
          if (item && item.id) seen.set(item.id, item);
        }
        return Array.from(seen.values());
      };
      const cleanCompanies = dedupeById(nextCompanies);
      const cleanContacts = dedupeById(nextContacts);
      const cleanDeals = dedupeById(nextDeals);
      const cleanActivities = dedupeById(nextActivities);
      const cleanCampaigns = dedupeById(nextCampaigns);
      const cleanQuotes = dedupeById(nextQuotes);
      const cleanBookings = dedupeById(nextBookings);
      const cleanTeamMembers = dedupeById(nextTeamMembers);
      const cleanAuditLogs = Array.isArray(snap.auditLogs)
        ? dedupeById(
            snap.auditLogs.map((l) => ({
              ...l,
              createdAt: l.createdAt ? toDate(l.createdAt) : now,
            }))
          )
        : [];
      const cleanHistory: CrmHistoryEvent[] = Array.isArray(snap.crmHistory)
        ? Array.from(
            new Map(
              snap.crmHistory
                .filter((h) => h && typeof h.eventKey === 'string' && h.eventKey.trim() !== '')
                .map((h) => [h.eventKey, h])
            ).values()
          )
        : [];
      const cleanTeamSettings = snap.teamSettings
        ? { ...getDefaultTeamSettings(), ...snap.teamSettings }
        : null;
      const cleanTeamNotifications = Array.isArray(snap.teamNotifications)
        ? dedupeById(snap.teamNotifications)
        : [];
      const cleanTeamActivity = Array.isArray(snap.teamActivity)
        ? dedupeById(snap.teamActivity)
        : [];

      const cleanAutomations: AutomationRule[] = Array.isArray(snap.automations)
        ? dedupeById(
            snap.automations
              .filter((a): a is NonNullable<typeof a> => Boolean(a && typeof a === 'object' && a.id))
              .map((a) => ({
                ...a,
                id: safeId(a.id, 'auto'),
                ownerId: a.ownerId || uid,
                lastRunAt: a.lastRunAt ? toDate(a.lastRunAt) : a.lastRunAt ?? null,
                createdAt: a.createdAt ? toDate(a.createdAt) : now,
                updatedAt: a.updatedAt ? toDate(a.updatedAt) : now,
              }))
          )
        : [];
      const cleanOutboundWebhooks: OutboundWebhookConfig[] = Array.isArray(snap.outboundWebhooks)
        ? dedupeById(
            snap.outboundWebhooks
              .filter((w): w is NonNullable<typeof w> => Boolean(w && typeof w === 'object' && w.id))
              .map((w) => ({
                ...w,
                id: safeId(w.id, 'whk'),
                ownerId: w.ownerId || uid,
                lastTriggeredAt: w.lastTriggeredAt ? toDate(w.lastTriggeredAt) : null,
                createdAt: w.createdAt ? toDate(w.createdAt) : now,
                updatedAt: w.updatedAt ? toDate(w.updatedAt) : now,
              }))
          )
        : [];

      if (user && !isDemoMode) {
        const restoreStamp = createLogicalActionId('rst_bak');
        const wsTargetId = activeWorkspaceId || workspace?.id || uid;
        const restoreInputs: DirectCommitInput[] = [
          {
            entityType: 'workspace',
            operation: 'update',
            recordId: wsTargetId,
            payload: stripDatesToJsonPayload({
              ...(workspace ? (workspace as unknown as Record<string, unknown>) : {}),
              ...nextWsPatch,
              id: wsTargetId,
              updatedAt: now.toISOString(),
            }),
            idempotencyKey: buildDeterministicIdempotencyKey([
              'restore_ws',
              workspaceKey,
              restoreStamp,
              wsTargetId,
            ]),
          },
          ...cleanCompanies.map((rec) => ({
            entityType: 'company' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_cmp', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanContacts.map((rec) => ({
            entityType: 'contact' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_cnt', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanDeals.map((rec) => ({
            entityType: 'deal' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_deal', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanActivities.map((rec) => ({
            entityType: 'activity' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_act', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanCampaigns.map((rec) => ({
            entityType: 'campaign' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_camp', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanQuotes.map((rec) => ({
            entityType: 'quote' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_qt', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanBookings.map((rec) => ({
            entityType: 'bookingLink' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_bk', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanAutomations.map((rec) => ({
            entityType: 'automations' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_auto', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanOutboundWebhooks.map((rec) => ({
            entityType: 'outboundWebhooks' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_whk', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanTeamMembers.map((rec) => ({
            entityType: 'teamMember' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_tm', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanAuditLogs.map((rec) => ({
            entityType: 'auditLog' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_log', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanHistory.map((rec) => ({
            entityType: 'crmHistory' as const,
            operation: 'create' as const,
            recordId: rec.eventKey,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_hist', workspaceKey, restoreStamp, rec.eventKey]),
          })),
          ...(cleanTeamSettings
            ? [
                {
                  entityType: 'teamSettings' as const,
                  operation: 'settings_update' as const,
                  recordId: 'team_settings',
                  payload: stripDatesToJsonPayload(cleanTeamSettings as unknown as Record<string, unknown>),
                  idempotencyKey: buildDeterministicIdempotencyKey(['restore_tset', workspaceKey, restoreStamp]),
                },
              ]
            : []),
          ...cleanTeamNotifications.map((rec) => ({
            entityType: 'teamNotifications' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_tnot', workspaceKey, restoreStamp, rec.id]),
          })),
          ...cleanTeamActivity.map((rec) => ({
            entityType: 'teamActivity' as const,
            operation: 'create' as const,
            recordId: rec.id,
            payload: stripDatesToJsonPayload(rec as unknown as Record<string, unknown>),
            idempotencyKey: buildDeterministicIdempotencyKey(['restore_tact', workspaceKey, restoreStamp, rec.id]),
          })),
        ];

        const batchRes = await commitDirectBatchOperations(restoreInputs);
        if (!batchRes.allConfirmed) {
          throw new Error(
            batchRes.error ||
              `Workspace restore incomplete: confirmed ${batchRes.confirmedCount} of ${restoreInputs.length} records in PostgreSQL.`
          );
        }
      }

      setCompanies(cleanCompanies);
      setContacts(cleanContacts);
      setDeals(cleanDeals);
      setActivities(cleanActivities);
      setCampaigns(cleanCampaigns);
      setQuotes(cleanQuotes);
      setAutomations(cleanAutomations);
      setBookingLinks(cleanBookings);
      setTeamMembers(cleanTeamMembers);
      if (Array.isArray(snap.outboundWebhooks)) {
        setOutboundWebhooks(cleanOutboundWebhooks);
      }
      if (Array.isArray(snap.auditLogs)) {
        setAuditLogs(cleanAuditLogs);
      }
      if (Array.isArray(snap.crmHistory)) {
        setCrmHistoryEvents(cleanHistory);
      }
      if (cleanTeamSettings) {
        setTeamSettings(cleanTeamSettings);
      }
      if (Array.isArray(snap.teamNotifications)) {
        setTeamNotifications(cleanTeamNotifications);
      }
      if (Array.isArray(snap.teamActivity)) {
        setTeamActivity(cleanTeamActivity);
      }
      if (workspace) {
        const nextWs = { ...workspace, ...nextWsPatch, updatedAt: now };
        latestCrmStateRef.current = {
          ...latestCrmStateRef.current,
          workspace: nextWs,
          companies: cleanCompanies,
          contacts: cleanContacts,
          deals: cleanDeals,
          activities: cleanActivities,
          campaigns: cleanCampaigns,
          quotes: cleanQuotes,
          automations: cleanAutomations,
          bookingLinks: cleanBookings,
          teamMembers: cleanTeamMembers,
          ...(Array.isArray(snap.outboundWebhooks) ? { outboundWebhooks: cleanOutboundWebhooks } : {}),
          ...(Array.isArray(snap.auditLogs) ? { auditLogs: cleanAuditLogs } : {}),
          ...(Array.isArray(snap.crmHistory) ? { crmHistoryEvents: cleanHistory } : {}),
          ...(cleanTeamSettings ? { teamSettings: cleanTeamSettings } : {}),
          ...(Array.isArray(snap.teamNotifications) ? { teamNotifications: cleanTeamNotifications } : {}),
          ...(Array.isArray(snap.teamActivity) ? { teamActivity: cleanTeamActivity } : {}),
        };
        setWorkspace(nextWs);
      }

      const result = {
        companies: cleanCompanies.length,
        contacts: cleanContacts.length,
        deals: cleanDeals.length,
        activities: cleanActivities.length,
        quotes: cleanQuotes.length,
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
      assertActivePaidPlan,
      user,
      isDemoMode,
      activeWorkspaceId,
      workspaceKey,
      ownerName,
      workspace,
      commitDirectBatchOperations,
      recordAuditLog,
    ]
  );

  useEffect(() => {
    return onStorageQuotaChange((status) => {
      setStorageQuotaWarning(status);
    });
  }, []);

  const refreshConflictCopies = useCallback(async () => {
    if (isDemoMode) {
      setConflictCopies([]);
      setPendingSyncCount(0);
      return;
    }
    // In PostgreSQL-direct mode, pending count and conflicts come strictly from
    // onlineSaveCoordinator in-memory drafts and PostgreSQL — never legacy IndexedDB outbox.
    if (activeStorageProvider !== 'local-folder') {
      setConflictCopies([]);
      const memoryDrafts = syncControllerRef.current?.getState().pendingMemoryDraftsCount ?? 0;
      setPendingSyncCount(memoryDrafts);
      return;
    }
    const [conflicts, queued] = await Promise.all([
      listConflictCopies(workspaceKey).catch(() => []),
      getPendingSyncOperations(workspaceKey).catch(() => []),
    ]);
    setConflictCopies(conflicts);
    setPendingSyncCount(queued.length);
  }, [isDemoMode, activeStorageProvider, workspaceKey]);

  useEffect(() => {
    void refreshConflictCopies();
  }, [refreshConflictCopies]);

  const restoreConflictCopy = useCallback<CrmActions['restoreConflictCopy']>(
    async (id) => {
      const target = conflictCopies.find((c) => c.id === id);
      if (!target) return;
      await restoreWorkspaceBackup(target.snapshot);
      await deleteConflictCopy(id);
      setConflictCopies((prev) => prev.filter((c) => c.id !== id));
    },
    [conflictCopies, restoreWorkspaceBackup]
  );

  const dismissConflictCopy = useCallback<CrmActions['dismissConflictCopy']>(async (id) => {
    await deleteConflictCopy(id);
    setConflictCopies((prev) => prev.filter((c) => c.id !== id));
  }, []);

  const dismissStorageQuotaWarning = useCallback<CrmActions['dismissStorageQuotaWarning']>(() => {
    clearStorageQuotaWarning();
  }, []);

  const dismissLocalCacheError = useCallback<CrmActions['dismissLocalCacheError']>(() => {
    setLocalCacheError(null);
  }, []);

  const mapByosErrorToSyncStatus = useCallback((err: unknown): SyncStatus => {
    if (err instanceof StorageAuthExpiredError) return 'needs-reconnect';
    if (err instanceof ByosTransportError) {
      if (err.code === 'auth_expired') return 'needs-reconnect';
      if (err.code === 'conflict') return 'conflict';
      if (err.code === 'read_only') return 'read-only';
      if (err.code === 'quota_exceeded') return 'quota-exceeded';
    }
    return 'error';
  }, []);

  const handleLegacyDetected = useCallback((discovery: FolderDiscoveryResult) => {
    if (!discovery.legacySnapshot) return;
    const snap = discovery.legacySnapshot;
    const fileName = discovery.legacyFileName || 'veylo-crm-data.json';
    pendingLegacySnapshotRef.current = { snapshot: snap, fileName };
    setPendingLegacyMigration({
      detected: true,
      legacyFileName: fileName,
      sourcePath: `Veylo CRM/${fileName}`,
      recordCounts: {
        companies: Array.isArray(snap.companies) ? snap.companies.length : 0,
        contacts: Array.isArray(snap.contacts) ? snap.contacts.length : 0,
        deals: Array.isArray(snap.deals) ? snap.deals.length : 0,
        activities: Array.isArray(snap.activities) ? snap.activities.length : 0,
        quotes: Array.isArray(snap.quotes) ? snap.quotes.length : 0,
        campaigns: Array.isArray(snap.campaigns) ? snap.campaigns.length : 0,
      },
      workspaceIdMatch: discovery.workspaceIdMatch,
      status: 'prompt',
    });
  }, []);

  const makePartitionedProvider = useCallback(
    (id: StorageProviderId): PartitionedStorageProvider =>
      createPartitionedStorageProvider({
        providerId: id,
        workspaceId: activeWorkspaceId || user?.uid || 'local',
        localPartitionKey: workspaceKey,
        accountId: user?.uid,
        fetchImpl: fetch,
        onLegacyDetected: handleLegacyDetected,
      }),
    [activeWorkspaceId, workspaceKey, user?.uid, handleLegacyDetected]
  );

  // Silently hydrate Google Drive access_token from server-side encrypted refresh_token on page reload
  const googleSilentRefreshKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      isDemoMode ||
      !authReady ||
      !user ||
      !workspace?.storageConnected ||
      activeStorageProvider !== 'google-drive' ||
      getValidGoogleToken()
    ) {
      return;
    }
    const key = `${user.uid}:${workspace.id}`;
    if (googleSilentRefreshKeyRef.current === key) return;
    googleSilentRefreshKeyRef.current = key;

    let cancelled = false;
    void refreshGoogleDriveAccessToken()
      .then(() => {
        if (cancelled) return;
        hadConnectedByosRef.current = true;
        setSyncStatus('saved');
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : '';
        const isAuthOrTokenMissing =
          /not connected|offline refresh|revoked|expired|invalid_grant|GOOGLE_REFRESH_TOKEN_MISSING|GOOGLE_AUTH_REVOKED|401|404/i.test(
            msg
          );
        setSyncStatus(isAuthOrTokenMissing ? 'needs-reconnect' : 'error');
      });
    return () => {
      cancelled = true;
    };
  }, [isDemoMode, authReady, user, workspace?.id, workspace?.storageConnected, activeStorageProvider]);

  const applyRemoteSnapshotToState = useCallback(
    (snap: WorkspaceBackupSnapshot) => {
      const now = new Date();
      const hydrateExistingDate = (val: unknown) => (val ? toDate(val) : now);
      const defaultOwnerName = workspaceRef.current?.ownerName || 'Workspace Owner';
      const fallbackUid = user?.uid || 'local';

      const nextCompanies = Array.isArray(snap.companies)
        ? snap.companies.map((c) => ({
            ...c,
            ownerId: c.ownerId || fallbackUid,
            ownerName: c.ownerName || defaultOwnerName,
            createdAt: hydrateExistingDate(c.createdAt),
            updatedAt: hydrateExistingDate(c.updatedAt),
          }))
        : latestCrmStateRef.current.companies;

      const nextContacts = Array.isArray(snap.contacts)
        ? snap.contacts.map((c) => ({
            ...c,
            ownerId: c.ownerId || fallbackUid,
            ownerName: c.ownerName || defaultOwnerName,
            createdAt: hydrateExistingDate(c.createdAt),
            updatedAt: hydrateExistingDate(c.updatedAt),
          }))
        : latestCrmStateRef.current.contacts;

      const nextDeals = Array.isArray(snap.deals)
        ? snap.deals.map((d) => ({
            ...d,
            ownerId: d.ownerId || fallbackUid,
            ownerName: d.ownerName || defaultOwnerName,
            createdAt: hydrateExistingDate(d.createdAt),
            updatedAt: hydrateExistingDate(d.updatedAt),
          }))
        : latestCrmStateRef.current.deals;

      const nextActivities = Array.isArray(snap.activities)
        ? snap.activities.map((a) => ({
            ...a,
            ownerId: a.ownerId || fallbackUid,
            ownerName: a.ownerName || defaultOwnerName,
            createdAt: hydrateExistingDate(a.createdAt),
            updatedAt: hydrateExistingDate(a.updatedAt),
          }))
        : latestCrmStateRef.current.activities;

      const nextCampaigns = Array.isArray(snap.campaigns)
        ? snap.campaigns.map((c) => ({
            ...c,
            ownerId: c.ownerId || fallbackUid,
            ownerName: c.ownerName || defaultOwnerName,
            createdAt: hydrateExistingDate(c.createdAt),
            updatedAt: hydrateExistingDate(c.updatedAt),
          }))
        : latestCrmStateRef.current.campaigns;

      const nextQuotes = Array.isArray(snap.quotes)
        ? snap.quotes.map((q) => ({
            ...q,
            ownerId: q.ownerId || fallbackUid,
            ownerName: q.ownerName || defaultOwnerName,
            createdAt: hydrateExistingDate(q.createdAt),
            updatedAt: hydrateExistingDate(q.updatedAt),
          }))
        : latestCrmStateRef.current.quotes;

      const nextAutomations = Array.isArray(snap.automations)
        ? snap.automations.map((a) => ({
            ...a,
            ownerId: a.ownerId || fallbackUid,
            lastRunAt: a.lastRunAt ? hydrateExistingDate(a.lastRunAt) : a.lastRunAt ?? null,
            createdAt: hydrateExistingDate(a.createdAt),
            updatedAt: hydrateExistingDate(a.updatedAt),
          }))
        : latestCrmStateRef.current.automations;

      const nextBookingLinks = Array.isArray(snap.bookingLinks)
        ? snap.bookingLinks.map((b) => ({
            ...b,
            ownerId: b.ownerId || fallbackUid,
            createdAt: hydrateExistingDate(b.createdAt),
            updatedAt: hydrateExistingDate(b.updatedAt),
          }))
        : latestCrmStateRef.current.bookingLinks;

      const nextTeamMembers = Array.isArray(snap.teamMembers)
        ? snap.teamMembers.map((m) => ({
            ...m,
            ownerId: m.ownerId || fallbackUid,
            createdAt: hydrateExistingDate(m.createdAt),
            updatedAt: hydrateExistingDate(m.updatedAt),
          }))
        : latestCrmStateRef.current.teamMembers;

      const nextOutboundWebhooks = Array.isArray(snap.outboundWebhooks)
        ? snap.outboundWebhooks.map((w) => ({
            ...w,
            ownerId: w.ownerId || fallbackUid,
            lastTriggeredAt: w.lastTriggeredAt ? hydrateExistingDate(w.lastTriggeredAt) : null,
            createdAt: hydrateExistingDate(w.createdAt),
            updatedAt: hydrateExistingDate(w.updatedAt),
          }))
        : latestCrmStateRef.current.outboundWebhooks;

      const nextAuditLogs = Array.isArray(snap.auditLogs)
        ? snap.auditLogs.map((l) => ({
            ...l,
            createdAt: hydrateExistingDate(l.createdAt),
          }))
        : latestCrmStateRef.current.auditLogs;

      const nextTeamSettings = snap.teamSettings
        ? { ...getDefaultTeamSettings(), ...snap.teamSettings }
        : latestCrmStateRef.current.teamSettings;
      const nextTeamNotifications = Array.isArray(snap.teamNotifications)
        ? snap.teamNotifications
        : latestCrmStateRef.current.teamNotifications;
      const nextTeamActivity = Array.isArray(snap.teamActivity)
        ? snap.teamActivity
        : latestCrmStateRef.current.teamActivity;
      const nextCrmHistory = Array.isArray(snap.crmHistory)
        ? snap.crmHistory
        : latestCrmStateRef.current.crmHistoryEvents;

      const nextWorkspace =
        snap.workspace && workspaceRef.current
          ? {
              ...workspaceRef.current,
              ...(snap.workspace.name ? { name: snap.workspace.name } : {}),
              ...(snap.workspace.industry ? { industry: snap.workspace.industry } : {}),
              ...(snap.workspace.currency ? { currency: snap.workspace.currency } : {}),
              ...(snap.workspace.baseCurrency ? { baseCurrency: snap.workspace.baseCurrency } : {}),
              ...(typeof snap.workspace.monthlyGoal === 'number'
                ? { monthlyGoal: snap.workspace.monthlyGoal }
                : {}),
              ...(snap.workspace.interfaceMode
                ? { interfaceMode: snap.workspace.interfaceMode }
                : {}),
              ...(Array.isArray(snap.workspace.customStages)
                ? { customStages: sanitizeStages(snap.workspace.customStages) }
                : {}),
              ...(Array.isArray(snap.workspace.pipelines)
                ? {
                    pipelines: sanitizePipelines(
                      snap.workspace.pipelines,
                      snap.workspace.customStages
                    ),
                  }
                : {}),
              ...(Array.isArray(snap.workspace.customFields)
                ? { customFields: sanitizeCustomFields(snap.workspace.customFields) }
                : {}),
              ...(Array.isArray(snap.workspace.serviceCatalog)
                ? { serviceCatalog: sanitizeServiceCatalog(snap.workspace.serviceCatalog) }
                : {}),
              ...(Array.isArray(snap.workspace.savedViews)
                ? { savedViews: sanitizeSavedViews(snap.workspace.savedViews) }
                : {}),
              ...(Array.isArray(snap.workspace.fileLinks)
                ? { fileLinks: sanitizeFileLinks(snap.workspace.fileLinks) }
                : {}),
              ...(Array.isArray(snap.workspace.dashboardLayout)
                ? { dashboardLayout: sanitizeDashboardLayout(snap.workspace.dashboardLayout) }
                : {}),
              ...(typeof snap.workspace.defaultCountryCode === 'string'
                ? { defaultCountryCode: snap.workspace.defaultCountryCode }
                : {}),
              ...(snap.workspace.staffVisibilityMode
                ? { staffVisibilityMode: snap.workspace.staffVisibilityMode }
                : {}),
              ...(typeof snap.workspace.aiEnabled === 'boolean'
                ? { aiEnabled: snap.workspace.aiEnabled }
                : {}),
            }
          : workspaceRef.current;

      latestCrmStateRef.current = {
        ...latestCrmStateRef.current,
        ...(nextWorkspace ? { workspace: nextWorkspace } : {}),
        companies: nextCompanies,
        contacts: nextContacts,
        deals: nextDeals,
        activities: nextActivities,
        campaigns: nextCampaigns,
        quotes: nextQuotes,
        automations: nextAutomations,
        bookingLinks: nextBookingLinks,
        teamMembers: nextTeamMembers,
        outboundWebhooks: nextOutboundWebhooks,
        auditLogs: nextAuditLogs,
        teamSettings: nextTeamSettings,
        teamNotifications: nextTeamNotifications,
        teamActivity: nextTeamActivity,
        crmHistoryEvents: nextCrmHistory,
      };

      const normalizedSnap = buildSnapshotFromState({
        ...(nextWorkspace ? { workspace: nextWorkspace } : {}),
        companies: nextCompanies,
        contacts: nextContacts,
        deals: nextDeals,
        activities: nextActivities,
        campaigns: nextCampaigns,
        quotes: nextQuotes,
        automations: nextAutomations,
        bookingLinks: nextBookingLinks,
        teamMembers: nextTeamMembers,
        outboundWebhooks: nextOutboundWebhooks,
        auditLogs: nextAuditLogs,
        teamSettings: nextTeamSettings,
        teamNotifications: nextTeamNotifications,
        teamActivity: nextTeamActivity,
        crmHistoryEvents: nextCrmHistory,
      });
      const fp = getSnapshotFingerprint(normalizedSnap);
      remoteAppliedFingerprintsRef.current.add(fp);
      if (remoteAppliedFingerprintsRef.current.size > 20) {
        const first = remoteAppliedFingerprintsRef.current.values().next().value;
        if (first) remoteAppliedFingerprintsRef.current.delete(first);
      }
      baselineSnapshotRef.current = { workspaceKey, fingerprint: fp };

      setCompanies(nextCompanies);
      setContacts(nextContacts);
      setDeals(nextDeals);
      setActivities(nextActivities);
      setCampaigns(nextCampaigns);
      setQuotes(nextQuotes);
      setAutomations(nextAutomations);
      setBookingLinks(nextBookingLinks);
      setTeamMembers(nextTeamMembers);
      setOutboundWebhooks(nextOutboundWebhooks);
      setAuditLogs(nextAuditLogs);
      setTeamSettings(nextTeamSettings);
      setTeamNotifications(nextTeamNotifications);
      setTeamActivity(nextTeamActivity);
      setCrmHistoryEvents(nextCrmHistory);
      if (nextWorkspace) {
        setWorkspace(nextWorkspace);
      }
    },
    [buildSnapshotFromState, user?.uid, workspaceKey]
  );

  // Initialize active StorageProvider + local-folder AutoSync Controller
  useEffect(() => {
    autoSyncRef.current?.destroy();
    if (isDemoMode) {
      autoSyncRef.current = null;
      setHasByosUnsyncedChanges(false);
      setSyncStatus('idle');
      return;
    }

    // Legacy SQLite/OPFS store is retained strictly for read-only migration inventory.
    // Do NOT initialize SQLite as the active CRM storage engine.

    const existingSameProvider =
      storageProviderRef.current?.id === activeStorageProvider
        ? storageProviderRef.current
        : null;
    const provider = existingSameProvider ?? makePartitionedProvider(activeStorageProvider);
    storageProviderRef.current = provider;
    if (provider.isConnected() && activeStorageProvider !== 'none') {
      hadConnectedByosRef.current = true;
      setSyncStatus(provider.getSyncStatus());
    } else if (workspace?.storageConnected && activeStorageProvider !== 'none') {
      setSyncStatus('needs-reconnect');
    } else {
      hadConnectedByosRef.current = false;
      setSyncStatus('saved');
    }

    if (activeStorageProvider === 'local-folder') {
      const controller = createAutoSyncController({
        workspaceKey,
        provider,
        debounceMs: 5000,
        initialPaused: byosSyncPausedRef.current,
        onStatusChange: (nextStatus) => {
          setSyncStatus(nextStatus);
        },
        onUnsyncedChange: (dirty) => {
          setHasByosUnsyncedChanges(dirty);
        },
        onConflictSaved: (conflict) => {
          setConflictCopies((prev) => [conflict, ...prev.filter((c) => c.id !== conflict.id)]);
        },
      });
      autoSyncRef.current = controller;
      setHasByosUnsyncedChanges(controller.hasUnsyncedChanges());
    } else {
      autoSyncRef.current = null;
    }

    return () => {
      autoSyncRef.current?.destroy();
      autoSyncRef.current = null;
    };
  }, [
    workspaceKey,
    activeStorageProvider,
    isDemoMode,
    makePartitionedProvider,
    workspace?.storageConnected,
  ]);

  const applyRemoteSnapshotToStateRef = useRef(applyRemoteSnapshotToState);
  applyRemoteSnapshotToStateRef.current = applyRemoteSnapshotToState;

  // Initialize direct PostgreSQL + SSE Sync Controller (Stage 1: zero SQLite/IndexedDB CRM path)
  useEffect(() => {
    // Clear workspace-specific transient sync/conflict state immediately on workspace switch or sign-out
    setSyncUiState({
      detailedState: 'restoring',
      storageEngine: 'postgres-direct',
      pendingOutboxCount: 0,
      lastAcceptedSeqNo: 0,
      lastVerifiedSeqWatermark: 0,
      lastVerifiedBackupAt: null,
      lastVerifiedProvider: null,
      archiveDueAt: null,
      msUntilArchival: null,
      archivalStatus: 'idle',
      archivalError: null,
      postgresAvailable: true,
      sseConnected: false,
      openConflicts: [],
      restoreError: null,
      pendingMemoryDraftsCount: 0,
    });
    setPendingSyncCount(0);
    setHasByosUnsyncedChanges(false);

    if (isDemoMode || !authReady || !user || !activeWorkspaceId || readyWorkspaceId !== activeWorkspaceId) {
      if (syncControllerRef.current) {
        syncControllerRef.current.destroy();
        syncControllerRef.current = null;
      }
      return;
    }

    const syncController = new WorkspaceSyncController({
      workspaceId: activeWorkspaceId,
      workspaceKey,
      storageProvider: activeStorageProviderRef.current,
      directPostgresMode: true,
      getAuthHeaders: () => getAuthRequestHeaders({ 'X-Workspace-Id': activeWorkspaceId }),
      onRemoteStateApplied: (remoteSnap) => {
        applyRemoteSnapshotToStateRef.current(remoteSnap);
      },
      onSessionInvalidated: (reason) => {
        if (reason === 'permissions_changed') {
          loadedTeamScopesRef.current.clear();
          if (accessContextRef.current.isCompanyStaff) {
            void ensureTeamHubLoadedRef.current?.('permissions', true).catch(() => undefined);
          } else {
            void ensureTeamHubLoadedRef.current?.('members', true).catch(() => undefined);
          }
          return;
        }
        if (reason === 'access_revoked' || reason === 'workspace_removed') {
          clearSessionReadCaches();
          void refreshWorkspaceBillingRef.current?.({ refreshTeamHub: false }).catch(() => undefined);
        }
      },
      onSyncUiStateChange: (nextUi) => {
        setSyncUiState(nextUi);
        const memoryDrafts = nextUi.pendingMemoryDraftsCount ?? nextUi.pendingOutboxCount;
        setPendingSyncCount(memoryDrafts);
        setHasByosUnsyncedChanges(memoryDrafts > 0);
        if (nextUi.postgresAvailable) {
          setLocalCacheError(null);
        }
        // Only reflect remote storage status when a BYOS provider is actually connected.
        // PostgreSQL record conflicts live strictly in syncUiState.openConflicts (never as a
        // false "Storage Sync Conflict Detected" warning when Google Drive is disconnected).
        const byosConnected =
          Boolean(workspaceRef.current?.storageConnected) &&
          activeStorageProviderRef.current !== 'none';
        if (nextUi.detailedState === 'conflict') {
          if (byosConnected) {
            setSyncStatus('conflict');
          } else {
            setSyncStatus('saved');
          }
        } else if (nextUi.detailedState === 'drive-needs-reconnect') {
          setSyncStatus(byosConnected ? 'needs-reconnect' : 'saved');
        } else if (
          nextUi.detailedState === 'archiving' ||
          nextUi.detailedState === 'verifying-backup' ||
          nextUi.detailedState === 'restoring'
        ) {
          if (byosConnected) {
            setSyncStatus('syncing');
          }
        } else if (
          nextUi.detailedState === 'backed-up' ||
          nextUi.detailedState === 'shared-team' ||
          nextUi.detailedState === 'waiting-archive'
        ) {
          setSyncStatus('saved');
        } else if (nextUi.detailedState === 'pg-unavailable') {
          setSyncStatus(
            typeof navigator !== 'undefined' && !navigator.onLine ? 'offline-queued' : 'error'
          );
        } else if (memoryDrafts > 0) {
          setSyncStatus('offline-queued');
        } else if (nextUi.postgresAvailable) {
          setSyncStatus('saved');
        }
      },
    });

    syncControllerRef.current = syncController;
    void syncController.initializeAndRestore();

    return () => {
      syncController.destroy();
      if (syncControllerRef.current === syncController) {
        syncControllerRef.current = null;
      }
    };
  }, [
    workspaceKey,
    activeWorkspaceId,
    readyWorkspaceId,
    isDemoMode,
    authReady,
    user?.uid,
  ]);

  // Keep storageProvider updated on the active sync controller without destroying revisions or SSE state
  useEffect(() => {
    syncControllerRef.current?.updateStorageProvider(activeStorageProvider);
    if (activeStorageProvider === 'none') {
      byosSyncPausedRef.current = false;
      setByosSyncPaused(false);
      setByosSyncPausedReason(null);
    }
  }, [activeStorageProvider]);

  // Hydrate server Cloud BYOS status + attachments and durable IndexedDB orphan queue across refresh/login
  useEffect(() => {
    if (isDemoMode) {
      setAttachmentOrphans([]);
      setServerBrokerStatus({ connected: null, provider: null });
      return;
    }
    let cancelled = false;
    void listAttachmentOrphanRecoveries(workspaceKey)
      .then((orphans) => {
        if (!cancelled) setAttachmentOrphans(orphans);
      })
      .catch(() => undefined);

    if (!authReady || !user || !activeWorkspaceId) {
      setServerBrokerStatus({ connected: null, provider: null });
      return () => {
        cancelled = true;
      };
    }

    const wsId = activeWorkspaceId;
    async function hydrateServerByosAndAttachments() {
      const headers = await getAuthRequestHeaders();
      if (!headers.Authorization || cancelled) return;
      try {
        const statusResp = await fetch(`/api/byos/${encodeURIComponent(wsId)}/status`, { headers });
        if (statusResp.ok) {
          const statusData = (await statusResp.json()) as {
            connected?: boolean;
            activeProvider?: StorageProviderId | null;
            byosStage?: 1 | 2;
            driveProvisioning?: unknown;
          };
          if (cancelled) return;
          const brokerConnected = Boolean(statusData.connected);
          const brokerProvider = statusData.activeProvider ?? null;
          const stage: 1 | 2 =
            statusData.byosStage ?? (statusData.driveProvisioning ? 2 : 1);
          setWorkspaceByosStage(wsId, stage);
          if (brokerConnected) {
            const filesUrl =
              stage === 2
                ? `/api/byos/${encodeURIComponent(wsId)}/drive/files?includeShared=true`
                : `/api/workspaces/${encodeURIComponent(wsId)}/byos/files`;
            const filesResp = await fetch(filesUrl, { headers });
            if (filesResp.ok) {
              const filesJson = (await filesResp.json()) as {
                files?: CrmFileLink[];
                fileLinks?: CrmFileLink[];
                manifestVersionToken?: string | null;
              };
              const rawFiles = filesJson.fileLinks || filesJson.files;
              if (!cancelled && Array.isArray(rawFiles)) {
                const sanitized = sanitizeFileLinks(rawFiles);
                if (typeof filesJson.manifestVersionToken === 'string') {
                  storageProviderRef.current?.setLastManifestVersionToken(
                    filesJson.manifestVersionToken
                  );
                }
                setWorkspace((prev) =>
                  prev && prev.id === wsId ? { ...prev, fileLinks: sanitized } : prev
                );
              }
            }
          }
        }
      } catch {
        // Non-fatal while offline
      }
    }

    void hydrateServerByosAndAttachments();
    return () => {
      cancelled = true;
    };
  }, [isDemoMode, authReady, user, activeWorkspaceId, workspaceKey, activeStorageProvider, workspace?.storageConnected]);

  // Recompute BYOS connection status dynamically (including Local Folder permission checks and online/offline transitions)
  useEffect(() => {
    let cancelled = false;
    const refreshConnection = () => {
      void resolveByosConnectionState({
        activeProviderId: activeStorageProvider,
        workspaceId: workspaceKey,
        isDemoMode,
        serverBrokerConnected: serverBrokerStatus.connected,
        serverBrokerProvider: serverBrokerStatus.provider,
      }).then((nextState) => {
        if (!cancelled) setByosConnectionState(nextState);
      });
    };
    refreshConnection();
    if (typeof window === 'undefined') {
      return () => {
        cancelled = true;
      };
    }
    window.addEventListener('online', refreshConnection);
    window.addEventListener('offline', refreshConnection);
    return () => {
      cancelled = true;
      window.removeEventListener('online', refreshConnection);
      window.removeEventListener('offline', refreshConnection);
    };
  }, [activeStorageProvider, workspaceKey, isDemoMode, serverBrokerStatus, syncStatus]);

  // Local-folder desktop mode only: normal online CRM mutations commit directly to PostgreSQL
  // via enqueueByosOperation -> WorkspaceSyncController.commitDirectOperation() (no SQLite/OPFS diff queue).
  useEffect(() => {
    if (isDemoMode || !workspace || loadingData || seeding || hydrating) {
      baselineSnapshotRef.current = null;
      return;
    }
    if (user && !isPassActiveRef.current) {
      return;
    }
    if (activeStorageProvider !== 'local-folder' || !autoSyncRef.current) {
      return;
    }
    const snapshot = buildSnapshotPure();
    const fingerprint = getSnapshotFingerprint(snapshot);
    if (remoteAppliedFingerprintsRef.current.has(fingerprint)) {
      remoteAppliedFingerprintsRef.current.delete(fingerprint);
      baselineSnapshotRef.current = { workspaceKey, fingerprint };
      return;
    }
    const prev = baselineSnapshotRef.current;
    if (!prev || prev.workspaceKey !== workspaceKey) {
      baselineSnapshotRef.current = { workspaceKey, fingerprint };
      return;
    }
    if (prev.fingerprint === fingerprint) {
      return;
    }
    baselineSnapshotRef.current = { workspaceKey, fingerprint };
    void autoSyncRef.current.scheduleSave(snapshot).catch((err) => {
      if (err instanceof LocalStorageQuotaError || err instanceof LocalStorageUnavailableError) {
        setLocalCacheError(err.message);
      }
    });
  }, [
    isDemoMode,
    workspace,
    workspaceKey,
    activeStorageProvider,
    buildSnapshotPure,
    loadingData,
    seeding,
    hydrating,
    user,
  ]);

  // Attach browser beforeunload close-tab warning strictly as a warning (never triggers async persistence)
  useEffect(() => {
    if (isDemoMode) return;
    return attachUnsavedChangesGuard({
      hasUnsyncedChanges,
    });
  }, [isDemoMode, hasUnsyncedChanges]);

  // On reconnect or tab focus, only recheck connectivity when unhealthy or pending recovery (never storm /sync/restore on healthy tabs)
  useEffect(() => {
    if (!user || isDemoMode) return;
    const handleOnlineOrVisible = (ev?: Event) => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      const ctrl = syncControllerRef.current;
      if (!ctrl) return;
      const st = ctrl.getState();
      const needsRecovery =
        !st.hasCompletedInitialRestore ||
        !st.postgresAvailable ||
        Boolean(st.restoreError) ||
        st.pendingMemoryDraftsCount > 0;
      if (ev?.type === 'online' || needsRecovery) {
        ctrl.retryConnection();
      }
    };
    window.addEventListener('online', handleOnlineOrVisible);
    document.addEventListener('visibilitychange', handleOnlineOrVisible);
    return () => {
      window.removeEventListener('online', handleOnlineOrVisible);
      document.removeEventListener('visibilitychange', handleOnlineOrVisible);
    };
  }, [user, isDemoMode]);

  const setStorageProvider = useCallback<CrmActions['setStorageProvider']>(
    (id) => {
      if (!canManageStorageConnections(accessContext)) {
        throw new Error('Only Company Admins can switch the primary storage provider.');
      }
      const existingConnected =
        activeStorageProvider !== 'none' &&
        (Boolean(workspace?.storageConnected) ||
          Boolean(serverBrokerStatus.connected) ||
          makePartitionedProvider(activeStorageProvider).isConnected());
      if (existingConnected && id !== activeStorageProvider && id !== 'none') {
        throw new Error(
          `Disconnect ${activeStorageProvider} before switching to ${id}. Only one BYOS provider can be active at a time.`
        );
      }
      setActiveStorageProvider(id);
      const isNowConnected = id !== 'none' && makePartitionedProvider(id).isConnected();
      if (workspace) {
        void updateWorkspace({
          storageProvider: id,
          storageConnected: isNowConnected,
        });
      }
    },
    [
      accessContext,
      activeStorageProvider,
      serverBrokerStatus.connected,
      workspace,
      updateWorkspace,
      makePartitionedProvider,
    ]
  );

  const handleMigrationOutcome = useCallback(
    async (result: ResumableMigrationResult) => {
      setMigrationState(result.migrationState || null);
      if (result.conflictRecord) {
        setConflictCopies((prev) => [
          result.conflictRecord!,
          ...prev.filter((c) => c.id !== result.conflictRecord!.id),
        ]);
      }
      if (result.status === 'conflict' && result.remoteSnapshot) {
        baselineSnapshotRef.current = null;
        await restoreWorkspaceBackup(result.remoteSnapshot);
        if (activeStorageProviderRef.current !== 'none' && workspaceRef.current?.storageConnected) {
          setSyncStatus('conflict');
        }
        const remaining = await getPendingSyncOperations(workspaceKey).catch(() => []);
        setPendingSyncCount(remaining.length);
        return;
      }
      if (result.resolvedAction === 'loaded-remote' && result.remoteSnapshot) {
        baselineSnapshotRef.current = null;
        await restoreWorkspaceBackup(result.remoteSnapshot);
        setHasByosUnsyncedChanges(false);
        setPendingSyncCount(0);
        setSyncStatus('saved');
        return;
      }
      if (result.status === 'completed') {
        const remaining = await getPendingSyncOperations(workspaceKey).catch(() => []);
        setPendingSyncCount(remaining.length);
        setHasByosUnsyncedChanges(remaining.length > 0);
        setSyncStatus(remaining.length > 0 ? 'offline-queued' : 'saved');
        return;
      }
      if (result.error) {
        throw new Error(result.error);
      }
    },
    [restoreWorkspaceBackup, workspaceKey]
  );

  const connectStorageProvider = useCallback<CrmActions['connectStorageProvider']>(
    async (id, options) => {
      assertActivePaidPlan('connect or sync BYOS cloud storage');
      if (!canManageStorageConnections(accessContext)) {
        throw new Error('Only Company Admins can connect primary storage providers.');
      }
      if (id === 'none') return;

      const currentBrokerProvider =
        serverBrokerStatus.provider && serverBrokerStatus.provider !== 'none'
          ? serverBrokerStatus.provider
          : null;
      const currentActiveProvider =
        activeStorageProvider !== 'none' &&
        (Boolean(workspace?.storageConnected) ||
          Boolean(serverBrokerStatus.connected) ||
          makePartitionedProvider(activeStorageProvider).isConnected())
          ? activeStorageProvider
          : currentBrokerProvider;

      if (currentActiveProvider && currentActiveProvider !== id) {
        throw new Error(
          `${currentActiveProvider} is currently connected as your workspace BYOS provider. Only one BYOS provider can be active at a time. Disconnect ${currentActiveProvider} first before connecting ${id}.`
        );
      }

      const provider =
        storageProviderRef.current?.id === id
          ? storageProviderRef.current
          : makePartitionedProvider(id);
      await provider.connect(options);

      if (id === 'local-folder' && user && activeWorkspaceId) {
        const authHeaders = await getAuthRequestHeaders({ 'X-Workspace-Id': activeWorkspaceId }).catch(
          (): Record<string, string> => ({})
        );
        if (authHeaders.Authorization || authHeaders.authorization) {
          const resp = await fetch('/api/byos/local-folder/connect', {
            method: 'POST',
            headers: {
              ...authHeaders,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              workspaceId: activeWorkspaceId,
              deviceLabel: typeof navigator !== 'undefined' ? navigator.platform || 'Local Device' : 'Local Device',
            }),
          }).catch(() => null);
          if (resp && !resp.ok) {
            const payload = (await resp.json().catch(() => ({}))) as { error?: string };
            await provider.disconnect().catch(() => undefined);
            throw new Error(payload.error || 'Another BYOS storage provider is already active.');
          }
        }
      }

      storageProviderRef.current = provider;
      hadConnectedByosRef.current = true;
      setActiveStorageProvider(id);
      if (id === 'local-folder') {
        setServerBrokerStatus({
          connected: false,
          provider: id,
        });
        setSyncStatus(provider.getSyncStatus());
        if (workspace) {
          await updateWorkspace({ storageProvider: id, storageConnected: true });
        }

        byosSyncPausedRef.current = false;
        setByosSyncPaused(false);
        setByosSyncPausedReason(null);
        autoSyncRef.current?.setPaused(false);

        try {
          const result = await runResumableByosMigration({
            workspaceKey,
            provider,
            localSnapshot: buildSnapshotPure(),
            onPhaseChange: (state) => {
              setMigrationState(state);
            },
          });
          await handleMigrationOutcome(result);
        } catch (err) {
          const reason =
            err instanceof Error ? err.message : 'Unable to reach local storage folder.';
          byosSyncPausedRef.current = true;
          setByosSyncPaused(true);
          setByosSyncPausedReason(reason);
          autoSyncRef.current?.setPaused(true);
          setSyncStatus(mapByosErrorToSyncStatus(err));
        }
        return;
      }

      // Stage 2 Google Drive (online-first PostgreSQL): do NOT run legacy browser-side
      // runResumableByosMigration (which writes legacy `Veylo CRM / indexes / _journal / *.meta.json`).
      // Instead, verify server-side OAuth + Stage 2 folder provisioning state directly.
      let verifiedOnServer = false;
      let serverStatusError: string | null = null;
      if (user && activeWorkspaceId) {
        try {
          const authHeaders = await getAuthRequestHeaders({ 'X-Workspace-Id': activeWorkspaceId });
          const statusResp = await fetch(
            `/api/byos/google/status?workspaceId=${encodeURIComponent(activeWorkspaceId)}`,
            { headers: authHeaders }
          );
          const statusData = (await statusResp.json().catch(() => null)) as {
            connected?: boolean;
            message?: string;
            errorCode?: string | null;
          } | null;
          verifiedOnServer = Boolean(statusResp.ok && statusData?.connected);
          if (!verifiedOnServer && statusData?.message) {
            serverStatusError = statusData.message;
          }
        } catch {
          verifiedOnServer = false;
        }
      }

      setServerBrokerStatus({
        connected: verifiedOnServer,
        provider: id,
      });
      if (workspace) {
        await updateWorkspace({ storageProvider: id, storageConnected: verifiedOnServer });
      }
      if (verifiedOnServer) {
        byosSyncPausedRef.current = false;
        setByosSyncPaused(false);
        setByosSyncPausedReason(null);
        setSyncStatus('saved');
        await syncControllerRef.current?.refreshStatus().catch(() => undefined);
      } else {
        const reason =
          serverStatusError ||
          'Google Drive token was saved, but workspace folder provisioning has not finished verifying yet.';
        byosSyncPausedRef.current = true;
        setByosSyncPaused(true);
        setByosSyncPausedReason(reason);
        setSyncStatus('needs-reconnect');
        await syncControllerRef.current?.refreshStatus().catch(() => undefined);
      }
    },
    [
      accessContext,
      activeStorageProvider,
      activeWorkspaceId,
      assertActivePaidPlan,
      serverBrokerStatus.connected,
      serverBrokerStatus.provider,
      user,
      workspace,
      updateWorkspace,
      workspaceKey,
      buildSnapshotPure,
      makePartitionedProvider,
      mapByosErrorToSyncStatus,
      handleMigrationOutcome,
    ]
  );

  const flushByosSync = useCallback<CrmActions['flushByosSync']>(async () => {
    if (isDemoMode) return true;
    try {
      if (activeStorageProvider === 'local-folder') {
        await autoSyncRef.current?.flushNow();
        const remaining = await getPendingSyncOperations(workspaceKey).catch(() => []);
        setPendingSyncCount(remaining.length);
        if (remaining.length === 0) {
          setHasByosUnsyncedChanges(false);
        }
        return remaining.length === 0;
      }
      if (syncControllerRef.current) {
        const res = await syncControllerRef.current.retryPendingDrafts();
        const remaining = syncControllerRef.current.getState().pendingMemoryDraftsCount;
        setPendingSyncCount(remaining);
        setHasByosUnsyncedChanges(remaining > 0);
        return remaining === 0 && res.failedCount === 0;
      }
      return true;
    } catch {
      return false;
    }
  }, [isDemoMode, activeStorageProvider, workspaceKey]);

  const resolveSyncConflict = useCallback<CrmActions['resolveSyncConflict']>(
    async (params) => {
      if (!syncControllerRef.current) return false;
      return syncControllerRef.current.resolveConflict(params);
    },
    []
  );

  const triggerArchiveNow = useCallback<CrmActions['triggerArchiveNow']>(async () => {
    if (!canManageStorageConnections(accessContext)) {
      return { ok: false, message: 'Only Company Admins can trigger manual cloud archival.' };
    }
    if (!syncControllerRef.current) {
      return { ok: false, message: 'Synchronization controller is not active.' };
    }
    return syncControllerRef.current.triggerArchiveNow();
  }, [accessContext]);

  const refreshSyncState = useCallback<CrmActions['refreshSyncState']>(async () => {
    const ctrl = syncControllerRef.current;
    if (!ctrl) return;
    if (ctrl.getState().pendingMemoryDraftsCount > 0) {
      await ctrl.retryPendingDrafts();
    }
    const st = ctrl.getState();
    if (!st.hasCompletedInitialRestore || !st.postgresAvailable || st.restoreError) {
      ctrl.retryConnection();
      return;
    }
    await ctrl.refreshStatus();
    if (!isDemoMode && activeWorkspaceId && activeStorageProvider === 'google-drive') {
      try {
        const headers = await getAuthRequestHeaders({ 'X-Workspace-Id': activeWorkspaceId });
        if (headers.Authorization || headers.authorization) {
          const resp = await fetch(
            `/api/byos/${encodeURIComponent(activeWorkspaceId)}/status`,
            { headers }
          );
          if (resp.ok) {
            const data = (await resp.json()) as {
              connected?: boolean;
              activeProvider?: StorageProviderId | null;
            };
            setServerBrokerStatus({
              connected: Boolean(data.connected),
              provider: data.activeProvider ?? null,
            });
          }
        }
      } catch {
        // Non-fatal while offline
      }
    }
  }, [isDemoMode, activeWorkspaceId, activeStorageProvider]);

  const getRecordRevision = useCallback<NonNullable<CrmActions['getRecordRevision']>>(
    (module, recordId) => syncControllerRef.current?.getRecordRevision(module, recordId),
    []
  );

  const retryByosSync = useCallback<CrmActions['retryByosSync']>(async () => {
    assertActivePaidPlan('retry BYOS cloud sync');
    if (!canManageStorageConnections(accessContext)) {
      throw new Error('Only Company Admins can retry primary storage sync.');
    }
    if (activeStorageProvider === 'none') return;
    setRetryingByosSync(true);
    try {
      if (activeStorageProvider === 'google-drive' && activeWorkspaceId) {
        const headers = await getAuthRequestHeaders({
          'X-Workspace-Id': activeWorkspaceId,
          'Content-Type': 'application/json',
        });
        const retryResp = await fetch(
          `/api/byos/${encodeURIComponent(activeWorkspaceId)}/drive/provision-retry`,
          { method: 'POST', headers }
        );
        const retryData = (await retryResp.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          code?: string;
        };
        if (!retryResp.ok || !retryData.ok) {
          throw new Error(
            retryData.error ||
              (retryData.code === 'DRIVE_RECONNECT_REQUIRED'
                ? 'Google Drive authorization expired. Please reconnect Google Drive.'
                : 'Unable to verify or provision workspace Google Drive folders.')
          );
        }
        setServerBrokerStatus({ connected: true, provider: 'google-drive' });
        const syncResp = await fetch(
          `/api/workspaces/${encodeURIComponent(activeWorkspaceId)}/sync/drive-sync-now`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ force: true }),
          }
        );
        if (syncResp.status === 503 && syncControllerRef.current) {
          const fallback = await syncControllerRef.current.triggerArchiveNow();
          if (!fallback.ok) {
            throw new Error(fallback.message || 'Unable to synchronize workspace data to Google Drive.');
          }
        } else {
          const syncData = (await syncResp.json().catch(() => ({}))) as {
            ok?: boolean;
            synced?: boolean;
            errorCode?: string;
            errorMessage?: string;
            error?: string;
            reconnectRequired?: boolean;
            failedCollections?: Array<{ collection?: string; error?: string }>;
          };
          if (!syncResp.ok || syncData.ok === false || syncData.synced === false) {
            const firstFailure = syncData.failedCollections?.[0]?.error;
            const detail =
              firstFailure ||
              syncData.errorMessage ||
              syncData.error ||
              (syncData.reconnectRequired || syncData.errorCode === 'DRIVE_RECONNECT_REQUIRED'
                ? 'Google Drive authorization expired. Please reconnect Google Drive.'
                : syncData.errorCode === 'SYNC_IN_PROGRESS'
                  ? 'Another Google Drive sync is already running. Please wait a moment.'
                  : 'Google Drive sync could not be verified. Changes remain safely saved in PostgreSQL.');
            throw new Error(detail);
          }
        }
        byosSyncPausedRef.current = false;
        setByosSyncPaused(false);
        setByosSyncPausedReason(null);
        setSyncStatus('saved');
        await syncControllerRef.current?.refreshStatus().catch(() => undefined);
        return;
      }

      const provider =
        storageProviderRef.current?.id === activeStorageProvider
          ? storageProviderRef.current
          : makePartitionedProvider(activeStorageProvider);
      storageProviderRef.current = provider;
      if (!provider.isConnected()) {
        await provider.connect();
      }
      byosSyncPausedRef.current = false;
      setByosSyncPaused(false);
      setByosSyncPausedReason(null);
      autoSyncRef.current?.setPaused(false);

      const result = await runResumableByosMigration({
        workspaceKey,
        provider,
        localSnapshot: buildSnapshotPure(),
        onPhaseChange: (state) => {
          setMigrationState(state);
        },
      });
      await handleMigrationOutcome(result);
    } catch (err) {
      const reason =
        err instanceof Error ? err.message : 'Unable to reach Google Drive workspace folder.';
      byosSyncPausedRef.current = true;
      setByosSyncPaused(true);
      setByosSyncPausedReason(reason);
      autoSyncRef.current?.setPaused(true);
      setSyncStatus(mapByosErrorToSyncStatus(err));
    } finally {
      setRetryingByosSync(false);
    }
  }, [
    accessContext,
    activeStorageProvider,
    activeWorkspaceId,
    assertActivePaidPlan,
    buildSnapshotPure,
    workspaceKey,
    makePartitionedProvider,
    mapByosErrorToSyncStatus,
    handleMigrationOutcome,
  ]);

  const disconnectStorageProvider = useCallback<CrmActions['disconnectStorageProvider']>(
    async (id) => {
      if (!canManageStorageConnections(accessContext)) {
        throw new Error('Only Company Admins can disconnect primary storage providers.');
      }
      const provider =
        storageProviderRef.current?.id === id
          ? storageProviderRef.current
          : makePartitionedProvider(id);
      await provider.disconnect();
      if (id === 'local-folder' && user && activeWorkspaceId) {
        const authHeaders = await getAuthRequestHeaders({ 'X-Workspace-Id': activeWorkspaceId }).catch(
          (): Record<string, string> => ({})
        );
        if (authHeaders.Authorization || authHeaders.authorization) {
          await fetch('/api/byos/local-folder/disconnect', {
            method: 'POST',
            headers: {
              ...authHeaders,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ workspaceId: activeWorkspaceId }),
          }).catch(() => undefined);
        }
      }
      hadConnectedByosRef.current = false;
      byosSyncPausedRef.current = false;
      setByosSyncPaused(false);
      setByosSyncPausedReason(null);
      autoSyncRef.current?.setPaused(false);
      setServerBrokerStatus({ connected: false, provider: null });
      setActiveStorageProvider('none');
      if (workspace) {
        await updateWorkspace({ storageProvider: 'none', storageConnected: false });
      }
      setSyncStatus('idle');
    },
    [
      accessContext,
      activeWorkspaceId,
      user,
      workspace,
      updateWorkspace,
      makePartitionedProvider,
    ]
  );

  const runLegacyMigration = useCallback<CrmActions['runLegacyMigration']>(async () => {
    const pending = pendingLegacySnapshotRef.current;
    const provider = storageProviderRef.current;
    if (!pending || !provider) {
      setPendingLegacyMigration(null);
      return;
    }
    setPendingLegacyMigration((prev) => (prev ? { ...prev, status: 'migrating', error: undefined } : prev));
    try {
      await provider.migrateLegacySnapshot(pending.snapshot, pending.fileName);
      setPendingLegacyMigration((prev) => (prev ? { ...prev, status: 'completed' } : null));
      pendingLegacySnapshotRef.current = null;
      await restoreWorkspaceBackup(pending.snapshot);
      setSyncStatus('saved');
      await recordAuditLog({
        action: 'BYOS_UPDATED',
        entityType: 'workspace',
        entityId: workspaceKey,
        entityName: `Migrated ${pending.fileName} to partitioned JSON`,
        metadata: {
          legacyFileName: pending.fileName,
          schemaVersion: 2,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Legacy migration failed.';
      setPendingLegacyMigration((prev) => (prev ? { ...prev, status: 'prompt', error: message } : null));
      throw err;
    }
  }, [workspaceKey, restoreWorkspaceBackup, recordAuditLog]);

  const dismissLegacyMigration = useCallback<CrmActions['dismissLegacyMigration']>(() => {
    pendingLegacySnapshotRef.current = null;
    setPendingLegacyMigration((prev) => (prev ? { ...prev, status: 'dismissed' } : null));
  }, []);

  const setEmailProvider = useCallback<CrmActions['setEmailProvider']>((id) => {
    setActiveEmailProvider(id);
  }, []);

  const deleteWorkspace = useCallback<CrmActions['deleteWorkspace']>(
    async (options) => {
      const isOwner = Boolean(
        workspace &&
          (workspace.ownerId === user?.uid ||
            workspace.ownerUid === user?.uid ||
            workspace.id === user?.uid)
      );
      const requestedScope = options?.scope || (isOwner ? 'workspace' : 'self');
      if (requestedScope === 'workspace' && !canDeleteWorkspace(accessContext, workspace)) {
        throw new Error('Only the verified workspace owner can delete the workspace.');
      }
      autoSyncRef.current?.destroy();
      hadConnectedByosRef.current = false;
      setHasByosUnsyncedChanges(false);
      setPendingSyncCount(0);
      setConflictCopies([]);
      await clearWorkspaceIndexedDbData(workspaceKey);
      clearInMemoryGoogleToken();
      setSmtpRuntimeConfig(null);
      clearAllLocalFolderHandles();

      if (!user) {
        removeStorageKeys('local', LOCAL_STORAGE_KEY, LEGACY_LOCAL_STORAGE_KEY);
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
        setOutboundWebhooks(fresh.outboundWebhooks);
        setAuditLogs([]);
        setPayments([]);
        setEntitlements([]);
        return;
      }

      const wsId = activeWorkspaceId || user.uid;
      let serverDeleted = false;
      try {
        const idToken = await user.getIdToken();
        const resp = await fetch('/api/account/delete', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            workspaceId: wsId,
            deleteAuthAccount: Boolean(options?.deleteAuthAccount),
            scope: requestedScope,
          }),
        });
        if (resp.ok) {
          serverDeleted = true;
        }
      } catch {
        // Fall through to client deletion when API is unreachable
      }

      if (!serverDeleted) {
        if (requestedScope === 'workspace' && isOwner) {
          const subcollections = ['members', 'inviteCodes', 'migration_jobs'];
          for (const colName of subcollections) {
            try {
              const snap = await getDocs(collection(db, 'workspaces', wsId, colName));
              const docs = snap.docs;
              for (let i = 0; i < docs.length; i += 400) {
                const batch = writeBatch(db);
                for (const d of docs.slice(i, i + 400)) {
                  batch.delete(d.ref);
                }
                await batch.commit();
              }
            } catch {
              // ignore individual subcollection deletion errors
            }
          }
          await deleteDoc(doc(db, 'workspaces', wsId)).catch(() => undefined);
        }
        await deleteDoc(doc(db, 'users', user.uid)).catch(() => undefined);
        await deleteDoc(doc(db, 'user_memberships', user.uid)).catch(() => undefined);
        if (options?.deleteAuthAccount && typeof user.delete === 'function') {
          await user.delete().catch(() => undefined);
        }
      }

      clearCachedOnboardingState(user.uid);
      removeStorageKeys('local', LOCAL_STORAGE_KEY, LEGACY_LOCAL_STORAGE_KEY);
      await firebaseSignOut(auth).catch(() => undefined);
    },
    [accessContext, workspace, workspaceKey, activeWorkspaceId, user]
  );

  const refreshWorkspaceBillingImpl = useCallback(
    async (opts?: { refreshTeamHub?: boolean }) => {
      if (!user) return;
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      try {
        const [snap] = await Promise.all([
          getDocFromServer(doc(db, 'workspaces', wsId)),
          fetchEntitlementsOnce(wsId, true),
          fetchWorkspaceMembersOnce(wsId, true),
          canManageBilling(accessContext) ? fetchPaymentsOnce(wsId, true) : Promise.resolve(),
        ]);
        if (!snap.exists()) return;
        applyWorkspaceMetaDoc(snap.id, snap.data() as Record<string, unknown>, user.uid);
        workspaceMetaLoadedWsRef.current = wsId;
        if (opts?.refreshTeamHub && refreshTeamHubRef.current) {
          void refreshTeamHubRef.current().catch(() => undefined);
        }
      } catch {
        // Non-fatal on transient billing read failures
      }
    },
    [
      user,
      activeWorkspaceId,
      workspace?.id,
      accessContext,
      applyWorkspaceMetaDoc,
      fetchEntitlementsOnce,
      fetchWorkspaceMembersOnce,
      fetchPaymentsOnce,
    ]
  );

  const refreshWorkspaceBillingRef = useRef<
    ((opts?: { refreshTeamHub?: boolean }) => Promise<void>) | null
  >(null);
  refreshWorkspaceBillingRef.current = refreshWorkspaceBillingImpl;

  const refreshWorkspaceBilling = useCallback<CrmActions['refreshWorkspaceBilling']>(
    () => refreshWorkspaceBillingImpl({ refreshTeamHub: true }),
    [refreshWorkspaceBillingImpl]
  );

  const syncEntitlementsInFlightRef = useRef<Promise<void> | null>(null);
  const syncEntitlementsBlockedRef = useRef(false);
  const syncEntitlementsRetryAfterRef = useRef(0);

  const syncEntitlements = useCallback<CrmActions['syncEntitlements']>(async () => {
    if (!user || syncEntitlementsBlockedRef.current) return;
    if (Date.now() < syncEntitlementsRetryAfterRef.current) return;
    if (syncEntitlementsInFlightRef.current) {
      return syncEntitlementsInFlightRef.current;
    }
    const wsId = activeWorkspaceId || workspace?.id || user.uid;
    if (!wsId) return;
    const runSync = (async () => {
      try {
        const idToken = await user.getIdToken();
        const resp = await fetch('/api/billing/sync-entitlements', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({ workspaceId: wsId }),
        });
        if (resp.status === 404) {
          syncEntitlementsBlockedRef.current = true;
          return;
        }
        if (resp.status === 429) {
          const retryMs =
            parseRetryAfterMs(resp.headers.get('Retry-After'), Date.now(), 60_000) ?? 30_000;
          syncEntitlementsRetryAfterRef.current = Date.now() + retryMs;
          return;
        }
        if (resp.ok) {
          syncEntitlementsRetryAfterRef.current = 0;
          // Automatic entitlement sync must not trigger a duplicate full Team Hub fetch burst.
          await refreshWorkspaceBillingImpl({ refreshTeamHub: false });
        }
      } catch {
        // Non-fatal: client summary already recalculates entitlements cleanly
      } finally {
        syncEntitlementsInFlightRef.current = null;
      }
    })();
    syncEntitlementsInFlightRef.current = runSync;
    return runSync;
  }, [user, activeWorkspaceId, workspace?.id, refreshWorkspaceBillingImpl]);

  const lastEntitlementSyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      isDemoMode ||
      !authReady ||
      !user ||
      !workspace ||
      workspace.id !== activeWorkspaceId ||
      syncEntitlementsBlockedRef.current
    ) {
      return;
    }
    const nowMs = Date.now();
    const docPassExpiredWithQueue = Boolean(
      workspace.licenseExpiresAt &&
        workspace.licenseExpiresAt.getTime() <= nowMs &&
        (billingSummary.hasQueuedPasses || workspace.licenseStatus === 'active')
    );
    const docGraceEnded = Boolean(
      workspace.licenseStatus === 'active' &&
        workspace.licenseGraceEndsAt &&
        workspace.licenseGraceEndsAt.getTime() <= nowMs
    );
    const entitlementIdDiffers = Boolean(
      billingSummary.activeEntitlementId &&
        workspace.activeEntitlementId &&
        billingSummary.activeEntitlementId !== workspace.activeEntitlementId
    );
    if (!docPassExpiredWithQueue && !docGraceEnded && !entitlementIdDiffers) {
      return;
    }
    const syncKey = `${workspace.id}:${workspace.activeEntitlementId || 'none'}:${billingSummary.activeEntitlementId || 'none'}:${billingSummary.scheduledQueue.length}`;
    if (lastEntitlementSyncKeyRef.current === syncKey) return;
    lastEntitlementSyncKeyRef.current = syncKey;
    void syncEntitlements();
  }, [
    isDemoMode,
    authReady,
    user,
    workspace,
    activeWorkspaceId,
    billingSummary.hasQueuedPasses,
    billingSummary.activeEntitlementId,
    billingSummary.scheduledQueue.length,
    syncEntitlements,
  ]);

  const startDodoCheckout = useCallback<CrmActions['startDodoCheckout']>(
    async ({
      tier,
      addonType = 'plan',
      extraSeats,
      extraSeatPackCount,
      billingCycle,
      billingCategory,
      overrideCurrentPass,
      targetEntitlementId,
    }) => {
      if (!user) {
        throw new Error('Sign in with a verified account to purchase a plan.');
      }
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can purchase plans or extra staff seats.');
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const session = await requestDodoCheckoutSession({
        workspaceId: wsId,
        tier,
        addonType,
        extraSeats,
        extraSeatPackCount,
        billingCycle,
        billingCategory,
        overrideCurrentPass,
        targetEntitlementId,
        idToken,
      });
      window.location.assign(session.checkoutUrl);
    },
    [user, accessContext, activeWorkspaceId, workspace?.id]
  );

  const requestSelfServeRefund = useCallback<CrmActions['requestSelfServeRefund']>(
    async () => {
      throw new Error(
        'Self-serve refunds are disabled. For refund requests, please contact support or issue manual refunds directly inside the Dodo Payments dashboard.'
      );
    },
    []
  );

  const overrideScheduledPass = useCallback<CrmActions['overrideScheduledPass']>(
    async (entitlementId) => {
      if (!user) {
        throw new Error('Sign in with a verified Company Admin account to override passes.');
      }
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can override scheduled passes.');
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch('/api/billing/override-pass', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          workspaceId: wsId,
          entitlementId,
        }),
      });
      const body = (await resp.json().catch(() => ({}))) as {
        ok?: true;
        activatedEntitlementId?: string;
        overriddenEntitlementId?: string | null;
        planId?: string;
        planName?: string;
        baseSeats?: number;
        extraSeats?: number;
        licenseExpiresAt?: string | null;
        graceEndsAt?: string | null;
        error?: string;
      };
      if (!resp.ok || !body.ok || !body.activatedEntitlementId) {
        throw new Error(body.error || 'Unable to activate scheduled pass right now.');
      }
      await refreshWorkspaceBilling();
      return {
        ok: true as const,
        activatedEntitlementId: body.activatedEntitlementId,
        overriddenEntitlementId: body.overriddenEntitlementId ?? null,
        planId: body.planId || 'starter',
        planName: body.planName || 'Workspace Pass',
        baseSeats: Number(body.baseSeats) || 0,
        extraSeats: Number(body.extraSeats) || 0,
        licenseExpiresAt: body.licenseExpiresAt ?? null,
        graceEndsAt: body.graceEndsAt ?? null,
      };
    },
    [user, accessContext, activeWorkspaceId, workspace?.id, refreshWorkspaceBilling]
  );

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

  // =========================================================================
  // Team Hub Actions (Strict 4-Role Hierarchy, Custom Role Ceiling & BYOS Team Data)
  // =========================================================================

  const pushTeamNotification = useCallback(
    (item: Omit<TeamNotificationItem, 'id' | 'read' | 'createdAt'>) => {
      const nowIso = new Date().toISOString();
      const notification: TeamNotificationItem = {
        id: generateRecordId('tn'),
        read: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        ...(user?.uid ? { ownerUid: item.ownerUid || user.uid } : {}),
        ...item,
      };
      const removeNotificationById = (targetId: string) => {
        const current = latestCrmStateRef.current.teamNotifications;
        const next = current.filter((n) => n.id !== targetId);
        latestCrmStateRef.current = { ...latestCrmStateRef.current, teamNotifications: next };
        setTeamNotifications(next);
      };
      const prevItems = latestCrmStateRef.current.teamNotifications;
      const nextItems = [notification, ...prevItems].slice(0, 100);
      latestCrmStateRef.current = { ...latestCrmStateRef.current, teamNotifications: nextItems };
      setTeamNotifications(nextItems);
      if (user && !isDemoMode) {
        const controller = syncControllerRef.current;
        if (!controller && activeStorageProvider !== 'local-folder') {
          removeNotificationById(notification.id);
          setSyncStatus('error');
          setLocalCacheError(
            'PostgreSQL synchronization is not initialized yet. Notification was not saved.'
          );
          return;
        }
        if (activeStorageProvider === 'local-folder') {
          void enqueueByosOperation({
            entityType: 'teamNotifications',
            operation: 'create',
            recordId: notification.id,
            payload: notification as unknown as Record<string, unknown>,
            snapshotOverride: buildSnapshotFromState({ teamNotifications: nextItems }),
            rollback: () => {
              removeNotificationById(notification.id);
            },
          }).catch((err) => {
            setLocalCacheError(
              err instanceof Error
                ? err.message
                : 'Failed to persist team notification to PostgreSQL.'
            );
          });
          return;
        }
        void controller!
          .commitDirectOperation({
            entityType: 'teamNotifications',
            operation: 'create',
            recordId: notification.id,
            payload: notification as unknown as Record<string, unknown>,
            idempotencyKey: buildDeterministicIdempotencyKey([
              'team_notif_create',
              workspaceKey,
              notification.id,
            ]),
          })
          .then((res) => {
            const snap = controller!.getState();
            setPendingSyncCount(snap.pendingMemoryDraftsCount);
            setHasByosUnsyncedChanges(snap.pendingMemoryDraftsCount > 0);
            if (!res.confirmed) {
              removeNotificationById(notification.id);
              setSyncStatus('error');
              setLocalCacheError(
                res.error || 'Team notification could not be confirmed by PostgreSQL.'
              );
            } else if (snap.pendingMemoryDraftsCount === 0) {
              setSyncStatus('saved');
            }
          })
          .catch((err) => {
            removeNotificationById(notification.id);
            setSyncStatus('error');
            setLocalCacheError(
              err instanceof Error
                ? err.message
                : 'Failed to persist team notification to PostgreSQL.'
            );
          });
      }
    },
    [
      user,
      isDemoMode,
      activeStorageProvider,
      workspaceKey,
      enqueueByosOperation,
      buildSnapshotFromState,
    ]
  );

  const markTeamNotificationsRead = useCallback<CrmActions['markTeamNotificationsRead']>(
    (id) => {
      const prevItems = latestCrmStateRef.current.teamNotifications;
      const targets = prevItems.filter((n) => (!id || n.id === id) && !n.read);
      if (targets.length === 0) return;

      const updatedAt = new Date().toISOString();
      const targetIdSet = new Set(targets.map((t) => t.id));
      const nextItems = prevItems.map((n) =>
        targetIdSet.has(n.id) ? { ...n, read: true, updatedAt } : n
      );

      if (!user || isDemoMode) {
        latestCrmStateRef.current = { ...latestCrmStateRef.current, teamNotifications: nextItems };
        setTeamNotifications(nextItems);
        return;
      }

      const actionId = createLogicalActionId('notif_read');
      const batchInputs: DirectCommitInput[] = targets.map((n) => ({
        entityType: 'teamNotifications',
        operation: 'update',
        recordId: n.id,
        payload: stripDatesToJsonPayload({
          ...n,
          read: true,
          updatedAt,
        } as unknown as Record<string, unknown>),
        changedFields: ['read', 'updatedAt'],
        idempotencyKey: buildDeterministicIdempotencyKey([
          'team_notif_read',
          workspaceKey,
          actionId,
          n.id,
        ]),
      }));

      latestCrmStateRef.current = { ...latestCrmStateRef.current, teamNotifications: nextItems };
      setTeamNotifications(nextItems);

      void commitDirectBatchOperations(batchInputs)
        .then((batchRes) => {
          const confirmedIds = new Set(
            targets
              .filter((t) => batchRes.confirmedKeys.has(recordRevisionKey('teamNotifications', t.id)))
              .map((t) => t.id)
          );
          const unconfirmedPrevById = new Map(
            targets.filter((t) => !confirmedIds.has(t.id)).map((t) => [t.id, t])
          );
          const current = latestCrmStateRef.current.teamNotifications;
          const reconciled = current.map((n) => {
            if (!targetIdSet.has(n.id)) return n;
            if (confirmedIds.has(n.id)) return { ...n, read: true, updatedAt };
            return unconfirmedPrevById.get(n.id) ?? { ...n, read: false };
          });
          latestCrmStateRef.current = {
            ...latestCrmStateRef.current,
            teamNotifications: reconciled,
          };
          setTeamNotifications(reconciled);
          if (!batchRes.allConfirmed) {
            setSyncStatus('error');
            setLocalCacheError(
              batchRes.error ||
                'Some team notification read-status updates were not confirmed by PostgreSQL.'
            );
          }
        })
        .catch((err) => {
          const prevById = new Map(targets.map((t) => [t.id, t]));
          const current = latestCrmStateRef.current.teamNotifications;
          const rolledBack = current.map((n) =>
            targetIdSet.has(n.id) ? (prevById.get(n.id) ?? { ...n, read: false }) : n
          );
          latestCrmStateRef.current = { ...latestCrmStateRef.current, teamNotifications: rolledBack };
          setTeamNotifications(rolledBack);
          setSyncStatus('error');
          setLocalCacheError(
            err instanceof Error
              ? err.message
              : 'Failed to persist notification read status to PostgreSQL.'
          );
        });
    },
    [user, isDemoMode, workspaceKey, commitDirectBatchOperations]
  );

  const accessContextRef = useRef(accessContext);
  accessContextRef.current = accessContext;
  const activeTeamHubKeyRef = useRef<string | null>(null);
  const teamHubInFlightRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const teamHubAbortRef = useRef<AbortController | null>(null);
  const teamHubBackoffUntilRef = useRef<number>(0);
  const lastTeamHubFocusRefreshRef = useRef<number>(0);

  const refreshTeamHub = useCallback<CrmActions['refreshTeamHub']>(async () => {
    if (isDemoMode || !user) {
      return;
    }
    const wsId = activeWorkspaceId || workspace?.id || user.uid;
    if (!wsId) return;
    const requestKey = `${user.uid}:${wsId}`;
    activeTeamHubKeyRef.current = requestKey;

    if (Date.now() < teamHubBackoffUntilRef.current) {
      return;
    }

    // Deduplicate concurrent identical refreshes for the same user + workspace
    if (teamHubInFlightRef.current && teamHubInFlightRef.current.key === requestKey) {
      return teamHubInFlightRef.current.promise;
    }

    // Abort any stale in-flight request belonging to a previous workspace/user
    if (teamHubAbortRef.current && teamHubInFlightRef.current?.key !== requestKey) {
      teamHubAbortRef.current.abort();
      teamHubAbortRef.current = null;
    }

    const abortController = new AbortController();
    teamHubAbortRef.current = abortController;

    let runRefresh: Promise<void> | undefined;
    const executeRefresh = async () => {
      try {
        const idToken = await user.getIdToken();
        if (abortController.signal.aborted || activeTeamHubKeyRef.current !== requestKey) {
          return;
        }
        const headers = { Authorization: `Bearer ${idToken}` };
        let sawRateLimit = false;
        let maxRetryAfterMs = 0;

        const fetchTeamJson = async (url: string): Promise<{
          ok: boolean;
          status: number;
          body: Record<string, unknown> | null;
        }> => {
          const resp = await fetchWithRetryAfter(
            url,
            { headers, signal: abortController.signal },
            { maxRetries: 2, baseDelayMs: 600, maxDelayMs: 10_000 }
          );
          if (resp.status === 429) {
            sawRateLimit = true;
            const retryMs =
              parseRetryAfterMs(resp.headers.get('Retry-After'), Date.now(), 30_000) ?? 15_000;
            if (retryMs > maxRetryAfterMs) maxRetryAfterMs = retryMs;
            return { ok: false, status: 429, body: null };
          }
          const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
          return { ok: resp.ok, status: resp.status, body };
        };

        const encodedWs = encodeURIComponent(wsId);
        // /team/members authoritatively includes customRoles & effectivePermissions, so omit redundant /team/custom-roles fetch.
        const [seatsResp, membersResp, sharesResp, assignResp, xferResp, perfResp] =
          await Promise.all([
            fetchTeamJson(`/api/workspaces/${encodedWs}/team/seats`),
            fetchTeamJson(`/api/workspaces/${encodedWs}/team/members`),
            fetchTeamJson(`/api/workspaces/${encodedWs}/team/shares`),
            fetchTeamJson(`/api/workspaces/${encodedWs}/team/assignments`),
            fetchTeamJson(`/api/workspaces/${encodedWs}/team/transfers`),
            fetchTeamJson(`/api/workspaces/${encodedWs}/team/performance`),
          ]);

        if (abortController.signal.aborted || activeTeamHubKeyRef.current !== requestKey) {
          return;
        }

        if (sawRateLimit) {
          teamHubBackoffUntilRef.current = Date.now() + Math.max(5_000, maxRetryAfterMs);
        }

        const seatsRes = seatsResp.body as { ok?: boolean; seats?: unknown } | null;
        const membersRes = membersResp.body as {
          ok?: boolean;
          members?: unknown;
          invites?: unknown;
          customRoles?: unknown;
          effectivePermissions?: unknown;
        } | null;
        const sharesRes = sharesResp.body as { ok?: boolean; shares?: unknown } | null;
        const assignRes = assignResp.body as {
          ok?: boolean;
          assignments?: unknown;
          roundRobinEnabled?: unknown;
        } | null;
        const xferRes = xferResp.body as { ok?: boolean; transfers?: unknown } | null;
        const perfRes = perfResp.body as { ok?: boolean; members?: unknown } | null;

        if (seatsRes?.ok && seatsRes.seats) {
          setTeamSeats(seatsRes.seats as AuthoritativeSeatBreakdown);
        }
        if (membersRes?.ok && Array.isArray(membersRes.members)) {
          const serverMembers = membersRes.members as TeamMemberDirectoryEntry[];
          setTeamDirectoryMembers(serverMembers);
          setWorkspaceMembers((prev) => {
            const byUid = new Map(prev.map((m) => [m.uid, m]));
            for (const sm of serverMembers) {
              const existing = byUid.get(sm.uid);
              if (existing) {
                byUid.set(sm.uid, {
                  ...existing,
                  status: sm.status,
                  handoverPending: sm.handoverPending ?? existing.handoverPending,
                  handoverOperationId: sm.handoverOperationId ?? existing.handoverOperationId ?? null,
                  handoverStage: sm.handoverStage ?? existing.handoverStage ?? null,
                  handoverCrmVerified: sm.handoverCrmVerified ?? existing.handoverCrmVerified,
                  handoverAiStatus: sm.handoverAiStatus ?? existing.handoverAiStatus ?? null,
                  handoverAiTransferredCredits:
                    sm.handoverAiTransferredCredits ?? existing.handoverAiTransferredCredits,
                  handoverReason: sm.handoverReason ?? existing.handoverReason ?? null,
                  handoverSuspendedAt: sm.handoverSuspendedAt ?? existing.handoverSuspendedAt ?? null,
                  handoverSuspendedByUid: sm.handoverSuspendedByUid ?? existing.handoverSuspendedByUid ?? null,
                  handoverReplacementUid: sm.handoverReplacementUid ?? existing.handoverReplacementUid ?? null,
                  handoverCompletedAt: sm.handoverCompletedAt ?? existing.handoverCompletedAt ?? null,
                  handoverCompletedByUid: sm.handoverCompletedByUid ?? existing.handoverCompletedByUid ?? null,
                });
              } else {
                byUid.set(sm.uid, {
                  id: sm.uid,
                  uid: sm.uid,
                  email: sm.email,
                  displayName: sm.displayName,
                  workspaceId: sm.workspaceId,
                  companyId: sm.companyId,
                  role: sm.systemRole,
                  status: sm.status,
                  handoverPending: sm.handoverPending,
                  handoverOperationId: sm.handoverOperationId ?? null,
                  handoverStage: sm.handoverStage ?? null,
                  handoverCrmVerified: sm.handoverCrmVerified,
                  handoverAiStatus: sm.handoverAiStatus ?? null,
                  handoverAiTransferredCredits: sm.handoverAiTransferredCredits,
                  handoverReason: sm.handoverReason ?? null,
                  handoverSuspendedAt: sm.handoverSuspendedAt ?? null,
                  handoverSuspendedByUid: sm.handoverSuspendedByUid ?? null,
                  handoverReplacementUid: sm.handoverReplacementUid ?? null,
                  handoverCompletedAt: sm.handoverCompletedAt ?? null,
                  handoverCompletedByUid: sm.handoverCompletedByUid ?? null,
                  createdAt: toDate(sm.joinedAt),
                  updatedAt: toDate(sm.updatedAt),
                });
              }
            }
            return Array.from(byUid.values());
          });
        }

        let resolvedEffective: EffectiveCustomRolePermissions | null = null;
        if (membersRes?.ok && membersRes.effectivePermissions) {
          resolvedEffective = membersRes.effectivePermissions as EffectiveCustomRolePermissions;
          setServerEffectivePermissions(resolvedEffective);
        } else if (!sawRateLimit && membersResp.status !== 429 && !abortController.signal.aborted) {
          // Only fall back to /team/my-permissions when not rate-limited or aborted
          const myPermsResp = await fetchTeamJson(
            `/api/workspaces/${encodedWs}/team/my-permissions`
          ).catch(() => null);
          const myPermsRes = myPermsResp?.body as {
            ok?: boolean;
            isCompanyAdmin?: boolean;
            hasCustomRole?: boolean;
            customRoleId?: unknown;
            customRoleName?: unknown;
            permissions?: unknown;
          } | null;
          if (
            !abortController.signal.aborted &&
            activeTeamHubKeyRef.current === requestKey &&
            myPermsRes?.ok &&
            Array.isArray(myPermsRes.permissions)
          ) {
            resolvedEffective = {
              isCompanyAdmin: Boolean(myPermsRes.isCompanyAdmin),
              hasCustomRole: Boolean(myPermsRes.hasCustomRole),
              customRoleId: typeof myPermsRes.customRoleId === 'string' ? myPermsRes.customRoleId : null,
              customRoleName: typeof myPermsRes.customRoleName === 'string' ? myPermsRes.customRoleName : null,
              permissions: myPermsRes.permissions as CustomRolePermissionKey[],
            };
            setServerEffectivePermissions(resolvedEffective);
          }
        }

        if (
          !canManageTeam(accessContextRef.current) &&
          membersRes?.ok &&
          Array.isArray(membersRes.invites) &&
          canPerformCustomRoleAction(resolvedEffective, 'invite_team_members')
        ) {
          const mappedInvites: StaffInvite[] = (
            membersRes.invites as Array<{
              id: string;
              code: string;
              email: string;
              companyId: string;
              systemRole: 'company_staff';
              status: 'pending' | 'accepted' | 'revoked' | 'expired';
              invitedByUid: string;
              invitedByEmail: string;
              expiresAt: string;
              createdAt: string;
              updatedAt: string;
            }>
          )
            .map((inv) => ({
              id: inv.id,
              code: inv.code,
              email: inv.email,
              companyId: inv.companyId,
              systemRole: 'company_staff' as const,
              status: (
                inv.status === 'accepted' || inv.status === 'revoked'
                  ? inv.status
                  : inv.status === 'expired'
                    ? 'revoked'
                    : 'pending'
              ) as StaffInvite['status'],
              invitedByUid: inv.invitedByUid,
              invitedByEmail: inv.invitedByEmail,
              expiresAt: toDate(inv.expiresAt),
              createdAt: toDate(inv.createdAt),
              updatedAt: toDate(inv.updatedAt),
            }))
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
          setInviteCodes(mappedInvites);
        }

        if (membersRes?.ok && Array.isArray(membersRes.customRoles)) {
          setTeamCustomRoles(membersRes.customRoles as CompanyCustomRole[]);
        } else if (!sawRateLimit && !abortController.signal.aborted) {
          const rolesResp = await fetchTeamJson(`/api/workspaces/${encodedWs}/team/custom-roles`).catch(
            () => null
          );
          const rolesRes = rolesResp?.body as { ok?: boolean; roles?: unknown } | null;
          if (
            !abortController.signal.aborted &&
            activeTeamHubKeyRef.current === requestKey &&
            rolesRes?.ok &&
            Array.isArray(rolesRes.roles)
          ) {
            setTeamCustomRoles(rolesRes.roles as CompanyCustomRole[]);
          }
        }

        if (sharesRes?.ok && Array.isArray(sharesRes.shares)) {
          setTeamShares(sharesRes.shares as ScopedShareCoordination[]);
        }
        if (assignRes?.ok) {
          if (Array.isArray(assignRes.assignments)) {
            setLeadAssignments(assignRes.assignments as LeadAssignmentRecord[]);
          }
          if (typeof assignRes.roundRobinEnabled === 'boolean') {
            setTeamSettings((prev) => ({
              ...prev,
              roundRobinEnabled: assignRes.roundRobinEnabled as boolean,
            }));
          }
        }
        if (xferRes?.ok && Array.isArray(xferRes.transfers)) {
          setOwnershipTransfers(xferRes.transfers as OwnershipTransferCoordination[]);
        }
        if (perfRes?.ok && Array.isArray(perfRes.members)) {
          setTeamPerformanceAttestations(perfRes.members as MemberRevenueAttestation[]);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        throw err;
      } finally {
        if (runRefresh && teamHubInFlightRef.current?.promise === runRefresh) {
          teamHubInFlightRef.current = null;
        }
        if (teamHubAbortRef.current === abortController) {
          teamHubAbortRef.current = null;
        }
      }
    };
    runRefresh = executeRefresh();

    teamHubInFlightRef.current = { key: requestKey, promise: runRefresh };
    return runRefresh;
  }, [isDemoMode, user, activeWorkspaceId, workspace?.id]);

  // Cancel any in-flight Team Hub requests immediately when workspace or signed-in user changes/clears
  useEffect(() => {
    const nextKey = !isDemoMode && user && (activeWorkspaceId || workspace?.id)
      ? `${user.uid}:${activeWorkspaceId || workspace?.id}`
      : null;
    if (activeTeamHubKeyRef.current && activeTeamHubKeyRef.current !== nextKey) {
      teamHubAbortRef.current?.abort();
      teamHubAbortRef.current = null;
      teamHubInFlightRef.current = null;
      teamHubBackoffUntilRef.current = 0;
      loadedTeamScopesRef.current.clear();
      teamScopeInFlightRef.current.clear();
    }
    activeTeamHubKeyRef.current = nextKey;
    return () => {
      if (!nextKey) {
        teamHubAbortRef.current?.abort();
        teamHubAbortRef.current = null;
        teamHubInFlightRef.current = null;
      }
    };
  }, [isDemoMode, user, activeWorkspaceId, workspace?.id]);

  const applyTeamMembersPayload = useCallback(
    (
      wsId: string,
      requestKey: string,
      membersRes: {
        ok?: boolean;
        members?: unknown;
        invites?: unknown;
        customRoles?: unknown;
        effectivePermissions?: unknown;
      } | null
    ) => {
      if (activeTeamHubKeyRef.current && activeTeamHubKeyRef.current !== requestKey) return;
      if (membersRes?.ok && Array.isArray(membersRes.members)) {
        const serverMembers = membersRes.members as TeamMemberDirectoryEntry[];
        setTeamDirectoryMembers(serverMembers);
        let activeStaff = 0;
        const mappedMembers: WorkspaceMember[] = [];
        for (const sm of serverMembers) {
          if (sm.status === 'active' && sm.systemRole === 'company_staff') {
            activeStaff += 1;
          }
          mappedMembers.push({
            id: sm.uid,
            uid: sm.uid,
            email: sm.email,
            displayName: sm.displayName,
            workspaceId: sm.workspaceId || wsId,
            companyId: sm.companyId || wsId,
            role: sm.systemRole,
            status: sm.status,
            handoverPending: sm.handoverPending,
            handoverOperationId: sm.handoverOperationId ?? null,
            handoverStage: sm.handoverStage ?? null,
            handoverCrmVerified: sm.handoverCrmVerified,
            handoverAiStatus: sm.handoverAiStatus ?? null,
            handoverAiTransferredCredits: sm.handoverAiTransferredCredits,
            handoverReason: sm.handoverReason ?? null,
            handoverSuspendedAt: sm.handoverSuspendedAt ?? null,
            handoverSuspendedByUid: sm.handoverSuspendedByUid ?? null,
            handoverReplacementUid: sm.handoverReplacementUid ?? null,
            handoverCompletedAt: sm.handoverCompletedAt ?? null,
            handoverCompletedByUid: sm.handoverCompletedByUid ?? null,
            createdAt: toDate(sm.joinedAt),
            updatedAt: toDate(sm.updatedAt),
          });
        }
        setWorkspaceMembers(mappedMembers);
        setActiveStaffCount(activeStaff);
        membersLoadedWsRef.current = wsId;
      }
      if (membersRes?.ok && membersRes.effectivePermissions) {
        setServerEffectivePermissions(
          membersRes.effectivePermissions as EffectiveCustomRolePermissions
        );
      }
      if (membersRes?.ok && Array.isArray(membersRes.customRoles)) {
        setTeamCustomRoles(membersRes.customRoles as CompanyCustomRole[]);
      }
      if (
        !canManageTeam(accessContextRef.current) &&
        membersRes?.ok &&
        Array.isArray(membersRes.invites) &&
        canPerformCustomRoleAction(
          (membersRes.effectivePermissions as EffectiveCustomRolePermissions) ?? null,
          'invite_team_members'
        )
      ) {
        const mappedInvites: StaffInvite[] = (
          membersRes.invites as Array<{
            id: string;
            code: string;
            email: string;
            companyId: string;
            systemRole: 'company_staff';
            status: 'pending' | 'accepted' | 'revoked' | 'expired';
            invitedByUid: string;
            invitedByEmail: string;
            expiresAt: string;
            createdAt: string;
            updatedAt: string;
          }>
        )
          .map((inv) => ({
            id: inv.id,
            code: inv.code,
            email: inv.email,
            companyId: inv.companyId,
            systemRole: 'company_staff' as const,
            status: (
              inv.status === 'accepted' || inv.status === 'revoked'
                ? inv.status
                : inv.status === 'expired'
                  ? 'revoked'
                  : 'pending'
            ) as StaffInvite['status'],
            invitedByUid: inv.invitedByUid,
            invitedByEmail: inv.invitedByEmail,
            expiresAt: toDate(inv.expiresAt),
            createdAt: toDate(inv.createdAt),
            updatedAt: toDate(inv.updatedAt),
          }))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        setInviteCodes(mappedInvites);
      }
    },
    []
  );

  const ensureTeamHubLoaded = useCallback<CrmActions['ensureTeamHubLoaded']>(
    async (scope = 'overview', force = false) => {
      if (isDemoMode || !user) return;
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      if (!wsId) return;
      if (Date.now() < teamHubBackoffUntilRef.current) return;

      const requestKey = `${user.uid}:${wsId}`;
      activeTeamHubKeyRef.current = requestKey;
      const scopeSet = loadedTeamScopesRef.current.get(requestKey) ?? new Set<string>();
      loadedTeamScopesRef.current.set(requestKey, scopeSet);
      if (!force && scopeSet.has(scope)) return;

      const inFlightKey = `${requestKey}:${scope}`;
      if (!force && teamScopeInFlightRef.current.has(inFlightKey)) {
        return teamScopeInFlightRef.current.get(inFlightKey);
      }

      const promise = (async () => {
        try {
          const idToken = await user.getIdToken();
          if (activeTeamHubKeyRef.current !== requestKey) return;
          const headers = { Authorization: `Bearer ${idToken}` };
          const encodedWs = encodeURIComponent(wsId);

          const fetchJson = async (url: string) => {
            const resp = await fetchWithRetryAfter(
              url,
              { headers },
              { maxRetries: 1, baseDelayMs: 600, maxDelayMs: 8_000 }
            );
            if (resp.status === 429) {
              const retryMs =
                parseRetryAfterMs(resp.headers.get('Retry-After'), Date.now(), 30_000) ?? 15_000;
              teamHubBackoffUntilRef.current = Date.now() + Math.max(5_000, retryMs);
              return null;
            }
            const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null;
            return resp.ok ? body : null;
          };

          if (scope === 'permissions') {
            const myPermsRes = await fetchJson(`/api/workspaces/${encodedWs}/team/my-permissions`);
            if (
              activeTeamHubKeyRef.current === requestKey &&
              myPermsRes?.ok &&
              Array.isArray(myPermsRes.permissions)
            ) {
              setServerEffectivePermissions({
                isCompanyAdmin: Boolean(myPermsRes.isCompanyAdmin),
                hasCustomRole: Boolean(myPermsRes.hasCustomRole),
                customRoleId:
                  typeof myPermsRes.customRoleId === 'string' ? myPermsRes.customRoleId : null,
                customRoleName:
                  typeof myPermsRes.customRoleName === 'string' ? myPermsRes.customRoleName : null,
                permissions: myPermsRes.permissions as CustomRolePermissionKey[],
              });
              scopeSet.add('permissions');
            }
            return;
          }

          const tasks: Promise<void>[] = [];
          const needMembers = force || !scopeSet.has('members_core');
          if (needMembers) {
            tasks.push(
              fetchJson(`/api/workspaces/${encodedWs}/team/members`).then((membersRes) => {
                if (membersRes) {
                  applyTeamMembersPayload(wsId, requestKey, membersRes);
                  scopeSet.add('members_core');
                }
              })
            );
          }

          if (scope === 'overview' || scope === 'members') {
            if (force || !scopeSet.has('seats')) {
              tasks.push(
                fetchJson(`/api/workspaces/${encodedWs}/team/seats`).then((seatsRes) => {
                  if (seatsRes?.ok && seatsRes.seats) {
                    setTeamSeats(seatsRes.seats as AuthoritativeSeatBreakdown);
                    scopeSet.add('seats');
                  }
                })
              );
            }
            if (scope === 'members' && canManageTeam(accessContextRef.current)) {
              tasks.push(fetchInviteCodesOnce(wsId, force));
            }
          }

          if (scope === 'collaboration') {
            if (force || !scopeSet.has('shares')) {
              tasks.push(
                fetchJson(`/api/workspaces/${encodedWs}/team/shares`).then((sharesRes) => {
                  if (sharesRes?.ok && Array.isArray(sharesRes.shares)) {
                    setTeamShares(sharesRes.shares as ScopedShareCoordination[]);
                    scopeSet.add('shares');
                  }
                })
              );
            }
            if (force || !scopeSet.has('assignments')) {
              tasks.push(
                fetchJson(`/api/workspaces/${encodedWs}/team/assignments`).then((assignRes) => {
                  if (assignRes?.ok) {
                    if (Array.isArray(assignRes.assignments)) {
                      setLeadAssignments(assignRes.assignments as LeadAssignmentRecord[]);
                    }
                    if (typeof assignRes.roundRobinEnabled === 'boolean') {
                      setTeamSettings((prev) => ({
                        ...prev,
                        roundRobinEnabled: assignRes.roundRobinEnabled as boolean,
                      }));
                    }
                    scopeSet.add('assignments');
                  }
                })
              );
            }
            if (force || !scopeSet.has('transfers')) {
              tasks.push(
                fetchJson(`/api/workspaces/${encodedWs}/team/transfers`).then((xferRes) => {
                  if (xferRes?.ok && Array.isArray(xferRes.transfers)) {
                    setOwnershipTransfers(xferRes.transfers as OwnershipTransferCoordination[]);
                    scopeSet.add('transfers');
                  }
                })
              );
            }
          }

          if (scope === 'performance' && (force || !scopeSet.has('performance'))) {
            tasks.push(
              fetchJson(`/api/workspaces/${encodedWs}/team/performance`).then((perfRes) => {
                if (perfRes?.ok && Array.isArray(perfRes.members)) {
                  setTeamPerformanceAttestations(
                    perfRes.members as MemberRevenueAttestation[]
                  );
                  scopeSet.add('performance');
                }
              })
            );
          }

          await Promise.all(tasks);
          scopeSet.add(scope);
        } finally {
          teamScopeInFlightRef.current.delete(inFlightKey);
        }
      })();

      teamScopeInFlightRef.current.set(inFlightKey, promise);
      return promise;
    },
    [
      isDemoMode,
      user,
      activeWorkspaceId,
      workspace?.id,
      applyTeamMembersPayload,
      fetchInviteCodesOnce,
    ]
  );

  const ensureTeamHubLoadedRef = useRef<CrmActions['ensureTeamHubLoaded'] | null>(null);
  ensureTeamHubLoadedRef.current = ensureTeamHubLoaded;

  const refreshTeamHubRef = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    refreshTeamHubRef.current = refreshTeamHub;
  }, [refreshTeamHub]);

  // For Company Staff ONLY, fetch lightweight effective permissions once per session after hydration
  // (Company Admins already hold all permissions and trigger 0 /team/* calls on mount).
  useEffect(() => {
    if (!crmHydrationReady || !workspace?.id || !isCompanyStaffBool) return;
    void ensureTeamHubLoaded('permissions').catch(() => undefined);
  }, [crmHydrationReady, workspace?.id, isCompanyStaffBool, ensureTeamHubLoaded]);

  const updateTeamMemberAccess = useCallback<CrmActions['updateTeamMemberAccess']>(
    async (memberUid, patch) => {
      if (!canManageTeam(accessContext)) {
        if (patch.status !== undefined && !canPerformPermission('suspend_team_members')) {
          throw new CustomRolePermissionError('suspend_team_members');
        }
        if (patch.customRoleId !== undefined && !canPerformPermission('manage_custom_roles')) {
          throw new CustomRolePermissionError('manage_custom_roles');
        }
        if (patch.status === undefined && patch.customRoleId === undefined) {
          throw new Error('Only Company Admins or authorized roles may update member access.');
        }
      }
      if (isDemoMode || !user) {
        const customRoleName = patch.customRoleId
          ? teamCustomRoles.find((r) => r.id === patch.customRoleId)?.name || null
          : null;
        setTeamDirectoryMembers((prev) => {
          const base =
            prev.length > 0
              ? prev
              : workspaceMembers.map((m) => ({
                  uid: m.uid,
                  email: m.email,
                  displayName: m.displayName,
                  workspaceId: m.workspaceId,
                  companyId: m.companyId,
                  systemRole: m.role,
                  customRoleId: null,
                  customRoleName: null,
                  status: m.status,
                  joinedAt: m.createdAt.toISOString(),
                  updatedAt: m.updatedAt.toISOString(),
                }));
          return base.map((m) =>
            m.uid === memberUid
              ? {
                  ...m,
                  ...(patch.status ? { status: patch.status } : {}),
                  ...(patch.customRoleId !== undefined
                    ? { customRoleId: patch.customRoleId, customRoleName }
                    : {}),
                  updatedAt: new Date().toISOString(),
                }
              : m
          );
        });
        setWorkspaceMembers((prev) =>
          prev.map((m) =>
            m.uid === memberUid && patch.status ? { ...m, status: patch.status, updatedAt: new Date() } : m
          )
        );
        recordTeamActivity({
          action: 'MEMBER_ACCESS_UPDATED',
          summary: `Updated access for member ${memberUid}`,
          entityType: 'team',
          entityId: memberUid,
        });
        return;
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(
        `/api/workspaces/${encodeURIComponent(wsId)}/team/members/${encodeURIComponent(memberUid)}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify(patch),
        }
      );
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        member?: TeamMemberDirectoryEntry;
      };
      if (!resp.ok || !data.ok || !data.member) {
        throw new Error(data.error || 'Unable to update team member access.');
      }
      setTeamDirectoryMembers((prev) =>
        prev.some((m) => m.uid === data.member!.uid)
          ? prev.map((m) => (m.uid === data.member!.uid ? data.member! : m))
          : [...prev, data.member!]
      );
      recordTeamActivity({
        action: 'MEMBER_ACCESS_UPDATED',
        summary: `Updated ${data.member.displayName || data.member.email} (${data.member.status})`,
        entityType: 'team',
        entityId: data.member.uid,
      });
    },
    [accessContext, canPerformPermission, isDemoMode, user, teamCustomRoles, workspaceMembers, activeWorkspaceId, workspace?.id, recordTeamActivity]
  );

  const createCustomRole = useCallback<CrmActions['createCustomRole']>(
    async (input) => {
      if (!canManageTeam(accessContext) && !canPerformPermission('manage_custom_roles')) {
        throw new CustomRolePermissionError('manage_custom_roles');
      }
      const nowIso = new Date().toISOString();
      if (isDemoMode || !user) {
        const cleanPerms = normalizeCustomRolePermissions(input.permissions).permissions;
        const existing = input.id ? teamCustomRoles.find((r) => r.id === input.id) : undefined;
        const saved: CompanyCustomRole = {
          id: existing?.id || input.id || generateRecordId('crole'),
          companyId: workspace?.companyId || workspace?.id || 'local',
          name: clampString(input.name.trim(), 80) || 'Custom Role',
          description: clampString((input.description || '').trim(), 240),
          permissions: cleanPerms,
          createdByUid: 'local',
          createdAt: existing?.createdAt || nowIso,
          updatedAt: nowIso,
        };
        setTeamCustomRoles((prev) =>
          existing ? prev.map((r) => (r.id === saved.id ? saved : r)) : [saved, ...prev]
        );
        recordTeamActivity({
          action: existing ? 'CUSTOM_ROLE_UPDATED' : 'CUSTOM_ROLE_CREATED',
          summary: `${existing ? 'Updated' : 'Created'} custom role "${saved.name}"`,
          entityType: 'team',
          entityId: saved.id,
        });
        return saved;
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}/team/custom-roles`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(input),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        role?: CompanyCustomRole;
      };
      if (!resp.ok || !data.ok || !data.role) {
        throw new Error(data.error || 'Unable to save custom role.');
      }
      setTeamCustomRoles((prev) =>
        prev.some((r) => r.id === data.role!.id)
          ? prev.map((r) => (r.id === data.role!.id ? data.role! : r))
          : [data.role!, ...prev]
      );
      recordTeamActivity({
        action: input.id ? 'CUSTOM_ROLE_UPDATED' : 'CUSTOM_ROLE_CREATED',
        summary: `Saved custom role "${data.role.name}"`,
        entityType: 'team',
        entityId: data.role.id,
      });
      return data.role;
    },
    [accessContext, canPerformPermission, isDemoMode, user, teamCustomRoles, workspace?.companyId, workspace?.id, activeWorkspaceId, recordTeamActivity]
  );

  const deleteCustomRole = useCallback<CrmActions['deleteCustomRole']>(
    async (roleId) => {
      if (!canManageTeam(accessContext) && !canPerformPermission('manage_custom_roles')) {
        throw new CustomRolePermissionError('manage_custom_roles');
      }
      if (isDemoMode || !user) {
        setTeamCustomRoles((prev) => prev.filter((r) => r.id !== roleId));
        setTeamDirectoryMembers((prev) =>
          prev.map((m) => (m.customRoleId === roleId ? { ...m, customRoleId: null, customRoleName: null } : m))
        );
        recordTeamActivity({
          action: 'CUSTOM_ROLE_DELETED',
          summary: `Deleted custom role ${roleId}`,
          entityType: 'team',
          entityId: roleId,
        });
        return;
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(
        `/api/workspaces/${encodeURIComponent(wsId)}/team/custom-roles/${encodeURIComponent(roleId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${idToken}` },
        }
      );
      const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!resp.ok || !data.ok) {
        throw new Error(data.error || 'Unable to delete custom role.');
      }
      setTeamCustomRoles((prev) => prev.filter((r) => r.id !== roleId));
      recordTeamActivity({
        action: 'CUSTOM_ROLE_DELETED',
        summary: `Deleted custom role ${roleId}`,
        entityType: 'team',
        entityId: roleId,
      });
    },
    [accessContext, canPerformPermission, isDemoMode, user, activeWorkspaceId, workspace?.id, recordTeamActivity]
  );

  const createTeamShare = useCallback<CrmActions['createTeamShare']>(
    async (input) => {
      if (!canPerformPermission('share_records')) {
        throw new CustomRolePermissionError('share_records');
      }
      if (isDemoMode || !user) {
        const nowIso = new Date().toISOString();
        const recipientIds =
          input.scope === 'all'
            ? (teamDirectoryMembers.length > 0 ? teamDirectoryMembers.map((m) => m.uid) : ['rep_elena', 'rep_marcus'])
            : input.recipientUids && input.recipientUids.length > 0
              ? input.recipientUids
              : ['rep_elena'];
        const filteredPayload: Record<string, unknown> = { id: input.entityId };
        const fields = input.shareFields?.length
          ? input.shareFields
          : Object.keys(input.recordPayload).slice(0, 8);
        for (const f of fields) {
          if (f in input.recordPayload) filteredPayload[f] = input.recordPayload[f];
        }
        const hash = await sha256Hex(JSON.stringify(filteredPayload));
        const permission = input.permission === 'view' ? 'view' : 'edit';
        const created: ScopedShareCoordination[] = recipientIds.map((rid) => {
          const member = teamDirectoryMembers.find((m) => m.uid === rid);
          return {
            id: generateRecordId('shr'),
            workspaceId: workspace?.id || 'local',
            companyId: workspace?.companyId || 'local',
            entityType: input.entityType,
            entityId: input.entityId,
            entityLabel: input.entityLabel,
            senderUid: 'local',
            senderEmail: workspace?.ownerEmail || 'owner@veylo-crm.local',
            recipientUid: rid,
            recipientEmail: member?.email || `${rid}@veylo-crm.local`,
            scope: input.scope,
            permission,
            shareFields: fields,
            previewSummary: `${input.entityType.toUpperCase()}: ${input.entityLabel} (${permission === 'view' ? 'View only' : 'Can edit'})`,
            payloadSha256: hash,
            status: 'pending',
            expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
            createdAt: nowIso,
            updatedAt: nowIso,
          };
        });
        setTeamShares((prev) => [...created, ...prev]);
        if (teamSettings.notifyOnShare) {
          pushTeamNotification({
            kind: 'share',
            title: 'Scoped Record Shared',
            message: `Shared "${input.entityLabel}" (${permission === 'view' ? 'View only' : 'Can edit'}) for recipient preview.`,
            entityId: created[0]?.id,
          });
        }
        recordTeamActivity({
          action: 'RECORD_SHARED',
          summary: `Shared ${input.entityType} "${input.entityLabel}" (${permission === 'view' ? 'View only' : 'Can edit'})`,
          entityType: input.entityType,
          entityId: input.entityId,
        });
        return created;
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}/team/shares`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(input),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        shares?: ScopedShareCoordination[];
      };
      if (!resp.ok || !data.ok || !Array.isArray(data.shares)) {
        throw new Error(data.error || 'Unable to create scoped share.');
      }
      setTeamShares((prev) => [...data.shares!, ...prev]);
      recordTeamActivity({
        action: 'RECORD_SHARED',
        summary: `Shared ${input.entityType} "${input.entityLabel}" (${input.permission === 'view' ? 'View only' : 'Can edit'})`,
        entityType: input.entityType,
        entityId: input.entityId,
      });
      return data.shares;
    },
    [canPerformPermission, isDemoMode, user, teamDirectoryMembers, workspace?.id, workspace?.companyId, workspace?.ownerEmail, teamSettings.notifyOnShare, pushTeamNotification, recordTeamActivity, activeWorkspaceId]
  );

  const applyShareCoAccessToRecord = useCallback(
    async (share: ScopedShareCoordination, stagedRecord?: Record<string, unknown>) => {
      const member = teamDirectoryMembers.find((m) => m.uid === share.recipientUid);
      const displayName = member?.displayName || share.recipientEmail || share.recipientUid;
      const permission: 'view' | 'edit' = share.permission === 'view' ? 'view' : 'edit';
      const nowIso = new Date().toISOString();
      const nowDate = new Date();
      const mergeCollab = (item: {
        id: string;
        sharedWithUids?: string[];
        collaborators?: Array<{
          uid: string;
          email: string;
          displayName: string;
          permission?: 'view' | 'edit';
          grantedByUid?: string;
          grantedAt: string;
        }>;
      }) => {
        const nextSharedWithUids = Array.from(
          new Set([...(item.sharedWithUids || []), share.recipientUid])
        );
        const existingCollabs = item.collaborators || [];
        const hasCollab = existingCollabs.some((c) => c.uid === share.recipientUid);
        const nextCollaborators = hasCollab
          ? existingCollabs.map((c) =>
              c.uid === share.recipientUid
                ? { ...c, permission, grantedByUid: share.senderUid, grantedAt: nowIso }
                : c
            )
          : [
              ...existingCollabs,
              {
                uid: share.recipientUid,
                email: share.recipientEmail,
                displayName,
                permission,
                grantedByUid: share.senderUid,
                grantedAt: nowIso,
              },
            ];
        return { nextSharedWithUids, nextCollaborators };
      };

      if (share.entityType === 'deal') {
        const existing = latestCrmStateRef.current.deals.find((d) => d.id === share.entityId);
        const merged = mergeCollab(existing || { id: share.entityId });
        if (existing) {
          const nextDeals = latestCrmStateRef.current.deals.map((d) =>
            d.id === share.entityId
              ? {
                  ...d,
                  sharedWithUids: merged.nextSharedWithUids,
                  collaborators: merged.nextCollaborators,
                  updatedAt: nowDate,
                }
              : d
          );
          latestCrmStateRef.current = { ...latestCrmStateRef.current, deals: nextDeals };
          setDeals(nextDeals);
          if (user && !isDemoMode) {
            await enqueueByosOperation({
              entityType: 'deal',
              operation: 'update',
              recordId: share.entityId,
              payload: {
                sharedWithUids: merged.nextSharedWithUids,
                collaborators: merged.nextCollaborators,
              },
              snapshotOverride: buildSnapshotFromState({ deals: nextDeals }),
            });
          }
        } else if (stagedRecord) {
          const hydrated: Deal = {
            id: share.entityId,
            ownerId: String(stagedRecord.ownerId || share.senderUid),
            ownerName: String(stagedRecord.ownerName || share.senderEmail.split('@')[0]),
            sourceWorkspaceId: share.workspaceId,
            sharedWithUids: merged.nextSharedWithUids,
            collaborators: merged.nextCollaborators,
            pipelineId: String(stagedRecord.pipelineId || 'pipe_sales'),
            title: String(stagedRecord.title || share.entityLabel),
            companyId: String(stagedRecord.companyId || ''),
            companyName: String(stagedRecord.companyName || ''),
            contactId: String(stagedRecord.contactId || ''),
            contactName: String(stagedRecord.contactName || ''),
            value: Number(stagedRecord.value) || 0,
            stage: (String(stagedRecord.stage || 'Discovery') as Deal['stage']),
            probability: Number(stagedRecord.probability) || 25,
            status: (String(stagedRecord.status || 'Open') as Deal['status']),
            priority: (String(stagedRecord.priority || 'Medium') as Deal['priority']),
            expectedCloseDate: String(stagedRecord.expectedCloseDate || todayISO()),
            source: (String(stagedRecord.source || 'Referral') as Deal['source']),
            lostReason: '',
            notes: String(stagedRecord.notes || ''),
            customValues: {},
            createdAt: nowDate,
            updatedAt: nowDate,
          };
          const nextDeals = [hydrated, ...latestCrmStateRef.current.deals];
          latestCrmStateRef.current = { ...latestCrmStateRef.current, deals: nextDeals };
          setDeals(nextDeals);
          if (user && !isDemoMode) {
            await enqueueByosOperation({
              entityType: 'deal',
              operation: 'create',
              recordId: hydrated.id,
              payload: hydrated as unknown as Record<string, unknown>,
              snapshotOverride: buildSnapshotFromState({ deals: nextDeals }),
            });
          }
        }
      } else if (share.entityType === 'contact') {
        const existing = latestCrmStateRef.current.contacts.find((c) => c.id === share.entityId);
        const merged = mergeCollab(existing || { id: share.entityId });
        if (existing) {
          const nextContacts = latestCrmStateRef.current.contacts.map((c) =>
            c.id === share.entityId
              ? {
                  ...c,
                  sharedWithUids: merged.nextSharedWithUids,
                  collaborators: merged.nextCollaborators,
                  updatedAt: nowDate,
                }
              : c
          );
          latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
          setContacts(nextContacts);
          if (user && !isDemoMode) {
            await enqueueByosOperation({
              entityType: 'contact',
              operation: 'update',
              recordId: share.entityId,
              payload: {
                sharedWithUids: merged.nextSharedWithUids,
                collaborators: merged.nextCollaborators,
              },
              snapshotOverride: buildSnapshotFromState({ contacts: nextContacts }),
            });
          }
        } else if (stagedRecord) {
          const nameParts = String(share.entityLabel || '').trim().split(/\s+/);
          const hydrated: Contact = {
            id: share.entityId,
            ownerId: String(stagedRecord.ownerId || share.senderUid),
            ownerName: String(stagedRecord.ownerName || share.senderEmail.split('@')[0]),
            sourceWorkspaceId: share.workspaceId,
            sharedWithUids: merged.nextSharedWithUids,
            collaborators: merged.nextCollaborators,
            firstName: String(stagedRecord.firstName || nameParts[0] || 'Shared'),
            lastName: String(stagedRecord.lastName || nameParts.slice(1).join(' ') || 'Contact'),
            email: String(stagedRecord.email || ''),
            phone: String(stagedRecord.phone || ''),
            jobTitle: String(stagedRecord.jobTitle || ''),
            companyId: String(stagedRecord.companyId || ''),
            companyName: String(stagedRecord.companyName || ''),
            lifecycleStage: (String(stagedRecord.lifecycleStage || 'Lead') as Contact['lifecycleStage']),
            leadStatus: (String(stagedRecord.leadStatus || 'New') as Contact['leadStatus']),
            leadScore: Number(stagedRecord.leadScore) || 0,
            source: (String(stagedRecord.source || 'Referral') as Contact['source']),
            tags: Array.isArray(stagedRecord.tags) ? (stagedRecord.tags as string[]) : [],
            notes: String(stagedRecord.notes || ''),
            lastContactedAt: String(stagedRecord.lastContactedAt || nowIso),
            customValues: {},
            createdAt: nowDate,
            updatedAt: nowDate,
          };
          const nextContacts = [hydrated, ...latestCrmStateRef.current.contacts];
          latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
          setContacts(nextContacts);
          if (user && !isDemoMode) {
            await enqueueByosOperation({
              entityType: 'contact',
              operation: 'create',
              recordId: hydrated.id,
              payload: hydrated as unknown as Record<string, unknown>,
              snapshotOverride: buildSnapshotFromState({ contacts: nextContacts }),
            });
          }
        }
      } else if (share.entityType === 'company') {
        const existing = latestCrmStateRef.current.companies.find((c) => c.id === share.entityId);
        const merged = mergeCollab(existing || { id: share.entityId });
        if (existing) {
          const nextCompanies = latestCrmStateRef.current.companies.map((c) =>
            c.id === share.entityId
              ? {
                  ...c,
                  sharedWithUids: merged.nextSharedWithUids,
                  collaborators: merged.nextCollaborators,
                  updatedAt: nowDate,
                }
              : c
          );
          latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCompanies };
          setCompanies(nextCompanies);
          if (user && !isDemoMode) {
            await enqueueByosOperation({
              entityType: 'company',
              operation: 'update',
              recordId: share.entityId,
              payload: {
                sharedWithUids: merged.nextSharedWithUids,
                collaborators: merged.nextCollaborators,
              },
              snapshotOverride: buildSnapshotFromState({ companies: nextCompanies }),
            });
          }
        } else if (stagedRecord) {
          const hydrated: Company = {
            id: share.entityId,
            ownerId: String(stagedRecord.ownerId || share.senderUid),
            ownerName: String(stagedRecord.ownerName || share.senderEmail.split('@')[0]),
            sourceWorkspaceId: share.workspaceId,
            sharedWithUids: merged.nextSharedWithUids,
            collaborators: merged.nextCollaborators,
            name: String(stagedRecord.name || share.entityLabel),
            domain: String(stagedRecord.domain || ''),
            industry: String(stagedRecord.industry || 'Software'),
            size: (String(stagedRecord.size || '11-50') as Company['size']),
            annualRevenue: Number(stagedRecord.annualRevenue) || 0,
            phone: String(stagedRecord.phone || ''),
            city: String(stagedRecord.city || ''),
            country: String(stagedRecord.country || ''),
            accountType: (String(stagedRecord.accountType || 'Prospect') as Company['accountType']),
            notes: String(stagedRecord.notes || ''),
            customValues: {},
            createdAt: nowDate,
            updatedAt: nowDate,
          };
          const nextCompanies = [hydrated, ...latestCrmStateRef.current.companies];
          latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCompanies };
          setCompanies(nextCompanies);
          if (user && !isDemoMode) {
            await enqueueByosOperation({
              entityType: 'company',
              operation: 'create',
              recordId: hydrated.id,
              payload: hydrated as unknown as Record<string, unknown>,
              snapshotOverride: buildSnapshotFromState({ companies: nextCompanies }),
            });
          }
        }
      }
    },
    [teamDirectoryMembers, user, isDemoMode, enqueueByosOperation, buildSnapshotFromState]
  );

  const removeShareCoAccessFromRecord = useCallback(
    async (share: ScopedShareCoordination) => {
      const nowDate = new Date();
      const strip = <T extends { id: string; sharedWithUids?: string[]; collaborators?: Array<{ uid: string; email: string; displayName: string; permission?: 'view' | 'edit'; grantedByUid?: string; grantedAt: string }> }>(item: T) => ({
        ...item,
        sharedWithUids: (item.sharedWithUids || []).filter((uid) => uid !== share.recipientUid),
        collaborators: (item.collaborators || []).filter((c) => c.uid !== share.recipientUid),
        updatedAt: nowDate,
      });

      if (share.entityType === 'deal') {
        const existing = latestCrmStateRef.current.deals.find((d) => d.id === share.entityId);
        if (!existing) return;
        const nextDeals = latestCrmStateRef.current.deals.map((d) => (d.id === share.entityId ? strip(d) : d));
        const updated = nextDeals.find((d) => d.id === share.entityId)!;
        latestCrmStateRef.current = { ...latestCrmStateRef.current, deals: nextDeals };
        setDeals(nextDeals);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'deal',
            operation: 'update',
            recordId: share.entityId,
            payload: { sharedWithUids: updated.sharedWithUids, collaborators: updated.collaborators },
            snapshotOverride: buildSnapshotFromState({ deals: nextDeals }),
          });
        }
      } else if (share.entityType === 'contact') {
        const existing = latestCrmStateRef.current.contacts.find((c) => c.id === share.entityId);
        if (!existing) return;
        const nextContacts = latestCrmStateRef.current.contacts.map((c) => (c.id === share.entityId ? strip(c) : c));
        const updated = nextContacts.find((c) => c.id === share.entityId)!;
        latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
        setContacts(nextContacts);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'contact',
            operation: 'update',
            recordId: share.entityId,
            payload: { sharedWithUids: updated.sharedWithUids, collaborators: updated.collaborators },
            snapshotOverride: buildSnapshotFromState({ contacts: nextContacts }),
          });
        }
      } else if (share.entityType === 'company') {
        const existing = latestCrmStateRef.current.companies.find((c) => c.id === share.entityId);
        if (!existing) return;
        const nextCompanies = latestCrmStateRef.current.companies.map((c) => (c.id === share.entityId ? strip(c) : c));
        const updated = nextCompanies.find((c) => c.id === share.entityId)!;
        latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCompanies };
        setCompanies(nextCompanies);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'company',
            operation: 'update',
            recordId: share.entityId,
            payload: { sharedWithUids: updated.sharedWithUids, collaborators: updated.collaborators },
            snapshotOverride: buildSnapshotFromState({ companies: nextCompanies }),
          });
        }
      }
    },
    [user, isDemoMode, enqueueByosOperation, buildSnapshotFromState]
  );

  const actOnTeamShare = useCallback<CrmActions['actOnTeamShare']>(
    async (shareId, action, permissionOverride) => {
      if (action === 'accept' && !canPerformPermission('accept_assignments')) {
        throw new CustomRolePermissionError('accept_assignments');
      }
      if (isDemoMode || !user) {
        const target = teamShares.find((s) => s.id === shareId);
        if (!target) throw new Error('Shared record not found.');
        const payload = {
          id: target.entityId,
          label: target.entityLabel,
          entityType: target.entityType,
          shareFields: target.shareFields,
          previewSummary: target.previewSummary,
        };
        if (action === 'preview') {
          return { share: target, payload };
        }
        if (action === 'update_permission') {
          const nextPerm = permissionOverride === 'view' ? 'view' : 'edit';
          const updated: ScopedShareCoordination = {
            ...target,
            permission: nextPerm,
            previewSummary: `${target.entityType.toUpperCase()}: ${target.entityLabel} (${nextPerm === 'view' ? 'View only' : 'Can edit'})`,
            updatedAt: new Date().toISOString(),
          };
          setTeamShares((prev) => prev.map((s) => (s.id === shareId ? updated : s)));
          await applyShareCoAccessToRecord(updated);
          recordTeamActivity({
            action: 'SHARE_PERMISSION_UPDATED',
            summary: `Updated access for "${target.entityLabel}" to ${nextPerm === 'view' ? 'View only' : 'Can edit'}`,
            entityType: target.entityType,
            entityId: target.entityId,
          });
          return { share: updated };
        }
        const nextStatus = action === 'accept' ? 'accepted' : action === 'reject' ? 'rejected' : 'revoked';
        const updated: ScopedShareCoordination = {
          ...target,
          status: nextStatus,
          updatedAt: new Date().toISOString(),
        };
        setTeamShares((prev) => prev.map((s) => (s.id === shareId ? updated : s)));
        if (action === 'accept') {
          await applyShareCoAccessToRecord(updated, payload);
        } else if (action === 'revoke') {
          await removeShareCoAccessFromRecord(updated);
        }
        recordTeamActivity({
          action: `SHARE_${nextStatus.toUpperCase()}`,
          summary: `${nextStatus} share for "${target.entityLabel}"`,
          entityType: target.entityType,
          entityId: target.entityId,
        });
        return { share: updated, ...(action === 'accept' ? { payload } : {}) };
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(
        `/api/workspaces/${encodeURIComponent(wsId)}/team/shares/${encodeURIComponent(shareId)}/action`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            action,
            ...(permissionOverride ? { permission: permissionOverride } : {}),
          }),
        }
      );
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        coordination?: ScopedShareCoordination;
        record?: Record<string, unknown>;
      };
      if (!resp.ok || !data.ok || !data.coordination) {
        throw new Error(data.error || 'Unable to process shared record action.');
      }
      setTeamShares((prev) => prev.map((s) => (s.id === shareId ? data.coordination! : s)));
      if (action === 'accept' || action === 'update_permission') {
        await applyShareCoAccessToRecord(data.coordination, data.record);
      } else if (action === 'revoke') {
        await removeShareCoAccessFromRecord(data.coordination);
      }
      if (action !== 'preview') {
        recordTeamActivity({
          action: `SHARE_${data.coordination.status.toUpperCase()}`,
          summary: `${data.coordination.status} share for "${data.coordination.entityLabel}"`,
          entityType: data.coordination.entityType,
          entityId: data.coordination.entityId,
        });
      }
      return { share: data.coordination, payload: data.record };
    },
    [
      canPerformPermission,
      isDemoMode,
      user,
      teamShares,
      activeWorkspaceId,
      workspace?.id,
      recordTeamActivity,
      applyShareCoAccessToRecord,
      removeShareCoAccessFromRecord,
    ]
  );

  const assignTeamLead = useCallback<CrmActions['assignTeamLead']>(
    async (input) => {
      if (!canPerformPermission('assign_leads')) {
        throw new CustomRolePermissionError('assign_leads');
      }
      if (isDemoMode || !user) {
        if (input.mode === 'round_robin' && !teamSettings.roundRobinEnabled) {
          throw new Error('Round-Robin assignment is disabled. Company Owner must enable it in Team Settings.');
        }
        const pool =
          teamDirectoryMembers.filter((m) => m.status === 'active').length > 0
            ? teamDirectoryMembers.filter((m) => m.status === 'active')
            : [
                { uid: 'local', email: workspace?.ownerEmail || 'owner@veylo-crm.local' },
                { uid: 'rep_elena', email: 'elena@veylo-crm.local' },
                { uid: 'rep_marcus', email: 'marcus@veylo-crm.local' },
              ];
        const chosen =
          input.mode === 'round_robin'
            ? pool[leadAssignments.length % pool.length]
            : pool.find((m) => m.uid === input.assigneeUid) || pool[0];
        const nowIso = new Date().toISOString();
        const record: LeadAssignmentRecord = {
          id: `asg_${input.leadId}`,
          workspaceId: workspace?.id || 'local',
          companyId: workspace?.companyId || 'local',
          leadId: input.leadId,
          leadName: input.leadName,
          leadEmail: input.leadEmail.toLowerCase(),
          source: input.source || 'Inbound Form',
          mode: input.mode,
          assignedToUid: chosen.uid,
          assignedToEmail: chosen.email,
          assignedByUid: 'local',
          status: 'assigned',
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        setLeadAssignments((prev) => [record, ...prev.filter((a) => a.id !== record.id)]);
        pushTeamNotification({
          kind: 'assignment',
          title: 'Lead Assigned',
          message: `${input.leadName} assigned to ${chosen.email} (${input.mode}).`,
          entityId: record.id,
        });
        recordTeamActivity({
          action: 'LEAD_ASSIGNED',
          summary: `Assigned lead "${input.leadName}" to ${chosen.email} via ${input.mode}`,
          entityType: 'contact',
          entityId: input.leadId,
        });
        return record;
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}/team/assignments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(input),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        assignment?: LeadAssignmentRecord;
      };
      if (!resp.ok || !data.ok || !data.assignment) {
        throw new Error(data.error || 'Unable to assign lead.');
      }
      setLeadAssignments((prev) => [data.assignment!, ...prev.filter((a) => a.id !== data.assignment!.id)]);
      recordTeamActivity({
        action: 'LEAD_ASSIGNED',
        summary: `Assigned lead "${data.assignment.leadName}" to ${data.assignment.assignedToEmail}`,
        entityType: 'contact',
        entityId: data.assignment.leadId,
      });
      return data.assignment;
    },
    [canPerformPermission, isDemoMode, user, teamSettings.roundRobinEnabled, teamDirectoryMembers, workspace?.ownerEmail, workspace?.id, workspace?.companyId, leadAssignments.length, pushTeamNotification, recordTeamActivity, activeWorkspaceId]
  );

  const toggleTeamRoundRobin = useCallback<CrmActions['toggleTeamRoundRobin']>(
    async (enabled) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins may change Round-Robin settings.');
      }
      if (!isDemoMode && user) {
        const wsId = activeWorkspaceId || workspace?.id || user.uid;
        const idToken = await user.getIdToken();
        const resp = await fetch(
          `/api/workspaces/${encodeURIComponent(wsId)}/team/assignments/settings`,
          {
            method: 'PATCH',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({ roundRobinEnabled: Boolean(enabled) }),
          }
        );
        const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; error?: string };
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || 'Unable to update round-robin setting.');
        }
      }
      setTeamSettings((prev) => ({
        ...prev,
        roundRobinEnabled: Boolean(enabled),
        updatedAt: new Date().toISOString(),
      }));
      recordTeamActivity({
        action: 'ROUND_ROBIN_TOGGLED',
        summary: `${enabled ? 'Enabled' : 'Disabled'} automated round-robin lead routing`,
        entityType: 'settings',
        entityId: 'team_settings',
      });
    },
    [accessContext, isDemoMode, user, activeWorkspaceId, workspace?.id, recordTeamActivity]
  );

  const initiateOwnershipTransfer = useCallback<CrmActions['initiateOwnershipTransfer']>(
    async (input) => {
      if (!canPerformPermission('transfer_records')) {
        throw new CustomRolePermissionError('transfer_records');
      }
      if (isDemoMode || !user) {
        const nowIso = new Date().toISOString();
        const sha = await sha256Hex(JSON.stringify({ id: input.entityId, ...input.recordPayload }));
        const targetMember = teamDirectoryMembers.find((m) => m.uid === input.newOwnerUid);
        const transfer: OwnershipTransferCoordination = {
          id: generateRecordId('txf'),
          workspaceId: workspace?.id || 'local',
          companyId: workspace?.companyId || 'local',
          entityType: input.entityType,
          entityId: input.entityId,
          entityLabel: input.entityLabel,
          originalOwnerUid: String(input.recordPayload.ownerId || 'local'),
          previousOwnerUid: 'local',
          newOwnerUid: input.newOwnerUid,
          newOwnerEmail: targetMember?.email || `${input.newOwnerUid}@veylo-crm.local`,
          initiatedByUid: 'local',
          status: 'awaiting_destination_ack',
          stagedSha256: sha,
          expiresAt: new Date(Date.now() + 7 * 86400_000).toISOString(),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        setOwnershipTransfers((prev) => [transfer, ...prev]);
        if (teamSettings.notifyOnTransfer) {
          pushTeamNotification({
            kind: 'transfer',
            title: 'Ownership Transfer Staged',
            message: `Staged "${input.entityLabel}" for ${transfer.newOwnerEmail} (awaiting SHA-256 ACK).`,
            entityId: transfer.id,
          });
        }
        recordTeamActivity({
          action: 'TRANSFER_INITIATED',
          summary: `Initiated ownership transfer of ${input.entityType} "${input.entityLabel}" to ${transfer.newOwnerEmail}`,
          entityType: input.entityType,
          entityId: input.entityId,
        });
        return transfer;
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(`/api/workspaces/${encodeURIComponent(wsId)}/team/transfers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify(input),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        transfer?: OwnershipTransferCoordination;
      };
      if (!resp.ok || !data.ok || !data.transfer) {
        throw new Error(data.error || 'Unable to initiate ownership transfer.');
      }
      setOwnershipTransfers((prev) => [data.transfer!, ...prev]);
      recordTeamActivity({
        action: 'TRANSFER_INITIATED',
        summary: `Initiated ownership transfer of "${data.transfer.entityLabel}"`,
        entityType: data.transfer.entityType,
        entityId: data.transfer.entityId,
      });
      return data.transfer;
    },
    [canPerformPermission, isDemoMode, user, teamDirectoryMembers, workspace?.id, workspace?.companyId, teamSettings.notifyOnTransfer, pushTeamNotification, recordTeamActivity, activeWorkspaceId]
  );

  const pullAndVerifyTransfer = useCallback<CrmActions['pullAndVerifyTransfer']>(
    async (transferId) => {
      if (isDemoMode || !user) {
        const target = ownershipTransfers.find((t) => t.id === transferId);
        if (!target) throw new Error('Transfer not found.');
        const payload = {
          id: target.entityId,
          entityType: target.entityType,
          entityLabel: target.entityLabel,
          ownerId: target.newOwnerUid,
        };
        return {
          transfer: target,
          computedSha256: target.stagedSha256,
          payload,
        };
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(
        `/api/workspaces/${encodeURIComponent(wsId)}/team/transfers/${encodeURIComponent(transferId)}/pull`,
        {
          headers: { Authorization: `Bearer ${idToken}` },
        }
      );
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        coordination?: OwnershipTransferCoordination;
        record?: Record<string, unknown>;
      };
      if (!resp.ok || !data.ok || !data.coordination || !data.record) {
        throw new Error(data.error || 'Unable to pull staged transfer payload.');
      }
      const computedSha256 = await sha256Hex(JSON.stringify(data.record));
      return {
        transfer: data.coordination,
        computedSha256,
        payload: data.record,
      };
    },
    [isDemoMode, user, ownershipTransfers, activeWorkspaceId, workspace?.id]
  );

  const applyCompletedTransferToRecord = useCallback(
    async (
      transfer: OwnershipTransferCoordination,
      stagedPayload?: Record<string, unknown>
    ): Promise<boolean> => {
      const targetMember = teamDirectoryMembers.find((m) => m.uid === transfer.newOwnerUid);
      const prevMember = teamDirectoryMembers.find((m) => m.uid === transfer.previousOwnerUid);
      const resolvedOwnerName =
        transfer.newOwnerName || targetMember?.displayName || transfer.newOwnerEmail || transfer.newOwnerUid;
      const resolvedPrevName =
        transfer.previousOwnerName ||
        prevMember?.displayName ||
        transfer.previousOwnerUid;
      const resolvedPrevEmail = prevMember?.email || '';
      const nowIso = new Date().toISOString();
      const nowDate = new Date();
      const opId = transfer.operationId || `op_${transfer.id}`;

      const buildOwnershipPatch = <
        T extends {
          id: string;
          ownerId: string;
          ownerName: string;
          originalOwnerId?: string;
          sourceWorkspaceId?: string;
          sharedWithUids?: string[];
          collaborators?: Array<{
            uid: string;
            email: string;
            displayName: string;
            permission?: 'view' | 'edit';
            grantedByUid?: string;
            grantedAt: string;
          }>;
          ownershipHistory?: Array<{
            id: string;
            previousOwnerUid: string;
            previousOwnerName: string;
            newOwnerUid: string;
            newOwnerName: string;
            actorUid: string;
            actorName: string;
            operationId: string;
            timestamp: string;
            note?: string;
          }>;
        },
      >(
        existing: T | undefined
      ) => {
        const baseCollabs = (existing?.collaborators || []).filter(
          (c) => c.uid !== transfer.newOwnerUid
        );
        const hasPrev = baseCollabs.some((c) => c.uid === transfer.previousOwnerUid);
        const nextCollaborators = hasPrev
          ? baseCollabs.map((c) =>
              c.uid === transfer.previousOwnerUid
                ? { ...c, permission: 'view' as const, grantedByUid: transfer.initiatedByUid, grantedAt: nowIso }
                : c
            )
          : [
              ...baseCollabs,
              {
                uid: transfer.previousOwnerUid,
                email: resolvedPrevEmail,
                displayName: resolvedPrevName,
                permission: 'view' as const,
                grantedByUid: transfer.initiatedByUid,
                grantedAt: nowIso,
              },
            ];
        const nextSharedWithUids = Array.from(
          new Set([
            ...(existing?.sharedWithUids || []).filter((u) => u !== transfer.newOwnerUid),
            transfer.previousOwnerUid,
          ])
        );
        const baseHistory = existing?.ownershipHistory || [];
        const hasOp = baseHistory.some((h) => h.operationId === opId);
        const nextOwnershipHistory = hasOp
          ? baseHistory
          : [
              ...baseHistory,
              {
                id: `own_${transfer.id}`,
                previousOwnerUid: transfer.previousOwnerUid,
                previousOwnerName: resolvedPrevName,
                newOwnerUid: transfer.newOwnerUid,
                newOwnerName: resolvedOwnerName,
                actorUid: transfer.initiatedByUid,
                actorName: resolvedPrevName,
                operationId: opId,
                timestamp: nowIso,
                note: 'Previous owner retained with View only access.',
              },
            ];
        return {
          originalOwnerId: existing?.originalOwnerId || transfer.originalOwnerUid || transfer.previousOwnerUid,
          sourceWorkspaceId: existing?.sourceWorkspaceId || transfer.workspaceId,
          ownerId: transfer.newOwnerUid,
          ownerName: resolvedOwnerName,
          sharedWithUids: nextSharedWithUids,
          collaborators: nextCollaborators,
          ownershipHistory: nextOwnershipHistory,
        };
      };

      if (transfer.entityType === 'deal') {
        const existing = latestCrmStateRef.current.deals.find((d) => d.id === transfer.entityId);
        const patch = buildOwnershipPatch(existing);
        let nextDeals: Deal[];
        if (existing) {
          nextDeals = latestCrmStateRef.current.deals.map((d) =>
            d.id === transfer.entityId ? { ...d, ...patch, updatedAt: nowDate } : d
          );
        } else {
          const src = stagedPayload || {};
          const hydrated: Deal = {
            id: transfer.entityId,
            ...patch,
            pipelineId: String(src.pipelineId || 'pipe_sales'),
            title: String(src.title || transfer.entityLabel),
            companyId: String(src.companyId || ''),
            companyName: String(src.companyName || ''),
            contactId: String(src.contactId || ''),
            contactName: String(src.contactName || ''),
            value: Number(src.value) || 0,
            stage: (String(src.stage || 'Discovery') as Deal['stage']),
            probability: Number(src.probability) || 25,
            status: (String(src.status || 'Open') as Deal['status']),
            priority: (String(src.priority || 'Medium') as Deal['priority']),
            expectedCloseDate: String(src.expectedCloseDate || todayISO()),
            source: (String(src.source || 'Referral') as Deal['source']),
            lostReason: String(src.lostReason || ''),
            notes: String(src.notes || ''),
            customValues: {},
            createdAt: nowDate,
            updatedAt: nowDate,
          };
          nextDeals = [hydrated, ...latestCrmStateRef.current.deals];
        }
        latestCrmStateRef.current = { ...latestCrmStateRef.current, deals: nextDeals };
        setDeals(nextDeals);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'deal',
            operation: existing ? 'update' : 'create',
            recordId: transfer.entityId,
            payload: patch,
            snapshotOverride: buildSnapshotFromState({ deals: nextDeals }),
          });
        }
        return latestCrmStateRef.current.deals.some(
          (d) => d.id === transfer.entityId && d.ownerId === transfer.newOwnerUid
        );
      } else if (transfer.entityType === 'contact') {
        const existing = latestCrmStateRef.current.contacts.find((c) => c.id === transfer.entityId);
        const patch = buildOwnershipPatch(existing);
        let nextContacts: Contact[];
        if (existing) {
          nextContacts = latestCrmStateRef.current.contacts.map((c) =>
            c.id === transfer.entityId ? { ...c, ...patch, updatedAt: nowDate } : c
          );
        } else {
          const src = stagedPayload || {};
          const parts = String(transfer.entityLabel || '').trim().split(/\s+/);
          const hydrated: Contact = {
            id: transfer.entityId,
            ...patch,
            firstName: String(src.firstName || parts[0] || 'Transferred'),
            lastName: String(src.lastName || parts.slice(1).join(' ') || 'Lead'),
            email: String(src.email || ''),
            phone: String(src.phone || ''),
            jobTitle: String(src.jobTitle || ''),
            companyId: String(src.companyId || ''),
            companyName: String(src.companyName || ''),
            lifecycleStage: (String(src.lifecycleStage || 'Lead') as Contact['lifecycleStage']),
            leadStatus: (String(src.leadStatus || 'New') as Contact['leadStatus']),
            leadScore: Number(src.leadScore) || 0,
            source: (String(src.source || 'Referral') as Contact['source']),
            tags: Array.isArray(src.tags) ? (src.tags as string[]) : [],
            notes: String(src.notes || ''),
            lastContactedAt: String(src.lastContactedAt || nowIso),
            customValues: {},
            createdAt: nowDate,
            updatedAt: nowDate,
          };
          nextContacts = [hydrated, ...latestCrmStateRef.current.contacts];
        }
        latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: nextContacts };
        setContacts(nextContacts);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'contact',
            operation: existing ? 'update' : 'create',
            recordId: transfer.entityId,
            payload: patch,
            snapshotOverride: buildSnapshotFromState({ contacts: nextContacts }),
          });
        }
        return latestCrmStateRef.current.contacts.some(
          (c) => c.id === transfer.entityId && c.ownerId === transfer.newOwnerUid
        );
      } else {
        const existing = latestCrmStateRef.current.companies.find((c) => c.id === transfer.entityId);
        const patch = buildOwnershipPatch(existing);
        let nextCompanies: Company[];
        if (existing) {
          nextCompanies = latestCrmStateRef.current.companies.map((c) =>
            c.id === transfer.entityId ? { ...c, ...patch, updatedAt: nowDate } : c
          );
        } else {
          const src = stagedPayload || {};
          const hydrated: Company = {
            id: transfer.entityId,
            ...patch,
            name: String(src.name || transfer.entityLabel),
            domain: String(src.domain || ''),
            industry: String(src.industry || 'Software'),
            size: (String(src.size || '11-50') as Company['size']),
            annualRevenue: Number(src.annualRevenue) || 0,
            phone: String(src.phone || ''),
            city: String(src.city || ''),
            country: String(src.country || ''),
            accountType: (String(src.accountType || 'Prospect') as Company['accountType']),
            notes: String(src.notes || ''),
            customValues: {},
            createdAt: nowDate,
            updatedAt: nowDate,
          };
          nextCompanies = [hydrated, ...latestCrmStateRef.current.companies];
        }
        latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: nextCompanies };
        setCompanies(nextCompanies);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'company',
            operation: existing ? 'update' : 'create',
            recordId: transfer.entityId,
            payload: patch,
            snapshotOverride: buildSnapshotFromState({ companies: nextCompanies }),
          });
        }
        return latestCrmStateRef.current.companies.some(
          (c) => c.id === transfer.entityId && c.ownerId === transfer.newOwnerUid
        );
      }
    },
    [teamDirectoryMembers, user, isDemoMode, enqueueByosOperation, buildSnapshotFromState]
  );

  const commitOwnershipTransfer = useCallback<CrmActions['commitOwnershipTransfer']>(
    async (transferId, destinationChecksumSha256, simulateFailureReason, options) => {
      if (isDemoMode || !user) {
        const target = ownershipTransfers.find((t) => t.id === transferId);
        if (!target) throw new Error('Transfer not found.');
        if (target.status === 'completed') return target;
        const nowIso = new Date().toISOString();
        if (simulateFailureReason) {
          const failed: OwnershipTransferCoordination = {
            ...target,
            status: 'failed',
            failureReason: simulateFailureReason,
            updatedAt: nowIso,
          };
          setOwnershipTransfers((prev) => prev.map((t) => (t.id === transferId ? failed : t)));
          return failed;
        }
        if (destinationChecksumSha256.trim().toLowerCase() !== target.stagedSha256.toLowerCase()) {
          const failed: OwnershipTransferCoordination = {
            ...target,
            status: 'failed',
            destinationVerifiedSha256: destinationChecksumSha256,
            failureReason: 'Destination SHA-256 verification failed. Source record intact.',
            updatedAt: nowIso,
          };
          setOwnershipTransfers((prev) => prev.map((t) => (t.id === transferId ? failed : t)));
          throw new Error(failed.failureReason!);
        }
        const completed: OwnershipTransferCoordination = {
          ...target,
          status: 'completed',
          previousOwnerRetainedPermission: 'view',
          destinationVerifiedSha256: destinationChecksumSha256,
          destinationReadBackVerified: true,
          failureReason: null,
          completedAt: nowIso,
          updatedAt: nowIso,
        };
        await applyCompletedTransferToRecord(completed, options?.recordPayload);
        setOwnershipTransfers((prev) => prev.map((t) => (t.id === transferId ? completed : t)));
        recordTeamActivity({
          action: 'TRANSFER_COMPLETED',
          summary: `Verified & committed transfer for "${target.entityLabel}" (previous owner keeps View only access)`,
          entityType: target.entityType,
          entityId: target.entityId,
        });
        return completed;
      }

      // BYOS Gate: require connected writable CRM storage before accepting/finalizing a transfer
      if (!simulateFailureReason && !workspace?.storageConnected) {
        throw new Error('Connect your CRM storage before accepting this Lead.');
      }

      const targetLocal = ownershipTransfers.find((t) => t.id === transferId);
      let readBackVerified = options?.readBackVerified ?? false;
      if (!simulateFailureReason && targetLocal && !readBackVerified) {
        // Two-phase: write record to destination BYOS & verify read-back BEFORE committing on server
        readBackVerified = await applyCompletedTransferToRecord(
          targetLocal,
          options?.recordPayload
        );
        if (!readBackVerified) {
          throw new Error(
            'Could not verify the Lead was saved to your CRM storage. Transfer remains pending.'
          );
        }
      }

      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(
        `/api/workspaces/${encodeURIComponent(wsId)}/team/transfers/${encodeURIComponent(transferId)}/commit`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            destinationChecksumSha256,
            operationId: options?.operationId || targetLocal?.operationId,
            readBackVerified: simulateFailureReason ? false : readBackVerified,
            ...(simulateFailureReason ? { simulateFailureReason } : {}),
          }),
        }
      );
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        transfer?: OwnershipTransferCoordination;
      };
      if (!resp.ok || !data.ok || !data.transfer) {
        await refreshTeamHub().catch(() => undefined);
        throw new Error(data.error || 'Unable to verify and commit transfer.');
      }
      setOwnershipTransfers((prev) => prev.map((t) => (t.id === transferId ? data.transfer! : t)));
      if (data.transfer.status === 'completed' && !readBackVerified) {
        await applyCompletedTransferToRecord(data.transfer, options?.recordPayload);
      }
      recordTeamActivity({
        action: data.transfer.status === 'completed' ? 'TRANSFER_COMPLETED' : 'TRANSFER_FAILED',
        summary: `Transfer for "${data.transfer.entityLabel}" -> ${data.transfer.status}`,
        entityType: data.transfer.entityType,
        entityId: data.transfer.entityId,
      });
      return data.transfer;
    },
    [
      isDemoMode,
      user,
      ownershipTransfers,
      recordTeamActivity,
      activeWorkspaceId,
      workspace?.id,
      workspace?.storageConnected,
      refreshTeamHub,
      applyCompletedTransferToRecord,
    ]
  );

  const cancelOwnershipTransfer = useCallback<CrmActions['cancelOwnershipTransfer']>(
    async (transferId) => {
      if (isDemoMode || !user) {
        const target = ownershipTransfers.find((t) => t.id === transferId);
        if (!target) throw new Error('Transfer not found.');
        const cancelled: OwnershipTransferCoordination = {
          ...target,
          status: 'cancelled',
          updatedAt: new Date().toISOString(),
        };
        setOwnershipTransfers((prev) => prev.map((t) => (t.id === transferId ? cancelled : t)));
        recordTeamActivity({
          action: 'TRANSFER_CANCELLED',
          summary: `Cancelled ownership transfer for "${target.entityLabel}"`,
          entityType: target.entityType,
          entityId: target.entityId,
        });
        return cancelled;
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(
        `/api/workspaces/${encodeURIComponent(wsId)}/team/transfers/${encodeURIComponent(transferId)}/cancel`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${idToken}` },
        }
      );
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        transfer?: OwnershipTransferCoordination;
      };
      if (!resp.ok || !data.ok || !data.transfer) {
        throw new Error(data.error || 'Unable to cancel transfer.');
      }
      setOwnershipTransfers((prev) => prev.map((t) => (t.id === transferId ? data.transfer! : t)));
      recordTeamActivity({
        action: 'TRANSFER_CANCELLED',
        summary: `Cancelled ownership transfer for "${data.transfer.entityLabel}"`,
        entityType: data.transfer.entityType,
        entityId: data.transfer.entityId,
      });
      return data.transfer;
    },
    [isDemoMode, user, ownershipTransfers, recordTeamActivity, activeWorkspaceId, workspace?.id]
  );

  const updateTeamSettings = useCallback<CrmActions['updateTeamSettings']>(
    async (patch) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins may update team settings.');
      }
      if (
        patch.roundRobinEnabled !== undefined &&
        patch.roundRobinEnabled !== teamSettings.roundRobinEnabled
      ) {
        await toggleTeamRoundRobin(patch.roundRobinEnabled);
      }
      const prevSettings = latestCrmStateRef.current.teamSettings;
      const nextSettings: TeamSettingsDoc = {
        ...prevSettings,
        ...patch,
        attributionRule: 'Closed-Won Deal Value',
        updatedAt: new Date().toISOString(),
      };
      latestCrmStateRef.current = { ...latestCrmStateRef.current, teamSettings: nextSettings };
      setTeamSettings(nextSettings);
      if (user && !isDemoMode) {
        await enqueueByosOperation({
          entityType: 'teamSettings',
          operation: 'settings_update' as unknown as SyncQueueOperation['operation'],
          recordId: 'team_settings',
          payload: nextSettings as unknown as Record<string, unknown>,
          snapshotOverride: buildSnapshotFromState({ teamSettings: nextSettings }),
          rollback: () => {
            latestCrmStateRef.current = { ...latestCrmStateRef.current, teamSettings: prevSettings };
            setTeamSettings(prevSettings);
          },
        });
      }
      recordTeamActivity({
        action: 'TEAM_SETTINGS_UPDATED',
        summary: 'Updated Team Hub collaboration and notification settings',
        entityType: 'settings',
        entityId: 'team_settings',
      });
    },
    [
      accessContext,
      user,
      isDemoMode,
      teamSettings.roundRobinEnabled,
      toggleTeamRoundRobin,
      enqueueByosOperation,
      buildSnapshotFromState,
      recordTeamActivity,
    ]
  );

  const commitAttachmentLinksLocally = useCallback(
    (
      nextLinks: CrmFileLink[],
      opts?: { suppressAutoSync?: boolean; manifestVersionToken?: string | null }
    ) => {
      const sanitized = sanitizeFileLinks(nextLinks);
      if (opts?.suppressAutoSync && opts.manifestVersionToken !== undefined) {
        storageProviderRef.current?.setLastManifestVersionToken(opts.manifestVersionToken);
      }
      const currentWs = workspaceRef.current;
      if (opts?.suppressAutoSync && currentWs) {
        const currentSnapshot = buildSnapshotPure();
        const nextSnapshot: WorkspaceBackupSnapshot = {
          ...currentSnapshot,
          workspace: {
            ...currentSnapshot.workspace,
            fileLinks: sanitized,
          },
        };
        baselineSnapshotRef.current = {
          workspaceKey,
          fingerprint: getSnapshotFingerprint(nextSnapshot),
        };
      }
      setWorkspace((prev) => (prev ? { ...prev, fileLinks: sanitized } : prev));
    },
    [buildSnapshotPure, workspaceKey]
  );

  const refreshOrphanQueue = useCallback(async () => {
    if (isDemoMode) {
      setAttachmentOrphans([]);
      return;
    }
    const list = await listAttachmentOrphanRecoveries(workspaceKey).catch(() => []);
    setAttachmentOrphans(list);
  }, [isDemoMode, workspaceKey]);

  const reconnectLocalFolder = useCallback<CrmActions['reconnectLocalFolder']>(async () => {
    const granted = await requestLocalFolderPermission(workspaceKey);
    const nextState = await resolveByosConnectionState({
      activeProviderId: activeStorageProvider,
      workspaceId: workspaceKey,
      isDemoMode,
      serverBrokerConnected: serverBrokerStatus.connected,
      serverBrokerProvider: serverBrokerStatus.provider,
    });
    setByosConnectionState(nextState);
    if (granted) {
      setSyncStatus('saved');
    }
    return granted;
  }, [workspaceKey, activeStorageProvider, isDemoMode, serverBrokerStatus]);

  const uploadAttachment = useCallback<CrmActions['uploadAttachment']>(
    async (params) => {
      if (!isDemoMode) {
        assertActivePaidPlan('upload attachments');
      }
      const effectiveProvider: StorageProviderId =
        serverBrokerStatus.connected && serverBrokerStatus.provider
          ? serverBrokerStatus.provider
          : activeStorageProvider;

      try {
        const uploaded = await uploadCrmAttachment({
          file: params.file,
          activeProviderId: effectiveProvider,
          workspaceId: workspaceKey,
          linkedEntityType: params.linkedEntityType,
          linkedEntityId: params.linkedEntityId,
          linkedEntityName: params.linkedEntityName,
          sourceCategory: params.sourceCategory,
          uploadOperationId: params.uploadOperationId,
          uploadedByUid: accessContext.uid || (isDemoMode ? 'demo' : 'local'),
          uploadedByName: ownerName,
          isDemoMode,
          serverBrokerConnected: serverBrokerStatus.connected,
          serverBrokerProvider: serverBrokerStatus.provider,
          onProgress: params.onProgress,
          commitMetadata: async (newLink) => {
            const existing = workspaceRef.current?.fileLinks || [];
            const nextLinks = mergeFileLinksConcurrent({
              existingLinks: existing,
              upsertLink: newLink,
            });
            if (!isDemoMode && effectiveProvider === 'local-folder') {
              await hydrateLocalFolderHandleConnection(workspaceKey);
              const provider =
                storageProviderRef.current?.id === 'local-folder'
                  ? storageProviderRef.current
                  : makePartitionedProvider('local-folder');
              const snap = buildSnapshotPure();
              const nextSnap: WorkspaceBackupSnapshot = {
                ...snap,
                workspace: { ...snap.workspace, fileLinks: sanitizeFileLinks(nextLinks) },
              };
              await provider.saveWorkspace(nextSnap);
              baselineSnapshotRef.current = {
                workspaceKey,
                fingerprint: getSnapshotFingerprint(nextSnap),
              };
              setWorkspace((prev) => (prev ? { ...prev, fileLinks: sanitizeFileLinks(nextLinks) } : prev));
              return;
            }
            commitAttachmentLinksLocally(nextLinks);
          },
        });

        const existing = workspaceRef.current?.fileLinks || [];
        const merged = mergeFileLinksConcurrent({
          existingLinks: existing,
          upsertLink: uploaded.link,
        });
        if (!isDemoMode && effectiveProvider !== 'local-folder') {
          commitAttachmentLinksLocally(merged, {
            suppressAutoSync: true,
            manifestVersionToken: uploaded.manifestVersionToken,
          });
        } else if (isDemoMode) {
          commitAttachmentLinksLocally(merged);
        }

        void recordAuditLog({
          action: 'FILE_ATTACHED',
          entityType: 'file',
          entityId: uploaded.link.id,
          entityName: uploaded.link.name,
          metadata: {
            provider: uploaded.link.provider,
            linkedEntityType: uploaded.link.linkedEntityType || 'workspace',
            linkedEntityId: uploaded.link.linkedEntityId || '',
          },
        });

        return uploaded.link;
      } finally {
        await refreshOrphanQueue();
      }
    },
    [
      isDemoMode,
      assertActivePaidPlan,
      serverBrokerStatus,
      activeStorageProvider,
      workspaceKey,
      accessContext.uid,
      ownerName,
      makePartitionedProvider,
      buildSnapshotPure,
      commitAttachmentLinksLocally,
      recordAuditLog,
      refreshOrphanQueue,
    ]
  );

  const relinkAttachment = useCallback<CrmActions['relinkAttachment']>(
    async (params) => {
      if (!isDemoMode) {
        assertActivePaidPlan('update attachment links');
      }
      const existing = workspaceRef.current?.fileLinks || [];
      const target = existing.find((item) => item.id === params.attachmentId);
      if (!target) return;
      const remoteRes = await relinkCrmAttachmentRemote({
        attachmentId: params.attachmentId,
        driveFileId: target.driveFileId || target.externalId,
        byosStage: target.byosStage,
        workspaceId: workspaceKey,
        linkedEntityType: params.linkedEntityType,
        linkedEntityId: params.linkedEntityId,
        linkedEntityName: params.linkedEntityName,
        isDemoMode,
        provider: target.provider,
      });
      const updatedLink: CrmFileLink = remoteRes.fileLink || {
        ...target,
        linkedEntityType: params.linkedEntityType,
        linkedEntityId: params.linkedEntityId,
        linkedEntityName: params.linkedEntityName,
      };
      const nextLinks = mergeFileLinksConcurrent({
        existingLinks: existing,
        upsertLink: updatedLink,
      });
      if (!isDemoMode && target.provider !== 'local-folder' && target.provider !== 'demo-vault') {
        commitAttachmentLinksLocally(nextLinks, {
          suppressAutoSync: true,
          manifestVersionToken: remoteRes.manifestVersionToken,
        });
      } else {
        commitAttachmentLinksLocally(nextLinks);
      }
    },
    [isDemoMode, assertActivePaidPlan, workspaceKey, commitAttachmentLinksLocally]
  );

  const deleteAttachment = useCallback<CrmActions['deleteAttachment']>(
    async (link) => {
      if (!isDemoMode) {
        assertActivePaidPlan('delete attachments');
        const snap = buildSnapshotPure();
        const caller = {
          uid: accessContext.uid || user?.uid || '',
          role: accessContext.systemRole,
          isMaster: accessContext.isMasterAdmin,
        };
        if (!canCallerDeleteAttachment(link, snap, caller)) {
          throw new Error(
            'Only workspace admins or the original uploader can delete this attachment.'
          );
        }
      }
      const remoteRes = await deleteCrmFileRemote(link, {
        isDemoMode,
        workspaceId: workspaceKey,
      });
      const existing = workspaceRef.current?.fileLinks || [];
      const nextLinks = mergeFileLinksConcurrent({
        existingLinks: existing,
        removeAttachmentId: link.id,
      });
      if (!isDemoMode && link.provider !== 'local-folder' && link.provider !== 'demo-vault') {
        commitAttachmentLinksLocally(nextLinks, {
          suppressAutoSync: true,
          manifestVersionToken: remoteRes.manifestVersionToken,
        });
      } else {
        commitAttachmentLinksLocally(nextLinks);
      }
      void recordAuditLog({
        action: 'FILE_DELETED',
        entityType: 'file',
        entityId: link.id,
        entityName: link.name,
        metadata: {
          provider: link.provider,
          linkedEntityType: link.linkedEntityType || 'workspace',
          linkedEntityId: link.linkedEntityId || '',
        },
      });
    },
    [
      isDemoMode,
      assertActivePaidPlan,
      buildSnapshotPure,
      accessContext,
      user?.uid,
      workspaceKey,
      commitAttachmentLinksLocally,
      recordAuditLog,
    ]
  );

  const retryAttachmentRecovery = useCallback<CrmActions['retryAttachmentRecovery']>(
    async (record) => {
      if (!isDemoMode) {
        assertActivePaidPlan('recover pending attachments');
      }
      try {
        const recovered = await retryOrphanAttachmentRecovery({
          record,
          workspaceId: workspaceKey,
          commitLocalMetadata: async (link) => {
            const existing = workspaceRef.current?.fileLinks || [];
            const nextLinks = mergeFileLinksConcurrent({
              existingLinks: existing,
              upsertLink: link,
            });
            await hydrateLocalFolderHandleConnection(workspaceKey);
            const provider =
              storageProviderRef.current?.id === 'local-folder'
                ? storageProviderRef.current
                : makePartitionedProvider('local-folder');
            const snap = buildSnapshotPure();
            const nextSnap: WorkspaceBackupSnapshot = {
              ...snap,
              workspace: { ...snap.workspace, fileLinks: sanitizeFileLinks(nextLinks) },
            };
            await provider.saveWorkspace(nextSnap);
            baselineSnapshotRef.current = {
              workspaceKey,
              fingerprint: getSnapshotFingerprint(nextSnap),
            };
            setWorkspace((prev) => (prev ? { ...prev, fileLinks: sanitizeFileLinks(nextLinks) } : prev));
          },
        });
        if (record.provider !== 'local-folder') {
          const existing = workspaceRef.current?.fileLinks || [];
          const nextLinks = mergeFileLinksConcurrent({
            existingLinks: existing,
            upsertLink: recovered.link,
          });
          commitAttachmentLinksLocally(nextLinks, {
            suppressAutoSync: true,
            manifestVersionToken: recovered.manifestVersionToken,
          });
        }
        return recovered.link;
      } finally {
        await refreshOrphanQueue();
      }
    },
    [
      isDemoMode,
      assertActivePaidPlan,
      workspaceKey,
      makePartitionedProvider,
      buildSnapshotPure,
      commitAttachmentLinksLocally,
      refreshOrphanQueue,
    ]
  );

  const discardAttachmentRecovery = useCallback<CrmActions['discardAttachmentRecovery']>(
    async (record) => {
      await discardOrphanAttachmentRecovery({ record, workspaceId: workspaceKey });
      await refreshOrphanQueue();
    },
    [workspaceKey, refreshOrphanQueue]
  );

  const refreshAttachments = useCallback<CrmActions['refreshAttachments']>(async () => {
    const existing = workspaceRef.current?.fileLinks || [];
    const effectiveProvider: StorageProviderId =
      serverBrokerStatus.connected && serverBrokerStatus.provider
        ? serverBrokerStatus.provider
        : activeStorageProvider;
    const synced = await syncRemoteByosFiles({
      activeProviderId: effectiveProvider,
      workspaceId: workspaceKey,
      existingLinks: existing,
      isDemoMode,
    });
    const sanitized = sanitizeFileLinks(synced);
    commitAttachmentLinksLocally(sanitized, { suppressAutoSync: true });
    return sanitized;
  }, [
    serverBrokerStatus,
    activeStorageProvider,
    workspaceKey,
    isDemoMode,
    commitAttachmentLinksLocally,
  ]);

  const pullFromGoogleDrive = useCallback<CrmActions['pullFromGoogleDrive']>(
    async (options) => {
      assertActivePaidPlan('pull CRM data from Google Drive');
      if (isDemoMode || !activeWorkspaceId) {
        throw new Error('Sign in to an active workspace before pulling from Google Drive.');
      }
      if (activeStorageProvider !== 'google-drive') {
        throw new Error('Google Drive is not connected for this workspace.');
      }
      if (pullingFromDriveRef.current) {
        throw new Error('A Google Drive pull is already in progress. Please wait.');
      }
      pullingFromDriveRef.current = true;
      setPullingFromDrive(true);
      try {
        let pullResult: DrivePullResult;
        if (syncControllerRef.current) {
          pullResult = await syncControllerRef.current.pullFromGoogleDrive(options);
        } else {
          const headers = await getAuthRequestHeaders({
            'X-Workspace-Id': activeWorkspaceId,
            'Content-Type': 'application/json',
          });
          const resp = await fetch(
            `/api/workspaces/${encodeURIComponent(activeWorkspaceId)}/sync/drive-pull`,
            {
              method: 'POST',
              headers,
              body: JSON.stringify({
                applyMode: options?.applyMode ?? 'apply',
                includeLegacyStage1: options?.includeLegacyStage1 ?? true,
              }),
            }
          );
          const data = (await resp.json().catch(() => ({}))) as Partial<DrivePullResult> & {
            error?: string;
            code?: string;
          };
          if (!resp.ok || data.ok === false) {
            throw new Error(
              data.error ||
                data.errorMessage ||
                'Unable to pull CRM data from Google Drive.'
            );
          }
          pullResult = data as DrivePullResult;
        }

        const isPreview = (options?.applyMode ?? 'apply') === 'preview';
        if (!isPreview && (pullResult.restoredCount > 0 || pullResult.conflictCount > 0)) {
          setHasByosUnsyncedChanges(false);
          setByosSyncPaused(false);
          setByosSyncPausedReason(null);
          await refreshAttachments().catch(() => []);
        }
        return pullResult;
      } finally {
        pullingFromDriveRef.current = false;
        setPullingFromDrive(false);
      }
    },
    [assertActivePaidPlan, isDemoMode, activeWorkspaceId, activeStorageProvider, refreshAttachments]
  );

  const fetchAttachmentBlob = useCallback<CrmActions['fetchAttachmentBlob']>(
    async (link, opts) =>
      fetchCrmFileBlob(link, {
        workspaceId: workspaceKey,
        skipCache: opts?.skipCache,
      }),
    [workspaceKey]
  );

  const reassignRecordForDeparture = useCallback<CrmActions['reassignRecordForDeparture']>(
    async ({ kind, id, departingUid, nextOwnerUid, nextOwnerName }) => {
      if (!accessContext.isCompanyAdmin && !accessContext.isMasterAdmin && !isDemoMode) {
        throw new Error('Only Company Admins can reassign records during employee departure.');
      }
      if (!departingUid || !nextOwnerUid || departingUid === nextOwnerUid) {
        throw new Error('Departing and replacement users must be valid and distinct.');
      }
      const resolvedOwnerName = nextOwnerName.trim() || nextOwnerUid;
      const nowDate = new Date();
      const s = latestCrmStateRef.current;

      if (kind === 'contact') {
        const target = s.contacts.find((c) => c.id === id);
        if (!target) throw new Error(`Contact ${id} not found for reassignment.`);
        if (target.ownerId === nextOwnerUid) return; // idempotent
        if (target.ownerId !== departingUid) {
          throw new Error(`Contact ${id} is no longer owned by departing user.`);
        }
        const nextContacts = s.contacts.map((c) =>
          c.id === id
            ? {
                ...c,
                ownerId: nextOwnerUid,
                ownerName: resolvedOwnerName,
                updatedAt: nowDate,
              }
            : c
        );
        const prevContacts = s.contacts;
        latestCrmStateRef.current = { ...s, contacts: nextContacts };
        setContacts(nextContacts);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'contact',
            operation: 'update',
            recordId: id,
            payload: { ownerId: nextOwnerUid, ownerName: resolvedOwnerName },
            snapshotOverride: buildSnapshotFromState({ contacts: nextContacts }),
            rollback: () => {
              latestCrmStateRef.current = { ...latestCrmStateRef.current, contacts: prevContacts };
              setContacts(prevContacts);
            },
          });
        }
        return;
      }

      if (kind === 'company') {
        const target = s.companies.find((c) => c.id === id);
        if (!target) throw new Error(`Company ${id} not found for reassignment.`);
        if (target.ownerId === nextOwnerUid) return;
        if (target.ownerId !== departingUid) {
          throw new Error(`Company ${id} is no longer owned by departing user.`);
        }
        const nextCompanies = s.companies.map((c) =>
          c.id === id
            ? {
                ...c,
                ownerId: nextOwnerUid,
                ownerName: resolvedOwnerName,
                updatedAt: nowDate,
              }
            : c
        );
        const prevCompanies = s.companies;
        latestCrmStateRef.current = { ...s, companies: nextCompanies };
        setCompanies(nextCompanies);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'company',
            operation: 'update',
            recordId: id,
            payload: { ownerId: nextOwnerUid, ownerName: resolvedOwnerName },
            snapshotOverride: buildSnapshotFromState({ companies: nextCompanies }),
            rollback: () => {
              latestCrmStateRef.current = { ...latestCrmStateRef.current, companies: prevCompanies };
              setCompanies(prevCompanies);
            },
          });
        }
        return;
      }

      if (kind === 'deal') {
        const target = s.deals.find((d) => d.id === id);
        if (!target) throw new Error(`Deal ${id} not found for reassignment.`);
        if (target.ownerId === nextOwnerUid) return;
        if (target.ownerId !== departingUid) {
          throw new Error(`Deal ${id} is no longer owned by departing user.`);
        }
        // Reassigns Open, Won, AND Lost deals verbatim — never modifies status, stage, value, or outcomeHistory
        const nextDeals = s.deals.map((d) =>
          d.id === id
            ? {
                ...d,
                ownerId: nextOwnerUid,
                ownerName: resolvedOwnerName,
                updatedAt: nowDate,
              }
            : d
        );
        const prevDeals = s.deals;
        latestCrmStateRef.current = { ...s, deals: nextDeals };
        setDeals(nextDeals);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'deal',
            operation: 'update',
            recordId: id,
            payload: { ownerId: nextOwnerUid, ownerName: resolvedOwnerName },
            snapshotOverride: buildSnapshotFromState({ deals: nextDeals }),
            rollback: () => {
              latestCrmStateRef.current = { ...latestCrmStateRef.current, deals: prevDeals };
              setDeals(prevDeals);
            },
          });
        }
        return;
      }

      if (kind === 'activity') {
        const target = s.activities.find((a) => a.id === id);
        if (!target) throw new Error(`Activity ${id} not found for reassignment.`);
        if (target.ownerId === nextOwnerUid) return;
        if (target.ownerId !== departingUid) {
          throw new Error(`Activity ${id} is no longer owned by departing user.`);
        }
        // Reassigns Open AND Completed activities verbatim
        const nextActivities = s.activities.map((a) =>
          a.id === id
            ? {
                ...a,
                ownerId: nextOwnerUid,
                ownerName: resolvedOwnerName,
                updatedAt: nowDate,
              }
            : a
        );
        const prevActivities = s.activities;
        latestCrmStateRef.current = { ...s, activities: nextActivities };
        setActivities(nextActivities);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'activity',
            operation: 'update',
            recordId: id,
            payload: { ownerId: nextOwnerUid, ownerName: resolvedOwnerName },
            snapshotOverride: buildSnapshotFromState({ activities: nextActivities }),
            rollback: () => {
              latestCrmStateRef.current = { ...latestCrmStateRef.current, activities: prevActivities };
              setActivities(prevActivities);
            },
          });
        }
        return;
      }

      if (kind === 'assigned_activity') {
        const target = s.activities.find((a) => a.id === id);
        if (!target) throw new Error(`Assigned activity ${id} not found for reassignment.`);
        const ext = target as Activity & { assigneeUid?: string; assigneeName?: string };
        if (ext.assigneeUid === nextOwnerUid) return;
        const nextActivities = s.activities.map((a) =>
          a.id === id
            ? ({
                ...a,
                assigneeUid: nextOwnerUid,
                assigneeName: resolvedOwnerName,
                updatedAt: nowDate,
              } as Activity)
            : a
        );
        const prevActivities = s.activities;
        latestCrmStateRef.current = { ...s, activities: nextActivities };
        setActivities(nextActivities);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'activity',
            operation: 'update',
            recordId: id,
            payload: { assigneeUid: nextOwnerUid, assigneeName: resolvedOwnerName },
            snapshotOverride: buildSnapshotFromState({ activities: nextActivities }),
            rollback: () => {
              latestCrmStateRef.current = { ...latestCrmStateRef.current, activities: prevActivities };
              setActivities(prevActivities);
            },
          });
        }
        return;
      }

      if (kind === 'quote') {
        const target = s.quotes.find((q) => q.id === id);
        if (!target) throw new Error(`Quote ${id} not found for reassignment.`);
        if (target.ownerId === nextOwnerUid) return;
        if (target.ownerId !== departingUid) {
          throw new Error(`Quote ${id} is no longer owned by departing user.`);
        }
        // Reassigns Draft, Sent, Accepted, Paid, AND Overdue quotes/invoices verbatim
        const nextQuotes = s.quotes.map((q) =>
          q.id === id
            ? {
                ...q,
                ownerId: nextOwnerUid,
                ownerName: resolvedOwnerName,
                updatedAt: nowDate,
              }
            : q
        );
        const prevQuotes = s.quotes;
        latestCrmStateRef.current = { ...s, quotes: nextQuotes };
        setQuotes(nextQuotes);
        if (user && !isDemoMode) {
          await enqueueByosOperation({
            entityType: 'quote',
            operation: 'update',
            recordId: id,
            payload: { ownerId: nextOwnerUid, ownerName: resolvedOwnerName },
            snapshotOverride: buildSnapshotFromState({ quotes: nextQuotes }),
            rollback: () => {
              latestCrmStateRef.current = { ...latestCrmStateRef.current, quotes: prevQuotes };
              setQuotes(prevQuotes);
            },
          });
        }
        return;
      }

      if (kind === 'attachment') {
        const existingLinks = s.workspace?.fileLinks || [];
        const target = existingLinks.find((f) => f.id === id);
        if (!target) throw new Error(`Attachment ${id} not found for reassignment.`);
        const currentOwner = target.ownerId || target.uploadedByUid;
        if (currentOwner === nextOwnerUid && target.ownerId === nextOwnerUid) return;
        if (currentOwner && currentOwner !== departingUid) {
          throw new Error(`Attachment ${id} is no longer owned by departing user.`);
        }

        const remoteRes = await relinkCrmAttachmentRemote({
          attachmentId: id,
          driveFileId: target.driveFileId || target.externalId,
          byosStage: target.byosStage,
          workspaceId: workspaceKey,
          ownerId: nextOwnerUid,
          ownerName: resolvedOwnerName,
          isDemoMode,
          provider: target.provider,
        });

        const updatedLink: CrmFileLink = remoteRes.fileLink || {
          ...target,
          ownerId: nextOwnerUid,
          ownerName: resolvedOwnerName,
          // Always preserve original uploader provenance
          ...(target.uploadedByUid ? { uploadedByUid: target.uploadedByUid } : {}),
          ...(target.uploadedByName ? { uploadedByName: target.uploadedByName } : {}),
        };
        const nextLinks = sanitizeFileLinks(
          mergeFileLinksConcurrent({
            existingLinks,
            upsertLink: updatedLink,
          })
        );
        const prevWs = s.workspace;
        const nextWs = prevWs ? { ...prevWs, fileLinks: nextLinks } : prevWs;
        latestCrmStateRef.current = { ...s, workspace: nextWs };
        if (!isDemoMode && target.provider !== 'local-folder' && target.provider !== 'demo-vault') {
          commitAttachmentLinksLocally(nextLinks, {
            suppressAutoSync: true,
            manifestVersionToken: remoteRes.manifestVersionToken,
          });
        } else {
          commitAttachmentLinksLocally(nextLinks);
          if (user && !isDemoMode && nextWs) {
            await enqueueByosOperation({
              entityType: 'workspace',
              operation: 'update',
              recordId: nextWs.id || workspaceKey,
              payload: { fileLinks: nextLinks },
              snapshotOverride: buildSnapshotFromState({ workspace: nextWs }),
              rollback: () => {
                latestCrmStateRef.current = { ...latestCrmStateRef.current, workspace: prevWs };
                setWorkspace(prevWs);
              },
            });
          }
        }
      }
    },
    [
      accessContext.isCompanyAdmin,
      accessContext.isMasterAdmin,
      isDemoMode,
      user,
      workspaceKey,
      enqueueByosOperation,
      buildSnapshotFromState,
      commitAttachmentLinksLocally,
    ]
  );

  const persistAndVerifyDepartureSnapshot = useCallback<
    CrmActions['persistAndVerifyDepartureSnapshot']
  >(async (): Promise<DeparturePersistedSnapshot | null> => {
    const localSnap = buildSnapshotFromState();
    const toDepartureSnapshot = (snap: WorkspaceBackupSnapshot): DeparturePersistedSnapshot => ({
      contacts: (snap.contacts || []) as unknown as Contact[],
      companies: (snap.companies || []) as unknown as Company[],
      deals: (snap.deals || []) as unknown as Deal[],
      activities: (snap.activities || []) as unknown as Activity[],
      quotes: (snap.quotes || []) as unknown as Quote[],
      fileLinks: sanitizeFileLinks(snap.workspace?.fileLinks),
    });

    if (isDemoMode) {
      return toDepartureSnapshot(localSnap);
    }
    if (activeStorageProvider === 'none') {
      return null;
    }

    if (activeStorageProvider === 'local-folder') {
      await hydrateLocalFolderHandleConnection(workspaceKey);
    }
    const provider =
      storageProviderRef.current?.id === activeStorageProvider
        ? storageProviderRef.current
        : makePartitionedProvider(activeStorageProvider);
    storageProviderRef.current = provider;
    if (!provider.isConnected()) {
      await provider.connect();
    }

    // Flush the latest reassigned state to the customer's actual BYOS provider
    await provider.saveWorkspace(localSnap);

    // Real read-back from the BYOS provider (never trusting optimistic in-memory state)
    const loaded = await provider.loadWorkspace();
    if (!loaded?.snapshot) {
      return null;
    }
    return toDepartureSnapshot(loaded.snapshot);
  }, [
    buildSnapshotFromState,
    isDemoMode,
    activeStorageProvider,
    workspaceKey,
    makePartitionedProvider,
  ]);

  const verifyDepartureAttachmentBinary = useCallback<
    CrmActions['verifyDepartureAttachmentBinary']
  >(
    async (fileLink) => {
      try {
        const blob = await fetchCrmFileBlob(fileLink, {
          workspaceId: workspaceKey,
          skipCache: true,
        });
        return Boolean(blob && blob.size > 0);
      } catch {
        return false;
      }
    },
    [workspaceKey]
  );

  const recordDepartureCrmVerified = useCallback<CrmActions['recordDepartureCrmVerified']>(
    async ({ departingUid, replacementUid, operationId, manifestHash }) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can verify departure CRM handover checkpoints.');
      }
      if (isDemoMode || !user) {
        setTeamDirectoryMembers((prev) =>
          prev.map((m) =>
            m.uid === departingUid
              ? {
                  ...m,
                  handoverOperationId: m.handoverOperationId || operationId,
                  handoverStage: 'crm_verified',
                  handoverCrmVerified: true,
                  handoverReplacementUid: replacementUid,
                }
              : m
          )
        );
        setWorkspaceMembers((prev) =>
          prev.map((m) =>
            m.uid === departingUid
              ? {
                  ...m,
                  handoverOperationId: m.handoverOperationId || operationId,
                  handoverStage: 'crm_verified',
                  handoverCrmVerified: true,
                  handoverReplacementUid: replacementUid,
                }
              : m
          )
        );
        return { ok: true, deduplicated: false, handoverStage: 'crm_verified' };
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const result = await recordDepartureCrmVerifiedApi(wsId, {
        departingUid,
        replacementUid,
        operationId,
        manifestHash,
        crmIntegrityPassed: true,
      });
      setTeamDirectoryMembers((prev) =>
        prev.map((m) =>
          m.uid === departingUid
            ? {
                ...m,
                handoverOperationId: result.operation?.operationId || m.handoverOperationId || operationId,
                handoverStage: (result.operation?.stage as HandoverSagaStage) || 'crm_verified',
                handoverCrmVerified: true,
                handoverReplacementUid: replacementUid,
              }
            : m
        )
      );
      setWorkspaceMembers((prev) =>
        prev.map((m) =>
          m.uid === departingUid
            ? {
                ...m,
                handoverOperationId: result.operation?.operationId || m.handoverOperationId || operationId,
                handoverStage: (result.operation?.stage as HandoverSagaStage) || 'crm_verified',
                handoverCrmVerified: true,
                handoverReplacementUid: replacementUid,
              }
            : m
        )
      );
      return {
        ok: true,
        deduplicated: result.deduplicated,
        handoverStage: (result.operation?.stage as HandoverSagaStage) || 'crm_verified',
      };
    },
    [accessContext, isDemoMode, user, activeWorkspaceId, workspace?.id]
  );

  const emergencySuspendMember = useCallback<CrmActions['emergencySuspendMember']>(
    async ({ memberUid, operationId, reason, replacementUid }) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can perform emergency access suspension.');
      }
      const cleanReason = reason.trim();
      if (cleanReason.length < 3) {
        throw new Error('A written reason is required for emergency access suspension.');
      }
      if (replacementUid && replacementUid === memberUid) {
        throw new Error('Departing employee and replacement owner must be different.');
      }
      const nowIso = new Date().toISOString();
      if (isDemoMode || !user) {
        const existingMember =
          teamDirectoryMembers.find((m) => m.uid === memberUid) ||
          workspaceMembers.find((m) => m.uid === memberUid);
        const alreadyPending = Boolean(
          existingMember?.status === 'suspended' &&
            existingMember?.handoverPending &&
            existingMember?.handoverOperationId
        );
        const effectiveOpId =
          alreadyPending && existingMember?.handoverOperationId
            ? existingMember.handoverOperationId
            : operationId;
        setTeamDirectoryMembers((prev) =>
          prev.map((m) =>
            m.uid === memberUid
              ? {
                  ...m,
                  status: 'suspended',
                  handoverPending: true,
                  handoverOperationId: effectiveOpId,
                  handoverStage: m.handoverStage || 'access_suspended',
                  handoverReason: (alreadyPending && m.handoverReason) || cleanReason,
                  handoverSuspendedAt: m.handoverSuspendedAt || nowIso,
                  handoverSuspendedByUid: m.handoverSuspendedByUid || accessContext.uid || 'demo_admin',
                  handoverReplacementUid: replacementUid || m.handoverReplacementUid || null,
                  updatedAt: nowIso,
                }
              : m
          )
        );
        setWorkspaceMembers((prev) =>
          prev.map((m) =>
            m.uid === memberUid
              ? {
                  ...m,
                  status: 'suspended',
                  handoverPending: true,
                  handoverOperationId: effectiveOpId,
                  handoverStage: m.handoverStage || 'access_suspended',
                  handoverReason: (alreadyPending && m.handoverReason) || cleanReason,
                  handoverSuspendedAt: m.handoverSuspendedAt || nowIso,
                  handoverSuspendedByUid: m.handoverSuspendedByUid || accessContext.uid || 'demo_admin',
                  handoverReplacementUid: replacementUid || m.handoverReplacementUid || null,
                  updatedAt: new Date(),
                }
              : m
          )
        );
        if (!alreadyPending) {
          recordTeamActivity({
            action: 'MEMBER_EMERGENCY_SUSPENDED',
            summary: `Emergency suspended ${memberUid} (CRM & AI handover pending)`,
            entityType: 'team',
            entityId: memberUid,
          });
        }
        return {
          ok: true,
          deduplicated: alreadyPending,
          auditRecorded: !alreadyPending,
          operationId: effectiveOpId,
          handoverStage: existingMember?.handoverStage || 'access_suspended',
        };
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(
        `/api/workspaces/${encodeURIComponent(wsId)}/team/members/${encodeURIComponent(memberUid)}/emergency-suspend`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            operationId,
            reason: cleanReason,
            replacementUid: replacementUid || null,
          }),
        }
      );
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        code?: string;
        member?: TeamMemberDirectoryEntry;
        deduplicated?: boolean;
        auditRecorded?: boolean;
        stage?: HandoverSagaStage;
      };
      if (!resp.ok || !data.ok || !data.member) {
        throw new Error(
          data.error ||
            'Unable to persist emergency access suspension to Firestore. Please retry without changing your operation ID.'
        );
      }
      const updatedMember = data.member;
      setTeamDirectoryMembers((prev) =>
        prev.some((m) => m.uid === updatedMember.uid)
          ? prev.map((m) => (m.uid === updatedMember.uid ? updatedMember : m))
          : [...prev, updatedMember]
      );
      setWorkspaceMembers((prev) =>
        prev.map((m) =>
          m.uid === updatedMember.uid
            ? {
                ...m,
                status: 'suspended',
                handoverPending: true,
                handoverOperationId: updatedMember.handoverOperationId,
                handoverStage: updatedMember.handoverStage ?? data.stage ?? 'access_suspended',
                handoverReason: updatedMember.handoverReason,
                handoverSuspendedAt: updatedMember.handoverSuspendedAt,
                handoverSuspendedByUid: updatedMember.handoverSuspendedByUid,
                handoverReplacementUid: updatedMember.handoverReplacementUid,
                updatedAt: new Date(),
              }
            : m
        )
      );
      if (data.auditRecorded !== false) {
        recordTeamActivity({
          action: 'MEMBER_EMERGENCY_SUSPENDED',
          summary: `Emergency suspended ${updatedMember.displayName || updatedMember.email} (handover pending)`,
          entityType: 'team',
          entityId: updatedMember.uid,
        });
      }
      return {
        ok: true,
        member: updatedMember,
        deduplicated: data.deduplicated,
        auditRecorded: data.auditRecorded,
        operationId: updatedMember.handoverOperationId || operationId,
        handoverStage: updatedMember.handoverStage ?? data.stage ?? 'access_suspended',
      };
    },
    [
      accessContext,
      isDemoMode,
      user,
      activeWorkspaceId,
      workspace?.id,
      recordTeamActivity,
      teamDirectoryMembers,
      workspaceMembers,
    ]
  );

  const completeDepartureHandover = useCallback<CrmActions['completeDepartureHandover']>(
    async ({ memberUid, operationId, crmIntegrityPassed, aiHandoverStatus, replacementUid }) => {
      if (!canManageTeam(accessContext)) {
        throw new Error('Only Company Admins can finalize employee departure handover.');
      }
      if (!crmIntegrityPassed) {
        throw new Error('Verified CRM integrity is required before finalizing departure handover.');
      }
      const nowIso = new Date().toISOString();
      if (isDemoMode || !user) {
        const existingMember =
          teamDirectoryMembers.find((m) => m.uid === memberUid) ||
          workspaceMembers.find((m) => m.uid === memberUid);
        const alreadyCompleted = Boolean(
          existingMember?.status === 'revoked' &&
            existingMember?.handoverPending === false &&
            existingMember?.handoverOperationId === operationId
        );
        setTeamDirectoryMembers((prev) =>
          prev.map((m) =>
            m.uid === memberUid
              ? {
                  ...m,
                  status: 'revoked',
                  handoverPending: false,
                  handoverOperationId: operationId,
                  handoverStage: 'completed',
                  handoverCrmVerified: true,
                  handoverAiStatus: aiHandoverStatus,
                  handoverReplacementUid: replacementUid || m.handoverReplacementUid || null,
                  handoverCompletedAt: m.handoverCompletedAt || nowIso,
                  handoverCompletedByUid: m.handoverCompletedByUid || accessContext.uid || 'demo_admin',
                  updatedAt: nowIso,
                }
              : m
          )
        );
        setWorkspaceMembers((prev) =>
          prev.map((m) =>
            m.uid === memberUid
              ? {
                  ...m,
                  status: 'revoked',
                  handoverPending: false,
                  handoverOperationId: operationId,
                  handoverStage: 'completed',
                  handoverCrmVerified: true,
                  handoverAiStatus: aiHandoverStatus,
                  handoverReplacementUid: replacementUid || m.handoverReplacementUid || null,
                  handoverCompletedAt: m.handoverCompletedAt || nowIso,
                  handoverCompletedByUid: m.handoverCompletedByUid || accessContext.uid || 'demo_admin',
                  updatedAt: new Date(),
                }
              : m
          )
        );
        if (!alreadyCompleted) {
          recordTeamActivity({
            action: 'DEPARTURE_HANDOVER_COMPLETED',
            summary: `Completed verified departure handover for ${memberUid}`,
            entityType: 'team',
            entityId: memberUid,
          });
        }
        return {
          ok: true,
          deduplicated: alreadyCompleted,
          auditRecorded: !alreadyCompleted,
          operationId,
          handoverStage: 'completed',
        };
      }
      const wsId = activeWorkspaceId || workspace?.id || user.uid;
      const idToken = await user.getIdToken();
      const resp = await fetch(
        `/api/workspaces/${encodeURIComponent(wsId)}/team/members/${encodeURIComponent(memberUid)}/complete-handover`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            operationId,
            crmIntegrityPassed,
            aiHandoverStatus,
            replacementUid: replacementUid || null,
          }),
        }
      );
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        code?: string;
        member?: TeamMemberDirectoryEntry;
        deduplicated?: boolean;
        auditRecorded?: boolean;
        stage?: HandoverSagaStage;
      };
      if (!resp.ok || !data.ok || !data.member) {
        throw new Error(
          data.error ||
            'Unable to persist departure completion to Firestore. Please retry safely with your existing operation ID.'
        );
      }
      const updatedMember = data.member;
      setTeamDirectoryMembers((prev) =>
        prev.some((m) => m.uid === updatedMember.uid)
          ? prev.map((m) => (m.uid === updatedMember.uid ? updatedMember : m))
          : [...prev, updatedMember]
      );
      setWorkspaceMembers((prev) =>
        prev.map((m) =>
          m.uid === updatedMember.uid
            ? {
                ...m,
                status: 'revoked',
                handoverPending: false,
                handoverOperationId: updatedMember.handoverOperationId,
                handoverStage: updatedMember.handoverStage ?? data.stage ?? 'completed',
                handoverCrmVerified: true,
                handoverAiStatus: updatedMember.handoverAiStatus ?? aiHandoverStatus,
                handoverReplacementUid: updatedMember.handoverReplacementUid,
                handoverCompletedAt: updatedMember.handoverCompletedAt,
                handoverCompletedByUid: updatedMember.handoverCompletedByUid,
                updatedAt: new Date(),
              }
            : m
        )
      );
      if (data.auditRecorded !== false) {
        recordTeamActivity({
          action: 'DEPARTURE_HANDOVER_COMPLETED',
          summary: `Completed verified departure handover for ${updatedMember.displayName || updatedMember.email}`,
          entityType: 'team',
          entityId: updatedMember.uid,
        });
      }
      return {
        ok: true,
        member: updatedMember,
        deduplicated: data.deduplicated,
        auditRecorded: data.auditRecorded,
        operationId: updatedMember.handoverOperationId || operationId,
        handoverStage: updatedMember.handoverStage ?? data.stage ?? 'completed',
      };
    },
    [
      accessContext,
      isDemoMode,
      user,
      activeWorkspaceId,
      workspace?.id,
      recordTeamActivity,
      teamDirectoryMembers,
      workspaceMembers,
    ]
  );

  const authorizeReportExport = useCallback<CrmActions['authorizeReportExport']>(async () => {
    if (!canPerformPermission('export_reports')) {
      throw new CustomRolePermissionError('export_reports');
    }
    if (isDemoMode || !user) {
      return true;
    }
    const wsId = activeWorkspaceId || workspace?.id || user.uid;
    const idToken = await user.getIdToken();
    const resp = await fetch(
      `/api/workspaces/${encodeURIComponent(wsId)}/reports/authorize-export`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({}),
      }
    );
    if (!resp.ok) {
      const data = (await resp.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error || 'Report export is restricted by your custom role.');
    }
    return true;
  }, [canPerformPermission, isDemoMode, user, activeWorkspaceId, workspace?.id]);

  const actions: CrmActions = useMemo(
    () => ({
      signInWithGoogle,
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
      importContactsCsvBatch,
      importCompaniesBulk,
      recalculateContactLeadScore,
      loadMoreCollection,
      createDeal,
      updateDeal,
      moveDealStage,
      reopenDeal,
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
      createBookingLink,
      updateBookingLink,
      deleteBookingLink,
      bookMeetingSlot,
      createTeamMember,
      updateTeamMember,
      deleteTeamMember,
      createStaffInvite,
      sendStaffInviteEmail,
      revokeStaffInvite,
      recordAuditLog,
      exportWorkspaceBackup,
      restoreWorkspaceBackup,
      setStorageProvider,
      connectStorageProvider,
      disconnectStorageProvider,
      retryByosSync,
      flushByosSync,
      setEmailProvider,
      startDodoCheckout,
      requestSelfServeRefund,
      overrideScheduledPass,
      syncEntitlements,
      refreshWorkspaceBilling,
      transferOwnership,
      restoreConflictCopy,
      dismissConflictCopy,
      dismissStorageQuotaWarning,
      dismissLocalCacheError,
      deleteWorkspace,
      runLegacyMigration,
      dismissLegacyMigration,
      ensureBillingLoaded,
      ensureInviteCodesLoaded,
      ensureWorkspaceMembersLoaded,
      ensureTeamHubLoaded,
      refreshTeamHub,
      updateTeamMemberAccess,
      createCustomRole,
      deleteCustomRole,
      createTeamShare,
      actOnTeamShare,
      assignTeamLead,
      toggleTeamRoundRobin,
      initiateOwnershipTransfer,
      pullAndVerifyTransfer,
      commitOwnershipTransfer,
      cancelOwnershipTransfer,
      updateTeamSettings,
      markTeamNotificationsRead,
      recordTeamActivity,
      recordCrmHistoryEvent,
      uploadAttachment,
      relinkAttachment,
      deleteAttachment,
      retryAttachmentRecovery,
      discardAttachmentRecovery,
      refreshAttachments,
      reconnectLocalFolder,
      fetchAttachmentBlob,
      reassignRecordForDeparture,
      persistAndVerifyDepartureSnapshot,
      verifyDepartureAttachmentBinary,
      recordDepartureCrmVerified,
      emergencySuspendMember,
      completeDepartureHandover,
      resolveSyncConflict,
      triggerArchiveNow,
      pullFromGoogleDrive,
      refreshSyncState,
      getRecordRevision,
      authorizeReportExport,
    }),
    [
      signInWithGoogle,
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
      importContactsCsvBatch,
      importCompaniesBulk,
      recalculateContactLeadScore,
      loadMoreCollection,
      createDeal,
      updateDeal,
      moveDealStage,
      reopenDeal,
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
      createBookingLink,
      updateBookingLink,
      deleteBookingLink,
      bookMeetingSlot,
      createTeamMember,
      updateTeamMember,
      deleteTeamMember,
      createStaffInvite,
      sendStaffInviteEmail,
      revokeStaffInvite,
      recordAuditLog,
      exportWorkspaceBackup,
      restoreWorkspaceBackup,
      setStorageProvider,
      connectStorageProvider,
      disconnectStorageProvider,
      retryByosSync,
      flushByosSync,
      setEmailProvider,
      startDodoCheckout,
      requestSelfServeRefund,
      overrideScheduledPass,
      syncEntitlements,
      refreshWorkspaceBilling,
      transferOwnership,
      restoreConflictCopy,
      dismissConflictCopy,
      dismissStorageQuotaWarning,
      dismissLocalCacheError,
      deleteWorkspace,
      runLegacyMigration,
      dismissLegacyMigration,
      ensureBillingLoaded,
      ensureInviteCodesLoaded,
      ensureWorkspaceMembersLoaded,
      ensureTeamHubLoaded,
      refreshTeamHub,
      updateTeamMemberAccess,
      createCustomRole,
      deleteCustomRole,
      createTeamShare,
      actOnTeamShare,
      assignTeamLead,
      toggleTeamRoundRobin,
      initiateOwnershipTransfer,
      pullAndVerifyTransfer,
      commitOwnershipTransfer,
      cancelOwnershipTransfer,
      updateTeamSettings,
      markTeamNotificationsRead,
      recordTeamActivity,
      recordCrmHistoryEvent,
      uploadAttachment,
      relinkAttachment,
      deleteAttachment,
      retryAttachmentRecovery,
      discardAttachmentRecovery,
      refreshAttachments,
      reconnectLocalFolder,
      fetchAttachmentBlob,
      reassignRecordForDeparture,
      persistAndVerifyDepartureSnapshot,
      verifyDepartureAttachmentBinary,
      recordDepartureCrmVerified,
      emergencySuspendMember,
      completeDepartureHandover,
      resolveSyncConflict,
      triggerArchiveNow,
      pullFromGoogleDrive,
      refreshSyncState,
      getRecordRevision,
      authorizeReportExport,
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
    oauthRedirectCompleted,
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
    automations,
    trashedRecords,
    bookingLinks,
    teamMembers,
    outboundWebhooks,
    workspaceMembers,
    inviteCodes,
    activeStaffCount,
    pendingInvitesCount,
    billingSummary,
    auditLogs,
    payments,
    pageLimits,
    accessContext,
    effectivePermissions,
    canPerformPermission,
    activeStorageProvider,
    activeEmailProvider,
    syncStatus,
    syncTarget,
    hasUnsyncedChanges,
    conflictCopies,
    pendingSyncCount,
    storageQuotaWarning,
    localCacheError,
    migrationState,
    crmHistoryEvents,
    byosSyncPaused,
    byosSyncPausedReason,
    retryingByosSync,
    pullingFromDrive,
    teamSettings,
    teamNotifications,
    teamActivity,
    teamSeats,
    teamDirectoryMembers,
    teamCustomRoles,
    teamShares,
    leadAssignments,
    ownershipTransfers,
    teamPerformanceAttestations,
    pendingLegacyMigration,
    attachmentOrphans,
    byosConnectionState,
    syncUiState,
    actions,
  };
}
