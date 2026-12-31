import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Building2,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Copy,
  Database,
  Download,
  Eye,
  EyeOff,
  FileClock,
  FolderOpen,
  GripVertical,
  HardDrive,
  HelpCircle,
  History,
  KeyRound,
  Layers,
  Loader2,
  Lock,
  LogIn,
  Mail,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { CrmActions } from '../hooks/useCrmData';
import { auth } from '../lib/firebase';
import { getAuthRequestHeaders } from '../lib/authHeaders';
import {
  AiStatusResponse,
  fetchAiStatus,
  formatAiTaskBalanceText,
} from '../lib/aiJobClient';
import { VEYLO_AI_BRAND_NAME } from '../lib/aiModels';
import { WorkspaceBillingSummary } from '../lib/billingPlans';
import { AccessibleDialog } from './AccessibleDialog';
import { AiTopUpModal } from './AiTopUpModal';
import { SectionHeader } from './SectionHeader';
import { INDUSTRY_BLUEPRINTS, IndustryBlueprint } from '../lib/blueprints';
import {
  SMTP_PRESETS,
  SmtpSettingsConfig,
  getSmtpRuntimeConfig,
  setSmtpRuntimeConfig,
} from '../lib/emailProviders';
import {
  connectGmailEmailSenderPopup,
  deleteEmailSender,
  listEmailSenders,
  saveSmtpEmailSender,
  setDefaultEmailSender,
  testEmailSender,
} from '../lib/emailSendersClient';
import {
  getGoogleWorkspaceConnectionInfo,
  revokeGoogleWorkspaceAccess,
} from '../lib/googleWorkspaceAuth';
import { isByosProviderConnected } from '../lib/byosFiles';
import {
  OAuthAvailabilityConfig,
  OAuthSetupRequiredError,
  fetchOAuthAvailability,
  launchOAuthPopup,
} from '../lib/oauthPopup';
import {
  GoogleCalendarOption,
  disconnectGoogleCalendar,
  fetchGoogleCalendarStatus,
  fetchGoogleCalendars,
  selectGoogleCalendar,
} from '../lib/schedulerClient';
import {
  UserAccessContext,
  canDeleteWorkspace,
  canManageStorageConnections,
  canManageTeam,
  canViewAuditLogs,
} from '../lib/rbac';
import {
  DRIVE_FOLDER_NAME,
  DRIVE_WORKSPACE_FILE_NAME,
} from '../lib/storageProviders';
import {
  Activity,
  AuditLogEntry,
  ByosConnectionState,
  ByosMigrationState,
  Company,
  ConflictCopyRecord,
  Contact,
  CurrencyCode,
  CustomFieldDefinition,
  CustomFieldEntity,
  CustomFieldType,
  DEFAULT_PIPELINES,
  DEFAULT_PIPELINE_STAGES,
  Deal,
  DrivePullResult,
  EmailProviderId,
  EmailSenderAccountPublic,
  FIELD_LIMITS,
  GoogleCalendarConnectionStatus,
  PipelineDefinition,
  PipelineStageConfig,
  Quote,
  StaffInvite,
  StorageProviderId,
  StorageQuotaStatus,
  SyncStatus,
  TeamMember,
  Workspace,
  WorkspaceBackupSnapshot,
  WorkspaceMember,
  WorkspaceSyncUiState,
} from '../types/crm';
import { CurrencySelector } from './CurrencySelector';
import { downloadWorkspaceBackup, validateWorkspaceBackupSnapshot } from '../utils/backup';
import {
  getCurrencyPlaceholder,
  getCurrencyStep,
  normalizeCurrencyCode,
  roundCurrencyAmount,
} from '../utils/currency';
import { formatCurrency, generateRecordId } from '../utils/formatters';
import { TRASH_RETENTION_DAYS, getDaysRemainingInTrash } from '../utils/trash';

export type SettingsTabId = 'general' | 'byos' | 'byok' | 'security' | 'trash';

type TrashEntityKind = 'contact' | 'company' | 'deal' | 'activity' | 'quote';

interface SettingsViewProps {
  workspace: Workspace | null;
  teamMembers: TeamMember[];
  workspaceMembers?: WorkspaceMember[];
  inviteCodes?: StaffInvite[];
  deals: Deal[];
  trashedRecords?: {
    companies: Company[];
    contacts: Contact[];
    deals: Deal[];
    activities: Activity[];
    quotes: Quote[];
  };
  auditLogs?: AuditLogEntry[];
  actions: CrmActions;
  accessContext?: UserAccessContext;
  syncStatus?: SyncStatus;
  syncUiState?: WorkspaceSyncUiState;
  onRetrySync?: () => Promise<void> | void;
  byosSyncPaused?: boolean;
  byosSyncPausedReason?: string | null;
  retryingByosSync?: boolean;
  pullingFromDrive?: boolean;
  onPullFromGoogleDrive?: CrmActions['pullFromGoogleDrive'];
  conflictCopies?: ConflictCopyRecord[];
  pendingSyncCount?: number;
  hasUnsyncedChanges?: boolean;
  storageQuotaWarning?: StorageQuotaStatus | null;
  byosConnectionState?: ByosConnectionState;
  migrationState?: ByosMigrationState | null;
  onRetryByosSync?: () => Promise<void>;
  activeStorageProvider?: StorageProviderId;
  activeEmailProvider?: EmailProviderId;
  onChangeStorageProvider?: (id: StorageProviderId) => void;
  onConnectStorage?: (id: StorageProviderId, token?: string) => Promise<void>;
  onDisconnectStorage?: (id: StorageProviderId) => Promise<void>;
  onChangeEmailProvider?: (id: EmailProviderId) => void;
  emailSenders?: EmailSenderAccountPublic[];
  onRefreshEmailSenders?: () => Promise<void>;
  onReplayWalkthrough?: () => void;
  onDeleteWorkspace?: (options?: { deleteAuthAccount?: boolean; scope?: 'self' | 'workspace' }) => Promise<void>;
  billingSummary?: WorkspaceBillingSummary;
  activeStaffCount?: number;
  activeTransfersCount?: number;
  isPlanActive?: boolean;
  activeTab?: SettingsTabId;
  onTabChange?: (tab: SettingsTabId) => void;
  onNavigateBilling?: () => void;
  onNavigatePipeline?: () => void;
  onOpenUpgradeModal?: () => void;
  onLoadMoreAuditLogs?: () => void;
  isDemoMode?: boolean;
  onRequireAuth?: (featureName: string) => void;
}

const DEFAULT_SETTINGS_ACCESS: UserAccessContext = {
  uid: null,
  email: null,
  emailVerified: false,
  systemRole: 'company_admin',
  companyId: null,
  isMasterAdmin: false,
  isAdminStaff: false,
  isCompanyAdmin: true,
  isCompanyStaff: false,
};

const SETTINGS_TABS: Array<{
  id: SettingsTabId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'general', label: 'General & Workspace', icon: Building2 },
  { id: 'byos', label: 'BYOS Storage', icon: Cloud },
  { id: 'byok', label: 'Integrations & AI Wallet', icon: Layers },
  { id: 'security', label: 'Security & Audit Log', icon: ShieldCheck },
  { id: 'trash', label: 'Recycle Bin', icon: Trash2 },
];

const LOCKED_ALLOWED_TABS: ReadonlySet<SettingsTabId> = new Set([
  'general',
  'byos',
  'security',
]);

const AUDIT_PAGE_SIZE = 20;

export const SettingsView: React.FC<SettingsViewProps> = ({
  workspace,
  teamMembers: _teamMembers,
  workspaceMembers = [],
  inviteCodes: _inviteCodes = [],
  deals,
  trashedRecords = {
    companies: [],
    contacts: [],
    deals: [],
    activities: [],
    quotes: [],
  },
  auditLogs = [],
  actions,
  accessContext = DEFAULT_SETTINGS_ACCESS,
  syncStatus = 'idle',
  syncUiState,
  onRetrySync,
  byosSyncPaused = false,
  byosSyncPausedReason = null,
  retryingByosSync = false,
  pullingFromDrive = false,
  onPullFromGoogleDrive,
  conflictCopies = [],
  pendingSyncCount = 0,
  hasUnsyncedChanges = false,
  storageQuotaWarning = null,
  byosConnectionState,
  migrationState = null,
  onRetryByosSync,
  activeStorageProvider = 'none',
  activeEmailProvider = 'gmail',
  onChangeStorageProvider,
  onConnectStorage,
  onDisconnectStorage,
  onChangeEmailProvider,
  emailSenders: propEmailSenders,
  onRefreshEmailSenders,
  onReplayWalkthrough,
  onDeleteWorkspace,
  billingSummary,
  activeStaffCount: _activeStaffCount = 0,
  activeTransfersCount = 0,
  isPlanActive,
  activeTab,
  onTabChange,
  onNavigateBilling,
  onNavigatePipeline,
  onOpenUpgradeModal,
  onLoadMoreAuditLogs,
  isDemoMode = false,
  onRequireAuth,
}) => {
  const [internalTab, setInternalTab] = useState<SettingsTabId>('general');
  const rawTab: SettingsTabId = activeTab ?? internalTab;
  const selectTab = (tab: SettingsTabId) => {
    setInternalTab(tab);
    onTabChange?.(tab);
  };

  const [name, setName] = useState(workspace?.name || '');
  const [industry, setIndustry] = useState(workspace?.industry || '');
  const [currency, setCurrency] = useState<CurrencyCode>(
    workspace?.baseCurrency || workspace?.currency || 'USD'
  );
  const [monthlyGoal, setMonthlyGoal] = useState(String(workspace?.monthlyGoal ?? 0));
  const [savingWs, setSavingWs] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  const [applyingBlueprintId, setApplyingBlueprintId] = useState<string | null>(null);
  const [blueprintNotice, setBlueprintNotice] = useState<string | null>(null);

  // Pipeline Stages Drag-and-Drop Architect
  const pipelines: PipelineDefinition[] = workspace?.pipelines || DEFAULT_PIPELINES;
  const [selectedPipelineId, setSelectedPipelineId] = useState<string>(
    pipelines[0]?.id || 'pipe_sales'
  );
  const activePipeline = pipelines.find((p) => p.id === selectedPipelineId) || pipelines[0];

  const [stages, setStages] = useState<PipelineStageConfig[]>(
    activePipeline?.stages || workspace?.customStages || DEFAULT_PIPELINE_STAGES
  );
  const [dragStageIdx, setDragStageIdx] = useState<number | null>(null);
  const [newStageName, setNewStageName] = useState('');
  const [newStageProb, setNewStageProb] = useState('50');
  const [stageNotice, setStageNotice] = useState(false);

  // Custom Fields Drag-and-Drop Builder
  const [fields, setFields] = useState<CustomFieldDefinition[]>(workspace?.customFields || []);
  const [fieldEntityTab, setFieldEntityTab] = useState<CustomFieldEntity>('deal');
  const [newFieldLabel, setNewFieldLabel] = useState('');
  const [newFieldType, setNewFieldType] = useState<CustomFieldType>('text');
  const [newFieldOptions, setNewFieldOptions] = useState('Option A, Option B');
  const [dragFieldId, setDragFieldId] = useState<string | null>(null);

  // Full Workspace JSON Backup & Restore (unlocked on active pass / demo only)
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [pendingRestore, setPendingRestore] = useState<WorkspaceBackupSnapshot | null>(null);
  const [restoring, setRestoring] = useState(false);

  // Veylo AI managed balance & status state
  const [aiStatus, setAiStatus] = useState<AiStatusResponse | null>(null);
  const [aiStatusLoading, setAiStatusLoading] = useState(false);
  const [aiStatusError, setAiStatusError] = useState<string | null>(null);
  const [showAiTopUp, setShowAiTopUp] = useState(false);
  const [aiSavedNotice, setAiSavedNotice] = useState<string | null>(null);

  useEffect(() => {
    if (isDemoMode || (rawTab !== 'byok' && rawTab !== 'security')) return;
    let active = true;
    setAiStatusLoading(true);
    fetchAiStatus()
      .then((res) => {
        if (active) {
          setAiStatus(res);
          setAiStatusError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setAiStatusError(err instanceof Error ? err.message : 'Unable to load Veylo AI status.');
        }
      })
      .finally(() => {
        if (active) setAiStatusLoading(false);
      });
    return () => {
      active = false;
    };
  }, [rawTab, isDemoMode]);

  // BYOS Integrations & Email Adapters State
  const [integrationNotice, setIntegrationNotice] = useState<string | null>(null);
  const [integrationError, setIntegrationError] = useState<string | null>(null);
  const [connectingStorage, setConnectingStorage] = useState<StorageProviderId | null>(null);
  const [oauthAvailability, setOauthAvailability] = useState<OAuthAvailabilityConfig | null>(null);
  const [oauthSetupGuide, setOauthSetupGuide] = useState<{
    provider: 'google';
    redirectUri: string;
    requiredSecrets: string[];
  } | null>(null);
  const [copiedCallbackUri, setCopiedCallbackUri] = useState(false);

  // In-memory-only SMTP configuration (never stored in localStorage or Firestore)
  const existingSmtp = getSmtpRuntimeConfig();
  const [smtpPreset, setSmtpPreset] = useState<SmtpSettingsConfig['preset']>(
    existingSmtp?.preset || 'zoho-in'
  );
  const [smtpHost, setSmtpHost] = useState(
    existingSmtp?.host || SMTP_PRESETS['zoho-in'].host
  );
  const [smtpPort, setSmtpPort] = useState<465 | 587 | 2525>(
    existingSmtp?.port || SMTP_PRESETS['zoho-in'].port
  );
  const [smtpUsername, setSmtpUsername] = useState(existingSmtp?.username || '');
  const [smtpFromEmail, setSmtpFromEmail] = useState(existingSmtp?.fromEmail || '');
  const [smtpFromName, setSmtpFromName] = useState(
    existingSmtp?.fromName || workspace?.name || ''
  );
  const [smtpAppPassword, setSmtpAppPassword] = useState(existingSmtp?.appPassword || '');
  const [smtpLabel, setSmtpLabel] = useState('');
  const [smtpEditingSenderId, setSmtpEditingSenderId] = useState<string | null>(null);
  const [smtpVerifyOnSave, setSmtpVerifyOnSave] = useState(true);
  const [savingSmtpSender, setSavingSmtpSender] = useState(false);

  const [fetchedSenders, setFetchedSenders] = useState<EmailSenderAccountPublic[]>([]);
  const [loadingSenders, setLoadingSenders] = useState(false);
  const [connectingGmailSender, setConnectingGmailSender] = useState(false);
  const [senderLabelInput, setSenderLabelInput] = useState('');
  const [testingSenderId, setTestingSenderId] = useState<string | null>(null);
  const [senderBusyId, setSenderBusyId] = useState<string | null>(null);
  const emailSenders = propEmailSenders ?? fetchedSenders;

  // Danger Zone & Staff Visibility
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deletingWorkspace, setDeletingWorkspace] = useState(false);
  const [visibilityNotice, setVisibilityNotice] = useState<string | null>(null);
  const [visibilityError, setVisibilityError] = useState<string | null>(null);
  const [savingVisibility, setSavingVisibility] = useState(false);

  // Company Admin Ownership Transfer state
  const [transferCandidate, setTransferCandidate] = useState<WorkspaceMember | null>(null);
  const [transferConfirmText, setTransferConfirmText] = useState('');
  const [transferringOwnership, setTransferringOwnership] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [transferNotice, setTransferNotice] = useState<string | null>(null);

  // Audit Log search, filter, and pagination
  const [auditSearch, setAuditSearch] = useState('');
  const [auditActionFilter, setAuditActionFilter] = useState<string>('all');
  const [auditPage, setAuditPage] = useState(1);

  // 30-Day Recycle Bin state
  const [trashFilter, setTrashFilter] = useState<'all' | TrashEntityKind>('all');
  const [trashBusyKey, setTrashBusyKey] = useState<string | null>(null);
  const [confirmPermanentDelete, setConfirmPermanentDelete] = useState<{
    kind: TrashEntityKind;
    id: string;
    label: string;
  } | null>(null);
  const [confirmEmptyTrashOpen, setConfirmEmptyTrashOpen] = useState(false);
  const [emptyingTrash, setEmptyingTrash] = useState(false);
  const [deleteFullAccount, setDeleteFullAccount] = useState(false);
  const [revokeSessionsConfirm, setRevokeSessionsConfirm] = useState(false);
  const [revokingSessions, setRevokingSessions] = useState(false);
  const [revokeSessionsNotice, setRevokeSessionsNotice] = useState<{
    kind: 'ok' | 'err';
    text: string;
  } | null>(null);

  const handleRevokeAllSessions = async () => {
    if (isDemoMode) return;
    setRevokingSessions(true);
    setRevokeSessionsNotice(null);
    try {
      const headers = await getAuthRequestHeaders(
        workspace?.id ? { 'X-Workspace-Id': workspace.id } : {}
      );
      const resp = await fetch('/api/auth/revoke-all-sessions', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        error?: string;
      };
      if (!resp.ok) {
        setRevokeSessionsNotice({
          kind: 'err',
          text: data.error || 'Could not revoke active sessions.',
        });
        return;
      }
      setRevokeSessionsConfirm(false);
      setRevokeSessionsNotice({
        kind: 'ok',
        text: data.message || 'All active sessions have been revoked.',
      });
    } catch {
      setRevokeSessionsNotice({
        kind: 'err',
        text: 'Network error while revoking sessions. Please try again.',
      });
    } finally {
      setRevokingSessions(false);
    }
  };
  const [deleteForfeitAck, setDeleteForfeitAck] = useState(false);
  const [conflictBusyId, setConflictBusyId] = useState<string | null>(null);
  const [drivePullConfirmOpen, setDrivePullConfirmOpen] = useState(false);
  const [drivePullIncludeStage1, setDrivePullIncludeStage1] = useState(true);
  const [drivePullBusy, setDrivePullBusy] = useState(false);
  const [drivePullResult, setDrivePullResult] = useState<DrivePullResult | null>(null);
  const [drivePullError, setDrivePullError] = useState<string | null>(null);
  const drivePullInFlightRef = useRef(false);

  const isPullingGoogleDrive = Boolean(pullingFromDrive || drivePullBusy);
  const executeDrivePull = onPullFromGoogleDrive ?? actions.pullFromGoogleDrive;

  const handleExecuteDrivePull = async (applyMode: 'preview' | 'apply') => {
    if (isDemoMode) {
      onRequireAuth?.('Pull from Google Drive');
      return;
    }
    if (workspaceLocked || isPullingGoogleDrive || drivePullInFlightRef.current) return;
    drivePullInFlightRef.current = true;
    setDrivePullError(null);
    setIntegrationError(null);
    setDrivePullBusy(true);
    try {
      const pullRes = await executeDrivePull({
        applyMode,
        includeLegacyStage1: drivePullIncludeStage1,
      });
      setDrivePullResult(pullRes);
      if (applyMode === 'apply') {
        setDrivePullConfirmOpen(false);
      }
      const hasPullIssues =
        pullRes.errors.length > 0 ||
        (pullRes.missingFiles?.length ?? 0) > 0 ||
        (pullRes.checksumFailures?.length ?? 0) > 0 ||
        (pullRes.folderIdentityErrors?.length ?? 0) > 0 ||
        Boolean(pullRes.verifiedArchiveExists && !pullRes.stage1FallbackUsed && drivePullIncludeStage1);
      if (hasPullIssues) {
        setIntegrationError(
          pullRes.errorMessage ||
            pullRes.errors[0]?.error ||
            'Google Drive Pull completed with recovery errors. Review the details below.'
        );
      } else if (pullRes.upToDate) {
        setIntegrationNotice('Google Drive Pull complete — PostgreSQL is already up to date.');
      } else if (applyMode === 'preview') {
        setIntegrationNotice(
          `Preview ready: ${pullRes.onlyInDrive.length} record(s) found only in Google Drive and ${pullRes.newerInDrive.length} diverging update(s).`
        );
      } else {
        setIntegrationNotice(
          `Pulled from Google Drive: ${pullRes.restoredCount} restored, ${pullRes.skippedIdenticalCount} already existing, ${pullRes.conflictCount} conflict(s) flagged.`
        );
      }
    } catch (err) {
      setDrivePullError(
        err instanceof Error ? err.message : 'Unable to pull CRM data from Google Drive.'
      );
    } finally {
      drivePullInFlightRef.current = false;
      setDrivePullBusy(false);
    }
  };

  // Authoritative server BYOS exclusivity status + safety dialog state
  const [serverByosStatus, setServerByosStatus] = useState<{
    connected: boolean;
    activeProvider: StorageProviderId | null;
    accountEmail: string | null;
    deviceLabel: string | null;
    persistenceMode: string | null;
  } | null>(null);
  const [byosSwitchDialog, setByosSwitchDialog] = useState<{
    mode: 'disconnect' | 'switch';
    activeProvider: Exclude<StorageProviderId, 'none'>;
    targetProvider?: Exclude<StorageProviderId, 'none'>;
  } | null>(null);
  const [byosSwitchConfirmed, setByosSwitchConfirmed] = useState(false);
  const [byosSwitchBusy, setByosSwitchBusy] = useState(false);
  const [byosFlushingSync, setByosFlushingSync] = useState(false);
  const [byosSwitchError, setByosSwitchError] = useState<string | null>(null);

  // Independent Calendar Integration State (Google Calendar)
  const [googleCalStatus, setGoogleCalStatus] = useState<GoogleCalendarConnectionStatus | null>(null);
  const [googleCalendars, setGoogleCalendars] = useState<GoogleCalendarOption[]>([]);
  const [loadingGoogleCal, setLoadingGoogleCal] = useState(false);
  const [smtpExpanded, setSmtpExpanded] = useState(false);

  const unusedPersonalAiCredits = Math.max(
    0,
    (aiStatus?.role === 'company_admin'
      ? Number(aiStatus.freeRemaining ?? aiStatus.starterRemaining ?? 0)
      : 0) +
      Number(aiStatus?.purchasedRemaining ?? 0) +
      Number(aiStatus?.allocatedRemaining ?? 0)
  );

  const allowTeamManagement = canManageTeam(accessContext);
  const allowStorageManagement = canManageStorageConnections(accessContext);
  const allowWorkspaceDeletion = canDeleteWorkspace(accessContext, workspace);
  const allowAuditLogViewing = canViewAuditLogs(accessContext);
  const googleInfo = getGoogleWorkspaceConnectionInfo();

  const resolvedPlanActive =
    isPlanActive !== undefined
      ? isPlanActive
      : billingSummary
        ? billingSummary.isPlanActive
        : true;
  const workspaceLocked = Boolean(!isDemoMode && accessContext.uid && !resolvedPlanActive);
  const currentTab: SettingsTabId =
    workspaceLocked && !LOCKED_ALLOWED_TABS.has(rawTab) ? 'general' : rawTab;
  const visibleTabs = useMemo(
    () =>
      workspaceLocked
        ? SETTINGS_TABS.filter((tab) => LOCKED_ALLOWED_TABS.has(tab.id)).map((tab) =>
            tab.id === 'security' ? { ...tab, label: 'Security & Account Deletion' } : tab
          )
        : SETTINGS_TABS,
    [workspaceLocked]
  );
  const goBilling = onNavigateBilling || onOpenUpgradeModal;

  useEffect(() => {
    if (workspaceLocked && !LOCKED_ALLOWED_TABS.has(rawTab)) {
      setInternalTab('general');
      onTabChange?.('general');
    }
  }, [workspaceLocked, rawTab, onTabChange]);

  const timersRef = useRef<number[]>([]);

  const scheduleNoticeClear = (fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((t) => t !== id);
      fn();
    }, ms);
    timersRef.current.push(id);
  };

  useEffect(() => {
    let active = true;
    void fetchOAuthAvailability().then((cfg) => {
      if (active && cfg) setOauthAvailability(cfg);
    });
    return () => {
      active = false;
      timersRef.current.forEach((id) => window.clearTimeout(id));
      timersRef.current = [];
    };
  }, []);

  const refreshConnectedSenders = async () => {
    if (isDemoMode) return;
    setLoadingSenders(true);
    try {
      if (onRefreshEmailSenders) {
        await onRefreshEmailSenders();
      } else if (workspace?.id) {
        const list = await listEmailSenders(workspace.id);
        setFetchedSenders(list);
      }
    } catch {
      // Non-fatal
    } finally {
      setLoadingSenders(false);
    }
  };

  const refreshServerByosStatus = async () => {
    if (isDemoMode || !workspace?.id) return;
    try {
      const headers = await getAuthRequestHeaders();
      if (!headers.Authorization) return;
      const resp = await fetch(`/api/byos/${encodeURIComponent(workspace.id)}/status`, {
        headers,
      });
      if (!resp.ok) return;
      const data = (await resp.json().catch(() => null)) as {
        connected?: boolean;
        activeProvider?: StorageProviderId | null;
        accountEmail?: string | null;
        deviceLabel?: string | null;
        persistenceMode?: string | null;
      } | null;
      if (data) {
        setServerByosStatus({
          connected: Boolean(data.connected),
          activeProvider: data.activeProvider ?? null,
          accountEmail: data.accountEmail ?? null,
          deviceLabel: data.deviceLabel ?? null,
          persistenceMode: data.persistenceMode ?? null,
        });
      }
    } catch {
      // Non-fatal
    }
  };

  const refreshCalendarStatuses = async () => {
    if (isDemoMode) return;
    setLoadingGoogleCal(true);
    try {
      const gStatus = await fetchGoogleCalendarStatus().catch(() => null);
      if (gStatus) {
        setGoogleCalStatus(gStatus);
        if (gStatus.connected) {
          const listRes = await fetchGoogleCalendars().catch(() => null);
          if (listRes?.calendars) setGoogleCalendars(listRes.calendars);
        } else {
          setGoogleCalendars([]);
        }
      }
    } finally {
      setLoadingGoogleCal(false);
    }
  };

  useEffect(() => {
    if (isDemoMode || (rawTab !== 'byok' && rawTab !== 'byos')) return;
    void refreshServerByosStatus();
    if (rawTab === 'byok') {
      void refreshCalendarStatuses();
    }
  }, [rawTab, isDemoMode, workspace?.id]);

  useEffect(() => {
    if (isDemoMode || rawTab !== 'byok' || propEmailSenders !== undefined || !workspace?.id) return;
    let active = true;
    setLoadingSenders(true);
    listEmailSenders(workspace.id)
      .then((list) => {
        if (active) setFetchedSenders(list);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoadingSenders(false);
      });
    return () => {
      active = false;
    };
  }, [rawTab, isDemoMode, propEmailSenders, workspace?.id]);

  useEffect(() => {
    if (workspace) {
      setName(workspace.name);
      setIndustry(workspace.industry);
      setCurrency(workspace.baseCurrency || workspace.currency || 'USD');
      setMonthlyGoal(String(workspace.monthlyGoal));
      const matched =
        (workspace.pipelines || DEFAULT_PIPELINES).find((p) => p.id === selectedPipelineId) ||
        (workspace.pipelines || DEFAULT_PIPELINES)[0];
      setStages(matched?.stages || workspace.customStages || DEFAULT_PIPELINE_STAGES);
      setFields(workspace.customFields || []);
    }
  }, [workspace, selectedPipelineId]);

  const auditActionOptions = useMemo(() => {
    const set = new Set<string>();
    auditLogs.forEach((entry) => {
      if (entry.action) set.add(entry.action);
    });
    return Array.from(set).sort();
  }, [auditLogs]);

  const filteredAuditLogs = useMemo(() => {
    const needle = auditSearch.trim().toLowerCase();
    return auditLogs.filter((entry) => {
      if (auditActionFilter !== 'all' && entry.action !== auditActionFilter) {
        return false;
      }
      if (!needle) return true;
      const metaText = entry.metadata
        ? Object.entries(entry.metadata)
            .map(([k, v]) => `${k} ${String(v)}`)
            .join(' ')
        : '';
      return [
        entry.action,
        entry.actorName,
        entry.actorEmail,
        entry.entityName,
        entry.entityType,
        metaText,
      ]
        .join(' ')
        .toLowerCase()
        .includes(needle);
    });
  }, [auditLogs, auditSearch, auditActionFilter]);

  const totalAuditPages = Math.max(1, Math.ceil(filteredAuditLogs.length / AUDIT_PAGE_SIZE));
  const safeAuditPage = Math.min(auditPage, totalAuditPages);
  const pagedAuditLogs = useMemo(() => {
    const start = (safeAuditPage - 1) * AUDIT_PAGE_SIZE;
    return filteredAuditLogs.slice(start, start + AUDIT_PAGE_SIZE);
  }, [filteredAuditLogs, safeAuditPage]);

  const trashedItems = useMemo(() => {
    const toIso = (val?: string | Date | null): string =>
      typeof val === 'string'
        ? val
        : val instanceof Date
          ? val.toISOString()
          : new Date().toISOString();

    return [
      ...trashedRecords.contacts.map((c) => ({
        kind: 'contact' as const,
        kindLabel: 'Contact',
        id: c.id,
        label: `${c.firstName} ${c.lastName}`.trim() || c.email || 'Contact',
        subtitle: [c.email, c.companyName].filter(Boolean).join(' · ') || 'Contact record',
        deletedAt: toIso(c.deletedAt || c.updatedAt),
      })),
      ...trashedRecords.companies.map((c) => ({
        kind: 'company' as const,
        kindLabel: 'Company',
        id: c.id,
        label: c.name || 'Company',
        subtitle: [c.industry, c.domain].filter(Boolean).join(' · ') || 'Company record',
        deletedAt: toIso(c.deletedAt || c.updatedAt),
      })),
      ...trashedRecords.deals.map((d) => ({
        kind: 'deal' as const,
        kindLabel: 'Deal',
        id: d.id,
        label: d.title || 'Deal',
        subtitle: `${formatCurrency(d.value, d.currencyCode || currency)} · ${d.stage}`,
        deletedAt: toIso(d.deletedAt || d.updatedAt),
      })),
      ...trashedRecords.activities.map((a) => ({
        kind: 'activity' as const,
        kindLabel: 'Task',
        id: a.id,
        label: a.subject || 'Task',
        subtitle: `${a.type} · ${a.status}`,
        deletedAt: toIso(a.deletedAt || a.createdAt),
      })),
      ...trashedRecords.quotes.map((q) => ({
        kind: 'quote' as const,
        kindLabel: q.kind,
        id: q.id,
        label: `${q.number} · ${q.title || q.kind}`,
        subtitle: `${formatCurrency(q.total, q.currencyCode || currency)} · ${q.status}`,
        deletedAt: toIso(q.deletedAt || q.updatedAt),
      })),
    ].sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt));
  }, [trashedRecords, currency]);

  const visibleTrash =
    trashFilter === 'all'
      ? trashedItems
      : trashedItems.filter((item) => item.kind === trashFilter);

  const handleApplyBlueprint = async (bp: IndustryBlueprint) => {
    if (workspaceLocked) return;
    setApplyingBlueprintId(bp.id);
    try {
      await actions.applyIndustryBlueprint(bp);
      setBlueprintNotice(
        `Applied "${bp.name}" blueprint: updated pipelines, custom fields, and starter templates.`
      );
      scheduleNoticeClear(() => setBlueprintNotice(null), 4000);
    } finally {
      setApplyingBlueprintId(null);
    }
  };

  const handleSaveWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingWs(true);
    try {
      const nextCode = normalizeCurrencyCode(currency, 'USD');
      await actions.updateWorkspace({
        name: name.trim(),
        industry: industry.trim(),
        currency: nextCode,
        baseCurrency: nextCode,
        monthlyGoal: roundCurrencyAmount(Math.max(0, Number(monthlyGoal) || 0), nextCode),
      });
      setSavedNotice(true);
      scheduleNoticeClear(() => setSavedNotice(false), 2500);
    } finally {
      setSavingWs(false);
    }
  };


  const handleToggleStaffVisibility = async (mode: 'all' | 'assigned') => {
    if (isDemoMode) {
      onRequireAuth?.('Staff Visibility Controls');
      return;
    }
    if (!allowTeamManagement || savingVisibility) return;
    setSavingVisibility(true);
    setVisibilityError(null);
    try {
      await actions.updateWorkspace({ staffVisibilityMode: mode });
      setVisibilityNotice(
        mode === 'assigned'
          ? 'Staff visibility locked to Assigned Deals & Activities Only.'
          : 'Staff visibility set to All Company Deals & Activities.'
      );
      scheduleNoticeClear(() => setVisibilityNotice(null), 3500);
    } catch (err) {
      setVisibilityError(
        err instanceof Error ? err.message : 'Unable to update staff visibility mode.'
      );
    } finally {
      setSavingVisibility(false);
    }
  };

  const handleStageDrop = async (targetIdx: number) => {
    if (workspaceLocked || dragStageIdx === null || dragStageIdx === targetIdx) {
      setDragStageIdx(null);
      return;
    }
    const next = [...stages];
    const [moved] = next.splice(dragStageIdx, 1);
    next.splice(targetIdx, 0, moved);
    setDragStageIdx(null);
    setStages(next);
    await actions.updateCustomStages(next, activePipeline?.id);
  };

  const handleAddStage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (workspaceLocked) return;
    const clean = newStageName.trim();
    if (!clean || stages.length >= 15) return;
    if (stages.some((s) => s.stage.toLowerCase() === clean.toLowerCase())) return;
    const insertAt = Math.max(
      0,
      stages.findIndex((s) => s.kind !== 'open')
    );
    const created: PipelineStageConfig = {
      id: generateRecordId('stg'),
      stage: clean,
      defaultProbability: Math.max(0, Math.min(100, Number(newStageProb) || 50)),
      kind: 'open',
    };
    const next = [...stages];
    if (insertAt === -1) next.push(created);
    else next.splice(insertAt, 0, created);
    setStages(next);
    setNewStageName('');
    await actions.updateCustomStages(next, activePipeline?.id);
  };

  const handleSaveStages = async () => {
    if (workspaceLocked) return;
    await actions.updateCustomStages(stages, activePipeline?.id);
    setStageNotice(true);
    scheduleNoticeClear(() => setStageNotice(false), 2000);
  };

  const handleAddCustomField = async (e: React.FormEvent) => {
    e.preventDefault();
    if (workspaceLocked) return;
    const label = newFieldLabel.trim();
    if (!label || fields.length >= 25) return;
    const options =
      newFieldType === 'select'
        ? newFieldOptions
            .split(',')
            .map((o) => o.trim())
            .filter(Boolean)
            .slice(0, 20)
        : [];
    const created: CustomFieldDefinition = {
      id: generateRecordId('cf'),
      entity: fieldEntityTab,
      label,
      type: newFieldType,
      options,
    };
    const next = [...fields, created];
    setFields(next);
    setNewFieldLabel('');
    await actions.updateCustomFields(next);
  };

  const handleFieldDrop = async (targetId: string) => {
    if (workspaceLocked || !dragFieldId || dragFieldId === targetId) {
      setDragFieldId(null);
      return;
    }
    const next = [...fields];
    const fromIdx = next.findIndex((f) => f.id === dragFieldId);
    const toIdx = next.findIndex((f) => f.id === targetId);
    if (fromIdx === -1 || toIdx === -1) return;
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    setDragFieldId(null);
    setFields(next);
    await actions.updateCustomFields(next);
  };

  const handleDeleteField = async (id: string) => {
    if (workspaceLocked) return;
    const next = fields.filter((f) => f.id !== id);
    setFields(next);
    await actions.updateCustomFields(next);
  };

  const filteredFields = fields.filter((f) => f.entity === fieldEntityTab);

  const handleExportFullBackup = () => {
    if (workspaceLocked) return;
    setBackupError(null);
    const snapshot = actions.exportWorkspaceBackup();
    const filename = downloadWorkspaceBackup(snapshot);
    setBackupNotice(
      `Downloaded ${filename} (${snapshot.deals.length} deals · ${snapshot.contacts.length} contacts · ${snapshot.companies.length} companies · ${snapshot.activities.length} activities · ${snapshot.quotes.length} quotes).`
    );
  };

  const handleSelectBackupFile = (file: File | undefined) => {
    if (!file || workspaceLocked) return;
    setBackupError(null);
    setBackupNotice(null);
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '')) as unknown;
        const checked = validateWorkspaceBackupSnapshot(parsed);
        if (!checked.valid) {
          setBackupError(checked.error);
          setPendingRestore(null);
          return;
        }
        setPendingRestore(checked.snapshot);
      } catch {
        setBackupError('Could not parse JSON file. Please pick a valid Veylo backup.');
        setPendingRestore(null);
      } finally {
        reader.onload = null;
      }
    };
    reader.readAsText(file);
  };

  const handleConfirmRestore = async () => {
    if (!pendingRestore || workspaceLocked) return;
    setRestoring(true);
    setBackupError(null);
    try {
      const counts = await actions.restoreWorkspaceBackup(pendingRestore);
      setBackupNotice(
        `Restored workspace cleanly (${counts.contacts} contacts · ${counts.deals} deals · ${counts.quotes} quotes).`
      );
      setPendingRestore(null);
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : 'Unable to restore backup.');
    } finally {
      setRestoring(false);
    }
  };

  const handleSaveSmtpInMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isDemoMode) {
      onRequireAuth?.('Email Provider Integration (Gmail / SMTP)');
      return;
    }
    if (workspaceLocked) return;
    setIntegrationError(null);
    setIntegrationNotice(null);
    if (!smtpHost.trim() || !smtpUsername.trim() || (!smtpAppPassword.trim() && !smtpEditingSenderId)) {
      setIntegrationError('SMTP Host, Email/Username, and App Password are required.');
      return;
    }
    setSavingSmtpSender(true);
    try {
      const saved = await saveSmtpEmailSender({
        workspaceId: workspace?.id,
        senderId: smtpEditingSenderId || undefined,
        preset: smtpPreset,
        host: smtpHost.trim(),
        port: smtpPort,
        username: smtpUsername.trim(),
        fromEmail: smtpFromEmail.trim() || smtpUsername.trim(),
        fromName: smtpFromName.trim() || workspace?.name || 'Veylo CRM',
        label: smtpLabel.trim() || smtpFromName.trim() || smtpFromEmail.trim() || smtpUsername.trim(),
        appPassword: smtpAppPassword,
        verifyConnection: smtpVerifyOnSave,
      });
      setSmtpRuntimeConfig(null);
      setSmtpAppPassword('');
      setSmtpEditingSenderId(null);
      setSmtpLabel('');
      onChangeEmailProvider?.('smtp');
      await refreshConnectedSenders();
      setIntegrationNotice(
        saved.verified
          ? `Connected and verified SMTP sender ${saved.sender.email} (credentials encrypted server-side).`
          : saved.warning
            ? `Saved SMTP sender ${saved.sender.email}, but verification reported: ${saved.warning}`
            : `Saved encrypted SMTP sender ${saved.sender.email}.`
      );
      scheduleNoticeClear(() => setIntegrationNotice(null), 5000);
    } catch (err) {
      setIntegrationError(err instanceof Error ? err.message : 'Unable to save SMTP sender.');
    } finally {
      setSavingSmtpSender(false);
    }
  };

  const BYOS_PROVIDER_CATALOG: Array<{
    id: Exclude<StorageProviderId, 'none'>;
    name: string;
    description: string;
    shortScope: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    {
      id: 'google-drive',
      name: 'Google Drive',
      description: `Syncs CRM snapshots & attachments inside ${DRIVE_FOLDER_NAME}/${DRIVE_WORKSPACE_FILE_NAME} with least-privilege drive.file permission.`,
      shortScope: 'drive.file · Multi-device team sync',
      icon: Cloud,
    },
    {
      id: 'local-folder',
      name: 'Local Folder',
      description: `Single-device backup only — it does not share a workspace across team members or sync across other devices automatically. Browser/device-only storage.`,
      shortScope: 'Single-device / browser only',
      icon: HardDrive,
    },
  ];

  const getByosProviderLabel = (id: StorageProviderId): string => {
    const found = BYOS_PROVIDER_CATALOG.find((p) => p.id === id);
    return found?.name || (id === 'none' ? 'None' : id);
  };

  const getByosAccountInfo = (id: Exclude<StorageProviderId, 'none'>): string | null => {
    if (serverByosStatus?.activeProvider === id) {
      if (serverByosStatus.accountEmail) return serverByosStatus.accountEmail;
      if (id === 'local-folder' && serverByosStatus.deviceLabel) {
        return `${serverByosStatus.deviceLabel} (This browser)`;
      }
    }
    if (id === 'google-drive') return googleInfo.email;
    if (id === 'local-folder' && isByosProviderConnected('local-folder', workspace?.id)) {
      return 'Local Folder linked on this device';
    }
    return null;
  };

  const effectiveActiveByosProvider: StorageProviderId = useMemo(() => {
    if (isDemoMode) return 'none';
    if (serverByosStatus?.connected && serverByosStatus.activeProvider && serverByosStatus.activeProvider !== 'none') {
      return serverByosStatus.activeProvider;
    }
    if (
      activeStorageProvider !== 'none' &&
      (Boolean(workspace?.storageConnected) ||
        isByosProviderConnected(activeStorageProvider, workspace?.id))
    ) {
      return activeStorageProvider;
    }
    return 'none';
  }, [
    isDemoMode,
    serverByosStatus,
    activeStorageProvider,
    workspace?.storageConnected,
    workspace?.id,
  ]);

  const byosSafetyChecks = useMemo(() => {
    const pendingUploadsBlocked = syncStatus === 'syncing';
    const unsyncedChangesBlocked = Boolean(hasUnsyncedChanges);
    const offlineQueueBlocked = pendingSyncCount > 0;
    const activeTransfersBlocked = activeTransfersCount > 0;
    const conflictsBlocked = conflictCopies.length > 0;
    const pausedSyncBlocked = Boolean(byosSyncPaused);
    const hasBlocker =
      pendingUploadsBlocked ||
      unsyncedChangesBlocked ||
      offlineQueueBlocked ||
      activeTransfersBlocked ||
      conflictsBlocked ||
      pausedSyncBlocked;

    return {
      hasBlocker,
      canTryFlush:
        unsyncedChangesBlocked || offlineQueueBlocked || pausedSyncBlocked,
      items: [
        {
          id: 'uploads',
          label: 'Pending uploads / active sync',
          blocked: pendingUploadsBlocked,
          detail: pendingUploadsBlocked
            ? 'An upload or synchronization write is currently running.'
            : 'No active upload in progress.',
        },
        {
          id: 'unsynced',
          label: 'Unsynchronized CRM changes',
          blocked: unsyncedChangesBlocked,
          detail: unsyncedChangesBlocked
            ? 'Local CRM edits have not yet been confirmed on your storage provider.'
            : 'All recent CRM edits are synchronized.',
        },
        {
          id: 'offline',
          label: 'Pending offline queue',
          blocked: offlineQueueBlocked,
          detail: offlineQueueBlocked
            ? `${pendingSyncCount} offline operation${pendingSyncCount === 1 ? '' : 's'} waiting to upload.`
            : 'Offline queue is empty.',
        },
        {
          id: 'transfers',
          label: 'Active background jobs & transfers',
          blocked: activeTransfersBlocked,
          detail: activeTransfersBlocked
            ? `${activeTransfersCount} background job${activeTransfersCount === 1 ? '' : 's'} currently queued or processing.`
            : 'No active background transfers.',
        },
        {
          id: 'conflicts',
          label: 'Unresolved synchronization conflicts',
          blocked: conflictsBlocked,
          detail: conflictsBlocked
            ? `${conflictCopies.length} sync conflict copy${conflictCopies.length === 1 ? '' : ' copies'} must be reviewed first.`
            : 'No unresolved sync conflicts.',
        },
        {
          id: 'paused',
          label: 'Paused storage sync session',
          blocked: pausedSyncBlocked,
          detail: pausedSyncBlocked
            ? byosSyncPausedReason || 'Storage sync is paused and must be retried or cleared first.'
            : 'Sync session is healthy.',
        },
      ],
    };
  }, [
    syncStatus,
    hasUnsyncedChanges,
    pendingSyncCount,
    activeTransfersCount,
    conflictCopies.length,
    byosSyncPaused,
    byosSyncPausedReason,
  ]);

  const openByosDisconnectOrSwitchDialog = (
    mode: 'disconnect' | 'switch',
    activeProvider: Exclude<StorageProviderId, 'none'>,
    targetProvider?: Exclude<StorageProviderId, 'none'>
  ) => {
    if (isDemoMode) {
      onRequireAuth?.('Cloud & Local Storage Sync (BYOS)');
      return;
    }
    setByosSwitchError(null);
    setByosSwitchConfirmed(false);
    setByosSwitchDialog({ mode, activeProvider, targetProvider });
  };

  const handleStorageAction = async (
    id: StorageProviderId,
    mode: 'connect' | 'disconnect'
  ) => {
    if (isDemoMode) {
      onRequireAuth?.('Cloud & Local Storage Sync (BYOS)');
      return;
    }
    if (id === 'none') return;
    if (mode === 'disconnect') {
      openByosDisconnectOrSwitchDialog('disconnect', id);
      return;
    }
    if (workspaceLocked) return;

    if (effectiveActiveByosProvider !== 'none' && effectiveActiveByosProvider !== id) {
      openByosDisconnectOrSwitchDialog('switch', effectiveActiveByosProvider, id);
      return;
    }

    setIntegrationError(null);
    setIntegrationNotice(null);
    setOauthSetupGuide(null);
    setConnectingStorage(id);
    try {
      onChangeStorageProvider?.(id);
      await onConnectStorage?.(id);
      await refreshServerByosStatus();
      const acct =
        id === 'google-drive'
          ? getGoogleWorkspaceConnectionInfo().email
          : null;
      setIntegrationNotice(
        acct
          ? `Connected ${getByosProviderLabel(id)} (${acct}).`
          : `Connected ${getByosProviderLabel(id)} storage.`
      );
      scheduleNoticeClear(() => setIntegrationNotice(null), 4000);
    } catch (err) {
      if (err instanceof OAuthSetupRequiredError) {
        setOauthSetupGuide({
          provider: err.provider,
          redirectUri: err.redirectUri,
          requiredSecrets: err.requiredSecrets,
        });
      }
      setIntegrationError(err instanceof Error ? err.message : 'Storage operation failed.');
    } finally {
      setConnectingStorage(null);
    }
  };

  const handleConfirmByosDisconnectOrSwitch = async () => {
    if (!byosSwitchDialog || byosSafetyChecks.hasBlocker || !byosSwitchConfirmed) return;
    const { mode, activeProvider, targetProvider } = byosSwitchDialog;
    setByosSwitchBusy(true);
    setByosSwitchError(null);
    try {
      await onDisconnectStorage?.(activeProvider);
      await refreshServerByosStatus();
      setByosSwitchDialog(null);
      setByosSwitchConfirmed(false);

      if (mode === 'switch' && targetProvider) {
        setConnectingStorage(targetProvider);
        try {
          onChangeStorageProvider?.(targetProvider);
          await onConnectStorage?.(targetProvider);
          await refreshServerByosStatus();
          setIntegrationNotice(
            `Switched active BYOS storage from ${getByosProviderLabel(activeProvider)} to ${getByosProviderLabel(targetProvider)}.`
          );
        } finally {
          setConnectingStorage(null);
        }
      } else {
        setIntegrationNotice(
          `Disconnected ${getByosProviderLabel(activeProvider)}. Your data remains intact inside your ${getByosProviderLabel(activeProvider)} account.`
        );
      }
      scheduleNoticeClear(() => setIntegrationNotice(null), 5000);
    } catch (err) {
      if (err instanceof OAuthSetupRequiredError) {
        setOauthSetupGuide({
          provider: err.provider,
          redirectUri: err.redirectUri,
          requiredSecrets: err.requiredSecrets,
        });
      }
      setByosSwitchError(
        err instanceof Error ? err.message : 'Unable to complete storage disconnection.'
      );
    } finally {
      setByosSwitchBusy(false);
    }
  };

  const handleConnectGoogleCalendar = async () => {
    if (isDemoMode) {
      onRequireAuth?.('Google Calendar Integration');
      return;
    }
    if (workspaceLocked) return;
    setIntegrationError(null);
    setIntegrationNotice(null);
    setOauthSetupGuide(null);
    setLoadingGoogleCal(true);
    try {
      const res = await launchOAuthPopup('google-calendar', { workspaceId: workspace?.id });
      await refreshCalendarStatuses();
      setIntegrationNotice(
        res.accountEmail
          ? `Connected Google Calendar (${res.accountEmail}).`
          : 'Connected Google Calendar.'
      );
      scheduleNoticeClear(() => setIntegrationNotice(null), 4000);
    } catch (err) {
      if (err instanceof OAuthSetupRequiredError) {
        setOauthSetupGuide({
          provider: err.provider,
          redirectUri: err.redirectUri,
          requiredSecrets: err.requiredSecrets,
        });
      }
      setIntegrationError(
        err instanceof Error ? err.message : 'Unable to connect Google Calendar.'
      );
    } finally {
      setLoadingGoogleCal(false);
    }
  };

  const handleDisconnectGoogleCalendar = async () => {
    setIntegrationError(null);
    setIntegrationNotice(null);
    setLoadingGoogleCal(true);
    try {
      const status = await disconnectGoogleCalendar();
      setGoogleCalStatus(status);
      setGoogleCalendars([]);
      setIntegrationNotice('Disconnected Google Calendar.');
      scheduleNoticeClear(() => setIntegrationNotice(null), 3500);
    } catch (err) {
      setIntegrationError(
        err instanceof Error ? err.message : 'Unable to disconnect Google Calendar.'
      );
    } finally {
      setLoadingGoogleCal(false);
    }
  };

  const renderByosRowsSection = () => (
    <div
      data-testid="integrations-section-byos"
      className="space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
            <Cloud className="w-4 h-4 text-blue-600 dark:text-blue-400" />
            <span>A. BYOS Storage</span>
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Exactly one active storage provider is permitted per workspace. Disconnect the active provider before switching.
          </p>
        </div>
        {effectiveActiveByosProvider !== 'none' && (
          <span
            data-testid="active-byos-provider-badge"
            className="text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 px-2.5 py-1 rounded-md"
          >
            Active: {getByosProviderLabel(effectiveActiveByosProvider)}
          </span>
        )}
      </div>

      <div className="border border-slate-200 dark:border-[#1E293B] rounded-xl divide-y divide-slate-200 dark:divide-[#1E293B] bg-white dark:bg-[#0F1623] overflow-hidden">
        {BYOS_PROVIDER_CATALOG.map((provider) => {
          const Icon = provider.icon;
          const isActive = effectiveActiveByosProvider === provider.id;
          const anotherActive =
            effectiveActiveByosProvider !== 'none' && effectiveActiveByosProvider !== provider.id;
          const acct = getByosAccountInfo(provider.id);
          const busy = connectingStorage === provider.id;
          const needsLocalReauth =
            provider.id === 'local-folder' &&
            !isDemoMode &&
            (byosConnectionState?.mode === 'local-reauth-needed' ||
              (activeStorageProvider === 'local-folder' &&
                (syncStatus === 'needs-reconnect' || syncStatus === 'read-only')));

          return (
            <div
              key={provider.id}
              data-testid={`byos-row-${provider.id}`}
              className={`p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 ${
                isActive ? 'bg-blue-50/40 dark:bg-blue-950/20' : ''
              }`}
            >
              <div className="flex items-start gap-3 min-w-0">
                <div className="w-9 h-9 rounded-lg border border-slate-200 dark:border-[#1E293B] bg-slate-50 dark:bg-[#161F30] flex items-center justify-center shrink-0 mt-0.5">
                  <Icon
                    className={`w-4 h-4 ${
                      isActive
                        ? 'text-blue-600 dark:text-blue-400'
                        : 'text-slate-600 dark:text-slate-300'
                    }`}
                  />
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {provider.name}
                    </span>
                    {isActive ? (
                      <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{acct || 'Connected'}</span>
                      </span>
                    ) : anotherActive ? (
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        Inactive · {getByosProviderLabel(effectiveActiveByosProvider)} currently active
                      </span>
                    ) : (
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        Not connected · {provider.shortScope}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    {provider.description}
                  </p>
                  {needsLocalReauth && (
                    <div
                      role="alert"
                      data-testid="local-folder-permission-revoked-alert"
                      className="mt-2 p-2.5 bg-amber-50 dark:bg-amber-950/50 border border-amber-300 dark:border-amber-700 rounded-lg text-xs text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2"
                    >
                      <span>
                        Folder access on this browser expired or was revoked. Reconnect your local folder to resume saving.
                      </span>
                      <button
                        type="button"
                        data-testid="reconnect-local-folder-btn"
                        disabled={workspaceLocked || busy}
                        onClick={async () => {
                          try {
                            await actions.reconnectLocalFolder();
                            setIntegrationNotice('Reconnected local folder.');
                          } catch {
                            await handleStorageAction('local-folder', 'connect');
                          }
                        }}
                        className="h-8 px-3 bg-amber-900 hover:bg-amber-950 dark:bg-amber-700 dark:hover:bg-amber-600 text-white font-semibold rounded-md cursor-pointer"
                      >
                        Reconnect Local Folder
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {(allowStorageManagement ||
                (!isDemoMode &&
                  !workspaceLocked &&
                  provider.id === 'google-drive' &&
                  isActive)) && (
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {allowStorageManagement && isActive ? (
                    <>
                      <button
                        type="button"
                        disabled={workspaceLocked || busy || retryingByosSync || isPullingGoogleDrive}
                        data-testid={`connect-${provider.id}-btn`}
                        onClick={() =>
                          void (onRetryByosSync ? onRetryByosSync() : handleStorageAction(provider.id, 'connect'))
                        }
                        className="h-9 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {retryingByosSync || busy ? 'Syncing...' : 'Sync Now'}
                      </button>
                      {provider.id === 'google-drive' && !isDemoMode && (
                        <button
                          type="button"
                          disabled={workspaceLocked || busy || retryingByosSync || isPullingGoogleDrive}
                          data-testid="pull-google-drive-btn"
                          onClick={() => {
                            setDrivePullError(null);
                            setDrivePullConfirmOpen(true);
                          }}
                          className="h-9 px-3 text-xs font-medium text-slate-800 dark:text-slate-100 bg-white dark:bg-[#161F30] border border-slate-300 dark:border-[#334155] hover:bg-slate-100 dark:hover:bg-[#1E293B] disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          {isPullingGoogleDrive ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                          <span>{isPullingGoogleDrive ? 'Pulling...' : 'Pull from Google Drive'}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={workspaceLocked || busy || isPullingGoogleDrive}
                        data-testid={`disconnect-${provider.id}-btn`}
                        onClick={() => void handleStorageAction(provider.id, 'disconnect')}
                        className="h-9 px-3 text-xs font-medium text-red-700 dark:text-red-300 bg-white dark:bg-[#0F1623] border border-red-200 dark:border-red-800/70 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Disconnect
                      </button>
                    </>
                  ) : !allowStorageManagement && provider.id === 'google-drive' && isActive ? (
                    <button
                      type="button"
                      disabled={workspaceLocked || isPullingGoogleDrive}
                      data-testid="pull-google-drive-btn"
                      onClick={() => {
                        setDrivePullError(null);
                        setDrivePullConfirmOpen(true);
                      }}
                      className="h-9 px-3 text-xs font-medium text-slate-800 dark:text-slate-100 bg-white dark:bg-[#161F30] border border-slate-300 dark:border-[#334155] hover:bg-slate-100 dark:hover:bg-[#1E293B] disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {isPullingGoogleDrive ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                      <span>{isPullingGoogleDrive ? 'Pulling...' : 'Pull from Google Drive'}</span>
                    </button>
                  ) : anotherActive ? (
                    <button
                      type="button"
                      disabled={workspaceLocked || busy}
                      data-testid={`switch-${provider.id}-btn`}
                      onClick={() => void handleStorageAction(provider.id, 'connect')}
                      className="h-9 px-3.5 text-xs font-medium text-slate-900 dark:text-slate-100 bg-white dark:bg-[#161F30] border border-slate-300 dark:border-[#334155] hover:bg-slate-100 dark:hover:bg-[#1E293B] disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Switch to {provider.name}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={workspaceLocked || busy}
                      data-testid={`connect-${provider.id}-btn`}
                      onClick={() => void handleStorageAction(provider.id, 'connect')}
                      className="h-9 px-3.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {busy
                        ? 'Connecting...'
                        : provider.id === 'local-folder'
                          ? 'Choose Local Folder'
                          : `Connect ${provider.name}`}
                    </button>
                  )}

                  {allowStorageManagement && provider.id === 'local-folder' && !workspaceLocked && (
                    <button
                      type="button"
                      onClick={handleExportFullBackup}
                      className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-100 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Download Backup
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {effectiveActiveByosProvider === 'google-drive' && (drivePullError || drivePullResult) && (
        <div
          data-testid="drive-pull-result-panel"
          className="border border-slate-200 dark:border-[#1E293B] rounded-xl bg-white dark:bg-[#0F1623] p-4 space-y-3 text-xs"
        >
          {drivePullError && (
            <div
              role="alert"
              className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 rounded-lg text-red-800 dark:text-red-200 flex flex-wrap items-center justify-between gap-2"
            >
              <span>{drivePullError}</span>
              <button
                type="button"
                disabled={isPullingGoogleDrive}
                onClick={() => void handleExecuteDrivePull('apply')}
                className="h-7 px-2.5 bg-red-700 hover:bg-red-800 text-white font-medium rounded-md cursor-pointer disabled:opacity-50"
              >
                Retry Pull
              </button>
            </div>
          )}

          {drivePullResult && (() => {
            const missingFiles = drivePullResult.missingFiles ?? [];
            const checksumFailures = drivePullResult.checksumFailures ?? [];
            const folderIdentityErrors = drivePullResult.folderIdentityErrors ?? [];
            const scheduledForStage2 = drivePullResult.stage1ScheduledForStage2Count ?? 0;
            const hasIssues =
              drivePullResult.errors.length > 0 ||
              missingFiles.length > 0 ||
              checksumFailures.length > 0 ||
              folderIdentityErrors.length > 0 ||
              Boolean(
                drivePullResult.verifiedArchiveExists &&
                  !drivePullResult.stage1FallbackUsed &&
                  drivePullIncludeStage1
              );
            const showUpToDate = drivePullResult.upToDate && !hasIssues;

            return (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-slate-900 dark:text-slate-100">
                      {drivePullResult.applyMode === 'preview'
                        ? 'Google Drive Pull Preview'
                        : hasIssues
                          ? 'Google Drive Pull Completed With Issues'
                          : showUpToDate
                            ? 'Google Drive & PostgreSQL Already Up To Date'
                            : 'Google Drive Pull Summary'}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-slate-100 dark:bg-[#161F30] text-slate-700 dark:text-slate-300 font-medium">
                      Scope: {drivePullResult.scope === 'workspace' ? 'Workspace-wide (Admin)' : 'Own Folder + Shared'}
                    </span>
                    {drivePullResult.stage1FallbackUsed && (
                      <span className="px-2 py-0.5 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800/70 font-medium">
                        Stage 1 Archive Checked
                      </span>
                    )}
                    {drivePullResult.stage1CollectionFallbackUsed && (
                      <span className="px-2 py-0.5 rounded bg-amber-50 dark:bg-amber-950/50 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800/70 font-medium">
                        Collection Fallback Used
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Checked {new Date(drivePullResult.checkedAt).toLocaleString()}
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                  <div className="p-2 rounded-lg bg-[#F8FAFC] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B]">
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">Restored</p>
                    <p className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {drivePullResult.restoredCount}
                    </p>
                  </div>
                  <div className="p-2 rounded-lg bg-[#F8FAFC] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B]">
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">Already Existing</p>
                    <p className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {drivePullResult.skippedIdenticalCount}
                    </p>
                  </div>
                  <div className="p-2 rounded-lg bg-[#F8FAFC] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B]">
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">Skipped Newer (PG)</p>
                    <p className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {drivePullResult.preservedPostgresCount}
                    </p>
                  </div>
                  <div className="p-2 rounded-lg bg-[#F8FAFC] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B]">
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">Conflicts</p>
                    <p className="font-mono font-semibold text-amber-700 dark:text-amber-300">
                      {drivePullResult.conflictCount}
                    </p>
                  </div>
                  <div className="p-2 rounded-lg bg-[#F8FAFC] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B]">
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">Tombstones Kept</p>
                    <p className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {drivePullResult.tombstonesPreservedCount}
                    </p>
                  </div>
                  {scheduledForStage2 > 0 && (
                    <div className="p-2 rounded-lg bg-blue-50/70 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/70">
                      <p className="text-[11px] text-blue-700 dark:text-blue-300">Queued for Stage 2</p>
                      <p className="font-mono font-semibold text-blue-900 dark:text-blue-100">
                        {scheduledForStage2}
                      </p>
                    </div>
                  )}
                </div>

                {drivePullResult.collections.length > 0 && (
                  <div className="border border-slate-200 dark:border-[#1E293B] rounded-lg divide-y divide-slate-200 dark:divide-[#1E293B] max-h-52 overflow-y-auto">
                    {drivePullResult.collections.map((col, idx) => (
                      <div
                        key={`${col.ownerUid}-${col.collection}-${idx}`}
                        className="px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <span className="font-medium text-slate-800 dark:text-slate-200 capitalize">
                            {col.collection}
                          </span>
                          <span className="ml-2 text-[11px] text-slate-500 dark:text-slate-400">
                            {col.source === 'stage2_parquet_jsonl'
                              ? 'Parquet + Journal'
                              : col.source === 'stage2_shared'
                                ? 'WorkspaceShared'
                                : col.source === 'stage1_archive_collections'
                                  ? 'Stage 1 Collections (Verified Fallback)'
                                  : 'Stage 1 Archive'}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-600 dark:text-slate-300">
                          {col.error ? (
                            <span className="text-red-600 dark:text-red-400 font-medium">{col.error}</span>
                          ) : (
                            <span>
                              Checked {col.checkedCount} · Restored {col.restoredCount} · Existing {col.skippedIdenticalCount}
                              {col.conflictCount > 0 ? ` · Conflicts ${col.conflictCount}` : ''}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {drivePullResult.conflictCount > 0 && (
                  <div
                    role="status"
                    className="p-2.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 rounded-lg text-amber-900 dark:text-amber-200"
                  >
                    {drivePullResult.conflictCount} record(s) differed between Google Drive and PostgreSQL. Existing PostgreSQL records were preserved and conflicts are queued in the Sync Conflicts drawer for review.
                  </div>
                )}

                {folderIdentityErrors.length > 0 && (
                  <div
                    role="alert"
                    data-testid="drive-pull-folder-identity-errors"
                    className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 rounded-lg text-red-900 dark:text-red-200 space-y-1"
                  >
                    <p className="font-semibold">Folder Identity Failures ({folderIdentityErrors.length})</p>
                    <ul className="list-disc pl-4 space-y-0.5 text-[11px] break-words">
                      {folderIdentityErrors.map((msg, i) => (
                        <li key={i}>{msg}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {missingFiles.length > 0 && (
                  <div
                    role="alert"
                    data-testid="drive-pull-missing-files"
                    className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 rounded-lg text-red-900 dark:text-red-200 space-y-1"
                  >
                    <p className="font-semibold">Missing Archive Files ({missingFiles.length})</p>
                    <ul className="list-disc pl-4 space-y-0.5 font-mono text-[11px] break-all">
                      {missingFiles.map((file, i) => (
                        <li key={i}>{file}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {checksumFailures.length > 0 && (
                  <div
                    role="alert"
                    data-testid="drive-pull-checksum-failures"
                    className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 rounded-lg text-red-900 dark:text-red-200 space-y-1"
                  >
                    <p className="font-semibold">Checksum Failures ({checksumFailures.length})</p>
                    <ul className="list-disc pl-4 space-y-0.5 text-[11px] break-words">
                      {checksumFailures.map((cf, i) => (
                        <li key={i}>
                          <span className="font-mono font-medium">{cf.path}</span>: {cf.reason}
                          {cf.expected ? ` (expected ${cf.expected.slice(0, 12)}…, got ${(cf.actual ?? 'none').slice(0, 12)}…)` : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {drivePullResult.errors.length > 0 && (
                  <div
                    role="alert"
                    data-testid="drive-pull-recovery-errors"
                    className="p-2.5 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 rounded-lg text-red-900 dark:text-red-200 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold">
                        Recovery Errors ({drivePullResult.errors.length})
                      </span>
                      <button
                        type="button"
                        disabled={isPullingGoogleDrive}
                        onClick={() => void handleExecuteDrivePull('apply')}
                        className="h-7 px-3 bg-red-700 hover:bg-red-800 text-white rounded-md font-medium cursor-pointer disabled:opacity-50"
                      >
                        Retry Pull
                      </button>
                    </div>
                    <ul className="list-disc pl-4 space-y-0.5 text-[11px] break-words">
                      {drivePullResult.errors.map((errItem, i) => (
                        <li key={i}>
                          <span className="font-mono font-medium">{errItem.collection}</span>: {errItem.error}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      )}
    </div>
  );

  const handleGmailEmailAction = async (
    mode: 'connect' | 'disconnect',
    reconnectSenderId?: string
  ) => {
    if (isDemoMode) {
      onRequireAuth?.('Email Provider Integration (Gmail / SMTP)');
      return;
    }
    if (mode === 'connect' && workspaceLocked) return;
    setIntegrationError(null);
    setIntegrationNotice(null);
    setOauthSetupGuide(null);
    setConnectingGmailSender(true);
    try {
      if (mode === 'connect') {
        const res = await connectGmailEmailSenderPopup({
          workspaceId: workspace?.id,
          senderId: reconnectSenderId,
          label: senderLabelInput.trim() || undefined,
        });
        setSenderLabelInput('');
        onChangeEmailProvider?.('gmail');
        await refreshConnectedSenders();
        setIntegrationNotice(
          res.accountEmail
            ? `Connected Gmail sender account (${res.accountEmail}).`
            : 'Connected Gmail sender account.'
        );
      } else {
        await revokeGoogleWorkspaceAccess();
        setIntegrationNotice('Disconnected legacy Gmail session token.');
      }
      scheduleNoticeClear(() => setIntegrationNotice(null), 4000);
    } catch (err) {
      if (err instanceof OAuthSetupRequiredError) {
        setOauthSetupGuide({
          provider: err.provider,
          redirectUri: err.redirectUri,
          requiredSecrets: err.requiredSecrets,
        });
      }
      setIntegrationError(
        err instanceof Error ? err.message : 'Unable to update Gmail connection.'
      );
    } finally {
      setConnectingGmailSender(false);
    }
  };

  const handleTestSenderConnection = async (sender: EmailSenderAccountPublic) => {
    setIntegrationError(null);
    setIntegrationNotice(null);
    setTestingSenderId(sender.id);
    try {
      const res = await testEmailSender(sender.id, workspace?.id);
      await refreshConnectedSenders();
      if (res.ok) {
        setIntegrationNotice(`Connection verified for ${sender.email} (${sender.provider.toUpperCase()}).`);
      } else {
        setIntegrationError(res.error || `Connection test failed for ${sender.email}.`);
      }
      scheduleNoticeClear(() => setIntegrationNotice(null), 4000);
    } catch (err) {
      setIntegrationError(err instanceof Error ? err.message : 'Unable to verify sender connection.');
    } finally {
      setTestingSenderId(null);
    }
  };

  const handleSetDefaultSender = async (sender: EmailSenderAccountPublic) => {
    setIntegrationError(null);
    setSenderBusyId(sender.id);
    try {
      await setDefaultEmailSender(sender.id, workspace?.id);
      onChangeEmailProvider?.(sender.provider);
      await refreshConnectedSenders();
      setIntegrationNotice(`${sender.email} is now the default workspace sender.`);
      scheduleNoticeClear(() => setIntegrationNotice(null), 3500);
    } catch (err) {
      setIntegrationError(err instanceof Error ? err.message : 'Unable to set default sender.');
    } finally {
      setSenderBusyId(null);
    }
  };

  const handleDisconnectStoredSender = async (sender: EmailSenderAccountPublic) => {
    setIntegrationError(null);
    setSenderBusyId(sender.id);
    try {
      await deleteEmailSender(sender.id, workspace?.id);
      await refreshConnectedSenders();
      setIntegrationNotice(`Disconnected ${sender.email} and purged encrypted credentials.`);
      scheduleNoticeClear(() => setIntegrationNotice(null), 4000);
    } catch (err) {
      setIntegrationError(err instanceof Error ? err.message : 'Unable to disconnect sender.');
    } finally {
      setSenderBusyId(null);
    }
  };

  const handleReconnectStoredSender = (sender: EmailSenderAccountPublic) => {
    if (sender.provider === 'gmail') {
      void handleGmailEmailAction('connect', sender.id);
      return;
    }
    onChangeEmailProvider?.('smtp');
    setSmtpEditingSenderId(sender.id);
    setSmtpPreset(sender.smtpPreset || 'custom');
    setSmtpHost(sender.smtpHost || '');
    setSmtpPort(sender.smtpPort || 587);
    setSmtpFromEmail(sender.email);
    setSmtpFromName(sender.fromName);
    setSmtpLabel(sender.label);
    setIntegrationNotice(`Update app password below to reconnect ${sender.email}.`);
  };

  const handleCopyCallbackUri = async (uri: string) => {
    try {
      await navigator.clipboard.writeText(uri);
      setCopiedCallbackUri(true);
      scheduleNoticeClear(() => setCopiedCallbackUri(false), 2500);
    } catch {
      // Clipboard may be unavailable
    }
  };

  return (
    <div className="w-full max-w-none space-y-4">
      <SectionHeader
        flushTop
        sticky
        icon={SlidersHorizontal}
        title="Settings"
        subtitle="Workspace preferences, connected storage, email accounts, security, and integrations"
        testId="settings-section-header"
      >
        <div
          role="tablist"
          aria-label="Settings sections"
          data-testid="settings-tab-bar"
          className="flex items-stretch overflow-x-auto no-scrollbar border-t border-slate-100 dark:border-[#1E293B]"
        >
          {visibleTabs.map((tab) => {
            const Icon = tab.icon;
            const active = currentTab === tab.id;
            const countLabel =
              tab.id === 'trash' && trashedItems.length > 0 ? ` (${trashedItems.length})` : '';
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`settings-tab-${tab.id}`}
                onClick={() => selectTab(tab.id)}
                className={`min-h-[42px] flex-none md:flex-1 px-3.5 py-2 text-xs font-medium inline-flex items-center justify-center text-center gap-1.5 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 ${
                  active
                    ? 'border-blue-600 dark:border-blue-400 text-blue-700 dark:text-blue-400 bg-blue-50/40 dark:bg-[#161F30]'
                    : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-50 dark:hover:bg-[#161F30]/60'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span className="tabular-nums">
                  {tab.label}
                  {countLabel}
                </span>
              </button>
            );
          })}
        </div>
      </SectionHeader>

      {/* Unpaid / Expired Notice inside Settings */}
      {workspaceLocked && (
        <div
          data-testid="settings-pass-locked-banner"
          className="bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="min-w-0 space-y-1">
            <p className="text-xs font-semibold text-amber-950 dark:text-amber-200 flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 shrink-0" />
              <span>Workspace Pass Required for CRM Features, Storage Sync &amp; Team Management</span>
            </p>
            <p className="text-xs text-amber-900 dark:text-amber-200/85 leading-relaxed">
              General settings, read-only BYOS storage status, and Security &amp; Account Deletion remain accessible while locked. If you connected Google Drive or a Local Folder before expiry, your files remain accessible directly inside your own Drive or Folder.
            </p>
          </div>
          {goBilling && (
            <button
              type="button"
              data-testid="settings-unlock-billing-btn"
              onClick={() => goBilling()}
              className="h-9 px-3.5 bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500 text-white text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-center"
            >
              Open Pricing &amp; Billing
            </button>
          )}
        </div>
      )}

      {/* TAB 1: GENERAL & WORKSPACE */}
      {currentTab === 'general' && (
        <div className="space-y-6" role="tabpanel" aria-label="General & Workspace">
          {/* Business Profile */}
          <form
            onSubmit={handleSaveWorkspace}
            className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 sm:p-6 space-y-4"
          >
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                Business Workspace Profile
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Configure reporting currency and monthly closed-won revenue target
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Workspace Name
                </label>
                <input
                  type="text"
                  required
                  maxLength={FIELD_LIMITS.workspaceName}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full h-9 px-3 text-sm bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-blue-600 dark:focus:border-blue-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">Industry</label>
                <input
                  type="text"
                  required
                  maxLength={FIELD_LIMITS.industry}
                  value={industry}
                  onChange={(e) => setIndustry(e.target.value)}
                  className="w-full h-9 px-3 text-sm bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-blue-600 dark:focus:border-blue-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Company Base Currency
                </label>
                <CurrencySelector
                  value={currency}
                  baseCurrency={workspace?.baseCurrency || workspace?.currency || currency}
                  disabled={!allowTeamManagement}
                  ariaLabel="Company Base Currency"
                  onChange={(nextCode) => setCurrency(nextCode)}
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Monthly Revenue Goal ({currency})
                </label>
                <input
                  type="number"
                  min={0}
                  step={getCurrencyStep(currency)}
                  placeholder={getCurrencyPlaceholder(currency)}
                  value={monthlyGoal}
                  onChange={(e) => setMonthlyGoal(e.target.value)}
                  className="w-full h-9 px-3 text-sm font-mono tabular-nums bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:border-blue-600 dark:focus:border-blue-500"
                />
              </div>
            </div>

            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-emerald-700 dark:text-emerald-400 font-medium">
                {savedNotice ? 'Workspace settings updated.' : ''}
              </span>
              <button
                type="submit"
                disabled={savingWs}
                className="h-9 px-4 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-60 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
              >
                {savingWs ? 'Saving...' : 'Save Workspace'}
              </button>
            </div>
          </form>

          {!workspaceLocked && (
            <>
              {/* 1-Click Industry Blueprints */}
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display flex items-center gap-2">
                  <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <span>1-Click Industry Blueprints</span>
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Configure multi-pipeline stages, custom fields, and channel templates for your business model
                </p>
              </div>
            </div>

            {blueprintNotice && (
              <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-300">
                {blueprintNotice}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              {INDUSTRY_BLUEPRINTS.map((bp) => {
                const isApplying = applyingBlueprintId === bp.id;
                return (
                  <div
                    key={bp.id}
                    className="p-4 border border-slate-200 dark:border-[#1E293B] rounded-xl bg-slate-50/70 dark:bg-[#161F30] flex flex-col justify-between gap-3"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{bp.name}</h3>
                        <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          {bp.pipelines.length} pipelines
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">{bp.tagline}</p>
                      <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                        Includes: {bp.customFields.map((f) => f.label).join(', ')} ·{' '}
                        {bp.starterCampaigns[0]?.kind}
                      </p>
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={isApplying || workspaceLocked}
                        onClick={() => handleApplyBlueprint(bp)}
                        className="h-9 px-3 text-xs font-medium text-blue-700 dark:text-blue-300 bg-white dark:bg-[#0F1623] border border-blue-200 dark:border-blue-800/70 hover:bg-blue-50 dark:hover:bg-blue-950/50 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        {isApplying ? 'Applying...' : 'Apply Blueprint'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Single-source link to canonical Pipeline Stage Architect inside Pipeline */}
          <div className="bg-white dark:bg-[#0F1623] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] p-5 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-[#F8FAFC] font-display">
                Pipeline Stages &amp; Probabilities
              </h2>
              <p className="text-xs text-[#475569] dark:text-[#94A3B8] mt-0.5">
                Stage order, names, forecast probabilities, and won/lost outcomes are managed directly inside the Pipeline view to keep one source of truth.
              </p>
            </div>
            {onNavigatePipeline && (
              <button
                type="button"
                data-testid="settings-open-pipeline-architect-btn"
                onClick={onNavigatePipeline}
                className="h-9 px-4 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-[6px] cursor-pointer shrink-0"
              >
                Open Pipeline View
              </button>
            )}
          </div>

          {/* Drag-and-Drop Custom Fields Builder */}
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                  Custom Fields Builder (Drag &amp; Drop)
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Add bespoke fields to Contacts, Companies, or Deals — rendered in forms and record drawers
                </p>
              </div>

              <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-[#161F30] rounded-lg self-start">
                {(
                  [
                    { id: 'deal', label: 'Deals' },
                    { id: 'contact', label: 'Contacts' },
                    { id: 'company', label: 'Companies' },
                  ] as const
                ).map((entity) => (
                  <button
                    key={entity.id}
                    type="button"
                    onClick={() => setFieldEntityTab(entity.id)}
                    className={`px-3 py-1 text-xs font-medium rounded-md whitespace-nowrap shrink-0 cursor-pointer ${
                      fieldEntityTab === entity.id
                        ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    {entity.label}
                  </button>
                ))}
              </div>
            </div>

            <form
              onSubmit={handleAddCustomField}
              className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg p-3"
            >
              <input
                type="text"
                required
                disabled={workspaceLocked}
                placeholder="Field label (e.g. Contract Term, Budget Tier)..."
                value={newFieldLabel}
                onChange={(e) => setNewFieldLabel(e.target.value)}
                maxLength={80}
                className="sm:col-span-4 h-9 px-3 text-sm bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg"
              />
              <select
                value={newFieldType}
                disabled={workspaceLocked}
                onChange={(e) => setNewFieldType(e.target.value as CustomFieldType)}
                className="sm:col-span-3 h-9 px-2.5 text-sm bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-lg"
              >
                <option value="text">Text</option>
                <option value="number">Number</option>
                <option value="currency">Currency</option>
                <option value="date">Date</option>
                <option value="email">Email</option>
                <option value="phone">Phone</option>
                <option value="select">Dropdown Options</option>
              </select>
              {newFieldType === 'select' ? (
                <input
                  type="text"
                  disabled={workspaceLocked}
                  placeholder="Comma options: Gold, Silver"
                  value={newFieldOptions}
                  onChange={(e) => setNewFieldOptions(e.target.value)}
                  className="sm:col-span-3 h-9 px-3 text-xs bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg"
                />
              ) : (
                <div className="sm:col-span-3 flex items-center text-xs text-slate-400 dark:text-slate-500 px-2">
                  Standard {newFieldType} input
                </div>
              )}
              <button
                type="submit"
                disabled={workspaceLocked}
                className="sm:col-span-2 h-9 px-3 bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-medium rounded-lg inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Field</span>
              </button>
            </form>

            {filteredFields.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                No custom fields configured for {fieldEntityTab}s yet.
              </p>
            ) : (
              <div className="space-y-2">
                {filteredFields.map((field) => (
                  <div
                    key={field.id}
                    draggable={!workspaceLocked}
                    onDragStart={() => setDragFieldId(field.id)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => handleFieldDrop(field.id)}
                    className="flex items-center justify-between gap-3 p-3 bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <GripVertical className="w-4 h-4 text-slate-400 cursor-grab shrink-0" />
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">{field.label}</p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                          Type: {field.type}
                          {field.type === 'select' && field.options.length > 0
                            ? ` · Options: ${field.options.join(', ')}`
                            : ''}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={workspaceLocked}
                      onClick={() => handleDeleteField(field.id)}
                      aria-label={`Delete ${field.label}`}
                      className="p-1.5 text-slate-400 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-40 cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Data Portability Snapshot (Hidden export when unpaid/expired per spec) */}
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
                  <span>Workspace JSON Snapshot</span>
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                  {workspaceLocked
                    ? 'Active workspace pass required to export or restore CRM snapshots.'
                    : `Download or restore a single portable JSON snapshot (${deals.length} deals currently loaded).`}
                </p>
              </div>
              {!workspaceLocked && (
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleExportFullBackup}
                    className="h-9 px-3.5 bg-slate-900 hover:bg-slate-800 dark:bg-[#161F30] dark:hover:bg-[#1E293B] dark:border dark:border-[#1E293B] text-white text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Export Full Backup (.json)</span>
                  </button>

                  <label className="h-9 px-3.5 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] text-slate-700 dark:text-slate-100 text-xs font-medium rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Restore Snapshot</span>
                    <input
                      type="file"
                      accept=".json,application/json"
                      className="hidden"
                      onChange={(e) => handleSelectBackupFile(e.target.files?.[0])}
                    />
                  </label>
                </div>
              )}
            </div>

            {workspaceLocked && (
              <p className="text-xs text-slate-600 dark:text-slate-300 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg p-3 leading-relaxed">
                If you connected Google Drive or a Local Folder before expiry, your files remain directly accessible inside your own Drive or Folder. Purchase a pass in Pricing &amp; Billing to unlock workspace sync and exports.
              </p>
            )}

            {backupError && (
              <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 rounded-lg text-xs text-red-700 dark:text-red-300">
                {backupError}
              </div>
            )}

            {backupNotice && (
              <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-300">
                {backupNotice}
              </div>
            )}

            {pendingRestore && !workspaceLocked && (
              <div className="p-4 bg-amber-50/70 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 rounded-xl space-y-3">
                <div className="text-xs text-amber-950 dark:text-amber-100">
                  <p className="font-semibold">
                    Ready to restore &ldquo;{pendingRestore.workspace.name}&rdquo;
                  </p>
                  <p className="mt-1 font-mono tabular-nums text-amber-900 dark:text-amber-200/90">
                    {(pendingRestore.companies || []).length} companies ·{' '}
                    {(pendingRestore.contacts || []).length} contacts ·{' '}
                    {(pendingRestore.deals || []).length} deals ·{' '}
                    {(pendingRestore.activities || []).length} activities ·{' '}
                    {(pendingRestore.quotes || []).length} quotes
                  </p>
                  <p className="mt-1 text-amber-800 dark:text-amber-200/80">
                    Restoring replaces current workspace records with this snapshot.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={restoring}
                    onClick={handleConfirmRestore}
                    className="h-9 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    {restoring ? 'Restoring Snapshot...' : 'Confirm & Restore Workspace'}
                  </button>
                  <button
                    type="button"
                    disabled={restoring}
                    onClick={() => setPendingRestore(null)}
                    className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-amber-100 dark:hover:bg-amber-900/40 rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
              </div>
            </>
          )}

          {/* Danger Zone: Workspace Deletion (Company Admin Only) */}
          {!workspaceLocked && allowWorkspaceDeletion && onDeleteWorkspace && (
            <div
              data-testid="settings-danger-zone"
              className="bg-white dark:bg-[#0F1623] border border-red-200 dark:border-red-900/70 rounded-xl p-5 sm:p-6 space-y-4"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
                <div>
                  <h2 className="text-base font-semibold text-red-900 dark:text-red-300 font-display">
                    Danger Zone · Delete Workspace
                  </h2>
                  <p className="text-xs text-red-700 dark:text-red-300/85 mt-0.5">
                    Permanently deletes this workspace cache and removes workspace records. Type{' '}
                    <span className="font-mono font-semibold">DELETE</span> to confirm.
                  </p>
                </div>
              </div>
              <label className="flex items-start gap-2 text-xs text-red-900 dark:text-red-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={deleteFullAccount}
                  onChange={(e) => setDeleteFullAccount(e.target.checked)}
                  className="mt-0.5 rounded border-red-300 dark:border-red-700 text-red-600 focus:ring-red-500"
                />
                <span>
                  Also permanently delete my Firebase login account and user profile (erases Auth login, memberships, and cached workspace data).
                </span>
              </label>
              <div className="flex flex-wrap items-center gap-2.5">
                <input
                  type="text"
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  placeholder="Type DELETE to confirm"
                  className="h-9 px-3 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-red-200 dark:border-red-800/70 rounded-lg w-full sm:w-48 focus:outline-none focus:border-red-500"
                />
                <button
                  type="button"
                  disabled={deleteConfirmText !== 'DELETE' || deletingWorkspace}
                  onClick={async () => {
                    setDeletingWorkspace(true);
                    try {
                      await onDeleteWorkspace({ deleteAuthAccount: deleteFullAccount });
                    } finally {
                      setDeletingWorkspace(false);
                    }
                  }}
                  className="h-9 px-4 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-40 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {deletingWorkspace
                    ? 'Deleting...'
                    : deleteFullAccount
                      ? 'Delete Account & Workspace Permanently'
                      : 'Delete Workspace Permanently'}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: BYOS STORAGE */}
      {currentTab === 'byos' && (
        <div className="space-y-6" role="tabpanel" aria-label="BYOS Storage">
          <div
            data-testid="settings-integrations-card"
            className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 sm:p-6 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display flex items-center gap-2">
                  <Cloud className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <span>Bring Your Own Storage (BYOS)</span>
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  PostgreSQL is your primary CRM database. Optional customer-owned cloud archival (Google Drive) can be configured here.
                </p>
              </div>
              <span className="text-xs font-mono text-slate-600 dark:text-slate-400">
                Sync status:{' '}
                {isDemoMode
                  ? 'Sample Demo Vault'
                  : workspaceLocked
                    ? 'Locked'
                    : activeStorageProvider === 'none'
                      ? syncUiState?.postgresAvailable === false
                        ? 'postgres-unavailable'
                        : 'postgresql-connected'
                      : syncStatus}
              </span>
            </div>

            {!isDemoMode &&
              (!workspace?.storageConnected || activeStorageProvider === 'none') && (
                syncUiState &&
                (!syncUiState.postgresAvailable ||
                  Boolean(syncUiState.restoreError) ||
                  (syncUiState.pendingMemoryDraftsCount ?? 0) > 0) ? (
                  <div
                    role="alert"
                    data-testid="settings-postgres-unavailable-notice"
                    className="p-4 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/70 rounded-xl text-xs text-rose-950 dark:text-rose-200 flex flex-wrap items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <p className="font-semibold flex items-center gap-1.5">
                        <Database className="w-3.5 h-3.5 text-rose-600 dark:text-rose-400 shrink-0" />
                        <span>Unable to connect to your CRM database. Changes have not been confirmed as saved.</span>
                      </p>
                      <p className="text-rose-900 dark:text-rose-200/85 leading-relaxed">
                        {syncUiState.restoreError ||
                          'PostgreSQL is currently unreachable. Any unsaved edits are held only temporarily in browser memory.'}
                      </p>
                    </div>
                    {onRetrySync && (
                      <button
                        type="button"
                        onClick={() => void onRetrySync()}
                        className="h-8 px-3 bg-rose-700 hover:bg-rose-800 text-white font-semibold rounded-lg cursor-pointer shrink-0"
                      >
                        Retry Connection
                      </button>
                    )}
                  </div>
                ) : (
                  <div
                    role="status"
                    data-testid="settings-postgres-primary-notice"
                    className="p-4 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-xl text-xs text-emerald-950 dark:text-emerald-200 space-y-1"
                  >
                    <p className="font-semibold flex items-center gap-1.5">
                      <Database className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                      <span>Your CRM data is securely stored in PostgreSQL.</span>
                    </p>
                    <p className="text-emerald-900 dark:text-emerald-200/85 leading-relaxed">
                      Your changes are saved directly to your database and remain available across browser refreshes and devices. Personal cloud archival (Google Drive) is optional and currently disconnected.
                    </p>
                  </div>
                )
              )}

            {!isDemoMode &&
              migrationState &&
              migrationState.status !== 'completed' && (
                <div
                  role="status"
                  data-testid="settings-migration-status"
                  className="p-4 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/70 rounded-xl text-xs text-blue-950 dark:text-blue-200 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="space-y-0.5 min-w-0">
                    <p className="font-semibold">
                      {migrationState.status === 'uploading' || migrationState.status === 'validating'
                        ? 'Synchronizing CRM data to your storage provider...'
                        : migrationState.status === 'conflict'
                          ? 'Storage sync found an existing remote copy'
                          : 'Storage synchronization needs attention'}
                    </p>
                    <p className="text-blue-900 dark:text-blue-200/85">
                      Confirmed {migrationState.completedRecords ?? 0} of {migrationState.totalRecords ?? 0} records (batch{' '}
                      {Math.max(0, (migrationState.lastConfirmedBatchIndex ?? -1) + 1)} of {Math.max(1, migrationState.totalBatches)}).
                      {migrationState.lastError ? ` ${migrationState.lastError}` : ''}
                    </p>
                  </div>
                  {migrationState.status !== 'uploading' && migrationState.status !== 'validating' && (
                    <button
                      type="button"
                      disabled={retryingByosSync || workspaceLocked}
                      onClick={() => void (onRetryByosSync ? onRetryByosSync() : actions.retryByosSync())}
                      className="h-8 px-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-semibold rounded-lg cursor-pointer shrink-0"
                    >
                      {retryingByosSync ? 'Verifying...' : 'Retry Verification'}
                    </button>
                  )}
                </div>
              )}

            {!isDemoMode &&
              (syncStatus === 'quota-exceeded' ||
                (Boolean(workspace?.storageConnected) &&
                  activeStorageProvider !== 'none' &&
                  (syncStatus === 'conflict' || syncStatus === 'read-only'))) && (
                <div
                  role="alert"
                  data-testid="settings-byos-error-banner"
                  className="p-3.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800/70 rounded-xl text-xs text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    {syncStatus === 'conflict'
                      ? 'Another device or session updated your remote storage file first. Review the saved copies below or retry sync.'
                      : syncStatus === 'read-only'
                        ? 'Your selected folder or storage permission is read-only. Reconnect with write access.'
                        : 'Your browser storage is running low. Connect your storage provider and synchronize your data before continuing to create more records.'}
                  </span>
                  <button
                    type="button"
                    disabled={retryingByosSync}
                    onClick={() => void (onRetryByosSync ? onRetryByosSync() : actions.retryByosSync())}
                    className="h-8 px-3 bg-amber-900 hover:bg-amber-800 dark:bg-amber-700 dark:hover:bg-amber-600 text-white font-semibold rounded-lg cursor-pointer"
                  >
                    {retryingByosSync ? 'Retrying...' : 'Retry Sync'}
                  </button>
                </div>
              )}

            {integrationError && (
              <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 rounded-lg text-xs text-red-700 dark:text-red-300">
                {integrationError}
              </div>
            )}

            {integrationNotice && (
              <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-300">
                {integrationNotice}
              </div>
            )}

            {storageQuotaWarning?.exceeded && (
              <div
                role="alert"
                data-testid="settings-quota-warning"
                className="p-4 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 rounded-xl text-xs text-red-900 dark:text-red-200 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="space-y-0.5 min-w-0">
                  <p className="font-semibold">Browser Storage Running Low</p>
                  <p className="text-red-800 dark:text-red-300">
                    {storageQuotaWarning.message ||
                      'Your browser storage is running low. Connect your storage provider and synchronize your data before continuing to create more records.'}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={handleExportFullBackup}
                    className="h-8 px-3 bg-white dark:bg-[#0F1623] border border-red-200 dark:border-red-800/70 hover:bg-red-100 dark:hover:bg-red-900/40 text-red-900 dark:text-red-200 font-medium rounded-lg cursor-pointer"
                  >
                    Export Backup
                  </button>
                  <button
                    type="button"
                    onClick={() => void actions.dismissStorageQuotaWarning()}
                    className="h-8 px-2.5 text-red-700 dark:text-red-300 hover:text-red-950 dark:hover:text-red-100 font-medium cursor-pointer"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {!isDemoMode && pendingSyncCount > 0 && (
              <div
                data-testid="settings-pending-sync-banner"
                className="p-3 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800/70 rounded-lg text-xs text-blue-950 dark:text-blue-200 flex flex-wrap items-center justify-between gap-2"
              >
                <span>
                  <strong className="font-mono">{pendingSyncCount}</strong> unconfirmed CRM edit{pendingSyncCount === 1 ? '' : 's'} detected from a previous session — review and explicitly retry once PostgreSQL and Google Drive are verified.
                </span>
                <span className="text-[11px] text-blue-700 dark:text-blue-300">
                  Online-only: CRM saves require live PostgreSQL confirmation and never auto-upload offline edits.
                </span>
              </div>
            )}

            {!isDemoMode && conflictCopies.length > 0 && (
              <div
                data-testid="settings-conflict-copies"
                className="p-4 bg-amber-50/70 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 rounded-xl space-y-3"
              >
                <div>
                  <h3 className="text-xs font-semibold text-amber-950 dark:text-amber-200">
                    Sync Conflict Copies ({conflictCopies.length})
                  </h3>
                  <p className="text-xs text-amber-900 dark:text-amber-200/85 mt-0.5">
                    Diverging edits were detected during BYOS cloud sync. The latest revision was kept active and the displaced version is preserved below.
                  </p>
                </div>
                <div className="divide-y divide-amber-200/70 dark:divide-amber-800/40 bg-white dark:bg-[#0F1623] border border-amber-200 dark:border-amber-800/70 rounded-lg px-3">
                  {conflictCopies.map((copy) => {
                    const busy = conflictBusyId === copy.id;
                    return (
                      <div
                        key={copy.id}
                        className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-slate-900 dark:text-slate-100 truncate">
                            {copy.reason} ({copy.source === 'local' ? 'Displaced Local Copy' : 'Displaced Remote Copy'})
                          </p>
                          <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                            {new Date(copy.savedAt).toLocaleString()} · {copy.snapshot.contacts.length} contacts · {copy.snapshot.deals.length} deals
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => downloadWorkspaceBackup(copy.snapshot)}
                            className="h-8 px-2.5 bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#1E293B] text-slate-700 dark:text-slate-100 font-medium rounded-md cursor-pointer"
                          >
                            Download JSON
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={async () => {
                              setConflictBusyId(copy.id);
                              try {
                                await actions.restoreConflictCopy(copy.id);
                                setIntegrationNotice('Restored conflict copy snapshot.');
                              } finally {
                                setConflictBusyId(null);
                              }
                            }}
                            className="h-8 px-2.5 bg-amber-900 hover:bg-amber-950 dark:bg-amber-700 dark:hover:bg-amber-600 text-white font-medium rounded-md cursor-pointer disabled:opacity-50"
                          >
                            {busy ? 'Restoring...' : 'Restore Copy'}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void actions.dismissConflictCopy(copy.id)}
                            className="h-8 px-2 text-slate-500 dark:text-slate-400 hover:text-red-700 dark:hover:text-red-400 font-medium cursor-pointer"
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {!isDemoMode && byosSyncPaused && (
              <div
                role="status"
                data-testid="settings-byos-sync-paused"
                className="p-4 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 rounded-xl text-xs text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                  <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
                  <div className="min-w-0">
                    <p className="font-semibold text-amber-950 dark:text-amber-100">
                      Cloud sync paused — click Retry Sync to load your existing{' '}
                      <span className="font-mono">{DRIVE_FOLDER_NAME}</span>
                    </p>
                    {byosSyncPausedReason && (
                      <p className="text-amber-900 dark:text-amber-200/85 mt-0.5 leading-relaxed">
                        {byosSyncPausedReason} · Existing cloud data stays protected until verified.
                      </p>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={retryingByosSync || workspaceLocked}
                  data-testid="settings-retry-byos-sync-btn"
                  onClick={() => void (onRetryByosSync ? onRetryByosSync() : actions.retryByosSync())}
                  className="h-9 px-3.5 bg-amber-900 hover:bg-amber-950 dark:bg-amber-700 dark:hover:bg-amber-600 disabled:opacity-60 text-white text-xs font-semibold rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${retryingByosSync ? 'animate-spin' : ''}`} />
                  <span>{retryingByosSync ? 'Retrying Sync...' : 'Retry Sync'}</span>
                </button>
              </div>
            )}

            {oauthSetupGuide && (
              <div className="p-4 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 rounded-xl space-y-2 text-xs text-amber-950 dark:text-amber-200">
                <p className="font-semibold">
                  One-Time Google Cloud Console OAuth Setup Required
                </p>
                <p className="text-amber-900 dark:text-amber-200/85">
                  Add{' '}
                  <span className="font-mono font-semibold">
                    {oauthSetupGuide.requiredSecrets.join(' + ')}
                  </span>{' '}
                  in environment secrets and register this exact Redirect URI:
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="px-2.5 py-1 bg-white dark:bg-[#0F1623] border border-amber-200 dark:border-amber-800/70 text-slate-900 dark:text-slate-100 rounded-md font-mono text-xs break-all">
                    {oauthSetupGuide.redirectUri}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyCallbackUri(oauthSetupGuide.redirectUri)}
                    className="h-8 px-2.5 bg-amber-900 hover:bg-amber-800 dark:bg-amber-700 dark:hover:bg-amber-600 text-white rounded-md font-medium inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Copy className="w-3 h-3" />
                    <span>{copiedCallbackUri ? 'Copied' : 'Copy URL'}</span>
                  </button>
                </div>
              </div>
            )}

            {workspaceLocked ? (
              <div
                data-testid="byos-locked-readonly-status"
                className="space-y-4"
              >
                <div className="p-4 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-xl grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
                  <div>
                    <p className="text-slate-500 dark:text-slate-400 font-medium">Selected Storage Provider</p>
                    <p className="mt-1 font-semibold text-slate-900 dark:text-slate-100 capitalize">
                      {activeStorageProvider === 'google-drive'
                        ? 'Google Drive'
                        : activeStorageProvider === 'local-folder'
                          ? 'Local Folder'
                          : 'Not Connected (Local Cache)'}
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500 dark:text-slate-400 font-medium">Connection Status</p>
                    <p className="mt-1 font-mono font-semibold text-amber-800 dark:text-amber-300">
                      Read-Only · Sync Locked
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500 dark:text-slate-400 font-medium">BYOS Folder Access</p>
                    <p className="mt-1 text-slate-700 dark:text-slate-300">
                      Accessible directly inside your own storage provider
                    </p>
                  </div>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  Modifying BYOS connections or triggering workspace snapshots requires an active workspace pass. Any files synced to your own Google Drive or Local Folder remain directly accessible in your storage account.
                </p>
              </div>
            ) : (
              <>
                {!allowStorageManagement && !isDemoMode && (
                  <div className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 rounded-lg text-xs text-amber-900 dark:text-amber-200 flex items-center gap-2">
                    <Lock className="w-3.5 h-3.5 shrink-0" />
                    <span>Only your workspace Company Admin can change BYOS storage connections.</span>
                  </div>
                )}

                {renderByosRowsSection()}
              </>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: VEYLO AI & INTEGRATIONS */}
      {!workspaceLocked && currentTab === 'byok' && (
        <div className="space-y-6" role="tabpanel" aria-label="Veylo AI & Integrations">
          {/* Managed Veylo AI Credits & Access */}
          <div
            data-testid="settings-ai-models-card"
            className="bg-white dark:bg-[#0F1623] border border-[#E2E8F0] dark:border-[#1E293B] rounded-[8px] p-5 sm:p-6 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-[#F8FAFC] font-display flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-[#2563EB] dark:text-[#3B82F6]" />
                  <span>{VEYLO_AI_BRAND_NAME} Credits &amp; Workspace Controls</span>
                </h2>
                <p className="text-xs text-[#475569] dark:text-[#94A3B8] mt-0.5">
                  Built-in managed AI for chat, note capture, voice transcription, outreach drafts, quotes, invoices, briefings, lead qualification, and CSV column suggestions. No external keys required.
                </p>
              </div>
              {aiSavedNotice && (
                <span className="text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 px-2.5 py-1 rounded-[6px] border border-emerald-200 dark:border-emerald-800/60">
                  {aiSavedNotice}
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30]">
                <p className="text-[11px] font-medium text-[#475569] dark:text-[#94A3B8]">
                  Available Requests
                </p>
                <p className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-[#F8FAFC] mt-1">
                  {aiStatusLoading ? '…' : formatAiTaskBalanceText(aiStatus)}
                </p>
              </div>
              {accessContext.isCompanyAdmin && (
                <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30]">
                  <p className="text-[11px] font-medium text-[#475569] dark:text-[#94A3B8]">
                    Admin Lifetime Free
                  </p>
                  <p className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-[#F8FAFC] mt-1">
                    {aiStatusLoading
                      ? '…'
                      : `${aiStatus?.freeRemaining ?? aiStatus?.starterRemaining ?? 0} / ${aiStatus?.freeTotalGranted ?? aiStatus?.starterTotalGranted ?? 0}`}
                  </p>
                </div>
              )}
              <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30]">
                <p className="text-[11px] font-medium text-[#475569] dark:text-[#94A3B8]">
                  {accessContext.isCompanyAdmin ? 'Purchased & Allocated' : 'Personal Paid & Assigned'}
                </p>
                <p className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-[#F8FAFC] mt-1">
                  {aiStatusLoading
                    ? '…'
                    : (aiStatus?.purchasedRemaining ?? 0) + (aiStatus?.allocatedRemaining ?? 0)}
                </p>
              </div>
              <div className="p-3.5 rounded-[8px] border border-[#E2E8F0] dark:border-[#1E293B] bg-[#F1F5F9] dark:bg-[#161F30]">
                <p className="text-[11px] font-medium text-[#475569] dark:text-[#94A3B8]">
                  Lifetime Used
                </p>
                <p className="text-lg font-semibold font-mono tabular-nums text-slate-900 dark:text-[#F8FAFC] mt-1">
                  {aiStatusLoading ? '…' : aiStatus?.totalUsed ?? 0}
                </p>
              </div>
            </div>

            {aiStatus?.aiRefundHold && (
              <div className="p-3 rounded-[6px] border border-[#E11D48]/30 bg-rose-50 dark:bg-[#4C0519]/40 text-xs text-[#E11D48] dark:text-[#FB7185]">
                Your AI wallet has an active refund/dispute shortfall hold ({aiStatus.shortfallCredits || 0} credits). AI execution is paused until reconciled.
              </div>
            )}

            {aiStatusError && (
              <div className="p-3 rounded-[6px] border border-[#E11D48]/30 bg-rose-50 dark:bg-[#4C0519]/40 text-xs text-[#E11D48] dark:text-[#FB7185]">
                {aiStatusError}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#E2E8F0] dark:border-[#1E293B]">
              <p className="text-xs text-[#475569] dark:text-[#94A3B8]">
                {accessContext.isCompanyAdmin
                  ? 'Purchasing an eligible paid subscription grants the purchasing Company Admin 5 one-time lifetime free AI requests (Staff receive 0). Manage per-staff AI access individually in Team Hub.'
                  : 'Every member has an isolated personal AI wallet. Your Company Admin controls per-staff AI access and credit allocation in Team Hub.'}
              </p>
              {accessContext.isCompanyAdmin && (
                <button
                  type="button"
                  data-testid="settings-buy-ai-credits-btn"
                  onClick={() => setShowAiTopUp(true)}
                  className="h-9 px-4 text-xs font-medium text-white bg-[#2563EB] hover:bg-[#1D4ED8] rounded-[6px] inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Buy AI Request Pack</span>
                </button>
              )}
            </div>
          </div>

          {showAiTopUp && (
            <AiTopUpModal
              workspaceId={workspace?.id || accessContext.uid || ''}
              isAdmin={accessContext.isCompanyAdmin}
              currentUid={accessContext.uid || ''}
              members={workspaceMembers}
              packs={aiStatus?.packs}
              onClose={() => setShowAiTopUp(false)}
            />
          )}

          {/* Service-Category Integrations Architecture */}
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 sm:p-6 space-y-8">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-[#1E293B]">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display flex items-center gap-2">
                  <Layers className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <span>Connected Services &amp; Integrations</span>
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Each integration connects independently by service purpose with least-privilege permissions.
                </p>
              </div>
              {oauthSetupGuide && (
                <span className="text-xs font-medium text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-1 rounded-md border border-amber-200 dark:border-amber-800/60">
                  OAuth Setup Needed
                </span>
              )}
            </div>

            {integrationError && (
              <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/70 rounded-lg text-xs text-red-700 dark:text-red-300">
                {integrationError}
              </div>
            )}

            {integrationNotice && (
              <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-300">
                {integrationNotice}
              </div>
            )}

            {oauthSetupGuide && (
              <div className="p-4 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 rounded-xl space-y-2 text-xs text-amber-950 dark:text-amber-200">
                <p className="font-semibold">
                  One-Time Google Cloud Console OAuth Setup Required
                </p>
                <p className="text-amber-900 dark:text-amber-200/85">
                  Add{' '}
                  <span className="font-mono font-semibold">
                    {oauthSetupGuide.requiredSecrets.join(' + ')}
                  </span>{' '}
                  in environment secrets and register this exact Redirect URI:
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="px-2.5 py-1 bg-white dark:bg-[#0F1623] border border-amber-200 dark:border-amber-800/70 text-slate-900 dark:text-slate-100 rounded-md font-mono text-xs break-all">
                    {oauthSetupGuide.redirectUri}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopyCallbackUri(oauthSetupGuide.redirectUri)}
                    className="h-8 px-2.5 bg-amber-900 hover:bg-amber-800 dark:bg-amber-700 dark:hover:bg-amber-600 text-white rounded-md font-medium inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Copy className="w-3 h-3" />
                    <span>{copiedCallbackUri ? 'Copied' : 'Copy URL'}</span>
                  </button>
                </div>
              </div>
            )}

            {/* B. Email Connections */}
            <div data-testid="integrations-section-email" className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                    <Mail className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <span>B. Email Connections</span>
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Independent email sender accounts used for CRM Outreach. Separate from Google Drive and Calendar permissions.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={senderLabelInput}
                    onChange={(e) => setSenderLabelInput(e.target.value)}
                    placeholder="Optional label (e.g. Sales Inbox)"
                    maxLength={80}
                    className="h-8 w-52 px-2.5 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-md"
                  />
                </div>
              </div>

              {(() => {
                const gmailSenders = emailSenders.filter((s) => s.provider === 'gmail');
                const smtpSenders = emailSenders.filter((s) => s.provider === 'smtp');
                return (
                  <div className="border border-slate-200 dark:border-[#1E293B] rounded-xl divide-y divide-slate-200 dark:divide-[#1E293B] bg-white dark:bg-[#0F1623] overflow-hidden">
                    {/* Gmail Row */}
                    <div
                      data-testid="email-row-gmail"
                      className={`p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 ${
                        activeEmailProvider === 'gmail' ? 'bg-blue-50/30 dark:bg-blue-950/15' : ''
                      }`}
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                            Gmail
                          </span>
                          {gmailSenders.length > 0 ? (
                            <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>
                                {gmailSenders.length} account{gmailSenders.length === 1 ? '' : 's'} connected ({gmailSenders[0].email})
                              </span>
                            </span>
                          ) : (
                            <span className="text-xs text-slate-500 dark:text-slate-400">
                              Not connected · gmail.send, gmail.readonly
                            </span>
                          )}
                          {activeEmailProvider === 'gmail' && (
                            <span className="text-[11px] px-2 py-0.5 rounded bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-medium">
                              Default Channel
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-600 dark:text-slate-300">
                          Send and log CRM email outreach through Google Workspace / Gmail with email-only OAuth permissions.
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        {activeEmailProvider !== 'gmail' && (
                          <button
                            type="button"
                            disabled={workspaceLocked}
                            data-testid="email-select-gmail"
                            onClick={() => onChangeEmailProvider?.('gmail')}
                            className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#1E293B] rounded-lg cursor-pointer"
                          >
                            Use Gmail
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={workspaceLocked || connectingGmailSender}
                          data-testid="connect-gmail-btn"
                          onClick={() => void handleGmailEmailAction('connect')}
                          className="h-9 px-3.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-medium rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          {connectingGmailSender
                            ? 'Connecting...'
                            : gmailSenders.length > 0
                              ? 'Add Gmail Account'
                              : 'Connect Gmail'}
                        </button>
                      </div>
                    </div>

                    {/* SMTP Row */}
                    <div
                      data-testid="email-row-smtp"
                      className={`p-4 space-y-3 ${
                        activeEmailProvider === 'smtp' ? 'bg-blue-50/30 dark:bg-blue-950/15' : ''
                      }`}
                    >
                      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                              Custom SMTP / Zoho Mail
                            </span>
                            {smtpSenders.length > 0 ? (
                              <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                <span>
                                  {smtpSenders.length} account{smtpSenders.length === 1 ? '' : 's'} configured
                                </span>
                              </span>
                            ) : (
                              <span className="text-xs text-slate-500 dark:text-slate-400">
                                {existingSmtp?.host ? existingSmtp.host : 'Server-encrypted SMTP credentials'}
                              </span>
                            )}
                            {activeEmailProvider === 'smtp' && (
                              <span className="text-[11px] px-2 py-0.5 rounded bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-medium">
                                Default Channel
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-slate-600 dark:text-slate-300">
                            Connect Zoho Mail or any TLS/STARTTLS SMTP server with server-side encrypted app password storage.
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {activeEmailProvider !== 'smtp' && (
                            <button
                              type="button"
                              disabled={workspaceLocked}
                              data-testid="email-select-smtp"
                              onClick={() => onChangeEmailProvider?.('smtp')}
                              className="h-9 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#1E293B] rounded-lg cursor-pointer"
                            >
                              Use SMTP
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={workspaceLocked}
                            data-testid="toggle-smtp-form-btn"
                            onClick={() => setSmtpExpanded((prev) => !prev)}
                            className="h-9 px-3.5 text-xs font-medium text-slate-900 dark:text-slate-100 bg-white dark:bg-[#161F30] border border-slate-300 dark:border-[#334155] hover:bg-slate-100 dark:hover:bg-[#1E293B] rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            {smtpExpanded || smtpEditingSenderId ? 'Hide SMTP Setup' : 'Configure SMTP'}
                          </button>
                        </div>
                      </div>

                      {(smtpExpanded || Boolean(smtpEditingSenderId)) && (
                        <form
                          onSubmit={handleSaveSmtpInMemory}
                          className="p-4 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-xl space-y-3 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              {smtpEditingSenderId
                                ? `Reconnect / Update SMTP Account (${smtpFromEmail})`
                                : 'Add Custom SMTP / Zoho Account (Encrypted Server-Side)'}
                            </span>
                            <div className="flex items-center gap-1.5">
                              {(['zoho-in', 'zoho-global', 'custom'] as const).map((presetKey) => (
                                <button
                                  key={presetKey}
                                  type="button"
                                  disabled={workspaceLocked}
                                  onClick={() => {
                                    setSmtpPreset(presetKey);
                                    const p = SMTP_PRESETS[presetKey];
                                    if (p.host) setSmtpHost(p.host);
                                    setSmtpPort(p.port);
                                  }}
                                  className={`px-2 py-1 rounded border cursor-pointer ${
                                    smtpPreset === presetKey
                                      ? 'bg-blue-600 text-white border-blue-600'
                                      : 'bg-white dark:bg-[#0F1623] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-[#1E293B] hover:bg-slate-50 dark:hover:bg-[#1E293B]'
                                  }`}
                                >
                                  {SMTP_PRESETS[presetKey].label}
                                </button>
                              ))}
                            </div>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                            <input
                              type="text"
                              required
                              disabled={workspaceLocked}
                              value={smtpHost}
                              onChange={(e) => setSmtpHost(e.target.value)}
                              placeholder="SMTP Host (e.g. smtp.zoho.in)"
                              className="h-9 px-2.5 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-md"
                            />
                            <select
                              value={smtpPort}
                              disabled={workspaceLocked}
                              onChange={(e) => setSmtpPort(Number(e.target.value) as 465 | 587 | 2525)}
                              className="h-9 px-2.5 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-md"
                            >
                              <option value={465}>Port 465 (TLS)</option>
                              <option value={587}>Port 587 (STARTTLS)</option>
                              <option value={2525}>Port 2525</option>
                            </select>
                            <input
                              type="email"
                              required
                              disabled={workspaceLocked}
                              value={smtpUsername}
                              onChange={(e) => setSmtpUsername(e.target.value)}
                              placeholder="SMTP Username / Email"
                              className="h-9 px-2.5 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-md"
                            />
                            <input
                              type="email"
                              disabled={workspaceLocked}
                              value={smtpFromEmail}
                              onChange={(e) => setSmtpFromEmail(e.target.value)}
                              placeholder="From Email (optional)"
                              className="h-9 px-2.5 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-md"
                            />
                            <input
                              type="text"
                              disabled={workspaceLocked}
                              value={smtpFromName}
                              onChange={(e) => setSmtpFromName(e.target.value)}
                              placeholder="From Display Name"
                              className="h-9 px-2.5 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-md"
                            />
                            <input
                              type="password"
                              required={!smtpEditingSenderId}
                              disabled={workspaceLocked}
                              value={smtpAppPassword}
                              onChange={(e) => setSmtpAppPassword(e.target.value)}
                              placeholder={smtpEditingSenderId ? 'New App Password' : 'App Password'}
                              className="h-9 px-2.5 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-md"
                            />
                            <input
                              type="text"
                              disabled={workspaceLocked}
                              value={smtpLabel}
                              onChange={(e) => setSmtpLabel(e.target.value)}
                              placeholder="Sender Label (e.g. Founder Zoho)"
                              className="h-9 px-2.5 bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-md sm:col-span-2"
                            />
                            <label className="inline-flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={smtpVerifyOnSave}
                                onChange={(e) => setSmtpVerifyOnSave(e.target.checked)}
                                className="rounded border-slate-300"
                              />
                              <span>Verify SMTP connection now</span>
                            </label>
                          </div>

                          <div className="flex items-center justify-end gap-2">
                            {smtpEditingSenderId && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSmtpEditingSenderId(null);
                                  setSmtpAppPassword('');
                                }}
                                className="h-9 px-3 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-lg text-slate-700 dark:text-slate-300 cursor-pointer"
                              >
                                Cancel Edit
                              </button>
                            )}
                            <button
                              type="submit"
                              disabled={workspaceLocked || savingSmtpSender}
                              className="h-9 px-3.5 bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500 disabled:opacity-50 text-white font-medium rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              {savingSmtpSender
                                ? 'Saving & Verifying...'
                                : smtpEditingSenderId
                                  ? 'Update SMTP Sender'
                                  : 'Save & Connect SMTP'}
                            </button>
                          </div>
                        </form>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Connected Multi-Account Senders Roster */}
              {!isDemoMode && (
                <div
                  data-testid="connected-email-senders-list"
                  className="p-3.5 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-xl space-y-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                      Connected Sender Accounts ({emailSenders.length})
                    </span>
                    <button
                      type="button"
                      disabled={loadingSenders}
                      onClick={() => void refreshConnectedSenders()}
                      className="text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      <RefreshCw className={`w-3 h-3 ${loadingSenders ? 'animate-spin' : ''}`} />
                      <span>Refresh</span>
                    </button>
                  </div>
                  {emailSenders.length === 0 ? (
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      No persistent email senders connected yet. Connect Gmail or SMTP above to send outreach emails directly from Veylo.
                    </p>
                  ) : (
                    <div className="divide-y divide-slate-200 dark:divide-[#1E293B]">
                      {emailSenders.map((sender) => {
                        const statusClass =
                          sender.status === 'connected'
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800'
                            : sender.status === 'needs_reconnect'
                              ? 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800'
                              : 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-800';
                        const statusLabel =
                          sender.status === 'connected'
                            ? 'Connected'
                            : sender.status === 'needs_reconnect'
                              ? 'Needs Reconnect'
                              : 'Error';
                        return (
                          <div
                            key={sender.id}
                            data-testid={`email-sender-row-${sender.id}`}
                            className="py-2.5 flex flex-col lg:flex-row lg:items-center justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-semibold text-slate-900 dark:text-slate-100">
                                  {sender.label || sender.email}
                                </span>
                                <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                                  {sender.email}
                                </span>
                                <span className="text-[10px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-slate-200/70 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                                  {sender.provider}
                                </span>
                                <span className={`text-[11px] px-2 py-0.5 rounded border font-medium ${statusClass}`}>
                                  {statusLabel}
                                </span>
                                {sender.isDefault && (
                                  <span className="text-[11px] px-2 py-0.5 rounded bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-semibold">
                                    Default
                                  </span>
                                )}
                              </div>
                              {(sender.smtpHost || sender.lastError || sender.lastTestedAtIso) && (
                                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                                  {sender.smtpHost ? `${sender.smtpHost}:${sender.smtpPort} · ` : ''}
                                  {sender.lastError
                                    ? `Last error: ${sender.lastError}`
                                    : sender.lastTestedAtIso
                                      ? `Verified ${new Date(sender.lastTestedAtIso).toLocaleDateString()}`
                                      : ''}
                                </p>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                disabled={testingSenderId === sender.id || workspaceLocked}
                                onClick={() => void handleTestSenderConnection(sender)}
                                className="h-7 px-2.5 text-[11px] font-medium bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1E293B] rounded cursor-pointer disabled:opacity-50"
                              >
                                {testingSenderId === sender.id ? 'Testing...' : 'Test Connection'}
                              </button>
                              {!sender.isDefault && (
                                <button
                                  type="button"
                                  disabled={senderBusyId === sender.id || workspaceLocked}
                                  onClick={() => void handleSetDefaultSender(sender)}
                                  className="h-7 px-2.5 text-[11px] font-medium bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-[#1E293B] rounded cursor-pointer disabled:opacity-50"
                                >
                                  Set Default
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={workspaceLocked}
                                onClick={() => handleReconnectStoredSender(sender)}
                                className="h-7 px-2.5 text-[11px] font-medium bg-white dark:bg-[#0F1623] border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/40 rounded cursor-pointer disabled:opacity-50"
                              >
                                Reconnect
                              </button>
                              <button
                                type="button"
                                disabled={senderBusyId === sender.id}
                                onClick={() => void handleDisconnectStoredSender(sender)}
                                className="h-7 px-2.5 text-[11px] font-medium bg-white dark:bg-[#0F1623] border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 rounded cursor-pointer disabled:opacity-50"
                              >
                                Disconnect
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* C. Calendar Connections */}
            <div data-testid="integrations-section-calendar" className="space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <Calendar className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <span>C. Calendar Connections</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Independent calendar availability and booking creation. Google Meet links are optionally generated through Google Calendar only when your selected calendar supports Meet.
                </p>
              </div>

              <div className="border border-slate-200 dark:border-[#1E293B] rounded-xl divide-y divide-slate-200 dark:divide-[#1E293B] bg-white dark:bg-[#0F1623] overflow-hidden">
                {/* Google Calendar */}
                <div
                  data-testid="calendar-row-google"
                  className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                >
                  <div className="space-y-1.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Google Calendar
                      </span>
                      {googleCalStatus?.connected ? (
                        <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>{googleCalStatus.email || 'Connected'}</span>
                        </span>
                      ) : (
                        <span className="text-xs text-slate-500 dark:text-slate-400">
                          Not connected · calendar.readonly, calendar.events
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      Checks free/busy slots, creates customer bookings, and attaches optional Google Meet links when supported by the chosen calendar.
                    </p>
                    {googleCalStatus?.connected && googleCalendars.length > 0 && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <label
                          htmlFor="settings-google-calendar-select"
                          className="text-[11px] font-medium text-slate-600 dark:text-slate-400"
                        >
                          Booking calendar:
                        </label>
                        <select
                          id="settings-google-calendar-select"
                          value={googleCalStatus.selectedCalendarId || 'primary'}
                          onChange={async (e) => {
                            const nextId = e.target.value;
                            const chosen = googleCalendars.find((c) => c.id === nextId);
                            const updated = await selectGoogleCalendar(
                              nextId,
                              chosen?.summary || nextId
                            ).catch(() => null);
                            if (updated) setGoogleCalStatus(updated);
                          }}
                          className="h-8 px-2.5 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-md"
                        >
                          {googleCalendars.map((cal) => (
                            <option key={cal.id} value={cal.id}>
                              {cal.summary}
                              {cal.supportsMeet === false ? ' (No Meet support)' : ' (Meet supported)'}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={workspaceLocked || loadingGoogleCal}
                      data-testid="connect-google-calendar-btn"
                      onClick={() => void handleConnectGoogleCalendar()}
                      className="h-9 px-3.5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {loadingGoogleCal
                        ? 'Connecting...'
                        : googleCalStatus?.connected
                          ? 'Reconnect Google Calendar'
                          : 'Connect Google Calendar'}
                    </button>
                    {googleCalStatus?.connected && (
                      <button
                        type="button"
                        disabled={loadingGoogleCal}
                        data-testid="disconnect-google-calendar-btn"
                        onClick={() => void handleDisconnectGoogleCalendar()}
                        className="h-9 px-3 text-xs font-medium text-red-700 dark:text-red-300 bg-white dark:bg-[#0F1623] border border-red-200 dark:border-red-800/70 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Disconnect
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* D. Authentication */}
            <div data-testid="integrations-section-auth" className="space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-1.5">
                  <LogIn className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                  <span>D. Authentication</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Sign-in providers verify your Veylo identity only (<span className="font-mono">openid</span>, <span className="font-mono">email</span>, <span className="font-mono">profile</span>) and never enable storage, email sending, or calendar access automatically.
                </p>
              </div>

              {(() => {
                const linkedProviderIds = new Set(
                  (auth?.currentUser?.providerData || []).map((p) => p.providerId)
                );
                const authRows = [
                  {
                    id: 'google-signin',
                    title: 'Google Sign-in',
                    desc: 'Identity sign-in with openid, email, and profile only. Does not grant Google Drive, Gmail, or Calendar permissions.',
                    linked: linkedProviderIds.has('google.com'),
                  },
                  {
                    id: 'email-password',
                    title: 'Email & Password',
                    desc: 'Standard Firebase Authentication email and password login.',
                    linked: linkedProviderIds.has('password'),
                  },
                ];
                return (
                  <div className="border border-slate-200 dark:border-[#1E293B] rounded-xl divide-y divide-slate-200 dark:divide-[#1E293B] bg-white dark:bg-[#0F1623] overflow-hidden">
                    {authRows.map((row) => (
                      <div
                        key={row.id}
                        data-testid={`auth-row-${row.id}`}
                        className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                      >
                        <div className="space-y-0.5 min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                              {row.title}
                            </span>
                            {!isDemoMode && row.linked ? (
                              <span className="text-xs font-medium text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                <span>Active Sign-in Method</span>
                              </span>
                            ) : (
                              <span className="text-xs text-slate-500 dark:text-slate-400">
                                Identity Only
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-slate-600 dark:text-slate-300">
                            {row.desc}
                          </p>
                        </div>
                        <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400 shrink-0">
                          {isDemoMode
                            ? 'Available after sign-in'
                            : row.linked
                              ? auth?.currentUser?.email || 'Verified'
                              : 'Available on login'}
                        </span>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: SECURITY & AUDIT LOG (or SECURITY & ACCOUNT DELETION when locked) */}
      {currentTab === 'security' && (
        <div
          className="space-y-6"
          role="tabpanel"
          aria-label={workspaceLocked ? 'Security & Account Deletion' : 'Security & Audit Log'}
        >
          {/* Quick Tour & Isolation Summary */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-700 dark:text-emerald-400" />
                <span>Workspace Security &amp; Tenant Isolation</span>
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                All records and OAuth/SMTP secrets are strictly scoped to your organization ID. Tokens never leave session memory or server secrets.
              </p>
            </div>
            {!workspaceLocked && onReplayWalkthrough && (
              <button
                type="button"
                data-testid="settings-replay-walkthrough"
                onClick={onReplayWalkthrough}
                className="h-9 px-3.5 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-900/50 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <HelpCircle className="w-3.5 h-3.5" />
                <span>Replay Quick Tour</span>
              </button>
            )}
          </div>

          {/* Relocated: Staff Visibility Controls + Company Admin Ownership Transfer */}
          {!workspaceLocked && allowTeamManagement && (
            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-5 sm:p-6 space-y-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                  Staff Visibility &amp; Company Admin Ownership Transfer
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Configure organization-wide staff visibility boundaries or transfer Company Admin ownership to an active team member. Manage invites and custom roles inside Team Hub.
                </p>
              </div>

              <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    Staff Visibility Mode
                  </p>
                  <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                    Control whether Company Staff view all company deals or only assigned/shared deals.
                  </p>
                </div>
                <div className="inline-flex border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 overflow-hidden shrink-0">
                  <button
                    type="button"
                    disabled={savingVisibility}
                    data-testid="visibility-mode-all"
                    onClick={() => void handleToggleStaffVisibility('all')}
                    className={`h-9 px-3 text-xs font-medium whitespace-nowrap cursor-pointer ${
                      (workspace?.staffVisibilityMode || 'all') === 'all'
                        ? 'bg-slate-900 dark:bg-blue-600 text-white'
                        : 'text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    All Company Deals
                  </button>
                  <button
                    type="button"
                    disabled={savingVisibility}
                    data-testid="visibility-mode-assigned"
                    onClick={() => void handleToggleStaffVisibility('assigned')}
                    className={`h-9 px-3 text-xs font-medium border-l border-slate-200 dark:border-slate-700 whitespace-nowrap cursor-pointer ${
                      workspace?.staffVisibilityMode === 'assigned'
                        ? 'bg-slate-900 dark:bg-blue-600 text-white'
                        : 'text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    Assigned Deals Only
                  </button>
                </div>
              </div>

              {visibilityError && (
                <div className="p-3 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300">
                  {visibilityError}
                </div>
              )}

              {visibilityNotice && (
                <div className="p-3 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-300">
                  {visibilityNotice}
                </div>
              )}

              {!isDemoMode && (
                <div
                  data-testid="settings-transfer-ownership-card"
                  className="border border-amber-200 dark:border-amber-800/70 bg-amber-50/40 dark:bg-amber-950/25 rounded-xl p-4 sm:p-5 space-y-3"
                >
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display">
                      Transfer Workspace Ownership
                    </h3>
                    <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
                      Promote an active verified Company Staff member to become the primary Company Admin. Your account will switch to Company Staff immediately.
                    </p>
                  </div>

                  {transferError && (
                    <div className="p-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300">
                      {transferError}
                    </div>
                  )}

                  {transferNotice && (
                    <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-lg text-xs font-medium text-emerald-800 dark:text-emerald-300">
                      {transferNotice}
                    </div>
                  )}

                  {(() => {
                    const currentOwner = workspace?.ownerUid || workspace?.ownerId || accessContext.uid;
                    const eligibleStaff = workspaceMembers.filter(
                      (m) =>
                        m.role === 'company_staff' &&
                        m.status === 'active' &&
                        m.uid &&
                        m.uid !== currentOwner &&
                        m.uid !== accessContext.uid
                    );
                    if (eligibleStaff.length === 0) {
                      return (
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          No active verified Company Staff members are available for ownership transfer yet. Invite a staff member inside Team Hub first.
                        </p>
                      );
                    }
                    return (
                      <div className="divide-y divide-amber-200/60 dark:divide-amber-800/40 border border-amber-200/80 dark:border-amber-800/60 bg-white dark:bg-slate-900 rounded-lg px-3.5">
                        {eligibleStaff.map((member) => (
                          <div
                            key={member.uid}
                            className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                          >
                            <div className="min-w-0">
                              <p className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                                {member.displayName}
                              </p>
                              <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                                {member.email} · Active Company Staff
                              </p>
                            </div>
                            <button
                              type="button"
                              data-testid={`transfer-ownership-btn-${member.uid}`}
                              onClick={() => {
                                setTransferError(null);
                                setTransferConfirmText('');
                                setTransferCandidate(member);
                              }}
                              className="h-8 px-3 text-xs font-semibold text-amber-950 dark:text-amber-100 bg-amber-100 dark:bg-amber-900/60 hover:bg-amber-200 dark:hover:bg-amber-800 border border-amber-300 dark:border-amber-700 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              Transfer Ownership
                            </button>
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>
          )}

          {/* Privacy Notice, Data Flow & UK Data Rights */}
          <div
            data-testid="settings-privacy-notice-card"
            className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 sm:p-6 space-y-3"
          >
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display">
                Privacy, Data Flow &amp; Data Rights Notice
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Transparent summary of where CRM, file, and AI data live across your browser, Firebase, and connected BYOS storage.
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs text-slate-700 dark:text-slate-300">
              <div className="p-3 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg space-y-1">
                <p className="font-semibold text-slate-900 dark:text-slate-100">Strict Identity &amp; License Metadata</p>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                  Authentication runs via Firebase Auth. Firebase Firestore stores strictly lightweight account identity, workspace membership, and billing entitlements—never CRM leads, contacts, deals, quotes, or private backups. Offline edits queue locally in IndexedDB (<code className="font-mono">veylo_crm_byos_v1</code>).
                </p>
              </div>
              <div className="p-3 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg space-y-1">
                <p className="font-semibold text-slate-900 dark:text-slate-100">Customer-Controlled Partitioned BYOS</p>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                  All CRM records and attachments persist exclusively inside your chosen Google Drive (<code className="font-mono">drive.file</code>) or Local Folder as partitioned JSON chunks (<code className="font-mono">500 records / 512 KB</code>) with journaled recovery.
                </p>
              </div>
              <div className="p-3 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg space-y-1">
                <p className="font-semibold text-slate-900 dark:text-slate-100">{VEYLO_AI_BRAND_NAME} &amp; Temporary Processing</p>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                  Veylo AI requests run strictly server-side with temporary encrypted payload handling and are cleared once completed or expired. CRM records remain exclusively in your connected BYOS storage.
                </p>
              </div>
              <div className="p-3 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-lg space-y-1">
                <p className="font-semibold text-slate-900 dark:text-slate-100">Retention, Export &amp; Erasure</p>
                <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
                  Trashed CRM records purge automatically after {TRASH_RETENTION_DAYS} days. You may export a full JSON archive anytime or permanently erase workspace records and your login account below. Formal UK GDPR compliance also requires your organization privacy policy and ICO registration where applicable.
                </p>
              </div>
            </div>
          </div>

          {/* Active Sessions & Sign Out All Devices */}
          {!isDemoMode && (
            <div
              data-testid="settings-active-sessions"
              className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 sm:p-6 space-y-3"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5 min-w-0">
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-[#2563EB] dark:text-[#60A5FA] shrink-0" />
                    <span>Active Sessions</span>
                  </h2>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Revoke all signed-in sessions across every browser and device immediately. You will need to sign in again.
                  </p>
                </div>
                {!revokeSessionsConfirm ? (
                  <button
                    type="button"
                    data-testid="settings-revoke-all-sessions-btn"
                    onClick={() => {
                      setRevokeSessionsNotice(null);
                      setRevokeSessionsConfirm(true);
                    }}
                    className="studio-press h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 rounded-lg whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-center"
                  >
                    Sign out all devices
                  </button>
                ) : (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={revokingSessions}
                      data-testid="settings-revoke-all-sessions-cancel"
                      onClick={() => setRevokeSessionsConfirm(false)}
                      className="h-8 px-3 text-xs font-medium text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg whitespace-nowrap cursor-pointer disabled:opacity-50"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={revokingSessions}
                      data-testid="settings-revoke-all-sessions-confirm"
                      onClick={() => void handleRevokeAllSessions()}
                      className="h-8 px-3 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 dark:bg-blue-600 dark:hover:bg-blue-500 rounded-lg whitespace-nowrap cursor-pointer disabled:opacity-50"
                    >
                      {revokingSessions ? 'Revoking…' : 'Confirm sign out'}
                    </button>
                  </div>
                )}
              </div>
              {revokeSessionsNotice && (
                <p
                  className={`text-xs ${
                    revokeSessionsNotice.kind === 'ok'
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-red-700 dark:text-rose-400'
                  }`}
                >
                  {revokeSessionsNotice.text}
                </p>
              )}
            </div>
          )}

          {/* Account Deletion inside Security & Account Deletion */}
          {allowWorkspaceDeletion && onDeleteWorkspace && (
            <div
              data-testid="settings-danger-zone"
              className="bg-white dark:bg-[#0F1623] border border-red-200 dark:border-red-900/70 rounded-xl p-5 sm:p-6 space-y-4"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
                <div>
                  <h2 className="text-base font-semibold text-red-900 dark:text-red-300 font-display">
                    Danger Zone · Delete Workspace &amp; Account Data
                  </h2>
                  <p className="text-xs text-red-700 dark:text-red-300/85 mt-0.5">
                    Permanently deletes workspace collections, BYOS tokens, local IndexedDB cache, and session credentials. Other workspace members retain their personal UID AI wallets and permanent payment/credit ledgers. Type{' '}
                    <span className="font-mono font-semibold">DELETE</span> to confirm.
                  </p>
                </div>
              </div>
              <label className="flex items-start gap-2 text-xs text-red-900 dark:text-red-200 cursor-pointer">
                <input
                  type="checkbox"
                  data-testid="settings-delete-full-account-checkbox"
                  checked={deleteFullAccount}
                  onChange={(e) => {
                    setDeleteFullAccount(e.target.checked);
                    if (!e.target.checked) setDeleteForfeitAck(false);
                  }}
                  className="mt-0.5 rounded border-red-300 dark:border-red-700 text-red-600 focus:ring-red-500"
                />
                <span>
                  Also permanently delete my Firebase login account and user profile (right to erasure).
                </span>
              </label>
              {deleteFullAccount && unusedPersonalAiCredits > 0 && (
                <label
                  data-testid="settings-admin-forfeit-ai-warning"
                  className="flex items-start gap-2 p-3 rounded-lg border border-red-300 dark:border-red-800 bg-red-50/70 dark:bg-red-950/30 text-xs text-red-900 dark:text-red-200 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    data-testid="settings-admin-forfeit-ai-checkbox"
                    checked={deleteForfeitAck}
                    onChange={(e) => setDeleteForfeitAck(e.target.checked)}
                    className="mt-0.5 rounded border-red-400 text-red-600 focus:ring-red-500"
                  />
                  <span>
                    I understand deleting my Firebase account permanently forfeits my{' '}
                    <strong className="font-mono">{unusedPersonalAiCredits}</strong> unused personal AI credit(s).
                  </span>
                </label>
              )}
              <div className="flex flex-wrap items-center gap-2.5">
                <input
                  type="text"
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  placeholder="Type DELETE to confirm"
                  className="h-9 px-3 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-red-200 dark:border-red-800/70 rounded-lg w-full sm:w-48 focus:outline-none focus:border-red-500"
                />
                <button
                  type="button"
                  data-testid="settings-delete-workspace-btn"
                  disabled={
                    deleteConfirmText !== 'DELETE' ||
                    deletingWorkspace ||
                    (deleteFullAccount && unusedPersonalAiCredits > 0 && !deleteForfeitAck)
                  }
                  onClick={async () => {
                    setDeletingWorkspace(true);
                    try {
                      await onDeleteWorkspace({ deleteAuthAccount: deleteFullAccount });
                    } finally {
                      setDeletingWorkspace(false);
                    }
                  }}
                  className="h-9 px-4 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-40 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {deletingWorkspace
                    ? 'Deleting...'
                    : deleteFullAccount
                      ? 'Delete Account & Workspace Permanently'
                      : 'Delete Workspace Permanently'}
                </button>
              </div>
            </div>
          )}

          {/* Safe Personal Account Deletion for Staff Members */}
          {!allowWorkspaceDeletion && onDeleteWorkspace && accessContext.uid && (
            <div
              data-testid="settings-staff-delete-account-zone"
              className="bg-white dark:bg-[#0F1623] border border-red-200 dark:border-red-900/70 rounded-xl p-5 sm:p-6 space-y-4"
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
                <div>
                  <h2 className="text-base font-semibold text-red-900 dark:text-red-300 font-display">
                    Personal Account Deletion (Right to Erasure)
                  </h2>
                  <p className="text-xs text-red-700 dark:text-red-300/85 mt-0.5">
                    Permanently leaves this workspace, revokes staff access, forfeits any unused personal AI credits on your UID wallet, and deletes your personal user profile and login account. Type{' '}
                    <span className="font-mono font-semibold">DELETE</span> to confirm.
                  </p>
                </div>
              </div>
              {unusedPersonalAiCredits > 0 && (
                <label
                  data-testid="settings-staff-forfeit-ai-warning"
                  className="flex items-start gap-2 p-3 rounded-lg border border-red-300 dark:border-red-800 bg-red-50/70 dark:bg-red-950/30 text-xs text-red-900 dark:text-red-200 cursor-pointer"
                >
                  <input
                    type="checkbox"
                    data-testid="settings-staff-forfeit-ai-checkbox"
                    checked={deleteForfeitAck}
                    onChange={(e) => setDeleteForfeitAck(e.target.checked)}
                    className="mt-0.5 rounded border-red-400 text-red-600 focus:ring-red-500"
                  />
                  <span>
                    Warning: Your personal wallet currently holds{' '}
                    <strong className="font-mono">{unusedPersonalAiCredits}</strong> unused AI credit(s). Deleting your account permanently forfeits all{' '}
                    <strong className="font-mono">{unusedPersonalAiCredits}</strong> unused AI credits (irreversible).
                  </span>
                </label>
              )}
              <div className="flex flex-wrap items-center gap-2.5">
                <input
                  type="text"
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  placeholder="Type DELETE to confirm"
                  className="h-9 px-3 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-red-200 dark:border-red-800/70 rounded-lg w-full sm:w-48 focus:outline-none focus:border-red-500"
                />
                <button
                  type="button"
                  data-testid="settings-delete-personal-account-btn"
                  disabled={
                    deleteConfirmText !== 'DELETE' ||
                    deletingWorkspace ||
                    (unusedPersonalAiCredits > 0 && !deleteForfeitAck)
                  }
                  onClick={async () => {
                    setDeletingWorkspace(true);
                    try {
                      await onDeleteWorkspace({ deleteAuthAccount: true, scope: 'self' });
                    } finally {
                      setDeletingWorkspace(false);
                    }
                  }}
                  className="h-9 px-4 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-40 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {deletingWorkspace ? 'Deleting...' : 'Delete My Account Permanently'}
                </button>
              </div>
            </div>
          )}

          {/* Tamper-Proof Organization Audit Log */}
          {!workspaceLocked && (
          <div
            data-testid="settings-audit-log-card"
            className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 sm:p-6 space-y-4"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display flex items-center gap-2">
                  <FileClock className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                  <span>Tamper-Proof Security &amp; Audit Log</span>
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Append-only organization audit log covering team changes, CRM mutations, pass activations, and storage updates.
                </p>
              </div>
              <span className="text-xs font-mono tabular-nums font-medium text-slate-600 dark:text-slate-400">
                {filteredAuditLogs.length} matching events
              </span>
            </div>

            {!allowAuditLogViewing ? (
              <div
                data-testid="audit-log-restricted"
                className="p-6 bg-[#F4F7FA] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] rounded-xl text-center space-y-1.5"
              >
                <Lock className="w-5 h-5 text-slate-400 mx-auto" />
                <p className="text-xs font-semibold text-slate-800 dark:text-slate-100">Company Admin Access Required</p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Organization security audit logs are restricted to Company Admins.
                </p>
              </div>
            ) : (
              <>
                <div className="flex flex-col sm:flex-row gap-2.5">
                  <div className="relative flex-1 min-w-0">
                    <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={auditSearch}
                      onChange={(e) => {
                        setAuditSearch(e.target.value);
                        setAuditPage(1);
                      }}
                      placeholder="Filter by actor, target, action, or metadata..."
                      data-testid="audit-log-search-input"
                      className="w-full h-9 pl-9 pr-3 text-xs bg-[#F4F7FA] dark:bg-[#161F30] text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 border border-slate-200 dark:border-[#1E293B] rounded-lg focus:outline-none focus:bg-white dark:focus:bg-[#0F1623] focus:border-blue-600 dark:focus:border-blue-500"
                    />
                  </div>
                  <select
                    value={auditActionFilter}
                    onChange={(e) => {
                      setAuditActionFilter(e.target.value);
                      setAuditPage(1);
                    }}
                    aria-label="Filter audit events by action"
                    data-testid="audit-log-action-filter"
                    className="h-9 px-3 text-xs bg-white dark:bg-[#161F30] text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-[#1E293B] rounded-lg sm:w-56"
                  >
                    <option value="all">All Actions</option>
                    {auditActionOptions.map((action) => (
                      <option key={action} value={action}>
                        {action.replace(/_/g, ' ')}
                      </option>
                    ))}
                  </select>
                </div>

                {pagedAuditLogs.length === 0 ? (
                  <div className="p-8 border border-dashed border-slate-200 dark:border-[#1E293B] rounded-xl text-center space-y-1">
                    <History className="w-6 h-6 text-slate-400 mx-auto" />
                    <p className="text-xs font-medium text-slate-700 dark:text-slate-200">
                      No matching audit events found
                    </p>
                    <p className="text-xs text-slate-400 dark:text-slate-500">
                      Team changes, CRM mutations, pass activations, and integration updates appear here permanently.
                    </p>
                  </div>
                ) : (
                  <div className="border border-slate-200 dark:border-[#1E293B] rounded-xl overflow-hidden divide-y divide-slate-100 dark:divide-[#1E293B]">
                    {pagedAuditLogs.map((log) => (
                      <div
                        key={log.id}
                        className="p-3.5 hover:bg-slate-50/60 dark:hover:bg-[#161F30]/60 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                              {log.action.replace(/_/g, ' ')}
                            </span>
                            <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">
                              ·
                            </span>
                            <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                              {log.entityName}
                            </span>
                          </div>
                          <p className="text-xs text-slate-500 dark:text-slate-400 truncate">
                            By <span className="font-medium text-slate-700 dark:text-slate-200">{log.actorName}</span>{' '}
                            ({log.actorEmail})
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 shrink-0 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          {log.metadata && Object.keys(log.metadata).length > 0 && (
                            <span className="text-slate-600 dark:text-slate-400 hidden md:inline">
                              {Object.entries(log.metadata)
                                .filter(([_, v]) => v !== undefined && v !== '')
                                .map(([k, v]) => `${k}: ${String(v)}`)
                                .join(' · ')}
                            </span>
                          )}
                          <span>
                            {log.createdAt ? new Date(log.createdAt).toLocaleString() : 'Just now'}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                    <button
                      type="button"
                      disabled={safeAuditPage <= 1}
                      onClick={() => setAuditPage((p) => Math.max(1, p - 1))}
                      className="h-8 px-3 bg-white dark:bg-[#0F1623] text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] disabled:opacity-40 rounded-md cursor-pointer"
                    >
                      Prev
                    </button>
                    <span>
                      Page {safeAuditPage} of {totalAuditPages}
                    </span>
                    <button
                      type="button"
                      disabled={safeAuditPage >= totalAuditPages}
                      onClick={() => setAuditPage((p) => Math.min(totalAuditPages, p + 1))}
                      className="h-8 px-3 bg-white dark:bg-[#0F1623] text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] disabled:opacity-40 rounded-md cursor-pointer"
                    >
                      Next
                    </button>
                  </div>

                  {onLoadMoreAuditLogs && !isDemoMode && (
                    <button
                      type="button"
                      onClick={onLoadMoreAuditLogs}
                      className="h-8 px-3 text-xs font-medium text-slate-700 dark:text-slate-100 bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] hover:bg-[#F4F7FA] dark:hover:bg-[#161F30] rounded-md whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      Load Older Events
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
          )}
        </div>
      )}

      {/* TAB 6: RECYCLE BIN */}
      {!workspaceLocked && currentTab === 'trash' && (
        <div
          data-testid="settings-recycle-bin"
          role="tabpanel"
          aria-label="Recycle Bin"
          className="bg-white dark:bg-[#0F1623] border border-slate-200 dark:border-[#1E293B] rounded-xl p-5 sm:p-6 space-y-4"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100 font-display flex items-center gap-2">
                <Trash2 className="w-4 h-4 text-slate-600 dark:text-slate-400" />
                <span>Recycle Bin ({TRASH_RETENTION_DAYS}-Day Soft Delete)</span>
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                Deleted Contacts, Companies, Deals, Tasks, and Quotes remain recoverable for{' '}
                {TRASH_RETENTION_DAYS} days before permanent auto-purge.
              </p>
            </div>
            <button
              type="button"
              disabled={workspaceLocked || trashedItems.length === 0 || emptyingTrash}
              onClick={() => setConfirmEmptyTrashOpen(true)}
              className="h-9 px-3 text-xs font-medium text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/40 hover:bg-red-100 dark:hover:bg-red-900/40 border border-red-200 dark:border-red-800/70 disabled:opacity-40 rounded-lg inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-auto"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Empty Recycle Bin</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-[#161F30] rounded-lg w-fit">
            {(
              [
                { id: 'all', label: `All (${trashedItems.length})` },
                { id: 'contact', label: `Contacts (${trashedRecords.contacts.length})` },
                { id: 'company', label: `Companies (${trashedRecords.companies.length})` },
                { id: 'deal', label: `Deals (${trashedRecords.deals.length})` },
                { id: 'activity', label: `Tasks (${trashedRecords.activities.length})` },
                { id: 'quote', label: `Quotes (${trashedRecords.quotes.length})` },
              ] as Array<{ id: 'all' | TrashEntityKind; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setTrashFilter(tab.id)}
                className={`px-2.5 py-1 text-xs font-medium rounded-md tabular-nums whitespace-nowrap shrink-0 cursor-pointer ${
                  trashFilter === tab.id
                    ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {visibleTrash.length === 0 ? (
            <div className="p-8 border border-dashed border-slate-200 dark:border-[#1E293B] rounded-xl text-center space-y-1">
              <Trash2 className="w-6 h-6 text-slate-400 mx-auto" />
              <p className="text-xs font-medium text-slate-700 dark:text-slate-200">Recycle Bin is empty</p>
              <p className="text-xs text-slate-400 dark:text-slate-500">
                Records moved to Trash appear here with a 30-day countdown before automatic removal.
              </p>
            </div>
          ) : (
            <div className="border border-slate-200 dark:border-[#1E293B] rounded-xl overflow-hidden divide-y divide-slate-100 dark:divide-[#1E293B]">
              {visibleTrash.map((item) => {
                const rowKey = `${item.kind}:${item.id}`;
                const busy = trashBusyKey === rowKey;
                const daysLeft = getDaysRemainingInTrash(item.deletedAt);
                return (
                  <div
                    key={rowKey}
                    className="p-3.5 hover:bg-slate-50/70 dark:hover:bg-[#161F30]/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-slate-600 dark:text-slate-400 font-medium">
                          {item.kindLabel}
                        </span>
                        <span className="text-slate-300 dark:text-slate-600" aria-hidden="true">
                          ·
                        </span>
                        <p className="font-medium text-slate-900 dark:text-slate-100 truncate">{item.label}</p>
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 truncate">{item.subtitle}</p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        Deleted {new Date(item.deletedAt).toLocaleDateString()} ·{' '}
                        <span className={daysLeft <= 5 ? 'text-red-600 dark:text-red-400 font-semibold' : 'text-slate-700 dark:text-slate-300'}>
                          {daysLeft}d left
                        </span>
                      </span>
                      <button
                        type="button"
                        disabled={workspaceLocked || busy}
                        onClick={async () => {
                          setTrashBusyKey(rowKey);
                          try {
                            await actions.restoreRecord(item.kind, item.id);
                          } finally {
                            setTrashBusyKey(null);
                          }
                        }}
                        className="h-8 px-2.5 text-xs font-medium text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/40 hover:bg-blue-100 dark:hover:bg-blue-900/40 border border-blue-200 dark:border-blue-800/70 rounded-md inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>Restore</span>
                      </button>
                      <button
                        type="button"
                        disabled={workspaceLocked || busy}
                        onClick={() =>
                          setConfirmPermanentDelete({
                            kind: item.kind,
                            id: item.id,
                            label: item.label,
                          })
                        }
                        className="h-8 px-2.5 text-xs font-medium text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/40 border border-slate-200 dark:border-[#1E293B] hover:border-red-200 dark:hover:border-red-800/70 rounded-md cursor-pointer disabled:opacity-40 whitespace-nowrap shrink-0"
                      >
                        Delete Forever
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Permanent Delete Single Trash Item Confirmation Modal */}
      {confirmPermanentDelete && (
        <AccessibleDialog
          onClose={() => setConfirmPermanentDelete(null)}
          closeOnEscape={trashBusyKey === null}
          ariaLabel="Delete record permanently"
        >
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display">
                Delete Record Permanently?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-xs text-slate-600 dark:text-slate-300 space-y-2">
              <p>
                This will permanently erase{' '}
                <span className="font-semibold text-slate-900 dark:text-slate-100">{confirmPermanentDelete.label}</span>.
                This action cannot be undone.
              </p>
            </div>
            <div className="shrink-0 px-5 py-3 bg-slate-50 dark:bg-slate-950/60 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmPermanentDelete(null)}
                className="h-8 px-3 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={trashBusyKey !== null}
                onClick={async () => {
                  const target = confirmPermanentDelete;
                  setTrashBusyKey(`${target.kind}:${target.id}`);
                  try {
                    await actions.permanentlyDeleteRecord(target.kind, target.id);
                    setConfirmPermanentDelete(null);
                  } finally {
                    setTrashBusyKey(null);
                  }
                }}
                className="h-8 px-3.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-40 rounded-lg cursor-pointer"
              >
                Delete Permanently
              </button>
            </div>
        </AccessibleDialog>
      )}

      {/* Empty Entire Recycle Bin Confirmation Modal */}
      {confirmEmptyTrashOpen && (
        <AccessibleDialog
          onClose={() => setConfirmEmptyTrashOpen(false)}
          closeOnEscape={!emptyingTrash}
          ariaLabel="Empty recycle bin"
        >
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display">
                Empty Recycle Bin?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-xs text-slate-600 dark:text-slate-300 space-y-2">
              <p>
                All trashed Contacts, Companies, Deals, Tasks, and Quotes will be permanently purged.
                This cannot be undone.
              </p>
            </div>
            <div className="shrink-0 px-5 py-3 bg-slate-50 dark:bg-slate-950/60 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmEmptyTrashOpen(false)}
                className="h-8 px-3 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={emptyingTrash}
                onClick={async () => {
                  setEmptyingTrash(true);
                  try {
                    await actions.emptyTrash();
                    setConfirmEmptyTrashOpen(false);
                  } finally {
                    setEmptyingTrash(false);
                  }
                }}
                className="h-8 px-3.5 text-xs font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-40 rounded-lg cursor-pointer"
              >
                {emptyingTrash ? 'Emptying...' : 'Empty Recycle Bin'}
              </button>
            </div>
        </AccessibleDialog>
      )}

      {/* Company Admin Ownership Transfer Confirmation Modal */}
      {transferCandidate && (
        <AccessibleDialog
          onClose={() => setTransferCandidate(null)}
          closeOnEscape={!transferringOwnership}
          ariaLabel="Transfer workspace ownership"
        >
            <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display">
                Transfer Workspace Ownership?
              </h3>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-xs text-slate-600 dark:text-slate-300 space-y-3">
              <p>
                You are transferring full Company Admin ownership of{' '}
                <span className="font-semibold text-slate-900 dark:text-slate-100">{workspace?.name || 'this workspace'}</span>{' '}
                to{' '}
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {transferCandidate.displayName} ({transferCandidate.email})
                </span>
                .
              </p>
              <p className="text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800 rounded-lg p-2.5">
                Once confirmed, your account becomes Company Staff immediately and only the new owner can manage billing, team seats, or reverse this transfer.
              </p>
              <div>
                <label
                  htmlFor="transfer-ownership-confirm-input"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Type <span className="font-mono font-bold text-slate-900 dark:text-slate-100">TRANSFER</span> to confirm
                </label>
                <input
                  id="transfer-ownership-confirm-input"
                  type="text"
                  data-testid="transfer-ownership-confirm-input"
                  value={transferConfirmText}
                  onChange={(e) => setTransferConfirmText(e.target.value)}
                  placeholder="TRANSFER"
                  className="w-full h-9 px-3 text-sm font-mono bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-lg focus:outline-none focus:border-blue-600"
                />
              </div>
              {transferError && (
                <div
                  role="alert"
                  className="p-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300"
                >
                  {transferError}
                </div>
              )}
            </div>
            <div className="shrink-0 px-5 py-3 bg-slate-50 dark:bg-slate-950/60 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={transferringOwnership}
                onClick={() => setTransferCandidate(null)}
                className="h-8 px-3 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-transfer-ownership-btn"
                disabled={transferConfirmText.trim() !== 'TRANSFER' || transferringOwnership}
                onClick={async () => {
                  if (!transferCandidate) return;
                  setTransferError(null);
                  setTransferringOwnership(true);
                  try {
                    await actions.transferOwnership(transferCandidate.uid);
                    setTransferNotice(
                      `Ownership transferred to ${transferCandidate.displayName} (${transferCandidate.email}).`
                    );
                    setTransferCandidate(null);
                  } catch (err) {
                    setTransferError(
                      err instanceof Error
                        ? err.message
                        : 'Unable to transfer workspace ownership.'
                    );
                  } finally {
                    setTransferringOwnership(false);
                  }
                }}
                className="h-8 px-3.5 text-xs font-semibold text-white bg-slate-900 dark:bg-blue-600 hover:bg-slate-800 dark:hover:bg-blue-700 disabled:opacity-40 rounded-lg cursor-pointer"
              >
                {transferringOwnership ? 'Transferring...' : 'Confirm Transfer'}
              </button>
            </div>
        </AccessibleDialog>
      )}

      {/* Exclusive BYOS Disconnect & Switch Pre-Flight Safety Dialog */}
      {byosSwitchDialog && (
        <AccessibleDialog
          onClose={() => !byosSwitchBusy && setByosSwitchDialog(null)}
          closeOnEscape={!byosSwitchBusy}
          ariaLabel="BYOS Storage Safety Check"
        >
          <div className="shrink-0 px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2.5">
            <ShieldAlert className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 font-display">
              {byosSwitchDialog.mode === 'switch' && byosSwitchDialog.targetProvider
                ? `Switch Active BYOS Provider to ${getByosProviderLabel(byosSwitchDialog.targetProvider)}`
                : `Disconnect ${getByosProviderLabel(byosSwitchDialog.activeProvider)}`}
            </h3>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 text-xs text-slate-600 dark:text-slate-300 space-y-4">
            <div className="p-3 bg-blue-50 dark:bg-blue-950/35 border border-blue-200 dark:border-blue-800/70 rounded-lg space-y-1 text-blue-950 dark:text-blue-100">
              <p className="font-semibold">
                Currently active: {getByosProviderLabel(byosSwitchDialog.activeProvider)}
                {getByosAccountInfo(byosSwitchDialog.activeProvider)
                  ? ` (${getByosAccountInfo(byosSwitchDialog.activeProvider)})`
                  : ''}
              </p>
              <p className="text-blue-900 dark:text-blue-200/90 leading-relaxed">
                {byosSwitchDialog.mode === 'switch' && byosSwitchDialog.targetProvider
                  ? `Only one BYOS storage provider can be active per workspace at a time. To connect ${getByosProviderLabel(byosSwitchDialog.targetProvider)}, you must explicitly pass all safety checks and disconnect ${getByosProviderLabel(byosSwitchDialog.activeProvider)} first. Switching does not copy, migrate, or delete your existing CRM data.`
                  : `Pass all safety checks below to disconnect ${getByosProviderLabel(byosSwitchDialog.activeProvider)}. Your files already saved inside your storage account will remain untouched.`}
              </p>
            </div>

            <div className="space-y-2" data-testid="byos-safety-checks-list">
              <p className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                Pre-Switch Synchronization &amp; Integrity Checks
              </p>
              <div className="border border-slate-200 dark:border-[#1E293B] rounded-lg divide-y divide-slate-200 dark:divide-[#1E293B]">
                {byosSafetyChecks.items.map((item) => (
                  <div
                    key={item.id}
                    data-testid={`byos-safety-item-${item.id}`}
                    className="px-3 py-2 flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-slate-800 dark:text-slate-200">
                        {item.label}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">
                        {item.detail}
                      </p>
                    </div>
                    <span
                      className={`text-[11px] font-semibold px-2 py-0.5 rounded shrink-0 ${
                        item.blocked
                          ? 'bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-300'
                          : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                      }`}
                    >
                      {item.blocked ? 'Blocked' : 'Clear'}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {byosSafetyChecks.hasBlocker && (
              <div
                role="alert"
                data-testid="byos-switch-blocked-banner"
                className="p-3 bg-amber-50 dark:bg-amber-950/45 border border-amber-300 dark:border-amber-800 rounded-lg space-y-2 text-amber-950 dark:text-amber-200"
              >
                <p className="font-semibold">
                  Resolve pending operations before {byosSwitchDialog.mode === 'switch' ? 'switching providers' : 'disconnecting'}.
                </p>
                {byosSafetyChecks.canTryFlush && (
                  <button
                    type="button"
                    data-testid="byos-flush-sync-btn"
                    disabled={byosFlushingSync || retryingByosSync}
                    onClick={async () => {
                      setByosFlushingSync(true);
                      setByosSwitchError(null);
                      try {
                        if (byosSyncPaused && onRetryByosSync) {
                          await onRetryByosSync();
                        } else {
                          const flushed = await actions.flushByosSync();
                          if (!flushed) {
                            setByosSwitchError(
                              'Some offline edits still remain queued. Verify network/storage connectivity and retry.'
                            );
                          }
                        }
                      } catch (err) {
                        setByosSwitchError(
                          err instanceof Error ? err.message : 'Unable to complete pending sync.'
                        );
                      } finally {
                        setByosFlushingSync(false);
                      }
                    }}
                    className="h-8 px-3 bg-amber-900 hover:bg-amber-950 dark:bg-amber-700 dark:hover:bg-amber-600 text-white font-semibold rounded-md inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${byosFlushingSync ? 'animate-spin' : ''}`} />
                    <span>{byosFlushingSync ? 'Syncing Pending Changes...' : 'Sync Pending Changes Now'}</span>
                  </button>
                )}
              </div>
            )}

            <label className="flex items-start gap-2.5 p-3 border border-slate-200 dark:border-[#1E293B] rounded-lg bg-slate-50/70 dark:bg-[#161F30] cursor-pointer">
              <input
                type="checkbox"
                data-testid="byos-switch-confirm-checkbox"
                checked={byosSwitchConfirmed}
                onChange={(e) => setByosSwitchConfirmed(e.target.checked)}
                disabled={byosSafetyChecks.hasBlocker || byosSwitchBusy}
                className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
              />
              <span className="text-xs text-slate-700 dark:text-slate-200 leading-relaxed">
                {byosSwitchDialog.mode === 'switch' && byosSwitchDialog.targetProvider
                  ? `I confirm disconnecting ${getByosProviderLabel(byosSwitchDialog.activeProvider)} first and connecting ${getByosProviderLabel(byosSwitchDialog.targetProvider)}. I understand Veylo will not automatically copy or delete existing CRM files.`
                  : `I confirm disconnecting ${getByosProviderLabel(byosSwitchDialog.activeProvider)} from this workspace.`}
              </span>
            </label>

            {byosSwitchError && (
              <div
                role="alert"
                className="p-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-xs text-red-700 dark:text-red-300"
              >
                {byosSwitchError}
              </div>
            )}
          </div>

          <div className="shrink-0 px-5 py-3 bg-slate-50 dark:bg-slate-950/60 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={byosSwitchBusy}
              onClick={() => setByosSwitchDialog(null)}
              className="h-8 px-3 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="byos-confirm-disconnect-switch-btn"
              disabled={byosSafetyChecks.hasBlocker || !byosSwitchConfirmed || byosSwitchBusy}
              onClick={() => void handleConfirmByosDisconnectOrSwitch()}
              className="h-8 px-3.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 disabled:opacity-40 rounded-lg cursor-pointer"
            >
              {byosSwitchBusy
                ? 'Processing...'
                : byosSwitchDialog.mode === 'switch' && byosSwitchDialog.targetProvider
                  ? `Disconnect ${getByosProviderLabel(byosSwitchDialog.activeProvider)} & Connect ${getByosProviderLabel(byosSwitchDialog.targetProvider)}`
                  : `Disconnect ${getByosProviderLabel(byosSwitchDialog.activeProvider)}`}
            </button>
          </div>
        </AccessibleDialog>
      )}

      {drivePullConfirmOpen && (
        <AccessibleDialog
          isOpen={drivePullConfirmOpen}
          onClose={() => {
            if (!isPullingGoogleDrive) setDrivePullConfirmOpen(false);
          }}
          title="Pull CRM Data from Google Drive"
          maxWidthClassName="max-w-lg"
          testId="drive-pull-confirm-dialog"
        >
          <div className="shrink-0 px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <Download className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <span>Pull CRM Data from Google Drive</span>
            </h3>
          </div>
          <div className="p-5 space-y-4 text-xs text-slate-700 dark:text-slate-300 overflow-y-auto">
            <div className="p-3 rounded-lg bg-[#F8FAFC] dark:bg-[#161F30] border border-slate-200 dark:border-[#1E293B] space-y-1.5">
              <p className="font-semibold text-slate-900 dark:text-slate-100">
                Non-destructive recovery into PostgreSQL
              </p>
              <p className="leading-relaxed">
                <strong>Sync Now</strong> pushes changes from PostgreSQL to Google Drive.{' '}
                <strong>Pull from Google Drive</strong> checks your verified Google Drive Parquet snapshots, JSONL journals, and historical archives to restore missing records into PostgreSQL.
              </p>
              <ul className="list-disc pl-4 space-y-1 text-slate-600 dark:text-slate-400 pt-1">
                <li>Missing records found in Google Drive are restored with original IDs and ownership.</li>
                <li>Identical records are skipped; newer PostgreSQL edits and deleted tombstones are preserved.</li>
                <li>Diverging updates are flagged as Sync Conflicts instead of overwriting PostgreSQL.</li>
              </ul>
            </div>

            <div className="p-3 rounded-lg border border-slate-200 dark:border-[#1E293B] bg-white dark:bg-[#0F1623]">
              <p className="font-semibold text-slate-900 dark:text-slate-100">
                Authorized Pull Scope
              </p>
              <p className="mt-1 text-slate-600 dark:text-slate-400">
                {allowStorageManagement
                  ? 'Company Admin: Pulls workspace member CRM folders and WorkspaceShared collections using canonical Firestore and PostgreSQL folder IDs.'
                  : 'Company Staff: Strictly scoped to your own member Google Drive folder and permitted WorkspaceShared data.'}
              </p>
            </div>

            {allowStorageManagement && (
              <label className="flex items-start gap-2.5 p-3 border border-slate-200 dark:border-[#1E293B] rounded-lg bg-slate-50/70 dark:bg-[#161F30] cursor-pointer">
                <input
                  type="checkbox"
                  checked={drivePullIncludeStage1}
                  disabled={isPullingGoogleDrive}
                  onChange={(e) => setDrivePullIncludeStage1(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                />
                <span className="leading-relaxed">
                  Include verified Stage 1 Google Drive archives (for recovering legacy records created before Stage 2 Parquet sync).
                </span>
              </label>
            )}

            {drivePullError && (
              <div
                role="alert"
                className="p-2.5 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 rounded-lg text-red-700 dark:text-red-300"
              >
                {drivePullError}
              </div>
            )}
          </div>

          <div className="shrink-0 px-5 py-3 bg-slate-50 dark:bg-slate-950/60 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={isPullingGoogleDrive}
              onClick={() => setDrivePullConfirmOpen(false)}
              className="h-8 px-3 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white border border-slate-200 dark:border-slate-700 rounded-lg bg-white dark:bg-slate-900 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isPullingGoogleDrive}
              data-testid="drive-pull-preview-btn"
              onClick={() => void handleExecuteDrivePull('preview')}
              className="h-8 px-3 text-xs font-medium text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 rounded-lg cursor-pointer"
            >
              {isPullingGoogleDrive ? 'Checking...' : 'Preview Differences'}
            </button>
            <button
              type="button"
              disabled={isPullingGoogleDrive}
              data-testid="drive-pull-confirm-btn"
              onClick={() => void handleExecuteDrivePull('apply')}
              className="h-8 px-3.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-40 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              {isPullingGoogleDrive && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{isPullingGoogleDrive ? 'Pulling...' : 'Pull from Google Drive'}</span>
            </button>
          </div>
        </AccessibleDialog>
      )}
    </div>
  );
};
