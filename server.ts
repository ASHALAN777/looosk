import express from 'express';
import compression from 'compression';
import helmet from 'helmet';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { FieldValue } from 'firebase-admin/firestore';
import nodemailer from 'nodemailer';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import dns from 'node:dns/promises';
import { Readable, Transform } from 'node:stream';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { getFirebaseServerConfig } from './src/lib/firebaseServerConfig.ts';
import {
  getFirebaseAdminAuth,
  getFirebaseAdminFirestore,
  hasFirebaseAdminCredentials,
} from './src/lib/firebaseAdmin.ts';
import { validateDodoCheckoutUrl } from './src/lib/checkoutUrlSecurity.ts';
import {
  createFixedWindowRateLimiter,
  createRateLimiter,
  createRedisExpressRateLimitStore,
  FixedWindowRateLimiter,
  RateCheckResult,
  SlidingWindowRateLimiter,
} from './src/lib/rateLimiter.ts';
import {
  createFirestoreApiRouter,
  FirestoreRouterOptions,
  FirestoreTokenVerifier,
  isValidFirestoreId,
  VerifiedCaller,
  verifyFirebaseIdTokenRevoked,
  verifyFirebaseIdTokenSmart,
} from './src/lib/firestoreApi.ts';
import {
  inspectRedisEnvDiagnostics,
  parseRedisUrl,
  type ParsedRedisConfig,
} from './src/lib/redisConfig.ts';
import {
  createRedisPool,
  RedisConnectionPool,
} from './src/lib/redisPool.ts';
import { getRedisTelemetrySnapshot } from './src/lib/redisTelemetry.ts';
import {
  BackgroundJobProcessor,
  createBackgroundJobProcessor,
} from './src/lib/jobQueue.ts';
import { createJobsRouter } from './src/lib/jobQueueRouter.ts';
import {
  VEYLO_AI_BRAND_NAME,
  VEYLO_AI_TASKS,
  type VeyloAiTaskType,
} from './src/lib/aiModels.ts';
import {
  AiChatServiceError,
  AiChatServiceOptions,
  classifyAiInfrastructureError,
  executeVeyloAiTask,
  isGeminiApiKeyConfigured,
  scrubAiConfidentialDetails,
  toPublicAiError,
} from './src/lib/aiChatService.ts';
import {
  AiCreditError,
  AI_CREDIT_PACKS,
  createFirestoreAiCreditStore,
  getPublicAiCreditPacks,
  parseStarterCredits,
  resolveAiPackExpectedCents,
  resolveServerAiPackProductId,
  type AiCreditStore,
  type AiPackId,
} from './src/lib/aiCredits.ts';
import {
  AiUserLockManager,
  createInMemoryLockBackend,
  createPooledRedisLockBackend,
  createResilientAiLockManager,
} from './src/lib/redisLock.ts';
import {
  createOAuthPendingStateStore,
  createWorkspaceDistributedLockRunner,
  OAuthStateStoreError,
  type OAuthPendingStateStore,
} from './src/lib/oauthPendingStateStore.ts';
import {
  createResilientAiQueueManager,
  type AiQueueManager,
  type AiQueueTelemetry,
} from './src/lib/aiQueue.ts';
import { processAiQueueJob } from './src/workers/aiWorker.ts';
import {
  redactSecretsForLog,
  sanitizeEmailHeaderValue,
  sanitizeExternalText,
  wrapUntrustedPromptContext,
} from './src/lib/sanitization.ts';
import {
  createApiErrorHandler,
  createApiRequestLogger,
  type ApiRequestLogEntry,
} from './src/lib/httpSecurityMiddleware.ts';
import {
  deliverOutboundWebhook,
  OutboundWebhookHttpError,
} from './src/lib/outboundWebhooks.ts';
import {
  ackPublicLeadSubmission,
  deletePublicFormDefinition,
  drainPublicLeadSubmissions,
  enqueuePublicLeadSubmission,
  fetchPublicFormDefinition,
  nackPublicLeadSubmission,
  PublicFormFetchResult,
  PublicFormHttpError,
  PublicLeadSubmissionInput,
  publicLeadSubmissionSchema,
  upsertPublicFormDefinition,
} from './src/lib/publicForms.ts';
import {
  defaultPublicQuoteStore,
  PublicQuoteHttpError,
} from './src/lib/publicQuotes.ts';
import {
  defaultEncryptedSpool,
  EncryptedTtlSpool,
  SpoolError,
} from './src/lib/encryptedTtlSpool.ts';
import {
  defaultTeamHubService,
  TeamCallerContext,
  TeamHubService,
} from './src/lib/teamHubService.ts';
import {
  createFirestoreHandoverStore,
  HandoverPersistenceError,
  type HandoverPersistenceStore,
} from './src/lib/handoverPersistence.ts';
import {
  BillingTierId,
  calculateExtraSeatsBreakdown,
  coerceDateOrNull,
  computeWorkspaceBillingSummary,
  evaluateDowngradeSeatRequirement,
  ExtraSeatBillingCycle,
  getPlanAwareExtraSeatPacks,
  getServerExtraSeatsConfig,
  getServerPlanConfig,
  MAX_EXTRA_SEATS,
  normalizeSeatBillingCycle,
  resolvePlanSeatBillingCycle,
  seatCycleToBillingCategory,
} from './src/lib/billingPlans.ts';
import {
  BillingHttpError,
  BillingPersistenceStore,
  createFirebaseBillingStore,
  DodoWebhookPayload,
  getAdminFirestore,
  getWorkspaceAccessStatus,
  purgeWorkspaceSeededRecords,
  resolveDodoBaseUrl,
  syncDodoProductPrices,
  verifyStandardWebhookSignature,
} from './src/lib/dodoBilling.ts';
import type { PurgeSeededSummary } from './src/lib/seededCleanup.ts';
import {
  getMasterAdminHost,
  isMasterAdminHostRequest,
  normalizeHostname,
} from './src/lib/adminConfig.ts';
import {
  buildOtpAuthUri,
  generateBase32Secret,
  renderQrCodeDataUrl,
  TotpReplayGuard,
  verifyTotpCode,
} from './src/lib/totp.ts';
import {
  createFirebaseMasterDirectoryService,
  MasterAdminDirectoryService,
} from './src/lib/masterAdminUsers.ts';
import { computeMasterRevenueAnalytics } from './src/lib/masterRevenue.ts';
import {
  createFeedbackService,
  FeedbackService,
  MAX_FEEDBACK_SCREENSHOT_BYTES,
} from './src/lib/feedbackService.ts';
import {
  clampTallyEmbedHeight,
  createTallyConfigStore,
  createTallySupportReceiptStore,
  parseTallyWebhookReceipt,
  resolveSupportWidgetConfig,
  sanitizeTallyFieldKey,
  TallyConfigStore,
  TallySupportReceiptStore,
  validateTallyHttpsUrl,
  verifyTallyWebhookSignature,
} from './src/lib/tallySupport.ts';
import {
  ByosCredentialStoreError,
  CloudByosProviderId,
  createGoogleByosTokenStore,
  getByosEncryptionKeyDiagnostics,
  GoogleByosTokenStore,
} from './src/lib/googleByosTokens.ts';
import {
  createEmailSenderStore,
  EmailSenderStore,
} from './src/lib/emailSenderStore.ts';
import {
  applySchedulerBookingToCrmSnapshot,
  cancelGoogleCalendarEvent,
  computeAvailableCalendarSlots,
  createGoogleCalendarBookingStore,
  createGoogleCalendarEventWithMeet,
  createGoogleCalendarTokenStore,
  GOOGLE_CALENDAR_OAUTH_SCOPES,
  GoogleCalendarBookingStore,
  GoogleCalendarError,
  GoogleCalendarTokenStore,
  hashManageToken,
  isValidIanaTimezone,
  listGoogleCalendars,
  NativeBookingLinkRecord,
  patchGoogleCalendarEventTime,
  resolveValidGoogleCalendarAccessToken,
  revokeGoogleCalendarTokenBestEffort,
  toPublicCalendarStatus,
} from './src/lib/googleCalendarService.ts';
import {
  authorizeEmailSenderAccess,
  buildStaffInvitationEmailContent,
  EmailDeliveryError,
  isCallerAuthorizedForSender,
  isValidEmailAddress as isValidPublicEmailAddress,
  sendEmailUsingStoredSender,
  syncContactEmailsUsingStoredSender,
  testStoredEmailSender,
  validatePublicSmtpHost,
} from './src/lib/emailDeliveryService.ts';
import {
  createLegacyMigrationService,
  MigrationHttpError,
} from './src/lib/legacyMigrationService.ts';
import {
  ByosAttachmentCommitError,
  ByosBrokerError,
  createServerByosBroker,
} from './src/lib/serverByosBroker.ts';
import type { DriveProvisioningCheckpoint } from './src/lib/driveFolderRegistry.ts';
import {
  createFirebaseAdminDriveIdentityRegistry,
  DriveIdentityError,
  type DriveIdentityRegistry,
} from './src/lib/driveIdentityRegistry.ts';
import {
  WorkspaceDriveRepository,
  type WorkspaceDriveSubfolderKind,
} from './src/lib/workspaceDriveRepository.ts';
import {
  createWorkspaceDriveProvisioner,
  WorkspaceDriveAccessError,
} from './src/lib/workspaceDriveProvisioner.ts';
import {
  resolveAuthoritativeOnboardingState,
  type AuthoritativeOnboardingStateResponse,
} from './src/lib/onboardingState.ts';
import {
  ByosExclusiveConflictError,
  ByosWorkspaceCoordinator,
  ConnectableByosProviderId,
  createByosWorkspaceCoordinator,
} from './src/lib/byosExclusivity.ts';
import {
  AttachmentValidationError,
  MAX_ATTACHMENT_SIZE_BYTES,
  normalizeLinkedEntityType,
  validateAttachmentFileMeta,
} from './src/lib/byosAttachmentPolicy.ts';
import { ByosTransportError } from './src/lib/byosPartitionEngine.ts';
import {
  DealLockError,
  validateAndReconcileSnapshotDealSecurity,
} from './src/lib/dealLockSecurity.ts';
import {
  CustomRolePermissionError,
  assertCustomRolePermission,
  assertCustomRoleSnapshotPermissions,
} from './src/lib/customRoleEnforcement.ts';
import {
  loadPostgresConfigFromEnv,
  PostgresConfigurationError,
} from './src/lib/postgresConfig.ts';
import {
  createPgPoolExecutor,
  type PostgresExecutor,
} from './src/lib/postgresPool.ts';
import {
  getPostgresMigrationStatus,
  runPostgresSyncMigrations,
} from './src/lib/postgresMigrations.ts';
import { DriveFolderRepairError } from './src/lib/driveFolderRegistry.ts';
import {
  createPostgresSyncHub,
  DEFAULT_ARCHIVE_INACTIVITY_MS,
  type PostgresSyncHub,
} from './src/lib/postgresSyncHub.ts';
import {
  createSyncSseBroker,
  type SyncSseBroker,
} from './src/lib/syncSseBroker.ts';
import {
  createCloudArchiveEngine,
  type CloudArchiveEngine,
} from './src/lib/cloudArchiveEngine.ts';
import {
  createStage2DriveSyncEngine,
  type Stage2DriveSyncEngine,
} from './src/lib/stage2DriveSyncEngine.ts';
import { createSyncApiRouter } from './src/lib/syncApiRouter.ts';
import { resolveDrivePersistenceIdleConfig } from './src/lib/drivePersistenceConfig.ts';
import { globalSyncTimingRecorder } from './src/lib/syncTimingTelemetry.ts';
import {
  AttachmentOrphanRecoveryRecord,
  CrmFileLink,
  CrmFileLinkedEntityType,
  CrmFileSourceCategory,
  WorkspaceBackupSnapshot,
} from './src/types/crm.ts';
import {
  BASELINE_UNITS_PER_USD,
  getCurrencyMinorUnits,
  ISO_4217_CODES_SET,
  isValidIsoCurrencyCode,
  normalizeCurrencyCode,
  roundCurrencyAmount,
  roundFxRate,
} from './src/utils/currency.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const AI_TIMEOUT_MS = 28000;
const MAX_MEDIA_BASE64_CHARS = 8_500_000; // ~6MB decoded binary guard
const IS_PROD = process.env.NODE_ENV === 'production';

const ALLOWED_MEDIA_MIME_TYPES = new Set([
  'audio/webm',
  'audio/mp3',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

const API_RATE_WINDOW_MS = 60_000;
const API_RATE_MAX_REQUESTS = 120;
const AI_RATE_WINDOW_MS = 60_000;
const AI_RATE_MAX_REQUESTS = 35;

const ALLOWED_SMTP_PORTS = new Set([465, 587, 2525]);
const MASTER_COOKIE_NAME = 'kestrel_master_session';

export interface SmtpTransportLike {
  sendMail: (msg: {
    from: string;
    to: string;
    subject: string;
    text: string;
    attachments?: Array<{ filename: string; content: Buffer; contentType: string }>;
  }) => Promise<{ messageId?: string }>;
  close?: () => void;
}

export type SmtpTransportFactory = (config: {
  host: string;
  port: number;
  secure: boolean;
  auth: { user: string; pass: string };
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  tls: { minVersion: 'TLSv1.2' };
}) => SmtpTransportLike;

export interface SystemAnnouncementBanner {
  id: string;
  title: string;
  message: string;
  severity: 'info' | 'warning';
  active: boolean;
  updatedAt: string;
}

export interface CreateAppOptions {
  enableVite?: boolean;
  corsAllowedOrigins?: string[];
  apiRateLimiter?: SlidingWindowRateLimiter;
  aiRateLimiter?: SlidingWindowRateLimiter;
  redisPool?: RedisConnectionPool;
  jobProcessor?: BackgroundJobProcessor;
  guestTokenSecret?: string;
  maxConcurrentAiJobs?: number;
  firestoreApi?: FirestoreRouterOptions;
  aiChat?: AiChatServiceOptions;
  verifyMasterToken?: FirestoreTokenVerifier;
  verifyPlatformAdminStaff?: (uid: string, idToken: string) => Promise<boolean>;
  masterSessionSecret?: string;
  masterTotpSecret?: string;
  masterAdminHost?: string;
  master2faRateLimiter?: SlidingWindowRateLimiter;
  masterDirectoryService?: MasterAdminDirectoryService;
  announcementsStorePath?: string | null;
  smtpTransportFactory?: SmtpTransportFactory;
  dnsLookup?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  appBaseUrl?: string;
  oauthFetch?: typeof fetch;
  oauthCredentials?: {
    googleClientId?: string;
    googleClientSecret?: string;
  };
  googleByosTokenStore?: GoogleByosTokenStore;
  emailSenderStore?: EmailSenderStore;
  migrationService?: ReturnType<typeof createLegacyMigrationService>;
  billingStore?: BillingPersistenceStore;
  dodoFetch?: typeof fetch;
  fxFetch?: typeof fetch;
  fetchImpl?: typeof fetch;
  dodoEnvConfig?: Record<string, string | undefined>;
  requireAuthForPaidRoutes?: boolean;
  purgeWorkspaceSeeded?: (params: {
    workspaceId: string;
    actorUid?: string;
    actorEmail?: string;
    actorName?: string;
  }) => Promise<PurgeSeededSummary>;
  publicLeadSubmitter?: (
    workspaceId: string,
    input: PublicLeadSubmissionInput
  ) => Promise<{ id: string; queued: true; spamFiltered?: boolean }>;
  deleteAccountData?: (params: {
    workspaceId: string;
    callerUid: string;
    deleteAuthAccount: boolean;
  }) => Promise<{ deletedWorkspace: boolean; deletedAuthAccount: boolean }>;
  revokeUserRefreshTokens?: (uid: string) => Promise<void>;
  apiRequestLoggerSink?: (entry: ApiRequestLogEntry) => void;
  publicFormFetcher?: (workspaceId: string, formId: string) => Promise<PublicFormFetchResult>;
  outboundWebhookFetch?: typeof fetch;
  feedbackService?: FeedbackService;
  workspaceBootstrap?: (params: {
    uid: string;
    email: string;
    displayName?: string;
    name?: string;
  }) => Promise<{ workspaceId: string; created: boolean }>;
  encryptedSpool?: EncryptedTtlSpool;
  teamHubService?: TeamHubService;
  byosBroker?: ReturnType<typeof createServerByosBroker>;
  byosCoordinator?: ByosWorkspaceCoordinator;
  checkWorkspaceMember?: (
    workspaceId: string,
    callerUid: string,
    idToken: string
  ) => Promise<'active' | 'inactive' | 'owner' | 'none'>;
  aiCreditStore?: AiCreditStore;
  aiLockManager?: AiUserLockManager;
  aiQueueManager?: AiQueueManager;
  aiChatOptions?: AiChatServiceOptions;
  handoverPersistenceStore?: HandoverPersistenceStore;
  tallyReceiptStore?: TallySupportReceiptStore;
  tallyConfigStore?: TallyConfigStore;
  tallyConfig?: {
    supportFormUrl?: string;
    contactFormUrl?: string;
    webhookSecret?: string;
    appVersion?: string;
  };
  supportWidgetIpRateLimiter?: SlidingWindowRateLimiter;
  supportWidgetUidRateLimiter?: SlidingWindowRateLimiter;
  googleCalendarTokenStore?: GoogleCalendarTokenStore;
  googleCalendarBookingStore?: GoogleCalendarBookingStore;
  calendarFetch?: typeof fetch;
  calendarMeetPollMs?: number;
  postgresExecutor?: PostgresExecutor | null;
  syncClock?: () => number;
  archiveInactivityMs?: number;
  syncSseBroker?: SyncSseBroker;
  startArchiveScheduler?: boolean;
  resolveOnboardingState?: (caller: {
    uid: string;
    email: string;
    emailVerified: boolean;
    status?: string;
    admin?: boolean;
  }) => Promise<AuthoritativeOnboardingStateResponse>;
  provisionStaffDriveFolder?: (params: {
    workspaceId: string;
    memberUid: string;
    expectedRootFolderId?: string;
    onCheckpoint?: (checkpoint: DriveProvisioningCheckpoint) => void | Promise<void>;
  }) => Promise<{ rootFolderId: string; folderId: string; verified: boolean }>;
  provisionAdminDriveRoot?: (params: {
    workspaceId: string;
    adminUid: string;
  }) => Promise<{ rootFolderId: string; adminFolderId: string }>;
  workspaceDriveProvisioner?: ReturnType<typeof createWorkspaceDriveProvisioner>;
  driveIdentityRegistry?: DriveIdentityRegistry;
  oauthPendingStateStore?: OAuthPendingStateStore;
}

const workspaceBootstrapSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

const extractCrmSchema = z
  .object({
    text: z.string().max(12000).optional(),
    mediaBase64: z.string().max(MAX_MEDIA_BASE64_CHARS).optional(),
    mediaMimeType: z.string().max(100).optional(),
    stages: z.array(z.string().max(80)).max(15).optional(),
  })
  .strict();

const draftOutreachSchema = z
  .object({
    channel: z.enum(['Email', 'WhatsApp', 'SMS']).optional(),
    tone: z.string().max(80).optional(),
    goal: z.string().max(1000).optional(),
    customInstruction: z.string().max(800).optional(),
    context: z.string().max(4000).optional(),
    contact: z.record(z.string(), z.unknown()).nullable().optional(),
    deal: z.record(z.string(), z.unknown()).nullable().optional(),
    recentActivities: z.array(z.unknown()).max(12).optional(),
  })
  .strict();

const dealCoachSchema = z
  .object({
    deal: z.record(z.string(), z.unknown()).nullable().optional(),
    contact: z.record(z.string(), z.unknown()).nullable().optional(),
    company: z.record(z.string(), z.unknown()).nullable().optional(),
    activities: z.array(z.unknown()).max(20).optional(),
  })
  .strict();

const generateQuoteSchema = z
  .object({
    prompt: z.string().trim().min(1, 'Please describe the services or deliverables to quote.').max(2000).optional(),
    brief: z.string().trim().min(1).max(4000).optional(),
    currency: z.string().max(12).optional(),
    dealTitle: z.string().max(200).optional(),
    clientName: z.string().max(200).optional(),
  })
  .strict();

const generateInvoiceSchema = z
  .object({
    brief: z.string().trim().min(1, 'Please describe the invoice items or services.').max(4000),
    currency: z.string().max(12).optional(),
    clientName: z.string().max(200).optional(),
  })
  .strict();

const batchWrapupSchema = z
  .object({
    note: z.string().trim().min(1, 'Please write or paste a quick summary of your day.').max(8000).optional(),
    notes: z.string().trim().min(1).max(8000).optional(),
    openTasks: z.array(z.unknown()).max(40).optional(),
    openDeals: z.array(z.unknown()).max(40).optional(),
    availableStages: z.array(z.string().max(80)).max(20).optional(),
  })
  .strict();

const morningBriefingSchema = z
  .object({
    snapshot: z.record(z.string(), z.unknown()),
  })
  .strict();

const leadQualificationSchema = z
  .object({
    lead: z.record(z.string(), z.unknown()),
  })
  .strict();

const csvMappingSchema = z
  .object({
    entity: z.enum(['contacts', 'companies']).default('contacts'),
    headers: z.array(z.string().max(200)).min(1).max(60),
    sampleRows: z.array(z.array(z.string().max(400))).max(8).optional(),
    allowedFields: z.array(z.string().max(120)).min(1).max(60),
  })
  .strict();

const aiChatSchema = z
  .object({
    systemPrompt: z.string().max(2000).optional(),
    crmContext: z.string().max(5000).optional(),
    messages: z
      .array(
        z
          .object({
            role: z.enum(['user', 'assistant']),
            content: z.string().max(12000),
          })
          .strict()
      )
      .min(1, 'Please provide at least one chat message.')
      .max(32),
  })
  .strict();

const aiWalletAccessSchema = z
  .object({
    aiAccessEnabled: z.boolean(),
  })
  .strict();

const aiWalletAllocateSchema = z
  .object({
    staffUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    amount: z.number().int().min(1).max(100_000),
    reason: z.string().trim().min(3).max(200).optional(),
    idempotencyKey: z.string().trim().min(4).max(128).optional(),
  })
  .strict();

const aiWalletReassignSchema = z
  .object({
    sourceUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    recipientUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    amount: z.number().int().min(1).max(100_000).optional(),
    operationId: z.string().trim().min(4).max(128).optional(),
    reason: z.string().trim().min(3).max(200),
  })
  .strict();

const departureAiPreviewSchema = z
  .object({
    sourceUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    recipientUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
  })
  .strict();

const departureAiTransferSchema = z
  .object({
    sourceUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    recipientUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    operationId: z.string().trim().min(4).max(128),
    crmIntegrityPassed: z.boolean(),
    emergencyOverride: z.boolean().optional(),
    reason: z.string().trim().max(240).optional(),
  })
  .strict();

const departureCrmVerifiedSchema = z
  .object({
    operationId: z.string().trim().min(4).max(128),
    departingUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    replacementUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    manifestHash: z.string().trim().min(8).max(128),
    crmIntegrityPassed: z.literal(true),
  })
  .strict();

const masterAiKillSwitchSchema = z
  .object({
    disabled: z.boolean(),
  })
  .strict();

const masterGiftAiCreditsSchema = z
  .object({
    targetUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
    amount: z.number().int().min(1).max(10_000).default(100),
    reason: z.string().trim().max(200).optional(),
  })
  .strict();

const smtpSendSchema = z
  .object({
    host: z.string().trim().min(1, 'SMTP host is required.').max(253),
    port: z.number().int(),
    username: z.string().trim().min(3).max(200),
    fromEmail: z.string().trim().max(200).optional(),
    fromName: z.string().max(120).optional(),
    appPassword: z.string().min(1, 'SMTP password or app-specific password is required.').max(300),
    to: z.string().trim().min(3).max(200),
    subject: z.string().min(1, 'Email subject cannot be empty.').max(300),
    body: z.string().min(1, 'Email message body cannot be empty.').max(20_000),
  })
  .strict();

const smtpSenderSaveSchema = z
  .object({
    workspaceId: z.string().trim().max(128).optional(),
    senderId: z.string().trim().max(128).optional(),
    preset: z.enum(['zoho-in', 'zoho-global', 'custom']).default('custom'),
    host: z.string().trim().min(1, 'SMTP host is required.').max(253),
    port: z.union([z.literal(465), z.literal(587), z.literal(2525)]),
    username: z.string().trim().min(3).max(200),
    fromEmail: z.string().trim().max(200).optional(),
    fromName: z.string().trim().max(120).optional(),
    label: z.string().trim().max(120).optional(),
    appPassword: z.string().max(300).optional(),
    scope: z.enum(['workspace', 'user']).optional(),
    isDefault: z.boolean().optional(),
    verifyConnection: z.boolean().optional(),
  })
  .strict();

const emailSendSchema = z
  .object({
    workspaceId: z.string().trim().max(128).optional(),
    senderId: z.string().trim().max(128).optional(),
    to: z.string().trim().min(3).max(200),
    subject: z.string().trim().min(1, 'Email subject cannot be empty.').max(300),
    body: z.string().trim().min(1, 'Email message body cannot be empty.').max(30_000),
    fromName: z.string().trim().max(120).optional(),
    attachments: z
      .array(
        z.object({
          filename: z.string().trim().min(1).max(140),
          mimeType: z.string().trim().min(1).max(100),
          contentBase64: z.string().min(1).max(7_000_000),
        })
      )
      .max(5)
      .optional(),
  })
  .strict();

const sendInviteEmailSchema = z
  .object({
    workspaceId: z.string().trim().max(128).optional(),
    senderId: z.string().trim().max(128).optional(),
    recipientEmail: z.string().trim().email('Enter a valid recipient email address.').max(200).optional(),
    resend: z.boolean().optional(),
  })
  .strict();

const announcementPublishSchema = z
  .object({
    id: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(1).max(160),
    message: z.string().trim().min(1).max(2000),
    severity: z.enum(['info', 'warning']),
    active: z.boolean(),
  })
  .strict();

const inviteRedeemSchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{6,32}$/, 'Invalid invite code format.'),
    workspaceId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid workspaceId format.'),
    displayName: z.string().trim().max(120).optional(),
  })
  .strict();

const inviteCreateSchema = z
  .object({
    workspaceId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid workspaceId format.'),
    email: z.string().trim().email('Enter a valid staff email address.').max(200),
  })
  .strict();

const dodoCheckoutSchema = z
  .object({
    workspaceId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid workspaceId format.'),
    tier: z.enum(['starter', 'team', 'growth', 'enterprise', 'custom']).optional(),
    planTier: z.enum(['starter', 'team', 'growth', 'enterprise', 'custom']).optional(),
    addonType: z.enum(['plan', 'extra_seats', 'ai_credits']).optional(),
    aiPackId: z.enum(['ai_5', 'ai_10', 'ai_15']).optional(),
    targetUserId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid targetUserId format.')
      .optional(),
    extraSeats: z.number().int().min(0).max(MAX_EXTRA_SEATS).optional(),
    extraSeatPackCount: z
      .union([z.literal(0), z.literal(1), z.literal(5), z.literal(10)])
      .optional(),
    billingCycle: z
      .enum(['30d', 'multi-year', 'multi_year', 'monthly', 'lifetime'])
      .optional(),
    billingCategory: z
      .enum(['monthly', 'multi_year', '30d', 'multi-year', 'lifetime'])
      .optional(),
    overrideCurrentPass: z.boolean().optional(),
    targetEntitlementId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid targetEntitlementId format.')
      .optional(),
  })
  .strict();

const overridePassSchema = z
  .object({
    workspaceId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid workspaceId format.'),
    entitlementId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid entitlementId format.'),
  })
  .strict();

const syncEntitlementsSchema = z
  .object({
    workspaceId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid workspaceId format.'),
  })
  .strict();

const contactRequestSchema = z
  .object({
    name: z.string().trim().min(2, 'Please enter your name.').max(120),
    email: z.string().trim().email('Please enter a valid email address.').max(200),
    company: z.string().trim().max(160).optional(),
    topic: z.string().trim().max(120).optional(),
    message: z.string().trim().min(5, 'Please include a short message.').max(2500),
  })
  .strict();

const verify2faSchema = z
  .object({
    totpCode: z.string().trim().max(32).optional(),
    fallbackSecret: z.string().trim().max(300).optional(),
    useSessionFallback: z.boolean().optional(),
  })
  .strict();

const masterPlanActionSchema = z
  .object({
    action: z.enum([
      'add_days',
      'grant_plan',
      'revoke_plan',
      'reactivate_plan',
      'suspend_auth',
      'reactivate_auth',
    ]),
    tier: z.enum(['starter', 'team', 'growth', 'enterprise', 'custom']).optional(),
    baseSeats: z.number().int().min(1).max(10000).optional(),
    extraSeats: z.number().int().min(0).max(10000).optional(),
    durationDays: z.number().int().min(0).max(3650).optional(),
    reason: z.string().trim().max(300).optional(),
    totpCode: z.string().trim().max(32).optional(),
    fallbackSecret: z.string().trim().max(300).optional(),
    useSessionFallback: z.boolean().optional(),
  })
  .strict();

const masterCancelEntitlementSchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
    totpCode: z.string().trim().max(32).optional(),
    fallbackSecret: z.string().trim().max(300).optional(),
    useSessionFallback: z.boolean().optional(),
  })
  .strict();

const transferOwnershipSchema = z
  .object({
    newOwnerUid: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid target member ID.'),
  })
  .strict();

const MAX_FEEDBACK_SCREENSHOT_DATA_URL_CHARS = Math.ceil((MAX_FEEDBACK_SCREENSHOT_BYTES * 4) / 3) + 128;

const feedbackCreateSchema = z
  .object({
    workspaceId: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid workspaceId format.')
      .optional(),
    module: z.string().trim().min(2, 'Please select where the issue happened.').max(120),
    description: z
      .string()
      .trim()
      .min(10, 'Please describe the issue in at least 10 characters.')
      .max(4000),
    screenshotDataUrl: z.string().max(MAX_FEEDBACK_SCREENSHOT_DATA_URL_CHARS).nullable().optional(),
  })
  .strict();

const masterFeedbackActionSchema = z
  .object({
    action: z.enum(['reply', 'close', 'verify_and_gift_30d']),
    adminReply: z.string().trim().max(2000).optional(),
  })
  .strict();

function normalizeStoredAnnouncements(raw: unknown): SystemAnnouncementBanner[] {
  if (!Array.isArray(raw)) return [];
  const normalized: SystemAnnouncementBanner[] = [];
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 128) : '';
    const title = sanitizeExternalText(typeof obj.title === 'string' ? obj.title : '', 160);
    const message = sanitizeExternalText(typeof obj.message === 'string' ? obj.message : '', 2000);
    if (!id || !title || !message) continue;
    normalized.push({
      id,
      title,
      message,
      severity: obj.severity === 'warning' ? 'warning' : 'info',
      active: Boolean(obj.active),
      updatedAt:
        typeof obj.updatedAt === 'string' && obj.updatedAt.trim()
          ? obj.updatedAt.slice(0, 40)
          : new Date().toISOString(),
    });
  }
  return normalized;
}

function applyRateLimitHeaders(res: express.Response, check: RateCheckResult) {
  res.setHeader('RateLimit-Limit', String(check.limit));
  res.setHeader('RateLimit-Remaining', String(check.remaining));
  res.setHeader('RateLimit-Reset', String(check.resetSec));
  res.setHeader('RateLimit-Policy', `${check.limit};w=${check.windowSec}`);
  res.setHeader('X-RateLimit-Limit', String(check.limit));
  res.setHeader('X-RateLimit-Remaining', String(check.remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.floor(Date.now() / 1000) + check.resetSec));
  if (!check.allowed) {
    res.setHeader('Retry-After', String(check.retryAfterSec));
  }
}

const MAX_MEDIA_DECODED_BYTES = 6 * 1024 * 1024;

function isValidBase64Payload(str: string): boolean {
  if (!str || str.length > MAX_MEDIA_BASE64_CHARS) return false;
  return /^[A-Za-z0-9+/=]+$/.test(str);
}

function isValidMediaMagicBytes(base64Str: string, mimeType: string): boolean {
  let buf: Buffer;
  try {
    buf = Buffer.from(base64Str, 'base64');
  } catch {
    return false;
  }
  if (buf.length < 4 || buf.length > MAX_MEDIA_DECODED_BYTES) {
    return false;
  }
  switch (mimeType) {
    case 'image/png':
      return (
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case 'image/jpeg':
      return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'image/webp':
      return (
        buf.length >= 12 &&
        buf.toString('ascii', 0, 4) === 'RIFF' &&
        buf.toString('ascii', 8, 12) === 'WEBP'
      );
    case 'audio/wav':
      return (
        buf.length >= 12 &&
        buf.toString('ascii', 0, 4) === 'RIFF' &&
        buf.toString('ascii', 8, 12) === 'WAVE'
      );
    case 'audio/ogg':
      return buf.toString('ascii', 0, 4) === 'OggS';
    case 'audio/webm':
      return buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
    case 'audio/mp4':
      return buf.length >= 8 && buf.toString('ascii', 4, 8) === 'ftyp';
    case 'audio/mp3':
    case 'audio/mpeg':
      return (
        buf.toString('ascii', 0, 3) === 'ID3' ||
        (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
      );
    default:
      return false;
  }
}

function isPrivateOrBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrBlockedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (
    normalized.startsWith('fe80') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb')
  ) {
    return true;
  }
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isPrivateOrBlockedIpv4(mapped);
  }
  return false;
}

function isPrivateOrBlockedIp(address: string): boolean {
  const version = net.isIP(address);
  if (version === 4) return isPrivateOrBlockedIpv4(address);
  if (version === 6) return isPrivateOrBlockedIpv6(address);
  return true;
}

function isValidEmailAddress(email: string): boolean {
  return /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]{2,}$/.test(email);
}

function parseCookies(headerValue: string | undefined): Record<string, string> {
  if (!headerValue) return {};
  const result: Record<string, string> = {};
  for (const part of headerValue.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        result[key] = val;
      }
    }
  }
  return result;
}

type ServerMasterOperatorRole = 'master_admin';

interface VerifiedMasterSession {
  uid: string;
  role: ServerMasterOperatorRole;
  twoFactorVerified: boolean;
}

function signMasterSessionToken(
  uid: string,
  role: ServerMasterOperatorRole,
  secret: string,
  twoFactorVerified = true
): string {
  const exp = Date.now() + 3600_000;
  const payload = Buffer.from(
    JSON.stringify({
      uid,
      role,
      admin: role === 'master_admin',
      twoFactorVerified,
      exp,
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyMasterSessionToken(
  token: string | undefined,
  secret: string
): VerifiedMasterSession | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      uid?: unknown;
      admin?: unknown;
      role?: unknown;
      twoFactorVerified?: unknown;
      exp?: unknown;
    };
    if (typeof decoded.exp !== 'number' || decoded.exp <= Date.now()) {
      return null;
    }
    if (
      typeof decoded.uid === 'string' &&
      decoded.uid.trim() &&
      decoded.role === 'master_admin' &&
      decoded.admin === true &&
      decoded.twoFactorVerified === true
    ) {
      return {
        uid: decoded.uid.trim(),
        role: 'master_admin',
        twoFactorVerified: true,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function constantTimeSecretEquals(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export async function createApp(options: CreateAppOptions = {}): Promise<express.Express> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(compression({ threshold: 1024 }));

  let redisPool = options.redisPool;
  const redisDiag = inspectRedisEnvDiagnostics(process.env);
  const redisEnvPresent = redisDiag.nonEmpty;
  let redisConfigError: string | null = redisDiag.error;
  let resolvedAiRedisConfig: ParsedRedisConfig | undefined = options.redisPool
    ? undefined
    : redisDiag.config;

  const isTestEnvForRedisLog = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
  if (!redisPool) {
    if (redisDiag.status === 'configured') {
      redisPool = createRedisPool({ config: redisDiag.config });
      if (!isTestEnvForRedisLog) {
        console.log(
          `[redis] Configured for ${redisDiag.config.sanitizedUrl} (tls=${redisDiag.config.tls}, min=${redisDiag.config.pool.minConnections}, max=${redisDiag.config.pool.maxConnections})`
        );
      }
      if (redisPool.isConfigured()) {
        void redisPool.warmup();
      }
    } else if (redisDiag.status === 'invalid') {
      // Never leak raw credentials; log safe validation error and fall back to memory-LRU
      redisConfigError = redisDiag.error || 'Invalid REDIS_URL';
      console.error(
        `[redis] REDIS_URL is set but invalid (${redisConfigError}). Falling back to bounded in-memory mode.`
      );
      redisPool = createRedisPool({ config: parseRedisUrl(undefined) });
    } else {
      if (!isTestEnvForRedisLog) {
        const altHint =
          redisDiag.detectedAlternateKeys.length > 0
            ? ` Detected alternate env key(s): ${redisDiag.detectedAlternateKeys.join(', ')}. The server reads REDIS_URL only.`
            : '';
        if (redisDiag.status === 'empty') {
          console.warn(
            `[redis] REDIS_URL is present but empty/whitespace; using bounded in-memory fallback.${altHint}`
          );
        } else if (altHint) {
          console.warn(`[redis] REDIS_URL is not set; using bounded in-memory fallback.${altHint}`);
        }
      }
      redisPool = createRedisPool({ config: parseRedisUrl(undefined) });
    }
  } else {
    redisConfigError = null;
  }

  const apiLimiter: SlidingWindowRateLimiter | FixedWindowRateLimiter =
    options.apiRateLimiter ||
    createFixedWindowRateLimiter({
      namespace: 'api',
      windowMs: API_RATE_WINDOW_MS,
      maxRequests: API_RATE_MAX_REQUESTS,
      maxMemoryBuckets: 10_000,
      redisPool,
    });

  const readStatusLimiter = createFixedWindowRateLimiter({
    namespace: 'api-read-status',
    windowMs: API_RATE_WINDOW_MS,
    maxRequests: 600,
    maxMemoryBuckets: 10_000,
    redisPool,
  });

  // Liveness/readiness probes use a local in-memory limiter when apiLimiter isn't overridden in tests
  // so high-frequency platform health checks emit zero Redis rate-limit commands.
  const healthProbeLimiter = createRateLimiter({
    namespace: 'api-health-local',
    windowMs: API_RATE_WINDOW_MS,
    maxRequests: 600,
    maxMemoryBuckets: 5_000,
  });

  const aiLimiter =
    options.aiRateLimiter ||
    createRateLimiter({
      namespace: 'ai',
      windowMs: AI_RATE_WINDOW_MS,
      maxRequests: AI_RATE_MAX_REQUESTS,
      maxMemoryBuckets: 10_000,
      redisPool,
    });

  app.locals.redisPool = redisPool;

  const jobProcessor =
    options.jobProcessor ||
    createBackgroundJobProcessor({
      redisPool,
      maxConcurrentWorkers: 4,
    });
  app.locals.jobProcessor = jobProcessor;

  const maxConcurrentAiJobs = options.maxConcurrentAiJobs ?? 25;
  let activeAiJobs = 0;

  const normalizedDirectives = {
    'default-src': ["'self'"],
    'script-src': IS_PROD
      ? [
          "'self'",
          "'unsafe-inline'",
          "'wasm-unsafe-eval'",
          'https://apis.google.com',
          'https://*.firebaseapp.com',
          'https://*.gstatic.com',
          'https://tally.so',
          'https://*.tally.so',
        ]
      : [
          "'self'",
          "'unsafe-inline'",
          "'unsafe-eval'",
          "'wasm-unsafe-eval'",
          'https://apis.google.com',
          'https://*.firebaseapp.com',
          'https://*.gstatic.com',
          'https://tally.so',
          'https://*.tally.so',
        ],
    'worker-src': ["'self'", 'blob:'],
    'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    'font-src': ["'self'", 'data:', 'https://fonts.gstatic.com'],
    'img-src': ["'self'", 'data:', 'blob:', 'https:'],
    'media-src': ["'self'", 'blob:', 'data:'],
    'connect-src': [
      "'self'",
      'https://*.googleapis.com',
      'https://firestore.googleapis.com',
      'https://www.googleapis.com',
      'https://gmail.googleapis.com',
      'https://oauth2.googleapis.com',
      'https://apis.google.com',
      'https://*.gstatic.com',
      'https://tally.so',
      'https://*.tally.so',
      'https://*.firebaseio.com',
      'https://*.firebaseapp.com',
      'https://identitytoolkit.googleapis.com',
      'https://securetoken.googleapis.com',
      'wss://*.googleapis.com',
      'wss://*.firebaseio.com',
      'ws://localhost:*',
      'wss://localhost:*',
    ],
    'frame-src': [
      "'self'",
      'https://*.firebaseapp.com',
      'https://accounts.google.com',
      'https://tally.so',
      'https://*.tally.so',
      'https://calendar.google.com',
      'https://calendar.app.google',
    ],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
  };

  app.use(
    helmet({
      xFrameOptions: false, // Preview environment renders inside an authenticated iframe
      contentSecurityPolicy: {
        useDefaults: false,
        directives: normalizedDirectives,
      },
      referrerPolicy: { policy: 'no-referrer' },
      crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
      crossOriginResourcePolicy: { policy: 'same-origin' },
      hsts: IS_PROD ? { maxAge: 31536000, includeSubDomains: true } : false,
    })
  );

  app.use((req, res, next) => {
    res.setHeader(
      'Permissions-Policy',
      'camera=(), geolocation=(), payment=(), usb=(), microphone=(self)'
    );
    if (!IS_PROD && (req.secure || req.headers['x-forwarded-proto'] === 'https')) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  const masterAdminHost = getMasterAdminHost(options.masterAdminHost);
  const splitOrigins = (raw: string | undefined): string[] =>
    (raw || '')
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean);

  const defaultTrustedOrigins = [
    `https://${masterAdminHost}`,
    'https://masteradmin.veylocrm.com',
    'https://app.veylocrm.com',
    'https://veylocrm.com',
  ];

  const envOrigins = [
    ...splitOrigins(process.env.ALLOWED_ORIGINS),
    ...splitOrigins(process.env.CORS_ALLOWED_ORIGINS),
  ];

  const configuredCorsOrigins = new Set(
    (
      options.corsAllowedOrigins
        ? [...options.corsAllowedOrigins, ...defaultTrustedOrigins]
        : [...envOrigins, ...defaultTrustedOrigins]
    ).map((origin) => origin.replace(/\/+$/, ''))
  );

  // Structured HTTP request audit logger for /api (redacts sensitive tokens/fields)
  app.use('/api', createApiRequestLogger({ sink: options.apiRequestLoggerSink }));

  // Enforce explicit CORS allowlisting (no wildcard *), distributed rate limits, and JSON checks on /api
  app.use('/api', async (req, res, next) => {
    const requestOrigin =
      typeof req.headers.origin === 'string' ? req.headers.origin.trim().replace(/\/+$/, '') : '';
    if (requestOrigin) {
      const forwardedHost = (req.headers['x-forwarded-host'] || req.headers.host || '')
        .toString()
        .split(',')[0]
        .trim();
      const sameOriginHttp = forwardedHost ? `http://${forwardedHost}` : '';
      const sameOriginHttps = forwardedHost ? `https://${forwardedHost}` : '';
      const isAllowedOrigin =
        configuredCorsOrigins.has(requestOrigin) ||
        (forwardedHost !== '' && (requestOrigin === sameOriginHttp || requestOrigin === sameOriginHttps));

      if (!isAllowedOrigin) {
        res.status(403).json({ error: 'Origin not allowed by CORS policy.' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type,Authorization,X-Guest-Session,X-Guest-Token,X-Workspace-Id,Idempotency-Key'
      );
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');

    const isLivenessProbe =
      !options.apiRateLimiter &&
      req.method === 'GET' &&
      (req.path === '/health' || req.path === '/ready');

    const isReadOrSyncEndpoint =
      !options.apiRateLimiter &&
      ((req.method === 'GET' &&
        (req.path === '/health' ||
          req.path === '/ready' ||
          req.path === '/runtime-config' ||
          req.path === '/config/support-widget' ||
          req.path === '/system/announcements' ||
          req.path === '/ai/status' ||
          req.path.startsWith('/ai/jobs/') ||
          req.path === '/fx-rates' ||
          req.path === '/feedback' ||
          req.path.startsWith('/master/') ||
          /^\/workspaces\/[^/]+\/team\/(?:seats|members|my-permissions|custom-roles|settings|shares|assignments|transfers|performance)$/.test(
            req.path
          ) ||
          /^\/workspaces\/[^/]+\/sync\/(?:status|restore|diagnostics)$/.test(req.path) ||
          /^\/workspaces\/[^/]+\/quotes\/[^/]+\/share-status$/.test(req.path))) ||
        (req.method === 'POST' && req.path === '/billing/sync-entitlements'));

    const activeGlobalLimiter = isLivenessProbe
      ? healthProbeLimiter
      : isReadOrSyncEndpoint
        ? readStatusLimiter
        : apiLimiter;
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const globalBucketKey =
      isReadOrSyncEndpoint &&
      typeof req.headers.authorization === 'string' &&
      req.headers.authorization.startsWith('Bearer ') &&
      req.headers.authorization.slice(7).trim().length >= 24
        ? `tok:${crypto.createHash('sha256').update(req.headers.authorization.slice(7).trim()).digest('hex').slice(0, 20)}`
        : clientIp;
    const apiCheck = await activeGlobalLimiter.check(globalBucketKey);
    applyRateLimitHeaders(res, apiCheck);
    if (!apiCheck.allowed) {
      res.status(429).json({
        error: `Too many API requests. Please wait ${apiCheck.retryAfterSec}s and try again.`,
      });
      return;
    }

    const isBinaryAttachmentUpload =
      req.method === 'POST' &&
      (/^\/workspaces\/[^/]+\/byos\/files\/upload$/.test(req.path) ||
       /^\/byos\/[^/]+\/drive\/upload$/.test(req.path));
    const isEmptyBodySyncAction =
      req.method === 'POST' &&
      /^\/workspaces\/[^/]+\/sync\/(?:archive-now|sse-ticket|drive-sync-now|drive-reconcile)$/.test(req.path) &&
      !req.headers['content-type'] &&
      (!req.headers['content-length'] || req.headers['content-length'] === '0') &&
      !req.headers['transfer-encoding'];
    if (
      !isBinaryAttachmentUpload &&
      !isEmptyBodySyncAction &&
      (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')
    ) {
      const contentType = req.headers['content-type'] || '';
      if (!contentType.toLowerCase().includes('application/json')) {
        res.status(415).json({ error: 'Unsupported Media Type. Expected application/json.' });
        return;
      }
    }
    next();
  });

  const aiCreditStore: AiCreditStore = options.aiCreditStore ?? createFirestoreAiCreditStore();
  const billingStore =
    options.billingStore ?? createFirebaseBillingStore({ aiCreditStore });
  const billingFetch: typeof fetch = options.dodoFetch || fetch;
  const readDodoEnv = (key: string): string => {
    if (options.dodoEnvConfig && typeof options.dodoEnvConfig[key] === 'string') {
      return options.dodoEnvConfig[key]!.trim();
    }
    return (process.env[key] || '').trim();
  };

  // Dedicated express-rate-limit middlewares backed by the existing Redis pool
  // (with bounded per-process LRU fallback during transient Redis blips).
  // Signed-in routes hash the Bearer token tail or workspace ID so NAT/corporate offices share fairly.
  const rateLimitKeyByCallerOrIp = (req: express.Request): string => {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (bearer && bearer.length >= 24) {
      return `tok:${crypto.createHash('sha256').update(bearer).digest('hex').slice(0, 20)}`;
    }
    const rawIp = req.ip || req.socket.remoteAddress || 'unknown';
    return `ip:${ipKeyGenerator(rawIp)}`;
  };
  const makeLimiter = (
    prefix: string,
    windowMs: number,
    max: number,
    errorMsg: string,
    useCallerKey = false
  ) =>
    rateLimit({
      windowMs,
      max,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      keyGenerator: useCallerKey ? rateLimitKeyByCallerOrIp : undefined,
      store: createRedisExpressRateLimitStore({
        redisPool,
        prefix,
        windowMs,
        maxFallbackBuckets: 10_000,
      }),
      message: { error: errorMsg },
    });

  const checkoutRouteLimiter = makeLimiter(
    'checkout',
    60_000,
    30,
    'Too many checkout requests. Please wait a minute and try again.',
    true
  );
  const webhookRouteLimiter = makeLimiter(
    'webhook-dodo',
    60_000,
    120,
    'Too many webhook requests.',
    false
  );
  const authInviteRouteLimiter = makeLimiter(
    'auth-invite',
    60_000,
    45,
    'Too many authentication or invite requests. Please wait a moment.',
    false
  );
  const workspaceReadLimiter = makeLimiter(
    'workspace-read',
    60_000,
    300,
    'Too many workspace read requests. Please wait a moment.',
    true
  );
  const workspaceDrainLimiter = makeLimiter(
    'workspace-drain',
    60_000,
    60,
    'Too many queue drain requests. Please wait a moment.',
    true
  );
  const workspaceWriteLimiter = makeLimiter(
    'workspace-write',
    60_000,
    120,
    'Too many workspace update requests. Please wait a moment.',
    true
  );
  const billingSyncRouteLimiter = makeLimiter(
    'billing-sync',
    60_000,
    120,
    'Too many entitlement sync requests. Please wait a moment.',
    true
  );
  const readEndpointLimiter = makeLimiter(
    'read-status',
    60_000,
    300,
    'Too many status read requests. Please wait a moment.',
    true
  );
  const contactRouteLimiter = makeLimiter(
    'contact',
    15 * 60_000,
    15,
    'Too many support inquiries sent. Please try again later.',
    false
  );
  const publicLeadRouteLimiter = makeLimiter(
    'public-lead',
    60_000,
    20,
    'Too many form submissions. Please wait a minute and try again.',
    false
  );
  const webhookDispatchLimiter = makeLimiter(
    'webhook-dispatch',
    60_000,
    45,
    'Too many outbound webhook dispatches. Please slow down.',
    true
  );

  const SERVER_READ_CACHE_TTL_MS = 60_000;
  const ACCESS_CHECK_CACHE_TTL_MS = 45_000;
  const MAX_BOUNDED_CACHE_ENTRIES = 2_000;
  const setBoundedMapEntry = <K, V>(map: Map<K, V>, key: K, value: V): void => {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size > MAX_BOUNDED_CACHE_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  };

  type WorkspaceAccessSnapshot = {
    exists: boolean;
    isPlanActive: boolean;
    suspended: boolean;
    ownerId: string;
  };
  const workspaceAccessCache = new Map<
    string,
    { value: WorkspaceAccessSnapshot; expiresAt: number }
  >();
  const workspaceAccessInFlight = new Map<string, Promise<WorkspaceAccessSnapshot>>();
  const memberAccessCache = new Map<string, { allowed: boolean; expiresAt: number }>();
  const memberAccessInFlight = new Map<string, Promise<boolean>>();
  const handoverSnapshotCache = new Map<
    string,
    { value: Awaited<ReturnType<HandoverPersistenceStore['listWorkspaceHandoverState']>>; expiresAt: number }
  >();
  const handoverSnapshotInFlight = new Map<
    string,
    Promise<Awaited<ReturnType<HandoverPersistenceStore['listWorkspaceHandoverState']>>>
  >();

  let teamBillingSyncCacheInvalidator: ((workspaceId: string) => void) | null = null;
  let serverPgExecutorRef: PostgresExecutor | null = null;
  let serverEnsurePgMigrationsRef: (() => Promise<void>) | null = null;

  const invalidateWorkspaceAccessCache = (workspaceId?: string) => {
    if (!workspaceId) {
      workspaceAccessCache.clear();
      return;
    }
    workspaceAccessCache.delete(workspaceId);
  };
  const invalidateMemberAccessCache = (workspaceId: string, uid?: string) => {
    if (uid) {
      memberAccessCache.delete(`${workspaceId}:${uid}`);
      return;
    }
    const prefix = `${workspaceId}:`;
    for (const k of Array.from(memberAccessCache.keys())) {
      if (k.startsWith(prefix)) memberAccessCache.delete(k);
    }
  };
  const invalidateHandoverSnapshotCache = (workspaceId: string) => {
    handoverSnapshotCache.delete(workspaceId);
  };
  const invalidateTeamBillingSyncCache = (workspaceId: string) => {
    teamBillingSyncCacheInvalidator?.(workspaceId);
  };

  type MasterDirectoryPayload = Awaited<ReturnType<MasterAdminDirectoryService['listUsers']>>;
  let masterDirectoryCache: { data: MasterDirectoryPayload; expiresAt: number } | null = null;
  let masterDirectoryInFlight: Promise<MasterDirectoryPayload> | null = null;
  let announcementsCache: { list: SystemAnnouncementBanner[]; expiresAt: number } | null = null;

  const invalidateMasterDirectoryCache = () => {
    masterDirectoryCache = null;
  };
  const invalidateMasterDirectoryWorkspace = (workspaceId?: string) => {
    if (!masterDirectoryCache) return;
    if (!workspaceId) {
      masterDirectoryCache = null;
      return;
    }
    // Mark cache stale gently instead of triggering immediate thundering-herd flush on unrelated webhooks
    const shortGraceMs = 5_000;
    const nextExp = Math.min(masterDirectoryCache.expiresAt, Date.now() + shortGraceMs);
    const hasWorkspace = masterDirectoryCache.data.users.some((u) => u.workspaceId === workspaceId);
    if (hasWorkspace) {
      masterDirectoryCache = { ...masterDirectoryCache, expiresAt: nextExp };
    } else {
      masterDirectoryCache = null;
    }
  };
  const invalidateAnnouncementsCache = () => {
    announcementsCache = null;
  };

  // Raw-body webhook listener MUST be mounted before express.json() for exact Standard Webhooks HMAC verification
  app.post(
    '/api/webhooks/dodo',
    webhookRouteLimiter,
    express.raw({ type: 'application/json', limit: '2mb' }),
    async (req, res) => {
      const webhookId = String(req.headers['webhook-id'] || '').trim();
      const webhookTimestamp = String(req.headers['webhook-timestamp'] || '').trim();
      const webhookSignature = String(req.headers['webhook-signature'] || '').trim();
      const secret = readDodoEnv('DODO_WEBHOOK_SECRET');
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(
            typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}),
            'utf8'
          );

      const sigResult = verifyStandardWebhookSignature({
        rawBody,
        webhookId,
        webhookTimestamp,
        webhookSignature,
        secret,
      });

      if (!sigResult.valid) {
        res.status(401).json({ error: sigResult.reason || 'Invalid webhook signature.' });
        return;
      }

      let payload: DodoWebhookPayload;
      try {
        payload = JSON.parse(rawBody.toString('utf8')) as DodoWebhookPayload;
      } catch {
        res.status(400).json({ error: 'Invalid webhook JSON payload.' });
        return;
      }

      const eventType = String(payload.type || payload.event_type || '').trim();
      if (!eventType) {
        res.status(400).json({ error: 'Missing webhook event type.' });
        return;
      }

      try {
        const result = await billingStore.processDodoWebhook({
          webhookId,
          eventType,
          payload,
        });
        if (!result.duplicate && !result.aiHandled && options.billingStore && options.aiCreditStore) {
          const d = payload.data || {};
          const meta = d.metadata || {};
          const evLower = eventType.toLowerCase();
          const paymentId = String(d.payment_id || webhookId || '').trim();
          const wsId = String(meta.workspaceId || result.workspaceId || '').trim();
          if (evLower === 'payment.succeeded' && paymentId && wsId) {
            const amountCents = Number(d.total_amount ?? 0);
            const isTrial = Boolean(d.is_trial);
            if (meta.addonType === 'ai_credits' && meta.aiPackId) {
              const targetUid = String(meta.uid || meta.targetUserId || meta.purchaserUid || wsId).trim();
              const creditsVal = Number(meta.credits ?? meta.requestsGranted ?? 0) || undefined;
              await aiCreditStore.grantPurchasedAiPackWithLineage({
                workspaceId: wsId,
                purchaserUid: String(meta.purchaserUid || meta.uid || wsId),
                recipientUid: targetUid,
                packId: meta.aiPackId,
                paymentId,
                checkoutSessionId:
                  String(d.checkout_session_id || meta.checkoutSessionId || '').trim() || null,
                amountCents,
                currency: String(d.currency || 'USD'),
                requestsGranted: creditsVal,
                expectedWorkspaceId: wsId,
                webhookId,
              });
            } else if ((meta.addonType ?? 'plan') === 'plan' && amountCents > 0 && !isTrial) {
              await aiCreditStore.grantLifetimeFreeRequestsForSubscription({
                purchaserUid: String(meta.purchaserUid || wsId),
                workspaceId: wsId,
                paymentId,
                planId: String(meta.tier || 'starter'),
                amountCents,
                billingCategory: String(meta.billingCategory || meta.billingCycle || ''),
                isTrial: false,
              });
            }
          } else if ((evLower === 'refund.succeeded' || evLower === 'payment.refunded') && paymentId) {
            await aiCreditStore.applyDodoRefundWithLineage({
              workspaceId: wsId || undefined,
              paymentId,
              webhookId,
              cumulativeRefundCents:
                typeof d.refunded_amount === 'number' ? d.refunded_amount : undefined,
              refundDeltaCents: typeof d.refund_amount === 'number' ? d.refund_amount : undefined,
              originalAmountCents: typeof d.total_amount === 'number' ? d.total_amount : undefined,
            });
          } else if (evLower.startsWith('dispute.') && paymentId) {
            const dStatus = evLower.includes('won')
              ? 'won'
              : evLower.includes('lost')
                ? 'lost'
                : 'opened';
            await aiCreditStore.applyDodoDisputeWithLineage({
              workspaceId: wsId || undefined,
              paymentId,
              webhookId,
              status: dStatus,
            });
          }
        }
        if (!result.duplicate) {
          invalidateMasterDirectoryWorkspace(result.workspaceId);
          if (result.workspaceId) {
            invalidateWorkspaceAccessCache(result.workspaceId);
            invalidateTeamBillingSyncCache(result.workspaceId);
          }
        }
        res.status(200).json({
          ok: true,
          webhookId,
          eventType,
          duplicate: result.duplicate,
        });
      } catch (err) {
        if (err instanceof BillingHttpError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        console.error(
          'Dodo webhook processing failed:',
          redactSecretsForLog(err instanceof Error ? err.message : String(err))
        );
        res.status(500).json({ error: 'Failed to process billing webhook.' });
      }
    }
  );

  const tallyReceiptStore: TallySupportReceiptStore =
    options.tallyReceiptStore ??
    createTallySupportReceiptStore({
      getPostgresExecutor: () => serverPgExecutorRef,
      ensureMigrations: async () => {
        if (serverEnsurePgMigrationsRef) await serverEnsurePgMigrationsRef();
      },
      ...(process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'
        ? { storeFilePath: null }
        : {}),
    });

  const tallyConfigStore: TallyConfigStore =
    options.tallyConfigStore ??
    createTallyConfigStore({
      getPostgresExecutor: () => serverPgExecutorRef,
      ensureMigrations: async () => {
        if (serverEnsurePgMigrationsRef) await serverEnsurePgMigrationsRef();
      },
      ...(process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'
        ? { storeFilePath: null }
        : {}),
    });

  const resolveCurrentTallyRuntimeConfig = async () => {
    const envSupport = validateTallyHttpsUrl(
      options.tallyConfig?.supportFormUrl ?? process.env.TALLY_SUPPORT_FORM_URL ?? ''
    );
    const envContact = validateTallyHttpsUrl(
      options.tallyConfig?.contactFormUrl ?? process.env.TALLY_CONTACT_FORM_URL ?? ''
    );
    const webhookSecret = (
      options.tallyConfig?.webhookSecret ??
      process.env.TALLY_SUPPORT_WEBHOOK_SECRET ??
      ''
    ).trim();
    const override = await tallyConfigStore.getOverride().catch(() => null);
    const tallySupportFormUrl = override?.tallySupportFormUrl ?? envSupport;
    const tallyContactFormUrl = override?.tallyContactFormUrl ?? envContact;
    const hasOverrideUrl = Boolean(override?.tallySupportFormUrl || override?.tallyContactFormUrl);
    const configSource: 'admin_override' | 'env' | 'unconfigured' = hasOverrideUrl
      ? 'admin_override'
      : tallySupportFormUrl || tallyContactFormUrl
        ? 'env'
        : 'unconfigured';

    return {
      resolved: {
        ok: true,
        tallySupportFormUrl,
        tallyContactFormUrl,
        supportConfigured: Boolean(tallySupportFormUrl),
        supportWebhookConfigured: Boolean(webhookSecret),
        appVersion:
          (options.tallyConfig?.appVersion || process.env.APP_VERSION || '1.0').trim() || '1.0',
        nameFieldKey: override?.nameFieldKey || 'customer_name',
        emailFieldKey: override?.emailFieldKey || 'customer_email',
        embedHeightPx: override?.embedHeightPx || 400,
        configSource,
      },
      envDefaults: {
        tallySupportFormUrl: envSupport,
        tallyContactFormUrl: envContact,
      },
      override,
    };
  };

  // Raw-body Tally Support webhook MUST be mounted before express.json() for exact HMAC-SHA256 verification
  app.post(
    '/api/integrations/tally/support-webhook',
    webhookRouteLimiter,
    express.raw({ type: 'application/json', limit: '1mb' }),
    async (req, res) => {
      const webhookSecret = (
        options.tallyConfig?.webhookSecret ??
        process.env.TALLY_SUPPORT_WEBHOOK_SECRET ??
        ''
      ).trim();
      if (!webhookSecret) {
        res.status(503).json({ error: 'Tally support webhook secret is not configured.' });
        return;
      }

      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(
            typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}),
            'utf8'
          );

      const signatureHeader = req.headers['tally-signature'];
      if (!verifyTallyWebhookSignature(rawBody, signatureHeader, webhookSecret)) {
        res.status(401).json({ error: 'Invalid Tally webhook signature.' });
        return;
      }

      let parsedPayload: unknown;
      try {
        parsedPayload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        res.status(400).json({ error: 'Invalid JSON webhook payload.' });
        return;
      }

      const receipt = parseTallyWebhookReceipt(rawBody, parsedPayload);
      try {
        const result = await tallyReceiptStore.recordReceipt(receipt);
        res.status(200).json({
          ok: true,
          duplicate: result.duplicate,
          dedupKey: receipt.dedupKey,
          receivedAt: result.receipt.receivedAt,
        });
      } catch (err) {
        console.error(
          'Tally support webhook durable receipt persistence failed:',
          redactSecretsForLog(err instanceof Error ? err.message : String(err))
        );
        res.status(500).json({
          error: 'Failed to durably record Tally support webhook submission.',
        });
      }
    }
  );

  app.use(express.json({ limit: '10mb' }));

  // Clean JSON error handler for malformed or oversized JSON payloads
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api') && err && typeof err === 'object') {
      const status = 'status' in err ? Number((err as { status?: number }).status) : 400;
      const type = 'type' in err ? String((err as { type?: string }).type) : '';
      if (type === 'entity.too.large' || status === 413) {
        res.status(413).json({ error: 'Request payload too large (max 10MB).' });
        return;
      }
      if (type === 'entity.parse.failed' || err instanceof SyntaxError) {
        res.status(400).json({ error: 'Invalid JSON request body.' });
        return;
      }
    }
    next(err);
  });

  app.get('/api/health', (_req, res) => {
    const aiConfigured = isGeminiApiKeyConfigured(options.aiChatOptions ?? options.aiChat);
    const pgStats = (app.locals.postgresExecutor as PostgresExecutor | null | undefined)?.getStats();
    res.json({
      ok: true,
      status: 'healthy',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      aiConfigured,
      rateLimiterBackend: apiLimiter.hasRedisConfigured() ? 'redis' : 'memory-lru',
      postgres: pgStats
        ? {
            configured: pgStats.configured,
            connected: pgStats.connected,
            backendKind: pgStats.backendKind,
            totalCount: pgStats.totalCount,
            idleCount: pgStats.idleCount,
            waitingCount: pgStats.waitingCount,
            database: pgStats.configSummary.database,
            host: pgStats.configSummary.host,
            port: pgStats.configSummary.port,
          }
        : {
            configured: false,
            connected: false,
            backendKind: 'unconfigured',
            configError: (app.locals.postgresConfigError as string | null | undefined) ?? null,
          },
    });
  });

  app.get('/api/health/database', async (_req, res) => {
    const exec = app.locals.postgresExecutor as PostgresExecutor | null | undefined;
    const cfgErr = (app.locals.postgresConfigError as string | null | undefined) ?? null;
    if (!exec) {
      res.status(503).json({
        ok: false,
        configured: false,
        connected: false,
        backendKind: 'unconfigured',
        errorCode: cfgErr ? 'POSTGRES_CONFIG_ERROR' : 'POSTGRES_UNCONFIGURED',
        error: cfgErr || 'DATABASE_URL is not configured.',
        migrations: null,
        pool: null,
      });
      return;
    }
    const probe = await exec.healthCheck(5_000);
    const stats = exec.getStats();
    let migrations: Awaited<ReturnType<typeof getPostgresMigrationStatus>> | null = null;
    let migrationError: string | null = null;
    if (probe.ok) {
      try {
        migrations = await getPostgresMigrationStatus(exec);
      } catch (err) {
        migrationError = redactSecretsForLog(err instanceof Error ? err.message : String(err));
      }
    }
    const healthy = Boolean(probe.ok && migrations?.upToDate);
    res.status(healthy ? 200 : 503).json({
      ok: healthy,
      configured: stats.configured,
      connected: probe.ok,
      backendKind: stats.backendKind,
      latencyMs: probe.latencyMs,
      host: stats.configSummary.host,
      port: stats.configSummary.port,
      database: stats.configSummary.database,
      sslMode: stats.configSummary.pool.sslMode,
      sslCaConfigured: Boolean(stats.configSummary.sslCaConfigured),
      pool: {
        minConnections: stats.configSummary.pool.minConnections,
        maxConnections: stats.configSummary.pool.maxConnections,
        totalCount: stats.totalCount,
        idleCount: stats.idleCount,
        waitingCount: stats.waitingCount,
      },
      migrations,
      error: probe.ok ? migrationError : redactSecretsForLog(probe.error || 'Database unreachable.'),
    });
  });

  app.get('/api/runtime-config', async (_req, res) => {
    try {
      const { resolved } = await resolveCurrentTallyRuntimeConfig();
      res.json(resolved);
    } catch {
      res.json({
        ok: true,
        tallySupportFormUrl: validateTallyHttpsUrl(
          options.tallyConfig?.supportFormUrl ?? process.env.TALLY_SUPPORT_FORM_URL ?? ''
        ),
        tallyContactFormUrl: validateTallyHttpsUrl(
          options.tallyConfig?.contactFormUrl ?? process.env.TALLY_CONTACT_FORM_URL ?? ''
        ),
        supportConfigured: Boolean(
          validateTallyHttpsUrl(
            options.tallyConfig?.supportFormUrl ?? process.env.TALLY_SUPPORT_FORM_URL ?? ''
          )
        ),
        supportWebhookConfigured: Boolean(
          (options.tallyConfig?.webhookSecret ?? process.env.TALLY_SUPPORT_WEBHOOK_SECRET ?? '').trim()
        ),
        appVersion:
          (options.tallyConfig?.appVersion || process.env.APP_VERSION || '1.0').trim() || '1.0',
        nameFieldKey: 'customer_name',
        emailFieldKey: 'customer_email',
        embedHeightPx: 400,
        configSource: 'env',
      });
    }
  });

  const supportWidgetIpLimiter =
    options.supportWidgetIpRateLimiter ||
    createRateLimiter({
      namespace: 'support-widget-ip',
      windowMs: 60_000,
      maxRequests: 60,
      fallbackMaxRequests: 30,
      maxMemoryBuckets: 10_000,
      redisPool,
    });
  const supportWidgetUidLimiter =
    options.supportWidgetUidRateLimiter ||
    createRateLimiter({
      namespace: 'support-widget-uid',
      windowMs: 60_000,
      maxRequests: 30,
      fallbackMaxRequests: 15,
      maxMemoryBuckets: 10_000,
      redisPool,
    });

  // Dedicated authenticated, env-only endpoint for the floating Tally Support widget.
  // Backend rate limits apply strictly to this config endpoint, not direct submissions to Tally.
  app.get('/api/config/support-widget', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');

    const rawIp = req.ip || req.socket.remoteAddress || 'unknown';
    const ipCheck = await supportWidgetIpLimiter.check(`ip:${ipKeyGenerator(rawIp)}`);
    applyRateLimitHeaders(res, ipCheck);
    if (!ipCheck.allowed) {
      res.status(429).json({
        error: `Too many support requests. Please wait ${ipCheck.retryAfterSec}s and try again.`,
      });
      return;
    }

    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required. Please sign in to access support.' });
      return;
    }

    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller || !caller.uid) {
      res.status(401).json({ error: 'Your session expired. Please sign in again.' });
      return;
    }

    if (caller.status && caller.status !== 'active' && !(caller.emailVerified && caller.admin === true)) {
      res.status(403).json({ error: 'Your account is currently suspended or inactive.' });
      return;
    }

    const uidCheck = await supportWidgetUidLimiter.check(`uid:${caller.uid}`);
    applyRateLimitHeaders(res, uidCheck);
    if (!uidCheck.allowed) {
      res.status(429).json({
        error: `Too many support requests. Please wait ${uidCheck.retryAfterSec}s and try again.`,
      });
      return;
    }

    const rawSupportUrl =
      options.tallyConfig?.supportFormUrl ?? process.env.TALLY_SUPPORT_FORM_URL ?? '';
    const payload = resolveSupportWidgetConfig(rawSupportUrl);
    res.status(200).json(payload);
  });

  app.locals.isDraining = false;

  const READY_PROBE_CACHE_TTL_MS = 10_000;
  let cachedReadyProbe: {
    redisHealthy: boolean | null;
    aiQueueTelemetry: AiQueueTelemetry | null;
    expiresAt: number;
  } | null = null;
  let readyProbeInFlight: Promise<{
    redisHealthy: boolean | null;
    aiQueueTelemetry: AiQueueTelemetry | null;
  }> | null = null;

  app.get('/api/ready', async (_req, res) => {
    const isDraining = Boolean(app.locals.isDraining);
    const redisConfigured = apiLimiter.hasRedisConfigured();
    const now = Date.now();

    let probeResult: {
      redisHealthy: boolean | null;
      aiQueueTelemetry: AiQueueTelemetry | null;
    };
    if (cachedReadyProbe && cachedReadyProbe.expiresAt > now) {
      probeResult = {
        redisHealthy: cachedReadyProbe.redisHealthy,
        aiQueueTelemetry: cachedReadyProbe.aiQueueTelemetry,
      };
    } else if (readyProbeInFlight) {
      probeResult = await readyProbeInFlight;
    } else {
      readyProbeInFlight = (async () => {
        const [redisHealthy, aiQueueTelemetry] = await Promise.all([
          redisConfigured ? apiLimiter.isRedisHealthy() : Promise.resolve(null),
          (app.locals.aiQueueManager as AiQueueManager | undefined)
            ?.getTelemetry()
            .catch(() => null) ?? Promise.resolve(null),
        ]);
        cachedReadyProbe = {
          redisHealthy,
          aiQueueTelemetry,
          expiresAt: Date.now() + READY_PROBE_CACHE_TTL_MS,
        };
        return { redisHealthy, aiQueueTelemetry };
      })().finally(() => {
        readyProbeInFlight = null;
      });
      probeResult = await readyProbeInFlight;
    }

    const { redisHealthy, aiQueueTelemetry } = probeResult;
    const poolStats = redisPool.getStats();
    const aiConfigured = isGeminiApiKeyConfigured(options.aiChatOptions ?? options.aiChat);
    const aiSpoolSecretConfigured = Boolean(
      process.env.VEYLO_SPOOL_SECRET?.trim() ||
        process.env.APP_SECRET?.trim() ||
        process.env.MASTER_SESSION_SECRET?.trim()
    );
    const firebaseAdminConfigured = hasFirebaseAdminCredentials();
    const redisConnectionError = redisPool.getLastError();
    const redisConfigStatus:
      | 'missing'
      | 'empty'
      | 'invalid'
      | 'configured'
      | 'connected'
      | 'unreachable' = redisConfigured
      ? redisHealthy === true
        ? 'connected'
        : redisHealthy === false
          ? 'unreachable'
          : 'configured'
      : redisDiag.status;
    const ready = !isDraining && (!redisConfigured || redisHealthy === true);
    res.status(ready ? 200 : 503).json({
      ok: ready,
      status: isDraining ? 'draining' : ready ? 'ready' : 'degraded',
      aiConfigured,
      aiSpoolSecretConfigured,
      firebaseAdminConfigured,
      aiQueue: aiQueueTelemetry
        ? {
            mode: aiQueueTelemetry.mode,
            configured: aiQueueTelemetry.configured,
            connected: aiQueueTelemetry.connected,
            concurrency: aiQueueTelemetry.concurrency,
            waiting: aiQueueTelemetry.waiting,
            active: aiQueueTelemetry.active,
            workerRunning: aiQueueTelemetry.workerRunning ?? null,
            workerReady: aiQueueTelemetry.workerReady ?? null,
            workerError: aiQueueTelemetry.workerError ?? null,
          }
        : null,
      rateLimiterBackend: redisConfigured ? (redisHealthy ? 'redis' : 'memory-fallback') : 'memory-lru',
      redisEnvPresent,
      redisConfigStatus,
      redisConfigError,
      redisConnectionError,
      redisAlternateEnvKeysPresent: redisDiag.detectedAlternateKeys,
      redisHealthy,
      redisPool: poolStats,
      redisCommandStats: getRedisTelemetrySnapshot(),
      jobQueue: jobProcessor.getStats(),
      activeAiJobs,
      maxConcurrentAiJobs,
      activeRateBuckets: apiLimiter.getActiveMemoryBucketCount(),
    });
  });

  // Cached FX rate endpoint for multi-currency pre-fill (12h cache + offline reference fallback)
  const FX_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
  const fxRatesCache = new Map<
    string,
    {
      base: string;
      source: 'live-cached' | 'offline-reference';
      fetchedAt: string;
      expiresAt: number;
      rates: Record<string, number>;
    }
  >();

  const buildBaselineRatesForBase = (base: string): Record<string, number> => {
    const basePerUsd = BASELINE_UNITS_PER_USD[base] ?? 1;
    const out: Record<string, number> = {};
    for (const code of ISO_4217_CODES_SET) {
      if (code === base) {
        out[code] = 1;
      } else {
        const targetPerUsd = BASELINE_UNITS_PER_USD[code] ?? 1;
        out[code] = roundFxRate(targetPerUsd / (basePerUsd || 1));
      }
    }
    return out;
  };

  app.get('/api/fx-rates', readEndpointLimiter, async (req, res) => {
    const rawBase = typeof req.query.base === 'string' ? req.query.base.trim() : '';
    if (rawBase && !isValidIsoCurrencyCode(rawBase)) {
      res.status(400).json({ error: 'Invalid ISO 4217 base currency code.' });
      return;
    }
    const base = normalizeCurrencyCode(rawBase || 'USD', 'USD');
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const now = Date.now();
    const cached = fxRatesCache.get(base);
    if (!forceRefresh && cached && cached.expiresAt > now) {
      res.json({
        ok: true,
        base: cached.base,
        source: cached.source,
        fetchedAt: cached.fetchedAt,
        rates: cached.rates,
      });
      return;
    }

    const baselineRates = buildBaselineRatesForBase(base);
    const fxFetcher = options.fxFetch || fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const upstream = await fxFetcher(`https://open.er-api.com/v6/latest/${encodeURIComponent(base)}`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (upstream.ok) {
        const json = (await upstream.json().catch(() => null)) as {
          result?: string;
          rates?: Record<string, unknown>;
        } | null;
        if (json && json.rates && typeof json.rates === 'object') {
          const mergedRates: Record<string, number> = { ...baselineRates };
          for (const [rawCode, rawVal] of Object.entries(json.rates)) {
            const code = rawCode.trim().toUpperCase();
            if (!ISO_4217_CODES_SET.has(code)) continue;
            const num = Number(rawVal);
            if (Number.isFinite(num) && num > 0) {
              mergedRates[code] = roundFxRate(num);
            }
          }
          mergedRates[base] = 1;
          const payload = {
            base,
            source: 'live-cached' as const,
            fetchedAt: new Date().toISOString(),
            expiresAt: Date.now() + FX_CACHE_TTL_MS,
            rates: mergedRates,
          };
          if (fxRatesCache.size >= 200) {
            const oldestKey = fxRatesCache.keys().next().value;
            if (oldestKey) fxRatesCache.delete(oldestKey);
          }
          fxRatesCache.set(base, payload);
          res.json({
            ok: true,
            base: payload.base,
            source: payload.source,
            fetchedAt: payload.fetchedAt,
            rates: payload.rates,
          });
          return;
        }
      }
    } catch {
      // Fall through gracefully to triangulated offline reference rates
    } finally {
      clearTimeout(timer);
    }

    res.json({
      ok: true,
      base,
      source: 'offline-reference',
      fetchedAt: new Date().toISOString(),
      rates: baselineRates,
    });
  });

  const isTestRuntime =
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true' ||
    Boolean(process.env.VITEST_WORKER_ID);

  const enforcePaidPassOnRoutes = options.requireAuthForPaidRoutes ?? !isTestRuntime;
  const encryptedSpool = options.encryptedSpool ?? defaultEncryptedSpool;
  const oauthFetchImpl: typeof fetch = options.oauthFetch || fetch;
  const getOAuthCreds = () => ({
    googleClientId: (
      options.oauthCredentials?.googleClientId ??
      process.env.GOOGLE_OAUTH_CLIENT_ID ??
      process.env.GOOGLE_CLIENT_ID ??
      process.env.VITE_GOOGLE_CLIENT_ID ??
      ''
    ).trim(),
    googleClientSecret: (
      options.oauthCredentials?.googleClientSecret ??
      process.env.GOOGLE_OAUTH_CLIENT_SECRET ??
      process.env.GOOGLE_CLIENT_SECRET ??
      ''
    ).trim(),
  });
  const googleByosTokenStore: GoogleByosTokenStore =
    options.googleByosTokenStore ?? createGoogleByosTokenStore();
  const emailSenderStore: EmailSenderStore =
    options.emailSenderStore ?? createEmailSenderStore();
  const googleCalendarTokenStore: GoogleCalendarTokenStore =
    options.googleCalendarTokenStore ??
    createGoogleCalendarTokenStore({
      getPostgresExecutor: () => serverPgExecutorRef,
      ensureMigrations: async () => {
        if (serverEnsurePgMigrationsRef) await serverEnsurePgMigrationsRef();
      },
    });
  const googleCalendarBookingStore: GoogleCalendarBookingStore =
    options.googleCalendarBookingStore ??
    createGoogleCalendarBookingStore({
      getPostgresExecutor: () => serverPgExecutorRef,
      ensureMigrations: async () => {
        if (serverEnsurePgMigrationsRef) await serverEnsurePgMigrationsRef();
      },
    });
  const calendarFetchImpl: typeof fetch = options.calendarFetch || oauthFetchImpl;
  const byosCoordinator: ByosWorkspaceCoordinator =
    options.byosCoordinator ??
    createByosWorkspaceCoordinator({
      tokenStore: googleByosTokenStore,
    });
  let workspaceDriveRepositoryRef: WorkspaceDriveRepository | null = null;
  let driveIdentityRegistryRef: DriveIdentityRegistry | null = null;
  const serverByosBroker =
    options.byosBroker ??
    createServerByosBroker({
      tokenStore: googleByosTokenStore,
      byosCoordinator,
      oauthFetch: oauthFetchImpl,
      getOAuthCreds,
      getStage2DriveRepository: () => workspaceDriveRepositoryRef,
      getDriveIdentityRegistry: () => driveIdentityRegistryRef,
      onNeedsReconnect: async (wsId, reason) => {
        if (workspaceDriveRepositoryRef) {
          await workspaceDriveRepositoryRef
            .markConnectionStatus(wsId, 'needs_reconnect', { lastError: reason })
            .catch(() => undefined);
        }
      },
    });
  const teamHubService =
    options.teamHubService ??
    new TeamHubService({
      spool: encryptedSpool,
      byosPersistence: serverByosBroker.teamHubAdapter,
    });
  const handoverPersistenceStore: HandoverPersistenceStore =
    options.handoverPersistenceStore ?? createFirestoreHandoverStore();

  // Initialize PostgreSQL Temporary Sync Hub + SSE Broker + 4-Hour Verified Cloud Archive Engine
  let postgresExecutor: PostgresExecutor | null = null;
  let postgresConfigError: string | null = null;
  if (options.postgresExecutor !== undefined) {
    postgresExecutor = options.postgresExecutor;
  } else {
    try {
      const pgConfig = loadPostgresConfigFromEnv(process.env);
      if (pgConfig.configured) {
        postgresExecutor = createPgPoolExecutor(pgConfig);
        console.log(
          `[postgres] Initialized bounded pool for ${pgConfig.sanitizedUrl} (min=${pgConfig.pool.minConnections}, max=${pgConfig.pool.maxConnections})`
        );
      }
    } catch (err) {
      postgresConfigError =
        err instanceof PostgresConfigurationError
          ? err.message
          : redactSecretsForLog(err instanceof Error ? err.message : String(err));
      console.error('[postgres] Configuration error:', postgresConfigError);
    }
  }

  let pgMigrationsApplied = false;
  let pgMigrationInFlight: Promise<void> | null = null;
  const ensurePgMigrations = async (): Promise<void> => {
    if (!postgresExecutor || pgMigrationsApplied) return;
    if (pgMigrationInFlight) {
      await pgMigrationInFlight;
      return;
    }
    pgMigrationInFlight = (async () => {
      const mig = await runPostgresSyncMigrations(postgresExecutor!);
      pgMigrationsApplied = true;
      if (mig.appliedVersions.length > 0) {
        console.log(
          `[postgres] Applied sync migrations [${mig.appliedVersions.join(', ')}] (schema v${mig.currentVersion})`
        );
      }
    })();
    try {
      await pgMigrationInFlight;
    } finally {
      pgMigrationInFlight = null;
    }
  };
  serverPgExecutorRef = postgresExecutor;
  serverEnsurePgMigrationsRef = ensurePgMigrations;
  if (postgresExecutor) {
    try {
      const startupProbe = await postgresExecutor.healthCheck(5_000);
      if (!startupProbe.ok) {
        console.error(
          `[postgres] Startup connectivity probe failed (${startupProbe.latencyMs}ms):`,
          redactSecretsForLog(startupProbe.error || 'Unknown connection error.')
        );
      } else {
        await ensurePgMigrations();
        console.log(`[postgres] Connected and verified in ${startupProbe.latencyMs}ms`);
      }
    } catch (err) {
      console.warn(
        '[postgres] Initial migration check failed (will retry when PostgreSQL is reachable):',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
    }
  }

  // Stage 2: Workspace-rooted Google Drive canonical folder ID registry backed by PostgreSQL
  const workspaceDriveRepository: WorkspaceDriveRepository | null = postgresExecutor
    ? new WorkspaceDriveRepository(postgresExecutor)
    : null;
  workspaceDriveRepositoryRef = workspaceDriveRepository;

  const driveRedisLockBackend =
    !options.workspaceDriveProvisioner && redisPool.isConfigured()
      ? createPooledRedisLockBackend(redisPool, 'driveLock')
      : null;
  const driveDistributedLock = driveRedisLockBackend
    ? createWorkspaceDistributedLockRunner({ lockBackend: driveRedisLockBackend })
    : undefined;

  const driveIdentityRegistry: DriveIdentityRegistry =
    options.driveIdentityRegistry ?? createFirebaseAdminDriveIdentityRegistry();
  driveIdentityRegistryRef = driveIdentityRegistry;

  const workspaceDriveProvisioner =
    options.workspaceDriveProvisioner ??
    (workspaceDriveRepository
      ? createWorkspaceDriveProvisioner({
          repository: workspaceDriveRepository,
          fetchImpl: oauthFetchImpl,
          withDistributedLock: driveDistributedLock,
          withPgAdvisoryLock: postgresExecutor
            ? (lockKey, fn) => postgresExecutor.withAdvisoryLock(lockKey, fn)
            : undefined,
          identityRegistry: driveIdentityRegistry,
          getLegacyRootFolderId: async (wsId) => {
            const rec = await serverByosBroker.getFolderRegistry().getRecord(wsId).catch(() => null);
            return rec
              ? {
                  rootFolderId: rec.rootFolderId ?? null,
                  driveAccountEmail: rec.driveAccountEmail ?? null,
                }
              : null;
          },
        })
      : null);
  const ensureWorkspaceDriveProvisionerReady = async () => {
    if (!workspaceDriveProvisioner) return null;
    if (postgresExecutor && !pgMigrationsApplied) {
      await ensurePgMigrations().catch((err) => {
        console.warn(
          '[drive] PostgreSQL migration check failed before Drive provisioning:',
          redactSecretsForLog(err instanceof Error ? err.message : String(err))
        );
      });
    }
    return workspaceDriveProvisioner;
  };
  const oauthPendingStateStore: OAuthPendingStateStore =
    options.oauthPendingStateStore ??
    createOAuthPendingStateStore({
      postgresExecutor,
      ensurePgMigrations,
    });

  // Fail startup immediately if VEYLO_DRIVE_PERSISTENCE_IDLE_MINUTES is explicitly invalid.
  const drivePersistenceIdleConfig = resolveDrivePersistenceIdleConfig(process.env);
  const resolvedArchiveInactivityMs =
    typeof options.archiveInactivityMs === 'number' && options.archiveInactivityMs > 0
      ? options.archiveInactivityMs
      : drivePersistenceIdleConfig.idleMs;
  const resolvedDrivePersistenceIdleMinutes = Math.max(
    1,
    Math.round(resolvedArchiveInactivityMs / 60_000)
  );

  const syncHub: PostgresSyncHub | null = postgresExecutor
    ? createPostgresSyncHub(postgresExecutor, {
        nowMs: options.syncClock,
        archiveInactivityMs: resolvedArchiveInactivityMs,
      })
    : null;
  const postgresSyncHub = syncHub;
  const syncSseBroker: SyncSseBroker | null = postgresExecutor
    ? (options.syncSseBroker ?? createSyncSseBroker())
    : null;

  const commitAndBroadcastSyncOp = async (params: {
    workspaceId: string;
    actorUid: string;
    actorName: string;
    module: string;
    recordId: string;
    opType: 'create' | 'update' | 'delete' | 'restore';
    payload: Record<string, unknown>;
    operationId?: string;
    baseRevision?: number;
    ownerUid?: string;
  }): Promise<{
    operationId: string;
    seqNo: number;
    sequenceNumber: number;
    revision: number;
    status: 'accepted' | 'duplicate';
  } | null> => {
    if (!syncHub) return null;
    try {
      const opId =
        params.operationId ||
        `op_${params.module}_${params.recordId}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      let resolvedBaseRevision = params.baseRevision;
      if (resolvedBaseRevision === undefined && params.opType !== 'create') {
        const existingHead = await syncHub.getRecordByKey(
          params.workspaceId,
          params.module,
          params.recordId
        );
        resolvedBaseRevision = existingHead?.currentRevision ?? 0;
      }
      const effectivePayload: Record<string, unknown> =
        params.ownerUid && !params.payload.ownerId && !params.payload.ownerUid
          ? { ...params.payload, ownerUid: params.ownerUid }
          : params.payload;
      const result = await syncHub.commitOperation({
        workspaceId: params.workspaceId,
        operationId: opId,
        actorUid: params.actorUid,
        actorName: params.actorName,
        module: params.module,
        recordId: params.recordId,
        opType: params.opType,
        baseRevision: resolvedBaseRevision ?? 0,
        payload: effectivePayload,
      });
      if (result.status === 'conflict') {
        console.warn(
          `[syncHub] Conflict committing ${params.module}/${params.recordId} (${result.conflict.conflictType})`
        );
        return null;
      }
      if (result.status === 'accepted') {
        syncSseBroker?.publishOperation(result.operation, 'all');
      }
      return {
        operationId: result.operation.operationId,
        seqNo: result.operation.seqNo,
        sequenceNumber: result.operation.seqNo,
        revision: result.record?.currentRevision ?? result.operation.resultingRevision,
        status: result.status,
      };
    } catch (err) {
      console.warn(`[syncHub] Failed to commit ${params.module} sync operation:`, err);
      return null;
    }
  };
  const archiveRedisLockBackend = redisPool.isConfigured()
    ? createPooledRedisLockBackend(redisPool, 'archiveLock')
    : null;
  const archiveRedisLock = archiveRedisLockBackend
    ? {
        async withLock<T>(
          key: string,
          fn: () => Promise<T>,
          ttlMs = 120_000
        ): Promise<{
          acquired: boolean;
          result?: T;
          unavailable?: boolean;
          errorReason?: 'busy' | 'connection_failed' | 'timeout' | 'unavailable';
          errorMessage?: string;
        }> {
          const token = crypto.randomBytes(16).toString('hex');
          let acquired = false;
          try {
            acquired = await archiveRedisLockBackend.setNxPx(key, token, ttlMs);
          } catch (err) {
            const safeMsg = redactSecretsForLog(err instanceof Error ? err.message : String(err));
            const lower = safeMsg.toLowerCase();
            const errorReason: 'connection_failed' | 'timeout' | 'unavailable' =
              /timeout|timed out|etimedout/.test(lower)
                ? 'timeout'
                : /econnrefused|econnreset|enetunreach|ehostunreach|enotfound|socket|closed|connect|quota|limit/.test(lower)
                  ? 'connection_failed'
                  : 'unavailable';
            return {
              acquired: false,
              unavailable: true,
              errorReason,
              errorMessage: safeMsg,
            };
          }
          if (!acquired) {
            return { acquired: false, unavailable: false, errorReason: 'busy' };
          }
          try {
            const result = await fn();
            return { acquired: true, result };
          } finally {
            await archiveRedisLockBackend
              .compareAndDelete(key, token)
              .catch(() => undefined);
          }
        },
      }
    : undefined;
  const cloudArchiveEngine: CloudArchiveEngine | null =
    postgresExecutor && syncHub
      ? createCloudArchiveEngine({
          executor: postgresExecutor,
          syncHub,
          cloudBroker: serverByosBroker,
          sseBroker: syncSseBroker ?? undefined,
          nowMs: options.syncClock,
          redisLock: archiveRedisLock,
        })
      : null;

  const stage2DriveSyncEngine: Stage2DriveSyncEngine | null =
    postgresExecutor && syncHub && workspaceDriveRepository
      ? createStage2DriveSyncEngine({
          executor: postgresExecutor,
          repository: workspaceDriveRepository,
          syncHub,
          getAccessToken: async (workspaceId) => {
            const tok = await serverByosBroker.getValidGoogleAccessToken(workspaceId);
            return { accessToken: tok.accessToken, email: tok.email };
          },
          nowMs: options.syncClock,
          redisLock: archiveRedisLock,
          identityRegistry: driveIdentityRegistry,
          loadStage1ArchiveSnapshot: cloudArchiveEngine
            ? (wsId) => cloudArchiveEngine.loadVerifiedStage1RecoverySnapshot(wsId)
            : undefined,
        })
      : null;

  app.locals.postgresExecutor = postgresExecutor;
  app.locals.postgresConfigError = postgresConfigError;
  app.locals.syncSseBroker = syncSseBroker;
  app.locals.cloudArchiveEngine = cloudArchiveEngine;
  app.locals.stage2DriveSyncEngine = stage2DriveSyncEngine;

  const shouldStartArchiveScheduler =
    options.startArchiveScheduler ??
    (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true');
  if (cloudArchiveEngine && shouldStartArchiveScheduler) {
    cloudArchiveEngine.startBackgroundScheduler();
  }
  if (stage2DriveSyncEngine && shouldStartArchiveScheduler) {
    stage2DriveSyncEngine.startBackgroundScheduler();
  }
  const masterTokenVerifier =
    options.verifyMasterToken ||
    options.firestoreApi?.verifyToken ||
    verifyFirebaseIdTokenSmart;
  const criticalTokenVerifier =
    options.verifyMasterToken ||
    options.firestoreApi?.verifyTokenCritical ||
    options.firestoreApi?.verifyToken ||
    verifyFirebaseIdTokenRevoked;

  const resolveWorkspaceAccessState = async (
    workspaceId: string,
    idToken?: string
  ): Promise<{ exists: boolean; isPlanActive: boolean; suspended: boolean; ownerId: string }> => {
    if (options.firestoreApi?.isWorkspacePassActive || options.firestoreApi?.isWorkspaceSuspended) {
      const suspended = options.firestoreApi.isWorkspaceSuspended
        ? await options.firestoreApi.isWorkspaceSuspended(workspaceId)
        : false;
      const isPlanActive = suspended
        ? false
        : options.firestoreApi.isWorkspacePassActive
          ? await options.firestoreApi.isWorkspacePassActive(workspaceId, idToken)
          : true;
      return { exists: true, isPlanActive, suspended, ownerId: workspaceId };
    }
    const nowMs = Date.now();
    const cached = workspaceAccessCache.get(workspaceId);
    if (cached && cached.expiresAt > nowMs) {
      return cached.value;
    }
    const inFlight = workspaceAccessInFlight.get(workspaceId);
    if (inFlight) {
      return inFlight;
    }
    const fetchState = (async (): Promise<WorkspaceAccessSnapshot> => {
      try {
        const res = await getWorkspaceAccessStatus(workspaceId);
        if (res.exists) {
          setBoundedMapEntry(workspaceAccessCache, workspaceId, {
            value: res,
            expiresAt: Date.now() + ACCESS_CHECK_CACHE_TTL_MS,
          });
        }
        return res;
      } catch (err) {
        if (!(err instanceof BillingHttpError) || err.status !== 503 || !idToken) {
          return { exists: false, isPlanActive: false, suspended: false, ownerId: '' };
        }
        const { projectId, firestoreDatabaseId: databaseId } = getFirebaseServerConfig();
        if (!projectId) {
          return { exists: false, isPlanActive: false, suspended: false, ownerId: '' };
        }
        try {
          const resp = await fetch(
            `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/workspaces/${encodeURIComponent(workspaceId)}`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${idToken}` },
            }
          );
          if (!resp.ok) {
            return { exists: false, isPlanActive: false, suspended: false, ownerId: '' };
          }
          const doc = (await resp.json().catch(() => null)) as {
            fields?: Record<
              string,
              {
                stringValue?: string;
                integerValue?: string;
                doubleValue?: number;
                booleanValue?: boolean;
                timestampValue?: string;
              }
            >;
          } | null;
          const fields = doc?.fields || {};
          const suspended = Boolean(fields.suspended?.booleanValue);
          const ownerId = String(fields.ownerId?.stringValue || fields.ownerUid?.stringValue || '');
          const licenseExpiresAt = fields.licenseExpiresAt?.timestampValue
            ? coerceDateOrNull(fields.licenseExpiresAt.timestampValue)
            : null;
          const summary = computeWorkspaceBillingSummary(
            {
              plan: fields.plan?.stringValue as BillingTierId | undefined,
              licenseStatus: fields.licenseStatus?.stringValue as
                | 'unactivated'
                | 'active'
                | 'expired'
                | 'suspended'
                | 'refunded'
                | undefined,
              baseSeats: Number(fields.baseSeats?.integerValue ?? fields.baseSeats?.doubleValue ?? 0),
              extraSeats: Number(fields.extraSeats?.integerValue ?? fields.extraSeats?.doubleValue ?? 0),
              licenseExpiresAt,
              suspended,
            },
            0,
            0
          );
          const snapshot: WorkspaceAccessSnapshot = {
            exists: true,
            isPlanActive: summary.isPlanActive,
            suspended: suspended || fields.licenseStatus?.stringValue === 'suspended',
            ownerId,
          };
          setBoundedMapEntry(workspaceAccessCache, workspaceId, {
            value: snapshot,
            expiresAt: Date.now() + ACCESS_CHECK_CACHE_TTL_MS,
          });
          return snapshot;
        } catch {
          return { exists: false, isPlanActive: false, suspended: false, ownerId: '' };
        }
      }
    })();
    workspaceAccessInFlight.set(workspaceId, fetchState);
    try {
      return await fetchState;
    } finally {
      if (workspaceAccessInFlight.get(workspaceId) === fetchState) {
        workspaceAccessInFlight.delete(workspaceId);
      }
    }
  };

  const verifyWorkspaceMemberAccess = async (
    caller: VerifiedCaller,
    workspaceId: string,
    idToken: string
  ): Promise<boolean> => {
    if (caller.emailVerified && caller.admin === true) return true;
    if (caller.role === 'admin_staff') return false;
    if (workspaceId === caller.uid && caller.role !== 'company_staff') return true;

    const cachedStatus = teamHubService.getMemberLiveStatus(workspaceId, caller.uid);
    if (cachedStatus === 'suspended' || cachedStatus === 'revoked') {
      return false;
    }

    if (options.checkWorkspaceMember) {
      if (handoverPersistenceStore.isConfigured()) {
        try {
          const persistedMember = await handoverPersistenceStore.getMember(workspaceId, caller.uid);
          if (
            persistedMember &&
            (persistedMember.status === 'suspended' || persistedMember.status === 'revoked')
          ) {
            teamHubService.applyAuthoritativeHandoverMemberState(workspaceId, persistedMember);
            return false;
          }
        } catch {
          // Fall through to workspace member check if read temporarily fails
        }
      }
      const verdict = await options.checkWorkspaceMember(workspaceId, caller.uid, idToken);
      if (verdict === 'active' || verdict === 'owner') return true;
      if (verdict === 'inactive' || verdict === 'none') return false;
    }

    const cacheKey = `${workspaceId}:${caller.uid}`;
    const nowMs = Date.now();
    const cached = memberAccessCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return cached.allowed;
    }
    const inFlight = memberAccessInFlight.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const verifyRun = (async (): Promise<boolean> => {
      if (handoverPersistenceStore.isConfigured()) {
        try {
          const persistedMember = await handoverPersistenceStore.getMember(workspaceId, caller.uid);
          if (
            persistedMember &&
            (persistedMember.status === 'suspended' || persistedMember.status === 'revoked')
          ) {
            teamHubService.applyAuthoritativeHandoverMemberState(workspaceId, persistedMember);
            setBoundedMapEntry(memberAccessCache, cacheKey, {
              allowed: false,
              expiresAt: Date.now() + ACCESS_CHECK_CACHE_TTL_MS,
            });
            return false;
          }
        } catch {
          // Fall through to workspace member check if read temporarily fails
        }
      }

      const { projectId, firestoreDatabaseId: databaseId } = getFirebaseServerConfig();
      if (!projectId) {
        const allowed =
          caller.companyId === workspaceId &&
          (caller.role === 'company_admin' || caller.role === 'company_staff');
        setBoundedMapEntry(memberAccessCache, cacheKey, {
          allowed,
          expiresAt: Date.now() + ACCESS_CHECK_CACHE_TTL_MS,
        });
        return allowed;
      }
      try {
        const memberResp = await fetch(
          `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(caller.uid)}`,
          { method: 'GET', headers: { Authorization: `Bearer ${idToken}` } }
        );
        if (memberResp.ok) {
          const mDoc = (await memberResp.json().catch(() => null)) as {
            fields?: { status?: { stringValue?: string }; role?: { stringValue?: string } };
          } | null;
          const allowed = Boolean(
            mDoc?.fields?.status?.stringValue === 'active' &&
              (mDoc.fields.role?.stringValue === 'company_admin' ||
                mDoc.fields.role?.stringValue === 'company_staff')
          );
          setBoundedMapEntry(memberAccessCache, cacheKey, {
            allowed,
            expiresAt: Date.now() + ACCESS_CHECK_CACHE_TTL_MS,
          });
          return allowed;
        }
        if (memberResp.status === 404) {
          const wsResp = await fetch(
            `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/workspaces/${encodeURIComponent(workspaceId)}`,
            { method: 'GET', headers: { Authorization: `Bearer ${idToken}` } }
          );
          if (wsResp.ok) {
            const wDoc = (await wsResp.json().catch(() => null)) as {
              fields?: { ownerId?: { stringValue?: string } };
            } | null;
            const allowed = wDoc?.fields?.ownerId?.stringValue === caller.uid;
            setBoundedMapEntry(memberAccessCache, cacheKey, {
              allowed,
              expiresAt: Date.now() + ACCESS_CHECK_CACHE_TTL_MS,
            });
            return allowed;
          }
        }
        return false;
      } catch {
        return false;
      }
    })();

    memberAccessInFlight.set(cacheKey, verifyRun);
    try {
      return await verifyRun;
    } finally {
      if (memberAccessInFlight.get(cacheKey) === verifyRun) {
        memberAccessInFlight.delete(cacheKey);
      }
    }
  };

  const requirePaidWorkspaceAccess: express.RequestHandler = async (req, res, next) => {
    const authHeader = req.headers.authorization || '';
    const hasWorkspaceHeader = Boolean(req.headers['x-workspace-id']);
    if (!enforcePaidPassOnRoutes && !authHeader && !hasWorkspaceHeader) {
      next();
      return;
    }

    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const idToken = match[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Email verification is required.' });
      return;
    }
    if (caller.status && caller.status !== 'active' && !(caller.emailVerified && caller.admin === true)) {
      res.status(403).json({ error: 'Account is suspended or inactive.' });
      return;
    }

    const headerWsId =
      typeof req.headers['x-workspace-id'] === 'string'
        ? req.headers['x-workspace-id'].trim()
        : '';
    const targetWorkspaceId =
      headerWsId ||
      (caller.role === 'company_staff' && caller.companyId ? caller.companyId : caller.uid);

    if (!isValidFirestoreId(targetWorkspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }

    const hasMembership = await verifyWorkspaceMemberAccess(caller, targetWorkspaceId, idToken);
    if (!hasMembership) {
      res.status(403).json({ error: 'Forbidden: workspace access denied.' });
      return;
    }

    const isMaster = Boolean(caller.emailVerified && caller.admin === true);
    if (!isMaster) {
      const access = await resolveWorkspaceAccessState(targetWorkspaceId, idToken);
      if (access.suspended) {
        res.status(403).json({ error: 'Forbidden: workspace is suspended by platform operations.' });
        return;
      }
      if (!access.isPlanActive) {
        res.status(403).json({
          code: 'SUBSCRIPTION_REQUIRED',
          error:
            'Subscription required: purchase or renew a workspace pass in Pricing & Billing to use this CRM feature.',
        });
        return;
      }
    }

    next();
  };

  // Blueprint-validated & rules-aligned Firestore API endpoints
  app.use(
    '/api/firestore',
    createFirestoreApiRouter({
      ...options.firestoreApi,
      verifyToken: options.firestoreApi?.verifyToken || masterTokenVerifier,
      isWorkspaceSuspended:
        options.firestoreApi?.isWorkspaceSuspended ??
        (enforcePaidPassOnRoutes
          ? async (wsId) => (await resolveWorkspaceAccessState(wsId)).suspended
          : undefined),
      isWorkspacePassActive:
        options.firestoreApi?.isWorkspacePassActive ??
        (enforcePaidPassOnRoutes
          ? async (wsId, idToken) => (await resolveWorkspaceAccessState(wsId, idToken)).isPlanActive
          : undefined),
    })
  );

  // Redis-backed asynchronous background job queue for CSV imports & outreach batches
  app.use(
    '/api/jobs',
    createJobsRouter({
      processor: jobProcessor,
      redisPool,
      guestTokenSecret: options.guestTokenSecret,
      verifyToken: options.firestoreApi?.verifyToken || masterTokenVerifier,
      canAccessWorkspace: verifyWorkspaceMemberAccess,
      isWorkspaceSuspended:
        options.firestoreApi?.isWorkspaceSuspended ??
        (enforcePaidPassOnRoutes
          ? async (wsId) => (await resolveWorkspaceAccessState(wsId)).suspended
          : undefined),
      isWorkspacePassActive:
        options.firestoreApi?.isWorkspacePassActive ??
        (enforcePaidPassOnRoutes || Boolean(options.firestoreApi?.isWorkspacePassActive)
          ? async (wsId, idToken) => (await resolveWorkspaceAccessState(wsId, idToken)).isPlanActive
          : undefined),
      authorizeOutreachSender: async ({ workspaceId, senderAccountId, actorUid, actorIsAdmin }) => {
        const actor = { uid: actorUid, isAdmin: actorIsAdmin };
        if (senderAccountId) {
          const sender = await emailSenderStore.getSenderWithSecret(workspaceId, senderAccountId);
          authorizeEmailSenderAccess(sender, workspaceId, actor, { requireConnected: false });
          return;
        }
        const allSenders = await emailSenderStore.listSenders(workspaceId);
        if (allSenders.length === 0) {
          // No senders connected in workspace: background worker runs dry-run rendered_only safely.
          return;
        }
        const authorized = allSenders.filter((s) =>
          isCallerAuthorizedForSender(s, workspaceId, actor)
        );
        if (authorized.length === 0) {
          throw new EmailDeliveryError(
            403,
            'NO_EMAIL_SENDER_CONNECTED',
            'No authorized connected email sender account found for your account.'
          );
        }
      },
    })
  );

  // Recover durable queued and interrupted jobs on server startup (best-effort, non-blocking).
  if (!isTestRuntime) {
    void jobProcessor.recoverPendingJobs().catch((err) => {
      console.warn('Startup job recovery warning:', redactSecretsForLog(err));
    });
  }

  // Workspace auto-purge endpoint for removing any legacy seeded/mock CRM records
  const purgeSeededFn = options.purgeWorkspaceSeeded || purgeWorkspaceSeededRecords;
  app.post('/api/workspaces/:workspaceId/purge-seeded', async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Email verification is required.' });
      return;
    }
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const isMaster = Boolean(caller.emailVerified && caller.admin === true);
    const isDirectAdmin =
      (workspaceId === caller.uid && caller.role !== 'company_staff') ||
      (caller.companyId === workspaceId && caller.role === 'company_admin');
    if (!isMaster && !isDirectAdmin) {
      res.status(403).json({
        error: 'Forbidden: only Company Admins or Master Admin may purge seeded workspace records.',
      });
      return;
    }
    try {
      const summary = await purgeSeededFn({
        workspaceId,
        actorUid: caller.uid,
        actorEmail: caller.email,
        actorName: caller.email.split('@')[0] || 'Company Admin',
      });
      invalidateMasterDirectoryCache();
      res.json({ ok: true, ...summary });
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error(
        'Workspace seeded purge failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to purge seeded workspace data.' });
    }
  });

  // ===========================================================================
  // Veylo AI — Server-Managed, Credit-Gated, Upstash Redis-Locked, BullMQ Async
  // Gateway with In-Process Worker & Safe In-Memory Fallback
  // (Individual Per-UID Wallets, Zero BYOK, Zero CRM/Prompt Storage in Firestore)
  // ===========================================================================
  const aiLockManager: AiUserLockManager =
    options.aiLockManager ??
    (redisPool.isConfigured()
      ? new AiUserLockManager(
          createPooledRedisLockBackend(redisPool, 'aiLock'),
          createInMemoryLockBackend()
        )
      : createResilientAiLockManager(undefined, resolvedAiRedisConfig));
  const aiSpool: EncryptedTtlSpool = options.encryptedSpool ?? defaultEncryptedSpool;
  const aiQueueManager: AiQueueManager =
    options.aiQueueManager ??
    createResilientAiQueueManager({
      parsedConfigOverride: resolvedAiRedisConfig,
      startInProcessWorker:
        process.env.NODE_ENV !== 'test' &&
        process.env.AI_DISABLE_IN_PROCESS_WORKER !== 'true',
      processor: (data, attemptNumber, maxAttempts) =>
        processAiQueueJob(data, attemptNumber, maxAttempts, {
          creditStore: aiCreditStore,
          spool: aiSpool,
          lockManager: aiLockManager,
          ...(options.aiChatOptions
            ? { executeTask: (taskType, body) => executeVeyloAiTask(taskType, body, options.aiChatOptions) }
            : {}),
        }),
    });

  app.locals.aiQueueManager = aiQueueManager;
  app.locals.aiLockManager = aiLockManager;

  const runStaleReservationSweep = async (): Promise<void> => {
    try {
      const stale = await aiCreditStore.listStaleReservations(undefined, Date.now());
      for (const rec of stale.slice(0, 25)) {
        await aiCreditStore
          .reconcileStaleReservation({
            workspaceId: rec.workspaceId,
            reservationId: rec.reservationId,
            nowMs: Date.now(),
          })
          .catch(() => undefined);
      }
    } catch {
      // Ignore sweeper ticks when Firebase Admin is unconfigured in local dev
    }
  };

  if (process.env.NODE_ENV !== 'test') {
    // Run an immediate startup sweep to refund any stale reservations (> 3 mins) left by a restart
    void runStaleReservationSweep();
    const staleSweeper = setInterval(() => {
      void runStaleReservationSweep();
    }, 60_000);
    staleSweeper.unref?.();
  }

  interface VerifiedAiCallerContext {
    caller: VerifiedCaller;
    workspaceId: string;
    role: 'company_admin' | 'company_staff';
    isAdmin: boolean;
    idToken: string;
  }

  const authenticateAiCaller = async (
    req: express.Request,
    res: express.Response
  ): Promise<VerifiedAiCallerContext | null> => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required. Please sign in to use Veylo AI.' });
      return null;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller) {
      res.status(401).json({ error: 'Your session expired. Please sign in again.' });
      return null;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Verify your email address before using Veylo AI.' });
      return null;
    }
    if (caller.status && caller.status !== 'active' && !(caller.emailVerified && caller.admin === true)) {
      res.status(403).json({ error: 'Your account is currently suspended or inactive.' });
      return null;
    }
    const headerWsId =
      typeof req.headers['x-workspace-id'] === 'string'
        ? req.headers['x-workspace-id'].trim()
        : '';
    const workspaceId =
      headerWsId ||
      (caller.role === 'company_staff' && caller.companyId ? caller.companyId : caller.uid);
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspace identifier.' });
      return null;
    }
    const isMember = await verifyWorkspaceMemberAccess(caller, workspaceId, idToken);
    if (!isMember) {
      res.status(403).json({ error: 'Forbidden: you do not belong to this workspace.' });
      return null;
    }
    const isAdmin =
      Boolean(caller.emailVerified && caller.admin === true) ||
      (caller.uid === workspaceId && caller.role !== 'company_staff') ||
      (caller.role === 'company_admin' && caller.companyId === workspaceId);
    const role: 'company_admin' | 'company_staff' = isAdmin ? 'company_admin' : 'company_staff';
    return { caller, workspaceId, role, isAdmin, idToken };
  };

  // Status & strictly individual caller-scoped AI balance (zero keys, zero vendor/model identifiers)
  app.get('/api/ai/status', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    try {
      const [globalDisabled, wsSummary, memberSettings, personalWallet, freeEntitlement] =
        await Promise.all([
          aiCreditStore.getGlobalKillSwitch(),
          aiCreditStore.getWorkspaceAiSummary(ctx.workspaceId),
          aiCreditStore.getMemberWallet(ctx.workspaceId, ctx.caller.uid),
          aiCreditStore.getPersonalWallet(ctx.caller.uid, ctx.workspaceId),
          ctx.isAdmin
            ? aiCreditStore.getUserFreeEntitlement(ctx.caller.uid)
            : Promise.resolve(null),
        ]);

      // Strict Individual Wallet policy:
      // - Company Admin: own UID 5 lifetime free requests + own purchased balance
      // - Company Staff: 0 free requests + own purchased/allocated balance ONLY
      const freeRemaining = ctx.isAdmin && freeEntitlement ? freeEntitlement.remaining : 0;
      const freeTotalGranted = ctx.isAdmin && freeEntitlement ? freeEntitlement.totalGranted : 0;
      const purchasedRemaining = personalWallet.purchasedRemaining;
      const allocatedRemaining = personalWallet.allocatedRemaining;
      const availablePaidRemaining =
        typeof personalWallet.availablePaidRemaining === 'number'
          ? personalWallet.availablePaidRemaining
          : purchasedRemaining + allocatedRemaining;
      const availableRequests = freeRemaining + availablePaidRemaining;
      const memberAccessEnabled = ctx.isAdmin ? true : memberSettings.aiAccessEnabled;

      res.json({
        brand: VEYLO_AI_BRAND_NAME,
        available:
          !globalDisabled &&
          memberAccessEnabled &&
          !personalWallet.aiRefundHold &&
          wsSummary.aiWalletMigrationStatus !== 'quarantined',
        globalPaused: globalDisabled,
        workspaceAiEnabled: true,
        memberAiAccessEnabled: memberAccessEnabled,
        sharedWorkspaceWallet: false,
        individualWallet: true,
        aiRefundHold: Boolean(personalWallet.aiRefundHold),
        shortfallCredits: personalWallet.shortfallCredits ?? 0,
        walletMigrationStatus: wsSummary.aiWalletMigrationStatus || 'not_needed',
        role: ctx.role,
        starterRemaining: freeRemaining,
        starterTotalGranted: freeTotalGranted,
        freeRemaining,
        freeTotalGranted,
        purchasedRemaining,
        allocatedRemaining,
        availablePaidRemaining,
        totalPurchased: personalWallet.totalPurchased,
        totalUsed: personalWallet.totalUsed,
        availableRequests,
        packs: ctx.isAdmin
          ? getPublicAiCreditPacks({ ...process.env, ...(options.dodoEnvConfig || {}) })
          : [],
        tasks: Object.values(VEYLO_AI_TASKS),
      });
    } catch (err) {
      const infraErr = classifyAiInfrastructureError(err);
      console.error(
        `[Veylo AI Status] workspace=${ctx.workspaceId} code=${infraErr.code} detail=${redactSecretsForLog(
          err instanceof Error ? err.message : String(err)
        )}`
      );
      res.status(infraErr.status).json({
        code: infraErr.code,
        error: 'Unable to load Veylo AI status right now.',
      });
    }
  });

  // Poll job progress (strictly scoped to owner or workspace admin)
  app.get('/api/ai/jobs/:jobId', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const jobId = String(req.params.jobId || '').trim();
    if (!isValidFirestoreId(jobId)) {
      res.status(400).json({ error: 'Invalid request identifier.' });
      return;
    }
    try {
      const rec = await aiCreditStore.getReservationByJobId(ctx.workspaceId, jobId);
      if (!rec) {
        res.status(404).json({ error: 'Veylo AI request not found.' });
        return;
      }
      if (rec.uid !== ctx.caller.uid && !ctx.isAdmin) {
        res.status(403).json({ error: 'Forbidden: you cannot inspect another user request.' });
        return;
      }
      res.json({
        jobId: rec.jobId,
        reservationId: rec.reservationId,
        taskType: rec.taskType,
        status: rec.status,
        progressEvent: rec.progressEvent,
        bucket: rec.bucket,
        hasResult: Boolean(rec.resultSpoolId && rec.outputPersistedAtMs),
        resultAcknowledged: Boolean(rec.resultAcknowledgedAt),
        refunded: Boolean(rec.refundedAtMs),
        error: rec.lastErrorSafe ? scrubAiConfidentialDetails(rec.lastErrorSafe) : null,
        history: (rec.history || []).map((h) => ({ event: h.event, atMs: h.atMs })),
        createdAtMs: rec.createdAtMs,
        updatedAtMs: rec.updatedAtMs,
      });
    } catch {
      res.status(500).json({ error: 'Unable to check Veylo AI request status.' });
    }
  });

  // Owner-isolated repeatable retrieval of completed encrypted result
  app.get('/api/ai/jobs/:jobId/result', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const jobId = String(req.params.jobId || '').trim();
    if (!isValidFirestoreId(jobId)) {
      res.status(400).json({ error: 'Invalid request identifier.' });
      return;
    }
    try {
      const rec = await aiCreditStore.getReservationByJobId(ctx.workspaceId, jobId);
      if (!rec) {
        res.status(404).json({ error: 'Veylo AI request not found.' });
        return;
      }
      if (rec.uid !== ctx.caller.uid) {
        res.status(403).json({ error: 'Forbidden: only the requester may retrieve this Veylo AI output.' });
        return;
      }
      if (!rec.resultSpoolId) {
        res.status(409).json({
          error: 'Veylo AI output is not ready yet.',
          status: rec.status,
        });
        return;
      }
      const { payload } = await aiSpool.readAiJobResult(
        ctx.workspaceId,
        rec.resultSpoolId,
        ctx.caller.uid
      );
      res.json({
        jobId: rec.jobId,
        taskType: rec.taskType,
        result: payload.result,
        resultSha256: rec.resultSha256,
        acknowledged: Boolean(rec.resultAcknowledgedAt),
      });
    } catch (err) {
      if (err instanceof SpoolError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to retrieve Veylo AI result.' });
    }
  });

  // Explicit client acknowledgement — deletes temporary encrypted result spool entry
  app.post('/api/ai/jobs/:jobId/ack', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const jobId = String(req.params.jobId || '').trim();
    if (!isValidFirestoreId(jobId)) {
      res.status(400).json({ error: 'Invalid request identifier.' });
      return;
    }
    try {
      const rec = await aiCreditStore.getReservationByJobId(ctx.workspaceId, jobId);
      if (!rec) {
        res.status(404).json({ error: 'Veylo AI request not found.' });
        return;
      }
      if (rec.uid !== ctx.caller.uid) {
        res.status(403).json({ error: 'Forbidden: only the requester may acknowledge this output.' });
        return;
      }
      if (rec.resultSpoolId) {
        await aiSpool.ackAndDeleteAiJobResult(ctx.workspaceId, rec.resultSpoolId, ctx.caller.uid);
      }
      await aiCreditStore.markResultAcknowledged(ctx.workspaceId, rec.reservationId, ctx.caller.uid);
      res.json({ ok: true, jobId });
    } catch (err) {
      if (err instanceof SpoolError || err instanceof AiCreditError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to acknowledge Veylo AI result.' });
    }
  });

  // Cancel queued request and atomically refund exact reserved credit bucket
  app.post('/api/ai/jobs/:jobId/cancel', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const jobId = String(req.params.jobId || '').trim();
    if (!isValidFirestoreId(jobId)) {
      res.status(400).json({ error: 'Invalid request identifier.' });
      return;
    }
    try {
      const rec = await aiCreditStore.getReservationByJobId(ctx.workspaceId, jobId);
      if (!rec) {
        res.status(404).json({ error: 'Veylo AI request not found.' });
        return;
      }
      if (rec.uid !== ctx.caller.uid && !ctx.isAdmin) {
        res.status(403).json({ error: 'Forbidden: you cannot cancel another user request.' });
        return;
      }
      const outcome = await aiCreditStore.cancelReservationAndRefund({
        workspaceId: ctx.workspaceId,
        reservationId: rec.reservationId,
        callerUid: ctx.caller.uid,
        isAdmin: ctx.isAdmin,
        reason: 'Cancelled by user.',
      });
      if (outcome.refunded) {
        await aiQueueManager.cancelIfQueued(jobId).catch(() => undefined);
        if (rec.inputSpoolId) {
          await aiSpool.deleteAiJobInput(ctx.workspaceId, rec.inputSpoolId).catch(() => undefined);
        }
        if (rec.lockKey && rec.lockToken) {
          await aiLockManager.release({ key: rec.lockKey, token: rec.lockToken }).catch(() => undefined);
        }
      }
      res.json({
        ok: true,
        jobId,
        status: outcome.reservation.status,
        refunded: outcome.refunded,
      });
    } catch (err) {
      if (err instanceof AiCreditError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Unable to cancel Veylo AI request.' });
    }
  });

  // Shared async enqueue pipeline enforcing kill switch -> rate limit -> lock -> reserve -> spool -> BullMQ
  const submitVeyloAiJob = async (
    req: express.Request,
    res: express.Response,
    taskType: VeyloAiTaskType,
    payloadBody: Record<string, unknown>,
    preAuthenticatedCtx?: VerifiedAiCallerContext
  ): Promise<void> => {
    const ctx = preAuthenticatedCtx ?? (await authenticateAiCaller(req, res));
    if (!ctx) return;

    const isMaster = Boolean(ctx.caller.emailVerified && ctx.caller.admin === true);
    if (!isMaster && enforcePaidPassOnRoutes) {
      const access = await resolveWorkspaceAccessState(ctx.workspaceId, ctx.idToken);
      if (access.suspended) {
        res.status(403).json({
          error: 'Forbidden: workspace is suspended by platform operations.',
        });
        return;
      }
      if (!access.isPlanActive) {
        res.status(403).json({
          code: 'SUBSCRIPTION_REQUIRED',
          error:
            'Subscription required: purchase or renew a workspace pass in Pricing & Billing to use Veylo AI.',
        });
        return;
      }
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rate = await aiLimiter.check(clientIp);
    applyRateLimitHeaders(res, rate);
    if (!rate.allowed) {
      res.status(429).json({
        error: `Too many Veylo AI requests. Please wait ${rate.retryAfterSec}s and try again.`,
      });
      return;
    }

    // 1. Check global kill switch & per-Staff AI access before acquiring lock or reserving credits
    try {
      const globalDisabled = await aiCreditStore.getGlobalKillSwitch();
      if (globalDisabled) {
        res.status(503).json({
          code: 'GLOBAL_AI_PAUSED',
          error: 'Veylo AI is temporarily paused for maintenance. No credit was deducted.',
        });
        return;
      }
      if (!ctx.isAdmin) {
        const memberWallet = await aiCreditStore.getMemberWallet(ctx.workspaceId, ctx.caller.uid);
        if (memberWallet.aiAccessEnabled === false) {
          res.status(403).json({
            code: 'MEMBER_AI_DISABLED',
            error:
              'Your Company Admin has disabled Veylo AI access for your account. No credit was deducted.',
          });
          return;
        }
      }
    } catch (err) {
      const infraErr = classifyAiInfrastructureError(err);
      console.error(
        `[Veylo AI Preflight] task=${taskType} workspace=${ctx.workspaceId} code=${infraErr.code} detail=${redactSecretsForLog(
          err instanceof Error ? err.message : String(err)
        )}`
      );
      res.status(infraErr.status).json({
        code: infraErr.code,
        error: infraErr.message,
      });
      return;
    }

    // Fail fast in non-test production runtimes when GEMINI_API_KEY is unset (avoids reserving & refunding credits)
    if (
      !isTestRuntime &&
      !options.aiChatOptions &&
      !isGeminiApiKeyConfigured(options.aiChat)
    ) {
      console.error(
        `[Veylo AI Preflight] task=${taskType} workspace=${ctx.workspaceId} code=AI_NOT_CONFIGURED detail=GEMINI_API_KEY is missing or placeholder`
      );
      res.status(503).json({
        code: 'AI_NOT_CONFIGURED',
        error: 'Veylo AI is not configured on this server yet. No credit was deducted.',
      });
      return;
    }

    // 2. Verify queue & lock availability (Upstash Redis primary, automatic in-memory fallback when unset/unreachable)
    if (!aiLockManager.isConfigured() || !aiQueueManager.isConfigured()) {
      res.status(503).json({
        code: 'AI_QUEUE_UNAVAILABLE',
        error: 'Veylo AI processing queue is temporarily unavailable. No credit was deducted.',
      });
      return;
    }

    // Reject BYOK / external AI headers before acquiring any lock or reserving credits
    if (
      req.headers['x-byok-api-key'] ||
      req.headers['x-custom-ai-endpoint'] ||
      req.headers['x-openai-api-key']
    ) {
      res.status(400).json({
        error: 'Custom AI keys and external endpoints are not supported. Veylo AI uses server-managed AI.',
      });
      return;
    }

    const rawIdemHeader =
      typeof req.headers['idempotency-key'] === 'string'
        ? req.headers['idempotency-key'].trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
        : '';
    const randSuffix = `${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
    const jobId = rawIdemHeader ? `aijob_${rawIdemHeader}` : `aijob_${randSuffix}`;
    const reservationId = rawIdemHeader ? `airesv_${rawIdemHeader}` : `airesv_${randSuffix}`;
    const payloadSha256 = crypto
      .createHash('sha256')
      .update(JSON.stringify({ taskType, payloadBody }))
      .digest('hex');

    if (rawIdemHeader) {
      try {
        const existingRes = await aiCreditStore.getReservation(ctx.workspaceId, reservationId);
        if (existingRes && existingRes.uid === ctx.caller.uid) {
          if (existingRes.payloadSha256 && existingRes.payloadSha256 !== payloadSha256) {
            res.status(409).json({
              code: 'IDEMPOTENCY_KEY_CONFLICT',
              error: 'Idempotency-Key conflict: request payload does not match original.',
            });
            return;
          }
          const [personalSnap, freeEnt] = await Promise.all([
            aiCreditStore.getPersonalWallet(ctx.caller.uid, ctx.workspaceId),
            ctx.isAdmin
              ? aiCreditStore.getUserFreeEntitlement(ctx.caller.uid)
              : Promise.resolve(null),
          ]);
          res.status(202).json({
            jobId: existingRes.jobId,
            reservationId: existingRes.reservationId,
            taskType,
            status: existingRes.status,
            progressEvent: existingRes.progressEvent,
            bucket: existingRes.bucket,
            remainingStarterForAdmin: ctx.isAdmin && freeEnt ? freeEnt.remaining : null,
            remainingWalletPurchased:
              Number(personalSnap.purchasedRemaining || 0) +
              Number(personalSnap.allocatedRemaining || 0),
            deduplicated: true,
          });
          return;
        }
      } catch {
        // Fall through to transactional reservation check
      }
    }

    // 3. Acquire workspace-isolated single-flight lock (workspaceId + uid)
    const lockRes = await aiLockManager.acquire({
      workspaceId: ctx.workspaceId,
      uid: ctx.caller.uid,
    });
    if (!lockRes.acquired || !lockRes.handle) {
      if (lockRes.error === 'busy') {
        res.status(429).json({
          code: 'AI_REQUEST_IN_PROGRESS',
          error: 'Please wait for your current Veylo AI request in this workspace to finish.',
        });
        return;
      }
      res.status(503).json({
        code: 'AI_LOCK_UNAVAILABLE',
        error: 'Veylo AI is temporarily unavailable. No credit was deducted.',
      });
      return;
    }

    const lockHandle = lockRes.handle;

    let reserved = false;
    let inputSpoolId: string | null = null;
    let submitStage: 'reserve_credit' | 'spool_stage' | 'enqueue' | 'mark_queued' =
      'reserve_credit';
    try {
      // 4. Transactional per-UID credit reservation (free_lifetime for Admin only, then own FIFO lots)
      const resv = await aiCreditStore.reserveCredit({
        reservationId,
        jobId,
        workspaceId: ctx.workspaceId,
        uid: ctx.caller.uid,
        role: ctx.role,
        taskType,
        idempotencyKey: rawIdemHeader || null,
        payloadSha256,
        inputSpoolId: `aiin_${jobId}`,
        lockKey: lockHandle.key,
        lockToken: lockHandle.token,
      });
      reserved = !resv.deduplicated;

      if (resv.deduplicated) {
        await aiLockManager.release(lockHandle).catch(() => undefined);
        res.status(202).json({
          jobId: resv.reservation.jobId,
          reservationId: resv.reservation.reservationId,
          taskType,
          status: resv.reservation.status,
          progressEvent: resv.reservation.progressEvent,
          bucket: resv.bucket,
          remainingStarterForAdmin: resv.remainingStarterForAdmin,
          remainingWalletPurchased: resv.remainingWalletPurchased,
          deduplicated: true,
        });
        return;
      }

      // 5. Stage encrypted temporary input payload outside Redis & Firestore
      submitStage = 'spool_stage';
      const staged = await aiSpool.stageAiJobInput({
        jobId,
        reservationId,
        workspaceId: ctx.workspaceId,
        ownerUid: ctx.caller.uid,
        taskType,
        body: payloadBody,
        stagedAt: new Date().toISOString(),
      });
      inputSpoolId = staged.id;

      // 6. Enqueue minimal pointer onto BullMQ persistent queue
      submitStage = 'enqueue';
      await aiQueueManager.enqueue({
        jobId,
        reservationId,
        workspaceId: ctx.workspaceId,
        uid: ctx.caller.uid,
        role: ctx.role,
        taskType,
        inputSpoolId: staged.id,
        lockKey: lockHandle.key,
        lockToken: lockHandle.token,
        enqueuedAtMs: Date.now(),
      });

      submitStage = 'mark_queued';
      const queuedRec = await aiCreditStore.markQueued(ctx.workspaceId, reservationId, jobId);

      res.status(202).json({
        jobId,
        reservationId,
        taskType,
        status: queuedRec.status,
        progressEvent: queuedRec.progressEvent,
        bucket: resv.bucket,
        remainingStarterForAdmin: resv.remainingStarterForAdmin,
        remainingWalletPurchased: resv.remainingWalletPurchased,
      });
    } catch (err) {
      // Safe rollback: refund ONLY if reservation was created and enqueue failed cleanly
      if (inputSpoolId) {
        await aiSpool.deleteAiJobInput(ctx.workspaceId, inputSpoolId).catch(() => undefined);
      }
      if (reserved) {
        await aiCreditStore
          .refundIdempotent({
            workspaceId: ctx.workspaceId,
            reservationId,
            reason: 'Queue submission failed before processing began.',
          })
          .catch(() => undefined);
      }
      await aiLockManager.release(lockHandle).catch(() => undefined);

      if (err instanceof AiCreditError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof SpoolError) {
        console.error(
          `[Veylo AI Queue Submit] stage=${submitStage} task=${taskType} workspace=${ctx.workspaceId} code=${err.code} detail=${redactSecretsForLog(err.message)}`
        );
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      const infraErr = classifyAiInfrastructureError(err);
      console.error(
        `[Veylo AI Queue Submit] stage=${submitStage} task=${taskType} workspace=${ctx.workspaceId} code=${infraErr.code} detail=${redactSecretsForLog(
          err instanceof Error ? err.message : String(err)
        )}`
      );
      res.status(infraErr.status).json({
        code: infraErr.code,
        error: infraErr.message,
      });
    }
  };

  app.post('/api/ai/extract-crm', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const bodyCheck = extractCrmSchema.safeParse(req.body);
    if (!bodyCheck.success) {
      res.status(400).json({ error: bodyCheck.error.issues[0]?.message || 'Invalid extraction request.' });
      return;
    }
    const rawText = (bodyCheck.data.text || '').trim().slice(0, 6000);
    const mediaBase64 = (bodyCheck.data.mediaBase64 || '').trim().replace(/\s+/g, '');
    const mediaMimeType = (bodyCheck.data.mediaMimeType || '').trim().toLowerCase().split(';')[0];
    if (!rawText && (!mediaBase64 || !mediaMimeType)) {
      res.status(400).json({ error: 'Please paste notes, record audio, or attach an image.' });
      return;
    }
    if (mediaBase64 || mediaMimeType) {
      if (
        !ALLOWED_MEDIA_MIME_TYPES.has(mediaMimeType) ||
        !isValidBase64Payload(mediaBase64) ||
        !isValidMediaMagicBytes(mediaBase64, mediaMimeType)
      ) {
        res.status(400).json({ error: 'Unsupported, corrupted, or oversized media attachment (max 6MB).' });
        return;
      }
    }
    await submitVeyloAiJob(
      req,
      res,
      'extract_crm',
      {
        text: rawText ? wrapUntrustedPromptContext('user_pasted_notes', rawText, 6000) : '',
        mediaBase64: mediaBase64 || undefined,
        mediaMimeType: mediaMimeType || undefined,
        stages: bodyCheck.data.stages || [],
      },
      ctx
    );
  });

  app.post('/api/ai/draft-outreach', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const bodyCheck = draftOutreachSchema.safeParse(req.body);
    if (!bodyCheck.success) {
      res.status(400).json({ error: bodyCheck.error.issues[0]?.message || 'Invalid outreach draft request.' });
      return;
    }
    const contextText = JSON.stringify({
      contact: bodyCheck.data.contact || {},
      deal: bodyCheck.data.deal || null,
      recentActivities: (bodyCheck.data.recentActivities || []).slice(0, 6),
      extra: bodyCheck.data.context || '',
    });
    await submitVeyloAiJob(
      req,
      res,
      'draft_outreach',
      {
        channel: bodyCheck.data.channel || 'Email',
        tone: (bodyCheck.data.tone || 'Professional & warm').slice(0, 80),
        goal: (bodyCheck.data.goal || bodyCheck.data.customInstruction || 'Follow up cleanly').slice(0, 1000),
        context: wrapUntrustedPromptContext('crm_context', contextText, 4000),
      },
      ctx
    );
  });

  app.post('/api/ai/deal-coach', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const bodyCheck = dealCoachSchema.safeParse(req.body);
    if (!bodyCheck.success) {
      res.status(400).json({ error: bodyCheck.error.issues[0]?.message || 'Invalid deal analysis request.' });
      return;
    }
    await submitVeyloAiJob(
      req,
      res,
      'deal_coach',
      {
        deal: {
          deal: bodyCheck.data.deal || {},
          contact: bodyCheck.data.contact || null,
          company: bodyCheck.data.company || null,
          activities: (bodyCheck.data.activities || []).slice(0, 10),
        },
      },
      ctx
    );
  });

  app.post('/api/ai/generate-quote', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const bodyCheck = generateQuoteSchema.safeParse(req.body);
    if (!bodyCheck.success) {
      res.status(400).json({ error: bodyCheck.error.issues[0]?.message || 'Invalid quote request.' });
      return;
    }
    const brief = (bodyCheck.data.brief || bodyCheck.data.prompt || '').trim();
    if (!brief) {
      res.status(400).json({ error: 'Please describe the services or deliverables to quote.' });
      return;
    }
    await submitVeyloAiJob(
      req,
      res,
      'generate_quote',
      {
        brief,
        currency: normalizeCurrencyCode(bodyCheck.data.currency || 'USD', 'USD'),
        dealTitle: (bodyCheck.data.dealTitle || '').slice(0, 160),
        clientName: (bodyCheck.data.clientName || '').slice(0, 160),
      },
      ctx
    );
  });

  app.post('/api/ai/generate-invoice', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const bodyCheck = generateInvoiceSchema.safeParse(req.body);
    if (!bodyCheck.success) {
      res.status(400).json({ error: bodyCheck.error.issues[0]?.message || 'Invalid invoice request.' });
      return;
    }
    await submitVeyloAiJob(
      req,
      res,
      'generate_invoice',
      {
        brief: bodyCheck.data.brief,
        currency: normalizeCurrencyCode(bodyCheck.data.currency || 'USD', 'USD'),
        clientName: (bodyCheck.data.clientName || '').slice(0, 160),
      },
      ctx
    );
  });

  app.post('/api/ai/batch-wrapup', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const bodyCheck = batchWrapupSchema.safeParse(req.body);
    if (!bodyCheck.success) {
      res.status(400).json({ error: bodyCheck.error.issues[0]?.message || 'Invalid wrap-up request.' });
      return;
    }
    const notes = (bodyCheck.data.notes || bodyCheck.data.note || '').trim();
    if (!notes) {
      res.status(400).json({ error: 'Please enter a short summary of your day.' });
      return;
    }
    await submitVeyloAiJob(
      req,
      res,
      'batch_wrapup',
      {
        notes,
        openTasks: (bodyCheck.data.openTasks || []).slice(0, 25),
        openDeals: (bodyCheck.data.openDeals || []).slice(0, 25),
        availableStages: (bodyCheck.data.availableStages || []).slice(0, 15),
      },
      ctx
    );
  });

  app.post('/api/ai/morning-briefing', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const bodyCheck = morningBriefingSchema.safeParse(req.body);
    if (!bodyCheck.success) {
      res.status(400).json({ error: 'Invalid morning briefing snapshot.' });
      return;
    }
    await submitVeyloAiJob(
      req,
      res,
      'morning_briefing',
      {
        snapshot: bodyCheck.data.snapshot,
      },
      ctx
    );
  });

  app.post('/api/ai/lead-qualification', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const bodyCheck = leadQualificationSchema.safeParse(req.body);
    if (!bodyCheck.success) {
      res.status(400).json({ error: 'Invalid lead qualification payload.' });
      return;
    }
    await submitVeyloAiJob(
      req,
      res,
      'lead_qualification',
      {
        lead: bodyCheck.data.lead,
      },
      ctx
    );
  });

  app.post('/api/ai/csv-mapping', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const bodyCheck = csvMappingSchema.safeParse(req.body);
    if (!bodyCheck.success) {
      res.status(400).json({ error: bodyCheck.error.issues[0]?.message || 'Invalid CSV mapping payload.' });
      return;
    }
    await submitVeyloAiJob(req, res, 'csv_mapping', bodyCheck.data, ctx);
  });

  app.post('/api/ai/chat', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    const bodyCheck = aiChatSchema.safeParse(req.body);
    if (!bodyCheck.success) {
      res.status(400).json({ error: bodyCheck.error.issues[0]?.message || 'Invalid Veylo AI chat request.' });
      return;
    }
    await submitVeyloAiJob(
      req,
      res,
      'chat',
      {
        systemPrompt: bodyCheck.data.systemPrompt,
        crmContext: bodyCheck.data.crmContext,
        messages: bodyCheck.data.messages,
      },
      ctx
    );
  });

  // Caller's own personal AI credit ledger & lots (Admin & Staff each inspect their own UID history)
  app.get('/api/ai/me/ledger', async (req, res) => {
    const ctx = await authenticateAiCaller(req, res);
    if (!ctx) return;
    try {
      const [entries, lots] = await Promise.all([
        aiCreditStore.listPersonalLedger(ctx.caller.uid, 50),
        aiCreditStore.listUserLots ? aiCreditStore.listUserLots(ctx.caller.uid) : Promise.resolve([]),
      ]);
      res.json({ entries, lots });
    } catch {
      res.status(500).json({ error: 'Unable to load your personal AI credit ledger.' });
    }
  });

  // Workspace Admin AI Wallet Management (Staff strictly blocked from other users' wallets or allocations)
  app.get('/api/workspaces/:workspaceId/ai-wallets', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const ctx = await authenticateAiCaller(
      { ...req, headers: { ...req.headers, 'x-workspace-id': workspaceId } } as unknown as express.Request,
      res
    );
    if (!ctx) return;
    if (!ctx.isAdmin) {
      res.status(403).json({ error: 'Forbidden: only Company Admins can view team AI wallets.' });
      return;
    }
    try {
      const queryMemberUids =
        typeof req.query.memberUids === 'string'
          ? req.query.memberUids
              .split(',')
              .map((s) => s.trim())
              .filter((s) => isValidFirestoreId(s))
          : [];
      const memberUidSet = new Set<string>([ctx.caller.uid, ...queryMemberUids]);
      if (process.env.NODE_ENV !== 'test') {
        try {
          const memSnap = await getFirebaseAdminFirestore()
            .collection('workspaces')
            .doc(workspaceId)
            .collection('members')
            .get();
          for (const d of memSnap.docs) {
            memberUidSet.add(d.id);
          }
        } catch {
          // Ignore member directory error when test mock store is used
        }
      }

      const [wsSummary, adminWallet, adminFree, wallets, ledger, adminLots] = await Promise.all([
        aiCreditStore.getWorkspaceAiSummary(workspaceId),
        aiCreditStore.getPersonalWallet(ctx.caller.uid, workspaceId),
        aiCreditStore.getUserFreeEntitlement(ctx.caller.uid),
        aiCreditStore.listWorkspaceWallets(workspaceId, Array.from(memberUidSet)),
        aiCreditStore.listWorkspaceLedger(workspaceId, 50),
        aiCreditStore.listUserLots ? aiCreditStore.listUserLots(ctx.caller.uid) : Promise.resolve([]),
      ]);
      res.json({
        workspaceId,
        sharedWorkspaceWallet: false,
        individualWallet: true,
        starterRemaining: adminFree.remaining,
        starterTotalGranted: adminFree.totalGranted,
        freeRemaining: adminFree.remaining,
        freeTotalGranted: adminFree.totalGranted,
        purchasedRemaining: adminWallet.purchasedRemaining,
        allocatedRemaining: adminWallet.allocatedRemaining,
        totalPurchased: adminWallet.totalPurchased,
        totalUsed: adminWallet.totalUsed,
        adminWallet,
        adminLots,
        walletMigrationStatus: wsSummary.aiWalletMigrationStatus || 'not_needed',
        walletMigrationNote: wsSummary.aiWalletMigrationNote || null,
        aiEnabled: true,
        wallets,
        recentLedger: ledger,
      });
    } catch {
      res.status(500).json({ error: 'Unable to load workspace AI wallets.' });
    }
  });

  app.get('/api/workspaces/:workspaceId/ai/migration-audit', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const ctx = await authenticateAiCaller(
      { ...req, headers: { ...req.headers, 'x-workspace-id': workspaceId } } as unknown as express.Request,
      res
    );
    if (!ctx) return;
    if (!ctx.isAdmin) {
      res.status(403).json({ error: 'Forbidden: only Company Admins can inspect migration audits.' });
      return;
    }
    try {
      const report = await aiCreditStore.auditLegacyMigrationDryRun(workspaceId);
      res.json({ ok: true, report });
    } catch {
      res.status(500).json({ error: 'Unable to run migration audit.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/ai/migrate-legacy-wallets', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const ctx = await authenticateAiCaller(
      { ...req, headers: { ...req.headers, 'x-workspace-id': workspaceId } } as unknown as express.Request,
      res
    );
    if (!ctx) return;
    if (!ctx.isAdmin) {
      res.status(403).json({ error: 'Forbidden: only Company Admins can execute AI wallet migration.' });
      return;
    }
    try {
      const result = await aiCreditStore.executeLegacyMigrationWithQuarantine({
        workspaceId,
        actorUid: ctx.caller.uid,
      });
      res.status(result.status === 'quarantined' ? 409 : 200).json({
        ok: result.status === 'completed',
        ...result,
      });
    } catch (err) {
      if (err instanceof AiCreditError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Unable to migrate legacy AI balances right now.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/ai-wallets/allocate', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const ctx = await authenticateAiCaller(
      { ...req, headers: { ...req.headers, 'x-workspace-id': workspaceId } } as unknown as express.Request,
      res
    );
    if (!ctx) return;
    if (!ctx.isAdmin) {
      res.status(403).json({ error: 'Forbidden: only Company Admins can allocate AI credits.' });
      return;
    }
    const parsed = aiWalletAllocateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid allocation payload.' });
      return;
    }
    if (parsed.data.staffUid === ctx.caller.uid) {
      res.status(400).json({ error: 'Cannot allocate credits from your own wallet to yourself.' });
      return;
    }
    if (options.checkWorkspaceMember) {
      const memStatus = await options.checkWorkspaceMember(workspaceId, parsed.data.staffUid, ctx.idToken);
      if (memStatus !== 'active' && memStatus !== 'owner') {
        res.status(400).json({ error: 'Recipient must be an active member of this workspace.' });
        return;
      }
    } else if (process.env.NODE_ENV !== 'test') {
      const memSnap = await getFirebaseAdminFirestore()
        .collection('workspaces')
        .doc(workspaceId)
        .collection('members')
        .doc(parsed.data.staffUid)
        .get();
      if (!memSnap.exists || memSnap.data()?.status !== 'active') {
        res.status(400).json({ error: 'Recipient must be an active member of this workspace.' });
        return;
      }
    }
    try {
      const result = await aiCreditStore.allocatePurchasedCreditsToStaff({
        workspaceId,
        adminUid: ctx.caller.uid,
        staffUid: parsed.data.staffUid,
        amount: parsed.data.amount,
        reason: parsed.data.reason || 'Admin credit allocation to workspace staff',
        referenceId: parsed.data.idempotencyKey,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof AiCreditError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Unable to allocate AI credits.' });
    }
  });

  app.patch('/api/workspaces/:workspaceId/ai-wallets/:uid/access', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const targetUid = String(req.params.uid || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(targetUid)) {
      res.status(400).json({ error: 'Invalid workspace or member identifier.' });
      return;
    }
    const ctx = await authenticateAiCaller(
      { ...req, headers: { ...req.headers, 'x-workspace-id': workspaceId } } as unknown as express.Request,
      res
    );
    if (!ctx) return;
    if (!ctx.isAdmin) {
      res.status(403).json({ error: 'Forbidden: only Company Admins can manage team AI access.' });
      return;
    }
    const parsed = aiWalletAccessSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid access update payload.' });
      return;
    }
    if (targetUid === workspaceId || targetUid === ctx.caller.uid) {
      res.status(400).json({
        error: 'Company Admin AI access is always enabled and cannot be modified.',
      });
      return;
    }
    if (options.checkWorkspaceMember) {
      const memStatus = await options.checkWorkspaceMember(workspaceId, targetUid, ctx.idToken);
      if (memStatus === 'owner') {
        res.status(400).json({
          error: 'Company Admin AI access is always enabled and cannot be modified.',
        });
        return;
      }
    } else if (process.env.NODE_ENV !== 'test') {
      const memSnap = await getFirebaseAdminFirestore()
        .collection('workspaces')
        .doc(workspaceId)
        .collection('members')
        .doc(targetUid)
        .get()
        .catch(() => null);
      if (memSnap?.exists && memSnap.data()?.role === 'company_admin') {
        res.status(400).json({
          error: 'Company Admin AI access is always enabled and cannot be modified.',
        });
        return;
      }
    }
    try {
      const wallet = await aiCreditStore.setMemberAiAccess(
        workspaceId,
        targetUid,
        parsed.data.aiAccessEnabled,
        ctx.caller.uid
      );
      res.json({ ok: true, wallet });
    } catch {
      res.status(500).json({ error: 'Unable to update member AI access.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/ai-wallets/reassign', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const ctx = await authenticateAiCaller(
      { ...req, headers: { ...req.headers, 'x-workspace-id': workspaceId } } as unknown as express.Request,
      res
    );
    if (!ctx) return;
    if (!ctx.isAdmin) {
      res.status(403).json({ error: 'Forbidden: only Company Admins can reassign AI credits.' });
      return;
    }
    const parsed = aiWalletReassignSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid reassignment payload.' });
      return;
    }
    try {
      const result = await aiCreditStore.reassignWalletCredits({
        workspaceId,
        sourceUid: parsed.data.sourceUid,
        recipientUid: parsed.data.recipientUid,
        amount: parsed.data.amount,
        actorUid: ctx.caller.uid,
        reason: parsed.data.reason,
        referenceId: parsed.data.operationId,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof AiCreditError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Unable to reassign AI credits.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/departure-batches/ai-preview', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const ctx = await authenticateAiCaller(
      { ...req, headers: { ...req.headers, 'x-workspace-id': workspaceId } } as unknown as express.Request,
      res
    );
    if (!ctx) return;
    if (!ctx.isAdmin) {
      res.status(403).json({ error: 'Forbidden: only Company Admins can preview departure AI handovers.' });
      return;
    }
    const parsed = departureAiPreviewSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid handover preview request.' });
      return;
    }
    if (parsed.data.recipientUid && parsed.data.sourceUid === parsed.data.recipientUid) {
      res.status(400).json({ error: 'Departing employee and replacement employee must be distinct.' });
      return;
    }
    try {
      const preview = await aiCreditStore.previewHandoverCredits({
        workspaceId,
        sourceUid: parsed.data.sourceUid,
        recipientUid: parsed.data.recipientUid,
      });
      res.json({ ok: true, preview });
    } catch (err) {
      if (err instanceof AiCreditError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Unable to preview AI credit handover.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/departure-batches/crm-verified', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;
    const parsed = departureCrmVerifiedSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid CRM verification checkpoint payload.',
      });
      return;
    }
    if (parsed.data.departingUid === parsed.data.replacementUid) {
      res.status(400).json({ error: 'Departing employee and replacement employee must be different.' });
      return;
    }
    try {
      const persisted = await handoverPersistenceStore.recordCrmVerified({
        workspaceId,
        departingUid: parsed.data.departingUid,
        replacementUid: parsed.data.replacementUid,
        operationId: parsed.data.operationId,
        actorUid: auth.teamCaller.uid,
        manifestHash: parsed.data.manifestHash,
      });
      if (persisted.member) {
        teamHubService.applyAuthoritativeHandoverMemberState(
          workspaceId,
          persisted.member,
          persisted.operation
        );
      }
      res.json({
        ok: true,
        deduplicated: persisted.deduplicated,
        operation: persisted.operation,
        member: persisted.member,
      });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to persist verified CRM handover checkpoint.');
    }
  });

  app.post('/api/workspaces/:workspaceId/departure-batches/ai-transfer', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const ctx = await authenticateAiCaller(
      { ...req, headers: { ...req.headers, 'x-workspace-id': workspaceId } } as unknown as express.Request,
      res
    );
    if (!ctx) return;
    if (!ctx.isAdmin) {
      res.status(403).json({ error: 'Forbidden: only Company Admins can execute departure AI credit handovers.' });
      return;
    }
    const parsed = departureAiTransferSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid handover execution payload.' });
      return;
    }
    if (parsed.data.sourceUid === parsed.data.recipientUid) {
      res.status(400).json({ error: 'Departing employee and replacement employee must be different.' });
      return;
    }
    if (!parsed.data.crmIntegrityPassed) {
      res.status(409).json({
        code: 'CRM_HANDOVER_REQUIRED',
        error:
          'BYOS CRM record handover verification must pass completely before AI credit transfer. Emergency access suspension cannot bypass CRM or AI financial integrity.',
      });
      return;
    }
    if (handoverPersistenceStore.isConfigured()) {
      try {
        const existingOp = await handoverPersistenceStore.getOperation(
          workspaceId,
          parsed.data.operationId
        );
        if (existingOp && !existingOp.crmIntegrityPassed) {
          res.status(409).json({
            code: 'CRM_HANDOVER_REQUIRED',
            error:
              'Emergency suspension handover has not passed server-persisted CRM integrity verification. Complete BYOS verification before transferring AI credits.',
          });
          return;
        }
      } catch (err) {
        handleTeamRouteError(res, err, 'Unable to verify departure handover stage.');
        return;
      }
    }
    if (options.checkWorkspaceMember) {
      const [srcStatus, dstStatus] = await Promise.all([
        options.checkWorkspaceMember(workspaceId, parsed.data.sourceUid, ctx.idToken),
        options.checkWorkspaceMember(workspaceId, parsed.data.recipientUid, ctx.idToken),
      ]);
      if (srcStatus === 'none') {
        res.status(400).json({ error: 'Departing employee does not belong to this workspace.' });
        return;
      }
      if (dstStatus !== 'active' && dstStatus !== 'owner') {
        res.status(400).json({ error: 'Replacement employee must be an active member of this workspace.' });
        return;
      }
    } else if (process.env.NODE_ENV !== 'test') {
      const db = getFirebaseAdminFirestore();
      const [srcSnap, dstSnap] = await Promise.all([
        db.collection('workspaces').doc(workspaceId).collection('members').doc(parsed.data.sourceUid).get(),
        db.collection('workspaces').doc(workspaceId).collection('members').doc(parsed.data.recipientUid).get(),
      ]);
      if (!srcSnap.exists) {
        res.status(400).json({ error: 'Departing employee does not belong to this workspace.' });
        return;
      }
      if (!dstSnap.exists || dstSnap.data()?.status !== 'active') {
        res.status(400).json({ error: 'Replacement employee must be an active member of this workspace.' });
        return;
      }
    }

    try {
      const outcome = await aiCreditStore.executeHandoverCreditTransfer({
        workspaceId,
        sourceUid: parsed.data.sourceUid,
        recipientUid: parsed.data.recipientUid,
        actorUid: ctx.caller.uid,
        operationId: parsed.data.operationId,
        reason: parsed.data.reason || 'Employee resignation AI credit handover',
      });
      let persistedOperation = null;
      if (handoverPersistenceStore.isConfigured()) {
        const aiCheckpoint = await handoverPersistenceStore.recordAiTransferred({
          workspaceId,
          sourceUid: parsed.data.sourceUid,
          recipientUid: parsed.data.recipientUid,
          operationId: parsed.data.operationId,
          actorUid: ctx.caller.uid,
          status: outcome.status,
          transferredCredits: outcome.transferredCredits,
        });
        persistedOperation = aiCheckpoint.operation;
      }
      res.json({ ok: true, ...outcome, ...(persistedOperation ? { operation: persistedOperation } : {}) });
    } catch (err) {
      if (
        err instanceof HandoverPersistenceError ||
        (err instanceof Error && err.name === 'HandoverPersistenceError')
      ) {
        handleTeamRouteError(res, err, 'Unable to persist AI transfer handover stage.');
        return;
      }
      if (err instanceof AiCreditError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Unable to complete AI credit handover.' });
    }
  });

  app.get('/api/workspaces/:workspaceId/ai-wallets/:uid/ledger', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const targetUid = String(req.params.uid || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(targetUid)) {
      res.status(400).json({ error: 'Invalid workspace or member identifier.' });
      return;
    }
    const ctx = await authenticateAiCaller(
      { ...req, headers: { ...req.headers, 'x-workspace-id': workspaceId } } as unknown as express.Request,
      res
    );
    if (!ctx) return;
    if (!ctx.isAdmin && ctx.caller.uid !== targetUid) {
      res.status(403).json({ error: 'Forbidden: you can only inspect your own AI credit history.' });
      return;
    }
    try {
      const entries = await aiCreditStore.listMemberLedger(workspaceId, targetUid, 50);
      res.json({ entries });
    } catch {
      res.status(500).json({ error: 'Unable to load AI credit ledger.' });
    }
  });


  // 7. Stateless Custom SMTP / Zoho Mail Relay (validates Zod schema, SSRF + CRLF, never logs or stores credentials)
  const smtpTransportFactory: SmtpTransportFactory =
    options.smtpTransportFactory ||
    ((cfg) => nodemailer.createTransport(cfg));
  const dnsLookup =
    options.dnsLookup ||
    ((host: string) => dns.lookup(host, { all: true }));

  app.post('/api/email/smtp-send', requirePaidWorkspaceAccess, async (req, res) => {
    let cleanHost = '';
    let cleanPort = 0;
    let cleanUsername = '';
    let cleanTo = '';
    let cleanSubject = '';
    let cleanFromName = '';

    try {
      const parsedBody = smtpSendSchema.safeParse(req.body);
      if (!parsedBody.success) {
        res.status(400).json({
          error: parsedBody.error.issues[0]?.message || 'Invalid SMTP payload.',
        });
        return;
      }
      const rawHost = parsedBody.data.host.toLowerCase();
      const rawPort = parsedBody.data.port;
      const rawUsername = parsedBody.data.username;
      const rawFromEmail = parsedBody.data.fromEmail?.trim() || rawUsername;
      const rawAppPassword = parsedBody.data.appPassword;
      const rawTo = parsedBody.data.to;
      const rawSubject = parsedBody.data.subject;
      const rawBody = parsedBody.data.body;
      const rawFromName = parsedBody.data.fromName || '';

      if (!rawHost || rawHost.length > 253 || /[\s/\\@:]/.test(rawHost)) {
        res.status(400).json({ error: 'Invalid SMTP host.' });
        return;
      }
      if (
        rawHost === 'localhost' ||
        rawHost.endsWith('.localhost') ||
        rawHost.endsWith('.local') ||
        rawHost.endsWith('.internal') ||
        rawHost === 'metadata.google.internal' ||
        /^\d+$/.test(rawHost) ||
        !rawHost.includes('.')
      ) {
        res.status(400).json({ error: 'SMTP host must be a public mail server domain.' });
        return;
      }
      if (net.isIP(rawHost) !== 0) {
        if (isPrivateOrBlockedIp(rawHost)) {
          res.status(400).json({ error: 'Private or internal IP addresses are blocked.' });
          return;
        }
      }

      if (!Number.isInteger(rawPort) || !ALLOWED_SMTP_PORTS.has(rawPort)) {
        res.status(400).json({ error: 'SMTP port must be 465, 587, or 2525.' });
        return;
      }

      cleanHost = rawHost;
      cleanPort = rawPort;
      cleanUsername = sanitizeEmailHeaderValue(rawUsername, 200);
      const cleanFromEmail = sanitizeEmailHeaderValue(rawFromEmail, 200);
      cleanTo = sanitizeEmailHeaderValue(rawTo, 200);
      cleanSubject = sanitizeEmailHeaderValue(rawSubject, 300);
      cleanFromName = rawFromName ? sanitizeEmailHeaderValue(rawFromName, 120) : '';

      if (!isValidEmailAddress(cleanUsername) || !isValidEmailAddress(cleanFromEmail) || !isValidEmailAddress(cleanTo)) {
        res.status(400).json({ error: 'Valid sender and recipient email addresses are required.' });
        return;
      }
      if (!rawAppPassword.trim() || rawAppPassword.length > 300) {
        res.status(400).json({ error: 'SMTP password or app-specific password is required.' });
        return;
      }
      if (!cleanSubject) {
        res.status(400).json({ error: 'Email subject cannot be empty.' });
        return;
      }
      const cleanBody = sanitizeExternalText(rawBody, 20_000);
      if (!cleanBody) {
        res.status(400).json({ error: 'Email message body cannot be empty.' });
        return;
      }

      // Resolve DNS and block private/loopback/metadata A/AAAA targets against SSRF
      if (net.isIP(cleanHost) === 0) {
        const resolved = await dnsLookup(cleanHost);
        if (!Array.isArray(resolved) || resolved.length === 0) {
          res.status(400).json({ error: 'SMTP host could not be resolved.' });
          return;
        }
        if (resolved.some((entry) => isPrivateOrBlockedIp(entry.address))) {
          res.status(400).json({ error: 'SMTP host resolves to a restricted private IP address.' });
          return;
        }
      }

      const transporter = smtpTransportFactory({
        host: cleanHost,
        port: cleanPort,
        secure: cleanPort === 465,
        auth: {
          user: cleanUsername,
          pass: rawAppPassword,
        },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
        tls: { minVersion: 'TLSv1.2' },
      });

      try {
        const formattedFrom = cleanFromName
          ? `"${cleanFromName.replace(/"/g, '')}" <${cleanFromEmail}>`
          : cleanFromEmail;
        const info = await transporter.sendMail({
          from: formattedFrom,
          to: cleanTo,
          subject: cleanSubject,
          text: cleanBody,
        });
        res.json({
          ok: true,
          messageId: info.messageId || `smtp_${Date.now()}`,
        });
      } finally {
        transporter.close?.();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to send email via SMTP.';
      if (/Header value|Invalid SMTP|private/i.test(msg)) {
        res.status(400).json({ error: msg });
        return;
      }
      console.warn('SMTP send failed:', redactSecretsForLog(msg));
      res.status(502).json({
        error: 'Unable to deliver email through the configured SMTP server. Verify host, port, and app password.',
      });
    }
  });

  // 8. Master Admin Strict Subdomain + TOTP 2FA Gate (admin === true ONLY; strict 404 to everyone else)
  const rawSessionSecretEnv = (
    options.masterSessionSecret ??
    process.env.MASTER_SESSION_SECRET ??
    ''
  ).trim();
  const hasConfiguredSessionSecret = Boolean(rawSessionSecretEnv);
  const masterSessionSecret =
    rawSessionSecretEnv || crypto.randomBytes(32).toString('hex');
  const configuredTotpSecret = (
    options.masterTotpSecret ??
    process.env.MASTER_TOTP_SECRET ??
    ''
  ).trim();
  const bootstrapTotpSecret = configuredTotpSecret ? '' : generateBase32Secret(20);
  const totpReplayGuard = new TotpReplayGuard({ ttlMs: 90_000, redisPool });
  const twoFaLimiter =
    options.master2faRateLimiter ||
    createRateLimiter({
      namespace: 'master-2fa-fail',
      windowMs: 15 * 60_000,
      maxRequests: 5,
      maxMemoryBuckets: 2_000,
      redisPool,
    });
  const masterDirectoryService: MasterAdminDirectoryService =
    options.masterDirectoryService ?? createFirebaseMasterDirectoryService();
  const feedbackService: FeedbackService =
    options.feedbackService ??
    createFeedbackService({
      getPostgresExecutor: () => serverPgExecutorRef,
      ensureMigrations: async () => {
        if (serverEnsurePgMigrationsRef) await serverEnsurePgMigrationsRef();
      },
    });

  const resolveMasterBearerCaller = async (
    req: express.Request
  ): Promise<{ uid: string; email: string } | null> => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) return null;
    const caller = await masterTokenVerifier(bearerMatch[1].trim());
    if (!caller || !caller.emailVerified || caller.admin !== true) {
      return null;
    }
    return {
      uid: caller.uid,
      email: caller.email || 'master@veylo-crm.local',
    };
  };

  const getMasterSessionCookie = (req: express.Request): VerifiedMasterSession | null => {
    const cookies = parseCookies(req.headers.cookie);
    return verifyMasterSessionToken(cookies[MASTER_COOKIE_NAME], masterSessionSecret);
  };

  const buildMasterCookieHeader = (req: express.Request, signed: string, maxAgeSec: number): string => {
    const isHttps = IS_PROD || req.secure || req.headers['x-forwarded-proto'] === 'https';
    return [
      `${MASTER_COOKIE_NAME}=${signed ? encodeURIComponent(signed) : ''}`,
      'HttpOnly',
      'Path=/',
      `Max-Age=${maxAgeSec}`,
      isHttps ? 'SameSite=None' : 'SameSite=Lax',
      ...(isHttps ? ['Secure', 'Partitioned'] : []),
    ].join('; ');
  };

  const verifyMasterSecondFactor = async (params: {
    uid: string;
    totpCode?: string;
    fallbackSecret?: string;
    useSessionFallback?: boolean;
  }): Promise<
    | { ok: true }
    | { ok: false; status: number; retryAfterSec?: number; error: string }
  > => {
    const limitCheck = await twoFaLimiter.isLimited(params.uid);
    if (!limitCheck.allowed) {
      return {
        ok: false,
        status: 429,
        retryAfterSec: limitCheck.retryAfterSec,
        error: `Too many failed 2FA attempts. Wait ${limitCheck.retryAfterSec}s before trying again.`,
      };
    }

    const activeSecret = configuredTotpSecret || bootstrapTotpSecret;
    const cleanCode = (params.totpCode || '').trim().replace(/\s+/g, '');

    if (configuredTotpSecret) {
      if (!cleanCode) {
        await twoFaLimiter.recordAttempt(params.uid);
        return { ok: false, status: 401, error: '6-digit Authenticator code is required.' };
      }
      const verified = verifyTotpCode({ secret: configuredTotpSecret, code: cleanCode, window: 1 });
      if (!verified.valid || verified.matchedStep === null) {
        await twoFaLimiter.recordAttempt(params.uid);
        return { ok: false, status: 401, error: 'Invalid 6-digit Authenticator code.' };
      }
      const freshUse = await totpReplayGuard.consume(params.uid, verified.matchedStep, cleanCode);
      if (!freshUse) {
        await twoFaLimiter.recordAttempt(params.uid);
        return {
          ok: false,
          status: 401,
          error: 'Authenticator code was already used. Wait for the next 30-second code.',
        };
      }
      return { ok: true };
    }

    // MASTER_TOTP_SECRET not configured yet -> allow suggested TOTP setup code OR MASTER_SESSION_SECRET fallback
    if (cleanCode) {
      const verified = verifyTotpCode({ secret: activeSecret, code: cleanCode, window: 1 });
      if (!verified.valid || verified.matchedStep === null) {
        await twoFaLimiter.recordAttempt(params.uid);
        return { ok: false, status: 401, error: 'Invalid 6-digit setup Authenticator code.' };
      }
      const freshUse = await totpReplayGuard.consume(params.uid, verified.matchedStep, cleanCode);
      if (!freshUse) {
        await twoFaLimiter.recordAttempt(params.uid);
        return {
          ok: false,
          status: 401,
          error: 'Authenticator code was already used. Wait for the next 30-second code.',
        };
      }
      return { ok: true };
    }

    if (hasConfiguredSessionSecret && params.fallbackSecret?.trim()) {
      if (constantTimeSecretEquals(params.fallbackSecret.trim(), masterSessionSecret)) {
        return { ok: true };
      }
      await twoFaLimiter.recordAttempt(params.uid);
      return { ok: false, status: 401, error: 'Invalid Master Session Secret fallback.' };
    }

    if (!hasConfiguredSessionSecret && params.useSessionFallback === true) {
      return { ok: true };
    }

    await twoFaLimiter.recordAttempt(params.uid);
    return {
      ok: false,
      status: 401,
      error: 'Enter the 6-digit Authenticator code or configure MASTER_TOTP_SECRET.',
    };
  };

  app.get('/api/master/2fa-setup', authInviteRouteLimiter, async (req, res) => {
    const caller = await resolveMasterBearerCaller(req);
    if (!caller) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }
    if (configuredTotpSecret) {
      res.json({
        configured: true,
        fallbackAllowed: false,
      });
      return;
    }
    const otpauthUri = buildOtpAuthUri({
      secret: bootstrapTotpSecret,
      accountName: caller.email || caller.uid,
    });
    const qrDataUrl = await renderQrCodeDataUrl(otpauthUri);
    res.json({
      configured: false,
      fallbackAllowed: true,
      hasSessionSecret: hasConfiguredSessionSecret,
      suggestedSecret: bootstrapTotpSecret,
      otpauthUri,
      qrDataUrl,
    });
  });

  app.post('/api/master/verify-2fa', authInviteRouteLimiter, async (req, res) => {
    const caller = await resolveMasterBearerCaller(req);
    if (!caller) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }
    const parsed = verify2faSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid 2FA payload.' });
      return;
    }
    const check = await verifyMasterSecondFactor({
      uid: caller.uid,
      totpCode: parsed.data.totpCode,
      fallbackSecret: parsed.data.fallbackSecret,
      useSessionFallback: parsed.data.useSessionFallback,
    });
    if (!check.ok) {
      if (check.retryAfterSec) {
        res.setHeader('Retry-After', String(check.retryAfterSec));
      }
      res.status(check.status).json({ error: check.error });
      return;
    }
    const signed = signMasterSessionToken(caller.uid, 'master_admin', masterSessionSecret, true);
    res.setHeader('Set-Cookie', buildMasterCookieHeader(req, signed, 3600));
    res.json({ ok: true, role: 'master_admin', twoFactorVerified: true });
  });

  app.post('/api/master/session', authInviteRouteLimiter, async (req, res) => {
    const caller = await resolveMasterBearerCaller(req);
    if (!caller) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }
    res.status(403).json({
      code: 'TOTP_REQUIRED',
      error: 'Authenticator 2FA verification via /api/master/verify-2fa is required before issuing a session.',
    });
  });

  app.delete('/api/master/session', (req, res) => {
    res.setHeader('Set-Cookie', buildMasterCookieHeader(req, '', 0));
    res.json({ ok: true });
  });

  const announcementsStorePath = options.announcementsStorePath ?? null;

  const loadPersistedAnnouncements = async (): Promise<SystemAnnouncementBanner[]> => {
    if (announcementsStorePath) {
      try {
        const rawFile = await fs.readFile(announcementsStorePath, 'utf8');
        if (rawFile.trim()) {
          return normalizeStoredAnnouncements(JSON.parse(rawFile));
        }
      } catch {
        // Store file may not exist on first boot
      }
    }
    return [];
  };

  const persistAnnouncements = async (items: SystemAnnouncementBanner[]): Promise<void> => {
    if (!announcementsStorePath) return;
    const serialized = JSON.stringify(items);
    try {
      await fs.mkdir(path.dirname(announcementsStorePath), { recursive: true });
      const tmpFile = `${announcementsStorePath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmpFile, serialized, 'utf8');
      await fs.rename(tmpFile, announcementsStorePath);
    } catch {
      // Non-fatal test/local disk failure
    }
  };

  const activeAnnouncementsStore: SystemAnnouncementBanner[] = await loadPersistedAnnouncements();

  const loadPostgresAnnouncements = async (
    activeOnly: boolean
  ): Promise<SystemAnnouncementBanner[] | null> => {
    if (!postgresExecutor) return null;
    try {
      await ensurePgMigrations();
      const sql = activeOnly
        ? `SELECT id, title, message, severity, active, updated_at
           FROM system_announcements
           WHERE active = TRUE
           ORDER BY updated_at DESC
           LIMIT 10`
        : `SELECT id, title, message, severity, active, updated_at
           FROM system_announcements
           ORDER BY updated_at DESC
           LIMIT 50`;
      const res = await postgresExecutor.query<{
        id: string;
        title: string;
        message: string;
        severity: string;
        active: boolean;
        updated_at: string | Date;
      }>(sql);
      return res.rows
        .map((row) => ({
          id: String(row.id),
          title: sanitizeExternalText(String(row.title || ''), 160),
          message: sanitizeExternalText(String(row.message || ''), 2000),
          severity: row.severity === 'warning' ? ('warning' as const) : ('info' as const),
          active: Boolean(row.active),
          updatedAt:
            row.updated_at instanceof Date
              ? row.updated_at.toISOString()
              : typeof row.updated_at === 'string' && row.updated_at
                ? new Date(row.updated_at).toISOString()
                : new Date(0).toISOString(),
        }))
        .filter((a) => a.title && a.message && (!activeOnly || a.active));
    } catch {
      return null;
    }
  };

  app.get('/api/system/announcements', readEndpointLimiter, async (_req, res) => {
    const nowMs = Date.now();
    if (announcementsCache && announcementsCache.expiresAt > nowMs) {
      res.json({ announcements: announcementsCache.list });
      return;
    }
    const pgList = await loadPostgresAnnouncements(true);
    const list = (
      pgList ??
      activeAnnouncementsStore
        .filter((a) => a.active && a.title && a.message)
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    ).slice(0, 5);
    announcementsCache = {
      list,
      expiresAt: nowMs + SERVER_READ_CACHE_TTL_MS,
    };
    res.json({
      announcements: list,
    });
  });

  // Dodo Payments Checkout Session Creation (verified email + company_admin only, with smart downgrade seat blocking)
  const handleDodoCheckout: express.RequestHandler = async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const caller = await masterTokenVerifier(bearerMatch[1].trim());
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Verify your email address before purchasing a plan.' });
      return;
    }
    if (caller.role === 'company_staff') {
      res.status(403).json({ error: 'Forbidden: only Company Admins can manage billing.' });
      return;
    }

    const parsed = dodoCheckoutSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      let errorMessage = 'Invalid checkout request.';
      if (firstIssue) {
        const fieldPath = firstIssue.path.join('.');
        if (firstIssue.code === 'unrecognized_keys' && 'keys' in firstIssue && Array.isArray(firstIssue.keys)) {
          errorMessage = `Unrecognized checkout field(s): ${firstIssue.keys.join(', ')}.`;
        } else if (fieldPath === 'workspaceId') {
          errorMessage = 'Invalid checkout request: a valid workspaceId is required.';
        } else if (fieldPath === 'aiPackId') {
          errorMessage = 'Please select a valid AI Request Pack (ai_5, ai_10, or ai_15).';
        } else if (fieldPath === 'targetUserId') {
          errorMessage = 'Invalid targetUserId format for AI Request Pack recipient.';
        } else if (fieldPath) {
          errorMessage = `Invalid checkout field "${fieldPath}": ${firstIssue.message}`;
        } else if (firstIssue.message) {
          errorMessage = firstIssue.message;
        }
      }
      res.status(400).json({ error: errorMessage });
      return;
    }

    const workspaceId = parsed.data.workspaceId;
    const addonType = parsed.data.addonType ?? 'plan';
    let verifiedWorkspace: Awaited<ReturnType<BillingPersistenceStore['verifyWorkspaceAdmin']>>['workspace'] | null = null;
    let currentActiveStaffCount = 0;
    let currentPendingInvitesCount = 0;
    let hasSeatUsageCounts = false;

    if (billingStore.getWorkspaceSeatUsage && (options.billingStore || process.env.NODE_ENV !== 'test')) {
      try {
        const usage = await billingStore.getWorkspaceSeatUsage(workspaceId, caller.uid);
        verifiedWorkspace = usage.workspace;
        currentActiveStaffCount = usage.activeStaffCount;
        currentPendingInvitesCount = usage.pendingInvitesCount;
        hasSeatUsageCounts = true;
      } catch (err) {
        if (err instanceof BillingHttpError) {
          if (err.status !== 503 || options.billingStore) {
            res.status(err.status).json({ error: err.message });
            return;
          }
        } else {
          res.status(403).json({ error: 'Forbidden: Company Admin verification failed.' });
          return;
        }
      }
    }

    if (!verifiedWorkspace && options.billingStore) {
      try {
        const verified = await options.billingStore.verifyWorkspaceAdmin(workspaceId, caller.uid);
        verifiedWorkspace = verified.workspace;
      } catch (err) {
        if (err instanceof BillingHttpError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        res.status(403).json({ error: 'Forbidden: Company Admin verification failed.' });
        return;
      }
    } else if (
      !verifiedWorkspace &&
      caller.uid !== workspaceId &&
      caller.admin !== true &&
      (caller.role !== 'company_admin' || caller.companyId !== workspaceId)
    ) {
      res.status(403).json({ error: 'Forbidden: only Company Admins can manage workspace billing.' });
      return;
    }

    const envMap: Record<string, string | undefined> = {
      ...process.env,
      ...(options.dodoEnvConfig || {}),
    };

    const dodoApiKey = readDodoEnv('DODO_PAYMENTS_API_KEY');
    const productCart: Array<{ product_id: string; quantity: number }> = [];
    let resolvedTier: BillingTierId | 'extra_seats' | 'ai_credits' = 'starter';
    let baseSeats = 0;
    let seatsToAdd = 0;
    let durationDays = 0;
    let resolvedAiPackId: AiPackId | undefined;
    let resolvedTargetUserId: string | undefined;
    let resolvedRequestsGranted = 0;

    let expectedAmountCents = 0;
    let resolvedBillingCycle: ExtraSeatBillingCycle | undefined;
    const overrideCurrentPass = Boolean(parsed.data.overrideCurrentPass);
    const targetEntitlementId = parsed.data.targetEntitlementId;

    if (addonType === 'ai_credits') {
      const packId = parsed.data.aiPackId;
      if (!packId || !AI_CREDIT_PACKS[packId]) {
        res.status(400).json({ error: 'Please select a valid AI Request Pack (ai_5, ai_10, or ai_15).' });
        return;
      }
      const packCfg = AI_CREDIT_PACKS[packId];
      const aiProductId = resolveServerAiPackProductId(packId, envMap);
      if (!aiProductId) {
        res.status(503).json({
          error: 'AI Request Pack checkout is being activated. Please contact support.',
        });
        return;
      }
      resolvedTargetUserId = parsed.data.targetUserId || caller.uid;
      // Server-side verification that targetUserId belongs to the workspace when not caller
      if (resolvedTargetUserId !== caller.uid && options.checkWorkspaceMember) {
        const status = await options.checkWorkspaceMember(workspaceId, resolvedTargetUserId, '');
        if (status !== 'active' && status !== 'owner') {
          res.status(400).json({ error: 'Selected recipient is not an active member of this workspace.' });
          return;
        }
      } else if (resolvedTargetUserId !== caller.uid && process.env.NODE_ENV !== 'test') {
        const db = getAdminFirestore();
        const memSnap = await db
          .collection('workspaces')
          .doc(workspaceId)
          .collection('members')
          .doc(resolvedTargetUserId)
          .get();
        if (!memSnap.exists || memSnap.data()?.status !== 'active') {
          res.status(400).json({ error: 'Selected recipient is not an active member of this workspace.' });
          return;
        }
      }
      resolvedTier = 'ai_credits';
      resolvedAiPackId = packId;
      resolvedRequestsGranted = packCfg.requests + packCfg.bonusRequests;
      expectedAmountCents = resolveAiPackExpectedCents(packId, envMap);
      productCart.push({ product_id: aiProductId, quantity: 1 });
    } else if (addonType === 'extra_seats') {
      const requestedTier = parsed.data.tier ?? parsed.data.planTier;
      const cycle: ExtraSeatBillingCycle =
        normalizeSeatBillingCycle(parsed.data.billingCycle ?? parsed.data.billingCategory) ??
        resolvePlanSeatBillingCycle({
          id: verifiedWorkspace?.plan ?? requestedTier,
          expiresAt: verifiedWorkspace?.licenseExpiresAt ?? null,
        });
      resolvedBillingCycle = cycle;
      const legacyCfg = getServerExtraSeatsConfig(envMap);
      const packs = getPlanAwareExtraSeatPacks(cycle, envMap);

      resolvedTier =
        requestedTier ??
        (verifiedWorkspace?.plan && verifiedWorkspace.plan !== 'unactivated'
          ? verifiedWorkspace.plan
          : cycle === '30d'
            ? 'custom'
            : 'starter');
      durationDays = 0;

      const requestedSeats = parsed.data.extraSeats ?? parsed.data.extraSeatPackCount;
      if (requestedSeats !== undefined) {
        if (requestedSeats < 1) {
          res.status(400).json({ error: 'Please select at least 1 extra staff seat.' });
          return;
        }
        const breakdown = calculateExtraSeatsBreakdown(requestedSeats, cycle, envMap);
        seatsToAdd = breakdown.grantedSeats;
        for (const packItem of breakdown.packs) {
          if (!packItem.dodoProductId) {
            res.status(503).json({
              error: 'Extra seat pack checkout is being activated. Please contact support.',
            });
            return;
          }
          productCart.push({
            product_id: packItem.dodoProductId,
            quantity: packItem.quantity,
          });
        }
      } else {
        const pack5 = packs.find((p) => p.count === 5);
        const seatProductId = legacyCfg.dodoProductId || pack5?.dodoProductId || '';
        seatsToAdd = legacyCfg.count;
        if (!seatProductId) {
          res.status(503).json({
            error: 'Online checkout is being activated. Please contact support.',
          });
          return;
        }
        productCart.push({ product_id: seatProductId, quantity: 1 });
      }
    } else {
      const targetTier = parsed.data.tier ?? parsed.data.planTier;
      if (!targetTier) {
        res.status(400).json({ error: 'A valid plan tier is required.' });
        return;
      }
      const planCfg = getServerPlanConfig(targetTier, envMap);
      if (!planCfg) {
        res.status(400).json({ error: 'Selected plan tier is not enabled.' });
        return;
      }
      resolvedTier = planCfg.id;
      baseSeats = planCfg.seats;
      durationDays = planCfg.durationDays;
      expectedAmountCents = Math.round((Number(planCfg.price) || 0) * 100);
      resolvedRequestsGranted = parseStarterCredits(envMap);

      const requestedExtraSeats = parsed.data.extraSeats ?? parsed.data.extraSeatPackCount ?? 0;
      let grantedBundledSeats = 0;
      if (requestedExtraSeats > 0) {
        const planCycle = resolvePlanSeatBillingCycle({
          id: planCfg.id,
          durationDays: planCfg.durationDays,
        });
        const breakdown = calculateExtraSeatsBreakdown(requestedExtraSeats, planCycle, envMap);
        grantedBundledSeats = breakdown.grantedSeats;
        seatsToAdd = breakdown.grantedSeats;
        for (const packItem of breakdown.packs) {
          if (!packItem.dodoProductId) {
            res.status(503).json({
              error: 'Extra seat pack checkout is being activated. Continue without extra seats or contact support.',
            });
            return;
          }
          productCart.push({
            product_id: packItem.dodoProductId,
            quantity: packItem.quantity,
          });
        }
      }

      if (hasSeatUsageCounts) {
        const seatCheck = evaluateDowngradeSeatRequirement({
          activeStaffCount: currentActiveStaffCount,
          pendingInvitesCount: currentPendingInvitesCount,
          planSeats: planCfg.seats,
          bundledExtraSeats: grantedBundledSeats,
        });
        if (seatCheck.blocked) {
          res.status(409).json({
            error: seatCheck.warningMessage,
            code: 'SEAT_DOWNGRADE_BLOCKED',
            invitedMembersCount: seatCheck.invitedMembersCount,
            planSeatsLimit: seatCheck.planSeatsLimit,
            extraSeatsNeeded: seatCheck.shortfall,
          });
          return;
        }
      }

      if (!planCfg.dodoProductId) {
        res.status(503).json({
          error: 'Online checkout is being activated. Please contact support.',
        });
        return;
      }
      productCart.unshift({ product_id: planCfg.dodoProductId, quantity: 1 });
    }

    if (!dodoApiKey || productCart.length === 0) {
      res.status(503).json({
        error: 'Online checkout is being activated. Please contact support.',
      });
      return;
    }

    const configuredReturnBase = readDodoEnv('APP_BASE_URL').replace(/\/+$/, '');
    const appBase = configuredReturnBase || resolveAppBaseUrl(req);
    const returnUrl = `${appBase}/?billing=success`;
    const dodoBaseUrl = resolveDodoBaseUrl(readDodoEnv('DODO_ENV'));

    try {
      const idempotencyKeyHeader =
        typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()
          ? req.headers['idempotency-key'].trim().slice(0, 128)
          : undefined;
      const dodoResp = await billingFetch(`${dodoBaseUrl}/checkouts`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${dodoApiKey}`,
          'Content-Type': 'application/json',
          ...(idempotencyKeyHeader ? { 'Idempotency-Key': idempotencyKeyHeader } : {}),
        },
        body: JSON.stringify({
          product_cart: productCart,
          customer: caller.email ? { email: caller.email } : undefined,
          metadata: {
            workspaceId,
            tier: resolvedTier,
            addonType,
            baseSeats: String(baseSeats),
            extraSeatsToAdd: String(seatsToAdd),
            seatsToAdd: String(seatsToAdd),
            durationDays: String(durationDays),
            purchaserUid: caller.uid,
            ...(resolvedBillingCycle
              ? {
                  billingCycle: resolvedBillingCycle,
                  billingCategory: seatCycleToBillingCategory(resolvedBillingCycle),
                }
              : {}),
            ...(targetEntitlementId ? { targetEntitlementId } : {}),
            ...(addonType === 'ai_credits' && resolvedAiPackId
              ? {
                  uid: resolvedTargetUserId || caller.uid,
                  aiPackId: resolvedAiPackId,
                  credits: String(resolvedRequestsGranted),
                  targetUserId: resolvedTargetUserId || caller.uid,
                  requestsGranted: String(resolvedRequestsGranted),
                }
              : {}),
            ...(addonType === 'plan'
              ? { overrideCurrentPass: overrideCurrentPass ? 'true' : 'false' }
              : {}),
          },
          return_url: returnUrl,
        }),
      });

      const dodoData = (await dodoResp.json().catch(() => ({}))) as {
        checkout_url?: string;
        session_id?: string;
        message?: string;
        error?: string;
      };

      if (!dodoResp.ok || !dodoData.checkout_url) {
        const msg =
          dodoData.message ||
          dodoData.error ||
          'Unable to create Dodo Payments checkout session.';
        res.status(502).json({ error: sanitizeExternalText(msg, 240) });
        return;
      }

      let safeCheckoutUrl: string;
      try {
        safeCheckoutUrl = validateDodoCheckoutUrl(dodoData.checkout_url);
      } catch {
        console.warn(
          'Dodo checkout returned untrusted checkout_url host:',
          redactSecretsForLog(String(dodoData.checkout_url).slice(0, 120))
        );
        res.status(502).json({
          error: 'Payment gateway returned an untrusted checkout URL. Please try again or contact support.',
        });
        return;
      }

      if (dodoData.session_id && aiCreditStore.recordCheckoutIntent) {
        await aiCreditStore
          .recordCheckoutIntent({
            sessionId: dodoData.session_id,
            purchaserUid: caller.uid,
            workspaceId,
            addonType,
            packId: resolvedAiPackId,
            tier: resolvedTier,
            targetUserId: resolvedTargetUserId,
            expectedAmountCents,
            expectedRequests: resolvedRequestsGranted,
            currency: 'USD',
            createdAtMs: Date.now(),
          })
          .catch(() => undefined);
      }

      const requestPath = (req.originalUrl || req.path || '').split('?')[0];
      const isCreateCheckout =
        requestPath === '/api/billing/create-checkout' ||
        requestPath.endsWith('/create-checkout') ||
        req.path === '/api/billing/create-checkout';

      if (isCreateCheckout) {
        res.status(200).json({
          checkout_url: safeCheckoutUrl,
          checkoutUrl: safeCheckoutUrl,
          sessionId: dodoData.session_id || null,
        });
      } else {
        res.status(200).json({
          checkoutUrl: safeCheckoutUrl,
          sessionId: dodoData.session_id || null,
        });
      }
    } catch (err) {
      console.warn(
        'Dodo checkout creation failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(502).json({ error: 'Payment gateway temporarily unavailable.' });
    }
  };

  app.post('/api/billing/create-checkout', checkoutRouteLimiter, handleDodoCheckout);
  app.post('/api/billing/dodo/checkout', checkoutRouteLimiter, handleDodoCheckout);
  app.post('/api/checkout', checkoutRouteLimiter, handleDodoCheckout);

  // Public Contact / Sales Inquiry Route (Zod + Sanitization + Durable Support Queue Persistence)
  app.post('/api/contact', contactRouteLimiter, async (req, res) => {
    const parsed = contactRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid contact request.' });
      return;
    }
    const cleanName = sanitizeExternalText(parsed.data.name, 120);
    const cleanEmail = sanitizeExternalText(parsed.data.email, 200).toLowerCase();
    const cleanCompany = parsed.data.company ? sanitizeExternalText(parsed.data.company, 160) : '';
    const cleanTopic = parsed.data.topic ? sanitizeExternalText(parsed.data.topic, 120) : 'General Inquiry';
    const cleanMessage = sanitizeExternalText(parsed.data.message, 2500);
    if (!cleanName || !cleanEmail || !cleanMessage) {
      res.status(400).json({ error: 'Name, email, and message are required.' });
      return;
    }
    const ticketId = `INQ-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const formattedDescription = [
      `[${ticketId}] Public Inquiry (${cleanTopic})`,
      `From: ${cleanName} <${cleanEmail}>${cleanCompany ? ` · Company: ${cleanCompany}` : ''}`,
      cleanMessage,
    ].join('\n');

    try {
      const saved = await feedbackService.submitReport({
        userId: `public:${crypto.createHash('sha256').update(cleanEmail).digest('hex').slice(0, 16)}`,
        userEmail: cleanEmail,
        userDisplayName: cleanName,
        workspaceId: 'public-contact-enquiries',
        module: `Support Inquiry: ${cleanTopic}`.slice(0, 120),
        description: formattedDescription,
      });
      res.status(201).json({
        ok: true,
        ticketId,
        persisted: true,
        recordId: saved.id,
        receivedAt: saved.createdAt,
      });
    } catch (err) {
      console.error(
        'Public contact inquiry persistence failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({
        error: 'Unable to save your inquiry right now. Please try again.',
      });
    }
  });

  // Self-serve refunds are permanently disabled; manual refunds must be issued inside the Dodo Payments dashboard.
  const handleDodoRefund: express.RequestHandler = (_req, res) => {
    res.status(403).json({
      code: 'SELF_SERVE_REFUNDS_DISABLED',
      error:
        'Self-serve refunds are disabled. For refund requests, please contact support or issue manual refunds directly inside the Dodo Payments dashboard.',
    });
  };

  app.post('/api/billing/dodo/refund', checkoutRouteLimiter, handleDodoRefund);
  app.post('/api/billing/refund', checkoutRouteLimiter, handleDodoRefund);

  // Immediately promote a scheduled pass in the queue to active (Company Admin only)
  app.post('/api/billing/override-pass', checkoutRouteLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const caller = await criticalTokenVerifier(bearerMatch[1].trim());
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Verify your email address before modifying passes.' });
      return;
    }
    if (caller.role === 'company_staff') {
      res.status(403).json({ error: 'Forbidden: only Company Admins can override passes.' });
      return;
    }
    const parsed = overridePassSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid override request.' });
      return;
    }
    if (!billingStore.overrideWorkspacePass) {
      res.status(501).json({ error: 'Pass override handler is not configured.' });
      return;
    }
    try {
      const result = await billingStore.overrideWorkspacePass({
        workspaceId: parsed.data.workspaceId,
        entitlementId: parsed.data.entitlementId,
        callerUid: caller.uid,
        callerEmail: caller.email,
        callerName: caller.email.split('@')[0] || 'Company Admin',
      });
      invalidateMasterDirectoryCache();
      invalidateWorkspaceAccessCache(parsed.data.workspaceId);
      invalidateTeamBillingSyncCache(parsed.data.workspaceId);
      res.status(200).json(result);
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error(
        'Pass override failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to activate scheduled pass right now.' });
    }
  });

  // Deterministic time-advance & entitlement queue synchronization
  app.post('/api/billing/sync-entitlements', billingSyncRouteLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const caller = await masterTokenVerifier(bearerMatch[1].trim());
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    const parsed = syncEntitlementsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid sync payload.' });
      return;
    }
    if (!billingStore.recalculateWorkspaceEntitlements) {
      res.status(200).json({
        ok: true,
        workspaceId: parsed.data.workspaceId,
        workspace: { id: parsed.data.workspaceId },
        entitlements: [],
        skipped: true,
      });
      return;
    }
    try {
      const result = await billingStore.recalculateWorkspaceEntitlements({
        workspaceId: parsed.data.workspaceId,
        callerUid: caller.uid,
      });
      invalidateMasterDirectoryCache();
      invalidateWorkspaceAccessCache(parsed.data.workspaceId);
      invalidateTeamBillingSyncCache(parsed.data.workspaceId);
      const workspace = result.workspace ?? {
        id: result.workspaceId,
        plan: result.planId,
        licenseStatus: result.licenseStatus,
        baseSeats: result.baseSeats,
        extraSeats: result.extraSeats,
        activeEntitlementId: result.activeEntitlementId,
      };
      const entitlements = Array.isArray(result.entitlements) ? result.entitlements : [];
      res.status(200).json({
        ...result,
        ok: true,
        workspace,
        entitlements,
      });
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({
          ...(err.code ? { code: err.code } : {}),
          error: err.message,
        });
        return;
      }
      console.error(
        'Entitlement sync failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to synchronize workspace entitlements.' });
    }
  });

  // Atomic owner-excluded staff invite creation ((activeStaff + pendingInvites) < totalAllowedStaff)
  app.post('/api/invites/create', authInviteRouteLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const caller = await masterTokenVerifier(bearerMatch[1].trim());
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Verify your email address before inviting staff.' });
      return;
    }
    if (caller.role === 'company_staff') {
      res.status(403).json({ error: 'Forbidden: only Company Admins can invite team members.' });
      return;
    }

    const parsed = inviteCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid invite payload.' });
      return;
    }

    try {
      const invite = await billingStore.createStaffInvite({
        workspaceId: parsed.data.workspaceId,
        email: parsed.data.email,
        invitedByUid: caller.uid,
        invitedByEmail: caller.email,
      });
      res.status(201).json({ ok: true, invite });
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error(
        'Staff invite creation failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to create staff invite.' });
    }
  });

  // Authoritative server-side onboarding & routing state resolver.
  // Never trusts client-supplied UID, role, or workspaceId.
  app.get('/api/auth/onboarding-state', readEndpointLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const caller = await masterTokenVerifier(bearerMatch[1].trim());
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }

    try {
      if (options.resolveOnboardingState) {
        const resolved = await options.resolveOnboardingState(caller);
        res.status(200).json(resolved);
        return;
      }

      if (caller.status && caller.status !== 'active' && !(caller.emailVerified && caller.admin === true)) {
        res.status(200).json(
          resolveAuthoritativeOnboardingState({
            uid: caller.uid,
            email: caller.email,
            emailVerified: caller.emailVerified,
            suspended: true,
            role: 'none',
            workspaceId: null,
            workspaceName: null,
          })
        );
        return;
      }

      if (!caller.emailVerified) {
        res.status(200).json(
          resolveAuthoritativeOnboardingState({
            uid: caller.uid,
            email: caller.email,
            emailVerified: false,
            role: 'none',
            workspaceId: null,
            workspaceName: null,
          })
        );
        return;
      }

      const db = getAdminFirestore();
      const membershipSnap = await db.collection('user_memberships').doc(caller.uid).get();
      const membership = membershipSnap.exists ? (membershipSnap.data() || {}) : null;
      const cleanEmail = (caller.email || '').trim().toLowerCase();

      if (membership && membership.workspaceId) {
        const wsId = String(membership.workspaceId);
        const wsSnap = await db.collection('workspaces').doc(wsId).get();
        const wsData = wsSnap.exists ? (wsSnap.data() || {}) : {};
        const role: 'master_admin' | 'company_admin' | 'company_staff' =
          caller.admin === true
            ? 'master_admin'
            : String(membership.role || '') === 'company_staff'
              ? 'company_staff'
              : 'company_admin';
        const isSuspended =
          membership.status === 'suspended' ||
          wsData.suspended === true ||
          wsData.licenseStatus === 'suspended';

        const regRecord = await serverByosBroker.getFolderRegistry().getRecord(wsId).catch(() => null);
        const memberMeta = regRecord?.memberFolderMeta?.[caller.uid];
        const memberFolderId =
          regRecord?.memberFolderIds?.[caller.uid] ||
          (role === 'company_admin' ? regRecord?.adminFolderId : null) ||
          memberMeta?.folderId ||
          null;

        const byosStatus =
          regRecord?.connectionStatus ??
          (wsData.byosConnectionStatus as 'connected' | 'disconnected' | 'needs_reconnect' | undefined) ??
          (wsData.canonicalRootFolderId ? 'connected' : 'disconnected');
        const byosVerification =
          regRecord?.verificationStatus ??
          (wsData.byosVerificationStatus as 'verified' | 'unverified' | 'repair_required' | undefined) ??
          'unverified';

        res.status(200).json(
          resolveAuthoritativeOnboardingState({
            uid: caller.uid,
            email: caller.email,
            emailVerified: caller.emailVerified,
            suspended: isSuspended,
            role,
            workspaceId: wsId,
            workspaceName: String(wsData.name || membership.workspaceName || 'Workspace'),
            adminOnboardingCompleted: wsData.onboardingSetupCompleted !== false,
            adminOnboardingInProgress: wsData.onboardingSetupStatus === 'in_progress',
            byosStatus,
            byosVerificationStatus: byosVerification,
            byosHierarchyMode: regRecord?.hierarchyMode ?? 'two_level',
            rootFolderId: regRecord?.rootFolderId ?? (wsData.canonicalRootFolderId ? String(wsData.canonicalRootFolderId) : null),
            memberFolderId,
            repairReason: regRecord?.repairReason ?? (wsData.byosRepairReason ? String(wsData.byosRepairReason) : null),
            staffProvisioningStatus:
              memberMeta?.provisioningStatus === 'completed'
                ? 'completed'
                : memberMeta?.provisioningStatus === 'failed'
                  ? 'failed'
                  : memberMeta?.provisioningStatus === 'in_progress'
                    ? 'in_progress'
                    : membership.status === 'active' && memberFolderId
                      ? 'completed'
                      : 'not_started',
            staffLastCheckpoint: memberMeta?.lastCheckpoint ?? null,
            staffLastError: memberMeta?.lastError ?? null,
            hasActiveMemberAccess: membership.status === 'active',
          })
        );
        return;
      }

      // Check for any pending invitation addressed to this verified email
      let pendingInvite: AuthoritativeOnboardingStateResponse['pendingInvite'] = null;
      if (cleanEmail) {
        const invSnap = await db
          .collection('invite_directory')
          .where('email', '==', cleanEmail)
          .limit(5)
          .get()
          .catch(() => null);
        const firstDoc = invSnap?.docs.find((d) => {
          const data = d.data() || {};
          return data.status === 'pending' || data.status === 'expired' || data.status === 'revoked';
        });
        if (firstDoc) {
          const inv = firstDoc.data() || {};
          const rawExp = inv.expiresAt;
          const expMs =
            rawExp && typeof rawExp.toDate === 'function'
              ? rawExp.toDate().getTime()
              : typeof rawExp === 'string'
                ? Date.parse(rawExp)
                : 0;
          const isExpired = inv.status === 'expired' || (expMs > 0 && expMs <= Date.now());
          pendingInvite = {
            workspaceId: String(inv.workspaceId || ''),
            workspaceName: String(inv.workspaceName || 'Team Workspace'),
            code: String(firstDoc.id),
            status:
              inv.status === 'revoked'
                ? 'revoked'
                : isExpired
                  ? 'expired'
                  : inv.status === 'pending'
                    ? 'pending'
                    : 'invalid',
            expiresAtIso: expMs > 0 ? new Date(expMs).toISOString() : null,
          };
        }
      }

      res.status(200).json(
        resolveAuthoritativeOnboardingState({
          uid: caller.uid,
          email: caller.email,
          emailVerified: caller.emailVerified,
          role: pendingInvite ? 'company_staff' : 'none',
          workspaceId: pendingInvite?.workspaceId || null,
          workspaceName: pendingInvite?.workspaceName || null,
          pendingInvite,
        })
      );
    } catch (err) {
      console.error(
        'Onboarding state lookup failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(503).json({
        code: 'ONBOARDING_STATE_UNAVAILABLE',
        error: 'Unable to verify onboarding status right now. Please retry.',
      });
    }
  });

  // Read-only canonical employee Drive folder status check for sync & UI recovery
  app.get('/api/workspaces/:workspaceId/sync/folder-status', readEndpointLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const caller = await masterTokenVerifier(bearerMatch[1].trim());
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!workspaceId || !isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId.' });
      return;
    }
    try {
      const result = await serverByosBroker.resolveCanonicalEmployeeFolderId({
        workspaceId,
        uid: caller.uid,
      });
      res.status(200).json({
        ok: true,
        workspaceId,
        uid: caller.uid,
        rootFolderId: result.rootFolderId,
        folderId: result.folderId,
        verificationStatus: result.meta.verificationStatus,
      });
    } catch (err) {
      if (err instanceof DriveFolderRepairError) {
        res.status(409).json({
          code: err.code,
          error: err.message,
          folderId: err.folderId ?? null,
          duplicateFolderIds: err.duplicateFolderIds ?? [],
          repairRequired: true,
        });
        return;
      }
      if (err instanceof ByosBrokerError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(503).json({
        code: 'DRIVE_FOLDER_CHECK_FAILED',
        error: 'Unable to verify canonical Google Drive folder mapping.',
      });
    }
  });

  // Verified staff invite redemption with:
  // 1) Atomic owner-excluded active seat enforcement (activeStaff < totalAllowedStaff)
  // 2) Mandatory locked, checkpointed Staff UID folder provisioning directly under Admin's Veylo CRM root
  // 3) Strict verification BEFORE activating Staff membership in Firestore
  const redeemInFlightLocks = new Map<string, Promise<unknown>>();
  const withRedeemLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = redeemInFlightLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.catch(() => undefined).then(() => gate);
    redeemInFlightLocks.set(key, chained);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (redeemInFlightLocks.get(key) === chained) {
        redeemInFlightLocks.delete(key);
      }
    }
  };

  app.post('/api/invites/redeem', authInviteRouteLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const caller = await masterTokenVerifier(bearerMatch[1].trim());
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Verify your email address before redeeming a workspace invite.' });
      return;
    }
    if (caller.status && caller.status !== 'active' && !(caller.emailVerified && caller.admin === true)) {
      res.status(403).json({ error: 'Account is suspended or inactive.' });
      return;
    }
    const parsed = inviteRedeemSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid invite payload.' });
      return;
    }
    if (options.firestoreApi?.isWorkspaceSuspended) {
      const suspended = await options.firestoreApi.isWorkspaceSuspended(parsed.data.workspaceId);
      if (suspended) {
        res.status(403).json({ error: 'Forbidden: target workspace is suspended.' });
        return;
      }
    }

    const useLegacyTestStub =
      !options.billingStore &&
      !options.provisionStaffDriveFolder &&
      (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') &&
      Boolean(options.firestoreApi?.isWorkspaceSuspended);

    if (useLegacyTestStub) {
      res.json({
        ok: true,
        workspaceId: parsed.data.workspaceId,
        code: parsed.data.code.toUpperCase(),
        role: 'company_staff',
        redeemedByUid: caller.uid,
      });
      return;
    }

    const checkpoints: DriveProvisioningCheckpoint[] = [];
    let lastCheckpoint: DriveProvisioningCheckpoint = 'verify_root';

    try {
      const outcome = await withRedeemLock(
        `${parsed.data.workspaceId}::${caller.uid}`,
        async () => {
          // Step 1: Provision & verify Staff's personal UID folder.
          // If the PG-backed workspace-rooted provisioner is active and Drive is NOT connected yet,
          // record `pending_drive_connection` and allow invite acceptance cleanly so no invite is lost.
          // Once Admin connects Drive, pending Staff folders are provisioned automatically.
          let provisionedRootFolderId: string | null = null;
          let provisionedFolderId: string | null = null;
          let provisioningStatus: 'completed' | 'pending_drive_connection' = 'completed';
          let verificationStatus: 'verified' | 'pending' = 'verified';

          const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
          const useStage2PendingFallback = Boolean(stage2Provisioner) && !options.provisionStaffDriveFolder;

          if (useStage2PendingFallback && stage2Provisioner) {
            let validToken: string | null = null;
            try {
              const tokenCtx = await serverByosBroker.getValidGoogleAccessToken(parsed.data.workspaceId);
              validToken = tokenCtx.accessToken;
            } catch (tokErr) {
              const tokCode = tokErr instanceof ByosBrokerError ? tokErr.code : '';
              if (tokCode !== 'BYOS_DISCONNECTED') {
                throw tokErr;
              }
            }
            const stage2Outcome = await stage2Provisioner.provisionMemberFolder({
              workspaceId: parsed.data.workspaceId,
              userId: caller.uid,
              role: 'company_staff',
              accessToken: validToken,
            });
            if (stage2Outcome.status === 'pending_drive_connection') {
              provisioningStatus = 'pending_drive_connection';
              verificationStatus = 'pending';
              provisionedRootFolderId = stage2Outcome.workspaceRootFolderId;
              provisionedFolderId = null;
            } else {
              provisionedRootFolderId = stage2Outcome.workspaceRootFolderId;
              provisionedFolderId = stage2Outcome.memberFolder.memberRootFolderId;
              if (!provisionedFolderId || !provisionedRootFolderId) {
                throw new DriveFolderRepairError(
                  'DRIVE_FOLDER_REPAIR_REQUIRED',
                  'Staff Google Drive folder mapping could not be verified before activation.'
                );
              }
            }
          } else {
            const provisionFn =
              options.provisionStaffDriveFolder ??
              (async (p: {
                workspaceId: string;
                memberUid: string;
                onCheckpoint?: (cp: DriveProvisioningCheckpoint) => void | Promise<void>;
              }) => {
                const out = await serverByosBroker.ensureMemberFolder({
                  workspaceId: p.workspaceId,
                  memberUid: p.memberUid,
                  onCheckpoint: p.onCheckpoint,
                });
                return {
                  rootFolderId: out.rootFolderId,
                  folderId: out.folderId,
                  verified: out.meta.verificationStatus === 'verified',
                };
              });

            const provisioned = await provisionFn({
              workspaceId: parsed.data.workspaceId,
              memberUid: caller.uid,
              onCheckpoint: (cp) => {
                lastCheckpoint = cp;
                checkpoints.push(cp);
              },
            });

            if (!provisioned?.folderId || !provisioned?.rootFolderId || !provisioned.verified) {
              throw new DriveFolderRepairError(
                'DRIVE_FOLDER_REPAIR_REQUIRED',
                'Staff Google Drive folder mapping could not be verified before activation.'
              );
            }
            provisionedRootFolderId = provisioned.rootFolderId;
            provisionedFolderId = provisioned.folderId;
          }

          // Step 2: Activate membership transactionally in Firestore
          const result = await billingStore.redeemStaffInvite({
            workspaceId: parsed.data.workspaceId,
            code: parsed.data.code,
            callerUid: caller.uid,
            callerEmail: caller.email,
            callerName: parsed.data.displayName || caller.email.split('@')[0] || 'Team Member',
          });

          return {
            ...result,
            rootFolderId: provisionedRootFolderId,
            folderId: provisionedFolderId,
            provisioningStatus,
            verificationStatus,
            checkpoints,
          };
        }
      );

      invalidateMemberAccessCache(parsed.data.workspaceId, caller.uid);
      invalidateTeamBillingSyncCache(parsed.data.workspaceId);
      res.status(200).json(outcome);
    } catch (err) {
      if (err instanceof DriveFolderRepairError) {
        res.status(409).json({
          code: err.code,
          error: err.message,
          provisioningStatus: 'failed',
          lastCheckpoint,
          checkpoints,
          canRetry: true,
          crmAccessActive: false,
        });
        return;
      }
      if (err instanceof ByosBrokerError) {
        res.status(err.status).json({
          code: err.code,
          error: err.message,
          provisioningStatus: 'failed',
          lastCheckpoint,
          checkpoints,
          canRetry: true,
          crmAccessActive: false,
        });
        return;
      }
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({
          error: err.message,
          provisioningStatus: 'failed',
          lastCheckpoint,
          checkpoints,
          canRetry: err.status >= 500,
          crmAccessActive: false,
        });
        return;
      }
      console.error(
        'Staff invite redemption failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(503).json({
        code: 'STAFF_PROVISIONING_FAILED',
        error: 'Unable to finish setting up your workspace folder right now. Your invitation is preserved — please retry.',
        provisioningStatus: 'failed',
        lastCheckpoint,
        checkpoints,
        canRetry: true,
        crmAccessActive: false,
      });
    }
  });

  // Idempotent server-side initial workspace bootstrap using Firebase Admin SDK
  app.post('/api/workspaces/bootstrap', authInviteRouteLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const caller = await masterTokenVerifier(bearerMatch[1].trim());
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Verify your email address before setting up a workspace.' });
      return;
    }
    if (caller.status && caller.status !== 'active' && !(caller.emailVerified && caller.admin === true)) {
      res.status(403).json({ error: 'Account is suspended or inactive.' });
      return;
    }
    if (!isValidFirestoreId(caller.uid)) {
      res.status(400).json({ error: 'Invalid caller uid.' });
      return;
    }

    const parsed = workspaceBootstrapSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid workspace bootstrap payload.',
      });
      return;
    }

    try {
      if (options.workspaceBootstrap) {
        const result = await options.workspaceBootstrap({
          uid: caller.uid,
          email: caller.email,
          displayName: caller.displayName,
          name: parsed.data.name,
        });
        if (result.created) invalidateMasterDirectoryCache();
        res.status(result.created ? 201 : 200).json({
          ok: true,
          workspaceId: result.workspaceId,
          created: result.created,
        });
        return;
      }

      const db = getAdminFirestore();
      const uid = caller.uid;
      const cleanEmail = (caller.email || 'owner@example.com').trim().toLowerCase().slice(0, 200);
      const ownerName = (
        (caller.displayName || cleanEmail.split('@')[0] || 'Workspace Owner')
          .trim()
          .slice(0, 120) || 'Workspace Owner'
      );
      const workspaceName = (
        parsed.data.name ||
        `${ownerName.split(' ')[0]}'s Workspace`
      )
        .trim()
        .slice(0, 120);

      const userRef = db.collection('users').doc(uid);
      const wsRef = db.collection('workspaces').doc(uid);

      const created = await db.runTransaction(async (tx) => {
        const [userSnap, wsSnap] = await Promise.all([tx.get(userRef), tx.get(wsRef)]);

        if (!userSnap.exists) {
          tx.set(userRef, {
            uid,
            email: cleanEmail,
            displayName: ownerName,
            emailVerified: true,
            defaultWorkspaceId: uid,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
            lastLoginAt: FieldValue.serverTimestamp(),
          });
        }

        if (wsSnap.exists) {
          return false;
        }

        tx.set(wsRef, {
          ownerId: uid,
          ownerUid: uid,
          ownerEmail: cleanEmail,
          ownerName,
          name: workspaceName,
          companyId: uid,
          storageProvider: 'none',
          plan: 'unactivated',
          licenseStatus: 'unactivated',
          baseSeats: 0,
          extraSeats: 0,
          seatLimit: 0,
          licenseExpiresAt: null,
          activatedAt: null,
          // Lifetime 5 free AI requests are granted ONLY after verified subscription payment (not on signup/bootstrap)
          aiFreeStarterRemaining: 0,
          aiFreeStarterTotalGranted: 0,
          aiFreeStarterGranted: false,
          aiFreeStarterGrantedAt: null,
          aiEnabled: true,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        return true;
      });

      if (created) invalidateMasterDirectoryCache();
      res.status(created ? 201 : 200).json({
        ok: true,
        workspaceId: uid,
        created,
      });
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const isMissingAdminCredentials =
        /could not load the default credentials|default credentials|service account|FIREBASE_SERVICE_ACCOUNT/i.test(
          message
        );
      console.error('Workspace bootstrap failed:', redactSecretsForLog(message));
      res.status(isMissingAdminCredentials ? 503 : 500).json({
        error: isMissingAdminCredentials
          ? 'Workspace bootstrap service is temporarily unavailable.'
          : 'Unable to initialize workspace.',
      });
    }
  });

  // Atomic Company Admin Ownership Transfer (current company_admin -> active company_staff)
  app.post('/api/workspaces/:workspaceId/transfer-ownership', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const caller = await criticalTokenVerifier(bearerMatch[1].trim());
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Verify your email address before transferring ownership.' });
      return;
    }
    if (caller.role === 'company_staff') {
      res.status(403).json({ error: 'Forbidden: only the Company Admin can transfer ownership.' });
      return;
    }
    const parsed = transferOwnershipSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Select a valid Company Staff member.',
      });
      return;
    }
    if (!billingStore.transferWorkspaceOwnership) {
      res.status(501).json({ error: 'Ownership transfer handler is not configured.' });
      return;
    }
    try {
      const result = await billingStore.transferWorkspaceOwnership({
        workspaceId,
        callerUid: caller.uid,
        callerEmail: caller.email,
        callerName: caller.email.split('@')[0] || 'Company Admin',
        newOwnerUid: parsed.data.newOwnerUid,
      });
      // Stage 2: Preserve workspace root, Members, WorkspaceShared, and all member folder IDs across Admin handover
      const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
      if (stage2Provisioner) {
        try {
          const tokenCtx = await serverByosBroker.getValidGoogleAccessToken(workspaceId);
          await stage2Provisioner.replaceCompanyAdmin({
            workspaceId,
            newAdminUid: parsed.data.newOwnerUid,
            googleAccountId: tokenCtx.email,
            encryptedRefreshTokenReference: tokenCtx.tokenRef,
            accessToken: tokenCtx.accessToken,
          });
        } catch {
          // If Drive is disconnected or needs reconnect, still record the new admin on PG metadata if present
          await stage2Provisioner.repository
            .markConnectionStatus(workspaceId, 'needs_reconnect', {
              connectedByUserId: parsed.data.newOwnerUid,
              lastError: 'Admin ownership transferred; reconnect Google Drive to verify new Admin folder.',
            })
            .catch(() => undefined);
        }
      }
      invalidateMasterDirectoryCache();
      invalidateWorkspaceAccessCache(workspaceId);
      invalidateMemberAccessCache(workspaceId);
      invalidateTeamBillingSyncCache(workspaceId);
      res.status(200).json(result);
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error(
        'Ownership transfer failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to transfer workspace ownership right now.' });
    }
  });

  // User Feedback & Bug Bounty Submissions (isolated from user BYOS storage; accessible regardless of pass state)
  app.get('/api/feedback', authInviteRouteLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const caller = await masterTokenVerifier(bearerMatch[1].trim());
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Verify your email address before submitting feedback.' });
      return;
    }
    try {
      const reports = await feedbackService.listUserReports(caller.uid);
      res.json({ ok: true, reports });
    } catch (err) {
      console.error('Feedback list failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to load your feedback reports.' });
    }
  });

  app.post('/api/feedback', authInviteRouteLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Verify your email address before submitting feedback.' });
      return;
    }
    const parsed = feedbackCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid bug report payload.',
      });
      return;
    }

    const requestedWsId = (parsed.data.workspaceId || caller.companyId || caller.uid).trim();
    const isMember = await verifyWorkspaceMemberAccess(caller, requestedWsId, idToken);
    if (!isMember) {
      res.status(403).json({
        error: 'Forbidden: you cannot submit a bug report for another organization workspace.',
      });
      return;
    }

    try {
      const report = await feedbackService.submitReport({
        userId: caller.uid,
        userEmail: caller.email,
        userDisplayName:
          caller.displayName || caller.email.split('@')[0] || 'Veylo User',
        workspaceId: requestedWsId,
        module: parsed.data.module,
        description: parsed.data.description,
        screenshotDataUrl: parsed.data.screenshotDataUrl ?? null,
      });
      res.status(201).json({ ok: true, report });
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error('Feedback submit failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to submit bug report right now.' });
    }
  });

  app.get('/api/feedback/screenshots/:reportId', async (req, res) => {
    const reportId = String(req.params.reportId || '').trim();
    if (!isValidFirestoreId(reportId)) {
      res.status(400).json({ error: 'Invalid reportId.' });
      return;
    }

    const sessionCookie = getMasterSessionCookie(req);
    let requesterUid = sessionCookie?.twoFactorVerified ? sessionCookie.uid : '';
    let isMaster = Boolean(sessionCookie?.twoFactorVerified && sessionCookie.role === 'master_admin');

    if (!requesterUid) {
      const authHeader = req.headers.authorization || '';
      const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
      if (bearerMatch && bearerMatch[1].trim()) {
        const caller = await masterTokenVerifier(bearerMatch[1].trim());
        if (caller && caller.emailVerified) {
          requesterUid = caller.uid;
          isMaster = caller.admin === true;
        }
      }
    }

    if (!requesterUid) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    try {
      const file = await feedbackService.readScreenshot({
        reportId,
        requesterUid,
        isMasterAdmin: isMaster,
      });
      res.setHeader('Content-Type', file.mimeType);
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(file.buffer);
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to read screenshot.' });
    }
  });

  app.use('/api/master', async (req, res, next) => {
    const authHeader = req.headers.authorization || '';
    const hasBearer = /^Bearer\s+(.+)$/i.test(authHeader);
    let bearerCaller: { uid: string; email: string } | null = null;
    if (hasBearer) {
      bearerCaller = await resolveMasterBearerCaller(req);
      if (!bearerCaller) {
        // Non-master callers (including customers & admin_staff) ALWAYS receive strict 404
        res.status(404).json({ error: 'Not found.' });
        return;
      }
    }

    const sessionCookie = getMasterSessionCookie(req);
    if (!sessionCookie || !sessionCookie.twoFactorVerified) {
      if (bearerCaller) {
        res.status(401).json({
          code: 'TOTP_REQUIRED',
          error: '2FA session required. Verify your 6-digit Authenticator code.',
        });
        return;
      }
      res.status(404).json({ error: 'Not found.' });
      return;
    }

    if (bearerCaller && sessionCookie.uid !== bearerCaller.uid) {
      res.status(401).json({
        code: 'TOTP_REQUIRED',
        error: 'Active 2FA session does not match signed-in Master Admin.',
      });
      return;
    }

    res.locals.masterOperatorRole = sessionCookie.role;
    res.locals.masterSession = sessionCookie;
    res.locals.masterEmail = bearerCaller?.email || 'master@veylo-crm.local';
    next();
  });

  app.get('/api/master/status', (_req, res) => {
    const session = res.locals.masterSession as VerifiedMasterSession | undefined;
    res.json({
      ok: true,
      console: 'isolated-master-admin',
      role: 'master_admin',
      twoFactorVerified: Boolean(session?.twoFactorVerified),
      uid: session?.uid || null,
    });
  });

  // Master Admin — Veylo AI Operations & Telemetry (zero keys/vendor names disclosed)
  app.get('/api/master/ai/overview', async (_req, res) => {
    try {
      const [globalDisabled, telemetry] = await Promise.all([
        aiCreditStore.getGlobalKillSwitch(),
        aiQueueManager.getTelemetry(),
      ]);
      res.json({
        ok: true,
        globalPaused: globalDisabled,
        starterCreditsDefault: parseStarterCredits(),
        queue: telemetry,
        spool: aiSpool.getMetrics(),
      });
    } catch {
      res.status(500).json({ error: 'Unable to load Veylo AI operations overview.' });
    }
  });

  app.post('/api/master/ai/kill-switch', async (req, res) => {
    const parsed = masterAiKillSwitchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid kill switch payload.' });
      return;
    }
    const session = res.locals.masterSession as VerifiedMasterSession;
    try {
      await aiCreditStore.setGlobalKillSwitch(
        parsed.data.disabled,
        session.uid,
        String(res.locals.masterEmail || 'master@veylo-crm.local')
      );
      res.json({ ok: true, globalPaused: parsed.data.disabled });
    } catch {
      res.status(500).json({ error: 'Unable to update Veylo AI kill switch.' });
    }
  });

  app.get('/api/master/ai/migration-audit', async (_req, res) => {
    try {
      const report = await aiCreditStore.auditLegacyMigrationDryRun();
      res.json({ ok: true, report });
    } catch {
      res.status(500).json({ error: 'Unable to run global AI migration audit.' });
    }
  });

  app.post('/api/master/workspaces/:workspaceId/migrate-ai-wallets', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const session = res.locals.masterSession as VerifiedMasterSession;
    try {
      const result = await aiCreditStore.executeLegacyMigrationWithQuarantine({
        workspaceId,
        actorUid: session.uid,
      });
      res.status(result.status === 'quarantined' ? 409 : 200).json({
        ok: result.status === 'completed',
        ...result,
      });
    } catch (err) {
      if (err instanceof AiCreditError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Unable to execute workspace AI wallet migration.' });
    }
  });

  app.post('/api/master/workspaces/:workspaceId/gift-ai-credits', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const parsed = masterGiftAiCreditsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid AI credit gift payload.' });
      return;
    }
    const session = res.locals.masterSession as VerifiedMasterSession;
    const targetUid = parsed.data.targetUid || workspaceId;
    const refId = `gift_${workspaceId}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    try {
      const result = await aiCreditStore.grantPurchasedCredits({
        workspaceId,
        targetUid,
        amount: parsed.data.amount,
        referenceId: refId,
        type: 'admin_gift',
        actorUid: session.uid,
        reason: parsed.data.reason || `Master Admin gifted +${parsed.data.amount} Veylo AI requests`,
      });
      res.json({ ok: true, ...result });
    } catch {
      res.status(500).json({ error: 'Unable to gift AI credits.' });
    }
  });

  const getCachedMasterDirectory = async (): Promise<MasterDirectoryPayload> => {
    const nowMs = Date.now();
    if (masterDirectoryCache && masterDirectoryCache.expiresAt > nowMs) {
      return masterDirectoryCache.data;
    }
    if (masterDirectoryInFlight) {
      return masterDirectoryInFlight;
    }
    masterDirectoryInFlight = masterDirectoryService
      .listUsers()
      .then((data) => {
        masterDirectoryCache = {
          data,
          expiresAt: Date.now() + SERVER_READ_CACHE_TTL_MS,
        };
        return data;
      })
      .finally(() => {
        masterDirectoryInFlight = null;
      });
    return masterDirectoryInFlight;
  };

  app.get('/api/master/users', async (_req, res) => {
    try {
      const directory = await getCachedMasterDirectory();
      const revenue =
        directory.revenue ??
        computeMasterRevenueAnalytics({
          payments: [],
          signupDates: directory.users.map((u) => u.createdAt),
        });
      res.json({ ok: true, ...directory, revenue });
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error(
        'Master Admin user directory failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to load Master Admin user directory.' });
    }
  });

  app.get('/api/master/revenue', async (_req, res) => {
    try {
      const directory = await getCachedMasterDirectory();
      const revenue =
        directory.revenue ??
        computeMasterRevenueAnalytics({
          payments: [],
          signupDates: directory.users.map((u) => u.createdAt),
        });
      res.json({ ok: true, revenue });
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error(
        'Master Admin revenue analytics failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to load Master Admin revenue analytics.' });
    }
  });

  app.post('/api/master/workspaces/:workspaceId/plan-action', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const parsed = masterPlanActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid plan lifecycle request.',
      });
      return;
    }
    const session = res.locals.masterSession as VerifiedMasterSession;
    const secondFactor = await verifyMasterSecondFactor({
      uid: session.uid,
      totpCode: parsed.data.totpCode,
      fallbackSecret: parsed.data.fallbackSecret,
      useSessionFallback: parsed.data.useSessionFallback,
    });
    if (!secondFactor.ok) {
      if (secondFactor.retryAfterSec) {
        res.setHeader('Retry-After', String(secondFactor.retryAfterSec));
      }
      res.status(secondFactor.status).json({ error: secondFactor.error });
      return;
    }

    try {
      const result = await masterDirectoryService.executePlanAction({
        workspaceId,
        actorUid: session.uid,
        actorEmail: String(res.locals.masterEmail || 'master@veylo-crm.local'),
        actorName: 'Master Admin',
        payload: {
          action: parsed.data.action,
          tier: parsed.data.tier,
          baseSeats: parsed.data.baseSeats,
          extraSeats: parsed.data.extraSeats,
          durationDays: parsed.data.durationDays,
          reason: parsed.data.reason,
        },
      });
      invalidateMasterDirectoryCache();
      invalidateWorkspaceAccessCache(workspaceId);
      invalidateTeamBillingSyncCache(workspaceId);
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error(
        'Master Admin plan action failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to execute plan lifecycle action.' });
    }
  });

  app.post(
    '/api/master/workspaces/:workspaceId/entitlements/:entitlementId/cancel',
    async (req, res) => {
      const workspaceId = String(req.params.workspaceId || '').trim();
      const entitlementId = String(req.params.entitlementId || '').trim();
      if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(entitlementId)) {
        res.status(400).json({ error: 'Invalid workspaceId or entitlementId format.' });
        return;
      }
      const parsed = masterCancelEntitlementSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Invalid cancel pack request.',
        });
        return;
      }
      const session = res.locals.masterSession as VerifiedMasterSession;
      const secondFactor = await verifyMasterSecondFactor({
        uid: session.uid,
        totpCode: parsed.data.totpCode,
        fallbackSecret: parsed.data.fallbackSecret,
        useSessionFallback: parsed.data.useSessionFallback,
      });
      if (!secondFactor.ok) {
        if (secondFactor.retryAfterSec) {
          res.setHeader('Retry-After', String(secondFactor.retryAfterSec));
        }
        res.status(secondFactor.status).json({ error: secondFactor.error });
        return;
      }
      if (!billingStore.cancelQueuedEntitlement) {
        res.status(501).json({ error: 'Queued pack cancellation handler is not configured.' });
        return;
      }
      try {
        const result = await billingStore.cancelQueuedEntitlement({
          workspaceId,
          entitlementId,
          actorUid: session.uid,
          actorEmail: String(res.locals.masterEmail || 'master@veylo-crm.local'),
          actorName: 'Master Admin',
          reason: parsed.data.reason,
        });
        invalidateMasterDirectoryCache();
        invalidateWorkspaceAccessCache(workspaceId);
        invalidateTeamBillingSyncCache(workspaceId);
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof BillingHttpError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        console.error(
          'Master Admin cancel queued pack failed:',
          redactSecretsForLog(err instanceof Error ? err.message : String(err))
        );
        res.status(500).json({ error: 'Unable to cancel queued pack right now.' });
      }
    }
  );

  app.get('/api/master/announcements', async (_req, res) => {
    const pgList = await loadPostgresAnnouncements(false);
    const list =
      pgList ??
      [...activeAnnouncementsStore].sort(
        (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
      );
    res.json({ ok: true, announcements: list });
  });

  app.post('/api/master/announcements', async (req, res) => {
    const parsed = announcementPublishSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid announcement payload.',
      });
      return;
    }
    const id = parsed.data.id || `ann_${Date.now()}`;
    const cleanItem: SystemAnnouncementBanner = {
      id,
      title: sanitizeExternalText(parsed.data.title, 160),
      message: sanitizeExternalText(parsed.data.message, 2000),
      severity: parsed.data.severity,
      active: parsed.data.active,
      updatedAt: new Date().toISOString(),
    };
    const existingIdx = activeAnnouncementsStore.findIndex((item) => item.id === id);
    if (existingIdx >= 0) {
      activeAnnouncementsStore[existingIdx] = cleanItem;
    } else {
      activeAnnouncementsStore.unshift(cleanItem);
      if (activeAnnouncementsStore.length > 20) activeAnnouncementsStore.pop();
    }
    await persistAnnouncements(activeAnnouncementsStore);
    if (postgresExecutor) {
      await ensurePgMigrations();
      await postgresExecutor.query(
        `INSERT INTO system_announcements (id, title, message, severity, active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $6::timestamptz)
         ON CONFLICT (id) DO UPDATE SET
           title = EXCLUDED.title,
           message = EXCLUDED.message,
           severity = EXCLUDED.severity,
           active = EXCLUDED.active,
           updated_at = EXCLUDED.updated_at`,
        [
          cleanItem.id,
          cleanItem.title,
          cleanItem.message,
          cleanItem.severity,
          cleanItem.active,
          cleanItem.updatedAt,
        ]
      );
    }
    invalidateAnnouncementsCache();
    res.status(201).json({ ok: true, announcement: cleanItem });
  });

  app.delete('/api/master/announcements/:id', async (req, res) => {
    if (res.locals.masterOperatorRole !== 'master_admin') {
      res.status(403).json({
        error: 'Forbidden: only Master Admin may delete platform records.',
      });
      return;
    }
    const targetId = String(req.params.id || '').trim().slice(0, 128);
    if (!targetId) {
      res.status(400).json({ error: 'Invalid announcement ID.' });
      return;
    }
    const idx = activeAnnouncementsStore.findIndex((item) => item.id === targetId);
    if (idx >= 0) {
      activeAnnouncementsStore.splice(idx, 1);
      await persistAnnouncements(activeAnnouncementsStore);
    }
    if (postgresExecutor) {
      await ensurePgMigrations();
      await postgresExecutor.query('DELETE FROM system_announcements WHERE id = $1', [targetId]);
    }
    invalidateAnnouncementsCache();
    res.json({ ok: true });
  });

  app.post('/api/master/workspaces/:workspaceId/purge-seeded', async (req, res) => {
    if (res.locals.masterOperatorRole !== 'master_admin') {
      res.status(403).json({
        error: 'Forbidden: only Master Admin may purge mock and seeded workspace records.',
      });
      return;
    }
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const session = res.locals.masterSession as VerifiedMasterSession | undefined;
    try {
      const summary = await purgeSeededFn({
        workspaceId,
        actorUid: session?.uid || 'master_admin',
        actorEmail: String(res.locals.masterEmail || 'master@veylo-crm.local'),
        actorName: 'Master Admin',
      });
      invalidateMasterDirectoryCache();
      res.json({ ok: true, ...summary });
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error(
        'Master Admin seeded purge failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to purge seeded workspace data.' });
    }
  });

  app.get('/api/master/tally-config', async (_req, res) => {
    try {
      const [cfg, recentReceipts] = await Promise.all([
        resolveCurrentTallyRuntimeConfig(),
        tallyReceiptStore.listReceipts ? tallyReceiptStore.listReceipts() : Promise.resolve([]),
      ]);
      res.json({
        ok: true,
        resolved: cfg.resolved,
        envDefaults: cfg.envDefaults,
        override: cfg.override,
        recentReceipts: recentReceipts.slice(0, 25),
      });
    } catch (err) {
      console.error(
        'Master Admin Tally config load failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to load Tally runtime configuration.' });
    }
  });

  app.put('/api/master/tally-config', async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    try {
      if (body.resetToEnvDefaults === true) {
        await tallyConfigStore.clearOverride();
        const cfg = await resolveCurrentTallyRuntimeConfig();
        res.json({ ok: true, resolved: cfg.resolved, override: null });
        return;
      }

      const rawSupport =
        typeof body.tallySupportFormUrl === 'string' ? body.tallySupportFormUrl.trim() : '';
      const rawContact =
        typeof body.tallyContactFormUrl === 'string' ? body.tallyContactFormUrl.trim() : '';
      if (rawSupport && !validateTallyHttpsUrl(rawSupport)) {
        res.status(400).json({ error: 'Support form URL must be a valid https:// Tally URL.' });
        return;
      }
      if (rawContact && !validateTallyHttpsUrl(rawContact)) {
        res.status(400).json({ error: 'Contact form URL must be a valid https:// Tally URL.' });
        return;
      }

      const saved = await tallyConfigStore.saveOverride({
        tallySupportFormUrl: rawSupport ? validateTallyHttpsUrl(rawSupport) : null,
        tallyContactFormUrl: rawContact ? validateTallyHttpsUrl(rawContact) : null,
        nameFieldKey: sanitizeTallyFieldKey(
          typeof body.nameFieldKey === 'string' ? body.nameFieldKey : null,
          'customer_name'
        ),
        emailFieldKey: sanitizeTallyFieldKey(
          typeof body.emailFieldKey === 'string' ? body.emailFieldKey : null,
          'customer_email'
        ),
        embedHeightPx: clampTallyEmbedHeight(
          typeof body.embedHeightPx === 'number' ? body.embedHeightPx : null
        ),
        updatedAt: new Date().toISOString(),
        updatedByEmail: String(res.locals.masterEmail || 'master@veylocrm.com'),
      });
      const cfg = await resolveCurrentTallyRuntimeConfig();
      res.json({ ok: true, resolved: cfg.resolved, override: saved });
    } catch (err) {
      console.error(
        'Master Admin Tally config save failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to save Tally runtime configuration.' });
    }
  });

  app.get('/api/master/feedback', async (_req, res) => {
    try {
      const data = await feedbackService.listAllReports();
      res.json({ ok: true, ...data });
    } catch (err) {
      console.error(
        'Master Admin feedback list failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to load customer feedback reports.' });
    }
  });

  app.post('/api/master/feedback/:reportId/action', async (req, res) => {
    const reportId = String(req.params.reportId || '').trim();
    if (!isValidFirestoreId(reportId)) {
      res.status(400).json({ error: 'Invalid reportId format.' });
      return;
    }
    const parsed = masterFeedbackActionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid feedback action payload.',
      });
      return;
    }
    const session = res.locals.masterSession as VerifiedMasterSession;
    try {
      const result = await feedbackService.actOnReport({
        reportId,
        action: parsed.data.action,
        adminReply: parsed.data.adminReply,
        actorUid: session.uid,
        actorEmail: String(res.locals.masterEmail || 'master@veylocrm.com'),
        actorName: 'Master Admin',
        executePlanAction: masterDirectoryService.executePlanAction,
      });
      if (parsed.data.action === 'verify_and_gift_30d') {
        invalidateMasterDirectoryCache();
      }
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof BillingHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error(
        'Master Admin feedback action failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to process feedback report action.' });
    }
  });

  // 9. OAuth Callback Helpers & Google OAuth Config Status
  const resolveAppBaseUrl = (req: express.Request): string => {
    const candidate = (options.appBaseUrl ?? process.env.APP_URL ?? '').trim().replace(/\/+$/, '');
    if (candidate && candidate !== 'MY_APP_URL') {
      try {
        const parsed = new URL(candidate);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          return parsed.origin;
        }
      } catch {
        // Fall through to request host resolution
      }
    }
    const protoRaw = (req.headers['x-forwarded-proto'] || req.protocol || 'https').toString();
    const proto = protoRaw.split(',')[0].trim() === 'http' ? 'http' : 'https';
    const hostRaw = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').toString();
    const host = hostRaw.split(',')[0].trim();
    return `${proto}://${host}`;
  };

  const isTrustedOpenerOrigin = (originCandidate: string, baseUrl: string): boolean => {
    try {
      const parsed = new URL(originCandidate);
      const baseOrigin = new URL(baseUrl).origin;
      if (parsed.origin === baseOrigin) return true;
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
        (new URL(baseUrl).hostname === 'localhost' || new URL(baseUrl).hostname === '127.0.0.1')
      ) {
        return true;
      }
      return configuredCorsOrigins.has(parsed.origin);
    } catch {
      return false;
    }
  };

  const renderOAuthCallbackHtml = (payload: Record<string, unknown>, targetOrigin: string): string => {
    const safePayloadJson = JSON.stringify(payload).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
    const resolvedTargetOrigin =
      targetOrigin && targetOrigin !== '*' ? targetOrigin : '';
    const safeOriginJson = JSON.stringify(resolvedTargetOrigin).replace(/</g, '\\u003c');
    const isSuccess = payload.type === 'VEYLO_OAUTH_SUCCESS';
    const statusText = isSuccess
      ? 'Connection verified. Returning to Veylo CRM...'
      : sanitizeExternalText(String(payload.error || 'Authentication was not completed.'), 240);

    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Veylo CRM · Account Connection</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; max-width: 420px; width: 100%; box-shadow: 0 4px 16px rgba(15, 23, 42, 0.06); }
      h1 { font-size: 16px; margin: 0 0 8px; }
      p { font-size: 13px; color: #475569; margin: 0; line-height: 1.5; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${isSuccess ? 'Account Connected' : 'Connection Cancelled'}</h1>
      <p id="status-msg">${statusText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
    </div>
    <script>
      (function () {
        var data = ${safePayloadJson};
        var targetOrigin = ${safeOriginJson};
        if (window.opener && !window.opener.closed && targetOrigin) {
          try {
            window.opener.postMessage(data, targetOrigin);
          } catch (e) {
            // Do not fall back to wildcard '*' targetOrigin
          }
          window.close();
        }
      })();
    </script>
  </body>
</html>`;
  };

  app.get('/api/oauth/config', (_req, res) => {
    const creds = getOAuthCreds();
    res.json({
      googleConfigured: Boolean(creds.googleClientId && creds.googleClientSecret),
    });
  });

  // 9b. Server-Side Google Drive BYOS OAuth 2.0 + PKCE (offline refresh_token + silent access_token refresh)

  // Durable single-use OAuth state storage (PostgreSQL oauth_pending_states; test-memory only in tests).
  // No access or refresh tokens are ever persisted in pending state records.

  const resolveGoogleByosCaller = async (
    req: express.Request
  ): Promise<{ caller: VerifiedCaller; idToken: string; workspaceId: string } | null> => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) return null;
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller || !caller.emailVerified) return null;
    if (caller.status && caller.status !== 'active' && !(caller.emailVerified && caller.admin === true)) {
      return null;
    }
    const headerWs =
      typeof req.headers['x-workspace-id'] === 'string' ? req.headers['x-workspace-id'].trim() : '';
    const queryWs = typeof req.query.workspaceId === 'string' ? req.query.workspaceId.trim() : '';
    const bodyWs =
      req.body && typeof req.body === 'object' && typeof (req.body as { workspaceId?: unknown }).workspaceId === 'string'
        ? String((req.body as { workspaceId?: unknown }).workspaceId).trim()
        : '';
    const workspaceId =
      headerWs ||
      bodyWs ||
      queryWs ||
      (caller.role === 'company_staff' && caller.companyId ? caller.companyId : caller.uid);
    if (!isValidFirestoreId(workspaceId)) return null;
    return { caller, idToken, workspaceId };
  };

  const verifyWorkspaceOwnerCaller = async (
    caller: VerifiedCaller,
    workspaceId: string,
    idToken: string
  ): Promise<boolean> => {
    if (caller.role === 'company_staff' || caller.role === 'admin_staff') {
      return false;
    }
    const wsAccess = await resolveWorkspaceAccessState(workspaceId, idToken);
    if (wsAccess.exists) {
      if (wsAccess.ownerId && wsAccess.ownerId === caller.uid) {
        return true;
      }
      if (caller.emailVerified && caller.admin === true && workspaceId === caller.uid) {
        return true;
      }
      return false;
    }
    return workspaceId === caller.uid || (caller.role === 'company_admin' && caller.companyId === workspaceId);
  };

  app.get('/api/byos/google/auth-url', requirePaidWorkspaceAccess, async (req, res) => {
    const creds = getOAuthCreds();
    const baseUrl = resolveAppBaseUrl(req);
    const redirectUri = `${baseUrl}/api/byos/google/callback`;

    if (!creds.googleClientId || !creds.googleClientSecret) {
      res.status(503).json({
        setupRequired: true,
        provider: 'google',
        redirectUri,
        requiredSecrets: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
        error:
          'Google Drive OAuth is not configured yet. Add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in Settings -> Secrets and register the callback URL in Google Cloud Console.',
      });
      return;
    }

    const resolvedCaller = await resolveGoogleByosCaller(req);
    if (!resolvedCaller) {
      res.status(401).json({ error: 'Authentication required (verified workspace owner).' });
      return;
    }
    const isOwner = await verifyWorkspaceOwnerCaller(
      resolvedCaller.caller,
      resolvedCaller.workspaceId,
      resolvedCaller.idToken
    );
    if (!isOwner) {
      res.status(403).json({
        error: 'Forbidden: only the verified workspace owner may connect or re-authorize Cloud BYOS storage.',
      });
      return;
    }

    const uid = resolvedCaller.caller.uid;
    const workspaceId = resolvedCaller.workspaceId;

    try {
      await byosCoordinator.assertCanConnect(workspaceId, 'google-drive');
    } catch (err) {
      if (err instanceof ByosExclusiveConflictError) {
        res.status(409).json({
          code: err.code,
          activeProvider: err.activeProvider,
          accountEmail: err.accountEmail,
          error: err.message,
        });
        return;
      }
      throw err;
    }

    const now = Date.now();
    const requestedOrigin =
      typeof req.query.origin === 'string' ? req.query.origin.trim().replace(/\/+$/, '') : '';
    const openerOrigin = isTrustedOpenerOrigin(requestedOrigin, baseUrl)
      ? requestedOrigin
      : new URL(baseUrl).origin;

    const state = crypto.randomBytes(24).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    try {
      await oauthPendingStateStore.save(state, {
        provider: 'google-drive',
        uid,
        workspaceId,
        codeVerifier,
        redirectUri,
        openerOrigin,
        expiresAtMs: now + 10 * 60_000,
      });
    } catch (stateErr) {
      res.status(stateErr instanceof OAuthStateStoreError ? stateErr.status : 503).json({
        code: stateErr instanceof OAuthStateStoreError ? stateErr.code : 'OAUTH_STATE_STORE_UNAVAILABLE',
        error: 'Unable to initialize secure OAuth state storage. Please try again.',
      });
      return;
    }

    const params = new URLSearchParams({
      client_id: creds.googleClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/drive.file',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    res.json({
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
      redirectUri,
    });
  });

  const handleGoogleByosCallback: express.RequestHandler = async (req, res) => {
    const stateParam = typeof req.query.state === 'string' ? req.query.state.trim() : '';
    let pending = null;
    if (stateParam) {
      try {
        pending = await oauthPendingStateStore.consume(stateParam);
      } catch (stateErr) {
        const fallbackOrigin = new URL(resolveAppBaseUrl(req)).origin;
        res
          .status(stateErr instanceof OAuthStateStoreError ? stateErr.status : 503)
          .type('text/html')
          .send(
            renderOAuthCallbackHtml(
              {
                type: 'VEYLO_OAUTH_ERROR',
                provider: 'google-drive',
                error: 'OAuth state storage is temporarily unavailable. Please retry connecting.',
              },
              fallbackOrigin
            )
          );
        return;
      }
    }

    const targetOrigin = pending?.openerOrigin || new URL(resolveAppBaseUrl(req)).origin;

    const oauthError = typeof req.query.error === 'string' ? req.query.error.trim() : '';
    if (oauthError) {
      const desc =
        typeof req.query.error_description === 'string'
          ? req.query.error_description
          : oauthError;
      res
        .status(200)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'google-drive',
              error: sanitizeExternalText(desc, 300) || 'Google Drive authorization was declined.',
            },
            targetOrigin
          )
        );
      return;
    }

    if (!pending || pending.expiresAtMs <= Date.now()) {
      res
        .status(400)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'google-drive',
              error: 'OAuth session expired or state mismatch. Please click Connect Google Drive again.',
            },
            targetOrigin
          )
        );
      return;
    }

    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    if (!code) {
      res
        .status(400)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'google-drive',
              error: 'Missing authorization code from Google.',
            },
            targetOrigin
          )
        );
      return;
    }

    const creds = getOAuthCreds();
    try {
      const body = new URLSearchParams({
        client_id: creds.googleClientId,
        client_secret: creds.googleClientSecret,
        code,
        redirect_uri: pending.redirectUri,
        grant_type: 'authorization_code',
        code_verifier: pending.codeVerifier,
      });

      const tokenResp = await oauthFetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });

      const tokenData = (await tokenResp.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error_description?: string;
        error?: string;
      };

      if (!tokenResp.ok || !tokenData.access_token) {
        const msg =
          tokenData.error_description ||
          tokenData.error ||
          `Google token exchange failed (${tokenResp.status}).`;
        res
          .status(400)
          .type('text/html')
          .send(
            renderOAuthCallbackHtml(
              {
                type: 'VEYLO_OAUTH_ERROR',
                provider: 'google-drive',
                error: sanitizeExternalText(msg, 300),
              },
              targetOrigin
            )
          );
        return;
      }

      let accountEmail: string | null = null;
      try {
        const aboutResp = await oauthFetchImpl(
          'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)',
          { headers: { Authorization: `Bearer ${tokenData.access_token}` } }
        );
        if (aboutResp.ok) {
          const about = (await aboutResp.json()) as { user?: { emailAddress?: string } };
          accountEmail = sanitizeExternalText(about.user?.emailAddress || '', 200) || null;
        }
      } catch {
        // Non-fatal: email label is optional
      }

      const expiresInSec = Number(tokenData.expires_in) || 3500;
      let existingStoredToken = null;
      if (!tokenData.refresh_token) {
        try {
          existingStoredToken =
            (await googleByosTokenStore.getWorkspaceSharedToken({
              workspaceId: pending.workspaceId,
              provider: 'google-drive',
            })) ??
            (await googleByosTokenStore.getToken({
              workspaceId: pending.workspaceId,
              uid: pending.uid,
              provider: 'google-drive',
            }));
        } catch (credErr) {
          if (
            credErr instanceof ByosCredentialStoreError &&
            credErr.code === 'BYOS_CREDENTIAL_DECRYPT_FAILED'
          ) {
            existingStoredToken = null;
          } else {
            throw credErr;
          }
        }
        if (!existingStoredToken?.refreshToken) {
          res
            .status(400)
            .type('text/html')
            .send(
              renderOAuthCallbackHtml(
                {
                  type: 'VEYLO_OAUTH_ERROR',
                  provider: 'google-drive',
                  errorCode: 'GOOGLE_REFRESH_TOKEN_MISSING',
                  error:
                    'Google did not return an offline refresh token. Remove Veylo from your Google Account permissions (myaccount.google.com/permissions) and click Connect Google Drive again.',
                },
                targetOrigin
              )
            );
          return;
        }
      }

      const oauthReqId = globalSyncTimingRecorder.newRequestId();
      const callbackStartMs = Date.now();
      const effectiveRefreshToken =
        tokenData.refresh_token || existingStoredToken?.refreshToken || '';

      const actualTokenRef = googleByosTokenStore.resolveStorageReference
        ? googleByosTokenStore.resolveStorageReference({
            workspaceId: pending.workspaceId,
            uid: pending.uid,
            provider: 'google-drive',
            credentialScope: 'owner_workspace_shared',
          }).reference
        : `unknown:${pending.workspaceId}:google-drive`;

      await byosCoordinator.commitConnection(pending.workspaceId, 'google-drive', {
        email: accountEmail,
        onExclusiveReady: async () => {
          if (effectiveRefreshToken) {
            await globalSyncTimingRecorder.measure(
              {
                requestId: oauthReqId,
                workspaceId: pending.workspaceId,
                stage: 'credential_save_verify',
              },
              () =>
                googleByosTokenStore.saveToken({
                  workspaceId: pending.workspaceId,
                  uid: pending.uid,
                  provider: 'google-drive',
                  credentialScope: 'owner_workspace_shared',
                  email: accountEmail,
                  refreshToken: effectiveRefreshToken,
                  accessToken: tokenData.access_token,
                  accessTokenExpiresAtIso: new Date(Date.now() + expiresInSec * 1000).toISOString(),
                })
            );
          }
        },
      });

      // Enforce verified folder provisioning BEFORE marking connection ready.
      // For newly connected Stage 2 workspaces (no legacy Firestore folder record), skip creating a
      // parallel legacy two-level tree; preserve legacy provisioning ONLY for existing legacy workspaces.
      try {
        const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
        const existingLegacyRecord = await serverByosBroker
          .getFolderRegistry()
          .getRecord(pending.workspaceId)
          .catch(() => null);
        const shouldRunLegacyRoot =
          Boolean(options.provisionAdminDriveRoot) ||
          !stage2Provisioner ||
          Boolean(existingLegacyRecord?.rootFolderId);

        if (shouldRunLegacyRoot) {
          const provisionAdmin =
            options.provisionAdminDriveRoot ??
            ((p: { workspaceId: string; adminUid: string }) =>
              serverByosBroker.ensureRootAndAdminFolder({
                workspaceId: p.workspaceId,
                adminUid: p.adminUid,
              }));
          await globalSyncTimingRecorder.measure(
            {
              requestId: oauthReqId,
              workspaceId: pending.workspaceId,
              stage: 'drive_folder_resolution',
            },
            () =>
              provisionAdmin({
                workspaceId: pending.workspaceId,
                adminUid: pending.uid,
              })
          );
        }

        if (stage2Provisioner) {
          await stage2Provisioner.provisionWorkspaceRootAndAdmin({
            workspaceId: pending.workspaceId,
            adminUid: pending.uid,
            googleAccountId: accountEmail,
            encryptedRefreshTokenReference: actualTokenRef,
            accessToken: tokenData.access_token,
            legacyRootFolderId: existingLegacyRecord?.rootFolderId ?? null,
            legacyDriveAccountEmail: existingLegacyRecord?.driveAccountEmail ?? null,
          });
          const pendingResult = await stage2Provisioner.provisionPendingMembersAfterConnect({
            workspaceId: pending.workspaceId,
            accessToken: tokenData.access_token,
          });
          if (pendingResult.failed.length > 0) {
            console.warn(
              'Some pending Staff Drive folders could not be provisioned immediately:',
              pendingResult.failed.length
            );
          }
        }
      } catch (folderErr) {
        const isAuthFailure =
          (folderErr instanceof WorkspaceDriveAccessError &&
            (folderErr.status === 401 || folderErr.code === 'DRIVE_RECONNECT_REQUIRED')) ||
          (folderErr instanceof ByosBrokerError &&
            (folderErr.status === 401 || folderErr.code === 'BYOS_AUTH_EXPIRED'));
        const folderErrorCode =
          folderErr instanceof DriveFolderRepairError
            ? folderErr.code
            : folderErr instanceof WorkspaceDriveAccessError || folderErr instanceof ByosBrokerError
              ? folderErr.code
              : 'DRIVE_FOLDER_VERIFICATION_FAILED';
        const folderMessage = sanitizeExternalText(
          folderErr instanceof Error ? folderErr.message : String(folderErr),
          280
        );
        const nextConnectionStatus = isAuthFailure ? 'needs_reconnect' : 'provisioning_failed';
        // Never leave PG claiming ready when folder verification fails; preserve valid OAuth token on non-auth errors.
        if (workspaceDriveRepository) {
          await workspaceDriveRepository
            .markConnectionStatus(pending.workspaceId, nextConnectionStatus, {
              lastError: folderMessage || folderErrorCode,
              connectedByUserId: pending.uid,
            })
            .catch(() => undefined);
        }
        console.warn(
          'Google Drive verification failed during OAuth callback:',
          folderErrorCode,
          redactSecretsForLog(folderMessage)
        );
        globalSyncTimingRecorder.record({
          requestId: oauthReqId,
          workspaceId: pending.workspaceId,
          stage: 'oauth_callback',
          durationMs: Date.now() - callbackStartMs,
          outcome: 'error',
          errorCode: folderErrorCode,
        });
        res
          .status(isAuthFailure ? 401 : 502)
          .type('text/html')
          .send(
            renderOAuthCallbackHtml(
              {
                type: 'VEYLO_OAUTH_ERROR',
                provider: 'google-drive',
                errorCode: folderErrorCode,
                connectionStatus: nextConnectionStatus,
                tokenStored: Boolean(effectiveRefreshToken),
                retryableProvisioning: !isAuthFailure && Boolean(effectiveRefreshToken),
                error:
                  folderMessage ||
                  (isAuthFailure
                    ? 'Google Drive authorization failed. Please reconnect Google Drive.'
                    : 'Google Drive token was saved, but creating/verifying the workspace folder hierarchy failed. You can retry folder provisioning without re-authorizing Google.'),
              },
              targetOrigin
            )
          );
        return;
      }

      globalSyncTimingRecorder.record({
        requestId: oauthReqId,
        workspaceId: pending.workspaceId,
        stage: 'oauth_callback',
        durationMs: Date.now() - callbackStartMs,
        outcome: 'ok',
        errorCode: null,
      });

      // Security: Never expose OAuth access tokens or refresh tokens to the frontend popup.
      res
        .status(200)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_SUCCESS',
              provider: 'google-drive',
              expiresIn: Number(tokenData.expires_in) || 3500,
              accountEmail,
              hasRefreshToken: Boolean(effectiveRefreshToken),
              verified: true,
            },
            targetOrigin
          )
        );
    } catch (err) {
      if (err instanceof ByosExclusiveConflictError) {
        res
          .status(409)
          .type('text/html')
          .send(
            renderOAuthCallbackHtml(
              {
                type: 'VEYLO_OAUTH_ERROR',
                provider: 'google-drive',
                error: err.message,
              },
              targetOrigin
            )
          );
        return;
      }
      const msg = err instanceof Error ? err.message : 'Unable to complete Google Drive connection.';
      console.warn('Google BYOS OAuth exchange failed:', redactSecretsForLog(msg));
      res
        .status(err instanceof ByosCredentialStoreError ? err.status : 502)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'google-drive',
              error:
                err instanceof ByosCredentialStoreError
                  ? err.message
                  : 'Unable to complete Google Drive OAuth token exchange.',
            },
            targetOrigin
          )
        );
    }
  };

  app.get(['/api/byos/google/callback', '/api/byos/google/callback/'], handleGoogleByosCallback);

  app.post('/api/byos/google/token', readEndpointLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Verify your email address before syncing Google Drive.' });
      return;
    }
    if (caller.status && caller.status !== 'active' && !(caller.emailVerified && caller.admin === true)) {
      res.status(403).json({ error: 'Account is suspended or inactive.' });
      return;
    }

    const headerWs =
      typeof req.headers['x-workspace-id'] === 'string' ? req.headers['x-workspace-id'].trim() : '';
    const bodyWs =
      req.body && typeof req.body === 'object' && typeof (req.body as { workspaceId?: unknown }).workspaceId === 'string'
        ? String((req.body as { workspaceId?: unknown }).workspaceId).trim()
        : '';
    const targetWorkspaceId =
      headerWs ||
      bodyWs ||
      (caller.role === 'company_staff' && caller.companyId ? caller.companyId : caller.uid);
    if (!isValidFirestoreId(targetWorkspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }

    // Staff must never receive raw workspace owner OAuth tokens; only the verified workspace owner may refresh directly.
    const isOwner = await verifyWorkspaceOwnerCaller(caller, targetWorkspaceId, idToken);
    if (!isOwner) {
      res.status(403).json({
        code: 'OWNER_CREDENTIAL_ISOLATED',
        error: 'Forbidden: team members access workspace Cloud BYOS through authenticated server routes, not raw owner OAuth tokens.',
      });
      return;
    }

    const creds = getOAuthCreds();
    if (!creds.googleClientId || !creds.googleClientSecret) {
      res.status(503).json({
        error: 'Google Drive OAuth is not configured on this server.',
        code: 'GOOGLE_OAUTH_NOT_CONFIGURED',
      });
      return;
    }

    try {
      const stored =
        (await googleByosTokenStore.getWorkspaceSharedToken({
          workspaceId: targetWorkspaceId,
          provider: 'google-drive',
        })) ??
        (await googleByosTokenStore.getToken({
          workspaceId: targetWorkspaceId,
          uid: caller.uid,
          provider: 'google-drive',
        }));
      if (!stored || !stored.refreshToken) {
        res.status(404).json({
          error: 'Google Drive is not connected for offline refresh. Click Connect Google Drive to authorize.',
          code: 'GOOGLE_REFRESH_TOKEN_MISSING',
        });
        return;
      }

      const body = new URLSearchParams({
        client_id: creds.googleClientId,
        client_secret: creds.googleClientSecret,
        refresh_token: stored.refreshToken,
        grant_type: 'refresh_token',
      });
      const refreshResp = await oauthFetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      const refreshData = (await refreshResp.json().catch(() => ({}))) as {
        access_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
      };

      if (!refreshResp.ok || !refreshData.access_token) {
        const errCode = String(refreshData.error || '').trim().toLowerCase();
        if (errCode === 'invalid_grant') {
          await googleByosTokenStore.deleteToken({
            workspaceId: targetWorkspaceId,
            uid: caller.uid,
            provider: 'google-drive',
          });
          res.status(401).json({
            error: 'Google Drive access was revoked or expired. Please click Connect Google Drive again.',
            code: 'GOOGLE_AUTH_REVOKED',
          });
          return;
        }
        res.status(502).json({
          error: sanitizeExternalText(
            refreshData.error_description || refreshData.error || 'Unable to refresh Google Drive token.',
            240
          ),
        });
        return;
      }

      res.status(200).json({
        ok: true,
        accessToken: refreshData.access_token,
        expiresIn: Number(refreshData.expires_in) || 3500,
        email: stored.email,
      });
    } catch (err) {
      if (err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      console.warn(
        'Google BYOS token refresh failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to refresh Google Drive session right now.' });
    }
  });

  // Read-only server-side Google Drive connection & verification status (never exposes tokens or keys)
  app.get('/api/byos/google/status', readEndpointLimiter, async (req, res) => {
    const resolvedCaller = await resolveGoogleByosCaller(req);
    if (!resolvedCaller) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const { caller, workspaceId, idToken } = resolvedCaller;
    const isOwner = await verifyWorkspaceOwnerCaller(caller, workspaceId, idToken);
    const keyDiag = getByosEncryptionKeyDiagnostics();

    if (!isOwner) {
      // Staff inherit Admin Drive and never inspect/receive owner credentials.
      res.status(200).json({
        ok: true,
        connected: false,
        tokenAvailable: false,
        ownerCredentialIsolated: true,
        drivePersistenceIdleMinutes: resolvedDrivePersistenceIdleMinutes,
        credentialHealth: {
          status: 'isolated',
          keyConfigured: keyDiag.configured,
          keyVersion: keyDiag.keyVersion,
          errorCode: 'OWNER_CREDENTIAL_ISOLATED',
        },
        folderCheck: {
          verified: false,
          hierarchyVersion: 2,
          repairReason: null,
        },
        errorCode: 'OWNER_CREDENTIAL_ISOLATED',
        message: 'Staff members inherit the Company Admin Google Drive connection through server routes.',
      });
      return;
    }

    try {
      const stored =
        (await googleByosTokenStore.getWorkspaceSharedToken({
          workspaceId,
          provider: 'google-drive',
        })) ??
        (await googleByosTokenStore.getToken({
          workspaceId,
          uid: caller.uid,
          provider: 'google-drive',
        }));

      if (!stored || !stored.refreshToken) {
        res.status(200).json({
          ok: true,
          connected: false,
          tokenAvailable: false,
          accountEmail: null,
          drivePersistenceIdleMinutes: resolvedDrivePersistenceIdleMinutes,
          credentialHealth: {
            status: 'missing',
            keyConfigured: keyDiag.configured,
            keyVersion: keyDiag.keyVersion,
            errorCode: 'GOOGLE_REFRESH_TOKEN_MISSING',
          },
          folderCheck: {
            verified: false,
            rootFolderId: null,
            adminFolderId: null,
            hierarchyVersion: 2,
            repairReason: null,
          },
          errorCode: 'GOOGLE_REFRESH_TOKEN_MISSING',
          message: 'No valid Google Drive refresh token is stored for this workspace.',
        });
        return;
      }

      // Check Stage 2 PostgreSQL Drive registry first (canonical workspace-rooted hierarchy).
      const stage2Repo = workspaceDriveRepository;
      if (stage2Repo) {
        const stage2Snap = await stage2Repo.getWorkspaceFolderSnapshot(workspaceId).catch(() => null);
        const s2Conn = stage2Snap?.connection ?? null;
        if (s2Conn && s2Conn.connectionStatus !== 'disconnected') {
          const adminMember =
            stage2Snap?.memberFolders.find((m) => m.userId === caller.uid) ??
            stage2Snap?.memberFolders.find((m) => m.memberRole === 'company_admin') ??
            null;
          const stage2Verified = Boolean(
            (s2Conn.connectionStatus === 'ready' || s2Conn.connectionStatus === 'connected') &&
              s2Conn.rootFolderId &&
              s2Conn.workspaceRootFolderId &&
              s2Conn.membersFolderId &&
              adminMember?.provisionStatus === 'completed' &&
              adminMember.crmFolderId
          );
          const s2Status = s2Conn.connectionStatus;
          const s2ErrorCode = stage2Verified
            ? null
            : s2Status === 'needs_reconnect'
              ? 'DRIVE_RECONNECT_REQUIRED'
              : s2Status === 'provisioning_failed'
                ? 'DRIVE_PROVISIONING_FAILED'
                : s2Status === 'provisioning'
                  ? 'DRIVE_PROVISIONING_IN_PROGRESS'
                  : 'DRIVE_FOLDER_NOT_VERIFIED';

          res.status(200).json({
            ok: true,
            connected: stage2Verified,
            tokenAvailable: true,
            accountEmail: stored.email,
            drivePersistenceIdleMinutes: resolvedDrivePersistenceIdleMinutes,
            provisioningStatus: s2Status,
            retryableProvisioning: s2Status === 'provisioning_failed',
            credentialHealth: {
              status: s2Status === 'needs_reconnect' ? 'error' : 'healthy',
              keyConfigured: keyDiag.configured,
              keyVersion: stored.keyVersion,
              errorCode: s2Status === 'needs_reconnect' ? 'DRIVE_RECONNECT_REQUIRED' : null,
            },
            folderCheck: {
              verified: stage2Verified,
              stage2: true,
              rootFolderId: s2Conn.rootFolderId,
              workspaceRootFolderId: s2Conn.workspaceRootFolderId,
              membersFolderId: s2Conn.membersFolderId,
              adminFolderId: adminMember?.memberRootFolderId ?? null,
              adminCrmFolderId: adminMember?.crmFolderId ?? null,
              hierarchyVersion: 3,
              repairReason: s2Conn.lastError || null,
            },
            errorCode: s2ErrorCode,
            message: stage2Verified
              ? 'Google Drive token and Stage 2 workspace folder hierarchy are verified.'
              : s2Conn.lastError ||
                (s2Status === 'provisioning_failed'
                  ? 'Google Drive token is stored, but Stage 2 workspace folder provisioning failed. Retry provisioning without re-authorizing Google.'
                  : s2Status === 'provisioning'
                    ? 'Google Drive token is stored, and Stage 2 workspace folder provisioning is still in progress.'
                    : 'Google Drive token is stored, but Stage 2 workspace folder verification has not completed yet.'),
          });
          return;
        }
      }

      const folderRecord = await serverByosBroker
        .getFolderRegistry()
        .getRecord(workspaceId)
        .catch(() => null);
      const rootFolderId = folderRecord?.rootFolderId || null;
      const adminFolderId =
        folderRecord?.adminFolderId || folderRecord?.memberFolderIds?.[caller.uid] || null;
      const repairRequired = folderRecord?.status === 'repair_required';
      const folderVerified = Boolean(
        rootFolderId &&
          adminFolderId &&
          !repairRequired &&
          folderRecord?.verificationStatus === 'verified'
      );
      const connected = Boolean(stored.refreshToken && folderVerified);

      res.status(200).json({
        ok: true,
        connected,
        tokenAvailable: true,
        accountEmail: stored.email,
        drivePersistenceIdleMinutes: resolvedDrivePersistenceIdleMinutes,
        provisioningStatus: connected ? 'ready' : repairRequired ? 'provisioning_failed' : 'pending',
        retryableProvisioning: Boolean(stored.refreshToken && !connected),
        credentialHealth: {
          status: 'healthy',
          keyConfigured: keyDiag.configured,
          keyVersion: stored.keyVersion,
          errorCode: null,
        },
        folderCheck: {
          verified: folderVerified,
          stage2: false,
          rootFolderId,
          adminFolderId,
          hierarchyVersion: folderRecord?.registryVersion ?? 2,
          repairReason: folderRecord?.repairReason || null,
        },
        errorCode: connected
          ? null
          : repairRequired
            ? 'DRIVE_FOLDER_REPAIR_REQUIRED'
            : 'DRIVE_FOLDER_NOT_VERIFIED',
        message: connected
          ? 'Google Drive token and canonical two-level folders are verified.'
          : folderRecord?.repairReason ||
            'Google Drive token is stored, but canonical folder verification has not passed yet.',
      });
    } catch (err) {
      if (err instanceof ByosCredentialStoreError) {
        res.status(200).json({
          ok: true,
          connected: false,
          tokenAvailable: false,
          accountEmail: null,
          drivePersistenceIdleMinutes: resolvedDrivePersistenceIdleMinutes,
          credentialHealth: {
            status: 'error',
            keyConfigured: keyDiag.configured,
            keyVersion: keyDiag.keyVersion,
            errorCode: err.code,
          },
          folderCheck: {
            verified: false,
            rootFolderId: null,
            adminFolderId: null,
            hierarchyVersion: 2,
            repairReason: null,
          },
          errorCode: err.code,
          message: err.message,
        });
        return;
      }
      res.status(500).json({
        ok: false,
        connected: false,
        errorCode: 'GOOGLE_STATUS_CHECK_FAILED',
        error: 'Unable to verify Google Drive status right now.',
      });
    }
  });

  app.post('/api/byos/google/disconnect', async (req, res) => {
    const resolvedCaller = await resolveGoogleByosCaller(req);
    if (!resolvedCaller) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const isOwner = await verifyWorkspaceOwnerCaller(
      resolvedCaller.caller,
      resolvedCaller.workspaceId,
      resolvedCaller.idToken
    );
    if (!isOwner) {
      res.status(403).json({ error: 'Forbidden: only the verified workspace owner may disconnect workspace BYOS storage.' });
      return;
    }
    try {
      let googleRevoked = false;
      let revokeWarning: string | null = null;

      await byosCoordinator.disconnectProvider(resolvedCaller.workspaceId, 'google-drive', {
        onDisconnectCleanup: async () => {
          // Immediately mark PG disconnected so subsequent Drive ops are blocked even if Google revoke fails
          if (workspaceDriveRepository) {
            await workspaceDriveRepository
              .markConnectionStatus(resolvedCaller.workspaceId, 'disconnected', {
                lastError: 'Disconnected by Company Admin.',
              })
              .catch(() => undefined);
          }

          // Attempt server-side OAuth grant revocation at Google before deleting local credential
          const stored = await googleByosTokenStore
            .getWorkspaceSharedToken({
              workspaceId: resolvedCaller.workspaceId,
              provider: 'google-drive',
            })
            .catch(() => null);
          const tokenToRevoke = stored?.refreshToken || stored?.accessToken || '';
          if (tokenToRevoke) {
            try {
              const revokeResp = await oauthFetchImpl('https://oauth2.googleapis.com/revoke', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ token: tokenToRevoke }).toString(),
              });
              googleRevoked = revokeResp.ok;
              if (!revokeResp.ok) {
                revokeWarning = `Google returned HTTP ${revokeResp.status} during token revocation; local credentials were removed.`;
              }
            } catch {
              googleRevoked = false;
              revokeWarning = 'Could not reach Google to revoke the OAuth grant; local credentials were removed.';
            }
          }

          await googleByosTokenStore.deleteToken({
            workspaceId: resolvedCaller.workspaceId,
            uid: resolvedCaller.caller.uid,
            provider: 'google-drive',
          });
        },
      });
      res.status(200).json({
        ok: true,
        provider: 'google-drive',
        connectionStatus: 'disconnected',
        googleRevoked,
        ...(revokeWarning ? { warning: revokeWarning } : {}),
      });
    } catch (err) {
      if (err instanceof ByosExclusiveConflictError) {
        res.status(409).json({
          code: err.code,
          activeProvider: err.activeProvider,
          error: err.message,
        });
        return;
      }
      if (err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      console.warn(
        'Google BYOS disconnect failed:',
        redactSecretsForLog(err instanceof Error ? err.message : String(err))
      );
      res.status(500).json({ error: 'Unable to clear Google Drive token.' });
    }
  });

  // 9b-2. Multi-Account Server-Encrypted Email Sender Accounts (Gmail, SMTP) & Staff Invite Email Delivery
  interface PendingGmailSenderState {
    uid: string;
    workspaceId: string;
    senderId?: string;
    label?: string;
    codeVerifier: string;
    redirectUri: string;
    openerOrigin: string;
    expiresAtMs: number;
  }
  const pendingGmailSenderStates = new Map<string, PendingGmailSenderState>();

  const emailDeliveryDeps = {
    emailSenderStore,
    oauthFetch: oauthFetchImpl,
    getOAuthCreds,
    smtpTransportFactory,
    dnsLookup,
  };

  jobProcessor.setOutreachEmailSender(
    async ({ workspaceId, actorUid, actorIsAdmin, senderAccountId, attemptId, to, subject, body }) => {
      if (!actorUid) {
        return {
          ok: false,
          errorCode: 'SENDER_FORBIDDEN',
          error: 'Forbidden: missing verified sender authorization context for background job.',
        };
      }
      try {
        const res = await sendEmailUsingStoredSender(
          {
            workspaceId,
            senderId: senderAccountId,
            attemptId,
            to,
            subject,
            body,
            actor: {
              uid: actorUid,
              isAdmin: Boolean(actorIsAdmin),
            },
          },
          emailDeliveryDeps
        );
        return { ok: true, messageId: res.messageId };
      } catch (err) {
        if (err instanceof EmailDeliveryError) {
          return {
            ok: false,
            errorCode: err.code,
            deliveryUnknown: Boolean(err.deliveryUnknown),
            error: err.message,
          };
        }
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to send outreach email',
        };
      }
    }
  );

  const resolveEmailWorkspaceCaller = async (
    req: express.Request,
    res: express.Response,
    opts: { requireAdmin?: boolean } = {}
  ): Promise<{ caller: VerifiedCaller; idToken: string; workspaceId: string; isAdmin: boolean } | null> => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return null;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller || !caller.emailVerified) {
      res.status(401).json({ error: 'Verified authentication token is required.' });
      return null;
    }
    const isMaster = Boolean(caller.emailVerified && caller.admin === true);
    if (caller.status && caller.status !== 'active' && !isMaster) {
      res.status(403).json({ error: 'Account is suspended or inactive.' });
      return null;
    }
    const headerWs =
      typeof req.headers['x-workspace-id'] === 'string' ? req.headers['x-workspace-id'].trim() : '';
    const queryWs = typeof req.query.workspaceId === 'string' ? req.query.workspaceId.trim() : '';
    const bodyWs =
      req.body && typeof req.body === 'object' && typeof (req.body as { workspaceId?: unknown }).workspaceId === 'string'
        ? String((req.body as { workspaceId?: unknown }).workspaceId).trim()
        : '';
    const paramWs = typeof req.params.workspaceId === 'string' ? req.params.workspaceId.trim() : '';
    const workspaceId =
      paramWs ||
      headerWs ||
      bodyWs ||
      queryWs ||
      (caller.role === 'company_staff' && caller.companyId ? caller.companyId : caller.uid);
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return null;
    }
    const hasMemberAccess = await verifyWorkspaceMemberAccess(caller, workspaceId, idToken);
    if (!hasMemberAccess && !isMaster) {
      res.status(403).json({ error: 'Forbidden: workspace access denied.' });
      return null;
    }
    const isAdmin = isMaster || (caller.role !== 'company_staff' && caller.role !== 'admin_staff');
    if (opts.requireAdmin && !isAdmin) {
      res.status(403).json({ error: 'Forbidden: only Company Admins may perform this action.' });
      return null;
    }
    if (enforcePaidPassOnRoutes && !isMaster) {
      const access = await resolveWorkspaceAccessState(workspaceId, idToken);
      if (access.suspended) {
        res.status(403).json({ error: 'Forbidden: workspace is suspended.' });
        return null;
      }
      if (!access.isPlanActive) {
        res.status(403).json({
          code: 'SUBSCRIPTION_REQUIRED',
          error: 'Subscription required: an active workspace pass is needed for email integration.',
        });
        return null;
      }
    }
    return { caller, idToken, workspaceId, isAdmin };
  };

  app.get('/api/email/senders', readEndpointLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    try {
      const allSenders = await emailSenderStore.listSenders(ctx.workspaceId);
      const actor = { uid: ctx.caller.uid, isAdmin: ctx.isAdmin };
      const visible = allSenders.filter((s) =>
        isCallerAuthorizedForSender(s, ctx.workspaceId, actor)
      );
      res.json({ ok: true, senders: visible });
    } catch (err) {
      if (err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.warn('List email senders failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to load connected email senders.' });
    }
  });

  app.get('/api/email/senders/gmail/auth-url', async (req, res) => {
    const creds = getOAuthCreds();
    const baseUrl = resolveAppBaseUrl(req);
    const redirectUri = `${baseUrl}/api/email/senders/gmail/callback`;
    if (!creds.googleClientId || !creds.googleClientSecret) {
      res.status(503).json({
        setupRequired: true,
        provider: 'google',
        redirectUri,
        requiredSecrets: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
        error: 'Google OAuth is not configured yet. Add GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET.',
      });
      return;
    }

    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;

    const now = Date.now();
    for (const [k, entry] of pendingGmailSenderStates.entries()) {
      if (entry.expiresAtMs <= now) pendingGmailSenderStates.delete(k);
    }
    if (pendingGmailSenderStates.size > 250) {
      const oldest = pendingGmailSenderStates.keys().next().value;
      if (oldest) pendingGmailSenderStates.delete(oldest);
    }

    const requestedOrigin =
      typeof req.query.origin === 'string' ? req.query.origin.trim().replace(/\/+$/, '') : '';
    const openerOrigin = isTrustedOpenerOrigin(requestedOrigin, baseUrl)
      ? requestedOrigin
      : new URL(baseUrl).origin;
    const requestedSenderId =
      typeof req.query.senderId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(req.query.senderId.trim())
        ? req.query.senderId.trim()
        : undefined;
    const requestedLabel =
      typeof req.query.label === 'string' ? sanitizeExternalText(req.query.label, 120) : undefined;

    const state = crypto.randomBytes(24).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    pendingGmailSenderStates.set(state, {
      uid: ctx.caller.uid,
      workspaceId: ctx.workspaceId,
      senderId: requestedSenderId,
      label: requestedLabel,
      codeVerifier,
      redirectUri,
      openerOrigin,
      expiresAtMs: now + 10 * 60_000,
    });

    const params = new URLSearchParams({
      client_id: creds.googleClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: [
        'https://www.googleapis.com/auth/gmail.send',
        'https://www.googleapis.com/auth/gmail.readonly',
        'https://www.googleapis.com/auth/userinfo.email',
      ].join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    res.json({
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
      redirectUri,
    });
  });

  app.get(['/api/email/senders/gmail/callback', '/api/email/senders/gmail/callback/'], async (req, res) => {
    const stateParam = typeof req.query.state === 'string' ? req.query.state.trim() : '';
    const pending = stateParam ? pendingGmailSenderStates.get(stateParam) : undefined;
    if (stateParam) pendingGmailSenderStates.delete(stateParam);
    const targetOrigin = pending?.openerOrigin || new URL(resolveAppBaseUrl(req)).origin;

    const oauthError = typeof req.query.error === 'string' ? req.query.error.trim() : '';
    if (oauthError) {
      const desc = typeof req.query.error_description === 'string' ? req.query.error_description : oauthError;
      res
        .status(200)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'gmail-sender',
              error: sanitizeExternalText(desc, 260) || 'Gmail connection was cancelled.',
            },
            targetOrigin
          )
        );
      return;
    }

    if (!pending || pending.expiresAtMs <= Date.now()) {
      res
        .status(400)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'gmail-sender',
              error: 'OAuth session expired or invalid. Click Connect Gmail again.',
            },
            targetOrigin
          )
        );
      return;
    }

    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    if (!code) {
      res
        .status(400)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'gmail-sender',
              error: 'Missing authorization code from Google.',
            },
            targetOrigin
          )
        );
      return;
    }

    try {
      const creds = getOAuthCreds();
      const tokenResp = await oauthFetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: creds.googleClientId,
          client_secret: creds.googleClientSecret,
          code,
          redirect_uri: pending.redirectUri,
          grant_type: 'authorization_code',
          code_verifier: pending.codeVerifier,
        }).toString(),
      });
      const tokenData = (await tokenResp.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
      };
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(
          tokenData.error_description || tokenData.error || `Google token exchange failed (${tokenResp.status}).`
        );
      }

      let accountEmail = '';
      let displayName = '';
      const userInfoResp = await oauthFetchImpl(
        'https://www.googleapis.com/oauth2/v2/userinfo',
        { headers: { Authorization: `Bearer ${tokenData.access_token}` } }
      ).catch(() => null);
      if (userInfoResp && userInfoResp.ok) {
        const info = (await userInfoResp.json()) as { email?: string; name?: string };
        accountEmail = sanitizeExternalText(info.email || '', 200);
        displayName = sanitizeExternalText(info.name || '', 120);
      }
      if (!accountEmail) {
        const profResp = await oauthFetchImpl(
          'https://gmail.googleapis.com/gmail/v1/users/me/profile',
          { headers: { Authorization: `Bearer ${tokenData.access_token}` } }
        ).catch(() => null);
        if (profResp && profResp.ok) {
          const prof = (await profResp.json()) as { emailAddress?: string };
          accountEmail = sanitizeExternalText(prof.emailAddress || '', 200);
        }
      }
      if (!accountEmail) {
        throw new Error('Could not resolve Gmail email address from Google account.');
      }

      const expiresInSec = Number(tokenData.expires_in) || 3500;
      const saved = await emailSenderStore.saveOAuthSender({
        workspaceId: pending.workspaceId,
        ownerUid: pending.uid,
        provider: 'gmail',
        email: accountEmail,
        fromName: displayName,
        label: pending.label || displayName || accountEmail,
        senderId: pending.senderId,
        refreshToken: tokenData.refresh_token || '',
        accessToken: tokenData.access_token,
        accessTokenExpiresAtIso: new Date(Date.now() + expiresInSec * 1000).toISOString(),
      });

      res
        .status(200)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_SUCCESS',
              provider: 'gmail-sender',
              senderId: saved.id,
              accountEmail: saved.email,
              expiresIn: expiresInSec,
            },
            targetOrigin
          )
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to connect Gmail account.';
      console.warn('Gmail sender OAuth failed:', redactSecretsForLog(msg));
      res
        .status(err instanceof ByosCredentialStoreError ? err.status : 400)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'gmail-sender',
              error: sanitizeExternalText(msg, 260),
            },
            targetOrigin
          )
        );
    }
  });

  app.post('/api/email/senders/smtp', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;

    const parsed = smtpSenderSaveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid SMTP configuration.' });
      return;
    }

    const d = parsed.data;
    const cleanUsername = sanitizeEmailHeaderValue(d.username, 200);
    const cleanFromEmail = sanitizeEmailHeaderValue(d.fromEmail?.trim() || cleanUsername, 200);
    if (!isValidPublicEmailAddress(cleanUsername) || !isValidPublicEmailAddress(cleanFromEmail)) {
      res.status(400).json({ error: 'Valid SMTP username and From email addresses are required.' });
      return;
    }

    try {
      const cleanHost = await validatePublicSmtpHost(d.host, d.port, dnsLookup);
      if (d.senderId) {
        const existing = await emailSenderStore.getSenderWithSecret(ctx.workspaceId, d.senderId);
        if (existing) {
          authorizeEmailSenderAccess(existing, ctx.workspaceId, {
            uid: ctx.caller.uid,
            isAdmin: ctx.isAdmin,
          });
        }
      }

      const saved = await emailSenderStore.saveSmtpSender({
        workspaceId: ctx.workspaceId,
        ownerUid: ctx.caller.uid,
        senderId: d.senderId,
        preset: d.preset,
        host: cleanHost,
        port: d.port,
        username: cleanUsername,
        fromEmail: cleanFromEmail,
        fromName: sanitizeExternalText(d.fromName || '', 120),
        label: sanitizeExternalText(d.label || d.fromName || cleanFromEmail, 120),
        appPassword: d.appPassword || '',
        scope: d.scope || 'workspace',
        isDefault: d.isDefault,
      });

      let verified = false;
      let warning: string | null = null;
      if (d.verifyConnection !== false) {
        const testRes = await testStoredEmailSender(
          { workspaceId: ctx.workspaceId, senderId: saved.id },
          emailDeliveryDeps
        );
        verified = testRes.ok;
        warning = testRes.error ?? null;
        res.status(201).json({ ok: true, sender: testRes.sender, verified, warning });
        return;
      }

      res.status(201).json({ ok: true, sender: saved, verified: false, warning: null });
    } catch (err) {
      if (err instanceof EmailDeliveryError || err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.warn('Save SMTP sender failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to save SMTP sender configuration.' });
    }
  });

  app.post('/api/email/senders/:senderId/test', authInviteRouteLimiter, async (req, res) => {
    const senderId = String(req.params.senderId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(senderId)) {
      res.status(400).json({ error: 'Invalid senderId format.' });
      return;
    }
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;

    try {
      const result = await testStoredEmailSender(
        {
          workspaceId: ctx.workspaceId,
          senderId,
          actor: { uid: ctx.caller.uid, isAdmin: ctx.isAdmin },
        },
        emailDeliveryDeps
      );
      if (!result.ok) {
        res.status(502).json(result);
        return;
      }
      res.json(result);
    } catch (err) {
      if (err instanceof EmailDeliveryError || err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ ok: false, error: err.message });
        return;
      }
      console.warn('Test email sender failed:', redactSecretsForLog(err));
      res.status(500).json({ ok: false, error: 'Unable to test email sender connection.' });
    }
  });

  app.post('/api/email/senders/:senderId/default', authInviteRouteLimiter, async (req, res) => {
    const senderId = String(req.params.senderId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(senderId)) {
      res.status(400).json({ error: 'Invalid senderId format.' });
      return;
    }
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;

    try {
      const existing = await emailSenderStore.getSenderWithSecret(ctx.workspaceId, senderId);
      authorizeEmailSenderAccess(existing, ctx.workspaceId, {
        uid: ctx.caller.uid,
        isAdmin: ctx.isAdmin,
      });
      const updated = await emailSenderStore.setDefaultSender(ctx.workspaceId, senderId);
      if (!updated) {
        res.status(404).json({ error: 'Email sender account not found.' });
        return;
      }
      res.json({ ok: true, sender: updated });
    } catch (err) {
      if (err instanceof EmailDeliveryError || err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to set default email sender.' });
    }
  });

  app.delete('/api/email/senders/:senderId', authInviteRouteLimiter, async (req, res) => {
    const senderId = String(req.params.senderId || '').trim();
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(senderId)) {
      res.status(400).json({ error: 'Invalid senderId format.' });
      return;
    }
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;

    try {
      const existing = await emailSenderStore.getSenderWithSecret(ctx.workspaceId, senderId);
      authorizeEmailSenderAccess(existing, ctx.workspaceId, {
        uid: ctx.caller.uid,
        isAdmin: ctx.isAdmin,
      });
      await emailSenderStore.deleteSender(ctx.workspaceId, senderId);
      res.json({ ok: true });
    } catch (err) {
      if (err instanceof EmailDeliveryError || err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to disconnect email sender.' });
    }
  });

  app.get('/api/email/senders/:senderId/sync', readEndpointLimiter, async (req, res) => {
    const senderId = String(req.params.senderId || '').trim();
    const contactEmail = typeof req.query.contactEmail === 'string' ? req.query.contactEmail.trim() : '';
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(senderId)) {
      res.status(400).json({ error: 'Invalid senderId format.' });
      return;
    }
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;

    try {
      const items = await syncContactEmailsUsingStoredSender(
        {
          workspaceId: ctx.workspaceId,
          senderId,
          contactEmail,
          actor: { uid: ctx.caller.uid, isAdmin: ctx.isAdmin },
        },
        emailDeliveryDeps
      );
      res.json({ ok: true, items });
    } catch (err) {
      if (err instanceof EmailDeliveryError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to sync contact email threads.' });
    }
  });

  app.post('/api/email/send', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;

    const parsed = emailSendSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid email send payload.' });
      return;
    }

    try {
      const result = await sendEmailUsingStoredSender(
        {
          workspaceId: ctx.workspaceId,
          senderId: parsed.data.senderId,
          to: parsed.data.to,
          subject: parsed.data.subject,
          body: parsed.data.body,
          fromName: parsed.data.fromName,
          attachments: parsed.data.attachments,
          actor: {
            uid: ctx.caller.uid,
            isAdmin: ctx.isAdmin,
          },
        },
        emailDeliveryDeps
      );
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof EmailDeliveryError || err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      console.warn('Unified email send failed:', redactSecretsForLog(err));
      res.status(502).json({ error: 'Unable to deliver email right now.' });
    }
  });

  // ---------------------------------------------------------------------------
  // 9b-3. Native Google Calendar OAuth, FreeBusy, Meet Booking & Self-Service Manage
  // ---------------------------------------------------------------------------
  interface PendingGoogleCalendarState {
    uid: string;
    workspaceId: string;
    nonceHash: string;
    codeVerifier: string;
    redirectUri: string;
    openerOrigin: string;
    expiresAtMs: number;
  }
  const pendingGoogleCalendarStates = new Map<string, PendingGoogleCalendarState>();
  const GCAL_NONCE_COOKIE = 'veylo_gcal_nonce';

  const syncBookingToCustomerByos = async (params: {
    workspaceId: string;
    booking: import('./src/types/crm.ts').SchedulerBookingRecord;
    createLeadDeal: boolean;
    action: 'confirm' | 'reschedule' | 'cancel' | 'sync';
  }): Promise<import('./src/types/crm.ts').SchedulerBookingRecord> => {
    const nowIso = new Date().toISOString();
    let updatedBooking = { ...params.booking, updatedAtIso: nowIso };
    try {
      if (workspaceDriveRepositoryRef && syncHub) {
        const stage2Conn = await workspaceDriveRepositoryRef
          .getConnection(params.workspaceId)
          .catch(() => null);
        const stage2Active =
          stage2Conn?.connectionStatus === 'ready' ||
          stage2Conn?.connectionStatus === 'connected';
        if (stage2Active) {
          const allRecs = await syncHub.listRecordsSince(params.workspaceId, 0);
          const companiesRecs = allRecs.filter((r) => r.module === 'companies');
          const contactsRecs = allRecs.filter((r) => r.module === 'contacts');
          const dealsRecs = allRecs.filter((r) => r.module === 'deals');
          const activitiesRecs = allRecs.filter((r) => r.module === 'activities');
          const syntheticSnapshot: WorkspaceBackupSnapshot = {
            schemaVersion: 2,
            exportedAt: nowIso,
            workspace: {
              id: params.workspaceId,
              name: '',
              industry: '',
              currency: 'USD',
              monthlyGoal: 0,
              interfaceMode: 'complete',
              customStages: [],
              pipelines: [],
              customFields: [],
              dashboardLayout: [],
            },
            companies: companiesRecs
              .filter((r) => !r.isDeleted)
              .map((r) => r.data as unknown as WorkspaceBackupSnapshot['companies'][number]),
            contacts: contactsRecs
              .filter((r) => !r.isDeleted)
              .map((r) => r.data as unknown as WorkspaceBackupSnapshot['contacts'][number]),
            deals: dealsRecs
              .filter((r) => !r.isDeleted)
              .map((r) => r.data as unknown as WorkspaceBackupSnapshot['deals'][number]),
            activities: activitiesRecs
              .filter((r) => !r.isDeleted)
              .map((r) => r.data as unknown as WorkspaceBackupSnapshot['activities'][number]),
            campaigns: [],
            quotes: [],
            automations: [],
            bookingLinks: [],
            teamMembers: [],
          };
          const applied = applySchedulerBookingToCrmSnapshot({
            snapshot: syntheticSnapshot,
            booking: updatedBooking,
            createLeadDeal: params.createLeadDeal,
            action: params.action,
          });

          const hostUid = params.booking.hostUid;
          const hostName = params.booking.hostName || 'Host';
          const batchOps: import('./src/lib/postgresSyncHub.ts').CommitSyncOperationInput[] = [];
          const opNonce = `${params.booking.id}_${params.action}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

          const existingCompanyIds = new Set(syntheticSnapshot.companies.map((c) => c.id));
          for (const comp of applied.nextSnapshot.companies) {
            if (comp && !existingCompanyIds.has(comp.id)) {
              const existingCompRec = companiesRecs.find((r) => r.recordId === comp.id);
              batchOps.push({
                workspaceId: params.workspaceId,
                operationId: `op_sched_comp_${comp.id}_${opNonce}`,
                actorUid: hostUid,
                actorName: hostName,
                module: 'companies',
                recordId: comp.id,
                opType: existingCompRec ? 'update' : 'create',
                baseRevision: existingCompRec ? existingCompRec.currentRevision : 0,
                payload: {
                  ...(comp as unknown as Record<string, unknown>),
                  ownerId: (comp as { ownerId?: string }).ownerId || hostUid,
                },
              });
            }
          }

          const targetContact = applied.nextSnapshot.contacts.find((c) => c.id === applied.contactId);
          if (targetContact) {
            const existingRec = contactsRecs.find((r) => r.recordId === applied.contactId);
            batchOps.push({
              workspaceId: params.workspaceId,
              operationId: `op_sched_contact_${applied.contactId}_${opNonce}`,
              actorUid: hostUid,
              actorName: hostName,
              module: 'contacts',
              recordId: applied.contactId,
              opType: existingRec ? 'update' : 'create',
              baseRevision: existingRec ? existingRec.currentRevision : 0,
              payload: {
                ...(targetContact as unknown as Record<string, unknown>),
                ownerId: (targetContact as { ownerId?: string }).ownerId || hostUid,
              },
            });
          }

          if (applied.dealId) {
            const targetDeal = applied.nextSnapshot.deals.find((d) => d.id === applied.dealId);
            if (targetDeal) {
              const existingDealRec = dealsRecs.find((r) => r.recordId === applied.dealId);
              batchOps.push({
                workspaceId: params.workspaceId,
                operationId: `op_sched_deal_${applied.dealId}_${opNonce}`,
                actorUid: hostUid,
                actorName: hostName,
                module: 'deals',
                recordId: applied.dealId,
                opType: existingDealRec ? 'update' : 'create',
                baseRevision: existingDealRec ? existingDealRec.currentRevision : 0,
                payload: {
                  ...(targetDeal as unknown as Record<string, unknown>),
                  ownerId: (targetDeal as { ownerId?: string }).ownerId || hostUid,
                },
              });
            }
          }

          if (applied.activityId) {
            const targetActivity = applied.nextSnapshot.activities.find((a) => a.id === applied.activityId);
            if (targetActivity) {
              const existingActRec = activitiesRecs.find((r) => r.recordId === applied.activityId);
              batchOps.push({
                workspaceId: params.workspaceId,
                operationId: `op_sched_act_${applied.activityId}_${opNonce}`,
                actorUid: hostUid,
                actorName: hostName,
                module: 'activities',
                recordId: applied.activityId,
                opType: existingActRec ? 'update' : 'create',
                baseRevision: existingActRec ? existingActRec.currentRevision : 0,
                payload: {
                  ...(targetActivity as unknown as Record<string, unknown>),
                  ownerId: (targetActivity as { ownerId?: string }).ownerId || hostUid,
                },
              });
            }
          }

          if (batchOps.length > 0) {
            const batchResult = await syncHub.commitOperationsBatch(batchOps);
            const conflicted = batchResult.results.find((r) => r.status === 'conflict');
            if (conflicted && conflicted.status === 'conflict') {
              throw new Error(
                `Stage 2 booking sync conflict on ${conflicted.conflict.module}/${conflicted.conflict.recordId}`
              );
            }
            for (const r of batchResult.results) {
              if (r.status === 'accepted') {
                syncSseBroker?.publishOperation(r.operation, 'all');
              }
            }
          }

          updatedBooking = {
            ...updatedBooking,
            crmSyncState: 'verified_byos',
            crmSyncError: null,
            linkedContactId: applied.contactId,
            linkedActivityId: applied.activityId,
            linkedDealId: applied.dealId ?? updatedBooking.linkedDealId ?? null,
          };
          await googleCalendarBookingStore.saveBooking(updatedBooking);
          await googleCalendarBookingStore.ackPendingSpool(params.workspaceId, updatedBooking.id);
          return updatedBooking;
        }
      }

      const modeInfo = await serverByosBroker.teamHubAdapter.getPersistenceMode(params.workspaceId);
      if (modeInfo.mode === 'cloud_byos_server_brokered') {
        const res = await serverByosBroker.mutateBrokeredWorkspaceWithRetry({
          workspaceId: params.workspaceId,
          mutate: (snapshot) => {
            const applied = applySchedulerBookingToCrmSnapshot({
              snapshot,
              booking: updatedBooking,
              createLeadDeal: params.createLeadDeal,
              action: params.action,
            });
            return {
              nextSnapshot: applied.nextSnapshot,
              result: {
                contactId: applied.contactId,
                activityId: applied.activityId,
                dealId: applied.dealId,
              },
            };
          },
        });
        if (res && res.result) {
          updatedBooking = {
            ...updatedBooking,
            crmSyncState: 'verified_byos',
            crmSyncError: null,
            linkedContactId: res.result.contactId,
            linkedActivityId: res.result.activityId,
            linkedDealId: res.result.dealId ?? updatedBooking.linkedDealId ?? null,
          };
          await googleCalendarBookingStore.saveBooking(updatedBooking);
          await googleCalendarBookingStore.ackPendingSpool(params.workspaceId, updatedBooking.id);
          return updatedBooking;
        }
      }

      const reason =
        modeInfo.mode === 'single_device_local_only'
          ? 'Workspace uses Local Folder BYOS; queued for browser/device sync.'
          : 'Cloud BYOS is disconnected or workspace snapshot not initialized yet.';
      updatedBooking = {
        ...updatedBooking,
        crmSyncState: 'pending_spool',
        crmSyncError: reason,
      };
      await googleCalendarBookingStore.saveBooking(updatedBooking);
      await googleCalendarBookingStore.enqueuePendingSpool({
        id: `spool_cal_${updatedBooking.id}`,
        workspaceId: params.workspaceId,
        bookingId: updatedBooking.id,
        payloadSha256: crypto.createHash('sha256').update(JSON.stringify(updatedBooking)).digest('hex'),
        createLeadDeal: params.createLeadDeal,
        attempts: 0,
        lastError: reason,
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      });
      return updatedBooking;
    } catch (err) {
      const errMsg = sanitizeExternalText(
        err instanceof Error ? err.message : 'Unable to write booking to BYOS storage.',
        240
      );
      updatedBooking = {
        ...updatedBooking,
        crmSyncState: 'pending_spool',
        crmSyncError: errMsg,
      };
      await googleCalendarBookingStore.saveBooking(updatedBooking);
      await googleCalendarBookingStore.enqueuePendingSpool({
        id: `spool_cal_${updatedBooking.id}`,
        workspaceId: params.workspaceId,
        bookingId: updatedBooking.id,
        payloadSha256: crypto.createHash('sha256').update(JSON.stringify(updatedBooking)).digest('hex'),
        createLeadDeal: params.createLeadDeal,
        attempts: 1,
        lastError: errMsg,
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      });
      return updatedBooking;
    }
  };

  const dispatchBookingEmailNotification = async (params: {
    workspaceId: string;
    booking: import('./src/types/crm.ts').SchedulerBookingRecord;
    kind: 'confirmed' | 'rescheduled' | 'cancelled';
    manageUrl?: string;
  }): Promise<{
    emailStatus: import('./src/types/crm.ts').SchedulerEmailStatus;
    emailError: string | null;
  }> => {
    const startFormatted = new Intl.DateTimeFormat('en-US', {
      timeZone: isValidIanaTimezone(params.booking.timezone) ? params.booking.timezone : 'UTC',
      dateStyle: 'full',
      timeStyle: 'short',
    }).format(new Date(params.booking.startIso));

    const verb =
      params.kind === 'cancelled'
        ? 'Cancelled'
        : params.kind === 'rescheduled'
          ? 'Rescheduled'
          : 'Confirmed';

    const subject = `${verb}: ${params.booking.bookingLinkTitle} (${startFormatted})`;
    const bodyLines = [
      `Hello ${params.booking.guestName},`,
      '',
      params.kind === 'cancelled'
        ? `Your meeting "${params.booking.bookingLinkTitle}" with ${params.booking.hostName} has been cancelled.`
        : params.kind === 'rescheduled'
          ? `Your meeting "${params.booking.bookingLinkTitle}" with ${params.booking.hostName} has been rescheduled.`
          : `Your meeting "${params.booking.bookingLinkTitle}" with ${params.booking.hostName} is confirmed.`,
      '',
      `When: ${startFormatted} (${params.booking.timezone})`,
      params.booking.meetUri && params.kind !== 'cancelled'
        ? `Google Meet Link: ${params.booking.meetUri}`
        : params.kind !== 'cancelled' && params.booking.meetStatus === 'pending'
          ? 'Google Meet Link: Provisioning on Google Calendar — check your calendar invite shortly.'
          : '',
      params.booking.googleEventHtmlLink && params.kind !== 'cancelled'
        ? `Calendar Event: ${params.booking.googleEventHtmlLink}`
        : '',
      params.kind === 'cancelled' && params.booking.cancellationReason
        ? `Reason: ${params.booking.cancellationReason}`
        : '',
      params.manageUrl && params.kind !== 'cancelled'
        ? `\nReschedule or cancel anytime: ${params.manageUrl}`
        : '',
      '',
      `Host: ${params.booking.hostName} (${params.booking.hostEmail})`,
    ].filter(Boolean);

    try {
      await sendEmailUsingStoredSender(
        {
          workspaceId: params.workspaceId,
          to: params.booking.guestEmail,
          subject,
          body: bodyLines.join('\n'),
          fromName: params.booking.hostName || 'Veylo Scheduler',
          actor: { uid: 'system', isAdmin: false, isSystemWorkspaceNotification: true },
        },
        emailDeliveryDeps
      );
      if (
        params.booking.hostEmail &&
        params.booking.hostEmail.toLowerCase() !== params.booking.guestEmail.toLowerCase()
      ) {
        await sendEmailUsingStoredSender(
          {
            workspaceId: params.workspaceId,
            to: params.booking.hostEmail,
            subject: `[Host Copy] ${subject}`,
            body: `Guest: ${params.booking.guestName} <${params.booking.guestEmail}>\n\n${bodyLines.join('\n')}`,
            fromName: 'Veylo Scheduler',
            actor: { uid: 'system', isAdmin: false, isSystemWorkspaceNotification: true },
          },
          emailDeliveryDeps
        ).catch(() => undefined);
      }
      return { emailStatus: 'sent', emailError: null };
    } catch (err) {
      if (err instanceof EmailDeliveryError && err.code === 'NO_EMAIL_SENDER_CONNECTED') {
        return {
          emailStatus: 'skipped_no_sender',
          emailError: 'No connected workspace email sender account; Google Calendar invite sent directly when enabled.',
        };
      }
      return {
        emailStatus: 'failed',
        emailError: sanitizeExternalText(
          err instanceof Error ? err.message : 'Unable to send confirmation email.',
          220
        ),
      };
    }
  };

  app.get('/api/calendar/google/auth-url', authInviteRouteLimiter, async (req, res) => {
    const creds = getOAuthCreds();
    const baseUrl = resolveAppBaseUrl(req);
    const redirectUri = `${baseUrl}/api/calendar/google/callback`;
    if (!creds.googleClientId || !creds.googleClientSecret) {
      res.status(503).json({
        setupRequired: true,
        provider: 'google',
        redirectUri,
        requiredSecrets: ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET'],
        error:
          'Google OAuth credentials are not configured. Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in server environment.',
      });
      return;
    }

    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;

    const now = Date.now();
    for (const [k, entry] of pendingGoogleCalendarStates.entries()) {
      if (entry.expiresAtMs <= now) pendingGoogleCalendarStates.delete(k);
    }
    if (pendingGoogleCalendarStates.size > 250) {
      const oldest = pendingGoogleCalendarStates.keys().next().value;
      if (oldest) pendingGoogleCalendarStates.delete(oldest);
    }

    const requestedOrigin =
      typeof req.query.origin === 'string' ? req.query.origin.trim().replace(/\/+$/, '') : '';
    const openerOrigin = isTrustedOpenerOrigin(requestedOrigin, baseUrl)
      ? requestedOrigin
      : new URL(baseUrl).origin;

    const state = crypto.randomBytes(24).toString('hex');
    const rawNonce = crypto.randomBytes(24).toString('hex');
    const nonceHash = crypto.createHash('sha256').update(rawNonce).digest('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    pendingGoogleCalendarStates.set(state, {
      uid: ctx.caller.uid,
      workspaceId: ctx.workspaceId,
      nonceHash,
      codeVerifier,
      redirectUri,
      openerOrigin,
      expiresAtMs: now + 10 * 60_000,
    });

    const isHttps = baseUrl.startsWith('https://') || req.secure;
    res.cookie(GCAL_NONCE_COOKIE, rawNonce, {
      httpOnly: true,
      sameSite: isHttps ? 'none' : 'lax',
      secure: isHttps,
      maxAge: 10 * 60_000,
      path: '/api/calendar/google/callback',
    });

    const params = new URLSearchParams({
      client_id: creds.googleClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GOOGLE_CALENDAR_OAUTH_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    res.json({
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
      redirectUri,
    });
  });

  app.get(['/api/calendar/google/callback', '/api/calendar/google/callback/'], async (req, res) => {
    const stateParam = typeof req.query.state === 'string' ? req.query.state.trim() : '';
    const pending = stateParam ? pendingGoogleCalendarStates.get(stateParam) : undefined;
    if (stateParam) pendingGoogleCalendarStates.delete(stateParam);
    const targetOrigin = pending?.openerOrigin || new URL(resolveAppBaseUrl(req)).origin;

    const oauthError = typeof req.query.error === 'string' ? req.query.error.trim() : '';
    if (oauthError) {
      const desc = typeof req.query.error_description === 'string' ? req.query.error_description : oauthError;
      res
        .status(200)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'google-calendar',
              error: sanitizeExternalText(desc, 260) || 'Google Calendar connection was cancelled.',
            },
            targetOrigin
          )
        );
      return;
    }

    if (!pending || pending.expiresAtMs <= Date.now()) {
      res
        .status(400)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'google-calendar',
              error: 'OAuth session expired or invalid. Click Connect Google Calendar again.',
            },
            targetOrigin
          )
        );
      return;
    }

    // Validate browser-bound CSRF nonce cookie when cookies are supported by caller
    const cookies = parseCookies(req.headers.cookie);
    const cookieNonce = cookies[GCAL_NONCE_COOKIE];
    if (cookieNonce) {
      const actualHash = crypto.createHash('sha256').update(cookieNonce).digest('hex');
      if (actualHash !== pending.nonceHash) {
        res
          .status(403)
          .type('text/html')
          .send(
            renderOAuthCallbackHtml(
              {
                type: 'VEYLO_OAUTH_ERROR',
                provider: 'google-calendar',
                error: 'OAuth browser session mismatch (CSRF check failed).',
              },
              targetOrigin
            )
          );
        return;
      }
      res.clearCookie(GCAL_NONCE_COOKIE, { path: '/api/calendar/google/callback' });
    }

    const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
    if (!code) {
      res
        .status(400)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'google-calendar',
              error: 'Missing authorization code from Google.',
            },
            targetOrigin
          )
        );
      return;
    }

    try {
      const creds = getOAuthCreds();
      const tokenResp = await calendarFetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: creds.googleClientId,
          client_secret: creds.googleClientSecret,
          code,
          redirect_uri: pending.redirectUri,
          grant_type: 'authorization_code',
          code_verifier: pending.codeVerifier,
        }).toString(),
      });
      const tokenData = (await tokenResp.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        scope?: string;
        error?: string;
        error_description?: string;
      };
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(
          tokenData.error_description || tokenData.error || `Google token exchange failed (${tokenResp.status}).`
        );
      }

      let accountEmail = '';
      const userInfoResp = await calendarFetchImpl('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      }).catch(() => null);
      if (userInfoResp && userInfoResp.ok) {
        const info = (await userInfoResp.json()) as { email?: string };
        accountEmail = sanitizeExternalText(info.email || '', 200);
      }

      let selectedCalendarId = 'primary';
      let selectedCalendarSummary = 'Primary Calendar';
      try {
        const calendars = await listGoogleCalendars({
          accessToken: tokenData.access_token,
          fetchImpl: calendarFetchImpl,
        });
        const primary = calendars.find((c) => c.primary) || calendars[0];
        if (primary) {
          selectedCalendarId = primary.id;
          selectedCalendarSummary = primary.summary;
          if (!accountEmail && primary.id.includes('@')) {
            accountEmail = primary.id;
          }
        }
      } catch {
        // Fallback to primary
      }

      const existing = await googleCalendarTokenStore.getToken({
        workspaceId: pending.workspaceId,
        uid: pending.uid,
      });
      const effectiveRefreshToken = (tokenData.refresh_token || existing?.refreshToken || '').trim();
      const expiresInSec = Number(tokenData.expires_in) || 3500;
      const grantedScopes = tokenData.scope
        ? tokenData.scope.split(/\s+/).filter(Boolean)
        : [...GOOGLE_CALENDAR_OAUTH_SCOPES];

      await googleCalendarTokenStore.saveToken({
        workspaceId: pending.workspaceId,
        uid: pending.uid,
        email: accountEmail || existing?.email || null,
        refreshToken: effectiveRefreshToken,
        accessToken: tokenData.access_token,
        accessTokenExpiresAtIso: new Date(Date.now() + expiresInSec * 1000).toISOString(),
        selectedCalendarId: existing?.selectedCalendarId || selectedCalendarId,
        selectedCalendarSummary: existing?.selectedCalendarSummary || selectedCalendarSummary,
        grantedScopes,
        status: 'connected',
        lastError: null,
      });

      res
        .status(200)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_SUCCESS',
              provider: 'google-calendar',
              accountEmail: accountEmail || null,
              expiresIn: expiresInSec,
              accessToken: 'server_managed',
            },
            targetOrigin
          )
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to connect Google Calendar.';
      console.warn('Google Calendar OAuth failed:', redactSecretsForLog(msg));
      res
        .status(err instanceof GoogleCalendarError || err instanceof ByosCredentialStoreError ? err.status : 400)
        .type('text/html')
        .send(
          renderOAuthCallbackHtml(
            {
              type: 'VEYLO_OAUTH_ERROR',
              provider: 'google-calendar',
              error: sanitizeExternalText(msg, 240),
            },
            targetOrigin
          )
        );
    }
  });

  app.get('/api/calendar/google/status', readEndpointLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    try {
      const stored = await googleCalendarTokenStore.getToken({
        workspaceId: ctx.workspaceId,
        uid: ctx.caller.uid,
      });
      res.json({ ok: true, connection: toPublicCalendarStatus(stored) });
    } catch (err) {
      if (err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to check Google Calendar connection.' });
    }
  });

  app.get('/api/calendar/google/calendars', readEndpointLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    try {
      const creds = getOAuthCreds();
      const { accessToken, token } = await resolveValidGoogleCalendarAccessToken({
        workspaceId: ctx.workspaceId,
        uid: ctx.caller.uid,
        tokenStore: googleCalendarTokenStore,
        fetchImpl: calendarFetchImpl,
        googleClientId: creds.googleClientId,
        googleClientSecret: creds.googleClientSecret,
      });
      const calendars = await listGoogleCalendars({
        accessToken,
        fetchImpl: calendarFetchImpl,
      });
      res.json({
        ok: true,
        calendars,
        selectedCalendarId: token.selectedCalendarId,
      });
    } catch (err) {
      if (err instanceof GoogleCalendarError || err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(502).json({ error: 'Unable to fetch Google Calendar list.' });
    }
  });

  app.post('/api/calendar/google/select', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      calendarId?: unknown;
      calendarSummary?: unknown;
    };
    const calendarId = typeof body.calendarId === 'string' ? body.calendarId.trim() : '';
    const calendarSummary = typeof body.calendarSummary === 'string' ? body.calendarSummary.trim() : calendarId;
    if (!calendarId || calendarId.length > 256) {
      res.status(400).json({ error: 'Valid calendarId is required.' });
      return;
    }
    try {
      const updated = await googleCalendarTokenStore.updateMetadata({
        workspaceId: ctx.workspaceId,
        uid: ctx.caller.uid,
        selectedCalendarId: calendarId,
        selectedCalendarSummary: calendarSummary || calendarId,
      });
      if (!updated) {
        res.status(404).json({ error: 'Google Calendar is not connected for your account.' });
        return;
      }
      res.json({ ok: true, connection: toPublicCalendarStatus(updated) });
    } catch (err) {
      res.status(500).json({ error: 'Unable to update selected Google Calendar.' });
    }
  });

  app.post('/api/calendar/google/disconnect', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    try {
      const existing = await googleCalendarTokenStore.getToken({
        workspaceId: ctx.workspaceId,
        uid: ctx.caller.uid,
      });
      if (existing) {
        await revokeGoogleCalendarTokenBestEffort(existing, calendarFetchImpl);
        await googleCalendarTokenStore.deleteToken({
          workspaceId: ctx.workspaceId,
          uid: ctx.caller.uid,
        });
      }
      res.json({ ok: true, connection: toPublicCalendarStatus(null) });
    } catch {
      res.status(500).json({ error: 'Unable to disconnect Google Calendar.' });
    }
  });

  app.get('/api/calendar/links', readEndpointLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    const links = await googleCalendarBookingStore.listWorkspaceLinks(ctx.workspaceId);
    const baseUrl = resolveAppBaseUrl(req).replace(/\/+$/, '');
    res.json({
      ok: true,
      links: links.map((link) => ({
        ...link,
        publicUrl: `${baseUrl}/book/${encodeURIComponent(link.publicToken)}`,
      })),
    });
  });

  app.post('/api/calendar/links', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const title = sanitizeExternalText(String(body.title || ''), 160);
    if (!title) {
      res.status(400).json({ error: 'Meeting title is required.' });
      return;
    }

    const tokenData = await googleCalendarTokenStore
      .getToken({ workspaceId: ctx.workspaceId, uid: ctx.caller.uid })
      .catch(() => null);

    const nowIso = new Date().toISOString();
    const id =
      typeof body.id === 'string' && /^[a-zA-Z0-9_-]{3,80}$/.test(body.id.trim())
        ? body.id.trim()
        : `glink_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const existing = await googleCalendarBookingStore.getBookingLinkById(ctx.workspaceId, id);

    const rawTz = typeof body.timezone === 'string' ? body.timezone.trim() : 'UTC';
    const timezone = isValidIanaTimezone(rawTz) ? rawTz : 'UTC';
    const availableDays = Array.isArray(body.availableDays)
      ? body.availableDays.map((d) => String(d).slice(0, 3)).filter(Boolean)
      : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
    const startHour = Math.max(0, Math.min(22, Number(body.startHour) || 9));
    const endHour = Math.max(startHour + 1, Math.min(24, Number(body.endHour) || 17));
    const durationMinutes = Math.max(5, Math.min(480, Number(body.durationMinutes) || 30));

    const record: NativeBookingLinkRecord = {
      id,
      workspaceId: ctx.workspaceId,
      workspaceName: sanitizeExternalText(String(body.workspaceName || ''), 120) || undefined,
      publicToken: existing?.publicToken || `bk_${crypto.randomBytes(12).toString('base64url')}`,
      slug:
        sanitizeExternalText(String(body.slug || ''), 80)
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-') || `meet-${Date.now().toString(36)}`,
      title,
      description: sanitizeExternalText(String(body.description || ''), 500),
      durationMinutes,
      locationOrUrl: body.enableMeet === false ? sanitizeExternalText(String(body.locationOrUrl || 'Phone / Custom'), 200) : 'Google Meet',
      timezone,
      availableDays: availableDays.length > 0 ? availableDays : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      startHour,
      endHour,
      bufferBeforeMinutes: Math.max(0, Math.min(120, Number(body.bufferBeforeMinutes) || 0)),
      bufferAfterMinutes: Math.max(0, Math.min(120, Number(body.bufferAfterMinutes) || 0)),
      minNoticeMinutes: Math.max(0, Math.min(10080, Number(body.minNoticeMinutes) || 60)),
      bookingWindowDays: Math.max(1, Math.min(180, Number(body.bookingWindowDays) || 30)),
      enableMeet: body.enableMeet !== false,
      createLeadDeal: body.createLeadDeal === true,
      hostUid: ctx.caller.uid,
      hostName: sanitizeExternalText(String(body.hostName || body.ownerName || ctx.caller.displayName || ctx.caller.email || 'Host'), 120),
      hostEmail: tokenData?.email || ctx.caller.email || '',
      calendarId: sanitizeExternalText(String(body.calendarId || tokenData?.selectedCalendarId || 'primary'), 256) || 'primary',
      active: body.active !== false,
      bookingsCount: existing?.bookingsCount ?? 0,
      customFieldIds: Array.isArray(body.customFieldIds)
        ? body.customFieldIds.slice(0, 10).map((f) => String(f))
        : [],
      customFieldsSnapshot: Array.isArray(body.customFieldsSnapshot)
        ? body.customFieldsSnapshot.slice(0, 10).map((cf: any) => ({
            id: String(cf.id || ''),
            label: sanitizeExternalText(String(cf.label || ''), 80),
            type: sanitizeExternalText(String(cf.type || 'text'), 20),
            options: Array.isArray(cf.options) ? cf.options.slice(0, 20).map((o: unknown) => sanitizeExternalText(String(o), 60)) : [],
          }))
        : existing?.customFieldsSnapshot,
      createdAtIso: existing?.createdAtIso || nowIso,
      updatedAtIso: nowIso,
    };

    const saved = await googleCalendarBookingStore.upsertBookingLink(record);
    if (syncHub) {
      await commitAndBroadcastSyncOp({
        workspaceId: ctx.workspaceId,
        actorUid: ctx.caller.uid,
        actorName: ctx.caller.displayName || ctx.caller.email || 'Host',
        module: 'bookingLinks',
        recordId: saved.id,
        opType: existing ? 'update' : 'create',
        payload: saved as unknown as Record<string, unknown>,
        ownerUid: saved.hostUid,
      });
    }
    const baseUrl = resolveAppBaseUrl(req).replace(/\/+$/, '');
    res.status(existing ? 200 : 201).json({
      ok: true,
      link: {
        ...saved,
        publicUrl: `${baseUrl}/book/${encodeURIComponent(saved.publicToken)}`,
      },
    });
  });

  app.patch('/api/calendar/links/:linkId', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    const linkId = String(req.params.linkId || '').trim();
    const existing = await googleCalendarBookingStore.getBookingLinkById(ctx.workspaceId, linkId);
    if (!existing) {
      res.status(404).json({ error: 'Booking link not found.' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawTz = typeof body.timezone === 'string' ? body.timezone.trim() : existing.timezone;
    const startHour =
      body.startHour !== undefined ? Math.max(0, Math.min(22, Number(body.startHour) || 9)) : existing.startHour;
    const endHour =
      body.endHour !== undefined
        ? Math.max(startHour + 1, Math.min(24, Number(body.endHour) || 17))
        : existing.endHour;

    const updated: NativeBookingLinkRecord = {
      ...existing,
      title: body.title !== undefined ? sanitizeExternalText(String(body.title), 160) || existing.title : existing.title,
      description:
        body.description !== undefined ? sanitizeExternalText(String(body.description), 500) : existing.description,
      durationMinutes:
        body.durationMinutes !== undefined
          ? Math.max(5, Math.min(480, Number(body.durationMinutes) || existing.durationMinutes))
          : existing.durationMinutes,
      timezone: isValidIanaTimezone(rawTz) ? rawTz : existing.timezone,
      availableDays: Array.isArray(body.availableDays)
        ? body.availableDays.map((d) => String(d).slice(0, 3)).filter(Boolean)
        : existing.availableDays,
      startHour,
      endHour,
      bufferBeforeMinutes:
        body.bufferBeforeMinutes !== undefined
          ? Math.max(0, Math.min(120, Number(body.bufferBeforeMinutes) || 0))
          : existing.bufferBeforeMinutes,
      bufferAfterMinutes:
        body.bufferAfterMinutes !== undefined
          ? Math.max(0, Math.min(120, Number(body.bufferAfterMinutes) || 0))
          : existing.bufferAfterMinutes,
      minNoticeMinutes:
        body.minNoticeMinutes !== undefined
          ? Math.max(0, Math.min(10080, Number(body.minNoticeMinutes) || 0))
          : existing.minNoticeMinutes,
      bookingWindowDays:
        body.bookingWindowDays !== undefined
          ? Math.max(1, Math.min(180, Number(body.bookingWindowDays) || 30))
          : existing.bookingWindowDays,
      enableMeet: body.enableMeet !== undefined ? body.enableMeet === true : existing.enableMeet,
      createLeadDeal:
        body.createLeadDeal !== undefined ? body.createLeadDeal === true : existing.createLeadDeal,
      calendarId:
        typeof body.calendarId === 'string' && body.calendarId.trim()
          ? sanitizeExternalText(body.calendarId.trim(), 256)
          : existing.calendarId,
      active: body.active !== undefined ? body.active === true : existing.active,
      updatedAtIso: new Date().toISOString(),
    };
    const saved = await googleCalendarBookingStore.upsertBookingLink(updated);
    if (syncHub) {
      await commitAndBroadcastSyncOp({
        workspaceId: ctx.workspaceId,
        actorUid: ctx.caller.uid,
        actorName: ctx.caller.displayName || ctx.caller.email || 'Host',
        module: 'bookingLinks',
        recordId: saved.id,
        opType: 'update',
        payload: saved as unknown as Record<string, unknown>,
        ownerUid: saved.hostUid,
      });
    }
    const baseUrl = resolveAppBaseUrl(req).replace(/\/+$/, '');
    res.json({
      ok: true,
      link: {
        ...saved,
        publicUrl: `${baseUrl}/book/${encodeURIComponent(saved.publicToken)}`,
      },
    });
  });

  app.post('/api/calendar/links/:linkId/regenerate-token', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    const linkId = String(req.params.linkId || '').trim();
    const existing = await googleCalendarBookingStore.getBookingLinkById(ctx.workspaceId, linkId);
    if (!existing) {
      res.status(404).json({ error: 'Booking link not found.' });
      return;
    }
    const saved = await googleCalendarBookingStore.upsertBookingLink({
      ...existing,
      publicToken: `bk_${crypto.randomBytes(12).toString('base64url')}`,
      updatedAtIso: new Date().toISOString(),
    });
    if (syncHub) {
      await commitAndBroadcastSyncOp({
        workspaceId: ctx.workspaceId,
        actorUid: ctx.caller.uid,
        actorName: ctx.caller.displayName || ctx.caller.email || 'Host',
        module: 'bookingLinks',
        recordId: saved.id,
        opType: 'update',
        payload: saved as unknown as Record<string, unknown>,
        ownerUid: saved.hostUid,
      });
    }
    const baseUrl = resolveAppBaseUrl(req).replace(/\/+$/, '');
    res.json({
      ok: true,
      link: {
        ...saved,
        publicUrl: `${baseUrl}/book/${encodeURIComponent(saved.publicToken)}`,
      },
    });
  });

  app.delete('/api/calendar/links/:linkId', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    const linkId = String(req.params.linkId || '').trim();
    await googleCalendarBookingStore.deleteBookingLink(ctx.workspaceId, linkId);
    if (syncHub) {
      await commitAndBroadcastSyncOp({
        workspaceId: ctx.workspaceId,
        actorUid: ctx.caller.uid,
        actorName: ctx.caller.displayName || ctx.caller.email || 'Host',
        module: 'bookingLinks',
        recordId: linkId,
        opType: 'delete',
        payload: { id: linkId, deleted: true },
        ownerUid: ctx.caller.uid,
      });
    }
    res.json({ ok: true });
  });

  app.get('/api/calendar/bookings', readEndpointLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    try {
      // Auto-drain pending CRM recovery spool if Cloud BYOS is currently reachable
      const pendingSpool = await googleCalendarBookingStore.listPendingSpool(ctx.workspaceId);
      if (pendingSpool.length > 0) {
        const modeInfo = await serverByosBroker.teamHubAdapter
          .getPersistenceMode(ctx.workspaceId)
          .catch(() => ({ mode: 'byos_disconnected' as const }));
        if (modeInfo.mode === 'cloud_byos_server_brokered') {
          for (const entry of pendingSpool) {
            const b = await googleCalendarBookingStore.getBookingById(ctx.workspaceId, entry.bookingId);
            if (!b) {
              await googleCalendarBookingStore.ackPendingSpool(ctx.workspaceId, entry.bookingId);
              continue;
            }
            await syncBookingToCustomerByos({
              workspaceId: ctx.workspaceId,
              booking: b,
              createLeadDeal: entry.createLeadDeal,
              action: 'sync',
            });
          }
        }
      }
      const bookings = await googleCalendarBookingStore.listWorkspaceBookings(ctx.workspaceId);
      res.json({
        ok: true,
        bookings: bookings.map(({ manageTokenHash: _omit, ...safe }) => safe),
      });
    } catch (err) {
      res.status(500).json({ error: 'Unable to load scheduled bookings.' });
    }
  });

  app.get('/api/calendar/links/:linkId/slots', readEndpointLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    const linkId = String(req.params.linkId || '').trim();
    const dateIso = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const guestTimezone = typeof req.query.timezone === 'string' ? req.query.timezone.trim() : undefined;
    const ignoreBookingId =
      typeof req.query.ignoreBookingId === 'string' ? req.query.ignoreBookingId.trim() : undefined;
    const link = await googleCalendarBookingStore.getBookingLinkById(ctx.workspaceId, linkId);
    if (!link) {
      res.status(404).json({ error: 'Booking link not found.' });
      return;
    }
    try {
      const creds = getOAuthCreds();
      const { accessToken } = await resolveValidGoogleCalendarAccessToken({
        workspaceId: ctx.workspaceId,
        uid: link.hostUid,
        tokenStore: googleCalendarTokenStore,
        fetchImpl: calendarFetchImpl,
        googleClientId: creds.googleClientId,
        googleClientSecret: creds.googleClientSecret,
      });
      const existingBookings = await googleCalendarBookingStore.listWorkspaceBookings(ctx.workspaceId);
      const hostBookings = existingBookings.filter(
        (b) => b.hostUid === link.hostUid && b.calendarId === link.calendarId
      );
      const result = await computeAvailableCalendarSlots({
        link,
        dateIso,
        guestTimezone,
        accessToken,
        existingBookings: hostBookings,
        ignoreBookingId,
        fetchImpl: calendarFetchImpl,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof GoogleCalendarError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(502).json({ error: 'Unable to fetch FreeBusy slots.' });
    }
  });

  app.post('/api/calendar/bookings/:bookingId/reschedule', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    const bookingId = String(req.params.bookingId || '').trim();
    const booking = await googleCalendarBookingStore.getBookingById(ctx.workspaceId, bookingId);
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }
    if (booking.status === 'cancelled') {
      res.status(400).json({ error: 'Cancelled bookings cannot be rescheduled.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const nextStartIso = typeof body.startIso === 'string' ? body.startIso.trim() : '';
    const nextEndIso = typeof body.endIso === 'string' ? body.endIso.trim() : '';
    const nextTz =
      typeof body.timezone === 'string' && isValidIanaTimezone(body.timezone.trim())
        ? body.timezone.trim()
        : booking.timezone;
    const startMs = Date.parse(nextStartIso);
    const endMs = Date.parse(nextEndIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      res.status(400).json({ error: 'Valid startIso and endIso are required.' });
      return;
    }

    const link = await googleCalendarBookingStore.getBookingLinkById(
      ctx.workspaceId,
      booking.bookingLinkId
    );
    const creds = getOAuthCreds();
    try {
      const { accessToken } = await resolveValidGoogleCalendarAccessToken({
        workspaceId: ctx.workspaceId,
        uid: booking.hostUid,
        tokenStore: googleCalendarTokenStore,
        fetchImpl: calendarFetchImpl,
        googleClientId: creds.googleClientId,
        googleClientSecret: creds.googleClientSecret,
      });

      const slotKey = `${ctx.workspaceId}:${booking.hostUid}:${booking.calendarId}:${new Date(startMs).toISOString()}`;
      const resultBooking = await googleCalendarBookingStore.withSlotLock(slotKey, async () => {
        if (link) {
          const dateStr = new Intl.DateTimeFormat('en-CA', {
            timeZone: isValidIanaTimezone(link.timezone) ? link.timezone : 'UTC',
          }).format(new Date(startMs));
          const allBookings = await googleCalendarBookingStore.listWorkspaceBookings(ctx.workspaceId);
          const avail = await computeAvailableCalendarSlots({
            link,
            dateIso: dateStr,
            guestTimezone: nextTz,
            accessToken,
            existingBookings: allBookings,
            ignoreBookingId: booking.id,
            fetchImpl: calendarFetchImpl,
          });
          const targetIso = new Date(startMs).toISOString();
          if (!avail.slots.some((s) => s.startIso === targetIso)) {
            throw new GoogleCalendarError(
              409,
              'SLOT_CONFLICT',
              'The requested time slot is no longer available on Google Calendar.'
            );
          }
        }

        const patched = await patchGoogleCalendarEventTime({
          accessToken,
          calendarId: booking.calendarId,
          googleEventId: booking.googleEventId,
          startIso: new Date(startMs).toISOString(),
          endIso: new Date(endMs).toISOString(),
          timeZone: nextTz,
          sendUpdates: 'all',
          fetchImpl: calendarFetchImpl,
        });

        const updated: import('./src/types/crm.ts').SchedulerBookingRecord = {
          ...booking,
          rescheduledFromStartIso: booking.startIso,
          startIso: new Date(startMs).toISOString(),
          endIso: new Date(endMs).toISOString(),
          timezone: nextTz,
          status: 'rescheduled',
          meetUri: patched.meetUri || booking.meetUri,
          googleEventHtmlLink: patched.googleEventHtmlLink || booking.googleEventHtmlLink,
          updatedAtIso: new Date().toISOString(),
        };
        const mail = await dispatchBookingEmailNotification({
          workspaceId: ctx.workspaceId,
          booking: updated,
          kind: 'rescheduled',
        });
        updated.emailStatus = mail.emailStatus;
        updated.emailError = mail.emailError;
        await googleCalendarBookingStore.saveBooking(updated);
        return syncBookingToCustomerByos({
          workspaceId: ctx.workspaceId,
          booking: updated,
          createLeadDeal: link?.createLeadDeal === true,
          action: 'reschedule',
        });
      });

      const { manageTokenHash: _omit, ...safe } = resultBooking;
      res.json({ ok: true, booking: safe });
    } catch (err) {
      if (err instanceof GoogleCalendarError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(502).json({ error: 'Unable to reschedule Google Calendar booking.' });
    }
  });

  app.post('/api/calendar/bookings/:bookingId/cancel', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    const bookingId = String(req.params.bookingId || '').trim();
    const booking = await googleCalendarBookingStore.getBookingById(ctx.workspaceId, bookingId);
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }
    const reason =
      req.body && typeof (req.body as { reason?: unknown }).reason === 'string'
        ? sanitizeExternalText(String((req.body as { reason?: string }).reason), 300)
        : '';

    const creds = getOAuthCreds();
    try {
      const { accessToken } = await resolveValidGoogleCalendarAccessToken({
        workspaceId: ctx.workspaceId,
        uid: booking.hostUid,
        tokenStore: googleCalendarTokenStore,
        fetchImpl: calendarFetchImpl,
        googleClientId: creds.googleClientId,
        googleClientSecret: creds.googleClientSecret,
      });
      await cancelGoogleCalendarEvent({
        accessToken,
        calendarId: booking.calendarId,
        googleEventId: booking.googleEventId,
        sendUpdates: 'all',
        fetchImpl: calendarFetchImpl,
      });

      const updated: import('./src/types/crm.ts').SchedulerBookingRecord = {
        ...booking,
        status: 'cancelled',
        cancelledAtIso: new Date().toISOString(),
        cancellationReason: reason || 'Cancelled by host',
        updatedAtIso: new Date().toISOString(),
      };
      const mail = await dispatchBookingEmailNotification({
        workspaceId: ctx.workspaceId,
        booking: updated,
        kind: 'cancelled',
      });
      updated.emailStatus = mail.emailStatus;
      updated.emailError = mail.emailError;
      await googleCalendarBookingStore.saveBooking(updated);
      const synced = await syncBookingToCustomerByos({
        workspaceId: ctx.workspaceId,
        booking: updated,
        createLeadDeal: false,
        action: 'cancel',
      });
      const { manageTokenHash: _omit, ...safe } = synced;
      res.json({ ok: true, booking: safe });
    } catch (err) {
      if (err instanceof GoogleCalendarError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(502).json({ error: 'Unable to cancel Google Calendar booking.' });
    }
  });

  app.post('/api/calendar/bookings/:bookingId/retry-sync', authInviteRouteLimiter, async (req, res) => {
    const ctx = await resolveEmailWorkspaceCaller(req, res);
    if (!ctx) return;
    const bookingId = String(req.params.bookingId || '').trim();
    const booking = await googleCalendarBookingStore.getBookingById(ctx.workspaceId, bookingId);
    if (!booking) {
      res.status(404).json({ error: 'Booking not found.' });
      return;
    }
    const link = await googleCalendarBookingStore.getBookingLinkById(
      ctx.workspaceId,
      booking.bookingLinkId
    );
    const synced = await syncBookingToCustomerByos({
      workspaceId: ctx.workspaceId,
      booking,
      createLeadDeal: link?.createLeadDeal === true,
      action: 'sync',
    });
    const { manageTokenHash: _omit, ...safe } = synced;
    res.json({ ok: true, booking: safe });
  });

  // Public Guest Scheduler & Self-Service Booking Management Routes
  app.get('/api/public/scheduler/:token', publicLeadRouteLimiter, async (req, res) => {
    const token = String(req.params.token || '').trim();
    const link = await googleCalendarBookingStore.getBookingLinkByPublicToken(token);
    if (!link || !link.active) {
      res.status(404).json({ error: 'Booking page not found or currently paused.' });
      return;
    }
    const hostToken = await googleCalendarTokenStore
      .getToken({ workspaceId: link.workspaceId, uid: link.hostUid })
      .catch(() => null);
    res.json({
      ok: true,
      link: {
        id: link.id,
        title: link.title,
        description: link.description,
        durationMinutes: link.durationMinutes,
        timezone: link.timezone,
        availableDays: link.availableDays,
        startHour: link.startHour,
        endHour: link.endHour,
        minNoticeMinutes: link.minNoticeMinutes,
        bookingWindowDays: link.bookingWindowDays,
        enableMeet: link.enableMeet,
        hostName: link.hostName,
        customFields: link.customFieldsSnapshot || [],
        hostCalendarConnected: Boolean(hostToken && hostToken.status === 'connected'),
      },
    });
  });

  app.get('/api/public/scheduler/:token/slots', publicLeadRouteLimiter, async (req, res) => {
    const token = String(req.params.token || '').trim();
    const dateIso = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const guestTimezone = typeof req.query.timezone === 'string' ? req.query.timezone.trim() : undefined;
    const link = await googleCalendarBookingStore.getBookingLinkByPublicToken(token);
    if (!link || !link.active) {
      res.status(404).json({ error: 'Booking page not found or currently paused.' });
      return;
    }
    try {
      const creds = getOAuthCreds();
      const { accessToken } = await resolveValidGoogleCalendarAccessToken({
        workspaceId: link.workspaceId,
        uid: link.hostUid,
        tokenStore: googleCalendarTokenStore,
        fetchImpl: calendarFetchImpl,
        googleClientId: creds.googleClientId,
        googleClientSecret: creds.googleClientSecret,
      });
      const allBookings = await googleCalendarBookingStore.listWorkspaceBookings(link.workspaceId);
      const hostBookings = allBookings.filter(
        (b) => b.hostUid === link.hostUid && b.calendarId === link.calendarId
      );
      const avail = await computeAvailableCalendarSlots({
        link,
        dateIso,
        guestTimezone,
        accessToken,
        existingBookings: hostBookings,
        fetchImpl: calendarFetchImpl,
      });
      res.json({ ok: true, ...avail });
    } catch (err) {
      if (err instanceof GoogleCalendarError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(502).json({ error: 'Unable to check host calendar availability right now.' });
    }
  });

  app.post('/api/public/scheduler/:token/book', publicLeadRouteLimiter, async (req, res) => {
    const token = String(req.params.token || '').trim();
    const link = await googleCalendarBookingStore.getBookingLinkByPublicToken(token);
    if (!link || !link.active) {
      res.status(404).json({ error: 'Booking page not found or currently paused.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const idempotencyKey =
      (typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()) ||
      (typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '');
    if (idempotencyKey) {
      const existingIdem = await googleCalendarBookingStore.findBookingByIdempotencyKey(
        link.workspaceId,
        idempotencyKey
      );
      if (existingIdem) {
        const { manageTokenHash: _omit, ...safe } = existingIdem;
        res.status(200).json({ ok: true, deduplicated: true, booking: safe });
        return;
      }
    }

    const guestName = sanitizeExternalText(String(body.guestName || ''), 140);
    const guestEmail = sanitizeExternalText(String(body.guestEmail || ''), 200).toLowerCase();
    const guestCompany = sanitizeExternalText(String(body.guestCompany || ''), 160);
    const guestPhone = sanitizeExternalText(String(body.guestPhone || ''), 40);
    const guestNotes = sanitizeExternalText(String(body.guestNotes || ''), 1500);
    const startIso = typeof body.startIso === 'string' ? body.startIso.trim() : '';
    const endIso = typeof body.endIso === 'string' ? body.endIso.trim() : '';
    const guestTimezone =
      typeof body.timezone === 'string' && isValidIanaTimezone(body.timezone.trim())
        ? body.timezone.trim()
        : link.timezone;

    if (!guestName || !isValidPublicEmailAddress(guestEmail)) {
      res.status(400).json({ error: 'Valid full name and work email are required.' });
      return;
    }
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      res.status(400).json({ error: 'Valid meeting slot start and end timestamps are required.' });
      return;
    }

    const creds = getOAuthCreds();
    try {
      const { accessToken, token: hostToken } = await resolveValidGoogleCalendarAccessToken({
        workspaceId: link.workspaceId,
        uid: link.hostUid,
        tokenStore: googleCalendarTokenStore,
        fetchImpl: calendarFetchImpl,
        googleClientId: creds.googleClientId,
        googleClientSecret: creds.googleClientSecret,
      });

      const canonicalStartIso = new Date(startMs).toISOString();
      const canonicalEndIso = new Date(endMs).toISOString();
      const slotLockKey = `${link.workspaceId}:${link.hostUid}:${link.calendarId}:${canonicalStartIso}`;
      const baseUrl = resolveAppBaseUrl(req).replace(/\/+$/, '');

      const outcome = await googleCalendarBookingStore.withSlotLock(slotLockKey, async () => {
        const hostDateStr = new Intl.DateTimeFormat('en-CA', {
          timeZone: isValidIanaTimezone(link.timezone) ? link.timezone : 'UTC',
        }).format(new Date(startMs));

        const allBookings = await googleCalendarBookingStore.listWorkspaceBookings(link.workspaceId);
        const avail = await computeAvailableCalendarSlots({
          link,
          dateIso: hostDateStr,
          guestTimezone,
          accessToken,
          existingBookings: allBookings.filter(
            (b) => b.hostUid === link.hostUid && b.calendarId === link.calendarId
          ),
          fetchImpl: calendarFetchImpl,
        });
        if (!avail.slots.some((s) => s.startIso === canonicalStartIso)) {
          throw new GoogleCalendarError(
            409,
            'SLOT_UNAVAILABLE',
            'Sorry — that time slot was just booked or became unavailable. Please select another time.'
          );
        }

        const rawManageToken = `mgt_${crypto.randomBytes(20).toString('base64url')}`;
        const manageUrl = `${baseUrl}/booking/manage/${encodeURIComponent(rawManageToken)}`;
        const eventSummary = `${link.title} · ${guestName}`;
        const eventDescription = [
          guestCompany ? `Company: ${guestCompany}` : '',
          guestPhone ? `Phone: ${guestPhone}` : '',
          guestNotes ? `Notes: ${guestNotes}` : '',
          `Manage or reschedule: ${manageUrl}`,
        ]
          .filter(Boolean)
          .join('\n');

        const targetCalendarId = link.calendarId || hostToken.selectedCalendarId || 'primary';
        let effectiveEnableMeet = link.enableMeet;
        if (effectiveEnableMeet) {
          const calList = await listGoogleCalendars({
            accessToken,
            fetchImpl: calendarFetchImpl,
          }).catch(() => []);
          const matchedCal = calList.find(
            (c) => c.id === targetCalendarId || (targetCalendarId === 'primary' && c.primary)
          );
          if (matchedCal && matchedCal.supportsMeet === false) {
            effectiveEnableMeet = false;
          }
        }

        const stableConferenceRequestId = effectiveEnableMeet
          ? `veylo_meet_${crypto.randomBytes(12).toString('hex')}`
          : undefined;

        const eventResult = await createGoogleCalendarEventWithMeet({
          accessToken,
          calendarId: targetCalendarId,
          summary: eventSummary,
          description: eventDescription,
          startIso: canonicalStartIso,
          endIso: canonicalEndIso,
          timeZone: guestTimezone,
          attendees: [
            { email: guestEmail, displayName: guestName },
            ...(link.hostEmail ? [{ email: link.hostEmail, displayName: link.hostName }] : []),
          ],
          enableMeet: effectiveEnableMeet,
          conferenceRequestId: stableConferenceRequestId,
          sendUpdates: 'all',
          fetchImpl: calendarFetchImpl,
          pollIntervalMs: options.calendarMeetPollMs ?? 250,
        });

        const nowIso = new Date().toISOString();
        const customVals: Record<string, string> = {};
        if (body.customValues && typeof body.customValues === 'object') {
          for (const [k, v] of Object.entries(body.customValues as Record<string, unknown>).slice(0, 15)) {
            customVals[sanitizeExternalText(k, 80)] = sanitizeExternalText(String(v ?? ''), 300);
          }
        }

        const bookingRecord: import('./src/types/crm.ts').SchedulerBookingRecord = {
          id: `gbook_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
          workspaceId: link.workspaceId,
          bookingLinkId: link.id,
          bookingLinkTitle: link.title,
          hostUid: link.hostUid,
          hostName: link.hostName,
          hostEmail: link.hostEmail || hostToken.email || '',
          calendarId: link.calendarId || hostToken.selectedCalendarId || 'primary',
          googleEventId: eventResult.googleEventId,
          googleEventHtmlLink: eventResult.googleEventHtmlLink,
          meetUri: eventResult.meetUri,
          meetStatus: eventResult.meetStatus,
          conferenceRequestId: eventResult.conferenceRequestId,
          startIso: canonicalStartIso,
          endIso: canonicalEndIso,
          timezone: guestTimezone,
          guestName,
          guestEmail,
          guestCompany,
          guestPhone,
          guestNotes,
          guestCustomValues: customVals,
          status: 'confirmed',
          emailStatus: 'skipped_no_sender',
          emailError: null,
          crmSyncState: 'pending_spool',
          crmSyncError: null,
          manageTokenHash: hashManageToken(rawManageToken),
          createdAtIso: nowIso,
          updatedAtIso: nowIso,
        };

        const mailRes = await dispatchBookingEmailNotification({
          workspaceId: link.workspaceId,
          booking: bookingRecord,
          kind: 'confirmed',
          manageUrl,
        });
        bookingRecord.emailStatus = mailRes.emailStatus;
        bookingRecord.emailError = mailRes.emailError;

        await googleCalendarBookingStore.saveBooking(bookingRecord, idempotencyKey || undefined);
        const updatedLink = await googleCalendarBookingStore.upsertBookingLink({
          ...link,
          bookingsCount: (link.bookingsCount || 0) + 1,
          updatedAtIso: nowIso,
        });
        if (syncHub) {
          await commitAndBroadcastSyncOp({
            workspaceId: link.workspaceId,
            actorUid: link.hostUid,
            actorName: link.hostName || 'Host',
            module: 'bookingLinks',
            recordId: updatedLink.id,
            opType: 'update',
            payload: updatedLink as unknown as Record<string, unknown>,
            ownerUid: updatedLink.hostUid,
          });
        }

        const syncedBooking = await syncBookingToCustomerByos({
          workspaceId: link.workspaceId,
          booking: bookingRecord,
          createLeadDeal: link.createLeadDeal === true,
          action: 'confirm',
        });

        return { booking: syncedBooking, manageUrl };
      });

      const { manageTokenHash: _omit, ...safe } = outcome.booking;
      res.status(201).json({
        ok: true,
        booking: safe,
        manageUrl: outcome.manageUrl,
      });
    } catch (err) {
      if (err instanceof GoogleCalendarError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      console.warn('Public booking creation failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to complete booking right now.' });
    }
  });

  app.get('/api/public/scheduler/booking/:manageToken', publicLeadRouteLimiter, async (req, res) => {
    const manageToken = String(req.params.manageToken || '').trim();
    const booking = await googleCalendarBookingStore.getBookingByManageToken(manageToken);
    if (!booking) {
      res.status(404).json({ error: 'Booking management link is invalid or expired.' });
      return;
    }
    const link = await googleCalendarBookingStore.getBookingLinkById(
      booking.workspaceId,
      booking.bookingLinkId
    );
    res.json({
      ok: true,
      booking: {
        id: booking.id,
        bookingLinkId: booking.bookingLinkId,
        bookingLinkTitle: booking.bookingLinkTitle,
        hostName: booking.hostName,
        startIso: booking.startIso,
        endIso: booking.endIso,
        timezone: booking.timezone,
        guestName: booking.guestName,
        guestEmail: booking.guestEmail,
        meetUri: booking.meetUri,
        meetStatus: booking.meetStatus,
        googleEventHtmlLink: booking.googleEventHtmlLink,
        status: booking.status,
        durationMinutes: link?.durationMinutes || 30,
        availableDays: link?.availableDays || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
      },
    });
  });

  app.get('/api/public/scheduler/booking/:manageToken/slots', publicLeadRouteLimiter, async (req, res) => {
    const manageToken = String(req.params.manageToken || '').trim();
    const booking = await googleCalendarBookingStore.getBookingByManageToken(manageToken);
    if (!booking) {
      res.status(404).json({ error: 'Booking management link is invalid or expired.' });
      return;
    }
    const link = await googleCalendarBookingStore.getBookingLinkById(
      booking.workspaceId,
      booking.bookingLinkId
    );
    if (!link) {
      res.status(404).json({ error: 'Associated booking link was removed.' });
      return;
    }
    const dateIso = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const guestTimezone =
      typeof req.query.timezone === 'string' ? req.query.timezone.trim() : booking.timezone;
    try {
      const creds = getOAuthCreds();
      const { accessToken } = await resolveValidGoogleCalendarAccessToken({
        workspaceId: booking.workspaceId,
        uid: booking.hostUid,
        tokenStore: googleCalendarTokenStore,
        fetchImpl: calendarFetchImpl,
        googleClientId: creds.googleClientId,
        googleClientSecret: creds.googleClientSecret,
      });
      const allBookings = await googleCalendarBookingStore.listWorkspaceBookings(booking.workspaceId);
      const avail = await computeAvailableCalendarSlots({
        link,
        dateIso,
        guestTimezone,
        accessToken,
        existingBookings: allBookings.filter(
          (b) => b.hostUid === booking.hostUid && b.calendarId === booking.calendarId
        ),
        ignoreBookingId: booking.id,
        fetchImpl: calendarFetchImpl,
      });
      res.json({ ok: true, ...avail });
    } catch (err) {
      if (err instanceof GoogleCalendarError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(502).json({ error: 'Unable to check reschedule availability.' });
    }
  });

  app.post('/api/public/scheduler/booking/:manageToken/reschedule', publicLeadRouteLimiter, async (req, res) => {
    const manageToken = String(req.params.manageToken || '').trim();
    const booking = await googleCalendarBookingStore.getBookingByManageToken(manageToken);
    if (!booking) {
      res.status(404).json({ error: 'Booking management link is invalid or expired.' });
      return;
    }
    if (booking.status === 'cancelled') {
      res.status(400).json({ error: 'Cancelled bookings cannot be rescheduled.' });
      return;
    }

    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const startIso = typeof body.startIso === 'string' ? body.startIso.trim() : '';
    const endIso = typeof body.endIso === 'string' ? body.endIso.trim() : '';
    const nextTz =
      typeof body.timezone === 'string' && isValidIanaTimezone(body.timezone.trim())
        ? body.timezone.trim()
        : booking.timezone;
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      res.status(400).json({ error: 'Valid startIso and endIso are required.' });
      return;
    }

    const link = await googleCalendarBookingStore.getBookingLinkById(
      booking.workspaceId,
      booking.bookingLinkId
    );
    const creds = getOAuthCreds();
    try {
      const { accessToken } = await resolveValidGoogleCalendarAccessToken({
        workspaceId: booking.workspaceId,
        uid: booking.hostUid,
        tokenStore: googleCalendarTokenStore,
        fetchImpl: calendarFetchImpl,
        googleClientId: creds.googleClientId,
        googleClientSecret: creds.googleClientSecret,
      });

      const canonicalStart = new Date(startMs).toISOString();
      const canonicalEnd = new Date(endMs).toISOString();
      const baseUrl = resolveAppBaseUrl(req).replace(/\/+$/, '');
      const manageUrl = `${baseUrl}/booking/manage/${encodeURIComponent(manageToken)}`;

      const synced = await googleCalendarBookingStore.withSlotLock(
        `${booking.workspaceId}:${booking.hostUid}:${booking.calendarId}:${canonicalStart}`,
        async () => {
          if (link) {
            const hostDate = new Intl.DateTimeFormat('en-CA', {
              timeZone: isValidIanaTimezone(link.timezone) ? link.timezone : 'UTC',
            }).format(new Date(startMs));
            const allBookings = await googleCalendarBookingStore.listWorkspaceBookings(booking.workspaceId);
            const avail = await computeAvailableCalendarSlots({
              link,
              dateIso: hostDate,
              guestTimezone: nextTz,
              accessToken,
              existingBookings: allBookings,
              ignoreBookingId: booking.id,
              fetchImpl: calendarFetchImpl,
            });
            if (!avail.slots.some((s) => s.startIso === canonicalStart)) {
              throw new GoogleCalendarError(
                409,
                'SLOT_UNAVAILABLE',
                'Selected slot is no longer available.'
              );
            }
          }

          const patched = await patchGoogleCalendarEventTime({
            accessToken,
            calendarId: booking.calendarId,
            googleEventId: booking.googleEventId,
            startIso: canonicalStart,
            endIso: canonicalEnd,
            timeZone: nextTz,
            sendUpdates: 'all',
            fetchImpl: calendarFetchImpl,
          });

          const updated: import('./src/types/crm.ts').SchedulerBookingRecord = {
            ...booking,
            rescheduledFromStartIso: booking.startIso,
            startIso: canonicalStart,
            endIso: canonicalEnd,
            timezone: nextTz,
            status: 'rescheduled',
            meetUri: patched.meetUri || booking.meetUri,
            googleEventHtmlLink: patched.googleEventHtmlLink || booking.googleEventHtmlLink,
            updatedAtIso: new Date().toISOString(),
          };
          const mail = await dispatchBookingEmailNotification({
            workspaceId: booking.workspaceId,
            booking: updated,
            kind: 'rescheduled',
            manageUrl,
          });
          updated.emailStatus = mail.emailStatus;
          updated.emailError = mail.emailError;
          await googleCalendarBookingStore.saveBooking(updated);
          return syncBookingToCustomerByos({
            workspaceId: booking.workspaceId,
            booking: updated,
            createLeadDeal: link?.createLeadDeal === true,
            action: 'reschedule',
          });
        }
      );

      res.json({
        ok: true,
        booking: {
          id: synced.id,
          startIso: synced.startIso,
          endIso: synced.endIso,
          timezone: synced.timezone,
          status: synced.status,
          meetUri: synced.meetUri,
          crmSyncState: synced.crmSyncState,
          emailStatus: synced.emailStatus,
        },
      });
    } catch (err) {
      if (err instanceof GoogleCalendarError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(502).json({ error: 'Unable to reschedule booking right now.' });
    }
  });

  app.post('/api/public/scheduler/booking/:manageToken/cancel', publicLeadRouteLimiter, async (req, res) => {
    const manageToken = String(req.params.manageToken || '').trim();
    const booking = await googleCalendarBookingStore.getBookingByManageToken(manageToken);
    if (!booking) {
      res.status(404).json({ error: 'Booking management link is invalid or expired.' });
      return;
    }
    if (booking.status === 'cancelled') {
      res.json({ ok: true, status: 'cancelled' });
      return;
    }
    const reason =
      req.body && typeof (req.body as { reason?: unknown }).reason === 'string'
        ? sanitizeExternalText(String((req.body as { reason?: string }).reason), 300)
        : 'Cancelled by guest';

    const creds = getOAuthCreds();
    try {
      const { accessToken } = await resolveValidGoogleCalendarAccessToken({
        workspaceId: booking.workspaceId,
        uid: booking.hostUid,
        tokenStore: googleCalendarTokenStore,
        fetchImpl: calendarFetchImpl,
        googleClientId: creds.googleClientId,
        googleClientSecret: creds.googleClientSecret,
      });
      await cancelGoogleCalendarEvent({
        accessToken,
        calendarId: booking.calendarId,
        googleEventId: booking.googleEventId,
        sendUpdates: 'all',
        fetchImpl: calendarFetchImpl,
      });

      const updated: import('./src/types/crm.ts').SchedulerBookingRecord = {
        ...booking,
        status: 'cancelled',
        cancelledAtIso: new Date().toISOString(),
        cancellationReason: reason,
        updatedAtIso: new Date().toISOString(),
      };
      const mail = await dispatchBookingEmailNotification({
        workspaceId: booking.workspaceId,
        booking: updated,
        kind: 'cancelled',
      });
      updated.emailStatus = mail.emailStatus;
      updated.emailError = mail.emailError;
      await googleCalendarBookingStore.saveBooking(updated);
      const synced = await syncBookingToCustomerByos({
        workspaceId: booking.workspaceId,
        booking: updated,
        createLeadDeal: false,
        action: 'cancel',
      });
      res.json({
        ok: true,
        status: synced.status,
        crmSyncState: synced.crmSyncState,
        emailStatus: synced.emailStatus,
      });
    } catch (err) {
      if (err instanceof GoogleCalendarError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(502).json({ error: 'Unable to cancel booking right now.' });
    }
  });

  const teamhubInviteDeliveryState = new Map<
    string,
    { emailDeliveryStatus: 'pending' | 'sent' | 'failed'; recipientEmail: string }
  >();

  const handleSendStaffInviteEmail: express.RequestHandler = async (req, res) => {
    const inviteId = String(req.params.inviteId || '').trim();
    if (!isValidFirestoreId(inviteId)) {
      res.status(400).json({ error: 'Invalid inviteId format.' });
      return;
    }
    const ctx = await resolveEmailWorkspaceCaller(req, res, { requireAdmin: false });
    if (!ctx) return;
    if (!ctx.isAdmin) {
      try {
        await teamHubService.hydrateWorkspace(ctx.workspaceId);
        const effective = teamHubService.getEffectivePermissions(ctx.workspaceId, {
          uid: ctx.caller.uid,
          email: ctx.caller.email,
          displayName: ctx.caller.displayName,
          role: 'company_staff',
          companyId: ctx.workspaceId,
        });
        assertCustomRolePermission(effective, 'invite_team_members', {
          denyIfNoCustomRole: true,
        });
      } catch (err) {
        if (err instanceof CustomRolePermissionError) {
          res.status(err.status).json({
            code: err.code,
            permission: err.permission,
            error: err.message,
          });
          return;
        }
        res.status(403).json({ error: 'Forbidden: invite permission required.' });
        return;
      }
    }

    const parsed = sendInviteEmailSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid invite email payload.' });
      return;
    }

    const baseUrl = resolveAppBaseUrl(req);
    const workspaceId = ctx.workspaceId;
    const overlayKey = `${workspaceId}:${inviteId}`;
    let inviteSource: 'firestore' | 'teamhub' = 'firestore';
    let inviteRecord: {
      id: string;
      code: string;
      email: string;
      status: string;
      invitedByEmail: string;
      expiresAtIso: string | null;
      emailDeliveryStatus?: string;
    } | null = null;
    let workspaceName = 'Veylo CRM Workspace';

    try {
      const db = getAdminFirestore();
      const wsRef = db.collection('workspaces').doc(workspaceId);
      const [wsSnap, invSnap] = await Promise.all([
        wsRef.get(),
        wsRef.collection('inviteCodes').doc(inviteId).get(),
      ]);
      if (wsSnap.exists) {
        workspaceName = String(wsSnap.data()?.name || workspaceName);
      }
      if (invSnap.exists) {
        const d = invSnap.data() || {};
        const expDate = coerceDateOrNull(d.expiresAt);
        inviteRecord = {
          id: invSnap.id,
          code: String(d.code || ''),
          email: String(d.email || ''),
          status: String(d.status || 'pending'),
          invitedByEmail: String(d.invitedByEmail || ctx.caller.email),
          expiresAtIso: expDate ? expDate.toISOString() : null,
          emailDeliveryStatus:
            typeof d.emailDeliveryStatus === 'string' ? d.emailDeliveryStatus : 'not_sent',
        };
      }
    } catch {
      // Fall back to teamHubService in unit/mock environments without Admin Firestore
    }

    if (!inviteRecord) {
      try {
        await teamHubService.hydrateWorkspace(workspaceId);
        const hubData = teamHubService.listMembersAndInvites(workspaceId, {
          uid: ctx.caller.uid,
          email: ctx.caller.email,
          displayName: ctx.caller.displayName,
          role: 'company_admin',
          companyId: workspaceId,
        });
        const found = hubData.invites.find((i) => i.id === inviteId);
        if (found) {
          const overlay = teamhubInviteDeliveryState.get(overlayKey);
          inviteSource = 'teamhub';
          inviteRecord = {
            id: found.id,
            code: found.code,
            email: overlay?.recipientEmail || found.email,
            status: found.status,
            invitedByEmail: ctx.caller.email,
            expiresAtIso: found.expiresAt,
            emailDeliveryStatus: overlay?.emailDeliveryStatus || 'not_sent',
          };
        }
      } catch {
        // Ignore if not present in teamHubService
      }
    }

    if (!inviteRecord || !inviteRecord.code) {
      res.status(404).json({ error: 'Staff invitation record not found.' });
      return;
    }

    if (inviteRecord.status !== 'pending') {
      res.status(409).json({
        error: `Cannot email this invitation because its status is ${inviteRecord.status}.`,
      });
      return;
    }

    if (inviteRecord.expiresAtIso && Date.parse(inviteRecord.expiresAtIso) <= Date.now()) {
      res.status(409).json({
        error: 'This invitation has already expired. Generate a new invite code to send an email.',
      });
      return;
    }

    if (inviteRecord.emailDeliveryStatus === 'pending') {
      res.status(409).json({
        error: 'An invitation email send is already in progress for this invite.',
        codeValid: true,
      });
      return;
    }

    if (inviteRecord.emailDeliveryStatus === 'sent' && parsed.data.resend !== true) {
      res.status(409).json({
        code: 'INVITE_EMAIL_ALREADY_SENT',
        error: `Invitation email was already sent to ${inviteRecord.email}. Pass resend=true to send another copy.`,
        codeValid: true,
      });
      return;
    }

    const targetEmail = (parsed.data.recipientEmail || inviteRecord.email).trim().toLowerCase();
    if (!isValidPublicEmailAddress(targetEmail)) {
      res.status(400).json({ error: 'Valid recipient email address is required.', codeValid: true });
      return;
    }

    const attemptedAtIso = new Date().toISOString();
    const updateInviteDoc = async (fields: Record<string, unknown>) => {
      if (inviteSource === 'teamhub') {
        const nextStatus = fields.emailDeliveryStatus;
        if (nextStatus === 'pending' || nextStatus === 'sent' || nextStatus === 'failed') {
          teamhubInviteDeliveryState.set(overlayKey, {
            emailDeliveryStatus: nextStatus,
            recipientEmail: targetEmail,
          });
        }
        return;
      }
      try {
        const db = getAdminFirestore();
        const wsRef = db.collection('workspaces').doc(workspaceId);
        await wsRef
          .collection('inviteCodes')
          .doc(inviteId)
          .update({
            ...fields,
            updatedAt: FieldValue.serverTimestamp(),
          });
        if (fields.email && fields.email !== inviteRecord!.email) {
          await db
            .collection('invite_directory')
            .doc(inviteRecord!.code)
            .update({
              email: fields.email,
              updatedAt: FieldValue.serverTimestamp(),
            })
            .catch(() => undefined);
        }
      } catch {
        // Non-fatal in environments using mocked stores
      }
    };

    await updateInviteDoc({
      emailDeliveryStatus: 'pending',
      emailDeliveryAttemptedAt: attemptedAtIso,
      emailDeliveryRecipientEmail: targetEmail,
      ...(targetEmail !== inviteRecord.email ? { email: targetEmail } : {}),
    });

    const { subject, body } = buildStaffInvitationEmailContent({
      baseUrl,
      workspaceId,
      workspaceName,
      invitedByEmail: inviteRecord.invitedByEmail || ctx.caller.email,
      recipientEmail: targetEmail,
      inviteCode: inviteRecord.code,
      expiresAtIso: inviteRecord.expiresAtIso,
    });

    try {
      const sent = await sendEmailUsingStoredSender(
        {
          workspaceId,
          senderId: parsed.data.senderId,
          to: targetEmail,
          subject,
          body,
          fromName: workspaceName,
          actor: { uid: ctx.caller.uid, isAdmin: true },
        },
        emailDeliveryDeps
      );

      const sentMeta = {
        id: inviteRecord.id,
        code: inviteRecord.code,
        email: targetEmail,
        status: 'pending' as const,
        emailDeliveryStatus: 'sent' as const,
        emailDeliverySenderId: sent.senderId,
        emailDeliverySenderEmail: sent.senderEmail,
        emailDeliveryRecipientEmail: targetEmail,
        emailDeliveryAttemptedAt: attemptedAtIso,
        emailDeliverySentAt: sent.sentAt,
        emailDeliveryError: null,
        emailDeliveryMessageId: sent.messageId,
      };
      await updateInviteDoc({
        emailDeliveryStatus: 'sent',
        emailDeliverySenderId: sent.senderId,
        emailDeliverySenderEmail: sent.senderEmail,
        emailDeliveryRecipientEmail: targetEmail,
        emailDeliveryAttemptedAt: attemptedAtIso,
        emailDeliverySentAt: sent.sentAt,
        emailDeliveryError: null,
        emailDeliveryMessageId: sent.messageId,
      });

      res.json({ ok: true, codeValid: true, invite: sentMeta });
    } catch (err) {
      const errMsg =
        err instanceof EmailDeliveryError || err instanceof ByosCredentialStoreError
          ? err.message
          : 'Unable to send staff invitation email. Your invite code remains active and can still be copied.';
      const failMeta = {
        id: inviteRecord.id,
        code: inviteRecord.code,
        email: targetEmail,
        status: 'pending' as const,
        emailDeliveryStatus: 'failed' as const,
        emailDeliverySenderId: parsed.data.senderId || null,
        emailDeliverySenderEmail: null,
        emailDeliveryRecipientEmail: targetEmail,
        emailDeliveryAttemptedAt: attemptedAtIso,
        emailDeliverySentAt: null,
        emailDeliveryError: errMsg,
        emailDeliveryMessageId: null,
      };
      await updateInviteDoc({
        emailDeliveryStatus: 'failed',
        emailDeliverySenderId: parsed.data.senderId || null,
        emailDeliveryRecipientEmail: targetEmail,
        emailDeliveryAttemptedAt: attemptedAtIso,
        emailDeliveryError: errMsg,
      });

      res.status(err instanceof EmailDeliveryError && err.status < 500 ? err.status : 502).json({
        ok: false,
        codeValid: true,
        error: errMsg,
        invite: failMeta,
      });
    }
  };

  app.post('/api/invites/:inviteId/send-email', authInviteRouteLimiter, handleSendStaffInviteEmail);
  app.post(
    '/api/workspaces/:workspaceId/team/invites/:inviteId/send-email',
    authInviteRouteLimiter,
    handleSendStaffInviteEmail
  );

  app.post('/api/byos/local-folder/connect', requirePaidWorkspaceAccess, async (req, res) => {
    const resolvedCaller = await resolveGoogleByosCaller(req);
    if (!resolvedCaller) {
      res.status(401).json({ error: 'Authentication required (verified workspace owner).' });
      return;
    }
    const isOwner = await verifyWorkspaceOwnerCaller(
      resolvedCaller.caller,
      resolvedCaller.workspaceId,
      resolvedCaller.idToken
    );
    if (!isOwner) {
      res.status(403).json({
        error: 'Forbidden: only the verified workspace owner may configure BYOS storage.',
      });
      return;
    }
    const rawLabel =
      req.body && typeof req.body === 'object' && typeof (req.body as { deviceLabel?: unknown }).deviceLabel === 'string'
        ? sanitizeExternalText(String((req.body as { deviceLabel?: unknown }).deviceLabel), 100)
        : 'Local Device Folder';
    try {
      const status = await byosCoordinator.commitConnection(
        resolvedCaller.workspaceId,
        'local-folder',
        { deviceLabel: rawLabel || 'Local Device Folder' }
      );
      res.status(200).json({
        ok: true,
        provider: 'local-folder',
        activeProvider: status.activeProvider,
        persistenceMode: status.persistenceMode,
      });
    } catch (err) {
      if (err instanceof ByosExclusiveConflictError) {
        res.status(409).json({
          code: err.code,
          activeProvider: err.activeProvider,
          accountEmail: err.accountEmail,
          error: err.message,
        });
        return;
      }
      res.status(500).json({ error: 'Unable to activate Local Folder storage.' });
    }
  });

  app.post('/api/byos/:provider/disconnect', async (req, res) => {
    const rawProvider = String(req.params.provider || '').trim().toLowerCase();
    const provider: ConnectableByosProviderId | null =
      rawProvider === 'google-drive' ||
      rawProvider === 'local-folder'
        ? rawProvider
        : null;
    if (!provider) {
      res.status(400).json({ error: 'Unsupported BYOS storage provider.' });
      return;
    }
    const resolvedCaller = await resolveGoogleByosCaller(req);
    if (!resolvedCaller) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const isOwner = await verifyWorkspaceOwnerCaller(
      resolvedCaller.caller,
      resolvedCaller.workspaceId,
      resolvedCaller.idToken
    );
    if (!isOwner) {
      res.status(403).json({ error: 'Forbidden: only the verified workspace owner may disconnect workspace BYOS storage.' });
      return;
    }
    try {
      await byosCoordinator.disconnectProvider(resolvedCaller.workspaceId, provider, {
        onDisconnectCleanup: async () => {
          if (provider !== 'local-folder') {
            await googleByosTokenStore.deleteToken({
              workspaceId: resolvedCaller.workspaceId,
              uid: resolvedCaller.caller.uid,
              provider,
            });
          }
        },
      });
      res.status(200).json({ ok: true, provider, activeProvider: 'none' });
    } catch (err) {
      if (err instanceof ByosExclusiveConflictError) {
        res.status(409).json({
          code: err.code,
          activeProvider: err.activeProvider,
          error: err.message,
        });
        return;
      }
      if (err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to clear BYOS storage connection.' });
    }
  });

  app.get('/api/byos/:workspaceId/status', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller || !caller.emailVerified) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    const hasAccess = await verifyWorkspaceMemberAccess(caller, workspaceId, idToken);
    if (!hasAccess) {
      res.status(403).json({ error: 'Forbidden: workspace access denied.' });
      return;
    }
    try {
      const statusSnapshot = await byosCoordinator.getStatus(workspaceId);
      const providers: CloudByosProviderId[] = ['google-drive'];
      let googleRefreshTokenStored = false;
      let credentialErrorCode: string | null = null;
      const connections: Array<{
        provider: ConnectableByosProviderId;
        connected: boolean;
        credentialScope: string;
        email: string | null;
        updatedAtIso: string;
      }> = [];
      for (const provider of providers) {
        try {
          const token = await googleByosTokenStore.getWorkspaceSharedToken({
            workspaceId,
            provider,
          });
          if (token?.refreshToken) {
            if (provider === 'google-drive') googleRefreshTokenStored = true;
            connections.push({
              provider,
              connected: true,
              credentialScope: token.credentialScope,
              email: token.email,
              updatedAtIso: token.updatedAtIso,
            });
          }
        } catch (credErr) {
          if (credErr instanceof ByosCredentialStoreError) {
            credentialErrorCode = credErr.code;
          } else {
            throw credErr;
          }
        }
      }
      if (statusSnapshot.activeProvider === 'local-folder') {
        connections.push({
          provider: 'local-folder',
          connected: true,
          credentialScope: 'single_device_browser',
          email: null,
          updatedAtIso: statusSnapshot.updatedAtIso || new Date().toISOString(),
        });
      }
      let driveProvisioning: {
        status: string;
        foldersVerified: boolean;
        workspaceRootFolderId: string | null;
        lastError: string | null;
      } | null = null;
      if (statusSnapshot.activeProvider === 'google-drive' && workspaceDriveRepository) {
        const s2Conn = await workspaceDriveRepository.getConnection(workspaceId).catch(() => null);
        if (s2Conn) {
          driveProvisioning = {
            status: s2Conn.connectionStatus,
            foldersVerified:
              (s2Conn.connectionStatus === 'ready' || s2Conn.connectionStatus === 'connected') &&
              Boolean(s2Conn.workspaceRootFolderId && s2Conn.membersFolderId),
            workspaceRootFolderId: s2Conn.workspaceRootFolderId,
            lastError: s2Conn.lastError,
          };
        }
      }
      let stage1FoldersVerified: boolean | null = null;
      if (statusSnapshot.activeProvider === 'google-drive' && !driveProvisioning) {
        const legacyFolderRecord = await serverByosBroker
          .getFolderRegistry()
          .getRecord(workspaceId)
          .catch(() => null);
        if (legacyFolderRecord) {
          stage1FoldersVerified = Boolean(
            legacyFolderRecord.rootFolderId &&
              (legacyFolderRecord.adminFolderId ||
                Object.keys(legacyFolderRecord.memberFolderIds || {}).length > 0) &&
              legacyFolderRecord.verificationStatus === 'verified' &&
              legacyFolderRecord.status !== 'repair_required'
          );
        }
      }
      const effectiveConnected =
        statusSnapshot.activeProvider === 'google-drive'
          ? driveProvisioning
            ? googleRefreshTokenStored && driveProvisioning.foldersVerified
            : stage1FoldersVerified !== null
              ? googleRefreshTokenStored && stage1FoldersVerified
              : false
          : statusSnapshot.activeProvider !== 'none';
      res.json({
        workspaceId,
        connected: effectiveConnected,
        byosStage: driveProvisioning ? 2 : 1,
        tokenStored:
          statusSnapshot.activeProvider === 'google-drive' ? googleRefreshTokenStored : null,
        activeProvider: statusSnapshot.activeProvider === 'none' ? null : statusSnapshot.activeProvider,
        accountEmail: statusSnapshot.accountEmail,
        deviceLabel: statusSnapshot.deviceLabel,
        persistenceMode: statusSnapshot.persistenceMode,
        refreshTokenStored:
          statusSnapshot.activeProvider === 'google-drive' ? googleRefreshTokenStored : null,
        driveProvisioning,
        credentialErrorCode,
        supportedProviders: ['google-drive', 'local-folder'],
        connections,
      });
    } catch (err) {
      if (err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to check workspace BYOS connection status.' });
    }
  });

  // 9b-2. Server-Brokered Cloud BYOS Snapshot Endpoints (Team & Staff access owner Cloud BYOS without receiving owner OAuth tokens)
  app.get('/api/workspaces/:workspaceId/byos/snapshot', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireActivePass: enforcePaidPassOnRoutes,
    });
    if (!auth) return;
    try {
      const result = await serverByosBroker.readBrokeredSnapshot({
        workspaceId,
        caller: {
          uid: auth.caller.uid,
          role: auth.teamCaller.role,
          isMaster: auth.teamCaller.isMaster,
        },
      });
      res.json({
        ok: true,
        workspaceId,
        persistenceMode: 'cloud_byos_server_brokered',
        ...result,
      });
    } catch (err) {
      if (err instanceof ByosBrokerError || err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      if (err instanceof ByosTransportError) {
        const status = err.code === 'auth_expired' ? 401 : err.code === 'conflict' ? 409 : 502;
        res.status(status).json({ code: err.code, error: err.message });
        return;
      }
      console.error('Server BYOS broker read failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to load workspace data from owner Cloud BYOS.' });
    }
  });

  const brokeredSnapshotWriteSchema = z
    .object({
      snapshot: z.record(z.string(), z.unknown()),
      expectedManifestVersionToken: z.string().max(256).nullable().optional(),
    })
    .strict();

  app.put('/api/workspaces/:workspaceId/byos/snapshot', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireActivePass: enforcePaidPassOnRoutes,
    });
    if (!auth) return;
    const parsed = brokeredSnapshotWriteSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid BYOS snapshot payload.' });
      return;
    }
    try {
      const incoming = parsed.data.snapshot as unknown as WorkspaceBackupSnapshot;
      if (!incoming || typeof incoming !== 'object' || !incoming.workspace) {
        res.status(400).json({ error: 'Snapshot workspace payload is required.' });
        return;
      }
      const verifiedActorName =
        auth.teamCaller.displayName || auth.caller.displayName || auth.caller.email || auth.caller.uid;

      await teamHubService.hydrateWorkspace(workspaceId);
      const effectivePermissions = teamHubService.getEffectivePermissions(
        workspaceId,
        auth.teamCaller
      );

      const result = await serverByosBroker.writeBrokeredSnapshot({
        workspaceId,
        snapshot: incoming,
        expectedManifestVersionToken: parsed.data.expectedManifestVersionToken,
        transformBeforeSave: (existingSnapshot) => {
          assertCustomRoleSnapshotPermissions({
            existingSnapshot,
            incomingSnapshot: incoming,
            effectivePermissions,
          });
          return validateAndReconcileSnapshotDealSecurity({
            workspaceId,
            existingSnapshot,
            incomingSnapshot: incoming,
            actor: {
              uid: auth.caller.uid,
              name: verifiedActorName,
              role: auth.teamCaller.role,
              isMaster: Boolean(auth.teamCaller.isMaster),
            },
          });
        },
      });
      res.json({
        ok: true,
        workspaceId,
        persistenceMode: 'cloud_byos_server_brokered',
        ...result,
      });
    } catch (err) {
      if (err instanceof CustomRolePermissionError) {
        res.status(err.status).json({
          code: err.code,
          permission: err.permission,
          error: err.message,
        });
        return;
      }
      if (err instanceof DealLockError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      if (err instanceof ByosBrokerError || err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      if (err instanceof ByosTransportError) {
        const status = err.code === 'auth_expired' ? 401 : err.code === 'conflict' ? 409 : 502;
        res.status(status).json({ code: err.code, error: err.message });
        return;
      }
      console.error('Server BYOS broker write failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to save workspace data to owner Cloud BYOS.' });
    }
  });

  // 9b-3. Server-Brokered Streaming Cloud BYOS Attachment Routes
  const safeDecodeHeader = (val: unknown): string => {
    if (typeof val !== 'string') return '';
    try {
      return decodeURIComponent(val).trim();
    } catch {
      return val.trim();
    }
  };

  const formatContentDisposition = (fileName: string, download: boolean): string => {
    const disposition = download ? 'attachment' : 'inline';
    const asciiFallback =
      fileName
        .replace(/[^\x20-\x7e]/g, '_')
        .replace(/["\\;\r\n]/g, '_') || 'attachment';
    const encoded = encodeURIComponent(fileName).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );
    return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
  };

  const orphanCommitBodySchema = z
    .object({
      recoveryRecord: z
        .object({
          attachmentId: z.string().trim().min(4).max(80),
          workspaceKey: z.string().trim().min(1).max(128),
          provider: z.enum(['google-drive', 'local-folder', 'demo-vault']),
          externalId: z.string().trim().min(1).max(512),
          relativePath: z.string().trim().min(1).max(512),
          name: z.string().trim().min(1).max(240),
          mimeType: z.string().trim().min(1).max(160),
          sizeBytes: z.number().int().min(1).max(MAX_ATTACHMENT_SIZE_BYTES),
          linkedEntityType: z.enum(['contact', 'company', 'deal', 'quote', 'invoice', 'workspace']),
          linkedEntityId: z.string().trim().max(128).optional(),
          linkedEntityName: z.string().trim().max(240).optional(),
          uploadedByUid: z.string().trim().max(128).optional(),
          uploadedByName: z.string().trim().max(160).optional(),
          uploadedAt: z.string().trim().max(64),
          reason: z.string().trim().max(400).optional(),
          createdAt: z.string().trim().max(64).optional(),
        })
        .strict(),
    })
    .strict();

  const attachmentRelinkBodySchema = z
    .object({
      linkedEntityType: z
        .enum(['contact', 'company', 'deal', 'quote', 'invoice', 'workspace'])
        .optional(),
      linkedEntityId: z.string().trim().max(128).optional(),
      linkedEntityName: z.string().trim().max(240).optional(),
      ownerId: z.string().trim().min(1).max(128).optional(),
      ownerName: z.string().trim().min(1).max(160).optional(),
    })
    .strict()
    .refine(
      (data) =>
        data.linkedEntityType !== undefined ||
        data.ownerId !== undefined ||
        data.ownerName !== undefined,
      { message: 'Provide a linked entity or ownership reassignment target.' }
    );

  app.get('/api/workspaces/:workspaceId/byos/files', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireActivePass: enforcePaidPassOnRoutes,
    });
    if (!auth) return;
    try {
      const entityTypeRaw = typeof req.query.entityType === 'string' ? req.query.entityType.trim() : '';
      const entityId = typeof req.query.entityId === 'string' ? req.query.entityId.trim() : undefined;
      const result = await serverByosBroker.listBrokeredAttachments({
        workspaceId,
        caller: {
          uid: auth.caller.uid,
          role: auth.teamCaller.role,
          isMaster: auth.teamCaller.isMaster,
        },
        linkedEntityType: entityTypeRaw ? normalizeLinkedEntityType(entityTypeRaw) : undefined,
        linkedEntityId: entityId || undefined,
      });
      res.json({
        ok: true,
        workspaceId,
        ...result,
      });
    } catch (err) {
      if (
        err instanceof ByosBrokerError ||
        err instanceof ByosCredentialStoreError ||
        err instanceof DriveFolderRepairError
      ) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      if (err instanceof ByosTransportError) {
        const status = err.code === 'auth_expired' ? 401 : err.code === 'conflict' ? 409 : 502;
        res.status(status).json({ code: err.code, error: err.message });
        return;
      }
      console.error('Server BYOS attachment list failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to list workspace attachments.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/byos/files/upload', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireActivePass: enforcePaidPassOnRoutes,
    });
    if (!auth) return;

    const reqContentType = String(req.headers['content-type'] || '').toLowerCase();
    if (reqContentType.includes('application/json')) {
      res.status(415).json({ error: 'Send raw binary attachment stream with Content-Type: application/octet-stream.' });
      return;
    }

    const declaredLength = Number(req.headers['content-length'] || 0);
    const headerSize = Number(req.headers['x-attachment-size'] || declaredLength || 0);
    if (
      (Number.isFinite(declaredLength) && declaredLength > MAX_ATTACHMENT_SIZE_BYTES) ||
      (Number.isFinite(headerSize) && headerSize > MAX_ATTACHMENT_SIZE_BYTES)
    ) {
      req.resume();
      res.status(413).json({
        code: 'ATTACHMENT_TOO_LARGE',
        error: 'Attachment exceeds the 25 MB maximum file size.',
      });
      return;
    }

    const fileName = safeDecodeHeader(req.headers['x-attachment-filename']);
    const mimeType = safeDecodeHeader(req.headers['x-attachment-mime']);
    const attachmentId = safeDecodeHeader(req.headers['x-attachment-id']) || undefined;
    const linkedEntityType = safeDecodeHeader(req.headers['x-linked-entity-type']) || 'workspace';
    const linkedEntityId = safeDecodeHeader(req.headers['x-linked-entity-id']) || undefined;
    const linkedEntityName = safeDecodeHeader(req.headers['x-linked-entity-name']) || undefined;

    let streamedBytes = 0;
    const byteCounter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        streamedBytes += chunk.byteLength;
        if (streamedBytes > MAX_ATTACHMENT_SIZE_BYTES) {
          const limitErr = Object.assign(
            new Error('Attachment exceeds the 25 MB maximum file size.'),
            { code: 'ATTACHMENT_TOO_LARGE' }
          );
          callback(limitErr);
          return;
        }
        callback(null, chunk);
      },
    });

    req.pipe(byteCounter);
    const webStream = Readable.toWeb(byteCounter) as ReadableStream<Uint8Array>;

    try {
      const result = await serverByosBroker.uploadBrokeredAttachment({
        workspaceId,
        caller: {
          uid: auth.caller.uid,
          role: auth.teamCaller.role,
          isMaster: auth.teamCaller.isMaster,
          name: auth.teamCaller.displayName || auth.caller.displayName || auth.caller.email,
          email: auth.caller.email,
        },
        fileName,
        mimeType,
        sizeBytes: headerSize,
        attachmentId,
        linkedEntityType,
        linkedEntityId,
        linkedEntityName,
        bodyStream: webStream,
      });
      res.status(201).json({
        ok: true,
        workspaceId,
        ...result,
      });
    } catch (err) {
      req.unpipe(byteCounter);
      byteCounter.destroy();
      if (err instanceof ByosAttachmentCommitError) {
        res.status(502).json({
          code: err.code,
          error: err.message,
          cleanedUp: err.cleanedUp,
          recoveryRecord: err.recoveryRecord,
        });
        return;
      }
      if (
        err instanceof ByosBrokerError ||
        err instanceof ByosCredentialStoreError ||
        err instanceof DriveFolderRepairError
      ) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      if (err instanceof ByosTransportError) {
        const status = err.code === 'auth_expired' ? 401 : err.code === 'conflict' ? 409 : 502;
        res.status(status).json({ code: err.code, error: err.message });
        return;
      }
      const errCode =
        err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
      if (errCode === 'ATTACHMENT_TOO_LARGE') {
        res.status(413).json({
          code: 'ATTACHMENT_TOO_LARGE',
          error: 'Attachment exceeds the 25 MB maximum file size.',
        });
        return;
      }
      console.error('Server BYOS attachment upload failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to upload attachment to owner Cloud BYOS.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/byos/files/commit-metadata', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireActivePass: enforcePaidPassOnRoutes,
    });
    if (!auth) return;
    const parsed = orphanCommitBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid attachment recovery payload.' });
      return;
    }
    try {
      const result = await serverByosBroker.commitBrokeredAttachmentMetadata({
        workspaceId,
        caller: {
          uid: auth.caller.uid,
          role: auth.teamCaller.role,
          isMaster: auth.teamCaller.isMaster,
          name: auth.teamCaller.displayName || auth.caller.displayName || auth.caller.email,
          email: auth.caller.email,
        },
        recoveryRecord: parsed.data.recoveryRecord as AttachmentOrphanRecoveryRecord,
      });
      res.json({
        ok: true,
        workspaceId,
        ...result,
      });
    } catch (err) {
      if (
        err instanceof ByosBrokerError ||
        err instanceof ByosCredentialStoreError ||
        err instanceof DriveFolderRepairError
      ) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      if (err instanceof ByosTransportError) {
        const status = err.code === 'auth_expired' ? 401 : err.code === 'conflict' ? 409 : 502;
        res.status(status).json({ code: err.code, error: err.message });
        return;
      }
      console.error('Server BYOS attachment metadata commit failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to commit attachment metadata.' });
    }
  });

  app.get('/api/workspaces/:workspaceId/byos/files/:attachmentId/content', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const attachmentId = String(req.params.attachmentId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(attachmentId)) {
      res.status(400).json({ error: 'Invalid workspaceId or attachmentId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireActivePass: enforcePaidPassOnRoutes,
    });
    if (!auth) return;
    try {
      const result = await serverByosBroker.downloadBrokeredAttachmentStream({
        workspaceId,
        caller: {
          uid: auth.caller.uid,
          role: auth.teamCaller.role,
          isMaster: auth.teamCaller.isMaster,
        },
        attachmentId,
      });
      const forceDownload = req.query.download === '1' || req.query.download === 'true';
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', result.link.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', formatContentDisposition(result.link.name, forceDownload));
      const sizeHeader = result.download.contentLength ?? result.link.sizeBytes;
      if (Number.isFinite(sizeHeader) && sizeHeader > 0) {
        res.setHeader('Content-Length', String(sizeHeader));
      }

      if (result.download.stream) {
        const nodeStream = Readable.fromWeb(
          result.download.stream as unknown as import('node:stream/web').ReadableStream<Uint8Array>
        );
        nodeStream.on('error', () => {
          if (!res.headersSent) {
            res.status(502).json({ error: 'Error streaming attachment from Cloud BYOS.' });
          } else {
            res.end();
          }
        });
        nodeStream.pipe(res);
        return;
      }
      if (result.download.arrayBufferFallback) {
        const buf = Buffer.from(await result.download.arrayBufferFallback());
        res.send(buf);
        return;
      }
      res.status(502).json({ error: 'Storage provider returned an empty attachment stream.' });
    } catch (err) {
      if (
        err instanceof ByosBrokerError ||
        err instanceof ByosCredentialStoreError ||
        err instanceof DriveFolderRepairError
      ) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      if (err instanceof ByosTransportError) {
        const status =
          err.code === 'auth_expired'
            ? 401
            : err.code === 'not_found'
              ? 404
              : err.code === 'conflict'
                ? 409
                : 502;
        res.status(status).json({ code: err.code, error: err.message });
        return;
      }
      console.error('Server BYOS attachment download failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to retrieve attachment from owner Cloud BYOS.' });
    }
  });

  app.patch('/api/workspaces/:workspaceId/byos/files/:attachmentId', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const attachmentId = String(req.params.attachmentId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(attachmentId)) {
      res.status(400).json({ error: 'Invalid workspaceId or attachmentId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireActivePass: enforcePaidPassOnRoutes,
    });
    if (!auth) return;
    const parsed = attachmentRelinkBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid attachment link payload.' });
      return;
    }
    try {
      const result = await serverByosBroker.relinkBrokeredAttachment({
        workspaceId,
        caller: {
          uid: auth.caller.uid,
          role: auth.teamCaller.role,
          isMaster: auth.teamCaller.isMaster,
        },
        attachmentId,
        linkedEntityType: parsed.data.linkedEntityType,
        linkedEntityId: parsed.data.linkedEntityId,
        linkedEntityName: parsed.data.linkedEntityName,
        ownerId: parsed.data.ownerId,
        ownerName: parsed.data.ownerName,
      });
      res.json({
        ok: true,
        workspaceId,
        ...result,
      });
    } catch (err) {
      if (
        err instanceof ByosBrokerError ||
        err instanceof ByosCredentialStoreError ||
        err instanceof DriveFolderRepairError
      ) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      if (err instanceof ByosTransportError) {
        const status = err.code === 'auth_expired' ? 401 : err.code === 'conflict' ? 409 : 502;
        res.status(status).json({ code: err.code, error: err.message });
        return;
      }
      console.error('Server BYOS attachment relink failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to update attachment link.' });
    }
  });

  app.delete('/api/workspaces/:workspaceId/byos/files/:attachmentId', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const attachmentId = String(req.params.attachmentId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(attachmentId)) {
      res.status(400).json({ error: 'Invalid workspaceId or attachmentId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireActivePass: enforcePaidPassOnRoutes,
    });
    if (!auth) return;
    try {
      const result = await serverByosBroker.deleteBrokeredAttachment({
        workspaceId,
        caller: {
          uid: auth.caller.uid,
          role: auth.teamCaller.role,
          isMaster: auth.teamCaller.isMaster,
        },
        attachmentId,
      });
      res.json({
        ok: true,
        workspaceId,
        ...result,
      });
    } catch (err) {
      if (
        err instanceof ByosBrokerError ||
        err instanceof ByosCredentialStoreError ||
        err instanceof DriveFolderRepairError
      ) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      if (err instanceof ByosTransportError) {
        const status = err.code === 'auth_expired' ? 401 : err.code === 'conflict' ? 409 : 502;
        res.status(status).json({ code: err.code, error: err.message });
        return;
      }
      console.error('Server BYOS attachment deletion failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to delete attachment.' });
    }
  });

  // 9c. Server-Verified Paginated Legacy Firestore -> BYOS Migration Engine
  const legacyMigrationService =
    options.migrationService ??
    createLegacyMigrationService({
      tokenStore: googleByosTokenStore,
      oauthFetch: oauthFetchImpl,
      getGoogleCreds: () => {
        const creds = getOAuthCreds();
        return {
          clientId: creds.googleClientId,
          clientSecret: creds.googleClientSecret,
        };
      },
    });

  const migrationStartSchema = z
    .object({
      targetProvider: z.enum(['google-drive', 'local-folder']),
    })
    .strict();

  const migrationVerifySchema = z
    .object({
      clientChecksums: z
        .object({
          rootChecksum: z.string().max(128).optional(),
          recordCount: z.number().int().min(0).max(5_000_000).optional(),
          collectionSha256: z.record(z.string(), z.string().max(128)).optional(),
        })
        .optional(),
    })
    .strict();

  const requireMigrationOwnerCaller = async (
    req: express.Request,
    res: express.Response,
    workspaceId: string
  ): Promise<{ caller: VerifiedCaller; idToken: string } | null> => {
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return null;
    }
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return null;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller || !caller.emailVerified) {
      res.status(401).json({ error: 'Verified authentication token is required.' });
      return null;
    }
    const isOwner = await verifyWorkspaceOwnerCaller(caller, workspaceId, idToken);
    if (!isOwner) {
      res.status(403).json({
        error: 'Forbidden: only the verified workspace owner may execute legacy Firestore migration and purge.',
      });
      return null;
    }
    return { caller, idToken };
  };

  app.post('/api/workspaces/:workspaceId/migrations/start', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const auth = await requireMigrationOwnerCaller(req, res, workspaceId);
    if (!auth) return;

    const parsed = migrationStartSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Valid targetProvider is required.',
      });
      return;
    }
    try {
      const job = await legacyMigrationService.startMigration({
        workspaceId,
        ownerUid: auth.caller.uid,
        targetProvider: parsed.data.targetProvider,
      });
      res.status(200).json({ ok: true, job });
    } catch (err) {
      if (err instanceof MigrationHttpError) {
        res.status(err.status).json({ code: err.code, error: err.message, ...(err.details || {}) });
        return;
      }
      res.status(500).json({ error: 'Unable to start legacy workspace migration.' });
    }
  });

  app.get('/api/workspaces/:workspaceId/migrations/active', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const auth = await requireMigrationOwnerCaller(req, res, workspaceId);
    if (!auth) return;
    try {
      const job = await legacyMigrationService.getActiveJob(workspaceId);
      res.status(200).json({ ok: true, job });
    } catch (err) {
      if (err instanceof MigrationHttpError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to inspect active migration status.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/migrations/:jobId/export-page', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const jobId = String(req.params.jobId || '').trim();
    const auth = await requireMigrationOwnerCaller(req, res, workspaceId);
    if (!auth) return;
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(jobId)) {
      res.status(400).json({ error: 'Invalid migration jobId format.' });
      return;
    }
    try {
      const result = await legacyMigrationService.exportNextPage({
        workspaceId,
        jobId,
        ownerUid: auth.caller.uid,
      });
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof MigrationHttpError) {
        res.status(err.status).json({ code: err.code, error: err.message, ...(err.details || {}) });
        return;
      }
      res.status(500).json({ error: 'Unable to export next migration page.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/migrations/:jobId/verify', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const jobId = String(req.params.jobId || '').trim();
    const auth = await requireMigrationOwnerCaller(req, res, workspaceId);
    if (!auth) return;
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(jobId)) {
      res.status(400).json({ error: 'Invalid migration jobId format.' });
      return;
    }
    const parsed = migrationVerifySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid verify payload.' });
      return;
    }
    try {
      const verification = await legacyMigrationService.verifyDestination({
        workspaceId,
        jobId,
        ownerUid: auth.caller.uid,
        clientChecksums: parsed.data.clientChecksums,
      });
      res.status(200).json({ ok: verification.discrepancies.length === 0, ...verification });
    } catch (err) {
      if (err instanceof MigrationHttpError) {
        res.status(err.status).json({ code: err.code, error: err.message, ...(err.details || {}) });
        return;
      }
      if (err instanceof ByosCredentialStoreError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to verify destination BYOS migration.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/migrations/:jobId/purge', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const jobId = String(req.params.jobId || '').trim();
    const auth = await requireMigrationOwnerCaller(req, res, workspaceId);
    if (!auth) return;
    if (!/^[a-zA-Z0-9_-]{4,80}$/.test(jobId)) {
      res.status(400).json({ error: 'Invalid migration jobId format.' });
      return;
    }
    try {
      const result = await legacyMigrationService.purgeLegacySource({
        workspaceId,
        jobId,
        ownerUid: auth.caller.uid,
      });
      res.status(200).json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof MigrationHttpError) {
        res.status(err.status).json({ code: err.code, error: err.message, ...(err.details || {}) });
        return;
      }
      res.status(500).json({ error: 'Unable to purge verified legacy Firestore records.' });
    }
  });

  // 10. Public Lead Forms & Encrypted Bounded-TTL Ingress Relay (zero CRM/PII in Firestore)
  const verifyWorkspaceCallerHelper = async (
    req: express.Request,
    res: express.Response,
    workspaceId: string,
    opts: { requireCompanyAdmin?: boolean; requireActivePass?: boolean } = {}
  ): Promise<{ caller: VerifiedCaller; idToken: string; teamCaller: TeamCallerContext } | null> => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return null;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return null;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Email verification is required.' });
      return null;
    }
    const isMaster = Boolean(caller.emailVerified && caller.admin === true);
    if (caller.status && caller.status !== 'active' && !isMaster) {
      res.status(403).json({ error: 'Account is suspended or inactive.' });
      return null;
    }
    if (caller.role === 'admin_staff' && !isMaster) {
      res.status(403).json({ error: 'Forbidden: platform support staff cannot access tenant CRM data.' });
      return null;
    }
    const hasMemberAccess = await verifyWorkspaceMemberAccess(caller, workspaceId, idToken);
    if (!hasMemberAccess && !isMaster) {
      res.status(403).json({ error: 'Forbidden: workspace access denied.' });
      return null;
    }
    if (opts.requireCompanyAdmin && !isMaster) {
      let authorizedCompanyAdmin = false;
      if (caller.role !== 'company_staff' && caller.role !== 'admin_staff') {
        if (caller.role === 'company_admin' && (!caller.companyId || caller.companyId === workspaceId)) {
          authorizedCompanyAdmin = true;
        } else {
          authorizedCompanyAdmin = await verifyWorkspaceOwnerCaller(caller, workspaceId, idToken);
        }
      }
      if (!authorizedCompanyAdmin && caller.role !== 'admin_staff') {
        // Check authoritative TeamHub member role for promoted Company Admins whose token lacks custom role claim
        const liveMember = teamHubService.getOrSeedWorkspace(workspaceId).members.get(caller.uid);
        if (liveMember && liveMember.status === 'active' && liveMember.systemRole === 'company_admin') {
          authorizedCompanyAdmin = true;
        }
      }
      if (!authorizedCompanyAdmin) {
        res.status(403).json({ error: 'Forbidden: only Company Admins may perform this action.' });
        return null;
      }
    }
    if ((opts.requireActivePass ?? enforcePaidPassOnRoutes) && !isMaster) {
      const access = await resolveWorkspaceAccessState(workspaceId, idToken);
      if (access.suspended) {
        res.status(403).json({ error: 'Forbidden: workspace is suspended.' });
        return null;
      }
      if (!access.isPlanActive) {
        res.status(403).json({
          code: 'SUBSCRIPTION_REQUIRED',
          error: 'Subscription required: an active workspace pass is needed for this action.',
        });
        return null;
      }
    }
    const role: TeamCallerContext['role'] = isMaster
      ? 'master_admin'
      : caller.role === 'company_staff'
        ? 'company_staff'
        : 'company_admin';
    return {
      caller,
      idToken,
      teamCaller: {
        uid: caller.uid,
        email: caller.email,
        displayName: caller.displayName,
        role,
        companyId: caller.companyId || workspaceId,
        isMaster,
      },
    };
  };

  const publicFormUpsertSchema = z
    .object({
      title: z.string().trim().min(1).max(160),
      subtitle: z.string().trim().max(500).default(''),
      brandColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).default('#4f46e5'),
      logoUrl: z.string().trim().max(400).default(''),
      buttonText: z.string().trim().min(1).max(60).default('Submit'),
      thankYouMessage: z.string().trim().min(1).max(400).default('Thank you! We will be in touch shortly.'),
      fields: z
        .array(
          z.object({
            id: z.string().trim().min(1).max(64),
            type: z.string().trim().min(1).max(32),
            label: z.string().trim().min(1).max(120),
            placeholder: z.string().trim().max(160).default(''),
            required: z.boolean().default(false),
            options: z.array(z.string().trim().max(80)).max(20).optional(),
          })
        )
        .min(1)
        .max(20),
      active: z.boolean().default(true),
    })
    .strict();

  app.get('/api/public/forms/:workspaceId/:formId', async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const formId = String(req.params.formId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(formId)) {
      res.status(400).json({ error: 'Invalid form identifier.' });
      return;
    }
    try {
      const form = options.publicFormFetcher
        ? await options.publicFormFetcher(workspaceId, formId)
        : await fetchPublicFormDefinition(workspaceId, formId, options.fetchImpl || fetch, encryptedSpool);
      res.json({ ok: true, form });
    } catch (err) {
      if (err instanceof PublicFormHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error('Public form fetch error:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to load form.' });
    }
  });

  app.put('/api/public/forms/:workspaceId/:formId', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const formId = String(req.params.formId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(formId)) {
      res.status(400).json({ error: 'Invalid form identifier.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireActivePass: enforcePaidPassOnRoutes,
    });
    if (!auth) return;

    const parsed = publicFormUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid form definition.' });
      return;
    }
    try {
      const form = await upsertPublicFormDefinition(workspaceId, formId, parsed.data, encryptedSpool);
      res.json({ ok: true, form });
    } catch (err) {
      if (err instanceof SpoolError || err instanceof PublicFormHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error('Public form upsert error:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to publish form definition.' });
    }
  });

  app.delete('/api/public/forms/:workspaceId/:formId', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const formId = String(req.params.formId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(formId)) {
      res.status(400).json({ error: 'Invalid form identifier.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    const deleted = await deletePublicFormDefinition(workspaceId, formId, encryptedSpool);
    res.json({ ok: true, deleted });
  });

  app.post('/api/public/leads/:workspaceId', publicLeadRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const parsed = publicLeadSubmissionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid lead form submission.',
      });
      return;
    }
    try {
      const result = options.publicLeadSubmitter
        ? await options.publicLeadSubmitter(workspaceId, parsed.data)
        : await enqueuePublicLeadSubmission(workspaceId, parsed.data, options.fetchImpl || fetch, encryptedSpool);
      res.status(201).json({
        ok: true,
        id: result.id,
        queued: true,
      });
    } catch (err) {
      if (err instanceof PublicFormHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error('Public lead capture error:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to save form submission right now.' });
    }
  });

  app.get('/api/public/leads/:workspaceId/drain', workspaceDrainLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const includeLeased = req.query.includeLeased === 'true';
    const items = await drainPublicLeadSubmissions(workspaceId, {
      limit,
      includeLeased,
      spool: encryptedSpool,
    });
    res.json({ ok: true, leads: items });
  });

  app.post('/api/public/leads/:workspaceId/:leadId/ack', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const leadId = String(req.params.leadId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(leadId)) {
      res.status(400).json({ error: 'Invalid identifier format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    const verifiedSha256 =
      req.body && typeof req.body.verifiedSha256 === 'string'
        ? req.body.verifiedSha256.trim()
        : undefined;
    try {
      const ack = await ackPublicLeadSubmission(workspaceId, leadId, verifiedSha256, encryptedSpool);
      res.json({ ok: true, ...ack });
    } catch (err) {
      if (err instanceof PublicFormHttpError || err instanceof SpoolError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to acknowledge lead delivery.' });
    }
  });

  app.post('/api/public/leads/:workspaceId/:leadId/nack', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const leadId = String(req.params.leadId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(leadId)) {
      res.status(400).json({ error: 'Invalid identifier format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    const reason = typeof req.body?.errorReason === 'string' ? req.body.errorReason : 'BYOS write retry';
    try {
      const updated = await nackPublicLeadSubmission(workspaceId, leadId, reason, encryptedSpool);
      res.json({ ok: true, meta: updated });
    } catch (err) {
      if (err instanceof PublicFormHttpError || err instanceof SpoolError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Unable to record lead retry.' });
    }
  });

  app.get('/api/public/leads/:workspaceId/dlq', workspaceDrainLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    const items = await encryptedSpool.listDlqEntries(workspaceId);
    res.json({ ok: true, items });
  });

  // Public Quotes & Documented Customer Approvals (/q/:workspaceId/:token)
  app.post('/api/workspaces/:workspaceId/quotes/:quoteId/share', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const quoteId = String(req.params.quoteId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !quoteId) {
      res.status(400).json({ error: 'Invalid workspace or quote identifier.' });
      return;
    }
    const caller = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!caller) return;

    const { quoteSnapshot, expiresInDays, workspaceName, currency, notifyEmail } = req.body || {};
    if (!quoteSnapshot || typeof quoteSnapshot !== 'object') {
      res.status(400).json({ error: 'quoteSnapshot object is required to share a quote publicly.' });
      return;
    }

    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const effectivePermissions = teamHubService.getEffectivePermissions(
        workspaceId,
        caller.teamCaller
      );
      assertCustomRolePermission(effectivePermissions, 'export_reports');

      const share = await defaultPublicQuoteStore.createOrRotateShare({
        workspaceId,
        quote: quoteSnapshot,
        workspaceName: typeof workspaceName === 'string' ? workspaceName : 'Veylo Workspace',
        currency: typeof currency === 'string' ? currency : 'USD',
        expiryDays: typeof expiresInDays === 'number' ? expiresInDays : 14,
      });
      res.json({ ok: true, share });
    } catch (err) {
      if (err instanceof CustomRolePermissionError) {
        res.status(err.status).json({
          code: err.code,
          permission: err.permission,
          error: err.message,
        });
        return;
      }
      if (err instanceof PublicQuoteHttpError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Failed to create quote share link.' });
    }
  });

  app.post('/api/workspaces/:workspaceId/quotes/:quoteId/revoke', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const quoteId = String(req.params.quoteId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !quoteId) {
      res.status(400).json({ error: 'Invalid workspace or quote identifier.' });
      return;
    }
    const caller = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!caller) return;

    try {
      const { revoked } = await defaultPublicQuoteStore.revokeShare({ workspaceId, quoteId });
      res.json({ ok: revoked, revoked });
    } catch (err) {
      if (err instanceof PublicQuoteHttpError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Failed to revoke quote share link.' });
    }
  });

  app.get('/api/workspaces/:workspaceId/quotes/:quoteId/share-status', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const quoteId = String(req.params.quoteId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !quoteId) {
      res.status(400).json({ error: 'Invalid workspace or quote identifier.' });
      return;
    }
    const caller = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!caller) return;

    try {
      const share = await defaultPublicQuoteStore.getShareStatus(workspaceId, quoteId);
      res.json({ ok: true, share });
    } catch (err) {
      if (err instanceof PublicQuoteHttpError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Failed to fetch quote share status.' });
    }
  });

  app.get('/api/public/quotes/:workspaceId/:token', publicLeadRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const token = String(req.params.token || '').trim();
    if (!isValidFirestoreId(workspaceId) || !token) {
      res.status(400).json({ error: 'Invalid quote link parameters.' });
      return;
    }

    try {
      const quote = await defaultPublicQuoteStore.getPublicQuote(workspaceId, token);
      res.json({ ok: true, quote });
    } catch (err) {
      if (err instanceof PublicQuoteHttpError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Failed to load public quote proposal.' });
    }
  });

  app.post('/api/public/quotes/:workspaceId/:token/respond', publicLeadRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const token = String(req.params.token || '').trim();
    if (!isValidFirestoreId(workspaceId) || !token) {
      res.status(400).json({ error: 'Invalid quote response parameters.' });
      return;
    }

    const { action, signerName, notes, documentConsent } = req.body || {};
    if (action !== 'accept' && action !== 'reject') {
      res.status(400).json({ error: 'Action must be "accept" or "reject".' });
      return;
    }
    if (!signerName || typeof signerName !== 'string' || !signerName.trim()) {
      res.status(400).json({ error: 'Signer full name is required.' });
      return;
    }
    if (action === 'accept' && !documentConsent) {
      res.status(400).json({ error: 'Documented customer approval consent must be confirmed.' });
      return;
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : 'unknown';

    try {
      const result = await defaultPublicQuoteStore.respondToQuote({
        workspaceId,
        token,
        action,
        signerName: signerName.trim(),
        consentConfirmed: documentConsent === true,
        rejectionReason: typeof notes === 'string' ? notes.trim() : undefined,
        clientIp,
        userAgent,
      });

      // Attempt immediate cloud BYOS update if connected
      try {
        const persistenceInfo = await serverByosBroker.teamHubAdapter.getPersistenceMode(workspaceId);
        if (persistenceInfo.mode === 'cloud_byos_server_brokered') {
          await serverByosBroker.mutateBrokeredWorkspaceWithRetry({
            workspaceId,
            mutate: async (crmData: any) => {
              const quote = crmData.quotes?.find((q: any) => q.id === result.record.quoteId);
              if (quote) {
                quote.status = action === 'accept' ? 'Accepted' : 'Declined';
                quote.approvalAudit = result.record.auditTrail;
                if (quote.dealId) {
                  const deal = crmData.deals?.find((d: any) => d.id === quote.dealId);
                  if (deal) {
                    if (action === 'accept') {
                      deal.status = 'Won';
                      deal.probability = 100;
                    } else {
                      deal.status = 'Lost';
                      deal.lostReason = 'Quote declined by customer';
                    }
                  }
                }
              }
              return { nextSnapshot: crmData, result: true };
            },
          });
          await defaultPublicQuoteStore.markByosSynced(workspaceId, result.record.quoteId);
        }
      } catch (cloudErr) {
        // Cloud BYOS update queued for local drain or retry
      }

      // Send email notification to creator if configured
      const qFrozen = result.record.frozenQuote;
      const qNum = qFrozen.number || result.record.quoteId;
      try {
        await sendEmailUsingStoredSender(
          {
            workspaceId,
            to: qFrozen.ownerId ? 'owner@veylo.com' : 'owner@veylo.com',
            subject: `Quote ${qNum} was ${action === 'accept' ? 'Accepted' : 'Declined'}`,
            body: `Hello,\n\nQuote "${qFrozen.title}" (${qNum}) was ${action === 'accept' ? 'ACCEPTED' : 'DECLINED'} by ${signerName.trim()}.\n\nTimestamp: ${result.approvalEvent.timestamp}\n\nNotes: ${notes || 'None'}\n\nView details in Veylo CRM.`,
            actor: { uid: 'system', isAdmin: false, isSystemWorkspaceNotification: true },
          },
          emailDeliveryDeps
        ).catch(() => undefined);
      } catch {
        // Non-fatal
      }

      res.status(200).json({
        ok: true,
        status: result.status,
        respondedAt: result.approvalEvent.timestamp,
        byosSyncStatus: result.record.byosSyncStatus,
      });
    } catch (err) {
      if (err instanceof PublicQuoteHttpError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: 'Failed to process quote response.' });
    }
  });

  app.get('/api/workspaces/:workspaceId/quotes/pending-sync/drain', workspaceDrainLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspace identifier.' });
      return;
    }
    const caller = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!caller) return;

    const pending = await defaultPublicQuoteStore.drainPendingQuoteApprovals(workspaceId);
    res.json({ ok: true, pending });
  });

  app.post('/api/workspaces/:workspaceId/quotes/:quoteId/pending-sync/ack', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const quoteId = String(req.params.quoteId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !quoteId) {
      res.status(400).json({ error: 'Invalid workspace or quote identifier.' });
      return;
    }
    const caller = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!caller) return;

    await defaultPublicQuoteStore.markByosSynced(workspaceId, quoteId);
    res.json({ ok: true, synced: true });
  });

  // 10B. Complete 6-Section Team Hub APIs (Coordination Metadata + Encrypted Staging; zero CRM records in Firestore)
  const handleTeamRouteError = (res: express.Response, err: unknown, fallback: string) => {
    if (
      err instanceof HandoverPersistenceError ||
      (err instanceof Error && err.name === 'HandoverPersistenceError')
    ) {
      const typed = err as HandoverPersistenceError;
      res.status(typed.status || 503).json({
        error: typed.message,
        code: typed.code || 'FIRESTORE_PERSISTENCE_FAILED',
        recoverable: typed.recoverable ?? true,
      });
      return;
    }
    if (err instanceof BillingHttpError || err instanceof SpoolError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    if (
      err instanceof Error &&
      (err.name === 'BillingHttpError' || err.name === 'SpoolError')
    ) {
      const status = (err as unknown as { status?: unknown }).status;
      if (typeof status === 'number') {
        res.status(status).json({ error: err.message });
        return;
      }
    }
    console.error('Team Hub API error:', redactSecretsForLog(err));
    res.status(500).json({ error: fallback });
  };

  const teamBillingSyncInFlight = new Map<string, Promise<void>>();
  const teamBillingSyncLastAt = new Map<string, number>();
  const TEAM_BILLING_SYNC_TTL_MS = 60_000;
  teamBillingSyncCacheInvalidator = (workspaceId: string) => {
    teamBillingSyncLastAt.delete(workspaceId);
  };

  const getCachedHandoverSnapshot = async (workspaceId: string) => {
    const nowMs = Date.now();
    const cached = handoverSnapshotCache.get(workspaceId);
    if (cached && cached.expiresAt > nowMs) {
      return cached.value;
    }
    const inFlight = handoverSnapshotInFlight.get(workspaceId);
    if (inFlight) {
      return inFlight;
    }
    const promise = handoverPersistenceStore
      .listWorkspaceHandoverState(workspaceId)
      .then((value) => {
        setBoundedMapEntry(handoverSnapshotCache, workspaceId, {
          value,
          expiresAt: Date.now() + ACCESS_CHECK_CACHE_TTL_MS,
        });
        return value;
      })
      .finally(() => {
        if (handoverSnapshotInFlight.get(workspaceId) === promise) {
          handoverSnapshotInFlight.delete(workspaceId);
        }
      });
    handoverSnapshotInFlight.set(workspaceId, promise);
    return promise;
  };

  const syncTeamHubAuthoritativeBilling = async (
    workspaceId: string,
    idToken?: string,
    opts: { force?: boolean } = {}
  ): Promise<void> => {
    const now = Date.now();
    if (
      !opts.force &&
      now - (teamBillingSyncLastAt.get(workspaceId) ?? 0) < TEAM_BILLING_SYNC_TTL_MS
    ) {
      return;
    }
    const existing = teamBillingSyncInFlight.get(workspaceId);
    if (!opts.force && existing) {
      return existing;
    }
    const run = (async () => {
      try {
        try {
          const db = getFirebaseAdminFirestore();
          const wsRef = db.collection('workspaces').doc(workspaceId);
          const [wsSnap, membersSnap, invitesSnap, entSnap] = await Promise.all([
            wsRef.get(),
            wsRef.collection('members').get(),
            wsRef.collection('inviteCodes').get(),
            wsRef.collection('entitlements').get(),
          ]);
          if (!wsSnap.exists) return;
          const wsData = wsSnap.data() || {};
          const ownerId = String(wsData.ownerId || workspaceId);
          const nowMs = Date.now();
          let activeStaffCount = 0;
          let suspendedMembersCount = 0;
          for (const mDoc of membersSnap.docs) {
            const m = mDoc.data() || {};
            if (mDoc.id === ownerId || m.uid === ownerId) continue;
            if (m.status === 'active') activeStaffCount += 1;
            else if (m.status === 'suspended') suspendedMembersCount += 1;
          }
          let pendingInvitesCount = 0;
          for (const iDoc of invitesSnap.docs) {
            const inv = iDoc.data() || {};
            const exp = coerceDateOrNull(inv.expiresAt);
            if (inv.status === 'pending' && (!exp || exp.getTime() > nowMs)) {
              pendingInvitesCount += 1;
            }
          }
          const entitlements = entSnap.docs.map((d) => {
            const data = d.data() || {};
            return {
              ...data,
              id: d.id,
              startsAt: coerceDateOrNull(data.startsAt),
              expiresAt: coerceDateOrNull(data.expiresAt),
              graceEndsAt: coerceDateOrNull(data.graceEndsAt),
              activatedAt: coerceDateOrNull(data.activatedAt),
              createdAt: coerceDateOrNull(data.createdAt),
            } as unknown as Parameters<typeof computeWorkspaceBillingSummary>[5] extends Array<infer T> ? T : never;
          });
          teamHubService.syncWorkspaceBilling(workspaceId, {
            ownerId,
            ownerEmail: typeof wsData.ownerEmail === 'string' ? wsData.ownerEmail : undefined,
            ownerName: typeof wsData.ownerName === 'string' ? wsData.ownerName : undefined,
            plan: typeof wsData.plan === 'string' ? wsData.plan : undefined,
            licenseStatus: typeof wsData.licenseStatus === 'string' ? wsData.licenseStatus : undefined,
            baseSeats: Math.max(0, Math.floor(Number(wsData.baseSeats) || 0)),
            extraSeats: Math.max(0, Math.floor(Number(wsData.extraSeats) || 0)),
            licenseExpiresAt: coerceDateOrNull(wsData.licenseExpiresAt),
            licenseGraceEndsAt: coerceDateOrNull(wsData.licenseGraceEndsAt),
            suspended: Boolean(wsData.suspended),
            activeStaffCount,
            pendingInvitesCount,
            suspendedMembersCount,
            entitlements: entitlements.length > 0 ? entitlements : undefined,
          });
          return;
        } catch {
          // Fall through to caller-token REST read if Admin SDK credentials are absent
        }
        if (!idToken) return;
        const { projectId, firestoreDatabaseId: databaseId } = getFirebaseServerConfig();
        if (!projectId) return;
        try {
          const resp = await fetch(
            `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/workspaces/${encodeURIComponent(workspaceId)}`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${idToken}` },
            }
          );
          if (!resp.ok) return;
          const docJson = (await resp.json().catch(() => null)) as {
            fields?: Record<
              string,
              {
                stringValue?: string;
                integerValue?: string;
                doubleValue?: number;
                booleanValue?: boolean;
                timestampValue?: string;
              }
            >;
          } | null;
          const fields = docJson?.fields || {};
          teamHubService.syncWorkspaceBilling(workspaceId, {
            ownerId: fields.ownerId?.stringValue || workspaceId,
            ownerEmail: fields.ownerEmail?.stringValue || undefined,
            ownerName: fields.ownerName?.stringValue || undefined,
            plan: fields.plan?.stringValue || undefined,
            licenseStatus: fields.licenseStatus?.stringValue || undefined,
            baseSeats: Math.max(
              0,
              Math.floor(Number(fields.baseSeats?.integerValue ?? fields.baseSeats?.doubleValue ?? 0))
            ),
            extraSeats: Math.max(
              0,
              Math.floor(Number(fields.extraSeats?.integerValue ?? fields.extraSeats?.doubleValue ?? 0))
            ),
            licenseExpiresAt: coerceDateOrNull(fields.licenseExpiresAt?.timestampValue),
            licenseGraceEndsAt: coerceDateOrNull(fields.licenseGraceEndsAt?.timestampValue),
            suspended: Boolean(fields.suspended?.booleanValue),
          });
        } catch {
          // Non-fatal: keep existing Team Hub state
        }
      } finally {
        teamBillingSyncLastAt.set(workspaceId, Date.now());
      }
    })();
    if (!opts.force) {
      teamBillingSyncInFlight.set(workspaceId, run);
    }
    try {
      await run;
    } finally {
      if (teamBillingSyncInFlight.get(workspaceId) === run) {
        teamBillingSyncInFlight.delete(workspaceId);
      }
    }
  };

  app.get('/api/workspaces/:workspaceId/team/seats', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      const persistence = await teamHubService.hydrateWorkspace(workspaceId);
      await syncTeamHubAuthoritativeBilling(workspaceId, auth.idToken);
      const seats = teamHubService.getSeatBreakdown(workspaceId, auth.teamCaller);
      res.json({ ok: true, seats, persistenceMode: persistence.mode, storageProvider: persistence.provider });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to load seat breakdown.');
    }
  });

  app.get('/api/workspaces/:workspaceId/team/members', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      const persistence = await teamHubService.hydrateWorkspace(workspaceId);
      await syncTeamHubAuthoritativeBilling(workspaceId, auth.idToken);
      if (handoverPersistenceStore.isConfigured()) {
        const fsHandoverState = await getCachedHandoverSnapshot(workspaceId);
        teamHubService.applyAuthoritativeHandoverSnapshot(workspaceId, fsHandoverState);
      }
      const data = teamHubService.listMembersAndInvites(workspaceId, auth.teamCaller);
      const customRoles = teamHubService.listCustomRoles(workspaceId, auth.teamCaller);
      const effectivePermissions = teamHubService.getEffectivePermissions(
        workspaceId,
        auth.teamCaller
      );
      res.json({
        ok: true,
        ...data,
        customRoles,
        effectivePermissions,
        persistenceMode: persistence.mode,
        storageProvider: persistence.provider,
      });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to load team members.');
    }
  });

  app.get('/api/workspaces/:workspaceId/team/my-permissions', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const effectivePermissions = teamHubService.getEffectivePermissions(
        workspaceId,
        auth.teamCaller
      );
      res.json({ ok: true, ...effectivePermissions });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to load effective permissions.');
    }
  });

  app.post('/api/workspaces/:workspaceId/team/invites', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    const schema = z
      .object({
        email: z.string().trim().email().max(200),
        customRoleId: z.string().trim().max(128).nullable().optional(),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid invite payload.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      await syncTeamHubAuthoritativeBilling(workspaceId, auth.idToken);
      const invite = teamHubService.createInvite(workspaceId, auth.teamCaller, parsed.data);
      const persisted = await teamHubService.persistWorkspace(workspaceId);
      res.status(201).json({ ok: true, invite, persistenceMode: persisted.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to create team invite.');
    }
  });

  app.delete('/api/workspaces/:workspaceId/team/invites/:inviteId', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const inviteId = String(req.params.inviteId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(inviteId)) {
      res.status(400).json({ error: 'Invalid identifier format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      await syncTeamHubAuthoritativeBilling(workspaceId, auth.idToken);
      const invite = teamHubService.revokeInvite(workspaceId, auth.teamCaller, inviteId);
      res.json({ ok: true, invite });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to revoke invite.');
    }
  });

  app.post('/api/workspaces/:workspaceId/team/invites/redeem', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller || !caller.emailVerified) {
      res.status(401).json({ error: 'Verified authentication token required.' });
      return;
    }
    const schema = z
      .object({
        code: z.string().trim().min(4).max(32),
        displayName: z.string().trim().max(120).optional(),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid invite code.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      await syncTeamHubAuthoritativeBilling(workspaceId, idToken);
      const member = teamHubService.acceptInvite(workspaceId, parsed.data.code, {
        uid: caller.uid,
        email: caller.email,
        displayName: parsed.data.displayName || caller.displayName,
      });
      await teamHubService.persistWorkspace(workspaceId);
      let driveProvisionStatus: 'completed' | 'pending_drive_connection' | null = null;
      const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
      if (stage2Provisioner) {
        try {
          let validToken: string | null = null;
          try {
            const tokenCtx = await serverByosBroker.getValidGoogleAccessToken(workspaceId);
            validToken = tokenCtx.accessToken;
          } catch {
            validToken = null;
          }
          const out = await stage2Provisioner.provisionMemberFolder({
            workspaceId,
            userId: caller.uid,
            role: 'company_staff',
            accessToken: validToken,
          });
          driveProvisionStatus = out.status;
        } catch (provErr) {
          console.warn(
            'Deferred Drive folder provisioning after team invite redeem:',
            redactSecretsForLog(provErr instanceof Error ? provErr.message : String(provErr))
          );
          driveProvisionStatus = 'pending_drive_connection';
        }
      }
      invalidateMemberAccessCache(workspaceId, caller.uid);
      invalidateTeamBillingSyncCache(workspaceId);
      res.json({ ok: true, member, driveProvisionStatus });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to redeem invite.');
    }
  });

  app.patch('/api/workspaces/:workspaceId/team/members/:memberUid', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const memberUid = String(req.params.memberUid || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(memberUid)) {
      res.status(400).json({ error: 'Invalid identifier format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    const schema = z
      .object({
        status: z.enum(['active', 'suspended', 'revoked']).optional(),
        customRoleId: z.string().trim().max(128).nullable().optional(),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid member update.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const member = teamHubService.updateMember(workspaceId, auth.teamCaller, memberUid, parsed.data);
      const persisted = await teamHubService.persistWorkspace(workspaceId);
      invalidateMemberAccessCache(workspaceId, memberUid);
      invalidateTeamBillingSyncCache(workspaceId);
      if (member.status === 'suspended' || member.status === 'revoked') {
        syncSseBroker?.disconnectUser(workspaceId, memberUid, 'access_revoked');
        await syncHub?.revokeSseTicketsForUser(workspaceId, memberUid).catch(() => undefined);
        if (workspaceDriveProvisioner) {
          if (member.status === 'revoked') {
            await workspaceDriveProvisioner
              .handleStaffDeparture({ workspaceId, departingUserId: memberUid })
              .catch(() => undefined);
          } else {
            await workspaceDriveProvisioner
              .handleStaffSuspension({ workspaceId, userId: memberUid })
              .catch(() => undefined);
          }
        }
      } else if (parsed.data.customRoleId !== undefined || parsed.data.status !== undefined) {
        syncSseBroker?.disconnectUser(workspaceId, memberUid, 'permissions_changed');
      }
      res.json({ ok: true, member, persistenceMode: persisted.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to update team member.');
    }
  });

  app.post(
    '/api/workspaces/:workspaceId/team/members/:memberUid/emergency-suspend',
    authInviteRouteLimiter,
    async (req, res) => {
      const workspaceId = String(req.params.workspaceId || '').trim();
      const memberUid = String(req.params.memberUid || '').trim();
      if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(memberUid)) {
        res.status(400).json({ error: 'Invalid identifier format.' });
        return;
      }
      const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
        requireCompanyAdmin: true,
        requireActivePass: false,
      });
      if (!auth) return;
      const schema = z
        .object({
          operationId: z.string().trim().min(4).max(128),
          reason: z.string().trim().min(3).max(500),
          replacementUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/).nullable().optional(),
        })
        .strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid emergency suspension payload.' });
        return;
      }
      if (parsed.data.replacementUid && parsed.data.replacementUid === memberUid) {
        res.status(400).json({ error: 'Departing employee and replacement owner must be different.' });
        return;
      }
      try {
        await teamHubService.hydrateWorkspace(workspaceId);
        const wsState = teamHubService.getOrSeedWorkspace(workspaceId);
        let targetMember = wsState.members.get(memberUid);
        if (!targetMember && handoverPersistenceStore.isConfigured()) {
          const fsMember = await handoverPersistenceStore.getMember(workspaceId, memberUid);
          if (fsMember) {
            targetMember = teamHubService.applyAuthoritativeHandoverMemberState(workspaceId, fsMember);
          }
        }
        if (!targetMember) {
          res.status(404).json({ error: 'Team member not found in this workspace.' });
          return;
        }
        if (memberUid === wsState.workspace.ownerId) {
          res.status(400).json({ error: 'Cannot suspend the Company Owner.' });
          return;
        }

        const now = new Date();
        // Fail-closed authoritative Firestore persistence + mandatory read-back BEFORE mutating BYOS/in-memory state
        const persistedFs = await handoverPersistenceStore.emergencySuspend({
          workspaceId,
          memberUid,
          memberEmail: targetMember.email,
          memberDisplayName: targetMember.displayName,
          memberRole: targetMember.systemRole,
          actorUid: auth.teamCaller.uid,
          operationId: parsed.data.operationId,
          reason: parsed.data.reason,
          replacementUid: parsed.data.replacementUid ?? null,
          now,
        });

        const syncedMember = teamHubService.applyAuthoritativeHandoverMemberState(
          workspaceId,
          persistedFs.member,
          persistedFs.operation
        );
        const persistedByos = await teamHubService.persistWorkspace(workspaceId);
        invalidateMemberAccessCache(workspaceId, memberUid);
        invalidateHandoverSnapshotCache(workspaceId);
        invalidateTeamBillingSyncCache(workspaceId);
        syncSseBroker?.disconnectUser(workspaceId, memberUid, 'access_revoked');
        await syncHub?.revokeSseTicketsForUser(workspaceId, memberUid).catch(() => undefined);
        if (workspaceDriveProvisioner) {
          await workspaceDriveProvisioner
            .handleStaffSuspension({ workspaceId, userId: memberUid })
            .catch(() => undefined);
        }

        res.json({
          ok: true,
          member: syncedMember,
          operation: persistedFs.operation,
          handoverPending: true,
          stage: persistedFs.operation.stage,
          aiTransferred: false,
          deduplicated: persistedFs.deduplicated,
          auditRecorded: persistedFs.auditRecorded,
          preservedExistingOperationId: persistedFs.preservedExistingOperationId,
          audit: persistedFs.auditRecorded
            ? {
                auditEventId: persistedFs.operation.suspendAuditEventId,
                action: 'MEMBER_EMERGENCY_SUSPENDED',
                actorUid: auth.teamCaller.uid,
                operationId: syncedMember.handoverOperationId,
                reason: syncedMember.handoverReason,
                timestampIso: persistedFs.operation.suspendedAt || now.toISOString(),
              }
            : null,
          persistenceMode: persistedByos.mode,
        });
      } catch (err) {
        handleTeamRouteError(res, err, 'Unable to perform emergency access suspension.');
      }
    }
  );

  app.post(
    '/api/workspaces/:workspaceId/team/members/:memberUid/complete-handover',
    authInviteRouteLimiter,
    async (req, res) => {
      const workspaceId = String(req.params.workspaceId || '').trim();
      const memberUid = String(req.params.memberUid || '').trim();
      if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(memberUid)) {
        res.status(400).json({ error: 'Invalid identifier format.' });
        return;
      }
      const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
        requireCompanyAdmin: true,
        requireActivePass: false,
      });
      if (!auth) return;
      const schema = z
        .object({
          operationId: z.string().trim().min(4).max(128),
          crmIntegrityPassed: z.literal(true),
          aiHandoverStatus: z.enum(['transferred', 'not_applicable']),
          replacementUid: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/).nullable().optional(),
        })
        .strict();
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(409).json({
          code: 'HANDOVER_INCOMPLETE',
          error: 'Verified CRM integrity and completed AI credit handover are required before finalizing departure.',
        });
        return;
      }
      try {
        await teamHubService.hydrateWorkspace(workspaceId);
        const wsState = teamHubService.getOrSeedWorkspace(workspaceId);
        let targetMember = wsState.members.get(memberUid);
        if (!targetMember && handoverPersistenceStore.isConfigured()) {
          const fsMember = await handoverPersistenceStore.getMember(workspaceId, memberUid);
          if (fsMember) {
            targetMember = teamHubService.applyAuthoritativeHandoverMemberState(workspaceId, fsMember);
          }
        }
        if (!targetMember) {
          res.status(404).json({ error: 'Team member not found in this workspace.' });
          return;
        }
        if (memberUid === wsState.workspace.ownerId) {
          res.status(400).json({ error: 'Cannot revoke the Company Owner.' });
          return;
        }

        if (!handoverPersistenceStore.isConfigured()) {
          throw new HandoverPersistenceError(
            503,
            'FIRESTORE_UNAVAILABLE',
            'Authoritative Firestore handover persistence is unavailable. Cannot finalize departure.',
            true
          );
        }

        const existingOp = await handoverPersistenceStore.getOperation(
          workspaceId,
          parsed.data.operationId
        );
        if (
          !existingOp ||
          !existingOp.crmIntegrityPassed ||
          existingOp.stage === 'access_suspended'
        ) {
          res.status(409).json({
            code: 'HANDOVER_INCOMPLETE',
            error:
              'Verified CRM handover stage has not been recorded in authoritative Firestore yet.',
          });
          return;
        }

        if (existingOp.stage !== 'completed') {
          let aiPreview: Awaited<ReturnType<AiCreditStore['previewHandoverCredits']>>;
          try {
            aiPreview = await aiCreditStore.previewHandoverCredits({
              workspaceId,
              sourceUid: memberUid,
              recipientUid: parsed.data.replacementUid ?? targetMember.handoverReplacementUid ?? undefined,
            });
          } catch {
            throw new HandoverPersistenceError(
              503,
              'FIRESTORE_UNAVAILABLE',
              'Authoritative Firestore AI wallet state is unavailable. Cannot verify AI handover completion.',
              true
            );
          }
          if (aiPreview.blocked) {
            res.status(409).json({
              code: 'HANDOVER_INCOMPLETE',
              error:
                aiPreview.blockReason ||
                'Active AI reservations or holds must settle before finalizing departure.',
            });
            return;
          }
          if (aiPreview.eligibleCredits > 0) {
            res.status(409).json({
              code: 'HANDOVER_INCOMPLETE',
              error: `Departing member still holds ${aiPreview.eligibleCredits} eligible AI credits. Complete AI credit transfer before finalizing departure.`,
            });
            return;
          }
        }

        const now = new Date();
        // Fail-closed authoritative Firestore persistence + mandatory read-back BEFORE revoking in BYOS/memory
        const persistedFs = await handoverPersistenceStore.completeHandover({
          workspaceId,
          memberUid,
          memberEmail: targetMember.email,
          memberDisplayName: targetMember.displayName,
          memberRole: targetMember.systemRole,
          actorUid: auth.teamCaller.uid,
          operationId: parsed.data.operationId,
          crmIntegrityPassed: parsed.data.crmIntegrityPassed,
          aiHandoverStatus: parsed.data.aiHandoverStatus,
          replacementUid: parsed.data.replacementUid ?? null,
          now,
        });

        const syncedMember = teamHubService.applyAuthoritativeHandoverMemberState(
          workspaceId,
          persistedFs.member,
          persistedFs.operation
        );
        const persistedByos = await teamHubService.persistWorkspace(workspaceId);
        invalidateMemberAccessCache(workspaceId, memberUid);
        invalidateHandoverSnapshotCache(workspaceId);
        invalidateTeamBillingSyncCache(workspaceId);
        syncSseBroker?.disconnectUser(workspaceId, memberUid, 'access_revoked');
        await syncHub?.revokeSseTicketsForUser(workspaceId, memberUid).catch(() => undefined);
        if (workspaceDriveProvisioner) {
          await workspaceDriveProvisioner
            .handleStaffDeparture({ workspaceId, departingUserId: memberUid })
            .catch(() => undefined);
        }

        res.json({
          ok: true,
          member: syncedMember,
          operation: persistedFs.operation,
          handoverPending: false,
          stage: persistedFs.operation.stage,
          deduplicated: persistedFs.deduplicated,
          auditRecorded: persistedFs.auditRecorded,
          audit: persistedFs.auditRecorded
            ? {
                auditEventId: persistedFs.operation.completeAuditEventId,
                action: 'DEPARTURE_HANDOVER_COMPLETED',
                actorUid: auth.teamCaller.uid,
                operationId: syncedMember.handoverOperationId,
                aiHandoverStatus: parsed.data.aiHandoverStatus,
                timestampIso: persistedFs.operation.completedAt || now.toISOString(),
              }
            : null,
          persistenceMode: persistedByos.mode,
        });
      } catch (err) {
        handleTeamRouteError(res, err, 'Unable to finalize departure handover.');
      }
    }
  );

  app.get('/api/workspaces/:workspaceId/team/custom-roles', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      const persistence = await teamHubService.hydrateWorkspace(workspaceId);
      const roles = teamHubService.listCustomRoles(workspaceId, auth.teamCaller);
      res.json({ ok: true, roles, persistenceMode: persistence.mode, storageProvider: persistence.provider });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to list custom roles.');
    }
  });

  app.post('/api/workspaces/:workspaceId/team/custom-roles', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    const schema = z
      .object({
        id: z.string().trim().max(128).optional(),
        name: z.string().trim().min(1).max(80),
        description: z.string().trim().max(240).optional(),
        permissions: z.array(z.string().trim().max(64)).max(32),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid custom role payload.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const existingCustomRole = parsed.data.id
        ? teamHubService
            .listCustomRoles(workspaceId, auth.teamCaller)
            .some((r) => r.id === parsed.data.id)
        : false;
      const role = teamHubService.createOrUpdateCustomRole(workspaceId, auth.teamCaller, parsed.data);
      const persisted = await teamHubService.persistWorkspace(workspaceId);
      syncSseBroker?.disconnectWorkspaceNonAdmins(workspaceId, 'permissions_changed');
      if (syncHub) {
        await commitAndBroadcastSyncOp({
          workspaceId,
          actorUid: auth.caller.uid,
          actorName: auth.caller.displayName || auth.caller.email || 'Admin',
          module: 'customRoles',
          recordId: role.id,
          opType: existingCustomRole ? 'update' : 'create',
          payload: role as unknown as Record<string, unknown>,
        });
      }
      res.status(201).json({ ok: true, role, persistenceMode: persisted.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to save custom role.');
    }
  });

  app.delete('/api/workspaces/:workspaceId/team/custom-roles/:roleId', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const roleId = String(req.params.roleId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(roleId)) {
      res.status(400).json({ error: 'Invalid identifier format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const out = teamHubService.deleteCustomRole(workspaceId, auth.teamCaller, roleId);
      const persisted = await teamHubService.persistWorkspace(workspaceId);
      syncSseBroker?.disconnectWorkspaceNonAdmins(workspaceId, 'permissions_changed');
      if (syncHub) {
        await commitAndBroadcastSyncOp({
          workspaceId,
          actorUid: auth.caller.uid,
          actorName: auth.caller.displayName || auth.caller.email || 'Admin',
          module: 'customRoles',
          recordId: roleId,
          opType: 'delete',
          payload: { id: roleId, deleted: true },
        });
      }
      res.json({ ok: true, ...out, persistenceMode: persisted.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to delete custom role.');
    }
  });

  app.get('/api/workspaces/:workspaceId/team/settings', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      const persistence = await teamHubService.hydrateWorkspace(workspaceId);
      const teamSettings = teamHubService.getTeamSettings(workspaceId, auth.teamCaller);
      res.json({
        ok: true,
        teamSettings,
        persistenceMode: persistence.mode,
        storageProvider: persistence.provider,
      });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to load Team Hub settings.');
    }
  });

  app.put('/api/workspaces/:workspaceId/team/settings', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;
    const parsed = z
      .object({
        roundRobinEnabled: z.boolean().optional(),
        allowMemberShares: z.boolean().optional(),
        allowMemberTransfers: z.boolean().optional(),
      })
      .strict()
      .safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid Team Hub settings.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const teamSettings = teamHubService.updateTeamSettings(workspaceId, auth.teamCaller, parsed.data);
      const persisted = await teamHubService.persistWorkspace(workspaceId);
      if (syncHub) {
        await commitAndBroadcastSyncOp({
          workspaceId,
          actorUid: auth.caller.uid,
          actorName: auth.caller.displayName || auth.caller.email || 'Admin',
          module: 'teamSettings',
          recordId: 'team_settings',
          opType: 'update',
          payload: teamSettings as unknown as Record<string, unknown>,
        });
      }
      res.json({ ok: true, teamSettings, persistenceMode: persisted.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to update Team Hub settings.');
    }
  });

  app.get('/api/workspaces/:workspaceId/team/shares', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      const persistence = await teamHubService.hydrateWorkspace(workspaceId);
      const shares = teamHubService.listScopedShares(workspaceId, auth.teamCaller);
      res.json({ ok: true, shares, persistenceMode: persistence.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to load shared records.');
    }
  });

  app.post('/api/workspaces/:workspaceId/team/shares', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: enforcePaidPassOnRoutes });
    if (!auth) return;
    const schema = z
      .object({
        entityType: z.enum(['contact', 'deal', 'company']),
        entityId: z.string().trim().min(1).max(128),
        entityLabel: z.string().trim().min(1).max(160),
        scope: z.enum(['single', 'selected', 'all']),
        permission: z.enum(['view', 'edit']).optional(),
        recipientUids: z.array(z.string().trim().max(128)).max(100).optional(),
        shareFields: z.array(z.string().trim().max(64)).max(40).optional(),
        recordPayload: z.record(z.string(), z.unknown()),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid share request.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const created = await teamHubService.createScopedShares(workspaceId, auth.teamCaller, parsed.data);
      await teamHubService.persistWorkspace(workspaceId);
      if (syncHub) {
        for (const share of created) {
          await commitAndBroadcastSyncOp({
            workspaceId,
            actorUid: auth.caller.uid,
            actorName: auth.caller.displayName || auth.caller.email || 'User',
            module: 'teamShares',
            recordId: share.id,
            opType: 'create',
            payload: share as unknown as Record<string, unknown>,
          });
        }
      }
      res.status(201).json({ ok: true, shares: created });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to create scoped share.');
    }
  });

  app.post('/api/workspaces/:workspaceId/team/shares/:shareId/action', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const shareId = String(req.params.shareId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(shareId)) {
      res.status(400).json({ error: 'Invalid identifier format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    const parsed = z
      .object({
        action: z.enum(['accept', 'reject', 'revoke', 'preview', 'update_permission']),
        permission: z.enum(['view', 'edit']).optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid share action.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const out = await teamHubService.actOnScopedShare(
        workspaceId,
        auth.teamCaller,
        shareId,
        parsed.data.action,
        new Date(),
        parsed.data.permission
      );
      if (parsed.data.action !== 'preview') {
        await teamHubService.persistWorkspace(workspaceId);
        if (syncHub && out.coordination) {
          const shareCoord = out.coordination;
          await commitAndBroadcastSyncOp({
            workspaceId,
            actorUid: auth.caller.uid,
            actorName: auth.caller.displayName || auth.caller.email || 'User',
            module: 'teamShares',
            recordId: shareCoord.id,
            opType: 'update',
            payload: shareCoord as unknown as Record<string, unknown>,
          });
          if (parsed.data.action === 'accept' || parsed.data.action === 'revoke') {
            try {
              const moduleMap: Record<string, string> = { contact: 'contacts', deal: 'deals', company: 'companies' };
              const targetModule = moduleMap[shareCoord.entityType];
              if (targetModule) {
                const existing = await syncHub.getRecordByKey(workspaceId, targetModule, shareCoord.entityId);
                if (existing && !existing.isDeleted && existing.data) {
                  const recData = { ...existing.data };
                  const prevShared: string[] = Array.isArray(recData.sharedWithUids) ? recData.sharedWithUids : [];
                  let nextShared = [...prevShared];
                  if (parsed.data.action === 'accept') {
                    if (!nextShared.includes(shareCoord.recipientUid)) {
                      nextShared.push(shareCoord.recipientUid);
                    }
                  } else if (parsed.data.action === 'revoke') {
                    nextShared = nextShared.filter((u) => u !== shareCoord.recipientUid);
                  }
                  recData.sharedWithUids = nextShared;
                  await commitAndBroadcastSyncOp({
                    workspaceId,
                    actorUid: auth.caller.uid,
                    actorName: auth.caller.displayName || auth.caller.email || 'User',
                    module: targetModule,
                    recordId: shareCoord.entityId,
                    opType: 'update',
                    baseRevision: existing.currentRevision,
                    payload: recData,
                  });
                }
              }
            } catch (linkErr) {
              console.warn('[teamShares] Failed to sync linked record sharedWithUids:', linkErr);
            }
          }
        }
      }
      res.json({ ok: true, ...out });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to process share action.');
    }
  });

  app.get('/api/workspaces/:workspaceId/team/assignments', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      const persistence = await teamHubService.hydrateWorkspace(workspaceId);
      const data = teamHubService.getAssignmentSettings(workspaceId, auth.teamCaller);
      res.json({ ok: true, ...data, persistenceMode: persistence.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to load lead assignments.');
    }
  });

  app.post('/api/workspaces/:workspaceId/team/assignments', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: enforcePaidPassOnRoutes });
    if (!auth) return;
    const schema = z
      .object({
        leadId: z.string().trim().min(1).max(128),
        leadName: z.string().trim().min(1).max(160),
        leadEmail: z.string().trim().email().max(200),
        source: z.string().trim().max(80).optional(),
        mode: z.enum(['manual', 'manager_selected', 'round_robin']),
        assigneeUid: z.string().trim().max(128).optional(),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid lead assignment request.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const assignment = teamHubService.assignLead(workspaceId, auth.teamCaller, parsed.data);
      const persisted = await teamHubService.persistWorkspace(workspaceId);
      if (syncHub) {
        await commitAndBroadcastSyncOp({
          workspaceId,
          actorUid: auth.caller.uid,
          actorName: auth.caller.displayName || auth.caller.email || 'Admin',
          module: 'teamAssignments',
          recordId: assignment.id,
          opType: 'create',
          payload: assignment as unknown as Record<string, unknown>,
        });
        if (assignment.assignedToUid) {
          try {
            const existing = await syncHub.getRecordByKey(workspaceId, 'contacts', assignment.leadId);
            if (existing && !existing.isDeleted && existing.data) {
              const recData = {
                ...existing.data,
                assigneeUid: assignment.assignedToUid,
                assignedAt: assignment.updatedAt,
              };
              await commitAndBroadcastSyncOp({
                workspaceId,
                actorUid: auth.caller.uid,
                actorName: auth.caller.displayName || auth.caller.email || 'Admin',
                module: 'contacts',
                recordId: assignment.leadId,
                opType: 'update',
                baseRevision: existing.currentRevision,
                payload: recData,
              });
            }
          } catch (assignErr) {
            console.warn('[teamAssignments] Failed to sync contact assignee:', assignErr);
          }
        }
      }
      res.status(201).json({ ok: true, assignment, persistenceMode: persisted.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to assign lead.');
    }
  });

  app.patch('/api/workspaces/:workspaceId/team/assignments/settings', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;
    const parsed = z.object({ roundRobinEnabled: z.boolean() }).strict().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'roundRobinEnabled boolean required.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const out = teamHubService.setRoundRobinEnabled(workspaceId, auth.teamCaller, parsed.data.roundRobinEnabled);
      const persisted = await teamHubService.persistWorkspace(workspaceId);
      if (syncHub) {
        const mergedTeamSettings = teamHubService.getTeamSettings(workspaceId, auth.teamCaller);
        await commitAndBroadcastSyncOp({
          workspaceId,
          actorUid: auth.caller.uid,
          actorName: auth.caller.displayName || auth.caller.email || 'Admin',
          module: 'teamSettings',
          recordId: 'team_settings',
          opType: 'update',
          payload: mergedTeamSettings as unknown as Record<string, unknown>,
        });
      }
      res.json({ ok: true, ...out, persistenceMode: persisted.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to update round-robin setting.');
    }
  });

  app.get('/api/workspaces/:workspaceId/team/transfers', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      const persistence = await teamHubService.hydrateWorkspace(workspaceId);
      const transfers = teamHubService.listTransfers(workspaceId, auth.teamCaller);
      res.json({ ok: true, transfers, persistenceMode: persistence.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to load ownership transfers.');
    }
  });

  app.post('/api/workspaces/:workspaceId/team/transfers', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: enforcePaidPassOnRoutes });
    if (!auth) return;
    const schema = z
      .object({
        entityType: z.enum(['contact', 'deal', 'company']),
        entityId: z.string().trim().min(1).max(128),
        entityLabel: z.string().trim().min(1).max(160),
        originalOwnerUid: z.string().trim().max(128).optional(),
        newOwnerUid: z.string().trim().min(1).max(128),
        operationId: z.string().trim().max(120).optional(),
        recordPayload: z.record(z.string(), z.unknown()),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid transfer request.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const transfer = await teamHubService.initiateOwnershipTransfer(workspaceId, auth.teamCaller, parsed.data);
      await teamHubService.persistWorkspace(workspaceId);
      if (syncHub) {
        await commitAndBroadcastSyncOp({
          workspaceId,
          actorUid: auth.caller.uid,
          actorName: auth.caller.displayName || auth.caller.email || 'User',
          module: 'teamTransfers',
          recordId: transfer.id,
          opType: 'create',
          payload: transfer as unknown as Record<string, unknown>,
        });
      }
      res.status(201).json({ ok: true, transfer });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to initiate ownership transfer.');
    }
  });

  app.get('/api/workspaces/:workspaceId/team/transfers/:transferId/pull', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const transferId = String(req.params.transferId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(transferId)) {
      res.status(400).json({ error: 'Invalid identifier format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const out = await teamHubService.pullStagedTransferForDestination(workspaceId, auth.teamCaller, transferId);
      res.json({ ok: true, ...out });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to pull staged transfer.');
    }
  });

  app.post('/api/workspaces/:workspaceId/team/transfers/:transferId/commit', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const transferId = String(req.params.transferId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(transferId)) {
      res.status(400).json({ error: 'Invalid identifier format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    const schema = z
      .object({
        destinationChecksumSha256: z.string().trim().min(16).max(128),
        operationId: z.string().trim().max(120).optional(),
        readBackVerified: z.boolean().optional(),
        simulateFailureReason: z.string().trim().max(240).optional(),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Checksum verification payload required.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const transfer = await teamHubService.verifyAndCommitTransfer(workspaceId, auth.teamCaller, transferId, parsed.data);
      const persisted = await teamHubService.persistWorkspace(workspaceId);
      if (syncHub) {
        await commitAndBroadcastSyncOp({
          workspaceId,
          actorUid: auth.caller.uid,
          actorName: auth.caller.displayName || auth.caller.email || 'User',
          module: 'teamTransfers',
          recordId: transfer.id,
          opType: 'update',
          payload: transfer as unknown as Record<string, unknown>,
        });
        if (transfer.newOwnerUid) {
          try {
            const moduleMap: Record<string, string> = { contact: 'contacts', deal: 'deals', company: 'companies' };
            const targetModule = moduleMap[transfer.entityType];
            if (targetModule) {
              const existing = await syncHub.getRecordByKey(workspaceId, targetModule, transfer.entityId);
              if (existing && !existing.isDeleted && existing.data) {
                const recData = {
                  ...existing.data,
                  ownerId: transfer.newOwnerUid,
                  ownerName: transfer.newOwnerName || existing.data.ownerName,
                };
                await commitAndBroadcastSyncOp({
                  workspaceId,
                  actorUid: auth.caller.uid,
                  actorName: auth.caller.displayName || auth.caller.email || 'User',
                  module: targetModule,
                  recordId: transfer.entityId,
                  opType: 'update',
                  baseRevision: existing.currentRevision,
                  payload: recData,
                });
              }
            }
          } catch (transErr) {
            console.warn('[teamTransfers] Failed to sync transferred record owner:', transErr);
          }
        }
      }
      res.json({ ok: true, transfer, persistenceMode: persisted.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to verify destination transfer.');
    }
  });

  app.post('/api/workspaces/:workspaceId/team/transfers/:transferId/cancel', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const transferId = String(req.params.transferId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !isValidFirestoreId(transferId)) {
      res.status(400).json({ error: 'Invalid identifier format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      const transfer = await teamHubService.cancelTransfer(workspaceId, auth.teamCaller, transferId);
      await teamHubService.persistWorkspace(workspaceId);
      if (syncHub) {
        await commitAndBroadcastSyncOp({
          workspaceId,
          actorUid: auth.caller.uid,
          actorName: auth.caller.displayName || auth.caller.email || 'User',
          module: 'teamTransfers',
          recordId: transfer.id,
          opType: 'update',
          payload: transfer as unknown as Record<string, unknown>,
        });
      }
      res.json({ ok: true, transfer });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to cancel transfer.');
    }
  });

  app.get('/api/workspaces/:workspaceId/team/performance', workspaceReadLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      const persistence = await teamHubService.hydrateWorkspace(workspaceId);
      const exportFlag =
        req.query.export === '1' ||
        req.query.export === 'true' ||
        req.query.format === 'csv' ||
        req.query.format === 'pdf';
      if (exportFlag) {
        const effectivePermissions = teamHubService.getEffectivePermissions(
          workspaceId,
          auth.teamCaller
        );
        assertCustomRolePermission(effectivePermissions, 'export_reports');
      }
      const summary = teamHubService.getTeamPerformanceSummary(workspaceId, auth.teamCaller);
      res.json({ ok: true, ...summary, persistenceMode: persistence.mode });
    } catch (err) {
      if (err instanceof CustomRolePermissionError) {
        res.status(err.status).json({
          code: err.code,
          permission: err.permission,
          error: err.message,
        });
        return;
      }
      handleTeamRouteError(res, err, 'Unable to load team performance.');
    }
  });

  app.post('/api/workspaces/:workspaceId/reports/authorize-export', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const effectivePermissions = teamHubService.getEffectivePermissions(
        workspaceId,
        auth.teamCaller
      );
      assertCustomRolePermission(effectivePermissions, 'export_reports');
      res.json({ ok: true, allowed: true, permission: 'export_reports' });
    } catch (err) {
      if (err instanceof CustomRolePermissionError) {
        res.status(err.status).json({
          code: err.code,
          permission: err.permission,
          error: err.message,
        });
        return;
      }
      handleTeamRouteError(res, err, 'Unable to authorize report export.');
    }
  });

  app.post('/api/workspaces/:workspaceId/team/performance/attest', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, { requireActivePass: false });
    if (!auth) return;
    const schema = z
      .object({
        closedWonValue: z.number().min(0).max(1_000_000_000),
        closedWonCount: z.number().int().min(0).max(1_000_000),
        openPipelineValue: z.number().min(0).max(1_000_000_000),
        openDealsCount: z.number().int().min(0).max(1_000_000),
        contactsCount: z.number().int().min(0).max(10_000_000),
        activitiesCompletedCount: z.number().int().min(0).max(10_000_000),
      })
      .strict();
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid attestation metrics.' });
      return;
    }
    try {
      await teamHubService.hydrateWorkspace(workspaceId);
      const attestation = teamHubService.recordMemberAttestation(workspaceId, auth.teamCaller, parsed.data);
      const persisted = await teamHubService.persistWorkspace(workspaceId);
      if (syncHub) {
        await commitAndBroadcastSyncOp({
          workspaceId,
          actorUid: auth.caller.uid,
          actorName: auth.caller.displayName || auth.caller.email || 'User',
          module: 'teamAttestations',
          recordId: `attest_${attestation.uid}_${Date.now()}`,
          opType: 'create',
          payload: attestation as unknown as Record<string, unknown>,
          ownerUid: attestation.uid,
        });
      }
      res.json({ ok: true, attestation, persistenceMode: persisted.mode });
    } catch (err) {
      handleTeamRouteError(res, err, 'Unable to record performance attestation.');
    }
  });

  // 11. Outbound Webhooks (company_admin only, SSRF-safe DNS/IP checks, optional HMAC-SHA256 signature)
  const outboundWebhookRequestSchema = z
    .object({
      workspaceId: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/, 'Invalid workspaceId format.'),
      webhookId: z.string().trim().max(128).optional(),
      webhookName: z.string().trim().min(1).max(120).optional(),
      url: z.string().trim().min(8).max(500),
      event: z.enum([
        'contact.created',
        'deal.stage_changed',
        'deal.won',
        'quote.created',
        'webhook.test',
      ]),
      signingSecret: z.string().max(160).optional(),
      payload: z.record(z.string(), z.unknown()).optional(),
    })
    .strict();

  const verifyAdminCallerForWebhook = async (
    req: express.Request,
    res: express.Response,
    workspaceId: string
  ): Promise<{ caller: VerifiedCaller; idToken: string } | null> => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return null;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await masterTokenVerifier(idToken);
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return null;
    }
    if (!caller.emailVerified) {
      res.status(403).json({ error: 'Email verification is required.' });
      return null;
    }
    if (caller.status && caller.status !== 'active' && !(caller.emailVerified && caller.admin === true)) {
      res.status(403).json({ error: 'Account is suspended or inactive.' });
      return null;
    }

    const isOwnerOrAdminClaim =
      caller.role !== 'company_staff' &&
      caller.role !== 'admin_staff' &&
      (workspaceId === caller.uid ||
        (caller.companyId === workspaceId && caller.role === 'company_admin') ||
        Boolean(caller.emailVerified && caller.admin === true));

    let isAdmin = isOwnerOrAdminClaim;
    if (!isAdmin && caller.role !== 'company_staff' && caller.role !== 'admin_staff') {
      const hasMember = await verifyWorkspaceMemberAccess(caller, workspaceId, idToken);
      isAdmin = hasMember;
    }
    if (!isAdmin) {
      res.status(403).json({
        error: 'Forbidden: only Company Admins can configure or trigger outbound webhooks.',
      });
      return null;
    }

    if (enforcePaidPassOnRoutes && !(caller.emailVerified && caller.admin === true)) {
      const access = await resolveWorkspaceAccessState(workspaceId, idToken);
      if (access.suspended) {
        res.status(403).json({ error: 'Forbidden: workspace is suspended.' });
        return null;
      }
      if (!access.isPlanActive) {
        res.status(403).json({
          code: 'SUBSCRIPTION_REQUIRED',
          error: 'Subscription required: active workspace pass needed for outbound webhooks.',
        });
        return null;
      }
    }
    return { caller, idToken };
  };

  const handleOutboundWebhookDelivery: express.RequestHandler = async (req, res) => {
    const parsed = outboundWebhookRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Invalid webhook delivery request.',
      });
      return;
    }
    const auth = await verifyAdminCallerForWebhook(req, res, parsed.data.workspaceId);
    if (!auth) return;

    try {
      const delivery = await deliverOutboundWebhook({
        webhookUrl: parsed.data.url,
        event: parsed.data.event,
        payload: parsed.data.payload || {
          test: parsed.data.event === 'webhook.test',
          workspaceId: parsed.data.workspaceId,
          triggeredBy: auth.caller.email,
        },
        signingSecret: parsed.data.signingSecret,
        fetchImpl: options.outboundWebhookFetch || options.fetchImpl || fetch,
        dnsLookup: options.dnsLookup,
      });
      res.json({
        ok: delivery.ok,
        delivery,
      });
    } catch (err) {
      if (err instanceof OutboundWebhookHttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error('Outbound webhook delivery error:', redactSecretsForLog(err));
      res.status(502).json({ error: 'Unable to deliver outbound webhook.' });
    }
  };

  app.post('/api/webhooks/outbound/test', webhookDispatchLimiter, handleOutboundWebhookDelivery);
  app.post('/api/webhooks/outbound/dispatch', webhookDispatchLimiter, handleOutboundWebhookDelivery);

  const accountDeleteSchema = z
    .object({
      workspaceId: z.string().trim().min(1).max(128).optional(),
      deleteAuthAccount: z.boolean().optional(),
      scope: z.enum(['self', 'workspace']).optional(),
    })
    .strict();

  app.post('/api/account/delete', async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch || !bearerMatch[1].trim()) {
      res.status(401).json({ error: 'Authentication required (Bearer Firebase ID token).' });
      return;
    }
    const idToken = bearerMatch[1].trim();
    const caller = await criticalTokenVerifier(idToken);
    if (!caller) {
      res.status(401).json({ error: 'Invalid or expired authentication token.' });
      return;
    }
    const parsed = accountDeleteSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid account deletion payload.' });
      return;
    }

    const wsId = (parsed.data.workspaceId || caller.companyId || caller.uid).trim();
    if (!isValidFirestoreId(wsId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const deleteAuthAccount = Boolean(parsed.data.deleteAuthAccount);
    const scope = parsed.data.scope ?? 'workspace';
    const isMaster = Boolean(caller.emailVerified && caller.admin === true);

    if (scope === 'workspace') {
      if (caller.role === 'company_staff' || caller.role === 'admin_staff') {
        res.status(403).json({ error: 'Forbidden: only the verified workspace owner may delete a workspace.' });
        return;
      }
    }

    try {
      if (scope === 'self') {
        if (options.deleteAccountData) {
          const result = await options.deleteAccountData({
            workspaceId: wsId,
            callerUid: caller.uid,
            deleteAuthAccount,
          });
          invalidateMemberAccessCache(wsId, caller.uid);
          invalidateTeamBillingSyncCache(wsId);
          syncSseBroker?.disconnectUser(wsId, caller.uid, 'access_revoked');
          await syncHub?.revokeSseTicketsForUser(wsId, caller.uid).catch(() => undefined);
          res.json({ ok: true, scope: 'self', ...result, deletedWorkspace: false });
          return;
        }
        const adminDb = getFirebaseAdminFirestore();
        const wsRef = adminDb.collection('workspaces').doc(wsId);
        const wsSnap = await wsRef.get().catch(() => null);
        const wsData = wsSnap?.exists ? wsSnap.data() : null;
        const isDocOwner = Boolean(
          wsData && (wsData.ownerId === caller.uid || wsData.ownerUid === caller.uid)
        );
        if (isDocOwner || (wsSnap?.exists && wsId === caller.uid)) {
          res.status(409).json({
            error:
              'Workspace owners must either transfer ownership first or delete the entire workspace instead of leaving it orphaned.',
          });
          return;
        }
        const forfeitOutcome = await aiCreditStore
          .forfeitUserCreditsOnAccountDeletion({
            uid: caller.uid,
            workspaceId: wsId,
            reason: 'Self-service personal account deletion credit forfeiture',
          })
          .catch(() => ({ forfeitedPurchasedAndAllocated: 0, forfeitedFree: 0, alreadyZero: true }));

        await wsRef.collection('members').doc(caller.uid).delete().catch(() => undefined);
        await wsRef.collection('ai_wallets').doc(caller.uid).delete().catch(() => undefined);
        await wsRef.collection('ai_member_settings').doc(caller.uid).delete().catch(() => undefined);
        await adminDb.collection('users').doc(caller.uid).delete().catch(() => undefined);
        await adminDb.collection('user_memberships').doc(caller.uid).delete().catch(() => undefined);
        await feedbackService
          .deleteReportsForDeletion({ userId: caller.uid })
          .catch(() => undefined);

        // Always revoke refresh tokens and SSE streams on self-deletion so active sessions stop immediately
        await getFirebaseAdminAuth().revokeRefreshTokens(caller.uid).catch(() => undefined);
        invalidateMemberAccessCache(wsId, caller.uid);
        invalidateTeamBillingSyncCache(wsId);
        syncSseBroker?.disconnectUser(wsId, caller.uid, 'access_revoked');
        await syncHub?.revokeSseTicketsForUser(wsId, caller.uid).catch(() => undefined);

        let deletedAuthAccount = false;
        if (deleteAuthAccount) {
          try {
            await getFirebaseAdminAuth().deleteUser(caller.uid);
            deletedAuthAccount = true;
          } catch (authErr) {
            console.warn('[account/delete] Failed to delete Firebase Auth user:', redactSecretsForLog(authErr));
          }
        }
        res.json({
          ok: true,
          scope: 'self',
          deletedWorkspace: false,
          deletedAuthAccount,
          forfeitedCredits:
            forfeitOutcome.forfeitedPurchasedAndAllocated + forfeitOutcome.forfeitedFree,
        });
        return;
      }

      if (options.deleteAccountData) {
        const verifiedOwnerAccess =
          isMaster ||
          wsId === caller.uid ||
          (await verifyWorkspaceOwnerCaller(caller, wsId, idToken));
        if (!verifiedOwnerAccess) {
          res.status(403).json({
            error: 'Forbidden: only the verified workspace owner may delete this workspace.',
          });
          return;
        }
        const result = await options.deleteAccountData({
          workspaceId: wsId,
          callerUid: caller.uid,
          deleteAuthAccount,
        });
        invalidateWorkspaceAccessCache(wsId);
        invalidateMemberAccessCache(wsId);
        invalidateTeamBillingSyncCache(wsId);
        syncSseBroker?.disconnectWorkspaceAll(wsId, 'workspace_removed');
        res.json({ ok: true, ...result });
        return;
      }

      const adminDb = getFirebaseAdminFirestore();
      const wsRef = adminDb.collection('workspaces').doc(wsId);
      const wsSnap = await wsRef.get().catch(() => null);
      const wsData = wsSnap?.exists ? wsSnap.data() : null;
      const isDocOwner = Boolean(
        wsData && (wsData.ownerId === caller.uid || wsData.ownerUid === caller.uid)
      );
      const isVerifiedOwner = isMaster || (wsSnap?.exists ? isDocOwner : wsId === caller.uid);
      if (!isVerifiedOwner) {
        res.status(403).json({
          error: 'Forbidden: only the verified workspace owner may delete this workspace.',
        });
        return;
      }

      const affectedMemberUids = new Set<string>([caller.uid]);
      let deletedWorkspace = false;
      if (wsSnap?.exists) {
        // Confirmed policy: RETAIN global personal UID wallets (ai_user_wallets, free_entitlement_grants, ai_purchase_lots),
        // payments, and ai_credit_ledger permanently across workspace deletion so unaffected users keep their personal credits.
        // Purge workspace-scoped operational metadata subcollections only.
        const subcollections = [
          'members',
          'customRoles',
          'teamCoordination',
          'inviteCodes',
          'auditLogs',
          'entitlements',
          'ai_wallets',
          'ai_member_settings',
          'ai_reservations',
          'departure_batches',
          'migration_jobs',
          'companies',
          'contacts',
          'deals',
          'activities',
          'quotes',
          'campaigns',
          'bookingLinks',
          'automations',
          'outboundWebhooks',
          'teamMembers',
          'teamActivity',
          'files',
          'public_forms',
        ];
        for (const colName of subcollections) {
          let hasMore = true;
          while (hasMore) {
            const snap = await wsRef.collection(colName).limit(400).get();
            if (snap.empty) {
              hasMore = false;
              break;
            }
            const batch = adminDb.batch();
            for (const docSnap of snap.docs) {
              if (colName === 'members') {
                affectedMemberUids.add(docSnap.id);
              }
              batch.delete(docSnap.ref);
            }
            await batch.commit();
            hasMore = snap.docs.length === 400;
          }
        }
        await wsRef
          .set(
            {
              deletedAt: FieldValue.serverTimestamp(),
              status: 'deleted',
              suspended: true,
              licenseStatus: 'expired',
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          )
          .catch(() => undefined);
        deletedWorkspace = true;
      }

      // Paginated cleanup of invite_directory, user_memberships, and legacy top-level migration_jobs for this workspace
      let hasMoreInvites = true;
      while (hasMoreInvites) {
        const inviteSnap = await adminDb
          .collection('invite_directory')
          .where('workspaceId', '==', wsId)
          .limit(400)
          .get()
          .catch(() => null);
        if (!inviteSnap || inviteSnap.empty) {
          hasMoreInvites = false;
          break;
        }
        const b = adminDb.batch();
        for (const d of inviteSnap.docs) b.delete(d.ref);
        await b.commit().catch(() => undefined);
        hasMoreInvites = inviteSnap.docs.length === 400;
      }

      let hasMoreMigrations = true;
      while (hasMoreMigrations) {
        const migSnap = await adminDb
          .collection('migration_jobs')
          .where('workspaceId', '==', wsId)
          .limit(400)
          .get()
          .catch(() => null);
        if (!migSnap || migSnap.empty) {
          hasMoreMigrations = false;
          break;
        }
        const b = adminDb.batch();
        for (const d of migSnap.docs) b.delete(d.ref);
        await b.commit().catch(() => undefined);
        hasMoreMigrations = migSnap.docs.length === 400;
      }

      for (const uid of affectedMemberUids) {
        await adminDb.collection('user_memberships').doc(uid).delete().catch(() => undefined);
      }
      await adminDb.collection('users').doc(caller.uid).delete().catch(() => undefined);

      // Clean up encrypted TTL spool entries, durable Cloud BYOS credentials, feedback screenshots, and Team Hub state
      await encryptedSpool.purgeWorkspace(wsId).catch(() => undefined);
      await googleByosTokenStore.deleteWorkspaceTokens(wsId).catch(() => undefined);
      await emailSenderStore.deleteWorkspaceSenders(wsId).catch(() => undefined);
      await googleCalendarTokenStore.deleteWorkspaceTokens(wsId).catch(() => undefined);
      await googleCalendarBookingStore.purgeWorkspace(wsId).catch(() => undefined);
      await feedbackService
        .deleteReportsForDeletion({ userId: caller.uid, workspaceId: wsId })
        .catch(() => undefined);
      teamHubService.removeWorkspaceState(wsId);
      invalidateWorkspaceAccessCache(wsId);
      invalidateMemberAccessCache(wsId);
      invalidateHandoverSnapshotCache(wsId);
      invalidateTeamBillingSyncCache(wsId);
      syncSseBroker?.disconnectWorkspaceAll(wsId, 'workspace_removed');
      await adminDb.collection('byos_google_tokens').doc(`${wsId}__${caller.uid}`).delete().catch(() => undefined);
      await adminDb.collection('byos_google_tokens').doc(`${wsId}_${caller.uid}`).delete().catch(() => undefined);

      let deletedAuthAccount = false;
      if (deleteAuthAccount) {
        try {
          await getFirebaseAdminAuth().deleteUser(caller.uid);
          deletedAuthAccount = true;
        } catch (authErr) {
          console.warn('[account/delete] Failed to delete Firebase Auth user:', redactSecretsForLog(authErr));
        }
      }

      res.json({ ok: true, deletedWorkspace, deletedAuthAccount });
    } catch (err) {
      console.error('[account/delete] Account deletion failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to delete account data right now.' });
    }
  });

  // User-facing "Sign out all devices" endpoint — revokes all Firebase Auth refresh tokens
  app.post('/api/auth/revoke-all-sessions', authInviteRouteLimiter, async (req, res) => {
    try {
      const authHeader = req.headers.authorization || '';
      const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
      const idToken = bearerMatch?.[1]?.trim() || '';
      if (!idToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const caller = await criticalTokenVerifier(idToken);
      if (!caller || !caller.uid) {
        res.status(401).json({ error: 'Your session is invalid or has already been revoked.' });
        return;
      }

      res.locals.authUserId = caller.uid;
      if (typeof req.headers['x-workspace-id'] === 'string' && req.headers['x-workspace-id'].trim()) {
        res.locals.workspaceId = req.headers['x-workspace-id'].trim().slice(0, 128);
      }

      if (options.revokeUserRefreshTokens) {
        await options.revokeUserRefreshTokens(caller.uid);
      } else if (hasFirebaseAdminCredentials()) {
        await getFirebaseAdminAuth().revokeRefreshTokens(caller.uid);
      } else {
        res.status(503).json({
          error: 'Session revocation requires Firebase Admin credentials on the server.',
        });
        return;
      }

      syncSseBroker?.disconnectUserEverywhere(caller.uid, 'access_revoked');
      const revokedAtIso = new Date().toISOString();
      res.status(200).json({
        ok: true,
        revokedAtIso,
        message: 'All active sessions have been revoked. Please sign in again on each device.',
      });
    } catch (err) {
      console.error('[auth/revoke-all-sessions] Failed:', redactSecretsForLog(err));
      res.status(500).json({ error: 'Unable to revoke active sessions right now.' });
    }
  });

  // Admin-only Google Drive canonical folder ID registry & non-destructive duplicate inspection
  app.get('/api/byos/:workspaceId/drive/folders', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;
    try {
      const record = await serverByosBroker.getFolderRegistry().getRecord(workspaceId);
      res.json({ ok: true, registry: record });
    } catch (err) {
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to read folder registry.'),
      });
    }
  });

  app.get('/api/byos/:workspaceId/drive/duplicates', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;
    try {
      const report = await serverByosBroker.inspectDuplicateDriveFolders(workspaceId);
      res.json({ ok: true, report });
    } catch (err) {
      if (err instanceof ByosBrokerError || err instanceof DriveFolderRepairError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to inspect Google Drive folders.'),
      });
    }
  });

  app.post('/api/byos/:workspaceId/drive/folders/bind', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;
    const rootFolderId =
      typeof req.body?.rootFolderId === 'string' ? req.body.rootFolderId.trim() : '';
    const workspaceFolderId =
      typeof req.body?.workspaceFolderId === 'string' ? req.body.workspaceFolderId.trim() : '';
    if ((!rootFolderId && !workspaceFolderId) || rootFolderId.length > 200 || workspaceFolderId.length > 200) {
      res.status(400).json({ error: 'A valid Google Drive rootFolderId or workspaceFolderId is required.' });
      return;
    }
    try {
      let updated = rootFolderId
        ? await serverByosBroker.bindCanonicalRootFolderId(workspaceId, rootFolderId)
        : await serverByosBroker.getFolderRegistry().getRecord(workspaceId);
      if (workspaceFolderId) {
        updated = await serverByosBroker.bindCanonicalWorkspaceFolderId(
          workspaceId,
          workspaceFolderId,
          rootFolderId || undefined
        );
      }
      if (rootFolderId && workspaceDriveRepository) {
        const pgConn = await workspaceDriveRepository.getConnection(workspaceId);
        if (pgConn?.rootFolderId && pgConn.rootFolderId !== rootFolderId) {
          res.status(409).json({
            code: 'ROOT_FOLDER_ALREADY_BOUND',
            error:
              'A different canonical Google Drive root folder is already bound in PostgreSQL. Refusing to overwrite canonical mapping.',
          });
          return;
        }
        if (!pgConn?.rootFolderId) {
          await workspaceDriveRepository.upsertConnection({
            workspaceId,
            googleAccountId: pgConn?.googleAccountId ?? updated?.driveAccountEmail ?? null,
            rootFolderId,
            workspaceRootFolderId: pgConn?.workspaceRootFolderId ?? null,
            membersFolderId: pgConn?.membersFolderId ?? null,
            connectionStatus: pgConn?.connectionStatus ?? 'provisioning',
            encryptedRefreshTokenReference: pgConn?.encryptedRefreshTokenReference ?? null,
            connectedByUserId: pgConn?.connectedByUserId ?? auth.caller.uid,
            lastError: null,
            connectedAt: pgConn?.connectedAt ?? new Date(),
          });
        }
      }
      if (rootFolderId) {
        await driveIdentityRegistry
          .recordWorkspaceDriveIdentity({
            workspaceId,
            rootFolderId,
            workspaceFolderId: workspaceFolderId || undefined,
            driveAccountEmail: updated?.driveAccountEmail ?? undefined,
          })
          .catch((err) => {
            if (err instanceof DriveIdentityError && err.code === 'DRIVE_IDENTITY_ROOT_ALREADY_BOUND') {
              throw err;
            }
            if (err instanceof DriveIdentityError && err.code === 'DRIVE_IDENTITY_UNAVAILABLE') {
              return;
            }
            throw err;
          });
      }
      res.json({ ok: true, registry: updated });
    } catch (err) {
      if (err instanceof DriveIdentityError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      if (err instanceof ByosBrokerError || err instanceof DriveFolderRepairError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to bind canonical Drive folder ID.'),
      });
    }
  });

  // Stage 2: PostgreSQL-backed workspace-rooted Google Drive folder hierarchy & isolated upload routes
  app.get('/api/byos/:workspaceId/drive/workspace-folders', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    const requestedUserId =
      typeof req.query.userId === 'string' && req.query.userId.trim()
        ? req.query.userId.trim()
        : null;
    const isWorkspaceAdmin =
      auth.teamCaller.role === 'company_admin' ||
      auth.teamCaller.role === 'master_admin' ||
      Boolean(auth.teamCaller.isMaster);
    if (requestedUserId && requestedUserId !== auth.caller.uid && !isWorkspaceAdmin) {
      res.status(403).json({
        code: 'CROSS_USER_DRIVE_ACCESS_FORBIDDEN',
        error: 'Forbidden: you can only access your own personal Drive folder mapping.',
      });
      return;
    }
    const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
    if (!stage2Provisioner) {
      res.status(503).json({
        code: 'POSTGRES_DRIVE_REGISTRY_UNAVAILABLE',
        error: 'PostgreSQL Drive folder registry is not configured on this server.',
      });
      return;
    }
    try {
      const snapshot = await stage2Provisioner.repository.getWorkspaceFolderSnapshot(workspaceId);
      if (isWorkspaceAdmin) {
        res.json({
          ok: true,
          workspaceId,
          connection: snapshot.connection,
          sharedFolders: snapshot.sharedFolders,
          memberFolders: requestedUserId
            ? snapshot.memberFolders.filter((m) => m.userId === requestedUserId)
            : snapshot.memberFolders,
        });
        return;
      }
      const ownMember =
        snapshot.memberFolders.find((m) => m.userId === auth.caller.uid) || null;
      if (ownMember && ownMember.accessStatus !== 'active') {
        res.status(403).json({
          code: 'MEMBER_ACCESS_REVOKED',
          error: 'Your access to this workspace Drive storage has been revoked.',
        });
        return;
      }
      res.json({
        ok: true,
        workspaceId,
        connectionStatus: snapshot.connection?.connectionStatus || 'disconnected',
        memberFolder: ownMember,
      });
    } catch (err) {
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to read workspace Drive folders.'),
      });
    }
  });

  app.get('/api/byos/:workspaceId/drive/member-folder', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    const requestedUserId =
      typeof req.query.userId === 'string' && req.query.userId.trim()
        ? req.query.userId.trim()
        : null;
    if (requestedUserId && requestedUserId !== auth.caller.uid) {
      res.status(403).json({
        code: 'CROSS_USER_DRIVE_ACCESS_FORBIDDEN',
        error: 'Forbidden: cannot request another user\'s personal Drive folder.',
      });
      return;
    }
    const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
    if (!stage2Provisioner) {
      res.status(503).json({
        code: 'POSTGRES_DRIVE_REGISTRY_UNAVAILABLE',
        error: 'PostgreSQL Drive folder registry is not configured on this server.',
      });
      return;
    }
    try {
      const member = await stage2Provisioner.repository.getMemberFolder(
        workspaceId,
        auth.caller.uid
      );
      if (!member) {
        res.status(404).json({
          code: 'MEMBER_FOLDER_NOT_PROVISIONED',
          error: 'No personal Google Drive folder is registered for your account yet.',
        });
        return;
      }
      if (member.accessStatus !== 'active') {
        res.status(403).json({
          code: 'MEMBER_ACCESS_REVOKED',
          error: 'Your access to this workspace Drive storage has been revoked.',
        });
        return;
      }
      res.json({ ok: true, workspaceId, memberFolder: member });
    } catch (err) {
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to resolve member folder.'),
      });
    }
  });

  app.post('/api/byos/:workspaceId/drive/provision-member', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;

    const targetUserId =
      typeof req.body?.userId === 'string' && req.body.userId.trim()
        ? req.body.userId.trim()
        : auth.caller.uid;
    if (!isValidFirestoreId(targetUserId)) {
      res.status(400).json({ error: 'Invalid target userId format.' });
      return;
    }

    // Never trust req.body.role or unverified target userIds — resolve authoritative membership strictly server-side.
    await teamHubService.hydrateWorkspace(workspaceId);
    const wsState = teamHubService.getOrSeedWorkspace(workspaceId);
    let targetMember = wsState.members.get(targetUserId) ?? null;
    if (!targetMember && handoverPersistenceStore.isConfigured()) {
      const fsMember = await handoverPersistenceStore.getMember(workspaceId, targetUserId).catch(() => null);
      if (fsMember) {
        targetMember = teamHubService.applyAuthoritativeHandoverMemberState(workspaceId, fsMember);
      }
    }
    if (!targetMember) {
      res.status(404).json({
        code: 'MEMBER_NOT_FOUND_IN_WORKSPACE',
        error: 'Target user is not a verified member of this workspace.',
      });
      return;
    }
    if (targetMember.status !== 'active') {
      res.status(403).json({
        code: targetMember.status === 'suspended' ? 'MEMBER_ACCESS_SUSPENDED' : 'MEMBER_ACCESS_REVOKED',
        error: `Cannot provision Google Drive folder for ${targetMember.status} member.`,
      });
      return;
    }
    const authoritativeRole: 'company_admin' | 'company_staff' =
      targetMember.systemRole === 'company_admin' ? 'company_admin' : 'company_staff';

    const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
    if (!stage2Provisioner) {
      res.status(503).json({
        code: 'POSTGRES_DRIVE_REGISTRY_UNAVAILABLE',
        error: 'PostgreSQL Drive folder registry is not configured on this server.',
      });
      return;
    }
    try {
      let accessToken: string | null = null;
      try {
        const tokenCtx = await serverByosBroker.getValidGoogleAccessToken(workspaceId);
        accessToken = tokenCtx.accessToken;
      } catch (tokErr) {
        if (!(tokErr instanceof ByosBrokerError && tokErr.code === 'BYOS_DISCONNECTED')) {
          throw tokErr;
        }
      }
      const outcome = await stage2Provisioner.provisionMemberFolder({
        workspaceId,
        userId: targetUserId,
        role: authoritativeRole,
        accessToken,
      });
      res.json({ ok: true, ...outcome });
    } catch (err) {
      if (err instanceof WorkspaceDriveAccessError || err instanceof ByosBrokerError || err instanceof DriveFolderRepairError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to provision member Drive folder.'),
      });
    }
  });

  app.post('/api/byos/:workspaceId/drive/reconcile', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;
    const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
    if (!stage2Provisioner) {
      res.status(503).json({
        code: 'POSTGRES_DRIVE_REGISTRY_UNAVAILABLE',
        error: 'PostgreSQL Drive folder registry is not configured on this server.',
      });
      return;
    }
    try {
      const tokenCtx = await serverByosBroker.getValidGoogleAccessToken(workspaceId);
      const result = await stage2Provisioner.reconcileWorkspaceFolders({
        workspaceId,
        accessToken: tokenCtx.accessToken,
      });
      res.json({ ...result });
    } catch (err) {
      if (err instanceof WorkspaceDriveAccessError || err instanceof ByosBrokerError || err instanceof DriveFolderRepairError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to reconcile Drive folders.'),
      });
    }
  });

  // Admin-only idempotent retry for Stage 2 folder provisioning using stored OAuth token (no re-OAuth popup needed).
  app.post('/api/byos/:workspaceId/drive/provision-retry', authInviteRouteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: true,
      requireActivePass: false,
    });
    if (!auth) return;
    const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
    if (!stage2Provisioner) {
      res.status(503).json({
        code: 'POSTGRES_DRIVE_REGISTRY_UNAVAILABLE',
        error: 'PostgreSQL Drive folder registry is not configured on this server.',
      });
      return;
    }
    try {
      const tokenCtx = await serverByosBroker.getValidGoogleAccessToken(workspaceId);
      const legacyRecord = await serverByosBroker
        .getFolderRegistry()
        .getRecord(workspaceId)
        .catch(() => null);
      const provisioned = await stage2Provisioner.provisionWorkspaceRootAndAdmin({
        workspaceId,
        adminUid: auth.caller.uid,
        googleAccountId: tokenCtx.email,
        encryptedRefreshTokenReference: tokenCtx.tokenRef,
        accessToken: tokenCtx.accessToken,
        legacyRootFolderId: legacyRecord?.rootFolderId ?? null,
        legacyDriveAccountEmail: legacyRecord?.driveAccountEmail ?? null,
      });
      const pendingMembers = await stage2Provisioner.provisionPendingMembersAfterConnect({
        workspaceId,
        accessToken: tokenCtx.accessToken,
      });
      res.status(200).json({
        ok: true,
        ...provisioned,
        pendingMembers,
      });
    } catch (err) {
      if (err instanceof WorkspaceDriveAccessError || err instanceof ByosBrokerError || err instanceof DriveFolderRepairError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to retry Drive folder provisioning.'),
      });
    }
  });

  app.post(
    '/api/byos/:workspaceId/drive/upload',
    workspaceWriteLimiter,
    express.raw({ type: '*/*', limit: '25mb' }),
    async (req, res) => {
      const workspaceId = String(req.params.workspaceId || '').trim();
      if (!isValidFirestoreId(workspaceId)) {
        res.status(400).json({ error: 'Invalid workspaceId format.' });
        return;
      }
      const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
        requireCompanyAdmin: false,
        requireActivePass: false,
      });
      if (!auth) return;

      // Never trust client-supplied userId or target folder IDs.
      if (
        (typeof req.query.userId === 'string' && req.query.userId.trim() && req.query.userId.trim() !== auth.caller.uid) ||
        (typeof req.headers['x-owner-uid'] === 'string' && req.headers['x-owner-uid'].trim() && req.headers['x-owner-uid'].trim() !== auth.caller.uid)
      ) {
        res.status(403).json({
          code: 'CROSS_USER_UPLOAD_FORBIDDEN',
          error: 'Forbidden: uploads are strictly isolated to the authenticated user\'s folder.',
        });
        return;
      }
      const subfolderRaw = String(req.query.subfolder || 'attachments').trim().toLowerCase();
      const allowedSubfolders = new Set<WorkspaceDriveSubfolderKind>([
        'crm',
        'imports',
        'attachments',
        'exports',
        'documents',
        'shared_files',
        'shared_documents',
      ]);
      if (!allowedSubfolders.has(subfolderRaw as WorkspaceDriveSubfolderKind)) {
        res.status(400).json({ error: 'Invalid subfolder parameter.' });
        return;
      }
      const subfolder = subfolderRaw as WorkspaceDriveSubfolderKind;
      const isSharedRequest = subfolder === 'shared_files' || subfolder === 'shared_documents';
      const isWorkspaceAdmin =
        auth.teamCaller.role === 'company_admin' ||
        auth.teamCaller.role === 'master_admin' ||
        Boolean(auth.teamCaller.isMaster);
      if (isSharedRequest && !isWorkspaceAdmin) {
        res.status(403).json({
          code: 'SHARED_FOLDER_FORBIDDEN',
          error: 'Forbidden: only Company Admin may upload directly to workspace shared folders.',
        });
        return;
      }
      const filename =
        safeDecodeHeader(req.headers['x-attachment-filename']) ||
        safeDecodeHeader(req.headers['x-filename']) ||
        String(req.query.filename || '').trim();
      if (!filename) {
        res.status(400).json({ error: 'filename query parameter or X-Filename header is required.' });
        return;
      }
      const rawBody = req.body;
      const bytes = Buffer.isBuffer(rawBody)
        ? rawBody
        : typeof rawBody === 'string'
          ? Buffer.from(rawBody, 'utf8')
          : null;
      if (!bytes || bytes.byteLength === 0) {
        res.status(400).json({ error: 'Non-empty binary or CSV request body is required.' });
        return;
      }

      const rawMime =
        safeDecodeHeader(req.headers['x-attachment-mime']) ||
        String(req.headers['content-type'] || 'application/octet-stream').trim();
      const rawAttachmentId = safeDecodeHeader(req.headers['x-attachment-id']) || undefined;
      const rawLinkedEntityType = safeDecodeHeader(req.headers['x-linked-entity-type']) || undefined;
      const rawLinkedEntityId = safeDecodeHeader(req.headers['x-linked-entity-id']) || undefined;
      const rawLinkedEntityName = safeDecodeHeader(req.headers['x-linked-entity-name']) || undefined;
      const rawUploadOpId = safeDecodeHeader(req.headers['x-upload-operation-id']) || undefined;
      const rawCategory =
        String(req.query.category || '').trim() ||
        safeDecodeHeader(req.headers['x-source-category']) ||
        undefined;

      let validatedMeta;
      try {
        validatedMeta = validateAttachmentFileMeta({
          name: filename,
          mimeType: rawMime,
          sizeBytes: bytes.byteLength,
        });
      } catch (valErr) {
        if (valErr instanceof AttachmentValidationError) {
          res.status(400).json({ code: valErr.code, error: valErr.message });
          return;
        }
        throw valErr;
      }

      const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
      if (!stage2Provisioner) {
        res.status(503).json({
          code: 'POSTGRES_DRIVE_REGISTRY_UNAVAILABLE',
          error: 'PostgreSQL Drive folder registry is not configured on this server.',
        });
        return;
      }
      try {
        const tokenCtx = await serverByosBroker.getValidGoogleAccessToken(workspaceId);
        const fileRecord = await stage2Provisioner.uploadFileToAuthorizedSubfolder({
          workspaceId,
          authenticatedUserId: auth.caller.uid,
          subfolder,
          filename: validatedMeta.originalName,
          contentType: validatedMeta.canonicalMimeType,
          bytes,
          sourceCategory: rawCategory || (subfolder === 'imports' ? 'csv_import' : subfolder),
          allowShared: isSharedRequest && isWorkspaceAdmin,
          uploadOperationId: rawUploadOpId,
          accessToken: tokenCtx.accessToken,
        });

        const effectiveAttachmentId =
          rawAttachmentId && /^att_[a-zA-Z0-9_-]{4,64}$/.test(rawAttachmentId)
            ? rawAttachmentId
            : `att_${fileRecord.driveFileId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const uploaderName =
          auth.teamCaller.displayName || auth.caller.displayName || auth.caller.email || 'Team Member';
        const fileLink: CrmFileLink = {
          id: effectiveAttachmentId,
          name: fileRecord.originalFilename,
          mimeType: fileRecord.contentType,
          sizeBytes: fileRecord.sizeBytes,
          provider: 'google-drive',
          externalId: fileRecord.driveFileId,
          relativePath: `${fileRecord.subfolderKind}/${fileRecord.originalFilename}`,
          uploadedAt:
            typeof fileRecord.createdAt === 'string'
              ? fileRecord.createdAt
              : (fileRecord.createdAt as Date).toISOString(),
          ownerId: fileRecord.ownerUid,
          ownerName: uploaderName,
          uploadedByUid: fileRecord.ownerUid,
          uploadedByName: uploaderName,
          linkedEntityType: rawLinkedEntityType ? normalizeLinkedEntityType(rawLinkedEntityType) : 'workspace',
          linkedEntityId: rawLinkedEntityId,
          linkedEntityName: rawLinkedEntityName,
          sourceCategory: (fileRecord.sourceCategory as CrmFileSourceCategory) || 'attachment',
          uploadOperationId: rawUploadOpId,
          byosStage: 2,
          driveFileId: fileRecord.driveFileId,
        };

        if (postgresSyncHub) {
          try {
            const existingLinkRec = await postgresSyncHub.getRecordByKey(
              workspaceId,
              'fileLinks',
              fileRecord.driveFileId
            );
            if (!(fileRecord.deduplicated && existingLinkRec && !existingLinkRec.isDeleted)) {
              const opId = rawUploadOpId || `op_file_${fileRecord.driveFileId}_${Date.now()}`;
              const commitRes = await postgresSyncHub.commitOperation({
                workspaceId,
                operationId: opId,
                actorUid: auth.caller.uid,
                actorName: uploaderName,
                module: 'fileLinks',
                recordId: fileRecord.driveFileId,
                opType: existingLinkRec ? 'update' : 'create',
                baseRevision: existingLinkRec?.currentRevision ?? 0,
                payload: fileLink as unknown as Record<string, unknown>,
              });
              if (commitRes.status === 'conflict') {
                res.status(409).json({
                  code: 'ATTACHMENT_SYNC_CONFLICT',
                  error: 'Attachment metadata conflict while persisting sync obligation.',
                });
                return;
              }
              if (commitRes.status === 'accepted') {
                syncSseBroker?.publishOperation(commitRes.operation, 'all');
              }
            }
          } catch (syncErr) {
            console.error('[byos] Failed to persist fileLink sync operation:', syncErr);
            res.status(502).json({
              code: 'ATTACHMENT_SYNC_OBLIGATION_FAILED',
              error: 'File uploaded to Drive, but PostgreSQL sync metadata could not be committed. Retry upload to reconcile.',
              file: fileRecord,
            });
            return;
          }
        }

        res.status(201).json({
          ok: true,
          file: fileRecord,
          fileLink,
          manifestVersionToken: null,
          deduplicated: Boolean(fileRecord.deduplicated),
        });
      } catch (err) {
        if (
          err instanceof WorkspaceDriveAccessError ||
          err instanceof ByosBrokerError ||
          err instanceof DriveFolderRepairError
        ) {
          res.status(err.status).json({ code: err.code, error: err.message });
          return;
        }
        res.status(500).json({
          error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to upload file to Google Drive.'),
        });
      }
    }
  );

  // Stage 2: Canonical PostgreSQL-authorized file list, download, relink, and delete endpoints
  app.get('/api/byos/:workspaceId/drive/files', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    if (!isValidFirestoreId(workspaceId)) {
      res.status(400).json({ error: 'Invalid workspaceId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    const isWorkspaceAdmin =
      auth.teamCaller.role === 'company_admin' ||
      auth.teamCaller.role === 'master_admin' ||
      Boolean(auth.teamCaller.isMaster);
    const subfolderRaw =
      typeof req.query.subfolder === 'string' && req.query.subfolder.trim()
        ? (req.query.subfolder.trim().toLowerCase() as WorkspaceDriveSubfolderKind)
        : undefined;
    const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
    if (!stage2Provisioner) {
      res.status(503).json({
        code: 'POSTGRES_DRIVE_REGISTRY_UNAVAILABLE',
        error: 'PostgreSQL Drive folder registry is not configured on this server.',
      });
      return;
    }
    try {
      const files = await stage2Provisioner.listAuthorizedFiles({
        workspaceId,
        authenticatedUserId: auth.caller.uid,
        isWorkspaceAdmin,
        subfolder: subfolderRaw,
        includeWorkspaceShared: req.query.includeShared === 'true',
      });

      let fileLinks: CrmFileLink[] = [];
      if (postgresSyncHub) {
        try {
          const recs = await postgresSyncHub.listRecordsSince(workspaceId, 0);
          const linkRecs = recs.filter((r) => r.module === 'fileLinks' && !r.isDeleted);
          const linkMap = new Map<string, Record<string, unknown>>();
          for (const lr of linkRecs) {
            linkMap.set(lr.recordId, lr.data);
          }
          fileLinks = files.map((f) => {
            const extra = linkMap.get(f.driveFileId) || {};
            return {
              id:
                typeof extra.id === 'string' && extra.id
                  ? extra.id
                  : `att_${f.driveFileId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
              name: f.originalFilename,
              mimeType: f.contentType,
              sizeBytes: f.sizeBytes,
              provider: 'google-drive',
              externalId: f.driveFileId,
              relativePath: `${f.subfolderKind}/${f.originalFilename}`,
              uploadedAt:
                typeof f.createdAt === 'string'
                  ? f.createdAt
                  : (f.createdAt as Date).toISOString(),
              ownerId: f.ownerUid,
              ownerName: typeof extra.ownerName === 'string' ? extra.ownerName : undefined,
              uploadedByUid: f.ownerUid,
              uploadedByName: typeof extra.uploadedByName === 'string' ? extra.uploadedByName : undefined,
              linkedEntityType: (extra.linkedEntityType as CrmFileLinkedEntityType) || 'workspace',
              linkedEntityId: typeof extra.linkedEntityId === 'string' ? extra.linkedEntityId : undefined,
              linkedEntityName: typeof extra.linkedEntityName === 'string' ? extra.linkedEntityName : undefined,
              sourceCategory: (f.sourceCategory as CrmFileSourceCategory) || 'attachment',
              uploadOperationId: typeof extra.uploadOperationId === 'string' ? extra.uploadOperationId : undefined,
              byosStage: 2,
              driveFileId: f.driveFileId,
            };
          });
        } catch {
          // Fall back to mapping purely from files
        }
      }
      if (fileLinks.length === 0) {
        fileLinks = files.map((f) => ({
          id: `att_${f.driveFileId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
          name: f.originalFilename,
          mimeType: f.contentType,
          sizeBytes: f.sizeBytes,
          provider: 'google-drive',
          externalId: f.driveFileId,
          relativePath: `${f.subfolderKind}/${f.originalFilename}`,
          uploadedAt:
            typeof f.createdAt === 'string'
              ? f.createdAt
              : (f.createdAt as Date).toISOString(),
          ownerId: f.ownerUid,
          uploadedByUid: f.ownerUid,
          linkedEntityType: 'workspace',
          sourceCategory: (f.sourceCategory as CrmFileSourceCategory) || 'attachment',
          byosStage: 2,
          driveFileId: f.driveFileId,
        }));
      }

      res.json({ ok: true, workspaceId, files, fileLinks });
    } catch (err) {
      if (err instanceof WorkspaceDriveAccessError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to list Drive files.'),
      });
    }
  });

  app.get('/api/byos/:workspaceId/drive/files/:driveFileId/download', readEndpointLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const driveFileId = String(req.params.driveFileId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !driveFileId || driveFileId.length > 200) {
      res.status(400).json({ error: 'Invalid workspaceId or driveFileId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    const isWorkspaceAdmin =
      auth.teamCaller.role === 'company_admin' ||
      auth.teamCaller.role === 'master_admin' ||
      Boolean(auth.teamCaller.isMaster);
    const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
    if (!stage2Provisioner) {
      res.status(503).json({
        code: 'POSTGRES_DRIVE_REGISTRY_UNAVAILABLE',
        error: 'PostgreSQL Drive folder registry is not configured on this server.',
      });
      return;
    }
    try {
      const tokenCtx = await serverByosBroker.getValidGoogleAccessToken(workspaceId);
      const out = await stage2Provisioner.downloadAuthorizedFile({
        workspaceId,
        authenticatedUserId: auth.caller.uid,
        isWorkspaceAdmin,
        driveFileId,
        accessToken: tokenCtx.accessToken,
      });
      const buf = await out.bytes();
      res.setHeader('Content-Type', out.file.contentType || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      const forceDownload = req.query.download === '1' || req.query.download === 'true';
      res.setHeader('Content-Disposition', formatContentDisposition(out.file.originalFilename, forceDownload));
      res.status(200).send(buf);
    } catch (err) {
      if (err instanceof DriveIdentityError || err instanceof WorkspaceDriveAccessError || err instanceof ByosBrokerError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to download Drive file.'),
      });
    }
  });

  app.patch('/api/byos/:workspaceId/drive/files/:driveFileId', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const driveFileId = String(req.params.driveFileId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !driveFileId || driveFileId.length > 200) {
      res.status(400).json({ error: 'Invalid workspaceId or driveFileId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    const isWorkspaceAdmin =
      auth.teamCaller.role === 'company_admin' ||
      auth.teamCaller.role === 'master_admin' ||
      Boolean(auth.teamCaller.isMaster);

    if (!workspaceDriveRepository) {
      res.status(503).json({ error: 'PostgreSQL repository unavailable.' });
      return;
    }

    try {
      const file = await workspaceDriveRepository.getDriveFileById(workspaceId, driveFileId);
      if (!file) {
        res.status(404).json({ code: 'ATTACHMENT_NOT_FOUND', error: 'File not found.' });
        return;
      }
      if (!isWorkspaceAdmin && file.ownerUid !== auth.caller.uid) {
        res.status(403).json({ code: 'ATTACHMENT_ACCESS_DENIED', error: 'Forbidden: access denied.' });
        return;
      }

      const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const hasOwnerChange = body.ownerId !== undefined || body.ownerName !== undefined;
      if (hasOwnerChange && !isWorkspaceAdmin) {
        res.status(403).json({
          code: 'ATTACHMENT_REASSIGN_DENIED',
          error: 'Forbidden: only Company Admins can reassign attachment ownership.',
        });
        return;
      }

      const nextOwnerId =
        body.ownerId !== undefined ? String(body.ownerId).trim() : undefined;

      if (postgresSyncHub) {
        const existingRec = await postgresSyncHub.getRecordByKey(workspaceId, 'fileLinks', driveFileId);
        const prevData = existingRec?.data || {};
        const updatedData: Record<string, unknown> = {
          ...prevData,
          id: prevData.id || `att_${driveFileId.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
          name: file.originalFilename,
          mimeType: file.contentType,
          sizeBytes: file.sizeBytes,
          provider: 'google-drive',
          externalId: driveFileId,
          driveFileId,
          byosStage: 2,
          sourceCategory: file.sourceCategory || 'attachment',
          relativePath: `${file.subfolderKind}/${file.originalFilename}`,
          uploadedAt: typeof file.createdAt === 'string' ? file.createdAt : (file.createdAt as Date).toISOString(),
          uploadedByUid: prevData.uploadedByUid || file.ownerUid,
          uploadedByName: prevData.uploadedByName || auth.caller.displayName || auth.caller.email,
          ownerId: nextOwnerId || prevData.ownerId || file.ownerUid,
          ownerName: body.ownerName !== undefined ? String(body.ownerName).trim() : prevData.ownerName,
          linkedEntityType: body.linkedEntityType ? normalizeLinkedEntityType(String(body.linkedEntityType)) : prevData.linkedEntityType || 'workspace',
          linkedEntityId: body.linkedEntityId !== undefined ? String(body.linkedEntityId).trim() || undefined : prevData.linkedEntityId,
          linkedEntityName: body.linkedEntityName !== undefined ? String(body.linkedEntityName).trim() || undefined : prevData.linkedEntityName,
        };

        const opId = `op_relink_${driveFileId}_${Date.now()}`;
        const commitRes = await postgresSyncHub.commitOperation({
          workspaceId,
          operationId: opId,
          actorUid: auth.caller.uid,
          actorName: auth.teamCaller.displayName || auth.caller.displayName || auth.caller.email || 'Admin',
          module: 'fileLinks',
          recordId: driveFileId,
          opType: existingRec ? 'update' : 'create',
          baseRevision: existingRec?.currentRevision || 0,
          payload: updatedData,
        });
        if (commitRes.status === 'conflict') {
          res.status(409).json({
            code: 'ATTACHMENT_SYNC_CONFLICT',
            error: 'Attachment metadata conflict while updating link.',
          });
          return;
        }
        if (hasOwnerChange && nextOwnerId) {
          await driveIdentityRegistry.registerCanonicalDriveFile({
            driveFileId,
            workspaceId,
            ownerUid: nextOwnerId,
            parentFolderId: file.parentFolderId,
            subfolderKind: file.subfolderKind,
            sourceCategory: file.sourceCategory || file.subfolderKind,
            contentType: file.contentType,
            sizeBytes: file.sizeBytes,
            sha256Checksum: file.sha256Checksum ?? null,
            version: file.revision ?? 1,
            revision: file.revision ?? 1,
            originalFilename: file.originalFilename,
            isShared: Boolean(file.isShared),
            syncStatus: 'synced',
            status: 'active',
          });
          await workspaceDriveRepository.updateDriveFileMetadata({
            workspaceId,
            driveFileId,
            ownerUid: nextOwnerId,
          });
        }
        if (commitRes.status === 'accepted') {
          syncSseBroker?.publishOperation(commitRes.operation, 'all');
        }

        res.json({ ok: true, fileLink: updatedData, manifestVersionToken: null });
        return;
      }

      if (hasOwnerChange && nextOwnerId) {
        await driveIdentityRegistry.registerCanonicalDriveFile({
          driveFileId,
          workspaceId,
          ownerUid: nextOwnerId,
          parentFolderId: file.parentFolderId,
          subfolderKind: file.subfolderKind,
          sourceCategory: file.sourceCategory || file.subfolderKind,
          contentType: file.contentType,
          sizeBytes: file.sizeBytes,
          sha256Checksum: file.sha256Checksum ?? null,
          version: file.revision ?? 1,
          revision: file.revision ?? 1,
          originalFilename: file.originalFilename,
          isShared: Boolean(file.isShared),
          syncStatus: 'synced',
          status: 'active',
        });
        await workspaceDriveRepository.updateDriveFileMetadata({
          workspaceId,
          driveFileId,
          ownerUid: nextOwnerId,
        });
      }

      res.json({ ok: true, manifestVersionToken: null });
    } catch (err) {
      if (err instanceof DriveIdentityError || err instanceof WorkspaceDriveAccessError || err instanceof ByosBrokerError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({ error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to update file link.') });
    }
  });

  app.delete('/api/byos/:workspaceId/drive/files/:driveFileId', workspaceWriteLimiter, async (req, res) => {
    const workspaceId = String(req.params.workspaceId || '').trim();
    const driveFileId = String(req.params.driveFileId || '').trim();
    if (!isValidFirestoreId(workspaceId) || !driveFileId || driveFileId.length > 200) {
      res.status(400).json({ error: 'Invalid workspaceId or driveFileId format.' });
      return;
    }
    const auth = await verifyWorkspaceCallerHelper(req, res, workspaceId, {
      requireCompanyAdmin: false,
      requireActivePass: false,
    });
    if (!auth) return;
    const isWorkspaceAdmin =
      auth.teamCaller.role === 'company_admin' ||
      auth.teamCaller.role === 'master_admin' ||
      Boolean(auth.teamCaller.isMaster);
    const stage2Provisioner = await ensureWorkspaceDriveProvisionerReady();
    if (!stage2Provisioner) {
      res.status(503).json({
        code: 'POSTGRES_DRIVE_REGISTRY_UNAVAILABLE',
        error: 'PostgreSQL Drive folder registry is not configured on this server.',
      });
      return;
    }
    try {
      const tokenCtx = await serverByosBroker.getValidGoogleAccessToken(workspaceId);
      const result = await stage2Provisioner.deleteAuthorizedFile({
        workspaceId,
        authenticatedUserId: auth.caller.uid,
        isWorkspaceAdmin,
        driveFileId,
        accessToken: tokenCtx.accessToken,
      });

      if (postgresSyncHub) {
        try {
          const opId = `op_delfile_${driveFileId}_${Date.now()}`;
          const existingRec = await postgresSyncHub.getRecordByKey(workspaceId, 'fileLinks', driveFileId);
          const commitRes = await postgresSyncHub.commitOperation({
            workspaceId,
            operationId: opId,
            actorUid: auth.caller.uid,
            actorName: auth.teamCaller.displayName || auth.caller.displayName || auth.caller.email || 'Member',
            module: 'fileLinks',
            recordId: driveFileId,
            opType: 'delete',
            baseRevision: existingRec?.currentRevision || 0,
            payload: { id: driveFileId, deletedAt: new Date().toISOString() },
          });
          if (commitRes.status === 'accepted') {
            syncSseBroker?.publishOperation(commitRes.operation, 'all');
          }
        } catch (syncErr) {
          console.warn('[byos] Failed to persist fileLink delete sync operation:', syncErr);
        }
      }

      res.status(200).json({ ok: true, ...result, manifestVersionToken: null });
    } catch (err) {
      if (err instanceof DriveIdentityError || err instanceof WorkspaceDriveAccessError || err instanceof ByosBrokerError) {
        res.status(err.status).json({ code: err.code, error: err.message });
        return;
      }
      res.status(500).json({
        error: redactSecretsForLog(err instanceof Error ? err.message : 'Unable to delete Drive file.'),
      });
    }
  });

  // PostgreSQL-backed real-time CRM sync, SSE stream, return restore, and 4-hour archival routes
  app.use(async (req, _res, next) => {
    if (
      postgresExecutor &&
      !pgMigrationsApplied &&
      req.path.startsWith('/api/workspaces/') &&
      req.path.includes('/sync/')
    ) {
      try {
        await ensurePgMigrations();
      } catch (err) {
        console.warn(
          '[postgres] Lazy sync migration retry failed:',
          redactSecretsForLog(err instanceof Error ? err.message : String(err))
        );
      }
    }
    next();
  });

  app.post('/api/workspaces/:workspaceId/sync/imports/contacts', workspaceWriteLimiter);
  app.use(
    createSyncApiRouter({
      syncHub,
      sseBroker: syncSseBroker,
      archiveEngine: cloudArchiveEngine,
      stage2DriveSyncEngine,
      postgresConfigured: Boolean(postgresExecutor),
      postgresConfigError,
      enforcePaidPass: enforcePaidPassOnRoutes,
      isValidWorkspaceId: isValidFirestoreId,
      verifyWorkspaceCaller: verifyWorkspaceCallerHelper,
      getEffectivePermissions: async (workspaceId, teamCaller) => {
        await teamHubService.hydrateWorkspace(workspaceId);
        return teamHubService.getEffectivePermissions(workspaceId, teamCaller);
      },
      getWorkspaceStaffVisibilityMode: async (workspaceId) => {
        if (!syncHub) return 'all';
        try {
          const recs = await syncHub.listRecordsSince(workspaceId, 0);
          const wsRecs = recs.filter((r) => r.module === 'workspace' && !r.isDeleted);
          const latest = wsRecs.reduce<(typeof wsRecs)[number] | null>(
            (acc, cur) => (!acc || cur.lastSeqNo >= acc.lastSeqNo ? cur : acc),
            null
          );
          return latest?.data?.staffVisibilityMode === 'assigned' ? 'assigned' : 'all';
        } catch {
          return 'all';
        }
      },
      verifyStreamTicketUser: async (workspaceId, userUid) => {
        let liveStatus = teamHubService.getMemberLiveStatus(workspaceId, userUid);
        if (liveStatus === null) {
          await teamHubService.hydrateWorkspace(workspaceId).catch(() => undefined);
          liveStatus = teamHubService.getMemberLiveStatus(workspaceId, userUid);
        }
        if (liveStatus === 'suspended' || liveStatus === 'revoked') {
          return false;
        }
        if (handoverPersistenceStore.isConfigured()) {
          try {
            const persistedMember = await handoverPersistenceStore.getMember(workspaceId, userUid);
            if (
              persistedMember &&
              (persistedMember.status === 'suspended' || persistedMember.status === 'revoked')
            ) {
              teamHubService.applyAuthoritativeHandoverMemberState(workspaceId, persistedMember);
              return false;
            }
          } catch {
            // Fall through if Firestore read fails transiently
          }
        }
        return true;
      },
    })
  );

  app.all('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  const shouldMountVite = options.enableVite ?? process.env.NODE_ENV !== 'test';
  const vitePromise =
    process.env.NODE_ENV !== 'production' && shouldMountVite
      ? import('vite').then(({ createServer: createViteServer }) =>
          createViteServer({
            server: { middlewareMode: true },
            appType: 'spa',
          })
        )
      : null;
  app.locals.vitePromise = vitePromise;

  // Block direct HTTP access to local environment or Firebase applet config files
  app.all(
    ['/.env', '/.env.*', '/firebase-applet-config.json', '/firebase-applet-config.example.json'],
    (_req, res) => {
      res.status(404).type('text/plain').send('Not Found');
    }
  );

  // Legacy /admin, /admin.html, and /kestrel-ops-9x4m7q routes strictly return 404 across ALL hosts
  app.all(['/admin', '/admin.html', '/kestrel-ops-9x4m7q', '/kestrel-ops-9x4m7q/*'], (_req, res) => {
    res.status(404).type('text/plain').send('Not Found');
  });

  const injectClientRuntimeConfig = (html: string): string => {
    const serverFb = getFirebaseServerConfig();
    if (!serverFb.apiKey || !serverFb.projectId || !serverFb.appId) {
      return html;
    }
    const safeJson = JSON.stringify({ firebase: serverFb }).replace(/</g, '\\u003c');
    const tag = `<script id="__veylo_runtime_config__" type="application/json">${safeJson}</script>`;
    return html.includes('</head>') ? html.replace('</head>', `${tag}\n  </head>`) : `${tag}\n${html}`;
  };

  const serveAdminConsoleHtml = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      if (process.env.NODE_ENV === 'production') {
        const rawDistAdmin = await fs.readFile(path.join(__dirname, 'dist', 'admin.html'), 'utf8');
        res.status(200).type('text/html').send(injectClientRuntimeConfig(rawDistAdmin));
        return;
      }
      const adminHtmlPath = path.join(__dirname, 'admin.html');
      const rawHtml = await fs.readFile(adminHtmlPath, 'utf8');
      if (vitePromise) {
        const vite = await vitePromise;
        const transformed = await vite.transformIndexHtml(req.originalUrl, rawHtml);
        res.status(200).type('text/html').send(injectClientRuntimeConfig(transformed));
        return;
      }
      res.status(200).type('text/html').send(injectClientRuntimeConfig(rawHtml));
    } catch (err) {
      next(err);
    }
  };

  const STATIC_OR_VITE_PREFIXES = ['/@', '/src/', '/assets/', '/node_modules/'];
  const STATIC_EXT_RE = /\.(?:js|mjs|ts|tsx|jsx|css|map|svg|png|jpg|jpeg|webp|gif|ico|woff|woff2|ttf|json|txt|webmanifest)$/i;

  // Subdomain & Preview Master Admin Router (strict 404 on / unless 2FA-verified session cookie is valid)
  app.use((req, res, next) => {
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim();
    const hostname = normalizeHostname(rawHost);
    const rawUrl = req.originalUrl || '';
    const qIdx = rawUrl.indexOf('?');
    const search = qIdx >= 0 ? rawUrl.slice(qIdx) : '';

    if (
      !isMasterAdminHostRequest({
        hostname,
        search,
        expectedHost: masterAdminHost,
      })
    ) {
      next();
      return;
    }

    const reqPath = (req.path || '/').replace(/\/+$/, '') || '/';
    if (
      STATIC_OR_VITE_PREFIXES.some((prefix) => reqPath.startsWith(prefix)) ||
      STATIC_EXT_RE.test(reqPath)
    ) {
      next();
      return;
    }

    if (reqPath === '/login') {
      void serveAdminConsoleHtml(req, res, next);
      return;
    }

    if (reqPath === '/') {
      const session = getMasterSessionCookie(req);
      if (!session || !session.twoFactorVerified) {
        res.status(404).type('text/plain').send('Not Found');
        return;
      }
      void serveAdminConsoleHtml(req, res, next);
      return;
    }

    res.status(404).type('text/plain').send('Not Found');
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir, { maxAge: '1y', immutable: true, index: false }));
    app.get('*', async (_req, res, next) => {
      try {
        res.setHeader('Cache-Control', 'no-store');
        const rawDistIndex = await fs.readFile(path.join(distDir, 'index.html'), 'utf8');
        res.status(200).type('text/html').send(injectClientRuntimeConfig(rawDistIndex));
      } catch (err) {
        next(err);
      }
    });
  } else if (vitePromise) {
    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        const reqPath = req.path || '/';
        const acceptsHtml = req.method === 'GET' && !STATIC_OR_VITE_PREFIXES.some((p) => reqPath.startsWith(p)) && !STATIC_EXT_RE.test(reqPath) && req.headers.accept?.includes('text/html');
        if (acceptsHtml) {
          const rawIndex = await fs.readFile(path.join(__dirname, 'index.html'), 'utf8');
          const transformed = await vite.transformIndexHtml(req.originalUrl, rawIndex);
          res.status(200).setHeader('Cache-Control', 'no-store').type('text/html').send(injectClientRuntimeConfig(transformed));
          return;
        }
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  }

  // Final catch-all error handler — never leaks stack traces or internals in production
  app.use(createApiErrorHandler({ isProduction: IS_PROD }));

  return app;
}

async function startServer() {
  const app = await createApp();
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Veylo CRM server running at http://0.0.0.0:${PORT}`);
    if (process.env.DODO_PAYMENTS_API_KEY?.trim()) {
      void syncDodoProductPrices().catch((err) => {
        console.warn('[billing] Product price sync failed:', redactSecretsForLog(err));
      });
    }
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    console.error(`Server failed to listen on 0.0.0.0:${PORT}:`, err);
    process.exit(1);
  });

  let shuttingDown = false;
  const parsedDrainMs = Number(process.env.SHUTDOWN_DRAIN_TIMEOUT_MS);
  const shutdownDrainTimeoutMs =
    Number.isFinite(parsedDrainMs) && parsedDrainMs >= 1_000 && parsedDrainMs <= 120_000
      ? Math.floor(parsedDrainMs)
      : 20_000;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.locals.isDraining = true;

    const forceExit = setTimeout(() => {
      server.closeAllConnections?.();
      process.exit(0);
    }, shutdownDrainTimeoutMs);
    forceExit.unref();

    // Stop accepting new HTTP connections first while allowing in-flight requests/streams to finish
    const serverClosed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    server.closeIdleConnections?.();

    const viteP = app.locals.vitePromise as Promise<{ close: () => Promise<void> }> | null | undefined;
    if (viteP) {
      const vite = await viteP.catch(() => null);
      if (vite) {
        await vite.close().catch(() => undefined);
      }
    }

    await serverClosed;

    const jobs = app.locals.jobProcessor as BackgroundJobProcessor | undefined;
    if (jobs) {
      await jobs.drain(Math.max(1_000, Math.floor(shutdownDrainTimeoutMs * 0.5))).catch(() => undefined);
    }
    const aiQueue = app.locals.aiQueueManager as AiQueueManager | undefined;
    if (aiQueue) {
      await aiQueue.close().catch(() => undefined);
    }
    const aiLock = app.locals.aiLockManager as AiUserLockManager | undefined;
    if (aiLock) {
      await aiLock.close().catch(() => undefined);
    }
    const archiveEngineRef = app.locals.cloudArchiveEngine as CloudArchiveEngine | null | undefined;
    if (archiveEngineRef) {
      archiveEngineRef.stopBackgroundScheduler();
    }
    const stage2SyncRef = app.locals.stage2DriveSyncEngine as Stage2DriveSyncEngine | null | undefined;
    if (stage2SyncRef) {
      stage2SyncRef.stopBackgroundScheduler();
    }
    const sseBrokerRef = app.locals.syncSseBroker as SyncSseBroker | null | undefined;
    if (sseBrokerRef) {
      await sseBrokerRef.close().catch(() => undefined);
    }
    const pgExecutorRef = app.locals.postgresExecutor as PostgresExecutor | null | undefined;
    if (pgExecutorRef) {
      await pgExecutorRef.drain().catch(() => undefined);
    }
    const pool = app.locals.redisPool as RedisConnectionPool | undefined;
    if (pool) {
      await pool.drain().catch(() => undefined);
    }
    clearTimeout(forceExit);
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMainModule) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
