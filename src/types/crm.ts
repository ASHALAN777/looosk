import type { ExchangeRateSnapshot } from '../utils/currency';

export type CurrencyCode = string;
export type { ExchangeRateSnapshot };
export type { ByosConnectionState } from '../lib/byosFiles';
export type InterfaceMode = 'simple' | 'complete';

export type CompanySize = '1-10' | '11-50' | '51-200' | '201-500' | '500+';
export type AccountType = 'Prospect' | 'Customer' | 'Partner' | 'Former';

export type LifecycleStage =
  | 'Subscriber'
  | 'Lead'
  | 'MQL'
  | 'SQL'
  | 'Opportunity'
  | 'Customer';

export type LeadStatus =
  | 'New'
  | 'Attempted'
  | 'Connected'
  | 'Qualified'
  | 'Unqualified';

export type LeadSource =
  | 'Inbound Form'
  | 'Referral'
  | 'Outbound'
  | 'Organic Search'
  | 'Social'
  | 'Partner'
  | 'Event';

export type DealStage = string;

export interface PipelineStageConfig {
  id: string;
  stage: string;
  defaultProbability: number;
  kind: 'open' | 'won' | 'lost';
}

export interface PipelineDefinition {
  id: string;
  name: string;
  stages: PipelineStageConfig[];
}

export type CustomFieldEntity = 'contact' | 'company' | 'deal';
export type CustomFieldType =
  | 'text'
  | 'number'
  | 'currency'
  | 'date'
  | 'select'
  | 'email'
  | 'phone';

export interface CustomFieldDefinition {
  id: string;
  entity: CustomFieldEntity;
  label: string;
  type: CustomFieldType;
  options: string[];
}

export interface ServiceCatalogItem {
  id: string;
  description: string;
  unitPrice: number;
  defaultTaxRate?: number;
  sku?: string;
}

export interface SavedCustomView {
  id: string;
  entity: 'contacts' | 'companies' | 'deals';
  name: string;
  searchQuery: string;
  stageFilter: string;
  tagFilter?: string;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  pinned: boolean;
}

export type CrmFileLinkedEntityType =
  | 'contact'
  | 'company'
  | 'deal'
  | 'quote'
  | 'invoice'
  | 'workspace';

export type CrmFileSourceCategory =
  | 'attachment'
  | 'csv_import'
  | 'excel_import'
  | 'audio_recording'
  | 'audio_upload'
  | 'ai_input'
  | 'generated_export';

export interface CrmFileReference {
  entityType: CrmFileLinkedEntityType;
  entityId: string;
  entityName?: string;
}

export interface CrmFileLink {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  provider: StorageProviderId | 'demo-vault';
  externalId: string;
  relativePath?: string;
  uploadedAt: string;
  ownerId?: string;
  ownerName?: string;
  uploadedByUid?: string;
  uploadedByName?: string;
  linkedEntityType?: CrmFileLinkedEntityType;
  linkedEntityId?: string;
  linkedEntityName?: string;
  sourceCategory?: CrmFileSourceCategory;
  uploadOperationId?: string;
  linkedReferences?: CrmFileReference[];
  byosStage?: 1 | 2;
  driveFileId?: string;
}

export interface AttachmentOrphanRecoveryRecord {
  attachmentId: string;
  workspaceKey: string;
  provider: 'google-drive' | 'local-folder';
  externalId: string;
  relativePath: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  linkedEntityType: CrmFileLinkedEntityType;
  linkedEntityId?: string;
  linkedEntityName?: string;
  uploadedByUid?: string;
  uploadedByName?: string;
  uploadedAt: string;
  reason: string;
  createdAt: string;
}

export type DashboardWidgetId =
  | 'kpis'
  | 'funnel'
  | 'actions'
  | 'lifecycle'
  | 'sources'
  | 'recentDeals'
  | 'recentActivity';

export const DEFAULT_DASHBOARD_LAYOUT: DashboardWidgetId[] = [
  'kpis',
  'funnel',
  'actions',
  'lifecycle',
  'sources',
  'recentDeals',
  'recentActivity',
];

export type DealStatus = 'Open' | 'Won' | 'Lost';
export type PriorityLevel = 'Low' | 'Medium' | 'High';

export type ActivityType =
  | 'Task'
  | 'Call'
  | 'Email'
  | 'Meeting'
  | 'Note'
  | 'SMS'
  | 'WhatsApp';
export type ActivityStatus = 'Open' | 'Completed';

export type CampaignKind =
  | 'Email Template'
  | 'Sequence'
  | 'Lead Form'
  | 'WhatsApp Template'
  | 'SMS Template';
export type CampaignStatus = 'Draft' | 'Active' | 'Paused';

export type QuoteKind = 'Quote' | 'Invoice';
export type QuoteStatus = 'Draft' | 'Sent' | 'Accepted' | 'Paid' | 'Overdue' | 'Declined';

export type AutomationTrigger =
  | 'deal_stage_changed'
  | 'lead_form_submitted'
  | 'quote_paid'
  | 'quote_accepted'
  | 'deal_won'
  | 'contact_created';

export type AutomationActionType =
  | 'create_task'
  | 'send_template'
  | 'bump_lead_score'
  | 'create_invoice'
  | 'mark_deal_won';

export type FormFieldType =
  | 'full_name'
  | 'work_email'
  | 'phone'
  | 'company_name'
  | 'dropdown'
  | 'textarea'
  | 'checkbox';

export interface FormFieldConfig {
  id: string;
  type: FormFieldType;
  label: string;
  placeholder: string;
  required: boolean;
  options?: string[];
  mappedCustomFieldId?: string;
}

export interface LeadFormBranding {
  brandColor: string;
  logoUrl?: string;
  title: string;
  subtitle: string;
  buttonText: string;
  thankYouMessage: string;
}

export interface LeadFormConfig {
  branding: LeadFormBranding;
  fields: FormFieldConfig[];
}

export interface PublicFormDoc {
  workspaceId: string;
  formId: string;
  title: string;
  subtitle: string;
  brandColor: string;
  logoUrl?: string;
  buttonText: string;
  thankYouMessage: string;
  fields: FormFieldConfig[];
  active: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface InboundLeadQueueItem {
  id: string;
  workspaceId: string;
  formId: string;
  formName: string;
  fullName: string;
  email: string;
  phone: string;
  companyName: string;
  message: string;
  fields: Record<string, string | boolean>;
  status: 'pending' | 'processed' | 'failed';
  createdAt: Date;
}

export type BookingProvider = 'google_calendar' | 'google_meet';

export type WebhookEventType =
  | 'contact.created'
  | 'deal.stage_changed'
  | 'deal.won'
  | 'quote.created';

export const WEBHOOK_EVENT_TYPES: WebhookEventType[] = [
  'contact.created',
  'deal.stage_changed',
  'deal.won',
  'quote.created',
];

export interface OutboundWebhookConfig {
  id: string;
  ownerId: string;
  name: string;
  url: string;
  enabled: boolean;
  events: WebhookEventType[];
  signingSecret?: string;
  lastStatus?: number | null;
  lastTriggeredAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface WebhookDeliveryLog {
  id: string;
  webhookId: string;
  webhookName: string;
  event: WebhookEventType | 'webhook.test';
  url: string;
  statusCode: number;
  ok: boolean;
  latencyMs: number;
  responsePreview: string;
  createdAt: Date;
}

export interface StaleDealItem {
  deal: Deal;
  daysInactive: number;
  lastTouchedAt: Date;
}

export type TeamRole = 'Owner' | 'Manager' | 'Sales Rep';
export type SystemRole = 'master_admin' | 'admin_staff' | 'company_admin' | 'company_staff';
export type PlatformOperatorRole = 'master_admin' | 'admin_staff';

export type StorageProviderId =
  | 'none'
  | 'google-drive'
  | 'local-folder';

export type EmailProviderId = 'gmail' | 'smtp';
export type EmailSenderStatus = 'connected' | 'needs_reconnect' | 'error';
export type InviteEmailDeliveryStatus = 'not_sent' | 'pending' | 'sent' | 'failed';

export interface EmailSenderAccountPublic {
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
  createdAtIso: string;
  updatedAtIso: string;
}

export type SyncStatus =
  | 'idle'
  | 'local-only'
  | 'syncing'
  | 'saved'
  | 'offline-queued'
  | 'needs-reconnect'
  | 'conflict'
  | 'read-only'
  | 'quota-exceeded'
  | 'error';

export type DetailedSyncState =
  | 'saved-device'
  | 'shared-team'
  | 'waiting-archive'
  | 'archiving'
  | 'verifying-backup'
  | 'backed-up'
  | 'conflict'
  | 'pg-unavailable'
  | 'drive-sync-failed'
  | 'drive-needs-reconnect'
  | 'restoring';

export interface SyncConflictUiRecord {
  conflictId: string;
  workspaceId: string;
  module: string;
  recordId: string;
  conflictType: 'same_field' | 'delete_vs_edit' | 'relationship' | 'ownership';
  baseData: Record<string, unknown>;
  localData: Record<string, unknown>;
  remoteData: Record<string, unknown>;
  conflictingFields: string[];
  localOpId: string;
  remoteOpId: string;
  localActorUid: string;
  remoteActorUid: string;
  status: 'open' | 'resolved';
  createdAt: string;
}

export interface WorkspaceSyncUiState {
  detailedState: DetailedSyncState;
  storageEngine: 'postgres-direct' | 'sqlite-opfs' | 'sqlite-memory-idb' | 'indexeddb-fallback';
  pendingOutboxCount: number;
  lastAcceptedSeqNo: number;
  lastVerifiedSeqWatermark: number;
  lastVerifiedBackupAt: string | null;
  lastVerifiedProvider: 'google-drive' | null;
  archiveDueAt: string | null;
  msUntilArchival: number | null;
  drivePersistenceIdleMinutes?: number;
  archivalStatus: 'idle' | 'archiving' | 'verifying' | 'error' | 'auth_expired';
  archivalError: string | null;
  postgresAvailable: boolean;
  sseConnected: boolean;
  openConflicts: SyncConflictUiRecord[];
  restoreError?: string | null;
  pendingMemoryDraftsCount?: number;
  driveConnectionStatus?: string | null;
  driveSyncStatus?: 'idle' | 'pending' | 'syncing' | 'synced' | 'failed' | 'needs_reconnect' | null;
  pendingDriveOpsCount?: number;
  failedDriveOpsCount?: number;
  lastVerifiedDriveSeq?: number;
  driveReconnectRequired?: boolean;
  driveNextRetryAt?: string | null;
  driveLastError?: string | null;
  parquetCodec?: string | null;
}

export type WorkspacePlanId =
  | 'unactivated'
  | 'starter'
  | 'team'
  | 'growth'
  | 'enterprise'
  | 'custom';

export type WorkspaceLicenseStatus =
  | 'unactivated'
  | 'active'
  | 'expired'
  | 'suspended'
  | 'refunded';

export type WorkspaceTeamSizeBand = 'just-me' | '2-5' | '6-15' | '15+';

export interface CompanyLicense {
  id: string;
  companyId: string;
  companyName: string;
  ownerEmail: string;
  licenseKey?: string;
  plan: 'free' | 'pro' | 'starter' | 'team' | 'growth' | 'enterprise' | 'custom';
  status: 'active' | 'suspended';
  seatsLimit: number;
  notes: string;
  redeemedByWorkspaceId?: string;
  redeemedAt?: Date | null;
  durationDays?: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface TenantRegistryRecord {
  id: string;
  companyId: string;
  companyName: string;
  ownerUid: string;
  ownerEmail: string;
  ownerName: string;
  storageProvider: StorageProviderId;
  status: 'active' | 'suspended';
  userCount: number;
  lastActiveAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface SystemAnnouncement {
  id: string;
  title: string;
  message: string;
  severity: 'info' | 'warning';
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type NavSection =
  | 'dashboard'
  | 'veylo-ai'
  | 'pipeline'
  | 'contacts'
  | 'companies'
  | 'activities'
  | 'quotes'
  | 'outreach'
  | 'campaigns'
  | 'scheduler'
  | 'files'
  | 'history'
  | 'team-overview'
  | 'team-members'
  | 'team-roles'
  | 'team-collaboration'
  | 'team-performance'
  | 'billing'
  | 'feedback'
  | 'settings';

export const CURRENCIES: CurrencyCode[] = [
  'USD',
  'EUR',
  'GBP',
  'INR',
  'JPY',
  'KWD',
  'AED',
  'SAR',
  'SGD',
  'AUD',
  'CAD',
  'CHF',
  'CNY',
];
export const COMPANY_SIZES: CompanySize[] = ['1-10', '11-50', '51-200', '201-500', '500+'];
export const ACCOUNT_TYPES: AccountType[] = ['Prospect', 'Customer', 'Partner', 'Former'];
export const LIFECYCLE_STAGES: LifecycleStage[] = [
  'Subscriber',
  'Lead',
  'MQL',
  'SQL',
  'Opportunity',
  'Customer',
];
export const LEAD_STATUSES: LeadStatus[] = [
  'New',
  'Attempted',
  'Connected',
  'Qualified',
  'Unqualified',
];
export const LEAD_SOURCES: LeadSource[] = [
  'Inbound Form',
  'Referral',
  'Outbound',
  'Organic Search',
  'Social',
  'Partner',
  'Event',
];

export const DEFAULT_PIPELINE_STAGES: PipelineStageConfig[] = [
  { id: 'stg_discovery', stage: 'Discovery', defaultProbability: 15, kind: 'open' },
  { id: 'stg_qualified', stage: 'Qualified', defaultProbability: 35, kind: 'open' },
  { id: 'stg_proposal', stage: 'Proposal', defaultProbability: 60, kind: 'open' },
  { id: 'stg_negotiation', stage: 'Negotiation', defaultProbability: 80, kind: 'open' },
  { id: 'stg_won', stage: 'Closed Won', defaultProbability: 100, kind: 'won' },
  { id: 'stg_lost', stage: 'Closed Lost', defaultProbability: 0, kind: 'lost' },
];

export const DEFAULT_ONBOARDING_STAGES: PipelineStageConfig[] = [
  { id: 'onb_kickoff', stage: 'Kickoff Scheduled', defaultProbability: 40, kind: 'open' },
  { id: 'onb_setup', stage: 'Workspace Setup', defaultProbability: 70, kind: 'open' },
  { id: 'onb_training', stage: 'Team Training', defaultProbability: 90, kind: 'open' },
  { id: 'onb_live', stage: 'Live & Active', defaultProbability: 100, kind: 'won' },
  { id: 'onb_paused', stage: 'On Hold', defaultProbability: 0, kind: 'lost' },
];

export const DEFAULT_PIPELINES: PipelineDefinition[] = [
  {
    id: 'pipe_sales',
    name: 'New Sales',
    stages: DEFAULT_PIPELINE_STAGES,
  },
  {
    id: 'pipe_onboarding',
    name: 'Client Onboarding',
    stages: DEFAULT_ONBOARDING_STAGES,
  },
];

export const DEFAULT_CUSTOM_FIELDS: CustomFieldDefinition[] = [
  {
    id: 'cf_contract_term',
    entity: 'deal',
    label: 'Billing Cycle',
    type: 'select',
    options: ['Monthly', 'Quarterly', 'Annual'],
  },
  {
    id: 'cf_budget_tier',
    entity: 'contact',
    label: 'Preferred Contact Channel',
    type: 'select',
    options: ['Email', 'Phone', 'WhatsApp', 'SMS'],
  },
];

export const DEFAULT_SERVICE_CATALOG: ServiceCatalogItem[] = [
  { id: 'cat_1', description: 'Discovery & Strategy Workshop', unitPrice: 1200, defaultTaxRate: 0, sku: 'STRAT-01' },
  { id: 'cat_2', description: 'Custom Website Design & Launch', unitPrice: 3500, defaultTaxRate: 0, sku: 'WEB-01' },
  { id: 'cat_3', description: 'Monthly SEO & Growth Retainer', unitPrice: 950, defaultTaxRate: 0, sku: 'RET-01' },
  { id: 'cat_4', description: 'Priority Support & Maintenance', unitPrice: 350, defaultTaxRate: 0, sku: 'SUP-01' },
];

export const DEAL_STAGES = DEFAULT_PIPELINE_STAGES;

export const PRIORITIES: PriorityLevel[] = ['Low', 'Medium', 'High'];
export const ACTIVITY_TYPES: ActivityType[] = [
  'Task',
  'Call',
  'Email',
  'Meeting',
  'Note',
  'WhatsApp',
  'SMS',
];
export const CAMPAIGN_KINDS: CampaignKind[] = [
  'Email Template',
  'WhatsApp Template',
  'SMS Template',
  'Sequence',
  'Lead Form',
];
export const CAMPAIGN_STATUSES: CampaignStatus[] = ['Draft', 'Active', 'Paused'];
export const QUOTE_STATUSES: QuoteStatus[] = ['Draft', 'Sent', 'Accepted', 'Paid', 'Overdue'];
export const TEAM_ROLES: TeamRole[] = ['Owner', 'Manager', 'Sales Rep'];

export const FIELD_LIMITS = {
  workspaceName: 120,
  industry: 80,
  ownerName: 120,
  companyName: 160,
  domain: 160,
  phone: 40,
  cityCountry: 80,
  firstName: 80,
  lastName: 80,
  email: 200,
  jobTitle: 120,
  title: 160,
  subject: 180,
  campaignSubject: 200,
  notes: 2000,
  activityBody: 3000,
  campaignBody: 4000,
  outcome: 160,
  lostReason: 240,
  tag: 40,
  maxTags: 10,
} as const;

export interface Workspace {
  id: string;
  ownerId: string;
  ownerEmail: string;
  ownerName: string;
  name: string;
  industry: string;
  currency: CurrencyCode;
  baseCurrency?: CurrencyCode;
  monthlyGoal: number;
  interfaceMode: InterfaceMode;
  customStages: PipelineStageConfig[];
  pipelines: PipelineDefinition[];
  customFields: CustomFieldDefinition[];
  serviceCatalog?: ServiceCatalogItem[];
  savedViews?: SavedCustomView[];
  fileLinks?: CrmFileLink[];
  dashboardLayout: DashboardWidgetId[];
  seeded: boolean;
  ownerUid?: string;
  companyId?: string;
  defaultCountryCode?: string;
  onboardingCompleted?: boolean;
  onboardingSetupCompleted?: boolean;
  teamSizeBand?: WorkspaceTeamSizeBand;
  storageProvider?: StorageProviderId;
  storageConnected?: boolean;
  staffVisibilityMode?: 'all' | 'assigned';
  suspended?: boolean;
  plan?: WorkspacePlanId;
  licenseStatus?: WorkspaceLicenseStatus;
  baseSeats?: number;
  extraSeats?: number;
  licenseExpiresAt?: Date | null;
  licenseGraceEndsAt?: Date | null;
  activeEntitlementId?: string | null;
  activatedAt?: Date | null;
  lastPaymentId?: string;
  dodoSubscriptionId?: string;
  activatedLicenseKey?: string;
  aiEnabled?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type HandoverSagaStage =
  | 'access_suspended'
  | 'crm_verified'
  | 'ai_transferred'
  | 'completed';

export interface WorkspaceMember {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  workspaceId: string;
  companyId: string;
  role: 'company_admin' | 'company_staff';
  status: 'active' | 'suspended' | 'revoked';
  seatAccessState?: 'active' | 'seat_locked';
  aiAccessEnabled?: boolean;
  handoverPending?: boolean;
  handoverOperationId?: string | null;
  handoverStage?: HandoverSagaStage | null;
  handoverCrmVerified?: boolean;
  handoverAiStatus?: 'pending' | 'transferred' | 'not_applicable' | null;
  handoverAiTransferredCredits?: number;
  handoverReason?: string | null;
  handoverSuspendedAt?: string | Date | null;
  handoverSuspendedByUid?: string | null;
  handoverReplacementUid?: string | null;
  handoverCompletedAt?: string | Date | null;
  handoverCompletedByUid?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface StaffInvite {
  id: string;
  code: string;
  email: string;
  companyId: string;
  systemRole: 'company_staff';
  status: 'pending' | 'accepted' | 'revoked';
  invitedByUid: string;
  invitedByEmail: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
  emailDeliveryStatus?: InviteEmailDeliveryStatus;
  emailDeliverySenderId?: string | null;
  emailDeliverySenderEmail?: string | null;
  emailDeliveryRecipientEmail?: string | null;
  emailDeliveryAttemptedAt?: Date | string | null;
  emailDeliverySentAt?: Date | string | null;
  emailDeliveryError?: string | null;
  emailDeliveryMessageId?: string | null;
}

export interface PlatformAdminInvite {
  id: string;
  code: string;
  email: string;
  role: 'admin_staff';
  status: 'pending' | 'accepted' | 'revoked';
  invitedByUid: string;
  invitedByEmail: string;
  acceptedByUid?: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface PlatformAdminMember {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  role: 'admin_staff';
  status: 'active' | 'suspended';
  inviteCode: string;
  invitedByUid: string;
  invitedByEmail: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface PaymentRecord {
  id: string;
  workspaceId: string;
  companyId: string;
  paymentId: string;
  entitlementId?: string;
  kind: 'plan' | 'extra_seats' | 'license' | 'refund' | 'admin_grant' | 'override';
  tier: string;
  planName: string;
  billingCategory?: 'monthly' | 'multi_year';
  amountCents: number;
  currency: string;
  extraSeatsGranted: number;
  daysGranted?: number;
  grantedByEmail?: string;
  overriddenByEntitlementId?: string;
  reason?: string;
  status: 'succeeded' | 'refunded' | 'failed' | 'granted' | 'overridden';
  refundedAt?: Date | null;
  createdAt: Date;
}

export type EntitlementKind = 'pass' | 'extra_seats' | 'admin_grant';
export type EntitlementBillingCategory = 'monthly' | 'multi_year';
export type EntitlementStatus =
  | 'active'
  | 'scheduled'
  | 'expired'
  | 'refunded'
  | 'overridden'
  | 'cancelled';

export interface WorkspaceEntitlement {
  id: string;
  entitlementId: string;
  paymentId: string;
  kind: EntitlementKind;
  planKey: WorkspacePlanId;
  planName?: string;
  billingCategory: EntitlementBillingCategory;
  seats: number;
  durationDays: number;
  startsAt: Date;
  expiresAt: Date | null;
  graceEndsAt: Date | null;
  status: EntitlementStatus;
  linkedPassEntitlementId?: string | null;
  overriddenAt?: Date | null;
  overriddenByEntitlementId?: string | null;
  refundSuperseded?: boolean;
  refundSupersededAt?: Date | null;
  refundedAt?: Date | null;
  refundId?: string | null;
  amountCents?: number;
  grantedByEmail?: string | null;
  reason?: string | null;
  createdAt: Date;
  updatedAt?: Date;
}

export type FeedbackStatus = 'under_review' | 'verified_gifted' | 'closed';

export interface FeedbackReport {
  id: string;
  workspaceId: string;
  workspaceName: string;
  userId: string;
  userEmail: string;
  userName: string;
  module: string;
  description: string;
  screenshotUrl?: string | null;
  status: FeedbackStatus;
  adminReply?: string | null;
  unreadByAdmin?: boolean;
  rewardDays?: number;
  rewardGrantedAt?: string | null;
  rewardGrantedByEmail?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type RecordCollaboratorPermission = 'view' | 'edit';

export interface RecordCollaborator {
  uid: string;
  email: string;
  displayName: string;
  permission?: RecordCollaboratorPermission;
  grantedByUid?: string;
  grantedAt: string;
}

export interface OwnershipHistoryEntry {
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
}

export interface Company {
  id: string;
  ownerId: string;
  ownerName: string;
  originalOwnerId?: string;
  sourceWorkspaceId?: string;
  ownershipHistory?: OwnershipHistoryEntry[];
  sharedWithUids?: string[];
  collaborators?: RecordCollaborator[];
  name: string;
  domain: string;
  industry: string;
  size: CompanySize;
  annualRevenue: number;
  phone: string;
  city: string;
  country: string;
  accountType: AccountType;
  notes: string;
  customValues: Record<string, string>;
  deletedAt?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type LeadScoreClassification =
  | 'Hot'
  | 'Warm'
  | 'Moderate'
  | 'Cold'
  | 'Not enough data'
  | 'Legacy Manual';

export type LeadScoreMode = 'calculated' | 'legacy_manual' | 'insufficient_data';

export interface LeadScoreCategoryBreakdown {
  score: number;
  max: number;
  summary: string;
}

export interface LeadScoreBreakdown {
  version: number;
  mode: LeadScoreMode;
  totalScore: number;
  classification: LeadScoreClassification;
  categories: {
    contactCompleteness: LeadScoreCategoryBreakdown;
    engagement: LeadScoreCategoryBreakdown;
    salesQualification: LeadScoreCategoryBreakdown;
    dealProgression: LeadScoreCategoryBreakdown;
    activityFreshness: LeadScoreCategoryBreakdown;
  };
  positiveFactors: string[];
  missingInfo: string[];
  negativeFactors: string[];
  evaluatedAtIso: string;
  legacyManualScore?: number;
}

export interface Contact {
  id: string;
  ownerId: string;
  ownerName: string;
  originalOwnerId?: string;
  sourceWorkspaceId?: string;
  ownershipHistory?: OwnershipHistoryEntry[];
  sharedWithUids?: string[];
  collaborators?: RecordCollaborator[];
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  jobTitle: string;
  companyId: string;
  companyName: string;
  lifecycleStage: LifecycleStage;
  leadStatus: LeadStatus;
  leadScore: number;
  leadScoreBreakdown?: LeadScoreBreakdown;
  source: LeadSource;
  tags: string[];
  notes: string;
  lastContactedAt: string;
  customValues: Record<string, string>;
  emailOptOut?: boolean;
  emailOptOutUpdatedAt?: string;
  deletedAt?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface DealOutcomeEvent {
  id: string;
  action: 'closed' | 'reopened';
  outcome: DealStatus;
  stage: DealStage;
  previousOpenStage?: string;
  actorUid: string;
  actorName: string;
  timestamp: string;
  note?: string;
  clientEventId?: string;
}

export interface Deal {
  id: string;
  ownerId: string;
  ownerName: string;
  originalOwnerId?: string;
  sourceWorkspaceId?: string;
  ownershipHistory?: OwnershipHistoryEntry[];
  sharedWithUids?: string[];
  collaborators?: RecordCollaborator[];
  pipelineId: string;
  title: string;
  companyId: string;
  companyName: string;
  contactId: string;
  contactName: string;
  value: number;
  currencyCode?: CurrencyCode;
  exchangeRateSnapshot?: ExchangeRateSnapshot;
  stage: DealStage;
  probability: number;
  status: DealStatus;
  priority: PriorityLevel;
  expectedCloseDate: string;
  source: LeadSource;
  lostReason: string;
  notes: string;
  customValues: Record<string, string>;
  lastOpenStage?: string;
  closedAt?: string;
  closedByUid?: string;
  closedByName?: string;
  reopenedAt?: string;
  reopenedByUid?: string;
  reopenedByName?: string;
  outcomeHistory?: DealOutcomeEvent[];
  pendingReopenEventId?: string;
  deletedAt?: string | null;
  isHistorical?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface Activity {
  id: string;
  ownerId: string;
  ownerName: string;
  type: ActivityType;
  subject: string;
  body: string;
  notes?: string;
  status: ActivityStatus;
  priority: PriorityLevel;
  dueDate: string;
  meetingTime?: string;
  meetingLink?: string;
  clientRequestId?: string;
  outcome: string;
  contactId: string;
  contactName: string;
  companyId: string;
  companyName: string;
  dealId: string;
  dealTitle: string;
  deletedAt?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface OutreachCampaignRecipientResult {
  contactId: string;
  contactName?: string;
  email: string;
  status: 'sent' | 'failed' | 'delivery_unknown' | 'cancelled' | 'skipped' | 'rendered_only';
  attemptId?: string;
  messageId?: string;
  error?: string;
  deliveredAt?: string;
  sentAt?: string;
}

export interface OutreachCampaignRunRecord {
  id: string;
  sourceJobId?: string;
  campaignId: string;
  campaignName: string;
  channel: 'Email' | 'WhatsApp' | 'SMS';
  subjectTemplate?: string;
  bodyTemplate?: string;
  senderAccountId?: string;
  senderEmail?: string;
  runAt?: string;
  executedAt: string;
  totalRecipients: number;
  sentCount: number;
  failedCount: number;
  unknownCount?: number;
  skippedCount: number;
  recipientResults: OutreachCampaignRecipientResult[];
}

export interface Campaign {
  id: string;
  ownerId: string;
  ownerName: string;
  kind: CampaignKind;
  name: string;
  subject: string;
  body: string;
  status: CampaignStatus;
  sentCount: number;
  replyCount: number;
  conversionCount: number;
  mappedCustomFieldIds: string[];
  formConfig?: LeadFormConfig;
  outreachHistory?: OutreachCampaignRunRecord[];
  createdAt: Date;
  updatedAt: Date;
}

export interface QuoteLineItem {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;
}

export interface QuoteApprovalEvent {
  id: string;
  action: 'accepted' | 'rejected' | 'revoked' | 'superseded';
  signerName?: string;
  signerEmail?: string;
  rejectionReason?: string;
  timestamp: string;
  clientIpHash?: string;
  ipHash?: string;
  userAgent?: string;
  snapshotSha256?: string;
  consentNotice?: string;
  notes?: string;
  documentConsentNotice?: string;
}

export interface QuotePublicShareLink {
  token: string;
  version: number;
  shareUrl: string;
  expiresAt: string;
  createdAt: string;
  revokedAt?: string | null;
  supersededByToken?: string | null;
  status: 'active' | 'accepted' | 'rejected' | 'revoked' | 'superseded' | 'expired';
  lastApprovalEvent?: QuoteApprovalEvent | null;
  byosSyncStatus?: 'synced' | 'pending_byos_sync';
}

export interface Quote {
  id: string;
  ownerId: string;
  ownerName: string;
  number: string;
  kind: QuoteKind;
  title: string;
  dealId: string;
  dealTitle: string;
  companyId: string;
  companyName: string;
  contactId: string;
  contactName: string;
  status: QuoteStatus;
  issueDate: string;
  dueDate: string;
  taxRate: number;
  discount: number;
  items: QuoteLineItem[];
  total: number;
  currencyCode?: CurrencyCode;
  exchangeRateSnapshot?: ExchangeRateSnapshot;
  notes: string;
  version?: number;
  publicShare?: QuotePublicShareLink;
  approvalAudit?: QuoteApprovalEvent[];
  deletedAt?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AutomationRule {
  id: string;
  ownerId: string;
  name: string;
  enabled: boolean;
  trigger: AutomationTrigger;
  triggerValue: string;
  actionType: AutomationActionType;
  actionParam: string;
  runCount: number;
  lastRunAt?: Date | string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type SchedulerBookingStatus = 'confirmed' | 'rescheduled' | 'cancelled';
export type SchedulerMeetStatus = 'verified' | 'pending' | 'disabled' | 'failed';
export type SchedulerCrmSyncState = 'verified_byos' | 'pending_spool' | 'failed';
export type SchedulerEmailStatus = 'sent' | 'skipped_no_sender' | 'failed';

export interface SchedulerBookingRecord {
  id: string;
  workspaceId: string;
  bookingLinkId: string;
  bookingLinkTitle: string;
  hostUid: string;
  hostName: string;
  hostEmail: string;
  calendarId: string;
  googleEventId: string;
  googleEventHtmlLink?: string | null;
  meetUri?: string | null;
  meetStatus: SchedulerMeetStatus;
  conferenceRequestId?: string | null;
  startIso: string;
  endIso: string;
  timezone: string;
  guestName: string;
  guestEmail: string;
  guestCompany?: string;
  guestPhone?: string;
  guestNotes?: string;
  guestCustomValues?: Record<string, string>;
  status: SchedulerBookingStatus;
  emailStatus: SchedulerEmailStatus;
  emailError?: string | null;
  crmSyncState: SchedulerCrmSyncState;
  crmSyncError?: string | null;
  linkedContactId?: string | null;
  linkedActivityId?: string | null;
  linkedDealId?: string | null;
  manageTokenHash?: string;
  rescheduledFromStartIso?: string | null;
  cancelledAtIso?: string | null;
  cancellationReason?: string | null;
  createdAtIso: string;
  updatedAtIso: string;
}

export interface GoogleCalendarConnectionStatus {
  connected: boolean;
  status: 'connected' | 'revoked' | 'error' | 'disconnected';
  email: string | null;
  selectedCalendarId: string | null;
  selectedCalendarSummary: string | null;
  grantedScopes: string[];
  updatedAtIso: string | null;
  lastError?: string | null;
}

export interface BookingLink {
  id: string;
  ownerId: string;
  slug: string;
  title: string;
  description?: string;
  durationMinutes: number;
  locationOrUrl: string;
  provider?: BookingProvider;
  externalUrl?: string;
  mode?: 'native_google' | 'external';
  publicToken?: string;
  timezone?: string;
  bufferBeforeMinutes?: number;
  bufferAfterMinutes?: number;
  minNoticeMinutes?: number;
  bookingWindowDays?: number;
  enableMeet?: boolean;
  createLeadDeal?: boolean;
  hostUid?: string;
  hostEmail?: string;
  calendarId?: string;
  ownerName?: string;
  availableDays: string[];
  startHour: number;
  endHour: number;
  active: boolean;
  bookingsCount: number;
  customFieldIds: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface TeamMember {
  id: string;
  ownerId: string;
  name: string;
  email: string;
  role: TeamRole;
  systemRole?: 'company_admin' | 'company_staff';
  companyId?: string;
  monthlyQuota: number;
  active: boolean;
  expiresAt?: Date | null;
  revokedAt?: Date | null;
  seatAccessState?: 'active' | 'seat_locked';
  createdAt: Date;
  updatedAt: Date;
}

export type AuditLogAction =
  | 'USER_SIGNED_UP'
  | 'USER_LOGGED_IN'
  | 'WORKSPACE_CREATED'
  | 'DEAL_DELETED'
  | 'CONTACT_DELETED'
  | 'COMPANY_DELETED'
  | 'ACTIVITY_DELETED'
  | 'QUOTE_DELETED'
  | 'RECORD_RESTORED'
  | 'RECORD_PURGED'
  | 'CONTACTS_EXPORTED'
  | 'BACKUP_EXPORTED'
  | 'BACKUP_RESTORED'
  | 'BULK_CONTACTS_IMPORTED'
  | 'BULK_COMPANIES_IMPORTED'
  | 'CONTACTS_MERGED'
  | 'PLAN_REFUNDED'
  | 'TEAM_MEMBER_INVITED'
  | 'TEAM_MEMBER_REVOKED'
  | 'TEAM_MEMBER_REMOVED'
  | 'PASS_ACTIVATED'
  | 'PASS_OVERRIDDEN'
  | 'PASS_EXPIRED'
  | 'BYOS_UPDATED'
  | 'BYOK_UPDATED'
  | 'SETTINGS_UPDATED'
  | 'MASTER_PLAN_GRANTED'
  | 'MASTER_PLAN_EXTENDED'
  | 'MASTER_PLAN_SUSPENDED'
  | 'MASTER_ACCOUNT_SUSPENDED'
  | 'MASTER_ACCOUNT_REACTIVATED'
  | 'OWNERSHIP_TRANSFERRED'
  | 'MEMBER_EMERGENCY_SUSPENDED'
  | 'DEPARTURE_HANDOVER_COMPLETED'
  | 'FILE_ATTACHED'
  | 'FILE_DELETED';

export type AuditLogEntityType =
  | 'account'
  | 'deal'
  | 'contact'
  | 'company'
  | 'activity'
  | 'quote'
  | 'workspace'
  | 'backup'
  | 'team'
  | 'billing'
  | 'settings'
  | 'file';

export interface AuditLogEntry {
  id: string;
  ownerId: string;
  actorEmail: string;
  actorName: string;
  action: AuditLogAction;
  entityType: AuditLogEntityType;
  entityId: string;
  entityName: string;
  metadata: Record<string, string | number | boolean>;
  createdAt: Date;
}

export interface TeamSettingsDoc {
  roundRobinEnabled: boolean;
  requireSharePreviewBeforeAccept: boolean;
  notifyOnInvite: boolean;
  notifyOnShare: boolean;
  notifyOnTransfer: boolean;
  attributionRule: 'Closed-Won Deal Value';
  allowMemberShares?: boolean;
  allowMemberTransfers?: boolean;
  updatedAt: string;
}

export interface TeamNotificationItem {
  id: string;
  kind: 'invite' | 'share' | 'assignment' | 'transfer' | 'role' | 'system';
  title: string;
  message: string;
  read: boolean;
  createdAt: string;
  updatedAt?: string;
  ownerUid?: string;
  recipientUid?: string;
  entityId?: string;
}

export interface TeamActivityItem {
  id: string;
  actorUid: string;
  actorName: string;
  actorEmail: string;
  action: string;
  summary: string;
  entityType?: string;
  entityId?: string;
  createdAt: string;
}

export interface PendingLegacyMigrationState {
  detected: boolean;
  legacyFileName: string;
  sourcePath: string;
  recordCounts: {
    companies: number;
    contacts: number;
    deals: number;
    activities: number;
    quotes: number;
    campaigns: number;
  };
  workspaceIdMatch: boolean;
  status: 'prompt' | 'migrating' | 'completed' | 'dismissed';
  checkpointCollection?: string;
  error?: string;
}

export interface WorkspaceBackupSnapshot {
  schemaVersion: 1 | 2;
  exportedAt: string;
  workspace: {
    id?: string;
    name: string;
    industry: string;
    currency: CurrencyCode;
    baseCurrency?: CurrencyCode;
    monthlyGoal: number;
    interfaceMode: InterfaceMode;
    customStages: PipelineStageConfig[];
    pipelines: PipelineDefinition[];
    customFields: CustomFieldDefinition[];
    serviceCatalog?: ServiceCatalogItem[];
    savedViews?: SavedCustomView[];
    fileLinks?: CrmFileLink[];
    dashboardLayout: DashboardWidgetId[];
    defaultCountryCode?: string;
    onboardingCompleted?: boolean;
    storageProvider?: StorageProviderId;
    storageConnected?: boolean;
    staffVisibilityMode?: 'all' | 'assigned';
    aiEnabled?: boolean;
  };
  companies: Array<
    Omit<Company, 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'> & {
      ownerId?: string;
      ownerName?: string;
      createdAt?: string | Date;
      updatedAt?: string | Date;
    }
  >;
  contacts: Array<
    Omit<Contact, 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'> & {
      ownerId?: string;
      ownerName?: string;
      createdAt?: string | Date;
      updatedAt?: string | Date;
    }
  >;
  deals: Array<
    Omit<Deal, 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'> & {
      ownerId?: string;
      ownerName?: string;
      createdAt?: string | Date;
      updatedAt?: string | Date;
    }
  >;
  activities: Array<
    Omit<Activity, 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'> & {
      ownerId?: string;
      ownerName?: string;
      createdAt?: string | Date;
      updatedAt?: string | Date;
    }
  >;
  campaigns: Array<
    Omit<Campaign, 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'> & {
      ownerId?: string;
      ownerName?: string;
      createdAt?: string | Date;
      updatedAt?: string | Date;
    }
  >;
  quotes: Array<
    Omit<Quote, 'ownerId' | 'ownerName' | 'createdAt' | 'updatedAt'> & {
      ownerId?: string;
      ownerName?: string;
      createdAt?: string | Date;
      updatedAt?: string | Date;
    }
  >;
  automations: Array<
    Omit<AutomationRule, 'ownerId' | 'createdAt' | 'updatedAt'> & {
      ownerId?: string;
      createdAt?: string | Date;
      updatedAt?: string | Date;
    }
  >;
  bookingLinks: Array<
    Omit<BookingLink, 'ownerId' | 'createdAt' | 'updatedAt'> & {
      ownerId?: string;
      createdAt?: string | Date;
      updatedAt?: string | Date;
    }
  >;
  teamMembers: Array<
    Omit<TeamMember, 'ownerId' | 'createdAt' | 'updatedAt'> & {
      ownerId?: string;
      createdAt?: string | Date;
      updatedAt?: string | Date;
    }
  >;
  outboundWebhooks?: Array<
    Omit<OutboundWebhookConfig, 'ownerId' | 'createdAt' | 'updatedAt'> & {
      ownerId?: string;
      createdAt?: string | Date;
      updatedAt?: string | Date;
    }
  >;
  auditLogs?: AuditLogEntry[];
  crmHistory?: Array<{
    id: string;
    eventKey: string;
    entityKind: 'contact' | 'company' | 'deal' | 'activity' | 'quote' | 'team';
    entityId: string;
    entityLabel: string;
    action: string;
    actorUid?: string;
    actorName?: string;
    timestampIso: string | null;
    details?: string;
    stage?: string;
    outcome?: 'Won' | 'Lost' | 'Open';
    currencyCode?: string;
    value?: number;
  }>;
  teamSettings?: TeamSettingsDoc;
  teamNotifications?: TeamNotificationItem[];
  teamActivity?: TeamActivityItem[];
}

export type SyncQueueOpStatus = 'pending' | 'syncing' | 'failed';

export interface SyncQueueOperation {
  id: string;
  workspaceKey: string;
  entityType:
    | 'company'
    | 'contact'
    | 'deal'
    | 'activity'
    | 'campaign'
    | 'quote'
    | 'automation'
    | 'bookingLink'
    | 'teamMember'
    | 'teamSettings'
    | 'teamActivity'
    | 'teamNotifications'
    | 'crmHistory'
    | 'customRoles'
    | 'outboundWebhooks'
    | 'auditLog'
    | 'workspace'
    | 'trash'
    | 'snapshot';
  operation: 'create' | 'update' | 'delete' | 'restore' | 'purge' | 'sync';
  recordId?: string;
  payload?: Record<string, unknown>;
  createdAt: string;
  sequence?: number;
  retryCount: number;
  status: SyncQueueOpStatus;
  lastError?: string;
  nextAttemptAt?: string;
}

export interface ConflictCopyRecord {
  id: string;
  workspaceKey: string;
  source: 'local' | 'remote';
  reason: string;
  savedAt: string;
  localUpdatedAt?: string;
  remoteUpdatedAt?: string;
  snapshot: WorkspaceBackupSnapshot;
}

export interface StorageQuotaStatus {
  exceeded: boolean;
  message?: string;
  occurredAt?: string;
  usageBytes?: number;
  quotaBytes?: number;
  usageRatio?: number;
  reason?: 'quota' | 'restricted' | 'corrupted';
}

export type ByosMigrationPhase =
  | 'pending'
  | 'validating'
  | 'uploading'
  | 'partially-completed'
  | 'conflict'
  | 'failed'
  | 'completed';

export interface ByosMigrationBatchCheckpoint {
  batchKey: string;
  collection:
    | 'workspace'
    | 'companies'
    | 'contacts'
    | 'deals'
    | 'activities'
    | 'campaigns'
    | 'quotes'
    | 'automations'
    | 'bookingLinks'
    | 'teamMembers';
  recordCount: number;
  status: 'pending' | 'confirmed' | 'failed';
  attempts: number;
  confirmedAt?: string;
  lastError?: string;
}

export interface ByosMigrationState {
  migrationId?: string;
  workspaceKey: string;
  providerId: StorageProviderId;
  status?: ByosMigrationPhase;
  phase?: ByosMigrationPhase;
  totalRecords?: number;
  completedRecords?: number;
  lastConfirmedBatchIndex?: number;
  totalBatches: number;
  completedBatches?: number;
  confirmedBatchKeys?: string[];
  batches?: ByosMigrationBatchCheckpoint[];
  snapshotHash?: string;
  conflictCount?: number;
  verifiedRemoteReadback?: boolean;
  completedAt?: string;
  lockOwnerId?: string | null;
  lockExpiresAt?: string | null;
  lastError?: string | null;
  conflictCopyId?: string | null;
  verifiedAt?: string | null;
  startedAt: string;
  updatedAt: string;
}

export type CustomRolePermissionKey =
  // Group 1 — CRM Operations (4)
  | 'create_leads'
  | 'create_contacts'
  | 'create_companies'
  | 'manage_deals'
  // Group 2 — Team Collaboration (3)
  | 'share_records'
  | 'accept_assignments'
  | 'transfer_records'
  // Group 3 — Sales Management (2)
  | 'assign_leads'
  | 'manage_sales_pipeline'
  // Group 4 — Analytics (3)
  | 'view_team_performance'
  | 'view_company_revenue'
  | 'export_reports'
  // Group 5 — Team Administration (3)
  | 'invite_team_members'
  | 'suspend_team_members'
  | 'manage_custom_roles';

export type CustomRolePermissionGroupId =
  | 'crm_operations'
  | 'team_collaboration'
  | 'sales_management'
  | 'analytics'
  | 'team_administration';

export interface CustomRolePermissionDefinition {
  key: CustomRolePermissionKey;
  label: string;
  description: string;
}

export interface CustomRolePermissionGroup {
  id: CustomRolePermissionGroupId;
  title: string;
  permissions: readonly CustomRolePermissionDefinition[];
}

export const CUSTOM_ROLE_PERMISSION_GROUPS: readonly CustomRolePermissionGroup[] = [
  {
    id: 'crm_operations',
    title: 'CRM Operations',
    permissions: [
      {
        key: 'create_leads',
        label: 'Create Leads',
        description: 'Add new lead records inside the workspace.',
      },
      {
        key: 'create_contacts',
        label: 'Create Contacts',
        description: 'Create new contact records in the CRM directory.',
      },
      {
        key: 'create_companies',
        label: 'Create Companies',
        description: 'Add new company and account records.',
      },
      {
        key: 'manage_deals',
        label: 'Create and Manage Deals',
        description: 'Create, edit, and progress deals across stages.',
      },
    ],
  },
  {
    id: 'team_collaboration',
    title: 'Team Collaboration',
    permissions: [
      {
        key: 'share_records',
        label: 'Share Records',
        description: 'Share leads, contacts, and deals for collaboration.',
      },
      {
        key: 'accept_assignments',
        label: 'Accept Assignments',
        description: 'Preview, accept, or decline assigned records.',
      },
      {
        key: 'transfer_records',
        label: 'Transfer Record Ownership',
        description: 'Hand off record ownership to another active member.',
      },
    ],
  },
  {
    id: 'sales_management',
    title: 'Sales Management',
    permissions: [
      {
        key: 'assign_leads',
        label: 'Assign and Route Inbound Leads',
        description: 'Assign or route incoming leads to team members.',
      },
      {
        key: 'manage_sales_pipeline',
        label: 'Manage Sales Pipeline',
        description: 'Create, rename, reorder, and configure pipeline stages.',
      },
    ],
  },
  {
    id: 'analytics',
    title: 'Analytics',
    permissions: [
      {
        key: 'view_team_performance',
        label: 'View Team Performance',
        description: 'View team activity, conversion, and deal metrics.',
      },
      {
        key: 'view_company_revenue',
        label: 'View Company Revenue',
        description: 'View workspace-wide revenue totals and forecasts.',
      },
      {
        key: 'export_reports',
        label: 'Export CRM Reports',
        description: 'Download CSV, quote, and invoice PDF exports.',
      },
    ],
  },
  {
    id: 'team_administration',
    title: 'Team Administration',
    permissions: [
      {
        key: 'invite_team_members',
        label: 'Invite Team Members',
        description: 'Send and revoke invitations for available staff seats.',
      },
      {
        key: 'suspend_team_members',
        label: 'Suspend and Reactivate Team Members',
        description: 'Pause or restore access for staff accounts.',
      },
      {
        key: 'manage_custom_roles',
        label: 'Create and Manage Custom Roles',
        description: 'Create, edit, delete, and assign delegated custom roles.',
      },
    ],
  },
] as const;

export const ALLOWED_CUSTOM_ROLE_PERMISSIONS: readonly CustomRolePermissionKey[] = [
  'create_leads',
  'create_contacts',
  'create_companies',
  'manage_deals',
  'share_records',
  'accept_assignments',
  'transfer_records',
  'assign_leads',
  'manage_sales_pipeline',
  'view_team_performance',
  'view_company_revenue',
  'export_reports',
  'invite_team_members',
  'suspend_team_members',
  'manage_custom_roles',
] as const;

const ALLOWED_CUSTOM_ROLE_PERMISSION_SET = new Set<string>(ALLOWED_CUSTOM_ROLE_PERMISSIONS);

export const CUSTOM_ROLE_PERMISSION_LABELS: Record<CustomRolePermissionKey, string> = {
  create_leads: 'Create Leads',
  create_contacts: 'Create Contacts',
  create_companies: 'Create Companies',
  manage_deals: 'Create and Manage Deals',
  share_records: 'Share Records',
  accept_assignments: 'Accept Assignments',
  transfer_records: 'Transfer Record Ownership',
  assign_leads: 'Assign and Route Inbound Leads',
  manage_sales_pipeline: 'Manage Sales Pipeline',
  view_team_performance: 'View Team Performance',
  view_company_revenue: 'View Company Revenue',
  export_reports: 'Export CRM Reports',
  invite_team_members: 'Invite Team Members',
  suspend_team_members: 'Suspend and Reactivate Team Members',
  manage_custom_roles: 'Create and Manage Custom Roles',
};

export const LEGACY_REMOVED_CUSTOM_ROLE_PERMISSIONS: readonly string[] = [
  'view_team_overview',
  'manage_leads',
  'manage_team_members',
  'manage_billing',
  'manage_storage_connectors',
  'manage_workspace_settings',
  'view_audit_logs',
  'transfer_workspace_ownership',
  'delete_workspace',
] as const;

/**
 * Safely migrates persisted custom-role permission arrays to the exact 15-key catalog.
 * Only exact 1-to-1 supported keys are kept; obsolete/removed keys are explicitly
 * stripped without silently widening privileges.
 */
export function normalizeCustomRolePermissions(raw: readonly string[] | undefined): {
  permissions: CustomRolePermissionKey[];
  removedLegacyPermissions: string[];
} {
  const kept = new Set<CustomRolePermissionKey>();
  const removed = new Set<string>();
  for (const item of raw || []) {
    if (typeof item !== 'string') continue;
    if (ALLOWED_CUSTOM_ROLE_PERMISSION_SET.has(item)) {
      kept.add(item as CustomRolePermissionKey);
    } else {
      removed.add(item);
    }
  }
  return {
    permissions: ALLOWED_CUSTOM_ROLE_PERMISSIONS.filter((k) => kept.has(k)),
    removedLegacyPermissions: Array.from(removed),
  };
}

export interface CompanyCustomRole {
  id: string;
  companyId: string;
  name: string;
  description: string;
  permissions: CustomRolePermissionKey[];
  removedLegacyPermissions?: string[];
  createdByUid: string;
  createdAt: string;
  updatedAt: string;
}

export interface TeamMemberDirectoryEntry {
  uid: string;
  email: string;
  displayName: string;
  workspaceId: string;
  companyId: string;
  systemRole: 'company_admin' | 'company_staff';
  customRoleId?: string | null;
  customRoleName?: string | null;
  status: 'active' | 'suspended' | 'revoked';
  handoverPending?: boolean;
  handoverOperationId?: string | null;
  handoverStage?: HandoverSagaStage | null;
  handoverCrmVerified?: boolean;
  handoverAiStatus?: 'pending' | 'transferred' | 'not_applicable' | null;
  handoverAiTransferredCredits?: number;
  handoverReason?: string | null;
  handoverSuspendedAt?: string | null;
  handoverSuspendedByUid?: string | null;
  handoverReplacementUid?: string | null;
  handoverCompletedAt?: string | null;
  handoverCompletedByUid?: string | null;
  joinedAt: string;
  updatedAt: string;
}

export interface TeamInviteEntry {
  id: string;
  code: string;
  email: string;
  workspaceId: string;
  companyId: string;
  systemRole: 'company_staff';
  customRoleId?: string | null;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
  invitedByUid: string;
  invitedByEmail: string;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export type ShareStatus = 'pending' | 'accepted' | 'rejected' | 'revoked' | 'expired';

export interface ScopedShareCoordination {
  id: string;
  workspaceId: string;
  companyId: string;
  entityType: 'contact' | 'deal' | 'company';
  entityId: string;
  entityLabel: string;
  senderUid: string;
  senderEmail: string;
  recipientUid: string;
  recipientEmail: string;
  scope: 'single' | 'selected' | 'all';
  permission?: RecordCollaboratorPermission;
  shareFields: string[];
  previewSummary: string;
  payloadSha256: string;
  status: ShareStatus;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface LeadAssignmentRecord {
  id: string;
  workspaceId: string;
  companyId: string;
  leadId: string;
  leadName: string;
  leadEmail: string;
  source: string;
  mode: 'manual' | 'manager_selected' | 'round_robin';
  assignedToUid: string | null;
  assignedToEmail: string | null;
  assignedByUid: string;
  status: 'unassigned' | 'assigned' | 'acknowledged';
  createdAt: string;
  updatedAt: string;
}

export type OwnershipTransferStatus =
  | 'initiated'
  | 'staged'
  | 'awaiting_destination_ack'
  | 'destination_verified'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'expired';

export interface OwnershipTransferCoordination {
  id: string;
  operationId?: string;
  workspaceId: string;
  companyId: string;
  entityType: 'contact' | 'deal' | 'company';
  entityId: string;
  entityLabel: string;
  originalOwnerUid: string;
  previousOwnerUid: string;
  previousOwnerName?: string;
  newOwnerUid: string;
  newOwnerEmail: string;
  newOwnerName?: string;
  previousOwnerRetainedPermission?: 'view';
  initiatedByUid: string;
  status: OwnershipTransferStatus;
  stagedSha256: string;
  destinationVerifiedSha256?: string | null;
  destinationReadBackVerified?: boolean;
  failureReason?: string | null;
  expiresAt: string;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemberRevenueAttestation {
  uid: string;
  displayName: string;
  email: string;
  workspaceId: string;
  attributionRule: 'Closed-Won Deal Value';
  closedWonValue: number;
  closedWonCount: number;
  openPipelineValue: number;
  openDealsCount: number;
  contactsCount: number;
  activitiesCompletedCount: number;
  updatedAt: string;
}

export interface AuthoritativeSeatBreakdown {
  purchasedSeats: number;
  baseSeats: number;
  extraSeats: number;
  totalAllowedStaff: number;
  activeMembersCount: number;
  reservedPendingInvitesCount: number;
  suspendedMembersCount: number;
  availableSeats: number;
  excessSeatsCount: number;
  isPlanActive: boolean;
}

export interface DrivePullCollectionSummary {
  ownerUid: string;
  collection: string;
  source:
    | 'stage2_parquet_jsonl'
    | 'stage2_shared'
    | 'stage1_archive'
    | 'stage1_archive_collections'
    | 'stage1_partitioned';
  manifestFileId?: string | null;
  checkedCount: number;
  restoredCount: number;
  skippedIdenticalCount: number;
  preservedPostgresCount: number;
  conflictCount: number;
  tombstonesPreservedCount: number;
  error?: string;
}

export interface DrivePullResult {
  ok?: boolean;
  pullId: string;
  workspaceId: string;
  actorUid: string;
  actorRole: 'company_admin' | 'company_staff';
  scope: 'workspace' | 'member_and_shared';
  applyMode: 'preview' | 'apply';
  checkedAt: string;
  upToDate: boolean;
  collectionsChecked: number;
  restoredCount: number;
  skippedIdenticalCount: number;
  preservedPostgresCount: number;
  conflictCount: number;
  tombstonesPreservedCount: number;
  stage1FallbackUsed: boolean;
  collections: DrivePullCollectionSummary[];
  onlyInDrive: Array<{
    module: string;
    recordId: string;
    ownerUid: string;
    driveRevision: number;
  }>;
  onlyInPostgres: Array<{
    module: string;
    recordId: string;
    ownerUid: string;
    pgRevision: number;
  }>;
  newerInDrive: Array<{
    module: string;
    recordId: string;
    ownerUid: string;
    driveRevision: number;
    pgRevision: number;
  }>;
  newerInPostgres: Array<{
    module: string;
    recordId: string;
    ownerUid: string;
    driveRevision: number;
    pgRevision: number;
  }>;
  errors: Array<{
    ownerUid: string;
    collection: string;
    error: string;
  }>;
  missingFiles?: string[];
  checksumFailures?: Array<{
    path: string;
    expected?: string;
    actual?: string;
    reason: string;
  }>;
  folderIdentityErrors?: string[];
  verifiedArchiveExists?: boolean;
  stage1ArchiveId?: string | null;
  stage1CollectionFallbackUsed?: boolean;
  stage1ScheduledForStage2Count?: number;
  stage1VerifiedFilesCount?: number;
  reconnectRequired?: boolean;
  errorCode?: string;
  errorMessage?: string;
}



